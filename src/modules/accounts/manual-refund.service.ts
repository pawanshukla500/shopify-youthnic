import { randomUUID } from 'node:crypto';
import prisma from '../../database/prisma';
import firebaseService from '../firebase/firebase.service';
import logger from '../../utils/logger';
import {
  alreadyRefundedMessage,
  findExistingDbRefund,
  findExistingShopifyRefund,
  logBlockedRefund,
  withOrderRefundLock,
  type ExistingRefund,
} from '../returns/refund-guard';
import { formatManualRefundSource } from '../returns/refund-source-format';
import { recordAccountTrailEvent, REFUND_MODES } from './account-trail.writer';
import { decodeEvidence, type ManualRefundInput } from './account-trail.service';

export type { ManualRefundInput };

/** Recent-duplicate window for reference-less manual payouts (double clicks, retries). */
const MANUAL_REFUND_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export async function recordManualRefund(input: ManualRefundInput) {
  if (!Number.isInteger(input.orderId) || input.orderId <= 0) throw new Error('A valid order is required.');
  if (input.returnId !== undefined && (!Number.isInteger(input.returnId) || input.returnId <= 0)) {
    throw new Error('A valid return is required.');
  }
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error('Refund amount must be greater than zero.');
  if (!REFUND_MODES.includes(input.refundMode)) throw new Error('Choose a valid refund mode.');
  const accountUsed = input.accountUsed.trim();
  if (!accountUsed) throw new Error('Enter the account used to send the refund.');
  // Count every digit, whatever separates it: dots, slashes and spaces hide
  // full account/card numbers from a whitespace-only check.
  const digitCount = (accountUsed.match(/\d/g) || []).length;
  if (digitCount >= 10) {
    throw new Error('Use a masked account label; full bank or card numbers are not allowed.');
  }
  if (accountUsed.length > 160) throw new Error('Refund account name must be 160 characters or fewer.');
  if (!input.actor?.uid) throw new Error('An authenticated user is required to record a manual refund.');

  // DB lock on the order row: covers other PM2 workers and two admins at once.
  return withOrderRefundLock(input.orderId, () => recordManualRefundUnlocked(input, accountUsed));
}

async function recordManualRefundUnlocked(
  input: ManualRefundInput,
  accountUsed: string
) {

  // Validate what is stored, not what was typed: a positive sub-cent amount
  // would otherwise round to a completed refund of zero.
  const amount = Math.round(input.amount * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Refund amount is too small to record.');
  const externalReference = input.externalReference?.trim() || null;

  // Proof requirement: user must provide either a payment reference (UTR) or payout screenshot
  const hasRef = Boolean(externalReference && externalReference.length > 0);
  const hasEvidence = Boolean(input.evidence && input.evidence.contentBase64);
  if (!hasRef && !hasEvidence) {
    throw new Error('Payment proof is required: please provide a payment reference number (UTR / Txn ID) or upload a payout screenshot.');
  }

  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      currency: true,
      financialStatus: true,
      status: true,
      shopifyOrderName: true,
      shopifyOrderId: true,
      totalAmount: true,
      updatedAt: true,
      refundReferenceUpdatedAt: true,
      refundRrn: true,
    },
  });
  if (!order) throw new Error('Order not found.');

  if (input.returnId !== undefined) {
    const returnRecord = await prisma.return.findUnique({
      where: { id: input.returnId },
      select: { id: true, orderId: true, isExchange: true },
    });
    if (!returnRecord || returnRecord.orderId !== input.orderId) {
      throw new Error('Return does not belong to order.');
    }
    // Exchange guard: an exchange replacement order cannot be refunded with cash
    if (returnRecord.isExchange) {
      throw new Error('Cannot issue a monetary refund for an exchange return. Replacement size order is fulfilled instead.');
    }
  }

  // Idempotency: a retry or double click must adopt the existing record,
  // never create a second COMPLETED payout. Checked before any upload so a
  // duplicate submission leaves no orphaned evidence object either.
  if (externalReference) {
    const existing = await prisma.accountTrailEvent.findFirst({
      where: { orderId: input.orderId, eventType: 'REFUND_MANUAL', externalReference },
    });
    if (existing) return existing;
  } else {
    const existing = await prisma.accountTrailEvent.findFirst({
      where: {
        orderId: input.orderId,
        eventType: 'REFUND_MANUAL',
        returnId: input.returnId ?? null,
        amount,
        refundMode: input.refundMode,
        accountUsed,
        createdAt: { gte: new Date(Date.now() - MANUAL_REFUND_DEDUPE_WINDOW_MS) },
      },
    });
    if (existing) return existing;
  }

  // Single-refund invariant: each order (or return) is refunded once across
  // all channels. Checked against our DB and Shopify; a refusal is logged.
  const refuse = async (subject: string, existing: ExistingRefund) => {
    const message = `${subject}: ${alreadyRefundedMessage(existing)}. Only one refund is permitted.`;
    await logBlockedRefund({ orderId: input.orderId, returnId: input.returnId, actor: input.actor, source: 'MANUAL_PAYOUT', message, amount, existing });
    return new Error(message);
  };
  const priorDbRefund = await findExistingDbRefund(input.orderId, input.returnId, { ignoreTransferId: input.payout?.transferId });
  if (priorDbRefund) {
    throw await refuse(input.returnId ? `Return #${input.returnId} for order ${order.shopifyOrderName}` : `Order ${order.shopifyOrderName}`, priorDbRefund);
  }
  if (input.returnId) {
    // Covers a Shopify refund whose trail event failed to write.
    const ret = await prisma.return.findUnique({
      where: { id: input.returnId },
      select: { refundStatus: true, refundProcessedAt: true, shopifyRefundId: true, refundRrn: true },
    });
    if (ret?.refundStatus === 'PROCESSED') {
      throw await refuse(`Return #${input.returnId} for order ${order.shopifyOrderName}`, {
        at: ret.refundProcessedAt,
        ref: ret.shopifyRefundId || ret.refundRrn,
      });
    }
  }
  if (order.financialStatus === 'refunded' || order.status === 'REFUNDED') {
    throw await refuse(`Order ${order.shopifyOrderName}`, { at: order.refundReferenceUpdatedAt || order.updatedAt, ref: order.refundRrn });
  }
  // COD orders hold no Shopify money, so any money refund there means the
  // customer was already paid back through the gateway.
  const priorShopifyRefund = await findExistingShopifyRefund(order.shopifyOrderId);
  if (priorShopifyRefund) throw await refuse(`Order ${order.shopifyOrderName}`, priorShopifyRefund);

  // Cumulative refund cap: total refunds across all items cannot exceed total order amount
  const priorRefunds = await prisma.accountTrailEvent.findMany({
    where: {
      orderId: input.orderId,
      eventType: { in: ['REFUND_MANUAL', 'REFUND_AUTOMATIC'] },
      status: 'COMPLETED',
    },
  });
  const cumulativeRefunded = (priorRefunds || []).reduce((sum, e) => sum + (e.amount || 0), 0);
  if (cumulativeRefunded + amount > (order.totalAmount + 0.5)) {
    throw new Error(`Total refund amount (₹${Math.round(cumulativeRefunded + amount)}) exceeds the order total of ₹${order.totalAmount}. Prior refunds: ₹${cumulativeRefunded}.`);
  }

  let evidenceStoragePath: string | null = null;
  let evidenceFileName: string | null = null;
  let evidenceContentType: string | null = null;
  if (input.evidence) {
    const decoded = decodeEvidence(input.evidence);
    evidenceStoragePath = `orders/${input.orderId}/refund-proof-${randomUUID()}.${decoded.extension}`;
    evidenceFileName = decoded.fileName;
    evidenceContentType = input.evidence.contentType;
    const uploaded = await firebaseService.uploadPrivateBuffer(evidenceStoragePath, decoded.buffer, evidenceContentType);
    evidenceStoragePath = uploaded.path;
  }

  const event = await recordAccountTrailEvent({
    orderId: input.orderId,
    returnId: input.returnId,
    eventType: 'REFUND_MANUAL',
    actorType: input.payout ? 'SYSTEM' : 'USER',
    actor: input.actor,
    source: input.payout ? 'CASHFREE_PAYOUT' : 'MANUAL_PAYOUT',
    status: 'COMPLETED',
    amount,
    currency: order.currency || 'INR',
    refundMode: input.refundMode,
    accountUsed,
    externalReference,
    note: input.note?.trim().slice(0, 1000) || null,
    evidenceStoragePath,
    evidenceFileName,
    evidenceContentType,
  });

  let isPartialReturn = false;
  if (input.returnId) {
    const returnRec = await prisma.return.findUnique({
      where: { id: input.returnId },
      include: { items: true, order: { include: { items: true } } },
    });
    if (returnRec) {
      const orderUnits = (returnRec?.order?.items || []).reduce((s, i) => s + i.quantity, 0);
      const returnedUnits = (returnRec?.items || []).reduce((s, i) => s + i.quantity, 0);
      isPartialReturn = orderUnits > 0 && returnedUnits < orderUnits;
    }
  }

  // The customer's bank/UPI details are no longer needed once paid; keep only the masked label.
  if (input.returnId) {
    try {
      await prisma.customerRefundDetails.updateMany({
        where: { returnId: input.returnId, encrypted: { not: null } },
        data: { encrypted: null, purgedAt: new Date() },
      });
    } catch (err: any) {
      logger.warn('Customer payout details were not deleted after the payout', { returnId: input.returnId, error: err?.message });
    }
  }

  const manualRefundSource = formatManualRefundSource(input.refundMode, accountUsed);
  const gatewayStatus = input.payout ? 'CREDITED' : 'MANUAL_RECORDED';
  const now = new Date();

  try {
    await prisma.order.update({
      where: { id: input.orderId },
      data: {
        financialStatus: isPartialReturn ? 'partially_refunded' : 'refunded',
        status: isPartialReturn ? (order.status === 'DELIVERED' ? 'DELIVERED' : 'RETURN_RECEIVED') : 'REFUNDED',
        ...(externalReference ? { refundRrn: externalReference } : {}),
        refundSource: manualRefundSource,
        refundGatewayStatus: gatewayStatus,
        refundReferenceUpdatedAt: now,
      },
    });
  } catch (err: any) {
    logger.warn('Failed to update order financialStatus on manual refund', { orderId: input.orderId, error: err?.message });
  }

  if (input.returnId) {
    try {
      await prisma.return.update({
        where: { id: input.returnId },
        data: {
          refundStatus: 'PROCESSED',
          returnStatus: 'REFUNDED',
          refundAmount: amount,
          ...(externalReference ? { refundRrn: externalReference } : {}),
          refundSource: manualRefundSource,
          refundGatewayStatus: gatewayStatus,
          refundProcessedAt: now,
          refundCreditedAt: now,
          qcStatus: 'APPROVED',
          qcCheckedAt: now,
        },
      });
    } catch (err: any) {
      logger.warn('Failed to update return refundStatus on manual refund', { returnId: input.returnId, error: err?.message });
    }
  }

  return event;
}

