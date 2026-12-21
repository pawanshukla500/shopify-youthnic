import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import axios from 'axios';
import orderService from '../modules/orders/order.service';
import { DISPATCH_THIS_TAG, classifyOrderTab, isActiveNdrOrder, isApprovedForDispatch, isCodConfirmed, isHighRtoCancel, isOrderConfirmed, isPrepaidConfirmed, isPrepaidOrder, prioritizeOrdersForDispatch } from '../modules/orders/order-tabs';
import returnService from '../modules/returns/return.service';
import { PortalError, revealRefundDetails } from '../modules/returns/return-portal';
import trackingService from '../modules/tracking/tracking.service';
import shopifyService from '../modules/shopify/shopify.service';
import paymentService from '../modules/payments/payment.service';
import delhiveryService from '../modules/delhivery/delhivery.service';
import { readSpreadsheet } from '../modules/accounts/spreadsheet';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { importDelhiveryRemittance, recordPaymentReceived, syncVelocityRemittance } from '../modules/accounts/reconciliation.service';
import { getOrderAccountTrail, presentAccountTrailEvent, recordAccountTrailEvent, type RefundMode } from '../modules/accounts/account-trail.service';
import { recordManualRefund } from '../modules/accounts/manual-refund.service';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import kwikengageService, { KwikEngageTriggerType } from '../modules/whatsapp/kwikengage.service';
import whatsappGatewayService from '../modules/whatsapp/whatsapp-gateway.service';
import gokwikService from '../modules/payments/gokwik.service';
import productService from '../modules/products/product.service';
import resendService, { EmailTemplateType } from '../modules/email/resend.service';
import emailLogService from '../modules/email/email-log.service';
import firebaseService from '../modules/firebase/firebase.service';
import emailAnalyzerService from '../modules/ai/email-analyzer.service';
import knowledgeLearnerService from '../modules/ai/knowledge-learner.service';
import metaLlmService from '../modules/ai/meta-llm.service';
import agentMemoryService from '../modules/ai/agent-memory.service';
import conversationAgentService from '../modules/ai/conversation-agent.service';
import shippingLabelService from '../modules/delhivery/shipping-label.service';
import invoiceService from '../modules/invoice/invoice.service';
import picklistService from '../modules/picklist/picklist.service';
import bulkPackService from '../modules/bulk-pack/bulk-pack.service';
import { isExpiredSignedUrl, isUsableHttpUrl } from '../utils/signed-url';
import { queueManifestForPickup, scheduleWaitingParcels, submitPickupBatch } from '../modules/delhivery/pickup-batch.service';
import { addStaffNote, getOrderActivity, recordOrderAction } from '../modules/orders/order-activity.service';
import returnScanService from '../modules/returns/return-scan.service';
import notificationEngine from '../modules/notifications/notification.service';
import {
  backfillStoredRefundDetails,
  extractPaymentInstrument,
  formatRefundSource,
  pickHigherRefundStage,
  resolveOrderRefundSummary,
  syncOrderRefundDetails,
  syncPendingRefundDetails,
} from '../modules/returns/refund-details';
import shippingRouterService, { CarrierPriority, CourierChoice } from '../modules/shipping/shipping-router.service';
import velocityService from '../modules/velocity/velocity.service';
import omsGuruSyncService from '../modules/omsguru/omsguru-sync.service';
import { isVelocityCourier, getTrackingUrl } from '../utils/courier';
import { mergePdfBuffers, create4x6FallbackPdf, create4x6InvoicePdf } from '../modules/shipping/pdf-merger';
import { analyticsService } from '../modules/analytics/analytics.service';
import { WORKFLOW_DESIGN_KEY, workflowDesignError } from '../modules/workflows/workflow-design';
import { downloadLabelBytes, loadFreshLabelPdf, parsePositiveInt } from './api-helpers';

// ─── Dashboard Stats & Analytics ─────────────────────────
let cachedDashboardStats: { data: any; expiresAt: number } | null = null;
const DASHBOARD_STATS_TTL_MS = 30_000;

export function invalidateDashboardStatsCache(): void {
  cachedDashboardStats = null;
}

// ─── Health ──────────────────────────────────────────────
const handle_get_health = (_req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
};

const handle_get_dashboard_stats = async (req: Request, res: Response): Promise<void> => {
  try {
    const period = typeof req.query.period === 'string' ? req.query.period.toLowerCase() : 'all';

    if (period === 'all' && cachedDashboardStats && Date.now() < cachedDashboardStats.expiresAt && req.query.fresh !== 'true') {
      res.json(cachedDashboardStats.data);
      return;
    }

    const now = new Date();
    const range = dashboardPeriodRange(period, now);
    const orderWhere: any = range.gte || range.lt ? { shopifyCreatedAt: range } : {};

    const [allOrders, shipments, returns, latestSettlement] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere,
        include: { items: true, shipment: true, returns: true },
        orderBy: { shopifyCreatedAt: 'desc' },
      }),
      prisma.shipment.findMany({
        include: { order: true },
      }),
      prisma.return.findMany({
        include: { items: true },
      }),
      prisma.gatewaySettlementBatch.findFirst({
        orderBy: { settlementDate: 'desc' },
        select: {
          batchId: true,
          gateway: true,
          settlementDate: true,
          netAmount: true,
          grossAmount: true,
          feeAmount: true,
          gstAmount: true,
          bankUtr: true,
          orderCount: true,
          refundCount: true,
          refundAmount: true,
          verificationStatus: true,
        },
      }),
    ]);

    const totalOrders = allOrders.length;
    const totalRevenue = allOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const averageOrderValue = totalOrders > 0 ? totalRevenue / totalOrders : 0;

    // Split COD vs Prepaid
    const codOrders = allOrders.filter(
      (o) => o.paymentMethod === 'COD' || o.paymentGateway?.toLowerCase().includes('cash')
    );
    const prepaidOrders = allOrders.filter(
      (o) => o.paymentMethod !== 'COD' && !o.paymentGateway?.toLowerCase().includes('cash')
    );

    const codCount = codOrders.length;
    const codRevenue = codOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const prepaidCount = prepaidOrders.length;
    const prepaidRevenue = prepaidOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const prepaidRatio = totalOrders > 0 ? (prepaidCount / totalOrders) * 100 : 0;
    const codRatio = totalOrders > 0 ? (codCount / totalOrders) * 100 : 0;

    const orderIdSet = period === 'all' ? null : new Set(allOrders.map((o) => o.id));
    const periodShipments = orderIdSet ? shipments.filter((s) => orderIdSet.has(s.orderId)) : shipments;
    const periodReturns = orderIdSet ? returns.filter((r) => orderIdSet.has(r.orderId)) : returns;

    // Delivery & Dispatches — same queues as the Orders page tabs.
    const tabOf = (order: (typeof allOrders)[number]) => classifyOrderTab(order);
    // "Payment Received" orders are delivered orders that also closed for accounts.
    const deliveredOrders = allOrders.filter((o) => tabOf(o) === 'delivered' || tabOf(o) === 'closed');
    const deliveredCount = deliveredOrders.length;
    const transitOrders = allOrders.filter((o) => tabOf(o) === 'transit');
    const activeShipments = transitOrders.length;
    const readyToDispatch = allOrders.filter((o) => tabOf(o) === 'dispatch').length;
    const prepaidPendingDispatch = allOrders.filter((o) => tabOf(o) === 'dispatch' && isPrepaidOrder(o));
    const readyToShip = allOrders.filter((o) => tabOf(o) === 'ready').length;
    const delayedDispatchOrders = allOrders.filter((o) => {
      if (tabOf(o) !== 'dispatch') return false;
      if (o.dispatchDelayed) return true;
      if (o.expectedDispatchAt) return new Date(o.expectedDispatchAt) < now;
      const orderAgeHours = (now.getTime() - new Date(o.shopifyCreatedAt).getTime()) / (1000 * 60 * 60);
      return orderAgeHours > 24;
    });
    const delayedDispatchCount = delayedDispatchOrders.length;
    const ndrExceptions = allOrders.filter((o) => isActiveNdrOrder(o)).length;
    const totalReturnsCount = periodReturns.length;
    const returnRate = totalOrders > 0 ? (totalReturnsCount / totalOrders) * 100 : 0;

    // 3-Way Reconciliation
    // 1. Delhivery COD
    const codCollected = periodShipments
      .filter((s) => s.paymentMode === 'COD' && s.codCollected)
      .reduce((sum, s) => sum + (s.codAmount || 0), 0);
    const codRemitted = periodShipments
      .filter((s) => s.paymentMode === 'COD' && s.codRemitted)
      .reduce((sum, s) => sum + (s.codRemittedAmount ?? s.codAmount ?? 0), 0);
    const codPendingRemittance = Math.max(0, codCollected - codRemitted);
    const codInTransit = Math.max(0, codRevenue - codCollected);

    // 2. GoKwik Prepaid
    const gokwikOrders = prepaidOrders.filter(
      (o) =>
        o.paymentGateway?.toLowerCase().includes('gokwik') ||
        o.salesChannel?.toLowerCase().includes('gokwik') ||
        o.sourceName === '249596116993'
    );
    const gokwikCount = gokwikOrders.length;
    const gokwikRevenue = gokwikOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const gokwikVerified = gokwikOrders.filter((o) => o.paymentVerified).length;
    const gokwikEstFees = gokwikRevenue * 0.02; // approx 2% MDR
    const gokwikEstPayout = Math.max(0, gokwikRevenue - gokwikEstFees);

    // 3. PhonePe Prepaid
    const phonepeOrders = prepaidOrders.filter((o) =>
      o.paymentGateway?.toLowerCase().includes('phonepe')
    );
    const phonepeCount = phonepeOrders.length;
    const phonepeRevenue = phonepeOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const phonepeVerified = phonepeOrders.filter((o) => o.paymentVerified).length;
    const phonepeEstFees = phonepeRevenue * 0.018; // approx 1.8% MDR
    const phonepeEstPayout = Math.max(0, phonepeRevenue - phonepeEstFees);

    // 4. Manual / Draft / Direct
    const otherOrders = allOrders.filter(
      (o) =>
        !codOrders.includes(o) &&
        !gokwikOrders.includes(o) &&
        !phonepeOrders.includes(o)
    );
    const otherCount = otherOrders.length;
    const otherRevenue = otherOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0);

    // Geographic Analysis
    const stateMap: Record<string, { count: number; revenue: number; cities: Set<string> }> = {};
    for (const o of allOrders) {
      const state = o.customerState?.trim() || 'Other';
      if (!stateMap[state]) {
        stateMap[state] = { count: 0, revenue: 0, cities: new Set() };
      }
      stateMap[state].count += 1;
      stateMap[state].revenue += o.totalAmount || 0;
      if (o.customerCity) stateMap[state].cities.add(o.customerCity);
    }
    const topStates = Object.entries(stateMap)
      .map(([state, data]) => ({
        state,
        orders: data.count,
        revenue: data.revenue,
        citiesCount: data.cities.size,
        percentage: totalOrders > 0 ? (data.count / totalOrders) * 100 : 0,
      }))
      .sort((a, b) => b.orders - a.orders)
      .slice(0, 6);

    // Operations Funnel Breakdown (5 Main Lifecycle Stages)
    const outForDeliveryOrders = transitOrders.filter(
      (o) =>
        o.status === 'OUT_FOR_DELIVERY' ||
        o.shipment?.status === 'OUT_FOR_DELIVERY' ||
        /out for delivery/i.test(o.shipment?.trackingStatus || '')
    );
    const outForDeliveryIds = new Set(outForDeliveryOrders.map((o) => o.id));
    const funnel = {
      intake: {
        total: allOrders.filter((o) => tabOf(o) === 'new').length,
        unverified: allOrders.filter((o) => tabOf(o) === 'new' && !o.paymentVerified).length,
      },
      warehouse: {
        dispatchPending: readyToDispatch,
        dispatched: readyToShip,
      },
      logistics: {
        shipped: transitOrders.filter(
          (o) => !outForDeliveryIds.has(o.id) && (o.status === 'SHIPPED' || o.shipment?.status === 'PICKED_UP')
        ).length,
        inTransit: transitOrders.filter(
          (o) =>
            !outForDeliveryIds.has(o.id) &&
            o.status !== 'SHIPPED' &&
            o.shipment?.status !== 'PICKED_UP'
        ).length,
        outForDelivery: outForDeliveryOrders.length,
      },
      finalMile: {
        delivered: deliveredCount,
        failedDelivery: allOrders.filter((o) => o.status === 'FAILED_DELIVERY').length,
        rtoInitiated: allOrders.filter((o) => o.status === 'RTO_INITIATED').length,
        rtoDelivered: allOrders.filter((o) => o.status === 'RTO_DELIVERED').length,
      },
      returns: {
        requested: allOrders.filter((o) => o.status === 'RETURN_REQUESTED').length,
        dispatched: allOrders.filter((o) => o.status === 'RETURN_DISPATCHED').length,
        received: allOrders.filter((o) => o.status === 'RETURN_RECEIVED').length,
        refunded: allOrders.filter((o) => o.status === 'REFUNDED').length,
      },
    };

    // Actionable Attention Items
    const actionItems = [];

    // Priority 0: Delayed Dispatch SLA Breach (>24h SLA)
    if (delayedDispatchCount > 0) {
      actionItems.push({
        id: 'delayed_dispatch_sla',
        priority: 'critical',
        category: '⚠️ SLA Breach Warning',
        title: `${delayedDispatchCount} order${delayedDispatchCount > 1 ? 's' : ''} overdue for dispatch (>24h SLA)!`,
        description: 'Orders have exceeded the 24-hour dispatch SLA without AWB generation. Dispatch via priority courier to prevent customer cancellation.',
        actionText: 'Resolve Overdue Orders',
        filterParam: 'filter=DELAYED_DISPATCH',
      });
    }

    // Priority 0.5: NDR Delivery Exceptions
    if (ndrExceptions > 0) {
      actionItems.push({
        id: 'ndr_delivery_exceptions',
        priority: 'critical',
        category: '🚨 NDR Delivery Exceptions',
        title: `${ndrExceptions} shipment${ndrExceptions > 1 ? 's' : ''} facing delivery failure / NDR!`,
        description: 'Courier reported delivery attempt failed or customer unavailable. Re-attempt delivery or mark RTO to safeguard inventory.',
        actionText: 'Resolve NDR Exceptions',
        filterParam: 'filter=NDR',
      });
    }

    // Priority 1: Prepaid orders needing immediate dispatch
    if (prepaidPendingDispatch.length > 0) {
      actionItems.push({
        id: 'prepaid_dispatch_needed',
        priority: 'critical',
        category: '⚡ Priority Dispatch',
        title: `${prepaidPendingDispatch.length} PREPAID order${prepaidPendingDispatch.length > 1 ? 's' : ''} awaiting immediate dispatch!`,
        description: 'Customer has paid in advance via GoKwik / UPI / PhonePe. Dispatch immediately via partner couriers to meet SLA.',
        actionText: 'Dispatch Prepaid Orders',
        filterParam: 'filter=PREPAID_DISPATCH',
      });
    }

    if (readyToDispatch > 0) {
      actionItems.push({
        id: 'dispatch_queue',
        priority: 'high',
        category: 'Fulfillment',
        title: `${readyToDispatch} order${readyToDispatch > 1 ? 's' : ''} ready for carrier manifest`,
        description: 'New orders require AWB generation and shipping labels to be printed.',
        actionText: 'View Dispatch Queue',
        filterParam: 'status=NEW',
      });
    }
    const unconfirmedIntake = allOrders.filter(
      (o) => tabOf(o) === 'new' && !isApprovedForDispatch(o) && !isHighRtoCancel(o)
    );
    const unconfirmedPrepaidIntake = unconfirmedIntake.filter((o) => isPrepaidOrder(o));
    if (unconfirmedPrepaidIntake.length > 0) {
      actionItems.push({
        id: 'unconfirmed_prepaid_intake',
        priority: 'high',
        category: 'Order Confirmation',
        title: `${unconfirmedPrepaidIntake.length} prepaid order${unconfirmedPrepaidIntake.length > 1 ? 's' : ''} awaiting manual #CONFIRMED tag`,
        description: 'Confirm prepaid orders manually to add #CONFIRMED on Shopify and move them to Ready to Dispatch.',
        actionText: 'Confirm Prepaid Orders',
        filterParam: 'tab=new',
      });
    }
    const unverifiedPrepaid = allOrders.filter(
      (o) => !o.paymentVerified && o.paymentMethod !== 'COD' && o.status === 'NEW'
    );
    if (unverifiedPrepaid.length > 0) {
      actionItems.push({
        id: 'unverified_prepaid',
        priority: 'critical',
        category: 'Payment Risk',
        title: `${unverifiedPrepaid.length} prepaid order${unverifiedPrepaid.length > 1 ? 's' : ''} unverified`,
        description: 'Orders need gateway transaction verification before generating shipping labels.',
        actionText: 'Verify Payments',
        filterParam: 'verified=false',
      });
    }
    const qcPendingReturns = periodReturns.filter(
      (r) => r.returnStatus === 'RECEIVED' || (r.returnStatus as string) === 'QC_PENDING'
    );
    if (qcPendingReturns.length > 0) {
      actionItems.push({
        id: 'qc_pending',
        priority: 'medium',
        category: 'Returns & QC',
        title: `${qcPendingReturns.length} return package${qcPendingReturns.length > 1 ? 's' : ''} awaiting QC scan`,
        description: 'Returned packages received at Surat warehouse pending quality check.',
        actionText: 'Open QC Scanner',
        filterParam: 'tab=returns',
      });
    }
    if (codPendingRemittance > 0) {
      actionItems.push({
        id: 'cod_remittance',
        priority: 'medium',
        category: 'Finance',
        title: `₹${codPendingRemittance.toFixed(2)} COD remittance outstanding`,
        description: 'Cash collected by Delhivery delivery executives pending payout cycle.',
        actionText: 'Reconcile Remittance',
        filterParam: 'gateway=cod',
      });
    }

    // Calculate total estimated logistics charges across all orders
    const totalEstimatedLogisticsCost = Math.round(
      allOrders.reduce((sum, o) => {
        const rate = delhiveryService.calculateRateCardMatrix({
          mode: (config.delhivery.shippingMode === 'Express' ? 'E' : 'S') as 'E' | 'S',
          chargeableWeightGrams: 500,
          originPincode: config.delhivery.seller.pincode,
          destinationPincode: o.customerPincode,
          shipmentStatus: 'Delivered',
          paymentType: o.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
          codAmount: o.paymentMethod === 'COD' ? o.totalAmount : 0,
        });
        return sum + rate.totalAmount;
      }, 0) * 100
    ) / 100;

    const [carrierPriority, autoFailoverSetting] = await Promise.all([
      shippingRouterService.getCarrierPriority(),
      prisma.setting.findUnique({ where: { key: 'shipping_auto_failover' } }),
    ]);
    const delhiveryShipments = periodShipments.filter(
      (s) => !isVelocityCourier(s.courier, s.labelUrl, s.waybillNumber)
    );
    const velocityShipments = periodShipments.filter(
      (s) => isVelocityCourier(s.courier, s.labelUrl, s.waybillNumber)
    );

    const carriers = {
      priority: carrierPriority,
      activePriority: carrierPriority,
      autoFailover: autoFailoverSetting?.value !== 'false',
      delhivery: {
        name: 'Delhivery Express',
        total: delhiveryShipments.length,
        totalShipments: delhiveryShipments.length,
        inTransit: delhiveryShipments.filter((s) => s.status === 'IN_TRANSIT').length,
        delivered: delhiveryShipments.filter((s) => s.status === 'DELIVERED').length,
        ndr: delhiveryShipments.filter((s) => s.status === 'FAILED').length,
        configured: Boolean(config.delhivery.apiToken),
        status: config.delhivery.apiToken ? 'CONNECTED' : 'STANDBY',
      },
      velocity: {
        name: 'Velocity Shipping',
        total: velocityShipments.length,
        totalShipments: velocityShipments.length,
        inTransit: velocityShipments.filter((s) => s.status === 'IN_TRANSIT').length,
        delivered: velocityShipments.filter((s) => s.status === 'DELIVERED').length,
        ndr: velocityShipments.filter((s) => s.status === 'FAILED').length,
        configured: Boolean(config.velocity.apiToken),
        status: config.velocity.apiToken ? 'CONNECTED' : 'STANDBY',
      },
    };

    const payload = {
      success: true,
      timestamp: new Date().toISOString(),
      period,
      latestSettlement: latestSettlement
        ? {
            batchId: latestSettlement.batchId,
            gateway: latestSettlement.gateway,
            settlementDate: latestSettlement.settlementDate.toISOString(),
            netAmount: Number(latestSettlement.netAmount),
            grossAmount: Number(latestSettlement.grossAmount),
            feeAmount: Number(latestSettlement.feeAmount),
            gstAmount: Number(latestSettlement.gstAmount),
            bankUtr: latestSettlement.bankUtr,
            orderCount: latestSettlement.orderCount,
            refundCount: latestSettlement.refundCount,
            refundAmount: Number(latestSettlement.refundAmount),
            verificationStatus: latestSettlement.verificationStatus,
          }
        : null,
      carriers,
      kpis: {
        totalRevenue,
        totalOrders,
        averageOrderValue,
        prepaidCount,
        prepaidRevenue,
        prepaidRatio,
        codCount,
        codRevenue,
        codRatio,
        readyToDispatch,
        prepaidPendingDispatchCount: prepaidPendingDispatch.length,
        delayedDispatchCount,
        activeShipments,
        deliveredCount,
        ndrExceptions,
        totalReturnsCount,
        returnRate,
        totalEstimatedLogisticsCost,
      },
      reconciliation: {
        delhiveryCod: {
          orderCount: codCount,
          totalAmount: codRevenue,
          collectedAmount: codCollected,
          remittedAmount: codRemitted,
          pendingRemittance: codPendingRemittance,
          inTransitAmount: codInTransit,
          settlementChannel: 'Delhivery Courier Cash Collection (Panel Remittance)',
          payoutSchedule: 'Weekly Delhivery Batch (T+4 to T+7)',
          estimatedCodFee: codCount * 38,
        },
        gokwikPrepaid: {
          orderCount: gokwikCount,
          totalAmount: gokwikRevenue,
          verifiedCount: gokwikVerified,
          unverifiedCount: gokwikCount - gokwikVerified,
          estimatedFees: gokwikEstFees,
          estimatedPayout: gokwikEstPayout,
          settlementChannel: 'GoKwik 1-Click Checkout',
          payoutSchedule: 'T+1 Business Day Direct Bank Payout',
        },
        phonepePrepaid: {
          orderCount: phonepeCount,
          totalAmount: phonepeRevenue,
          verifiedCount: phonepeVerified,
          unverifiedCount: phonepeCount - phonepeVerified,
          estimatedFees: phonepeEstFees,
          estimatedPayout: phonepeEstPayout,
          settlementChannel: 'PhonePe Payment Gateway (UPI / Cards)',
          payoutSchedule: 'T+1 Bank Settlement',
        },
        manualPrepaid: {
          orderCount: otherCount,
          totalAmount: otherRevenue,
          settlementChannel: 'Shopify Draft / Manual Orders',
          payoutSchedule: 'Offline / Manual Capture',
        },
      },
      funnel,
      topStates,
      actionItems,
      recentOrders: allOrders.slice(0, 10).map((o) => {
        const rate = delhiveryService.calculateRateCardMatrix({
          mode: (config.delhivery.shippingMode === 'Express' ? 'E' : 'S') as 'E' | 'S',
          chargeableWeightGrams: 500,
          originPincode: config.delhivery.seller.pincode,
          destinationPincode: o.customerPincode,
          shipmentStatus: 'Delivered',
          paymentType: o.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
          codAmount: o.paymentMethod === 'COD' ? o.totalAmount : 0,
        });
        return {
          id: o.id,
          shopifyOrderId: o.shopifyOrderId,
          shopifyOrderName: o.shopifyOrderName,
          customerName: o.customerName,
          customerCity: o.customerCity,
          customerState: o.customerState,
          customerPhone: o.customerPhone,
          totalAmount: o.totalAmount,
          currency: o.currency,
          status: o.status,
          paymentGateway: o.paymentGateway,
          paymentMethod: o.paymentMethod,
          paymentVerified: o.paymentVerified,
          salesChannel: o.salesChannel,
          itemsCount: o.items.length,
          waybillNumber: o.shipment?.waybillNumber || null,
          estimatedShippingCost: rate.totalAmount,
          shippingZone: rate.zone,
          shippingZoneCode: rate.zoneCode,
          shopifyCreatedAt: o.shopifyCreatedAt,
          createdAt: o.shopifyCreatedAt || o.createdAt,
        };
      }),
      delhiveryStatus: {
        tokenConfigured: Boolean(config.delhivery.apiToken),
        originPincode: config.delhivery.seller.pincode,
        originCity: config.delhivery.seller.city,
        originState: config.delhivery.seller.state,
      },
    };

    if (period === 'all') {
      cachedDashboardStats = {
        data: payload,
        expiresAt: Date.now() + DASHBOARD_STATS_TTL_MS,
      };
    }

    res.json(payload);
  } catch (error: any) {
    logger.error('Error calculating dashboard stats', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// ─── Reports & Analytics (Financial P&L, Couriers, State Breakdown, Account Strategist, Distribution) ───
const handle_get_reports_analytics = async (_req: Request, res: Response): Promise<void> => {
  try {
    const report = await analyticsService.computeComprehensiveAnalyticsReport();
    res.json(report);
  } catch (error: any) {
    logger.error('Error generating analytics report', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

const handle_post_reports_distribute = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await analyticsService.distributeAnalyticsReport(req.body);
    res.json(result);
  } catch (error: any) {
    logger.error('Error distributing analytics report', { error: error.message });
    res.status(400).json({ error: error.message });
  }
};

const handle_get_reports_distribution_history = async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 20;
    const history = await analyticsService.getDistributionHistory(limit);
    res.json({ success: true, history });
  } catch (error: any) {
    logger.error('Error fetching report distribution history', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

export function registerDashboardRoutes(router: Router): void {
  router.get('/health', handle_get_health);
  router.get('/dashboard/stats', handle_get_dashboard_stats);
  router.get('/reports/analytics', handle_get_reports_analytics);
  router.post('/reports/distribute', handle_post_reports_distribute);
  router.get('/reports/distribution-history', handle_get_reports_distribution_history);
}
