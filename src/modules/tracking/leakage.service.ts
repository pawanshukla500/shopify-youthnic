/**
 * Leakage report: shipped orders that ended in NDR or RTO, why, and whose side
 * the miss is on. Courier reasons are refreshed from Velocity on request.
 */

import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { isVelocityCourier } from '../../utils/courier';
import velocityService from '../velocity/velocity.service';
import { isRealSaleOrder } from '../accounts/accounts-helpers';
import { dashboardPeriodRange } from '../accounts/settlement-summary';
import { paymentKind } from '../support/support-case';
import {
  betterReason,
  causeIn,
  classifyDeliveryFailure,
  LeakageRow,
  summarizeLeakage,
  velocityFailureReason,
} from './delivery-failure';

/** Tracking words that may mean a failed delivery; classifyDeliveryFailure makes the call. */
const FAILURE_WORDS = ['rto', 'origin', 'ndr', 'attempt', 'undeliver', 'attention', 'customer', 'fail'];

const orderPeriod = (period: string) => {
  const range = dashboardPeriodRange(period);
  return range.gte || range.lt ? { shopifyCreatedAt: range } : {};
};

async function failureCandidates(period: string) {
  return prisma.order.findMany({
    where: {
      ...orderPeriod(period),
      shipment: { is: { waybillNumber: { not: null } } },
      OR: [
        { status: { in: ['RTO_INITIATED', 'RTO_DELIVERED', 'FAILED_DELIVERY'] } },
        { shipment: { is: { status: { in: ['FAILED', 'RTO', 'RTO_DELIVERED'] } } } },
        ...FAILURE_WORDS.map((word) => ({
          shipment: { is: { trackingStatus: { contains: word, mode: 'insensitive' as const } } },
        })),
      ],
    },
    include: { shipment: { include: { trackingLogs: true } }, returns: true },
    orderBy: { shopifyCreatedAt: 'desc' },
  });
}

export async function loadLeakage(period = 'all') {
  const [orders, dispatched] = await Promise.all([
    failureCandidates(period),
    prisma.order.count({
      where: { ...orderPeriod(period), shipment: { is: { waybillNumber: { not: null }, status: { not: 'CANCELLED' } } } },
    }),
  ]);

  const rows: LeakageRow[] = orders.flatMap((order) => {
    const failure = classifyDeliveryFailure(order);
    if (!failure) return [];
    const shipment = order.shipment!;
    return [{
      ...failure,
      orderId: order.id,
      orderName: order.shopifyOrderName,
      orderDate: order.shopifyCreatedAt,
      dispatchedAt: order.dispatchedAt,
      customerName: order.customerName,
      city: order.customerCity,
      pincode: order.customerPincode,
      courier: shipment.courier,
      awb: shipment.waybillNumber!,
      payment: paymentKind(order),
      amount: order.totalAmount,
      isSale: isRealSaleOrder(order),
      freight: (shipment.forwardCharge || 0) + (shipment.rtoCharge || 0),
    }];
  });

  return { period, dispatched, summary: summarizeLeakage(rows), rows };
}

/** Velocity's shipment list is where the stated NDR/RTO reason lives. */
const LIST_STATUSES = ['ndr_raised', 'rto_initiated', 'rto_in_transit', 'rto_delivered'];
const MAX_LIST_PAGES = 10;
const MAX_TRACKED = 500;

export async function refreshVelocityReasons(period = 'all') {
  const orders = await failureCandidates(period);
  const shipments = new Map(
    orders
      .filter((order) => {
        const s = order.shipment;
        return classifyDeliveryFailure(order) && isVelocityCourier(s?.courier, s?.labelUrl, s?.waybillNumber);
      })
      .map((order) => [order.shipment!.waybillNumber!.trim(), order.shipment!])
  );

  const reasons = new Map<string, string>();
  const scanHistory = new Map<string, unknown[]>();
  const warnings: string[] = [];
  let answered = false;

  for (const status of shipments.size ? LIST_STATUSES : []) {
    try {
      for (let page = 1; page <= MAX_LIST_PAGES; page++) {
        const { data } = await velocityService.getShipmentsList({ page, per_page: 100, status });
        answered = true;
        for (const item of data) {
          const attr = item?.attributes || item || {};
          const awb = String(attr.tracking_number || attr.awb_code || attr.awb || '').trim();
          const reason = shipments.has(awb) ? velocityFailureReason(attr) : null;
          if (reason) reasons.set(awb, reason);
        }
        if (data.length < 100) break;
      }
    } catch (err: any) {
      warnings.push(`Shipment list (${status}): ${err.message}`);
    }
  }

  // Scans for the parcels that still have no recognised reason.
  const missing = [...shipments].filter(([awb, s]) => !causeIn(reasons.get(awb)) && !causeIn(s.failureReason)).map(([awb]) => awb);
  for (let offset = 0; offset < Math.min(missing.length, MAX_TRACKED); offset += 50) {
    try {
      const tracked = await velocityService.trackShipmentsBulk(missing.slice(offset, offset + 50));
      answered = true;
      for (const [awb, result] of Object.entries(tracked)) {
        const reason = betterReason(reasons.get(awb), velocityFailureReason(result.raw));
        if (reason) reasons.set(awb, reason);
        if (result.activities?.length) scanHistory.set(awb, result.activities);
      }
    } catch (err: any) {
      warnings.push(`Tracking: ${err.message}`);
    }
  }

  // Only the reason and scans are saved: a report refresh must not move order statuses or message customers.
  let updated = 0;
  for (const [awb, shipment] of shipments) {
    const reason = betterReason(shipment.failureReason, reasons.get(awb) ?? null);
    const history = scanHistory.get(awb);
    const data = {
      ...(reason && reason !== shipment.failureReason ? { failureReason: reason } : {}),
      ...(history ? { trackingHistory: history as any } : {}),
    };
    if (!Object.keys(data).length) continue;
    await prisma.shipment.update({ where: { id: shipment.id }, data });
    if (data.failureReason) updated++;
  }

  if (warnings.length) logger.warn('Velocity reason refresh had failures', { warnings });
  return {
    checked: shipments.size,
    updated,
    remaining: Math.max(0, missing.length - MAX_TRACKED),
    warnings,
    failed: shipments.size > 0 && !answered,
  };
}
