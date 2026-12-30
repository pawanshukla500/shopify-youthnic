import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import {
  classifyOrderTab,
  DISPATCH_SLA_CLOSED_STATUSES,
  isActiveNdrOrder,
  isPrepaidOrder,
  resolveCourierStage,
  summarizeDispatchSla,
} from '../modules/orders/order-tabs';
import delhiveryService from '../modules/delhivery/delhivery.service';
import { isDuplicateDraft, isExchangeReplacement, isRealSaleOrder } from '../modules/accounts/accounts-helpers';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import shippingRouterService from '../modules/shipping/shipping-router.service';
import { isVelocityCourier } from '../utils/courier';
import { analyticsService } from '../modules/analytics/analytics.service';
import { buildDailyTrend } from '../modules/analytics/daily-trend';
import {
  classifyAnalyticsOutcome,
  orderPaymentReceipt,
  orderUnitQty,
  normalizeIndianState,
} from '../modules/analytics/order-metrics';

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

    const hasRangeFilter = Boolean(range.gte || range.lt);
    const [allOrders, shipments, returns, latestSettlement] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere,
        include: { items: true, shipment: true, returns: true },
        orderBy: { shopifyCreatedAt: 'desc' },
      }),
      prisma.shipment.findMany({
        where: hasRangeFilter ? { order: orderWhere } : undefined,
        include: { order: true },
      }),
      prisma.return.findMany({
        where: hasRangeFilter ? { order: orderWhere } : undefined,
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

    // Exclude ₹0 exchange replacements and duplicate draft orders from revenue, payment mix & canonical totals
    // while keeping exchanges in operational dispatch/NDR queues and reporting excluded counts transparently.
    const exchangeOrders = allOrders.filter((o) => isExchangeReplacement(o));
    const duplicateDraftOrders = allOrders.filter((o) => !isExchangeReplacement(o) && isDuplicateDraft(o));
    const saleOrders = allOrders.filter((o) => isRealSaleOrder(o));
    const saleOrderIdSet = new Set(saleOrders.map((o) => o.id));
    const totalOrders = saleOrders.length;
    const saleOrdersCount = saleOrders.length;
    const round2 = (v: number) => Math.round(v * 100) / 100;
    const totalRevenue = round2(saleOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0));
    const totalQty = saleOrders.reduce((sum, o) => sum + orderUnitQty(o), 0);
    const totalDiscounts = round2(saleOrders.reduce((sum, o) => sum + (o.totalDiscounts || 0), 0));
    const totalShippingCollected = round2(saleOrders.reduce((sum, o) => sum + (o.totalShipping || 0), 0));
    const totalTax = round2(saleOrders.reduce((sum, o) => sum + (o.totalTax || 0), 0));
    const averageOrderValue = saleOrdersCount > 0 ? totalRevenue / saleOrdersCount : 0;

    // Split COD vs Prepaid using canonical isPrepaidOrder (handles C2P conversions; prepaidCount + codCount === totalOrders)
    const prepaidOrders = saleOrders.filter((o) => isPrepaidOrder(o));
    const codOrders = saleOrders.filter((o) => !isPrepaidOrder(o));

    const codCount = codOrders.length;
    const codRevenue = round2(codOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0));
    const prepaidCount = prepaidOrders.length;
    const prepaidRevenue = round2(prepaidOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0));
    const prepaidRatio = saleOrdersCount > 0 ? (prepaidCount / saleOrdersCount) * 100 : 0;
    const codRatio = saleOrdersCount > 0 ? (codCount / saleOrdersCount) * 100 : 0;

    const orderIdSet = period === 'all' ? null : new Set(allOrders.map((o) => o.id));
    const periodShipments = orderIdSet ? shipments.filter((s) => orderIdSet.has(s.orderId)) : shipments;
    const periodReturns = orderIdSet ? returns.filter((r) => orderIdSet.has(r.orderId)) : returns;

    // Mutually exclusive lifecycle partition of saleOrders (count, qty, amount all reconcile to total!)
    const lifecycle = {
      delivered: { count: 0, qty: 0, amount: 0 },
      open: { count: 0, qty: 0, amount: 0 },
      cancelled: { count: 0, qty: 0, amount: 0 },
      rto: { count: 0, qty: 0, amount: 0 },
      customerReturn: { count: 0, qty: 0, amount: 0 },
      total: { count: totalOrders, qty: totalQty, amount: totalRevenue },
    };

    let expectedCollectible = 0;
    let gatewayFeesDeducted = 0;
    let bankReceivedAmount = 0;
    let refundPendingOnLostAmount = 0;
    let pendingDeliveredUnremitted = 0;
    let pendingOpenInTransit = 0;

    const outcomeByOrderId = new Map<number, ReturnType<typeof classifyAnalyticsOutcome>>();
    for (const o of saleOrders) {
      const classified = classifyAnalyticsOutcome(o);
      outcomeByOrderId.set(o.id, classified);
      const qty = orderUnitQty(o);
      const amt = Number(o.totalAmount || 0);
      const bucket =
        classified.outcome === 'DELIVERED'
          ? lifecycle.delivered
          : classified.outcome === 'IN_TRANSIT'
          ? lifecycle.open
          : classified.outcome === 'CANCELLED'
          ? lifecycle.cancelled
          : classified.outcome === 'RTO'
          ? lifecycle.rto
          : lifecycle.customerReturn;
      bucket.count += 1;
      bucket.qty += qty;
      bucket.amount = round2(bucket.amount + amt);

      const receipt = orderPaymentReceipt(o);
      if (classified.outcome === 'DELIVERED' || classified.outcome === 'IN_TRANSIT') {
        expectedCollectible = round2(expectedCollectible + amt);
        bankReceivedAmount = round2(bankReceivedAmount + receipt.netReceived);
        gatewayFeesDeducted = round2(gatewayFeesDeducted + receipt.feeDeducted);
        if (classified.outcome === 'DELIVERED') {
          pendingDeliveredUnremitted = round2(pendingDeliveredUnremitted + receipt.pendingForCollectible);
        } else {
          pendingOpenInTransit = round2(pendingOpenInTransit + receipt.pendingForCollectible);
        }
      } else if (receipt.netReceived > 0) {
        // Unrefunded bank credit on Cancelled / RTO / Customer Return orders — reported separately so bankReceivedPercent stays <= 100%
        refundPendingOnLostAmount = round2(refundPendingOnLostAmount + receipt.netReceived);
      }
    }
    const pendingPaymentTotal = round2(pendingDeliveredUnremitted + pendingOpenInTransit);
    const bankReceivedPercent =
      expectedCollectible > 0
        ? Math.min(100, Math.round((bankReceivedAmount / expectedCollectible) * 1000) / 10)
        : 0;

    // Delivery & Dispatches — operational queues include exchanges so warehouse never misses a parcel.
    const tabOf = (order: (typeof allOrders)[number]) => classifyOrderTab(order);
    const deliveredCount = lifecycle.delivered.count;
    const transitOrders = allOrders.filter((o) => tabOf(o) === 'transit');
    const activeShipments = transitOrders.length;
    const readyToDispatch = allOrders.filter((o) => tabOf(o) === 'dispatch').length;
    const prepaidPendingDispatch = allOrders.filter((o) => tabOf(o) === 'dispatch' && isPrepaidOrder(o));
    const readyToShip = allOrders.filter((o) => tabOf(o) === 'ready').length;
    // Lateness is about what is waiting right now, so it ignores the period picker.
    const slaSummary = summarizeDispatchSla(
      hasRangeFilter
        ? await prisma.order.findMany({
            where: { status: { notIn: [...DISPATCH_SLA_CLOSED_STATUSES] as any } },
            include: { shipment: true, returns: true },
          })
        : allOrders,
      now
    );
    const delayedDispatchCount = slaSummary.prepaid.late + slaSummary.cod.late;
    const ndrExceptions = allOrders.filter((o) => isActiveNdrOrder(o)).length;
    // Exclude exchanges and cancelled returns from customer return totals; report exchanges separately.
    const customerReturns = periodReturns.filter(
      (r) => !r.isExchange && r.returnStatus !== 'CANCELLED' && saleOrderIdSet.has(r.orderId)
    );
    const exchangeReturnsCount = periodReturns.filter(
      (r) => Boolean(r.isExchange) && r.returnStatus !== 'CANCELLED'
    ).length;
    const exchangeQty = exchangeOrders.reduce((sum, o) => sum + orderUnitQty(o), 0);
    const totalReturnsCount = customerReturns.length;
    const returnRate = totalOrders > 0 ? (totalReturnsCount / totalOrders) * 100 : 0;

    // 4-Rail Payment & Bank Reconciliation (mutually exclusive: Delhivery COD, Velocity COD, GoKwik Prepaid, PhonePe Prepaid, Direct)
    const isVelOrder = (o: (typeof saleOrders)[number]) =>
      isVelocityCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber);

    const summarizeRail = (railOrders: typeof saleOrders) => {
      let totalAmount = 0;
      let collectibleAmount = 0;
      let receivedAmount = 0;
      let pendingAmount = 0;
      let collectedAmount = 0;
      let remittedAmount = 0;
      for (const o of railOrders) {
        const amt = Number(o.totalAmount || 0);
        totalAmount = round2(totalAmount + amt);
        const out = outcomeByOrderId.get(o.id)?.outcome;
        const receipt = orderPaymentReceipt(o);
        if (out === 'DELIVERED' || out === 'IN_TRANSIT') {
          collectibleAmount = round2(collectibleAmount + amt);
          receivedAmount = round2(receivedAmount + receipt.netReceived);
          pendingAmount = round2(pendingAmount + receipt.pendingForCollectible);
        }
        if (o.shipment?.codCollected) {
          collectedAmount = round2(collectedAmount + Number(o.shipment.codAmount || amt));
        }
        if (o.shipment?.codRemitted) {
          remittedAmount = round2(remittedAmount + Number(o.shipment.codRemittedAmount ?? o.shipment.codAmount ?? 0));
        }
      }
      return {
        orderCount: railOrders.length,
        totalAmount,
        collectibleAmount,
        receivedAmount,
        pendingAmount,
        collectedAmount,
        remittedAmount,
        pendingRemittance: round2(Math.max(0, collectedAmount - remittedAmount)),
        inTransitAmount: round2(Math.max(0, collectibleAmount - collectedAmount)),
      };
    };

    const velocityCodOrders = codOrders.filter((o) => isVelOrder(o));
    const delhiveryCodOrders = codOrders.filter((o) => !isVelOrder(o));
    const delhiveryCodStats = summarizeRail(delhiveryCodOrders);
    const velocityCodStats = summarizeRail(velocityCodOrders);

    // Mutually exclusive Prepaid partitions (PhonePe -> GoKwik/Easebuzz -> Direct/Manual)
    const gokwikOrders: typeof prepaidOrders = [];
    const phonepeOrders: typeof prepaidOrders = [];
    const otherOrders: typeof prepaidOrders = [];
    for (const o of prepaidOrders) {
      const gw = (o.paymentGateway || '').toLowerCase();
      const provider = (o.paymentProvider || '').toLowerCase();
      const channel = (o.salesChannel || '').toLowerCase();
      if (gw.includes('phonepe') || provider.includes('phonepe')) {
        phonepeOrders.push(o);
      } else if (
        gw.includes('gokwik') ||
        gw.includes('easebuzz') ||
        provider.includes('easebuzz') ||
        channel.includes('gokwik') ||
        o.sourceName === '249596116993'
      ) {
        gokwikOrders.push(o);
      } else {
        otherOrders.push(o);
      }
    }

    const gokwikStats = summarizeRail(gokwikOrders);
    const gokwikVerified = gokwikOrders.filter((o) => o.paymentVerified).length;
    const gokwikEstFees = round2(gokwikStats.totalAmount * 0.02);
    const gokwikEstPayout = round2(Math.max(0, gokwikStats.totalAmount - gokwikEstFees));

    const phonepeStats = summarizeRail(phonepeOrders);
    const phonepeVerified = phonepeOrders.filter((o) => o.paymentVerified).length;
    const phonepeEstFees = round2(phonepeStats.totalAmount * 0.018);
    const phonepeEstPayout = round2(Math.max(0, phonepeStats.totalAmount - phonepeEstFees));

    const otherStats = summarizeRail(otherOrders);

    // Geographic Analysis (normalized states + unit qty)
    const stateMap: Record<string, { count: number; qty: number; revenue: number; cities: Set<string> }> = {};
    for (const o of saleOrders) {
      const state = normalizeIndianState(o.customerState);
      if (!stateMap[state]) {
        stateMap[state] = { count: 0, qty: 0, revenue: 0, cities: new Set() };
      }
      stateMap[state].count += 1;
      stateMap[state].qty += orderUnitQty(o);
      stateMap[state].revenue = round2(stateMap[state].revenue + (o.totalAmount || 0));
      if (o.customerCity) stateMap[state].cities.add(o.customerCity.trim());
    }
    const topStates = Object.entries(stateMap)
      .map(([state, data]) => ({
        state,
        orders: data.count,
        qty: data.qty,
        revenue: data.revenue,
        citiesCount: data.cities.size,
        percentage: saleOrdersCount > 0 ? (data.count / saleOrdersCount) * 100 : 0,
      }))
      .sort((a, b) => b.orders - a.orders)
      .slice(0, 6);

    // Operations Funnel Breakdown — mutually exclusive partition of saleOrders (sum of all leaves === totalOrders)
    const funnel = {
      intake: { total: 0, unverified: 0 },
      warehouse: { dispatchPending: 0, dispatched: 0 },
      logistics: { shipped: 0, inTransit: 0, outForDelivery: 0 },
      finalMile: { delivered: 0, failedDelivery: 0, rtoInitiated: 0, rtoDelivered: 0, cancelled: 0 },
      returns: { requested: 0, dispatched: 0, received: 0, refunded: 0 },
    };

    for (const o of saleOrders) {
      const tab = tabOf(o);
      if (tab === 'new') {
        funnel.intake.total += 1;
        if (!o.paymentVerified) funnel.intake.unverified += 1;
      } else if (tab === 'dispatch') {
        funnel.warehouse.dispatchPending += 1;
      } else if (tab === 'ready') {
        funnel.warehouse.dispatched += 1;
      } else if (tab === 'transit') {
        if (isActiveNdrOrder(o)) {
          funnel.finalMile.failedDelivery += 1;
        } else if (
          o.status === 'OUT_FOR_DELIVERY' ||
          o.shipment?.status === 'OUT_FOR_DELIVERY' ||
          /out for delivery/i.test(o.shipment?.trackingStatus || '')
        ) {
          funnel.logistics.outForDelivery += 1;
        } else if (o.status === 'SHIPPED' || o.shipment?.status === 'PICKED_UP') {
          funnel.logistics.shipped += 1;
        } else {
          funnel.logistics.inTransit += 1;
        }
      } else if (tab === 'delivered' || tab === 'closed') {
        funnel.finalMile.delivered += 1;
      } else if (tab === 'cancel') {
        funnel.finalMile.cancelled += 1;
      } else {
        // tab === 'return' (RTO + customer returns + refunds)
        if (o.status === 'RTO_DELIVERED' || o.shipment?.status === 'RTO_DELIVERED') {
          funnel.finalMile.rtoDelivered += 1;
        } else if (o.status === 'RTO_INITIATED' || resolveCourierStage(o) === 'rto') {
          funnel.finalMile.rtoInitiated += 1;
        } else if (o.status === 'REFUNDED') {
          funnel.returns.refunded += 1;
        } else if (o.status === 'RETURN_RECEIVED') {
          funnel.returns.received += 1;
        } else if (o.status === 'RETURN_DISPATCHED') {
          funnel.returns.dispatched += 1;
        } else {
          funnel.returns.requested += 1;
        }
      }
    }

    // Calculate total logistics charges across manifested orders (prefer actual billed charges over rate-card estimate)
    const totalEstimatedLogisticsCost = round2(
      allOrders.reduce((sum, o) => {
        if (!o.shipment?.waybillNumber || o.shipment.status === 'CANCELLED') return sum;
        const actual = o.shipment.forwardCharge ?? o.shipment.netBilledCost ?? o.actualShippingCost;
        if (actual != null && actual > 0) return sum + actual + (o.shipment.rtoCharge || 0);
        const rate = delhiveryService.calculateRateCardMatrix({
          mode: (config.delhivery.shippingMode === 'Express' ? 'E' : 'S') as 'E' | 'S',
          chargeableWeightGrams: 500,
          originPincode: config.delhivery.seller.pincode,
          destinationPincode: o.customerPincode,
          shipmentStatus: 'Delivered',
          paymentType: isPrepaidOrder(o) ? 'Pre-paid' : 'COD',
          codAmount: isPrepaidOrder(o) ? 0 : o.totalAmount,
        });
        return sum + rate.totalAmount;
      }, 0)
    );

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
      excludedCounts: {
        exchanges: exchangeOrders.length,
        exchangeQty,
        exchangeReturns: exchangeReturnsCount,
        duplicateDrafts: duplicateDraftOrders.length,
      },
      kpis: {
        totalRevenue,
        totalOrders,
        totalQty,
        averageOrderValue,
        deliveredRevenue: lifecycle.delivered.amount,
        deliveredQty: lifecycle.delivered.qty,
        totalDiscounts,
        totalShippingCollected,
        totalTax,
        openCount: lifecycle.open.count,
        openQty: lifecycle.open.qty,
        openRevenue: lifecycle.open.amount,
        cancelledCount: lifecycle.cancelled.count,
        cancelledQty: lifecycle.cancelled.qty,
        cancelledRevenue: lifecycle.cancelled.amount,
        rtoCount: lifecycle.rto.count,
        rtoQty: lifecycle.rto.qty,
        rtoRevenue: lifecycle.rto.amount,
        customerReturnCount: lifecycle.customerReturn.count,
        customerReturnQty: lifecycle.customerReturn.qty,
        customerReturnRevenue: lifecycle.customerReturn.amount,
        exchangeOrdersCount: exchangeOrders.length,
        exchangeQty,
        exchangeReturnsCount,
        expectedCollectible,
        gatewayFeesDeducted,
        bankReceivedAmount,
        bankReceivedPercent,
        refundPendingOnLostAmount,
        pendingDeliveredUnremitted,
        pendingOpenInTransit,
        pendingPaymentTotal,
        prepaidCount,
        prepaidRevenue,
        prepaidRatio,
        codCount,
        codRevenue,
        codRatio,
        readyToDispatch,
        prepaidPendingDispatchCount: prepaidPendingDispatch.length,
        delayedDispatchCount,
        dispatchSla: slaSummary,
        activeShipments,
        deliveredCount,
        ndrExceptions,
        totalReturnsCount,
        returnRate,
        totalEstimatedLogisticsCost,
      },
      lifecycle,
      reconciliation: {
        delhiveryCod: {
          ...delhiveryCodStats,
          settlementChannel: 'Delhivery Courier Cash Collection (Panel Remittance)',
          payoutSchedule: 'Weekly Delhivery Batch (T+4 to T+7)',
          estimatedCodFee: delhiveryCodStats.orderCount * 38,
        },
        velocityCod: {
          ...velocityCodStats,
          settlementChannel: 'Velocity Courier Cash Collection (Direct API Remittance)',
          payoutSchedule: 'Automated Velocity Payout Cycle',
          estimatedCodFee: velocityCodStats.orderCount * 38,
        },
        gokwikPrepaid: {
          ...gokwikStats,
          verifiedCount: gokwikVerified,
          unverifiedCount: gokwikStats.orderCount - gokwikVerified,
          estimatedFees: gokwikEstFees,
          estimatedPayout: gokwikEstPayout,
          settlementChannel: 'GoKwik 1-Click Checkout (Easebuzz)',
          payoutSchedule: 'T+1 Business Day Direct Bank Payout',
        },
        phonepePrepaid: {
          ...phonepeStats,
          verifiedCount: phonepeVerified,
          unverifiedCount: phonepeStats.orderCount - phonepeVerified,
          estimatedFees: phonepeEstFees,
          estimatedPayout: phonepeEstPayout,
          settlementChannel: 'PhonePe Payment Gateway (UPI / Cards)',
          payoutSchedule: 'T+1 Bank Settlement',
        },
        manualPrepaid: {
          ...otherStats,
          settlementChannel: 'Shopify Draft / Direct Orders',
          payoutSchedule: 'Offline / Manual Capture',
        },
      },
      funnel,
      dailyTrend: buildDailyTrend(saleOrders, period, now),
      topStates,
      actionItems: [],
      recentOrders: allOrders.slice(0, 10).map((o) => {
        const unitQty = orderUnitQty(o);
        const rate = delhiveryService.calculateRateCardMatrix({
          mode: (config.delhivery.shippingMode === 'Express' ? 'E' : 'S') as 'E' | 'S',
          chargeableWeightGrams: 500,
          originPincode: config.delhivery.seller.pincode,
          destinationPincode: o.customerPincode,
          shipmentStatus: 'Delivered',
          paymentType: isPrepaidOrder(o) ? 'Pre-paid' : 'COD',
          codAmount: isPrepaidOrder(o) ? 0 : o.totalAmount,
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
          itemsCount: unitQty,
          totalQty: unitQty,
          isExchange: isExchangeReplacement(o),
          waybillNumber: o.shipment?.waybillNumber || null,
          estimatedShippingCost: o.shipment?.forwardCharge ?? o.shipment?.netBilledCost ?? rate.totalAmount,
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
const handle_get_reports_analytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const startDate = typeof req.query.startDate === 'string' && req.query.startDate.trim() ? req.query.startDate.trim() : undefined;
    const endDate = typeof req.query.endDate === 'string' && req.query.endDate.trim() ? req.query.endDate.trim() : undefined;
    const dateBasis = req.query.dateBasis === 'delivery' ? 'delivery' : 'order';
    const includeEmptyMonths = req.query.includeEmptyMonths === 'true' || req.query.includeEmptyMonths === '1';
    const accountsSearch = typeof req.query.accountsSearch === 'string' ? req.query.accountsSearch.trim() : undefined;
    const accountsSegment = typeof req.query.accountsSegment === 'string' ? req.query.accountsSegment.trim() : undefined;
    const accountsPage = req.query.accountsPage ? Math.max(1, parseInt(String(req.query.accountsPage), 10) || 1) : 1;
    const accountsLimit = req.query.accountsLimit ? Math.max(1, Math.min(500, parseInt(String(req.query.accountsLimit), 10) || 50)) : 50;
    const accountsAll = req.query.accountsAll === 'true' || req.query.accountsAll === '1';

    const report = await analyticsService.computeComprehensiveAnalyticsReport({
      startDate,
      endDate,
      dateBasis,
      includeEmptyMonths,
      accountsSearch,
      accountsSegment,
      accountsPage,
      accountsLimit,
      accountsAll,
    });
    res.json(report);
  } catch (error: any) {
    logger.error('Error generating analytics report', { error: error.message });
    res.status(400).json({ error: error.message });
  }
};

const handle_post_reports_distribute = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const result = await analyticsService.distributeAnalyticsReport({
      ...(req.body || {}),
      senderEmail: req.user?.email || req.body?.senderEmail,
    });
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
