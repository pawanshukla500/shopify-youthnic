import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { recordAccountTrailEvent, type AccountTrailActor } from '../accounts/account-trail.writer';

/**
 * No-double-refund guardrail shared by every refund path (return QC refund,
 * direct order refund, manual COD payout):
 *   - a DB lock on the order row, so two PM2 workers or two admins cannot
 *     refund the same order at once (in-memory sets only cover one process)
 *   - our DB refund records and Shopify's existing refunds are checked first
 *   - a blocked attempt is refused with "Already refunded on [date] — Ref ID"
 *     and written to the account trail as REFUND_BLOCKED
 */

/** A refund lock older than this belongs to a process that died mid-refund. */
export const REFUND_LOCK_STALE_MS = 15 * 60 * 1000;

export interface ExistingRefund {
  at: Date | string | null;
  ref: string | null;
}

export class RefundBlockedError extends Error {
  constructor(message: string, readonly existing: ExistingRefund | null = null) {
    super(message);
    this.name = 'RefundBlockedError';
  }
}

/** Another refund for the same order holds the lock. */
export class RefundLockBusyError extends Error {
  constructor() {
    super('A refund for this order is already in progress.');
    this.name = 'RefundLockBusyError';
  }
}

/** Cash was collected at the door, so there is no payment to reverse. */
export const isCodOrder = (order: { paymentMethod?: string | null; paymentGateway?: string | null }): boolean =>
  order.paymentMethod === 'COD' || /cash/i.test(order.paymentGateway || '');

/** Every way a return says it is an exchange. An exchange is never refunded in money. */
export function isExchangeReturn(r: {
  isExchange?: boolean | null;
  returnReason?: string | null;
  order: { shopifyNote?: string | null; tags?: string | null; paymentMethod?: string | null };
}): boolean {
  return Boolean(
    r.isExchange ||
      /exchange/i.test(r.returnReason || '') ||
      /exchange/i.test(r.order.shopifyNote || '') ||
      (r.order.tags || '').includes('EXCHANGE') ||
      r.order.paymentMethod === 'EXCHANGE'
  );
}

export function alreadyRefundedMessage(existing: ExistingRefund): string {
  const at = existing.at ? new Date(existing.at) : null;
  const date =
    at && !Number.isNaN(at.getTime())
      ? new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' }).format(at)
      : 'an earlier date';
  return `Already refunded on ${date} — Ref ID ${existing.ref || 'not recorded'}`;
}

/**
 * The Shopify refund that blocks a new one, or null.
 *   - lineItemIds given (return refund): a refund that already covers one of those line items
 *   - otherwise (order refund): any refund that moved money
 * A refund carrying our own idempotency key is skipped: createRefund adopts it
 * instead of refunding again, so a retry after a lost response still completes.
 */
export function pickBlockingShopifyRefund(
  refunds: any[],
  opts: { lineItemIds?: number[]; ownKey?: string } = {}
): ExistingRefund | null {
  for (const refund of refunds || []) {
    if (opts.ownKey && typeof refund?.note === 'string' && refund.note.includes(`[${opts.ownKey}]`)) continue;
    // Payment-app gateways keep a refund "pending" while it settles; that money is already going back.
    const amount = (refund?.transactions || [])
      .filter((t: any) => t?.kind === 'refund' && (t.status === 'success' || t.status === 'pending'))
      .reduce((sum: number, t: any) => sum + (parseFloat(t.amount) || 0), 0);
    const lineIds = (refund?.refund_line_items || []).map((li: any) => Number(li?.line_item_id ?? li?.line_item?.id));
    const blocks = opts.lineItemIds ? lineIds.some((id: number) => opts.lineItemIds!.includes(id)) : amount > 0;
    if (blocks) return { at: refund.processed_at || refund.created_at || null, ref: String(refund.id) };
  }
  return null;
}

export async function findExistingShopifyRefund(
  shopifyOrderId: string,
  opts: { lineItemIds?: number[]; ownKey?: string } = {}
): Promise<ExistingRefund | null> {
  // Lazy: account-trail imports this module, and must not pull in the Shopify client at load.
  const { default: shopifyService } = await import('../shopify/shopify.service');
  const { refunds } = await shopifyService.fetchOrderRefundData(shopifyOrderId);
  return pickBlockingShopifyRefund(refunds, opts);
}

/**
 * A Cashfree transfer for this order that may still pay, or has paid and is not
 * in the books yet. `ignoreTransferId` is the one being booked right now.
 */
export async function findOpenPayout(orderId: number, ignoreTransferId?: string): Promise<ExistingRefund | null> {
  const payout = await prisma.refundPayout.findFirst({
    where: {
      orderId,
      ...(ignoreTransferId ? { transferId: { not: ignoreTransferId } } : {}),
      OR: [{ status: { in: ['SENDING', 'PENDING'] } }, { status: 'PAID', recordedAt: null }],
    },
  });
  return payout ? { at: payout.createdAt, ref: `Cashfree transfer ${payout.transferId} (${payout.status.toLowerCase()})` } : null;
}

/**
 * Completed refund already in our account trail for this order (or this
 * return), or a Cashfree transfer on its way for the order.
 */
export async function findExistingDbRefund(
  orderId: number,
  returnId?: number,
  opts: { ignoreTransferId?: string } = {}
): Promise<ExistingRefund | null> {
  const open = await findOpenPayout(orderId, opts.ignoreTransferId);
  if (open) return open;
  const event = await prisma.accountTrailEvent.findFirst({
    where: {
      orderId,
      ...(returnId ? { returnId } : {}),
      eventType: { in: ['REFUND_AUTOMATIC', 'REFUND_MANUAL'] },
      status: 'COMPLETED',
    },
    orderBy: { createdAt: 'asc' },
  });
  return event ? { at: event.createdAt, ref: event.externalReference || `trail #${event.id}` } : null;
}

/** Write a refused refund attempt to the account trail. Never throws. */
export async function logBlockedRefund(input: {
  orderId: number;
  returnId?: number | null;
  actor?: AccountTrailActor | null;
  source: string;
  message: string;
  amount?: number | null;
  existing?: ExistingRefund | null;
}): Promise<void> {
  try {
    await recordAccountTrailEvent({
      orderId: input.orderId,
      returnId: input.returnId ?? undefined,
      eventType: 'REFUND_BLOCKED',
      actorType: input.actor?.uid ? 'USER' : 'SYSTEM',
      actor: input.actor || { name: 'OMS automation', role: 'SYSTEM' },
      source: input.source,
      status: 'BLOCKED',
      amount: input.amount ?? null,
      note: input.message.slice(0, 1000),
      metadata: input.existing ? { existingRef: input.existing.ref, existingAt: input.existing.at } : undefined,
    });
  } catch (err: any) {
    logger.warn('Blocked refund attempt was not written to the account trail', { orderId: input.orderId, error: err.message });
  }
}

/**
 * Run fn while holding the order's refund lock. A second caller, in any
 * worker, is refused instead of refunding the order a second time.
 */
export async function withOrderRefundLock<T>(orderId: number, fn: () => Promise<T>): Promise<T> {
  const claimedAt = new Date();
  const claimed = await prisma.order.updateMany({
    where: {
      id: orderId,
      OR: [{ refundLockedAt: null }, { refundLockedAt: { lt: new Date(claimedAt.getTime() - REFUND_LOCK_STALE_MS) } }],
    },
    data: { refundLockedAt: claimedAt },
  });
  if (!claimed.count) throw new RefundLockBusyError();
  try {
    return await fn();
  } finally {
    // Release only our own claim: if it went stale and another refund took
    // the lock, clearing it would let a third caller in.
    await prisma.order.updateMany({ where: { id: orderId, refundLockedAt: claimedAt }, data: { refundLockedAt: null } }).catch(() => undefined);
  }
}
