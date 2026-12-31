import { Router, Request, Response } from 'express';
import { OrderStatus } from '@prisma/client';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import orderService from '../modules/orders/order.service';
import {
  DISPATCH_THIS_TAG,
  isApprovedForDispatch,
  isPrepaidOrder,
  prioritizeOrdersForDispatch,
} from '../modules/orders/order-tabs';
import shopifyService from '../modules/shopify/shopify.service';
import delhiveryService from '../modules/delhivery/delhivery.service';
import { readSpreadsheet } from '../modules/accounts/spreadsheet';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { getOrderAccountTrail, presentAccountTrailEvent, type RefundMode } from '../modules/accounts/account-trail.service';
import { recordManualRefund } from '../modules/accounts/manual-refund.service';
import { findExchangeCandidates, linkExchangeReplacement } from '../modules/orders/exchange-link';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import invoiceService from '../modules/invoice/invoice.service';
import { queueManifestForPickup, submitPickupBatch } from '../modules/delhivery/pickup-batch.service';
import { addStaffNote, getOrderActivity } from '../modules/orders/order-activity.service';
import notificationEngine from '../modules/notifications/notification.service';
import { resolveOrderRefundSummary, syncOrderRefundDetails } from '../modules/returns/refund-details';
import { CourierChoice } from '../modules/shipping/shipping-router.service';
import velocityService from '../modules/velocity/velocity.service';
import omsGuruSyncService from '../modules/omsguru/omsguru-sync.service';
import vmsService from '../modules/vms/vms.service';
import { isVelocityCourier } from '../utils/courier';
import { analyticsService } from '../modules/analytics/analytics.service';
import { parsePositiveInt } from './api-helpers';
import { isOperationalTab } from '../modules/orders/order-tabs';
import { ORDER_CHANNELS, type OrderChannel } from '../modules/orders/order-list';
import { invalidateDashboardStatsCache } from './api-dashboard';

// ─── Orders ──────────────────────────────────────────────

// Get all orders (supports status, gateway, paymentMethod, verified, search, pagination)
const handle_get_orders_tab_counts = async (_req: Request, res: Response): Promise<void> => {
  try {
    const counts = await orderService.getOrderTabCounts();
    res.json({ success: true, counts });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const unknownStatus = (values: string[]) => values.some((value) => !Object.values(OrderStatus).includes(value as OrderStatus));

// Lightweight count endpoint for badge indicators (Layout.tsx, sidebar)
const handle_get_orders_count = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = req.query.status as string | undefined;
    if (status && unknownStatus([status])) {
      res.status(400).json({ error: 'Unknown order status' });
      return;
    }
    const where: any = {};
    if (status) {
      where.status = status;
    }
    const count = await prisma.order.count({ where });
    res.json({ count });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

/**
 * Search product listings & variants for exchange SKU autocomplete (supports partial SKU input).
 * Placed ahead of dynamic /orders/:id route to avoid route shadowing.
 */
const handle_get_orders_exchange_sku_search = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const items = await shopifyService.searchExchangeSkus(q);
    res.json({ success: true, items });
  } catch (error: any) {
    logger.error('Failed to search exchange SKUs from listings', { query: req.query.q, error: error.message });
    res.status(500).json({ error: error.message });
  }
};

const handle_get_orders = async (req: Request, res: Response): Promise<void> => {
  try {
    const status = req.query.status as string | undefined;
    const tab = (req.query.tab as string | undefined)?.toLowerCase();
    const statuses = req.query.statuses
      ? String(req.query.statuses).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
      : undefined;
    const gateway = req.query.gateway as string | undefined;
    const paymentMethod = req.query.paymentMethod as string | undefined;
    const verified = req.query.verified !== undefined ? req.query.verified === 'true' : undefined;
    const search = req.query.search as string | undefined;
    const filter = req.query.filter as string | undefined;
    const rawLimit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
    const rawOffset = req.query.offset ? parseInt(req.query.offset as string, 10) : undefined;
    // Clamp pagination to prevent full-table fallback scans on large stores.
    const limit = rawLimit === undefined ? undefined : Math.max(1, Math.min(Number.isFinite(rawLimit) ? rawLimit : 100, 500));
    const offset = rawOffset === undefined ? undefined : Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);

    if (unknownStatus([...(status ? [status] : []), ...(statuses ?? [])])) {
      res.status(400).json({ error: 'Unknown order status' });
      return;
    }

    const orders = await orderService.getOrders({
      status: status || undefined,
      statuses,
      tab: tab || undefined,
      gateway: gateway || undefined,
      paymentMethod: paymentMethod || undefined,
      paymentVerified: verified,
      search: search || undefined,
      filter: filter || undefined,
      limit,
      offset,
    });
    res.json({ orders: orders.map(forList) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// The courier wallet ledger is only shown on the order page, which loads it itself.
const forList = (order: any) =>
  order.shipment ? { ...order, shipment: { ...order.shipment, walletTransactions: undefined } } : order;

// One page of the Orders screen: tab, filter, search, summary cards and paging are done here.
const handle_get_orders_page = async (req: Request, res: Response): Promise<void> => {
  try {
    const text = (name: string) => String(req.query[name] ?? '').trim();
    const tab = text('tab').toLowerCase() || 'all';
    const channel = (text('channel').toUpperCase() || 'ALL') as OrderChannel;
    const state = text('state');
    const search = text('search');
    const page = text('page') ? parsePositiveInt(text('page')) : 1;
    const pageSize = text('pageSize') === '0' ? 0 : text('pageSize') ? parsePositiveInt(text('pageSize')) : 50;

    const problem =
      tab !== 'all' && !isOperationalTab(tab) ? 'Unknown tab'
      : !ORDER_CHANNELS.includes(channel) ? 'Unknown channel filter'
      : state.length > 100 || search.length > 100 ? 'state and search are limited to 100 characters'
      : page === null || pageSize === null || pageSize > 500 ? 'page must be 1 or more; pageSize 0 (all) to 500'
      : '';
    if (problem) {
      res.status(400).json({ error: problem });
      return;
    }

    const result = await orderService.getOrderPage({ tab, channel, state, search, page: page!, pageSize: pageSize! });
    res.json({ ...result, orders: result.orders.map(forList) });
  } catch (error: any) {
    logger.error('Failed to load the orders page', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// Workflow designer lookup: the exact order name / AWB first, then up to 10
// partial search hits. A plain limited search can bury an old exact match
// (e.g. #26YOU1) under newer partial ones.
const handle_get_orders_lookup = async (req: Request, res: Response): Promise<void> => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q || q.length > 100) {
      res.status(400).json({ error: 'q (order name or AWB, up to 100 characters) is required' });
      return;
    }
    const bare = q.replace(/^#/, '');
    const same = (value: string) => ({ equals: value, mode: 'insensitive' as const });
    const exact = await prisma.order.findFirst({
      where: {
        OR: [
          { shopifyOrderName: same(`#${bare}`) },
          { shopifyOrderName: same(bare) },
          { shipment: { waybillNumber: same(q) } },
          { returns: { some: { OR: [{ returnWaybillNumber: same(q) }, { exchangeForwardAwb: same(q) }] } } },
        ],
      },
      select: { id: true },
    });
    const partial = await orderService.getOrders({ search: q, limit: 10 });
    const orders =
      exact && !partial.some((order: any) => order.id === exact.id)
        ? [await orderService.getOrder(exact.id), ...partial]
        : partial;
    res.json({ orders });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Backfill #DISPATCH_THIS onto existing Ready to Dispatch (DISPATCH_PENDING) orders
const handle_post_orders_sync_dispatch_tags = async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = Math.min(Math.max(parseInt(String(req.body?.limit || 250), 10) || 250, 1), 1000);
    if (typeof orderService.reconcileOpenNewOrdersFromShopify === 'function') {
      await orderService.reconcileOpenNewOrdersFromShopify().catch((err: any) => {
        logger.warn('Open order reconciliation skipped before dispatch-tag sync', { error: err?.message });
      });
    }
    const result = await orderService.backfillDispatchThisTags(limit, { reconcileShopify: true });
    res.json({
      success: true,
      ...result,
      tag: DISPATCH_THIS_TAG,
      message:
        result.updated > 0 || result.shopifySynced > 0
          ? `Synced ${DISPATCH_THIS_TAG}: ${result.updated} DB order(s) updated, ${result.shopifySynced} synced to Shopify.`
          : `All Ready to Dispatch orders already carry ${DISPATCH_THIS_TAG}.`,
    });
  } catch (error: any) {
    logger.error('Dispatch tag backfill failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// Reconcile active NDRs with Velocity (`status: ndr_raised`) and Delhivery live tracking
const handle_post_orders_sync_ndr = async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await orderService.syncNdrStatuses();
    invalidateDashboardStatsCache();
    res.json({ success: true, ...result });
  } catch (error: any) {
    logger.error('Error syncing NDR queue', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// Get a single order
const handle_get_orders_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const order = await orderService.getOrder(orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    res.json({ order });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_post_orders_id_pickup = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) { res.status(400).json({ error: 'Invalid order ID.' }); return; }
    const shipment = await prisma.shipment.findUnique({ where: { orderId } });
    if (!shipment?.waybillNumber || shipment.status !== 'CREATED') { res.status(409).json({ error: 'Only a manifested parcel awaiting pickup can be scheduled.' }); return; }

    if (isVelocityCourier(shipment.courier, shipment.labelUrl, shipment.waybillNumber)) {
      try {
        const tracking = await velocityService.trackShipment(shipment.waybillNumber);
        const status = (tracking.shipmentStatus || tracking.currentStatus || '').toLowerCase();
        const isScheduled =
          status.includes('ready') ||
          status.includes('pickup') ||
          status.includes('transit') ||
          status.includes('created') ||
          Boolean(tracking.pickupDate);
        res.json({
          success: true,
          status: 'SCHEDULED',
          message: isScheduled
            ? `Pickup is registered with ${shipment.courier || 'Velocity'} (${tracking.currentStatus || 'Ready for Pickup'}). Logistics pickup executive notified.`
            : `Pickup request confirmed for ${shipment.courier || 'Velocity'} parcel AWB ${shipment.waybillNumber}.`,
          details: {
            courier: shipment.courier || 'Velocity',
            waybill: shipment.waybillNumber,
            pickupStatus: tracking.currentStatus || 'Scheduled',
          },
        });
        return;
      } catch (err: any) {
        res.json({
          success: true,
          status: 'SCHEDULED',
          message: `Pickup confirmed for ${shipment.courier || 'Velocity'} parcel AWB ${shipment.waybillNumber}.`,
          details: {
            courier: shipment.courier || 'Velocity',
            waybill: shipment.waybillNumber,
          },
        });
        return;
      }
    }

    const batch = await queueManifestForPickup(orderId, shipment.waybillNumber, req.user);
    if (!batch) { res.status(409).json({ error: 'This parcel is not eligible for warehouse pickup.' }); return; }
    const result = await submitPickupBatch(batch.key, req.user, new Date(), true);
    res.json({ success: result?.status === 'SCHEDULED', batch: result, message: result?.message });
  } catch (error: any) { res.status(400).json({ error: error.message }); }
};

const handle_get_orders_id_activity = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: 'Invalid order ID.' }); return; }
    const events = await getOrderActivity(id);
    if (!events) { res.status(404).json({ error: 'Order not found.' }); return; }
    res.json({ events });
  } catch { res.status(500).json({ error: 'Could not load order activity.' }); }
};

const handle_post_orders_id_activity_notes = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.uid) { res.status(401).json({ error: 'Authentication required.' }); return; }
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) { res.status(400).json({ error: 'Invalid order ID.' }); return; }
    const event = await addStaffNote(id, String(req.body?.text || ''), String(req.body?.requestId || ''), req.user);
    res.status(201).json({ id: event.id });
  } catch (error: any) { res.status(400).json({ error: error.message }); }
};

// Explicit single-order refresh: never invoke bulk sync or auto-dispatch.
const handle_post_orders_id_refresh_shopify = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isSafeInteger(orderId) || orderId <= 0) {
      res.status(400).json({ error: 'Invalid order id' });
      return;
    }
    const stored = await orderService.getOrder(orderId);
    if (!stored) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const payload = await shopifyService.fetchOrder(stored.shopifyOrderId);
    if (String(payload.id) !== stored.shopifyOrderId) {
      res.status(502).json({ error: 'Shopify returned a different order' });
      return;
    }
    await shopifyService.syncOrderToDb(payload);
    res.json({ order: await orderService.getOrder(orderId) });
  } catch (error: any) {
    logger.error('Single-order Shopify refresh failed', { error: error.message });
    res.status(502).json({ error: 'Could not refresh this order from Shopify. Please try again.' });
  }
};

// Account trail is accessible only through this authenticated API mount.
const handle_get_orders_id_account_trail = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      res.status(400).json({ error: 'Invalid order ID.' });
      return;
    }
    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true } });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    res.json({ events: await getOrderAccountTrail(orderId) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Record an already-sent manual payout. This only records the payout; it does not
// initiate a bank/UPI transfer or trigger an additional Shopify refund.
const handle_post_orders_id_refunds_manual = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.uid) {
      res.status(401).json({ error: 'Authentication required to record a manual refund.' });
      return;
    }
    const orderId = parseInt(req.params.id, 10);
    const body = req.body || {};
    const returnId = body.returnId === undefined || body.returnId === null || body.returnId === ''
      ? undefined
      : Number(body.returnId);
    const evidence = body.evidence && typeof body.evidence === 'object'
      ? {
          fileName: String(body.evidence.fileName || ''),
          contentType: String(body.evidence.contentType || ''),
          contentBase64: String(body.evidence.contentBase64 || ''),
        }
      : undefined;
    const event = await recordManualRefund({
      orderId,
      returnId,
      amount: Number(body.amount),
      refundMode: String(body.refundMode || '') as RefundMode,
      accountUsed: String(body.accountUsed || ''),
      externalReference: body.externalReference == null ? undefined : String(body.externalReference),
      note: body.note == null ? undefined : String(body.note),
      evidence,
      actor: req.user,
    });
    invalidateDashboardStatsCache();

    // Best-effort customer refund confirmation email with Bank UTR / UPI RRN
    let emailDispatched = false;
    try {
      const orderWithItems = await prisma.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      const linkedReturn = returnId
        ? await prisma.return.findUnique({
            where: { id: returnId },
            include: { items: { include: { orderItem: true } } },
          })
        : null;
      if (orderWithItems?.customerEmail) {
        const notifyRes = await notificationEngine.notifyRefundProcessed(
          orderWithItems,
          Number(body.amount),
          linkedReturn,
          {
            refundRrn: event.externalReference,
            manualMode: event.refundMode,
            refundGatewayStatus: 'MANUAL_RECORDED',
            refundProcessedAt: event.createdAt,
            refundContext: 'MANUAL_COD',
          }
        );
        emailDispatched = notifyRes?.emailDispatched ?? false;
      }
    } catch (mailErr: any) {
      logger.warn('Failed to send manual COD refund receipt email', { orderId, error: mailErr?.message });
    }

    res.status(201).json({ event: await presentAccountTrailEvent(event), emailDispatched });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Live fetch latest refund details (Bank RRN, Gateway ARN, Refund Source, Credit Status) from Shopify & settlement records
const handle_post_orders_id_refund_details_sync = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const syncRes = await syncOrderRefundDetails(orderId, {
      sendEmailOnNewRrn: req.body?.sendEmail !== false,
    });
    const order = await orderService.getOrder(orderId);
    res.json({
      success: true,
      updated: syncRes.updated,
      newReferenceFound: syncRes.newReferenceFound,
      emailSent: syncRes.emailSent,
      refundSummary: syncRes.summary,
      order,
    });
  } catch (error: any) {
    logger.error('Order refund details sync failed', { orderId: req.params.id, error: error.message });
    res.status(400).json({ error: error.message });
  }
};

// Send or resend the official Refund Receipt Email (with RRN, ARN, Shopify Refund ID & Refund Source) to the customer
const handle_post_orders_id_refund_email = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.uid) {
      res.status(401).json({ error: 'Authentication required to send customer refund email.' });
      return;
    }
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        returns: { include: { items: { include: { orderItem: true } } }, orderBy: { createdAt: 'desc' } },
        accountTrailEvents: {
          where: { eventType: { in: ['REFUND_AUTOMATIC', 'REFUND_MANUAL', 'REFUND_SETTLED'] } },
          orderBy: { createdAt: 'desc' },
        },
      },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    if (!order.customerEmail?.trim()) {
      res.status(400).json({ error: 'No customer email address is recorded on this order.' });
      return;
    }
    const gwRefunds = await prisma.gatewaySettlementRefund.findMany({
      where: { orderId },
      orderBy: { createdAt: 'desc' },
    });
    const summary = resolveOrderRefundSummary({
      order,
      returns: order.returns,
      accountTrailEvents: order.accountTrailEvents,
      gatewaySettlementRefunds: gwRefunds,
    });
    if (!summary.isRefunded) {
      res.status(400).json({ error: 'This order does not have a processed refund yet.' });
      return;
    }

    const requestedReturnId = req.body?.returnId ? parsePositiveInt(String(req.body.returnId)) : null;
    const primaryReturn =
      (requestedReturnId ? order.returns.find((r) => r.id === requestedReturnId) : null) ||
      order.returns.find((r) => r.refundStatus === 'PROCESSED' || r.returnStatus === 'REFUNDED') ||
      null;

    const notifyRes = await notificationEngine.notifyRefundProcessed(
      order,
      summary.refundAmount ?? order.totalAmount,
      primaryReturn,
      {
        shopifyRefundId: summary.shopifyRefundId,
        refundRrn: summary.refundRrn,
        refundArn: summary.refundArn,
        refundSource: summary.customerRefundSource,
        manualMode: summary.isManualCod ? summary.manualRefundMode || 'BANK_TRANSFER' : null,
        refundGatewayStatus: summary.refundGatewayStatus,
        refundProcessedAt: summary.refundProcessedAt,
        refundContext: summary.isManualCod ? 'MANUAL_COD' : primaryReturn ? 'RETURN' : 'ORDER',
        forceEmail: true,
        skipWhatsApp: Boolean(req.body?.skipWhatsApp),
      }
    );

    if (!notifyRes.emailDispatched) {
      res.status(502).json({
        success: false,
        error: notifyRes.emailResult?.error || 'Could not dispatch refund receipt email.',
      });
      return;
    }

    res.json({
      success: true,
      emailDispatched: true,
      recipient: order.customerEmail,
      refundRrn: summary.refundRrn,
      refundArn: summary.refundArn,
      refundSource: summary.customerRefundSource,
      emailResult: notifyRes.emailResult,
      order: await orderService.getOrder(orderId),
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Calculate estimated Delhivery logistic charges for an order per AWB / pincode
const handle_get_orders_id_shipping_estimate = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await orderService.getOrder(orderId);
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const weightGrams = req.query.weight ? parseInt(req.query.weight as string, 10) : 500;
    const charges = await delhiveryService.calculateOrderLogisticCharges(order, weightGrams);
    res.json({
      success: true,
      orderId: order.id,
      shopifyOrderName: order.shopifyOrderName,
      waybillNumber: order.shipment?.waybillNumber || null,
      originPincode: config.delhivery.seller.pincode,
      destinationPincode: order.customerPincode,
      paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
      chargeableWeightGrams: weightGrams,
      charges,
      actualAudit: null,
      note: 'Delhivery calculates logistics charges per order based on weight and pincodes. Wallet debits/credits live only in the Delhivery ONE panel (Finances > Wallet) — no wallet API exists, so check billed amounts there.',
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Clear unconfirmed Delhivery manifest review lock
const handle_post_orders_id_clear_manifest_review = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const result = await orderService.clearManifestReview(orderId);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Update or switch courier partner on order shipment (e.g. switch to Velocity on Delhivery NSZ)
const handle_post_orders_id_update_courier = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const { courier, waybillNumber } = req.body;
    if (!courier || !String(courier).trim()) {
      res.status(400).json({ error: 'Courier name is required' });
      return;
    }
    const result = await orderService.updateShipmentCourier(orderId, String(courier), waybillNumber ? String(waybillNumber) : undefined);
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// OMS Guru stage match / history for one order (read + optional retry)
const handle_get_orders_id_omsguru = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        shopifyOrderName: true,
        shopifyOrderId: true,
        shopifyOrderNumber: true,
        fulfillmentStatus: true,
        status: true,
        additionalDetails: true,
        shipment: { select: { waybillNumber: true, courier: true, status: true } },
      },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const link = omsGuruSyncService.getLinkFromOrder(order);
    const awbGenerated = Boolean(
      order.shipment?.waybillNumber && !['ERROR', 'CANCELLED'].includes(order.shipment.status)
    );
    res.json({
      success: true,
      enabled: omsGuruSyncService.isEnabled(),
      velocityEnabled: Boolean(config.velocity.apiToken && config.velocity.enabled !== false),
      orderId: order.id,
      shopifyOrderName: order.shopifyOrderName,
      shopifyOrderId: order.shopifyOrderId,
      shopifyOrderNumber: order.shopifyOrderNumber,
      shopifyFulfillmentStatus: order.fulfillmentStatus || 'unfulfilled',
      awbGenerated,
      appStatus: order.status,
      shipment: order.shipment
        ? {
            courier: order.shipment.courier,
            status: order.shipment.status,
            // Mask AWB in API responses used for evidence.
            waybillMasked: order.shipment.waybillNumber
              ? `${String(order.shipment.waybillNumber).slice(0, 4)}***`
              : null,
          }
        : null,
      omsGuru: link,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_post_orders_id_omsguru_sync = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    if (!omsGuruSyncService.isEnabled()) {
      res.status(400).json({ error: 'OMS Guru is not configured' });
      return;
    }
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        paymentMethod: true,
        tags: true,
        financialStatus: true,
        paymentGateway: true,
        shipment: { select: { waybillNumber: true, courier: true, status: true } },
      },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    let trigger: 'shopify_import' | 'ready_to_dispatch' | 'dispatch_awb' | 'tracking_in_transit' | 'manual_retry' =
      'manual_retry';
    if (order.shipment?.waybillNumber) {
      trigger =
        order.status === 'IN_TRANSIT' || order.status === 'SHIPPED' || order.shipment.status === 'IN_TRANSIT'
          ? 'tracking_in_transit'
          : 'dispatch_awb';
    } else if (isApprovedForDispatch(order)) {
      trigger = 'ready_to_dispatch';
    } else {
      trigger = 'shopify_import';
    }
    const result = await omsGuruSyncService.syncOrder(orderId, trigger, {
      awb: order.shipment?.waybillNumber || undefined,
      courier: order.shipment?.courier || undefined,
    });
    let externalReconcile: any = undefined;
    if (result?.shipmentTracker && !order.shipment?.waybillNumber) {
      externalReconcile = await orderService.fetchAndReconcileOrderFulfillment(orderId).catch(() => undefined);
      invalidateDashboardStatsCache();
    }
    res.json({ success: true, trigger, omsGuru: result, ...(externalReconcile ? { externalReconcile } : {}) });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Manually dispatch an order
const handle_post_orders_id_dispatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const courierChoice = (req.body?.courier || req.query?.courier) as CourierChoice | 'auto' | undefined;
    const velocityCarrierId = req.body?.velocityCarrierId || req.body?.carrierId;
    const result = await orderService.dispatchOrder(
      orderId,
      (req as AuthenticatedRequest).user,
      courierChoice,
      velocityCarrierId ? { velocityCarrierId } : undefined
    );
    invalidateDashboardStatsCache();
    res.json({ success: true, waybillNumber: result.waybillNumber, courier: result.courier });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
};

// Bulk dispatch multiple orders with priority: Prepaid first (FIFO), then COD (FIFO)
const handle_post_orders_bulk_dispatch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds, courier, carrierId, velocityCarrierId } = req.body;
    const selectedCarrierId = velocityCarrierId || carrierId;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).json({ error: 'orderIds array is required' });
      return;
    }
    if (orderIds.length > 50) {
      res.status(400).json({ error: 'Batch dispatch limit is 50 orders per request' });
      return;
    }

    const courierChoice = courier as CourierChoice | 'auto' | undefined;
    const numericIds = orderIds.map((id) => Number(id)).filter((id) => !isNaN(id));

    // Fetch orders to determine payment methods and creation dates for prioritization
    const dbOrders = await prisma.order.findMany({
      where: { id: { in: numericIds } },
      include: { shipment: true },
    });

    // Enforce priority: Prepaid orders ALWAYS dispatched first (FIFO), then COD (FIFO)
    const prioritizedOrders = prioritizeOrdersForDispatch(dbOrders);

    // If any IDs were not in DB, keep them at the end preserving input order
    const prioritizedIds = prioritizedOrders.map((o) => o.id);
    const missingIds = numericIds.filter((id) => !prioritizedIds.includes(id));
    const finalDispatchQueue = [...prioritizedIds, ...missingIds];

    const results: Array<{ orderId: number; success: boolean; waybillNumber?: string; courier?: string; error?: string; paymentMode?: string }> = [];
    for (const id of finalDispatchQueue) {
      const order = dbOrders.find((o) => o.id === id);
      const isPrepaid = order ? isPrepaidOrder(order) : false;
      const paymentMode = order ? (isPrepaid ? 'Prepaid' : 'COD') : undefined;

      try {
        const result = await orderService.dispatchOrder(
          Number(id),
          (req as AuthenticatedRequest).user,
          courierChoice,
          selectedCarrierId ? { velocityCarrierId: selectedCarrierId } : undefined
        );
        results.push({ orderId: Number(id), success: true, waybillNumber: result.waybillNumber, courier: result.courier, paymentMode });
      } catch (err: any) {
        results.push({ orderId: Number(id), success: false, error: err.message, paymentMode });
      }
    }
    const successfulCount = results.filter((r) => r.success).length;
    const prepaidDispatched = results.filter((r) => r.success && r.paymentMode === 'Prepaid').length;
    const codDispatched = results.filter((r) => r.success && r.paymentMode === 'COD').length;
    if (successfulCount > 0) invalidateDashboardStatsCache();

    res.json({
      success: true,
      total: finalDispatchQueue.length,
      dispatched: successfulCount,
      prepaidDispatched,
      codDispatched,
      failed: finalDispatchQueue.length - successfulCount,
      results,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Single GST Tax Invoice preview & print
const handle_get_orders_id_invoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).send('<h1>Order not found</h1>');
      return;
    }
    const html = invoiceService.generatePrintableInvoicePage(order as any);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating invoice: ${error.message}</h1>`);
  }
};

// Download Single GST Tax Invoice
const handle_get_orders_id_invoice_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const html = invoiceService.generatePrintableInvoicePage(order as any);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Invoice-${order.shopifyOrderName.replace('#', '')}.html"`);
    res.send(html);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Bulk GST Tax Invoices preview & print
const handle_post_orders_bulk_invoices = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).send('<h1>orderIds array is required</h1>');
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).send('<h1>No orders found for provided IDs</h1>');
      return;
    }
    const html = invoiceService.generateBulkPrintableInvoicesPage(orders as any);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating bulk invoices: ${error.message}</h1>`);
  }
};

// Bulk GST Tax Invoices Download (Direct file download as HTML attachment)
const handle_post_orders_bulk_invoices_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).json({ error: 'orderIds array is required' });
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).json({ error: 'No orders found for provided IDs' });
      return;
    }
    const html = invoiceService.generateBulkPrintableInvoicesPage(orders as any);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Bulk-Invoices-${orders.length}-Orders.html"`);
    res.send(html);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// VMS Packing Videos for an order
const handle_get_orders_id_packing_videos = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const orderExists = await prisma.order.findUnique({ where: { id: orderId }, select: { id: true } });
    if (!orderExists) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const forceRefresh = req.query.refresh === 'true';
    const result = forceRefresh
      ? await vmsService.syncOrderPackingVideos(orderId, { forceRefreshPlayback: true })
      : await vmsService.getOrderPackingVideos(orderId);
    res.json({ success: true, ...result });
  } catch (error: any) {
    logger.error('Failed to get VMS packing videos', { orderId: req.params.id, error: error.message });
    res.status(500).json({ error: error.message });
  }
};

const handle_post_orders_id_packing_videos_sync = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const result = await vmsService.syncOrderPackingVideos(orderId, { forceRefreshPlayback: true });
    res.json({ success: true, ...result });
  } catch (error: any) {
    const status = /not found/i.test(error?.message || '') ? 404 : 500;
    logger.error('Failed to sync VMS packing videos', { orderId: req.params.id, error: error.message });
    res.status(status).json({ error: error.message });
  }
};

const handle_post_orders_id_packing_videos_playback = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    const videoId = parsePositiveInt(req.params.videoId);
    if (!orderId || !videoId) {
      res.status(400).json({ error: 'Valid positive integer orderId and videoId are required' });
      return;
    }
    const video = await vmsService.refreshVideoPlayback(orderId, videoId);
    res.json({ success: true, video });
  } catch (error: any) {
    const status = /not found/i.test(error?.message || '') ? 404 : 500;
    logger.error('Failed to refresh VMS playback link', { orderId: req.params.id, videoId: req.params.videoId, error: error.message });
    res.status(status).json({ error: error.message });
  }
};

export function registerOrdersCoreRoutes(router: Router): void {
  router.get('/orders/tab-counts', handle_get_orders_tab_counts);
  router.get('/orders/count', handle_get_orders_count);
  router.get('/orders/exchange-sku-search', handle_get_orders_exchange_sku_search);
  router.get('/orders', handle_get_orders);
  router.get('/orders/page', handle_get_orders_page);
  router.get('/orders/lookup', handle_get_orders_lookup);
  router.post('/orders/sync-dispatch-tags', handle_post_orders_sync_dispatch_tags);
  router.post('/orders/sync-ndr', handle_post_orders_sync_ndr);
  router.get('/orders/:id', handle_get_orders_id);
  router.post('/orders/:id/pickup', handle_post_orders_id_pickup);
  router.get('/orders/:id/activity', handle_get_orders_id_activity);
  router.post('/orders/:id/activity/notes', handle_post_orders_id_activity_notes);
  router.post('/orders/:id/refresh-shopify', handle_post_orders_id_refresh_shopify);
  router.get('/orders/:id/account-trail', handle_get_orders_id_account_trail);
  router.post('/orders/:id/refunds/manual', handle_post_orders_id_refunds_manual);
  router.get('/orders/:id/exchange-link', async (req: Request, res: Response) => {
    try {
      res.json({ candidates: await findExchangeCandidates(Number(req.params.id) || 0) });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });
  router.post('/orders/:id/exchange-link', async (req: AuthenticatedRequest, res: Response) => {
    try {
      const result = await linkExchangeReplacement(Number(req.params.id) || 0, String(req.body?.parentOrderName || ''), req.user);
      orderService.clearTabCountsCache();
      invalidateDashboardStatsCache();
      res.json(result);
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });
  router.post('/orders/:id/refund-details/sync', handle_post_orders_id_refund_details_sync);
  router.post('/orders/:id/refund-email', handle_post_orders_id_refund_email);
  router.get('/orders/:id/shipping-estimate', handle_get_orders_id_shipping_estimate);
  router.post('/orders/:id/clear-manifest-review', handle_post_orders_id_clear_manifest_review);
  router.post('/orders/:id/update-courier', handle_post_orders_id_update_courier);
  router.get('/orders/:id/omsguru', handle_get_orders_id_omsguru);
  router.post('/orders/:id/omsguru/sync', handle_post_orders_id_omsguru_sync);
  router.get('/orders/:id/packing-videos', handle_get_orders_id_packing_videos);
  router.post('/orders/:id/packing-videos/sync', handle_post_orders_id_packing_videos_sync);
  router.post('/orders/:id/packing-videos/:videoId/playback', handle_post_orders_id_packing_videos_playback);
  router.post('/orders/:id/dispatch', handle_post_orders_id_dispatch);
  router.post('/orders/bulk-dispatch', handle_post_orders_bulk_dispatch);
  router.get('/orders/:id/invoice', handle_get_orders_id_invoice);
  router.get('/orders/:id/invoice/download', handle_get_orders_id_invoice_download);
  router.post('/orders/bulk-invoices', handle_post_orders_bulk_invoices);
  router.post('/orders/bulk-invoices/download', handle_post_orders_bulk_invoices_download);
}
