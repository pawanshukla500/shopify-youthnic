import { Router, Request, Response } from 'express';
import { ReturnStatus } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import returnService from '../modules/returns/return.service';
import { PortalError, revealRefundDetails } from '../modules/returns/return-portal';
import { payoutsEnabled } from '../modules/payouts/cashfree.client';
import { sendCodPayout } from '../modules/payouts/cod-payout.service';
import trackingService from '../modules/tracking/tracking.service';
import shopifyService from '../modules/shopify/shopify.service';
import paymentService from '../modules/payments/payment.service';
import { readSpreadsheet } from '../modules/accounts/spreadsheet';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { importDelhiveryRemittance, recordPaymentReceived } from '../modules/accounts/reconciliation.service';
import { recordAccountTrailEvent } from '../modules/accounts/account-trail.service';
import { recordManualRefund } from '../modules/accounts/manual-refund.service';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import firebaseService from '../modules/firebase/firebase.service';
import returnScanService from '../modules/returns/return-scan.service';
import { backfillStoredRefundDetails, syncPendingRefundDetails } from '../modules/returns/refund-details';
import { analyticsService } from '../modules/analytics/analytics.service';
import { parsePositiveInt } from './api-helpers';
import { invalidateDashboardStatsCache } from './api-dashboard';

// ─── Returns ─────────────────────────────────────────────

// Get all returns
const handle_get_returns = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = req.query.status as string | undefined;
    if (status && !Object.values(ReturnStatus).includes(status as ReturnStatus)) {
      res.status(400).json({ error: 'Unknown return status' });
      return;
    }
    const returns = await returnService.getReturns(status);
    res.json({ returns, cashfreePayouts: payoutsEnabled() });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Get product variants / exchange size options for an order
const handle_get_orders_id_exchange_options = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const items = await shopifyService.getExchangeOptionsForOrder(orderId);
    res.json({ success: true, items });
  } catch (error: any) {
    logger.error('Failed to get exchange options for order', { orderId: req.params.id, error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// Create an exchange request for an order
const handle_post_orders_id_exchange = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const {
      returnOrderItemId,
      returnQuantity,
      returnReason,
      exchangeType,
      exchangeVariantId,
      exchangeSku,
      exchangeTitle,
      dispatchMode,
      carrierName,
    } = req.body;

    if (!returnOrderItemId || !returnReason || !exchangeVariantId) {
      res.status(400).json({ error: 'returnOrderItemId, returnReason, and exchangeVariantId are required' });
      return;
    }

    const normalizedExchangeType = exchangeType ? String(exchangeType).trim().toUpperCase() : 'SIZE';
    if (exchangeType && normalizedExchangeType !== 'SIZE' && normalizedExchangeType !== 'SKU') {
      res.status(400).json({ error: 'exchangeType must be either SIZE or SKU' });
      return;
    }
    const isSkuExchange = normalizedExchangeType === 'SKU';
    const cleanExchangeSku = exchangeSku ? String(exchangeSku).trim() : '';

    if (isSkuExchange && !cleanExchangeSku) {
      res.status(400).json({ error: 'exchangeSku is required for SKU change exchange' });
      return;
    }

    const result = await returnService.createExchange(orderId, {
      returnOrderItemId: Number(returnOrderItemId),
      returnQuantity: Number(returnQuantity) || 1,
      returnReason: String(returnReason).trim(),
      exchangeType: isSkuExchange ? 'SKU' : 'SIZE',
      exchangeVariantId: String(exchangeVariantId).trim(),
      exchangeSku: cleanExchangeSku || undefined,
      exchangeTitle: exchangeTitle ? String(exchangeTitle).trim() : undefined,
      dispatchMode: dispatchMode === 'IMMEDIATE' ? 'IMMEDIATE' : 'ON_PICKUP',
      carrier: carrierName,
    });

    await recordAccountTrailEvent({
      orderId,
      returnId: result.returnId,
      eventType: 'EXCHANGE_CREATED',
      actorType: 'USER',
      actor: req.user,
      source: 'OMS_UI',
      status: 'COMPLETED',
      note: `${isSkuExchange ? 'SKU' : 'Size'} exchange created by ${req.user?.email || req.user?.name || 'authenticated user'}. Replacement: ${isSkuExchange ? (exchangeSku || exchangeTitle || 'New Item') : (exchangeTitle || exchangeSku || 'New Size')}.`,
      metadata: {
        exchangeType: isSkuExchange ? 'SKU' : 'SIZE',
        exchangeSku,
        exchangeTitle,
        returnReason,
        returnWaybill: result.returnWaybill,
        exchangeForwardAwb: result.exchangeForwardAwb,
        returnOrderItemId,
        returnQuantity,
        exchangeVariantId,
        dispatchMode,
      },
    }).catch((auditError: any) => {
      logger.error('Exchange was created but account-trail event could not be written', {
        orderId,
        returnId: result.returnId,
        error: auditError.message,
      });
    });

    invalidateDashboardStatsCache();
    res.json({ success: true, ...result });
  } catch (error: any) {
    logger.error('Failed to create exchange for order', { orderId: req.params.id, error: error.message });
    res.status(400).json({ error: error.message });
  }
};

// Create a return for an order (with reverse tracking and Shopify trigger)
// ONLY sends return email to user if return is created from our side
const handle_post_orders_id_returns = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const { returnReason, items, returnWaybillNumber, carrierName, triggerShopify } = req.body;

    if (!returnReason || !items || !Array.isArray(items)) {
      res.status(400).json({ error: 'returnReason and items[] are required' });
      return;
    }

    const result = await returnService.createReturn(orderId, returnReason, items, {
      returnWaybillNumber,
      carrier: carrierName,
      triggerShopify: triggerShopify !== false,
    });

    await recordAccountTrailEvent({
      orderId,
      returnId: result.returnId,
      eventType: 'RETURN_CREATED',
      actorType: 'USER',
      actor: req.user,
      source: 'OMS_UI',
      status: 'COMPLETED',
      note: `Return created by ${req.user?.email || req.user?.name || 'authenticated user'}.`,
      metadata: {
        returnReason,
        returnWaybill: result.returnWaybill,
        items: items.map((item: any) => ({ orderItemId: item.orderItemId, quantity: item.quantity })),
      },
    }).catch((auditError: any) => {
      logger.error('Return was created but account-trail event could not be written', {
        orderId,
        returnId: result.returnId,
        actorUid: req.user?.uid,
        error: auditError.message,
      });
    });

    // Sync event to Firebase RTDB customer history (lifecycle email + WhatsApp are handled by notifyReturnInitiated)
    try {
      const order = await prisma.order.findUnique({
        where: { id: orderId },
      });
      if (order?.customerEmail) {
        const resolvedCarrier = (result as any).carrier || carrierName || 'Velocity';
        await firebaseService.syncCustomerHistory(order.customerEmail, {
          type: 'OUTBOUND_EMAIL',
          channel: 'EMAIL',
          title: `Return Pickup Scheduled: Order ${order.shopifyOrderName}`,
          description: `Reverse pickup waybill ${result.returnWaybill} scheduled via ${resolvedCarrier}.`,
          timestamp: new Date().toISOString(),
          sender: 'Youthnic <contact@youthnic.com>',
          recipient: order.customerEmail,
          orderId: order.id,
          shopifyOrderName: order.shopifyOrderName,
          waybillNumber: result.returnWaybill,
          status: 'SENT',
        });
      }
    } catch (e: any) {
      logger.warn('Failed to sync return customer history:', e.message);
    }

    invalidateDashboardStatsCache();
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Update the return reason before the reverse parcel is picked up.
const handle_patch_returns_id_reason = async (req: Request, res: Response): Promise<void> => {
  try {
    const returnId = parsePositiveInt(req.params.id);
    if (!returnId) {
      res.status(400).json({ error: 'Valid positive integer return ID is required' });
      return;
    }
    const { returnReason } = req.body || {};
    const result = await returnService.updateReturnReason(returnId, String(returnReason || ''));
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Process direct refund for an order via Shopify
const handle_post_orders_id_refund = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const { amount, reason } = req.body;
    const result = await returnService.refundOrder(orderId, amount ? parseFloat(amount) : undefined, reason, req.user);
    if (!result.success) {
      res.status(400).json({ error: 'Refund could not be processed.' });
      return;
    }
    invalidateDashboardStatsCache();
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

/**
 * Scan a returned package at the warehouse.
 * This is the critical endpoint for the return→refund automation.
 * The warehouse team scans the waybill/barcode, and this endpoint:
 *   1. Marks the return as received
 *   2. Runs QC
 *   3. Auto-processes refund on Shopify if QC passes (no issue)
 *   4. Automatically notifies consumer from contact@youthnic.com with Refund ID, RRN, ARN & Source
 *
 * Body: { waybillNumber, qcStatus: 'APPROVED'|'REJECTED'|'PARTIAL', qcRemark? }
 */
const handle_post_returns_scan = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { waybillNumber, qcStatus, qcRemark } = req.body;

    if (!waybillNumber) {
      res.status(400).json({ error: 'waybillNumber is required' });
      return;
    }

    const result = await returnService.scanReturn(
      waybillNumber,
      qcStatus || 'APPROVED',
      qcRemark,
      req.user
    );

    invalidateDashboardStatsCache();
    res.json({
      success: true,
      ...result,
      emailDispatched: result.emailDispatched ?? false,
      emailResult: result.emailResult ?? null,
      message: result.message || (result.refundProcessed
        ? result.moneyMoved === false
          ? 'Return received and QC passed. Shopify recorded the refund, but this order has no online payment (COD): pay the customer by UPI/bank transfer.'
          : 'Return received, QC passed (no issue), refund processed and details emailed to consumer from contact@youthnic.com'
        : result.alreadyRefunded
          ? 'Return received and QC recorded. This return was already refunded, so no second refund was issued.'
          : result.refundError
            ? `Return received, but the refund did not go through: ${result.refundError}`
            : 'Return received but refund not processed (QC rejected)'),
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Check status and connection to read-only RETURN_SCAN_DATABASE
const handle_get_returns_scan_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const status = await returnScanService.ping();
    res.json(status);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Sync return scans from read-only RETURN_SCAN_DATABASE into OMS
const handle_post_returns_scan_sync = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const lookbackDays = req.body?.lookbackDays ? parseInt(req.body.lookbackDays, 10) : 30;
    const result = await returnScanService.syncReturnScans(lookbackDays);
    invalidateDashboardStatsCache();
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Trigger daily manual COD refund digest email to listings@vbexports.co.in
const handle_post_returns_cod_refund_digest = async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const result = await returnScanService.sendDailyCodManualRefundDigest();
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Batch sync & backfill refund RRN / ARN / refund source details for refunded orders
const handle_post_returns_sync_refund_details = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const backfill = await backfillStoredRefundDetails();
    const limit = req.body?.limit ? parsePositiveInt(String(req.body.limit)) || 30 : 30;
    const synced = await syncPendingRefundDetails(limit);
    res.json({ success: true, backfill, synced });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// Process refund for a return
const handle_post_returns_id_refund = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const returnId = parseInt(req.params.id, 10);
    const { partial, approveQc } = req.body;
    // Without an explicit flag, the QC result stored on the return decides.
    const result = await returnService.processRefund(
      returnId,
      typeof partial === 'boolean' ? partial : undefined,
      req.user,
      Boolean(approveQc)
    );
    if (!result.success) {
      res.status(409).json({ success: false, refundAmount: result.refundAmount, error: result.error || 'Refund not processed' });
      return;
    }

    invalidateDashboardStatsCache();
    res.json({
      success: result.success,
      refundAmount: result.refundAmount,
      moneyMoved: result.moneyMoved,
      shopifyRefundId: result.shopifyRefundId,
      refundRrn: result.refundRrn ?? null,
      refundArn: result.refundArn ?? null,
      refundSource: result.refundSource ?? null,
      emailDispatched: result.emailDispatched ?? false,
      emailResult: result.emailResult ?? null,
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Reverse pickup issue actions. Allowed only after a failed pickup, a courier
// exception or the pickup SLA (returnService checks and claims the return).
const handle_post_returns_id_reraise_pickup = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const returnId = parsePositiveInt(req.params.id);
  if (!returnId) {
    res.status(400).json({ error: 'Valid positive integer return ID is required' });
    return;
  }
  try {
    const result = await returnService.reraisePickup(returnId, String(req.body?.reason || ''), req.user);
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(409).json({ error: error.message });
  }
};

const handle_post_returns_id_reschedule_pickup = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const returnId = parsePositiveInt(req.params.id);
  if (!returnId) {
    res.status(400).json({ error: 'Valid positive integer return ID is required' });
    return;
  }
  try {
    const result = await returnService.reschedulePickup(returnId, String(req.body?.reason || ''), req.user);
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(409).json({ error: error.message });
  }
};

// Full bank/UPI details the COD customer shared on the return portal, for the
// manual payout. Every reveal is written to the account trail.
const handle_post_returns_id_refund_details_reveal = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const returnId = parsePositiveInt(req.params.id);
  if (!returnId) {
    res.status(400).json({ error: 'Valid positive integer return ID is required' });
    return;
  }
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ success: true, details: await revealRefundDetails(returnId, req.user) });
  } catch (error: any) {
    res.status(error instanceof PortalError ? error.status : 500).json({ error: error.message });
  }
};

// Pay one COD refund through Cashfree, including one held for approval.
const handle_post_returns_id_payout = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const returnId = parsePositiveInt(req.params.id);
  if (!returnId) {
    res.status(400).json({ error: 'Valid positive integer return ID is required' });
    return;
  }
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Only admins can send a payout.' });
    return;
  }
  try {
    const outcome = await sendCodPayout(returnId, { email: req.user.email });
    invalidateDashboardStatsCache();
    if (outcome.status === 'PAID' || outcome.status === 'PENDING') res.json({ success: true, ...outcome });
    else res.status(409).json({ error: outcome.message, status: outcome.status });
  } catch (error: any) {
    logger.error('Manual COD payout failed', { returnId, error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// Owner decision for a return received with an issue:
// { decision: FULL_REFUND|PARTIAL_REFUND|HOLD|REJECT, reason, note?, amount?, photos?: [{fileName, contentType, contentBase64}] }
const handle_post_returns_id_issue_decision = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const returnId = parsePositiveInt(req.params.id);
  if (!returnId) {
    res.status(400).json({ error: 'Valid positive integer return ID is required' });
    return;
  }
  try {
    const { decision, reason, note, amount, photos } = req.body || {};
    const result = await returnService.decideReturnIssue(
      returnId,
      {
        decision: String(decision || ''),
        reason: String(reason || ''),
        note: note ? String(note) : undefined,
        amount: amount === undefined || amount === null || amount === '' ? undefined : Number(amount),
        photos: Array.isArray(photos) ? photos : undefined,
      },
      req.user
    );
    invalidateDashboardStatsCache();
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// ─── Tracking ────────────────────────────────────────────

// Track a shipment by waybill number
const handle_get_tracking_waybill = async (req: Request, res: Response): Promise<void> => {
  try {
    const waybill = req.params.waybill;
    const tracking = await trackingService.trackShipment(waybill);
    res.json({ tracking });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Manually trigger tracking sync for all active shipments
// ?force=true bypasses the stale-interval skip (dashboard "Sync now" button).
const handle_post_tracking_sync = async (req: Request, res: Response): Promise<void> => {
  try {
    const force = req.query.force === 'true' || req.body?.force === true;
    const count = await trackingService.syncAllTracking(force);
    res.json({ success: true, updatedCount: count, forced: force });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Live sync tracking for a single waybill from Delhivery and update DB
const handle_post_tracking_waybill_sync = async (req: Request, res: Response): Promise<void> => {
  try {
    const waybill = req.params.waybill;
    const result = await trackingService.syncShipmentTracking(waybill);
    if (!result) {
      res.status(404).json({ error: 'Shipment or tracking not found' });
      return;
    }
    res.json({ success: true, tracking: result.tracking, shipment: result.shipment });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── Payments ───────────────────────────────────────────

// Get payment details for an order
const handle_get_orders_id_payment = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        paymentGateway: true,
        gatewayTransactionId: true,
        paymentMethod: true,
        paymentVerified: true,
        paymentVerifiedAt: true,
        paymentVerificationSource: true,
        paymentReference: true,
        totalAmount: true,
        currency: true,
        financialStatus: true,
      },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    res.json({ payment: order });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Manually verify payment for an order (checks Shopify transactions + gateway API if enabled)
const handle_post_orders_id_payment_verify = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const result = await paymentService.verifyPayment(order);
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Get orders grouped by payment gateway and 3-way money receipt summary (dashboard)
const handle_get_payments_summary = async (_req: Request, res: Response): Promise<void> => {
  try {
    const orders = await prisma.order.groupBy({
      by: ['paymentGateway'],
      _count: { _all: true },
      _sum: { totalAmount: true },
    });
    const unverified = await prisma.order.count({
      where: { paymentVerified: false, status: 'NEW' },
    });

    // 1. COD statistics (Delhivery & Velocity)
    const isVelShipment = { courier: { contains: 'velocity', mode: 'insensitive' as const } };

    const [
      delhiveryCodAgg,
      delhiveryCollectedAgg,
      delhiveryRemittedAgg,
      velocityCodAgg,
      velocityCollectedAgg,
      velocityRemittedAgg,
    ] = await Promise.all([
      prisma.order.aggregate({
        where: { paymentMethod: 'COD', NOT: { shipment: { is: isVelShipment } } },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      prisma.shipment.aggregate({
        where: { paymentMode: 'COD', NOT: isVelShipment, codCollected: true },
        _sum: { codAmount: true },
      }),
      prisma.shipment.aggregate({
        where: { paymentMode: 'COD', NOT: isVelShipment, codRemitted: true },
        _sum: { codAmount: true, codRemittedAmount: true },
      }),
      prisma.order.aggregate({
        where: { paymentMethod: 'COD', shipment: { is: isVelShipment } },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      prisma.shipment.aggregate({
        where: { paymentMode: 'COD', ...isVelShipment, codCollected: true },
        _sum: { codAmount: true },
      }),
      prisma.shipment.aggregate({
        where: { paymentMode: 'COD', ...isVelShipment, codRemitted: true },
        _sum: { codAmount: true, codRemittedAmount: true },
      }),
    ]);

    // 2. GoKwik Prepaid statistics
    const [gokwikAgg, gokwikVerifiedCount] = await Promise.all([
      prisma.order.aggregate({
        where: {
          paymentMethod: { not: 'COD' },
          paymentGateway: { contains: 'gokwik', mode: 'insensitive' },
        },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      prisma.order.count({
        where: {
          paymentMethod: { not: 'COD' },
          paymentGateway: { contains: 'gokwik', mode: 'insensitive' },
          paymentVerified: true,
        },
      }),
    ]);

    // 3. PhonePe Prepaid statistics
    const [phonepeAgg, phonepeVerifiedCount] = await Promise.all([
      prisma.order.aggregate({
        where: {
          paymentMethod: { not: 'COD' },
          paymentGateway: { contains: 'phonepe', mode: 'insensitive' },
        },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      prisma.order.count({
        where: {
          paymentMethod: { not: 'COD' },
          paymentGateway: { contains: 'phonepe', mode: 'insensitive' },
          paymentVerified: true,
        },
      }),
    ]);

    const delhiveryCollected = delhiveryCollectedAgg._sum.codAmount || 0;
    const delhiveryRemitted = delhiveryRemittedAgg._sum.codRemittedAmount ?? delhiveryRemittedAgg._sum.codAmount ?? 0;
    const velocityCollected = velocityCollectedAgg._sum.codAmount || 0;
    const velocityRemitted = velocityRemittedAgg._sum.codRemittedAmount ?? velocityRemittedAgg._sum.codAmount ?? 0;

    const threeWaySummary = {
      delhiveryCod: {
        channel: 'Delhivery COD',
        source: 'Delhivery Courier Cash Collection & Panel Remittance',
        orderCount: delhiveryCodAgg._count._all,
        totalAmount: delhiveryCodAgg._sum.totalAmount || 0,
        collectedAmount: delhiveryCollected,
        remittedAmount: delhiveryRemitted,
        outstandingAmount: Math.max(0, delhiveryCollected - delhiveryRemitted),
      },
      velocityCod: {
        channel: 'Velocity COD',
        source: 'Velocity Courier Cash Collection & Automated Remittance Sync',
        orderCount: velocityCodAgg._count._all,
        totalAmount: velocityCodAgg._sum.totalAmount || 0,
        collectedAmount: velocityCollected,
        remittedAmount: velocityRemitted,
        outstandingAmount: Math.max(0, velocityCollected - velocityRemitted),
      },
      gokwikPrepaid: {
        channel: 'GoKwik Checkout',
        source: 'GoKwik Payment Gateway / 1-Click Checkout',
        orderCount: gokwikAgg._count._all,
        totalAmount: gokwikAgg._sum.totalAmount || 0,
        verifiedCount: gokwikVerifiedCount,
        unverifiedCount: Math.max(0, gokwikAgg._count._all - gokwikVerifiedCount),
      },
      phonepePrepaid: {
        channel: 'PhonePe PG',
        source: 'PhonePe Payment Gateway (UPI / Cards / Wallets)',
        orderCount: phonepeAgg._count._all,
        totalAmount: phonepeAgg._sum.totalAmount || 0,
        verifiedCount: phonepeVerifiedCount,
        unverifiedCount: Math.max(0, phonepeAgg._count._all - phonepeVerifiedCount),
      },
    };

    res.json({
      byGateway: orders,
      unverifiedPrepaidOrders: unverified,
      threeWaySummary,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── COD reconciliation ─────────────────────────────────
// Delhivery's public API has no remittance endpoint (remittances live in the
// panel under Finances > Remittance), so this ledger derives "collected" from
// delivery status and lets you record remittances from the panel report.

// COD ledger: what was collected at delivery, what Delhivery has remitted,
// and what is still outstanding.
const handle_get_cod_summary = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [collected, remitted, outstanding, remittedList, pendingDelivery] = await Promise.all([
      prisma.shipment.aggregate({
        where: { paymentMode: 'COD', codCollected: true },
        _sum: { codAmount: true },
        _count: { _all: true },
      }),
      prisma.shipment.aggregate({
        where: { paymentMode: 'COD', codRemitted: true },
        _sum: { codAmount: true, codRemittedAmount: true },
        _count: { _all: true },
      }),
      prisma.shipment.findMany({
        where: { paymentMode: 'COD', codCollected: true, codRemitted: false },
        include: { order: { select: { id: true, shopifyOrderName: true, customerName: true, customerCity: true } } },
        orderBy: { codCollectedAt: 'desc' },
      }),
      prisma.shipment.findMany({
        where: { paymentMode: 'COD', codRemitted: true },
        include: { order: { select: { id: true, shopifyOrderName: true, customerName: true, customerCity: true } } },
        orderBy: { codRemittedAt: 'desc' },
        take: 50,
      }),
      prisma.shipment.findMany({
        where: { paymentMode: 'COD', codCollected: false, codRemitted: false },
        include: { order: { select: { id: true, shopifyOrderName: true, customerName: true, customerCity: true } } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    res.json({
      collectedCount: collected._count._all,
      collectedAmount: collected._sum.codAmount || 0,
      remittedCount: remitted._count._all,
      remittedAmount: remitted._sum.codRemittedAmount ?? remitted._sum.codAmount ?? 0,
      outstandingCount: outstanding.length,
      outstandingAmount: outstanding.reduce((sum, s) => sum + (s.codAmount || 0), 0),
      pendingDeliveryCount: pendingDelivery.length,
      pendingDeliveryAmount: pendingDelivery.reduce((sum, s) => sum + (s.codAmount || 0), 0),
      outstanding: outstanding.map((s) => ({
        shipmentId: s.id,
        orderId: s.order.id,
        waybillNumber: s.waybillNumber,
        orderName: s.order.shopifyOrderName,
        customerName: s.order.customerName,
        customerCity: s.order.customerCity,
        codAmount: s.codAmount,
        collectedAt: s.codCollectedAt,
      })),
      remitted: remittedList.map((s) => ({
        shipmentId: s.id,
        orderId: s.order.id,
        waybillNumber: s.waybillNumber,
        orderName: s.order.shopifyOrderName,
        customerName: s.order.customerName,
        customerCity: s.order.customerCity,
        codAmount: s.codAmount,
        codRemittedAmount: s.codRemittedAmount ?? s.codAmount,
        remittanceRef: s.codRemittanceRef,
        remittedAt: s.codRemittedAt,
      })),
      pendingDelivery: pendingDelivery.map((s) => ({
        shipmentId: s.id,
        orderId: s.order.id,
        waybillNumber: s.waybillNumber,
        orderName: s.order.shopifyOrderName,
        customerName: s.order.customerName,
        customerCity: s.order.customerCity,
        codAmount: s.codAmount,
        status: s.status,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Mark COD as collected (e.g. courier collected cash at delivery)
const handle_post_cod_mark_collected = async (req: Request, res: Response): Promise<void> => {
  try {
    const { waybillNumber, collectedAt } = req.body || {};
    if (!waybillNumber) {
      res.status(400).json({ error: 'waybillNumber is required' });
      return;
    }

    const when = collectedAt ? new Date(collectedAt) : new Date();
    if (Number.isNaN(when.getTime())) {
      res.status(400).json({ error: 'collectedAt is not a valid date' });
      return;
    }
    const shipment = await prisma.shipment.findFirst({
      where: { waybillNumber: String(waybillNumber) },
      include: { order: true },
    });

    if (!shipment) {
      res.status(404).json({ error: `Shipment with waybill ${waybillNumber} not found` });
      return;
    }

    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        codCollected: true,
        codCollectedAt: when,
        codAmount: shipment.codAmount && shipment.codAmount > 0 ? shipment.codAmount : shipment.order?.totalAmount || 0,
      },
    });

    invalidateDashboardStatsCache();
    res.json({
      success: true,
      waybillNumber,
      orderName: shipment.order?.shopifyOrderName,
      codAmount: shipment.codAmount,
      codCollected: true,
      codCollectedAt: when,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Record a remittance from the Delhivery panel report (Finances > Remittance).
// Updates both Shipment and Shopify Order (marks financialStatus: 'paid', paymentVerified: true, adds tags).
const handle_post_cod_remittance = async (req: Request, res: Response): Promise<void> => {
  try {
    const { remittanceRef, remittedAt, waybills, amounts } = req.body || {};
    if (!remittanceRef || !Array.isArray(waybills) || waybills.length === 0) {
      res.status(400).json({ error: 'remittanceRef and a non-empty waybills array are required' });
      return;
    }

    const when = remittedAt ? new Date(remittedAt) : new Date();
    if (Number.isNaN(when.getTime())) {
      res.status(400).json({ error: 'remittedAt is not a valid date' });
      return;
    }

    // Check every amount before the first write, so a bad row cannot leave the batch half applied.
    const wanted = [...new Set(waybills.map((w: unknown) => String(w ?? '').trim()).filter(Boolean))];
    const paid = new Map<string, number>();
    for (const waybill of wanted) {
      const raw = amounts?.[waybill];
      if (raw === undefined || raw === null) continue;
      const amount = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
      if (!Number.isFinite(amount) || amount < 0) {
        res.status(400).json({ error: `Amount for ${waybill} must be a number of 0 or more, without commas` });
        return;
      }
      paid.set(waybill, amount);
    }
    if (!wanted.length) {
      res.status(400).json({ error: 'remittanceRef and a non-empty waybills array are required' });
      return;
    }

    let updated = 0;
    const missing: string[] = [];

    for (const cleanWbn of wanted) {
      const shipment = await prisma.shipment.findFirst({
        where: {
          OR: [
            { waybillNumber: cleanWbn },
            { order: { shopifyOrderName: cleanWbn } },
            { order: { shopifyOrderName: `#${cleanWbn}` } },
          ],
        },
        include: { order: true },
      });

      if (!shipment) {
        missing.push(cleanWbn);
        continue;
      }

      const remittedAmount = paid.get(cleanWbn) ?? shipment.codAmount ?? shipment.order?.totalAmount ?? 0;

      await prisma.shipment.update({
        where: { id: shipment.id },
        data: {
          codCollected: true,
          codCollectedAt: shipment.codCollectedAt || when,
          codRemitted: true,
          codRemittedAt: when,
          codRemittanceRef: String(remittanceRef),
          codRemittedAmount: remittedAmount,
        },
      });

      // Same money fields as the remittance upload on Payments & Accounts.
      // The remittance reference is not the customer's payment reference, so
      // paymentReference is left alone.
      if (shipment.order) {
        await recordPaymentReceived(shipment.order.id, {
          receivedAt: when,
          amount: remittedAmount,
          utr: req.body?.utr ? String(req.body.utr) : null,
          ref: String(remittanceRef),
          source: 'DELHIVERY_REMITTANCE',
        });
      }

      updated++;
    }

    invalidateDashboardStatsCache();
    res.json({ success: true, updated, notFound: missing });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Import a Delhivery remittance export (Delhivery ONE > Finances > Remittance).
// Kept for older callers; Payments & Accounts uploads use /api/accounts/import.
const handle_post_cod_remittance_import = async (req: Request, res: Response): Promise<void> => {
  try {
    const { csvContent, fileName, utr, remittanceRef, remittedAt } = req.body || {};
    if (!csvContent || typeof csvContent !== 'string') {
      res.status(400).json({ error: 'csvContent is required' });
      return;
    }
    let sheets;
    try {
      sheets = await readSpreadsheet(fileName || 'remittance.csv', Buffer.from(csvContent, 'utf8'));
    } catch (error: any) {
      res.status(400).json({ error: `Could not read the file: ${error.message}` });
      return;
    }
    const result = await importDelhiveryRemittance(
      fileName || 'remittance.csv',
      sheets,
      { utr, remittanceRef, remittedAt },
      (req as any).user?.email
    );
    invalidateDashboardStatsCache();
    res.json({
      success: true,
      message: `Processed remittance: ${result.matchedCount} shipments marked remitted.`,
      updated: result.matchedCount,
      notFound: result.unmatched,
      notes: result.notes,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_post_returns_id_provision_exchange = async (req: Request, res: Response): Promise<void> => {
  try {
    const returnId = parsePositiveInt(req.params.id);
    if (!returnId) {
      res.status(400).json({ error: 'Valid positive integer return ID is required' });
      return;
    }
    const result = await returnService.provisionExchangeForwardOrder(returnId, { requirePickupDone: true });
    if (!result.created) {
      res.status(409).json({ success: false, error: result.reason || 'Exchange order could not be created yet', ...result });
      return;
    }
    res.json({ success: true, ...result });
  } catch (error: any) {
    logger.error('Failed to provision exchange forward order manually', { returnId: req.params.id, error: error.message });
    res.status(500).json({ error: error.message });
  }
};

export function registerReturnsPaymentsRoutes(router: Router): void {
  router.get('/returns', handle_get_returns);
  router.get('/orders/:id/exchange-options', handle_get_orders_id_exchange_options);
  router.post('/orders/:id/exchange', handle_post_orders_id_exchange);
  router.post('/returns/:id/provision-exchange-order', handle_post_returns_id_provision_exchange);
  router.post('/orders/:id/returns', handle_post_orders_id_returns);
  router.patch('/returns/:id/reason', handle_patch_returns_id_reason);
  router.post('/orders/:id/refund', handle_post_orders_id_refund);
  router.post('/returns/scan', handle_post_returns_scan);
  router.get('/returns/scan-status', handle_get_returns_scan_status);
  router.post('/returns/scan-sync', handle_post_returns_scan_sync);
  router.post('/returns/cod-refund-digest', handle_post_returns_cod_refund_digest);
  router.post('/returns/sync-refund-details', handle_post_returns_sync_refund_details);
  router.post('/returns/:id/refund', handle_post_returns_id_refund);
  router.post('/returns/:id/reraise-pickup', handle_post_returns_id_reraise_pickup);
  router.post('/returns/:id/reschedule-pickup', handle_post_returns_id_reschedule_pickup);
  router.post('/returns/:id/refund-details/reveal', handle_post_returns_id_refund_details_reveal);
  router.post('/returns/:id/payout', handle_post_returns_id_payout);
  router.post('/returns/:id/issue-decision', handle_post_returns_id_issue_decision);
  router.get('/tracking/:waybill', handle_get_tracking_waybill);
  router.post('/tracking/sync', handle_post_tracking_sync);
  router.post('/tracking/:waybill/sync', handle_post_tracking_waybill_sync);
  router.get('/orders/:id/payment', handle_get_orders_id_payment);
  router.post('/orders/:id/payment/verify', handle_post_orders_id_payment_verify);
  router.get('/payments/summary', handle_get_payments_summary);
  router.get('/cod/summary', handle_get_cod_summary);
  router.post('/cod/mark-collected', handle_post_cod_mark_collected);
  router.post('/cod/remittance', handle_post_cod_remittance);
  router.post('/cod/remittance/import', handle_post_cod_remittance_import);
}
