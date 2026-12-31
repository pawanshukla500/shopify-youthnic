import prisma from '../../database/prisma';
import notificationEngine from '../notifications/notification.service';
import logger from '../../utils/logger';
import { isVelocityCourier } from '../../utils/courier';
import { isExchangeReplacement, parseParentOrderRefFromExchange } from '../accounts/accounts-helpers';
import { isCodOrder, isExchangeReturn } from './refund-guard';

/**
 * Reverse AWBs are tracked with the same Delhivery scans as forward shipments.
 * Status moves on its own — warehouse staff do not mark pickup or transit.
 *
 * Delivered-to-warehouse becomes QC_PENDING. Refund still waits for the
 * warehouse scan so a courier "delivered" scan cannot refund a garment
 * that has not been inspected.
 */

export type CarrierReturnStatus = 'PICKUP_SCHEDULED' | 'PICKED_UP' | 'IN_TRANSIT' | 'QC_PENDING' | 'CANCELLED';

const RANK: Record<string, number> = {
  INITIATED: 0,
  PICKUP_SCHEDULED: 1,
  PICKED_UP: 2,
  IN_TRANSIT: 3,
  QC_PENDING: 4,
  RECEIVED: 4,
  QC_APPROVED: 5,
  QC_REJECTED: 5,
  REFUND_PENDING: 6,
  REFUNDED: 7,
  CANCELLED: 8,
};

/** Keeps the parent exchange return's exchangeForwardAwb in sync when a -EX-FWD replacement order gets a new AWB. */
export async function syncExchangeForwardAwbForReplacement(
  order: { shopifyOrderId?: string | null; shopifyOrderName?: string | null; paymentMethod?: string | null; tags?: string | null },
  waybillNumber?: string | null
): Promise<void> {
  const awb = (waybillNumber || '').trim();
  if (!awb || typeof prisma.return?.findFirst !== 'function' || typeof prisma.return?.update !== 'function') return;
  if (!isExchangeReplacement(order)) return;

  const { parentShopifyOrderId, parentOrderNames } = parseParentOrderRefFromExchange(order);
  const orderFilters: any[] = [];
  if (parentShopifyOrderId) orderFilters.push({ shopifyOrderId: parentShopifyOrderId });
  if (parentOrderNames.length > 0) orderFilters.push({ shopifyOrderName: { in: parentOrderNames } });
  if (orderFilters.length === 0) return;

  const ret = await prisma.return.findFirst({
    where: {
      isExchange: true,
      returnStatus: { not: 'CANCELLED' },
      order: orderFilters.length === 1 ? orderFilters[0] : { OR: orderFilters },
    },
    orderBy: { createdAt: 'desc' },
    select: { id: true, exchangeForwardAwb: true, exchangeForwardStatus: true },
  });
  if (ret && (ret.exchangeForwardAwb !== awb || ret.exchangeForwardStatus !== 'DISPATCHED')) {
    await prisma.return.update({
      where: { id: ret.id },
      data: { exchangeForwardAwb: awb, exchangeForwardStatus: 'DISPATCHED' },
    });
  }
}

export function mapCarrierScanToReturnStatus(
  statusType: string,
  status: string,
  remarks?: string
): CarrierReturnStatus | null {
  const kind = (statusType || '').toUpperCase();
  const label = (status || '').toUpperCase();
  const hint = `${label} ${(remarks || '').toUpperCase()}`;

  if (kind === 'CN' || label.includes('CANCEL')) return 'CANCELLED';

  if (
    kind === 'DL' &&
    (label === 'DELIVERED' || label.startsWith('DELIVERED') || label === 'DTO' || label.includes('DTO'))
  ) {
    return 'QC_PENDING';
  }

  if (
    label.includes('PICKED UP') ||
    label.includes('PICKUP DONE') ||
    label.includes('PICKEDUP')
  ) {
    return 'PICKED_UP';
  }
  if (kind === 'PU') return 'PICKED_UP';
  // Delhivery reverse PP scans are all before pickup: "Dispatched" is out for
  // pickup and "Pending" is a failed attempt, not a parcel in transit.
  if (kind === 'PP') return 'PICKUP_SCHEDULED';

  if (
    label.includes('IN TRANSIT') ||
    label === 'PENDING' ||
    label === 'DISPATCHED' ||
    label.includes('OUT FOR DELIVERY') ||
    kind === 'RT'
  ) {
    return 'IN_TRANSIT';
  }

  if (
    kind === 'PP' ||
    label.includes('MANIFEST') ||
    label.includes('NOT PICK') ||
    label === 'OPEN' ||
    label === 'SCHEDULED' ||
    hint.includes('PICKUP SCHEDULED')
  ) {
    return 'PICKUP_SCHEDULED';
  }

  return null;
}

export function shouldAdvanceReturnStatus(current: string, next: CarrierReturnStatus): boolean {
  if (current === next) return false;
  if (['REFUNDED', 'QC_APPROVED', 'QC_REJECTED', 'REFUND_PENDING'].includes(current)) return false;
  if (current === 'CANCELLED') return false;
  if (next === 'CANCELLED') return true;
  if (current === 'QC_PENDING' || current === 'RECEIVED') return false;
  return (RANK[next] ?? 0) > (RANK[current] ?? 0);
}

/**
 * Move the parent order only forward along the return lane, and only once
 * the forward shipment is already delivered (or the return lane has started).
 */
export function orderStatusForReturn(
  returnStatus: CarrierReturnStatus,
  currentOrderStatus: string,
  hasActiveReplacement = false
): string | null {
  if (currentOrderStatus === 'REFUNDED' || currentOrderStatus === 'CANCELLED') return null;

  if (returnStatus === 'CANCELLED') {
    if (currentOrderStatus === 'EXCHANGE_REQUESTED' && hasActiveReplacement) return null;
    return (currentOrderStatus === 'RETURN_REQUESTED' || currentOrderStatus === 'EXCHANGE_REQUESTED') ? 'DELIVERED' : null;
  }

  const target =
    returnStatus === 'PICKUP_SCHEDULED'
      ? (currentOrderStatus === 'EXCHANGE_REQUESTED' ? 'EXCHANGE_REQUESTED' : 'RETURN_REQUESTED')
      : returnStatus === 'QC_PENDING'
        ? 'RETURN_RECEIVED'
        : 'RETURN_DISPATCHED';

  const allowedFrom = new Set(['DELIVERED', 'RETURN_REQUESTED', 'EXCHANGE_REQUESTED', 'RETURN_DISPATCHED', 'RETURN_RECEIVED']);
  if (!allowedFrom.has(currentOrderStatus)) return null;

  const orderRank: Record<string, number> = {
    DELIVERED: 0,
    RETURN_REQUESTED: 1,
    EXCHANGE_REQUESTED: 1,
    RETURN_DISPATCHED: 2,
    RETURN_RECEIVED: 3,
    REFUNDED: 9,
  };
  if ((orderRank[target] ?? 0) <= (orderRank[currentOrderStatus] ?? 0)) return null;
  return target;
}

/** A reverse shipment the courier has not picked up yet. */
export const PRE_PICKUP_STATUSES = ['INITIATED', 'PICKUP_SCHEDULED'];

/**
 * Courier scan saying the reverse pickup was attempted and failed, or hit an
 * exception. A plain "rescheduled" is not a failure: our own Reschedule button
 * produces one.
 */
export function isPickupFailureScan(status: string, remarks?: string | null, statusType?: string | null): boolean {
  // Delhivery reverse: a PP (pre-pickup) scan with status "Pending" follows a failed attempt.
  if ((statusType || '').toUpperCase() === 'PP' && /^pending$/i.test((status || '').trim())) return true;
  const text = `${status || ''} ${remarks || ''}`.toLowerCase().replace(/[_-]+/g, ' ');
  return /pick ?up (failed|failure|exception|attempt(ed)? failed|not (done|completed|possible|attempted)|cancell?ed)|not picked|failed pick ?up|customer (not available|unavailable|refused|not reachable|denied)|address (incorrect|incomplete|not found|issue)|entry restricted|refused to hand ?over/.test(text);
}

type PickupRecord = {
  returnStatus: string;
  returnWaybillNumber?: string | null;
  carrier?: string | null;
  createdAt: Date | string;
  pickupScheduledAt?: Date | string | null;
  pickupIssue?: string | null;
  pickupActionAt?: Date | string | null;
};

/**
 * What the courier says about an AWB we asked it to cancel for a re-raise.
 * Velocity cancels asynchronously, so "cancel accepted" is not proof; this is.
 */
export function classifyCancelledAwbScan(statusType: string, status: string, remarks?: string | null): 'CANCELLED' | 'PICKED_UP' | 'PENDING' {
  // Velocity reports raw values like "in_transit" / "not_picked"; read them with the description.
  const type = (statusType || '').replace(/_/g, ' ');
  const text = `${status || ''} ${type}`.trim();
  const next = mapCarrierScanToReturnStatus(type, text, remarks || undefined);
  if (next === 'CANCELLED' || /cancel/i.test(`${text} ${remarks || ''}`)) return 'CANCELLED';
  if (next === 'PICKED_UP' || next === 'IN_TRANSIT' || next === 'QC_PENDING') return 'PICKED_UP';
  return 'PENDING';
}

/** Ops are alerted when the courier has not confirmed cancelling the old AWB within this time. */
export const CANCEL_CONFIRM_ALERT_MS = 24 * 3600_000;

/** A re-raise/reschedule claim older than this belongs to a dead process. */
export const PICKUP_ACTION_STALE_MS = 10 * 60 * 1000;

/** Current pickup issue text, or null. SLA breach counts even before the cron flags it. */
export function pickupIssueOf(record: PickupRecord, now: Date, slaHours: number): string | null {
  if (!PRE_PICKUP_STATUSES.includes(record.returnStatus) || !record.returnWaybillNumber) return null;
  if (record.pickupIssue) return record.pickupIssue;
  const since = new Date(record.pickupScheduledAt || record.createdAt).getTime();
  return now.getTime() - since > slaHours * 3600_000 ? `No pickup within ${slaHours}h of scheduling` : null;
}

export interface PickupActionState {
  issue: string | null;
  reraise: { enabled: boolean; reason: string };
  reschedule: { enabled: boolean; reason: string };
}

/** Whether Cancel & Re-raise / Reschedule may run, and the tooltip when not. */
export function pickupActionState(record: PickupRecord, now: Date, slaHours: number): PickupActionState {
  const issue = pickupIssueOf(record, now, slaHours);
  let blocked: string | null = null;
  if (!PRE_PICKUP_STATUSES.includes(record.returnStatus)) {
    blocked = 'The parcel is already picked up or the return is closed.';
  } else if (!record.returnWaybillNumber) {
    blocked = 'This return has no reverse AWB.';
  } else if (!issue) {
    blocked = `Enabled after a failed pickup attempt, a courier exception, or ${slaHours}h without pickup.`;
  } else if (record.pickupActionAt && now.getTime() - new Date(record.pickupActionAt).getTime() < PICKUP_ACTION_STALE_MS) {
    blocked = 'Another pickup action is already running for this return.';
  }
  const ok = { enabled: true, reason: issue || '' };
  const velocity = isVelocityCourier(record.carrier, null, record.returnWaybillNumber);
  return {
    issue,
    reraise: blocked ? { enabled: false, reason: blocked } : ok,
    reschedule: blocked
      ? { enabled: false, reason: blocked }
      : velocity
        ? { enabled: false, reason: 'Velocity has no API to reschedule a reverse pickup. Use Cancel & Re-raise.' }
        : ok,
  };
}

/** Tell the customer about a pickup issue once (claimed atomically across workers). */
export async function notifyPickupIssueOnce(returnId: number): Promise<boolean> {
  const claimed = await prisma.return.updateMany({
    where: { id: returnId, pickupIssue: { not: null }, pickupIssueNotifiedAt: null },
    data: { pickupIssueNotifiedAt: new Date() },
  });
  if (!claimed.count) return false;
  const record = await prisma.return.findUnique({ where: { id: returnId }, include: { order: true } });
  if (!record?.order) return false;
  try {
    await notificationEngine.notifyReturnPickupIssue(record.order, record);
  } catch (err: any) {
    logger.warn('Pickup-issue notification failed', { returnId, error: err.message });
  }
  return true;
}

/** What the customer is told once a reverse scan moves a return on. Every carrier path calls this. */
export async function notifyReturnProgress(
  record: { id: number; isExchange?: boolean | null; order: any },
  next: CarrierReturnStatus,
  waybill: string
): Promise<void> {
  // COD: ask for the UPI ID or bank account once the courier has the parcel, so
  // the refund is not waiting on the customer when it reaches the warehouse.
  if (['PICKED_UP', 'IN_TRANSIT', 'QC_PENDING'].includes(next) && isCodOrder(record.order) && !isExchangeReturn(record as any)) {
    try {
      // Lazy: the portal imports this module.
      const { requestCodRefundDetails } = await import('./return-portal');
      await requestCodRefundDetails(record.id);
    } catch (err: any) {
      logger.warn('COD refund details request after pickup failed', { returnId: record.id, error: err.message });
    }
  }

  if (next === 'QC_PENDING') {
    try {
      await notificationEngine.notifyReturnReceived(record.order, waybill);
    } catch (err: any) {
      logger.warn('Return-received notification failed', { waybill, error: err.message });
    }
  }
}

export interface ReturnCarrierScan {
  statusType?: string;
  status: string;
  location?: string;
  remarks?: string;
  scannedAt?: Date;
  history?: Array<{ status: string; statusType?: string; location?: string; dateTime?: string; remark?: string }>;
}

/**
 * Apply one Delhivery scan to the return that owns this waybill.
 * Returns false when the waybill is not a return (caller should keep looking).
 */
export async function applyReturnCarrierScan(waybill: string, scan: ReturnCarrierScan): Promise<'missing' | 'updated' | 'seen'> {
  const record = await prisma.return.findFirst({
    where: { returnWaybillNumber: waybill },
    include: { order: true },
  });
  if (!record) return 'missing';

  const next = mapCarrierScanToReturnStatus(scan.statusType || '', scan.status, scan.remarks);
  // An AWB we cancelled for Cancel & Re-raise reports "Cancelled" until the new
  // one is booked; that must not cancel the customer's return.
  const cancelledForReraise =
    Array.isArray(record.reverseShipmentHistory) && (record.reverseShipmentHistory as any[]).some((h) => h?.waybill === waybill);
  const advance = next && !(next === 'CANCELLED' && cancelledForReraise) ? shouldAdvanceReturnStatus(record.returnStatus, next) : false;
  const hasActiveReplacement = Boolean(record.isExchange && (record.exchangeForwardAwb || record.exchangeForwardShipmentId));
  const scannedAt = scan.scannedAt || new Date();
  const stillPrePickup = PRE_PICKUP_STATUSES.includes(record.returnStatus) && !(advance && next && !PRE_PICKUP_STATUSES.includes(next));
  // Only a scan newer than the last (re)schedule counts, so an old failure
  // does not re-flag a pickup that was just rescheduled.
  const pickupFailed =
    stillPrePickup &&
    !record.pickupIssue &&
    isPickupFailureScan(scan.status, scan.remarks, scan.statusType) &&
    (!record.pickupScheduledAt || scannedAt > record.pickupScheduledAt);
  const pickupIssueCleared = Boolean(record.pickupIssue) && !stillPrePickup;
  const orderStatus = advance && next ? orderStatusForReturn(next, record.order.status, hasActiveReplacement) : null;

  const previous = Array.isArray(record.trackingHistory) ? (record.trackingHistory as any[]) : [];
  const incoming = (scan.history && scan.history.length ? scan.history : [
    {
      status: scan.status,
      statusType: scan.statusType || '',
      location: scan.location || '',
      dateTime: (scan.scannedAt || new Date()).toISOString(),
      remark: scan.remarks,
    },
  ]).filter((row) => row?.status);
  const trackingHistory = [...previous];
  for (const row of incoming) {
    const duplicate = trackingHistory.some(
      (existing) => existing?.status === row.status && existing?.dateTime === row.dateTime
    );
    if (!duplicate) trackingHistory.push(row);
  }

  await prisma.return.update({
    where: { id: record.id },
    data: {
      ...(advance && next ? { returnStatus: next } : {}),
      returnShipmentStatus: scan.status || record.returnShipmentStatus,
      trackingStatus: scan.status || null,
      trackingLocation: scan.location || null,
      trackingUpdatedAt: new Date(),
      trackingHistory: trackingHistory.slice(-80) as any,
      ...(advance && next === 'PICKED_UP' && !record.pickedUpAt ? { pickedUpAt: new Date() } : {}),
      ...(pickupFailed
        ? { pickupIssue: `Courier: ${scan.status}${scan.remarks ? ` (${scan.remarks})` : ''}`.slice(0, 300), pickupIssueAt: new Date() }
        : {}),
      ...(pickupIssueCleared ? { pickupIssue: null, pickupIssueAt: null } : {}),
      ...(advance && next === 'QC_PENDING' && !record.receivedAt ? { receivedAt: new Date() } : {}),
      ...(orderStatus ? { order: { update: { status: orderStatus as any } } } : {}),
    },
  });

  if (advance) {
    await prisma.syncLog.create({
      data: {
        orderId: record.orderId,
        syncType: 'RETURN_TRACKING',
        status: 'SUCCESS',
        message: `Reverse AWB ${waybill}: ${scan.statusType || 'scan'} ${scan.status} → ${next}`,
      },
    });
    logger.info('Reverse shipment status updated from carrier scan', {
      waybill,
      returnId: record.id,
      from: record.returnStatus,
      to: next,
      orderStatus,
    });
  }

  if (pickupFailed) {
    logger.warn('Reverse pickup failed at courier', { waybill, returnId: record.id, status: scan.status, remarks: scan.remarks });
    await notifyPickupIssueOnce(record.id);
  }

  if (advance && next) await notifyReturnProgress(record, next, waybill);

  // Once the reverse pickup is done, provision the ₹0 <OrderID>-EX-FWD order
  // in Shopify & OMS Dispatch tab if it is still awaiting pickup.
  const effectiveReturnStatus = (advance && next ? next : record.returnStatus || '').toUpperCase();
  const pickupDone =
    Boolean(record.pickedUpAt) ||
    ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'QC_PENDING', 'QC_APPROVED'].includes(effectiveReturnStatus);
  if (record.isExchange && record.exchangeForwardStatus === 'PENDING' && pickupDone) {
    try {
      const { default: returnService } = await import('./return.service');
      await returnService.provisionExchangeForwardOrder(record.id, { requirePickupDone: true });
    } catch (err: any) {
      logger.warn('Failed to provision exchange forward order after reverse carrier scan', {
        returnId: record.id,
        waybill,
        error: err?.message,
      });
    }
  }

  return advance ? 'updated' : 'seen';
}
