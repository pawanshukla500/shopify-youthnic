import { createHmac } from 'node:crypto';
import prisma from '../../database/prisma';
import { config } from '../../config';
import logger from '../../utils/logger';
import { recordManualRefund } from '../accounts/manual-refund.service';
import { recordAccountTrailEvent } from '../accounts/account-trail.writer';
import notificationEngine from '../notifications/notification.service';
import shopifyService, { matchShopifyLineItem, roundMoney } from '../shopify/shopify.service';
import whatsappGatewayService from '../whatsapp/whatsapp-gateway.service';
import { isPrepaidOrder } from '../orders/order-tabs';
import {
  alreadyRefundedMessage,
  findExistingDbRefund,
  findExistingShopifyRefund,
  isCodOrder,
  isExchangeReturn,
  RefundLockBusyError,
  withOrderRefundLock,
} from '../returns/refund-guard';
import { decryptRefundDetails, refundDetailsKey, reopenRefundDetails } from '../returns/return-portal';
import { lookupUpiId } from '../returns/upi-lookup';
import { cashfreeUsable, createTransfer, getTransfer, payoutsEnabled, type CashfreeTransfer } from './cashfree.client';

/**
 * Automatic COD refunds through Cashfree Payouts. See docs/CASHFREE_PAYOUTS.md.
 *
 * Money leaves only when every check here passes. The order's refund lock, a
 * unique open transfer per return and the stored transfer_id together keep one
 * return from being paid twice; an unclear answer from Cashfree is only ever
 * followed up by reading that transfer's status.
 */

/** An older received return may already have been paid by hand, so a person checks it. */
export const AUTO_PAYOUT_MAX_AGE_DAYS = 7;
export const MAX_PAYOUT_ATTEMPTS = 3;
/** Cashfree still not knowing a transfer after this means the request never arrived. */
const NOT_FOUND_AFTER_MS = 15 * 60 * 1000;
/** A return whose errorMessage starts with this is a person's to move; the run leaves it alone. */
const HELD = 'Cashfree payout';
const WAITING = `${HELD} waiting for approval:`;
const NOT_POSSIBLE = `${HELD} not possible:`;
/** Failures the customer can fix by sending their details again. */
const BENEFICIARY_CODES = new Set([
  'INVALID_BENE_VPA', 'VPA_INVALID', 'INVALID_ACCOUNT_FAIL', 'BANK_ACCOUNT_INVALID', 'INVALID_IFSC_FAIL', 'BANK_IFSC_INVALID',
  'ACCOUNT_DOES_NOT_EXIST', 'ACCOUNT_BLOCKED', 'NRE_ACCOUNT_FAIL', 'INVALID_PAYMENT_INSTRUMENT',
]);
const SYSTEM = { uid: 'cashfree-payouts', name: 'Cashfree Payouts', role: 'SYSTEM' };

export type PayoutOutcome = {
  status: 'PAID' | 'PENDING' | 'FAILED' | 'NEEDS_APPROVAL' | 'BLOCKED' | 'RETRY_LATER';
  message: string;
  /** The run should not try further returns (keys rejected, wallet empty). */
  stop?: boolean;
};

const load = (id: number) =>
  prisma.return.findUnique({
    where: { id },
    include: {
      order: { include: { items: true, shipment: true } },
      items: { include: { orderItem: true } },
      refundDetails: true,
      payouts: { orderBy: { createdAt: 'asc' } },
    },
  });

type PayoutReturn = NonNullable<Awaited<ReturnType<typeof load>>>;

/** Why this return can never be paid as things stand, or null. */
export function payoutBlocker(r: PayoutReturn): string | null {
  const order = r.order;
  if (isExchangeReturn(r)) return 'This is an exchange: the replacement is sent instead of money.';
  if (!isCodOrder(order) || isPrepaidOrder(order)) return 'This order was paid online: refund it to the original payment method.';
  if (r.returnStatus === 'CANCELLED' || r.returnStatus === 'QC_REJECTED' || r.issueDecision === 'REJECT') return 'This return was cancelled or rejected.';
  if (r.issueDecision === 'HOLD') return 'The owner put this refund on hold.';
  if (r.refundStatus === 'PROCESSED' || r.returnStatus === 'REFUNDED' || order.financialStatus === 'refunded' || order.status === 'REFUNDED') {
    return 'This return is already refunded.';
  }
  if (order.status === 'CANCELLED' || order.financialStatus === 'partially_paid') return 'Cancelled or part-paid orders are refunded by a person.';
  const ownerApproved = r.issueDecision === 'FULL_REFUND' || r.issueDecision === 'PARTIAL_REFUND';
  if (!r.receivedAt || (r.qcStatus !== 'APPROVED' && !ownerApproved)) return 'The return has not passed the warehouse check.';
  if (!order.deliveredAt && order.shipment?.status !== 'DELIVERED' && !r.pickedUpAt) return 'Nothing shows the customer received this order.';
  if (!r.items.length && r.issueDecision !== 'PARTIAL_REFUND') return 'The returned pieces are not recorded on this return.';
  if (!r.refundDetails?.encrypted || r.refundDetails.purgedAt) return 'The customer has not shared a UPI ID or bank account.';
  return null;
}

const nameTokens = (value: string) => value.toLowerCase().split(/[^\p{L}]+/u).filter((part) => part.length >= 3);

/** True when the account name shares a word with the customer's name. */
export function namesMatch(holder: string, customer: string): boolean {
  const wanted = new Set(nameTokens(customer));
  return nameTokens(holder).some((part) => wanted.has(part));
}

/** Why a person should look before this is paid, or null when it may go on its own. */
export function approvalReason(r: PayoutReturn, amount: number, details: { method: string; holder?: string }, now = Date.now()): string | null {
  if (details.method !== 'UPI') return 'bank transfers are checked by a person, because a wrong account number cannot be recalled.';
  if (!details.holder) return 'the UPI ID could not be verified.';
  if (!namesMatch(details.holder, r.order.customerName || '')) return `the UPI name "${details.holder}" does not match the customer.`;
  if (amount > config.cashfree.autoPayoutLimit) return `Rs. ${amount.toFixed(2)} is above the automatic limit of Rs. ${config.cashfree.autoPayoutLimit}.`;
  if (now - new Date(r.receivedAt!).getTime() > AUTO_PAYOUT_MAX_AGE_DAYS * 86400_000) {
    return `it was received more than ${AUTO_PAYOUT_MAX_AGE_DAYS} days ago; check it was not already paid by hand.`;
  }
  const last = r.payouts[r.payouts.length - 1];
  if (last && (r.payouts.length >= MAX_PAYOUT_ATTEMPTS || r.refundDetails!.updatedAt <= last.createdAt)) return 'an earlier payout failed.';
  return null;
}

/** The returned pieces only, at what was paid for them; never more than the order has left to refund. */
async function payoutAmount(r: PayoutReturn): Promise<number> {
  const events = await prisma.accountTrailEvent.findMany({
    where: { orderId: r.orderId, eventType: { in: ['REFUND_MANUAL', 'REFUND_AUTOMATIC'] }, status: 'COMPLETED' },
  });
  const left = roundMoney(r.order.totalAmount - events.reduce((sum, e) => sum + (e.amount || 0), 0));
  if (r.issueDecision === 'PARTIAL_REFUND') return Math.min(roundMoney(r.refundAmount || 0), left);

  const shopifyOrder = await shopifyService.fetchOrder(r.order.shopifyOrderId);
  const taken = new Set<number>();
  const lines = r.items.map((item) => {
    const line = matchShopifyLineItem(shopifyOrder.line_items, item.orderItem, taken);
    if (!line) throw new Error(`Could not match "${item.orderItem.title}" to a Shopify line item`);
    taken.add(line.id);
    return { lineItemId: line.id, quantity: item.quantity };
  });
  const ordered = r.order.items.reduce((sum, i) => sum + i.quantity, 0);
  const returned = r.items.reduce((sum, i) => sum + i.quantity, 0);
  const wholeOrder = r.qcStatus === 'APPROVED' && ordered > 0 && returned >= ordered;
  return Math.min(await shopifyService.calculateReturnValue(r.order.shopifyOrderId, lines, wholeOrder), left);
}

/**
 * Money sent or on its way since midnight in India.
 * shortcut: read, not reserved, so two payouts sent in the same instant can pass the cap by one transfer.
 */
async function sentToday(now = new Date()): Promise<number> {
  const ist = 5.5 * 3600_000;
  const midnight = new Date(Math.floor((now.getTime() + ist) / 86400_000) * 86400_000 - ist);
  const rows = await prisma.refundPayout.findMany({
    where: { createdAt: { gte: midnight }, status: { in: ['SENDING', 'PENDING', 'PAID'] } },
    select: { amount: true },
  });
  return rows.reduce((sum, row) => sum + row.amount, 0);
}

async function usedByAnotherCustomer(destinationKey: string, phone: string): Promise<boolean> {
  const rows = await prisma.refundPayout.findMany({
    where: { destinationKey, status: { in: ['SENDING', 'PENDING', 'PAID'] } },
    select: { returnObj: { select: { order: { select: { customerPhone: true } } } } },
  });
  const last10 = (value: string) => value.replace(/\D/g, '').slice(-10);
  return rows.some((row) => last10(row.returnObj.order.customerPhone || '') !== last10(phone || ''));
}

function alertOps(r: Pick<PayoutReturn, 'id' | 'order'>, title: string, lines: string[], dedupKey: string): void {
  Promise.resolve(
    whatsappGatewayService.notifyOpsPickupProblem({
      order: r.order,
      returnId: r.id,
      title,
      lines,
      dedupKey: `PAYOUT:${dedupKey}`,
      footer: '👉 Open Returns in the OMS to check this COD refund.',
    })
  ).catch((err: any) => logger.warn('Ops alert for payout not sent', { returnId: r.id, error: err.message }));
}

/** Keep the reason on the return, where the Returns page shows it, and leave it for a person. */
async function park(returnId: number, message: string): Promise<void> {
  await prisma.return.update({ where: { id: returnId }, data: { errorMessage: message.slice(0, 500) } });
}

const audit = (r: PayoutReturn, eventType: string, status: string, amount: number, note: string, ref: string) =>
  recordAccountTrailEvent({
    orderId: r.orderId,
    returnId: r.id,
    eventType,
    actorType: 'SYSTEM',
    actor: SYSTEM,
    source: 'CASHFREE_PAYOUT',
    status,
    amount,
    externalReference: ref,
    note: note.slice(0, 1000),
  }).catch((err: any) => logger.warn('Payout audit event not written', { returnId: r.id, error: err.message }));

/** Send (or, for a lost request, resend) the COD refund of one return. `approver` is the admin who clicked. */
export async function sendCodPayout(returnId: number, approver?: { email?: string | null }): Promise<PayoutOutcome> {
  if (!payoutsEnabled()) {
    return { status: 'BLOCKED', message: 'Cashfree payouts are off. Set CASHFREE_PAYOUTS_ENABLED and the Cashfree keys on the production server.' };
  }
  const found = await load(returnId);
  if (!found) return { status: 'BLOCKED', message: `Return not found: ${returnId}` };
  let result: { outcome: PayoutOutcome; payoutId?: number };
  try {
    result = await withOrderRefundLock(found.orderId, () => sendLocked(returnId, approver));
  } catch (err) {
    if (err instanceof RefundLockBusyError) return { status: 'RETRY_LATER', message: err.message };
    throw err;
  }
  // Booking takes the same order lock, so it runs after ours is released.
  if (result.payoutId) await finishPayout(result.payoutId);
  return result.outcome;
}

async function sendLocked(returnId: number, approver?: { email?: string | null }): Promise<{ outcome: PayoutOutcome; payoutId?: number }> {
  const r = (await load(returnId))!;
  const blocked = async (message: string) => {
    // A click only reports: parking would keep the run away after the problem is fixed.
    if (!approver) await park(r.id, `${NOT_POSSIBLE} ${message}`);
    return { outcome: { status: 'BLOCKED' as const, message } };
  };

  const why = payoutBlocker(r);
  if (why) return blocked(why);
  const prior = await findExistingDbRefund(r.orderId, r.id);
  if (prior) return { outcome: { status: 'BLOCKED', message: `${alreadyRefundedMessage(prior)}.` } };
  const onShopify = await findExistingShopifyRefund(r.order.shopifyOrderId);
  if (onShopify) return blocked(`${alreadyRefundedMessage(onShopify)} (on Shopify).`);

  const key = refundDetailsKey();
  if (!key) return { outcome: { status: 'BLOCKED', message: 'REFUND_DETAILS_KEY is not set on the server.', stop: true } };
  const details = decryptRefundDetails(r.refundDetails!.encrypted!, key) as {
    method: 'UPI' | 'BANK';
    holder?: string;
    upiId?: string;
    accountNumber?: string;
    ifsc?: string;
  };

  if (details.method === 'UPI' && !details.holder) {
    const check = await lookupUpiId(details.upiId!);
    if (check && !check.valid) {
      await reopenRefundDetails(r.id);
      return { outcome: { status: 'BLOCKED', message: 'The UPI ID does not exist. The customer was sent the form again.' } };
    }
    details.holder = check?.name || '';
  }

  const amount = await payoutAmount(r);
  if (!(amount >= 1)) return blocked('There is nothing left to refund on this order.');
  if ((await sentToday()) + amount > config.cashfree.dailyPayoutLimit) {
    return { outcome: { status: 'RETRY_LATER', message: `The daily payout limit of Rs. ${config.cashfree.dailyPayoutLimit} is reached.` } };
  }

  const destinationKey = createHmac('sha256', key)
    .update(details.method === 'UPI' ? details.upiId!.toLowerCase() : `${details.ifsc}:${details.accountNumber}`)
    .digest('hex');
  if (!approver) {
    const reason =
      approvalReason(r, amount, details) ||
      ((await usedByAnotherCustomer(destinationKey, r.order.customerPhone)) ? 'the same UPI ID or account was paid for another customer.' : null);
    if (reason) {
      await park(r.id, `${WAITING} ${reason}`);
      alertOps(r, 'COD REFUND NEEDS APPROVAL', [`*Amount:* Rs. ${amount.toFixed(2)}`, `*Why:* ${reason}`], `${r.id}:APPROVAL`);
      return { outcome: { status: 'NEEDS_APPROVAL', message: reason } };
    }
  }

  // A transfer Cashfree never received keeps its transfer_id, so a late arrival cannot pay twice.
  const lost = r.payouts.find((p) => p.status === 'FAILED' && p.providerStatus === 'NOT_FOUND');
  if (lost) {
    const seen = await getTransfer(lost.transferId);
    if (seen.kind === 'UNKNOWN') return { outcome: { status: 'RETRY_LATER', message: 'Cashfree is not answering. Try again shortly.' } };
    if (seen.kind === 'FOUND') {
      await prisma.refundPayout.update({ where: { id: lost.id }, data: { status: 'PENDING', activeReturnId: r.id, error: null } });
      return { outcome: { status: 'PENDING', message: 'Cashfree did receive the earlier transfer. Its status is being followed.' } };
    }
  }
  const data = {
    amount,
    method: details.method,
    masked: r.refundDetails!.masked,
    destinationKey,
    status: 'SENDING',
    activeReturnId: r.id,
    createdAt: new Date(),
    providerStatus: null,
    error: null,
    initiatedBy: approver?.email || (approver ? 'ADMIN' : 'AUTO'),
  };
  const payout = await (lost
    ? prisma.refundPayout.update({ where: { id: lost.id }, data })
    : prisma.refundPayout.create({ data: { ...data, returnId: r.id, orderId: r.orderId, transferId: `YNR${r.id}A${r.payouts.length + 1}` } })
  ).catch((err: any) => {
    if (err?.code === 'P2002') return null;
    throw err;
  });
  if (!payout) return { outcome: { status: 'RETRY_LATER', message: 'A payout for this return is already being sent.' } };
  await prisma.return.update({
    where: { id: r.id },
    data: { refundStatus: 'PENDING', returnStatus: 'REFUND_PENDING', refundAmount: amount, errorMessage: null },
  });
  await audit(r, 'PAYOUT_SENT', 'SENT', amount, `Cashfree transfer ${payout.transferId} to ${payout.masked} (${payout.initiatedBy}).`, payout.transferId);

  const sent = await createTransfer({
    transferId: payout.transferId,
    amount,
    mode: details.method === 'UPI' ? 'upi' : 'imps',
    name: (details.holder || r.order.customerName || '').replace(/[^A-Za-z]+/g, ' ').trim().slice(0, 100) || 'Customer',
    vpa: details.method === 'UPI' ? details.upiId : undefined,
    accountNumber: details.accountNumber,
    ifsc: details.ifsc,
    remarks: `Youthnic refund ${r.order.shopifyOrderName}`.replace(/[^A-Za-z0-9 ]/g, '').slice(0, 70),
  });

  if (sent.kind === 'REFUSED' && (sent.code === '401' || sent.code === '403' || /auth|apis_not_enabled|ip_/i.test(sent.code))) {
    // Our setup, not this refund: nothing was sent, so leave no failed attempt behind.
    await prisma.refundPayout.delete({ where: { id: payout.id } });
    // No HELD prefix: the next run tries again once the setup is fixed.
    await prisma.return.update({ where: { id: r.id }, data: { refundStatus: 'NONE', errorMessage: `Payout not sent, Cashfree refused our request: ${sent.message}` } });
    alertOps(r, 'CASHFREE PAYOUTS ARE NOT WORKING', [`*Cashfree says:* ${sent.message}`], `SETUP:${new Date().toISOString().slice(0, 10)}`);
    return { outcome: { status: 'FAILED', message: `Cashfree refused the request: ${sent.message}`, stop: true } };
  }
  if (sent.kind === 'REFUSED') {
    const moved = await prisma.refundPayout.updateMany({
      where: { id: payout.id, status: 'SENDING' },
      data: { status: 'FAILED', activeReturnId: null, providerStatus: `REFUSED/${sent.code}`, error: sent.message },
    });
    return { outcome: { status: 'FAILED', message: sent.message }, payoutId: moved.count ? payout.id : undefined };
  }
  if (sent.kind === 'UNKNOWN') {
    await prisma.refundPayout.updateMany({ where: { id: payout.id, status: 'SENDING' }, data: { status: 'PENDING', error: sent.message } });
    return { outcome: { status: 'PENDING', message: 'Cashfree did not answer. The transfer status is checked before anything else happens.' } };
  }

  const state = await applyTransfer(payout, sent.transfer);
  const outcome: PayoutOutcome =
    state === 'PAID'
      ? { status: 'PAID', message: `Rs. ${amount.toFixed(2)} paid.` }
      : state === 'FAILED' || state === 'REVERSED'
        ? {
            status: 'FAILED',
            message: sent.transfer.status_description || sent.transfer.status_code || 'Cashfree could not send the money.',
            stop: /INSUFFICIENT_BALANCE/i.test(sent.transfer.status_code || ''),
          }
        : { status: 'PENDING', message: `Rs. ${amount.toFixed(2)} is on its way.` };
  return { outcome, payoutId: state ? payout.id : undefined };
}

/** Which of our states a Cashfree status means. Only SUCCESS + COMPLETED is money received. */
export function payoutState(transfer: CashfreeTransfer): 'PENDING' | 'PAID' | 'FAILED' | 'REVERSED' {
  const status = String(transfer.status || '').toUpperCase();
  if (status === 'SUCCESS' && String(transfer.status_code || '').toUpperCase() === 'COMPLETED') return 'PAID';
  if (status === 'REVERSED') return 'REVERSED';
  return ['FAILED', 'REJECTED', 'MANUALLY_REJECTED'].includes(status) ? 'FAILED' : 'PENDING';
}

/** Move a transfer to what Cashfree says. Returns the new state only to the caller that moved it. */
async function applyTransfer(
  payout: { id: number; status: string },
  transfer: CashfreeTransfer
): Promise<'PENDING' | 'PAID' | 'FAILED' | 'REVERSED' | null> {
  const next = payoutState(transfer);
  // PAID can only become REVERSED; FAILED and REVERSED are final.
  const allowed = payout.status === 'SENDING' || payout.status === 'PENDING' || (payout.status === 'PAID' && next === 'REVERSED');
  const data = {
    providerStatus: [transfer.status, transfer.status_code].filter(Boolean).join('/') || null,
    ...(transfer.cf_transfer_id ? { cfTransferId: String(transfer.cf_transfer_id) } : {}),
    ...(transfer.transfer_utr ? { utr: String(transfer.transfer_utr) } : {}),
    checkedAt: new Date(),
  };
  if (!allowed) {
    await prisma.refundPayout.update({ where: { id: payout.id }, data: { checkedAt: data.checkedAt } });
    return null;
  }
  const moved = await prisma.refundPayout.updateMany({
    where: { id: payout.id, status: payout.status },
    data: {
      ...data,
      status: next,
      error: next === 'FAILED' || next === 'REVERSED' ? transfer.status_description || transfer.status_code || next : null,
      ...(next === 'FAILED' || next === 'REVERSED' ? { activeReturnId: null } : {}),
    },
  });
  return moved.count ? next : null;
}

/** Book a paid transfer, or clean up after a failed one. Safe to repeat for a paid one. */
async function finishPayout(payoutId: number): Promise<void> {
  const payout = await prisma.refundPayout.findUnique({ where: { id: payoutId } });
  if (!payout) return;
  try {
    if (payout.status === 'PAID' && !payout.recordedAt) await settle(payout);
    else if (payout.status === 'FAILED') await onFailed(payout);
    else if (payout.status === 'REVERSED') await onReversed(payout);
  } catch (err: any) {
    logger.error('Payout follow-up failed; a paid one is retried on the next run', { payoutId, status: payout.status, error: err.message });
    // Paid but not in the books (for example also refunded by hand meanwhile): a person must see it.
    const r = payout.status === 'PAID' ? await load(payout.returnId) : null;
    if (r) {
      alertOps(r, 'COD REFUND PAID BUT NOT RECORDED', [`*Amount:* Rs. ${payout.amount.toFixed(2)}`, `*Why:* ${String(err.message).slice(0, 300)}`], `${payout.transferId}:UNBOOKED`);
    }
  }
}

type Payout = NonNullable<Awaited<ReturnType<typeof prisma.refundPayout.findUnique>>>;

async function settle(payout: Payout): Promise<void> {
  const event = await recordManualRefund({
    orderId: payout.orderId,
    returnId: payout.returnId,
    amount: payout.amount,
    refundMode: payout.method === 'UPI' ? 'UPI' : 'BANK_TRANSFER',
    accountUsed: `Cashfree payout (${payout.method === 'UPI' ? 'UPI' : 'bank'})`,
    externalReference: payout.utr || payout.transferId,
    note: `Cashfree transfer ${payout.transferId} to ${payout.masked}. Sent by ${payout.initiatedBy}.`,
    actor: SYSTEM,
    payout: { transferId: payout.transferId },
  });
  const claimed = await prisma.refundPayout.updateMany({ where: { id: payout.id, recordedAt: null }, data: { recordedAt: new Date() } });
  if (!claimed.count) return;

  const r = await load(payout.returnId);
  if (!r) return;
  Promise.resolve(
    shopifyService.appendOrderNote(
      r.order.shopifyOrderId,
      `[COD refund paid] Rs. ${payout.amount.toFixed(2)} by Cashfree payout${payout.utr ? `, UTR ${payout.utr}` : ''} (${payout.transferId}).`
    )
  ).catch((err: any) => logger.warn('Shopify note for payout not written', { returnId: r.id, error: err.message }));
  await Promise.resolve(
    notificationEngine.notifyRefundProcessed(r.order, payout.amount, r, {
      refundRrn: payout.utr,
      manualMode: payout.method === 'UPI' ? 'UPI' : 'BANK_TRANSFER',
      refundProcessedAt: event.createdAt,
      refundContext: 'MANUAL_COD',
    })
  ).catch((err: any) => logger.warn('Payout confirmation not sent to the customer', { returnId: r.id, error: err.message }));
}

async function onFailed(payout: Payout): Promise<void> {
  const r = await load(payout.returnId);
  if (!r) return;
  const reason = payout.error || payout.providerStatus || 'unknown reason';
  await prisma.return.update({
    where: { id: r.id },
    data: { refundStatus: 'FAILED', returnStatus: 'REFUND_PENDING', errorMessage: `Cashfree payout failed: ${reason}`.slice(0, 500) },
  });
  await audit(r, 'PAYOUT_FAILED', 'FAILED', payout.amount, `Cashfree transfer ${payout.transferId} failed: ${reason}`, payout.transferId);
  const code = String(payout.providerStatus || '').split('/')[1] || '';
  const theirDetails = BENEFICIARY_CODES.has(code.toUpperCase()) || /(vpa|ifsc|bank_account_number)_invalid$/i.test(code);
  const askAgain = theirDetails && r.payouts.length < MAX_PAYOUT_ATTEMPTS;
  if (askAgain) await reopenRefundDetails(r.id);
  alertOps(
    r,
    'COD REFUND PAYOUT FAILED',
    [`*Amount:* Rs. ${payout.amount.toFixed(2)}`, `*Why:* ${reason}`, askAgain ? 'The customer was asked for their details again.' : 'A person has to decide what happens next.'],
    `${payout.transferId}:FAILED`
  );
}

/** The bank sent the money back after all: take the refund out of the books and tell ops. */
async function onReversed(payout: Payout): Promise<void> {
  const r = await load(payout.returnId);
  if (!r) return;
  await prisma.accountTrailEvent.updateMany({
    where: { orderId: payout.orderId, eventType: 'REFUND_MANUAL', externalReference: { in: [payout.utr || payout.transferId, payout.transferId] } },
    data: { status: 'REVERSED' },
  });
  const others = await prisma.accountTrailEvent.findMany({
    where: { orderId: payout.orderId, eventType: { in: ['REFUND_MANUAL', 'REFUND_AUTOMATIC'] }, status: 'COMPLETED' },
  });
  await prisma.return.update({
    where: { id: r.id },
    data: {
      refundStatus: 'FAILED',
      returnStatus: 'REFUND_PENDING',
      refundRrn: null,
      refundProcessedAt: null,
      refundCreditedAt: null,
      errorMessage: `Cashfree payout reversed: ${payout.error || 'the bank returned the money'}`.slice(0, 500),
      order: {
        update: { status: 'RETURN_RECEIVED', financialStatus: others.length ? 'partially_refunded' : 'pending', refundRrn: null, refundGatewayStatus: 'FAILED' },
      },
    },
  });
  await audit(r, 'PAYOUT_REVERSED', 'REVERSED', payout.amount, `Cashfree transfer ${payout.transferId} was reversed.`, payout.transferId);
  if (r.payouts.length < MAX_PAYOUT_ATTEMPTS) await reopenRefundDetails(r.id);
  alertOps(r, 'COD REFUND WAS REVERSED BY THE BANK', [`*Amount:* Rs. ${payout.amount.toFixed(2)}`, `*Transfer:* ${payout.transferId}`], `${payout.transferId}:REVERSED`);
}

/** Ask Cashfree where one transfer stands and act on the answer. */
export async function checkPayout(payout: Payout): Promise<void> {
  const lookup = await getTransfer(payout.transferId);
  if (lookup.kind === 'FOUND') {
    const state = await applyTransfer(payout, lookup.transfer);
    if (state && state !== 'PENDING') await finishPayout(payout.id);
    return;
  }
  const open = payout.status === 'SENDING' || payout.status === 'PENDING';
  if (lookup.kind === 'NOT_FOUND' && open && Date.now() - payout.updatedAt.getTime() > NOT_FOUND_AFTER_MS) {
    const moved = await prisma.refundPayout.updateMany({
      where: { id: payout.id, status: payout.status },
      data: { status: 'FAILED', activeReturnId: null, providerStatus: 'NOT_FOUND', error: 'Cashfree never received this transfer.', checkedAt: new Date() },
    });
    if (moved.count) await finishPayout(payout.id);
  }
  // Anything else is left as it is: unknown means "may have been paid".
}

/** Follow up open transfers, finish bookkeeping, and watch recent paid ones for a reversal. */
async function reconcilePayouts(now = Date.now()): Promise<number> {
  const rows = await prisma.refundPayout.findMany({
    where: {
      OR: [
        { status: { in: ['SENDING', 'PENDING'] } },
        { status: 'PAID', recordedAt: null },
        { status: 'PAID', createdAt: { gte: new Date(now - 3 * 86400_000) }, checkedAt: { lt: new Date(now - 6 * 3600_000) } },
      ],
    },
    orderBy: { checkedAt: { sort: 'asc', nulls: 'first' } },
    take: 50,
  });
  for (const payout of rows) {
    try {
      if (payout.status === 'PAID' && !payout.recordedAt) await finishPayout(payout.id);
      else await checkPayout(payout);
    } catch (err: any) {
      logger.error('Payout check failed', { transferId: payout.transferId, error: err.message });
    }
  }
  return rows.length;
}

/** The scheduled run: reconcile first, then pay what may be paid without a person. */
export async function runCodPayouts(): Promise<{ checked: number; sent: number; waiting: number }> {
  const summary = { checked: 0, sent: 0, waiting: 0 };
  if (!cashfreeUsable()) return summary;
  // Transfers already sent are followed up even after payouts are switched off.
  summary.checked = await reconcilePayouts();
  if (!payoutsEnabled()) return summary;
  const candidates = await prisma.return.findMany({
    where: {
      isExchange: false,
      refundStatus: { not: 'PROCESSED' },
      returnStatus: { notIn: ['CANCELLED', 'QC_REJECTED', 'REFUNDED'] },
      receivedAt: { not: null },
      refundDetails: { is: { encrypted: { not: null } } },
      payouts: { none: { status: { in: ['SENDING', 'PENDING', 'PAID'] } } },
      order: { OR: [{ paymentMethod: 'COD' }, { paymentGateway: { contains: 'cash', mode: 'insensitive' } }] },
      AND: [
        { OR: [{ qcStatus: 'APPROVED' }, { issueDecision: { in: ['FULL_REFUND', 'PARTIAL_REFUND'] } }] },
        { OR: [{ errorMessage: null }, { NOT: { errorMessage: { startsWith: HELD } } }] },
      ],
    },
    select: { id: true },
    orderBy: { receivedAt: 'desc' },
    take: 25,
  });
  for (const { id } of candidates) {
    try {
      const outcome = await sendCodPayout(id);
      if (outcome.status === 'PAID' || outcome.status === 'PENDING') summary.sent += 1;
      if (outcome.status === 'NEEDS_APPROVAL') summary.waiting += 1;
      if (outcome.stop) break;
    } catch (err: any) {
      logger.error('COD payout not sent', { returnId: id, error: err.message });
    }
  }
  return summary;
}

/** A verified Cashfree webhook. The body only says which transfer to look up; its status is never taken on trust. */
export async function handleCashfreeEvent(body: any): Promise<void> {
  if (body?.type === 'LOW_BALANCE_ALERT') {
    logger.warn('Cashfree payout balance is low');
    await whatsappGatewayService.sendTextMessage(config.whatsappGateway.ektaJid, '⚠️ *Cashfree payout balance is low.* Add funds so COD refunds keep going out.');
    return;
  }
  const transferId = String(body?.data?.transfer_id || '');
  if (!transferId || !cashfreeUsable()) return;
  const payout = await prisma.refundPayout.findUnique({ where: { transferId } });
  if (payout) await checkPayout(payout);
}
