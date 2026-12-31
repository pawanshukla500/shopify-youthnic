import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import prisma from '../../database/prisma';
import { config } from '../../config';
import logger from '../../utils/logger';
import notificationEngine from '../notifications/notification.service';
import { recordAccountTrailEvent, type AccountTrailActor } from '../accounts/account-trail.service';
import { isCodOrder } from './refund-guard';
import { PRE_PICKUP_STATUSES } from './return-tracking';
import { orderPortalLink, returnPortalLink, verifyPortalTarget } from './portal-link';
import { lookupUpiId, upiLookupConfigured, type UpiLookup } from './upi-lookup';

/**
 * Customer return portal (/r/:token, no login):
 *   - pickup issue: the customer confirms availability, gives a new phone or
 *     address, or asks for a new date; staff act on it from the Returns page
 *   - COD refund: the customer gives a bank account or UPI ID for the manual
 *     payout, stored encrypted and shown masked until a staff member reveals it
 * The signed link is the only credential, so it is sent to the order's own
 * phone and email only (codPortalLinkFor in portal-link.ts).
 */

/** UPI name lookups per return: each one costs money and returns a person's name. */
export const UPI_LOOKUP_LIMIT = 10;
/** Saving may go this far past the previews, so typing cannot use up the check on what is actually saved. */
export const UPI_SAVE_LOOKUP_LIMIT = UPI_LOOKUP_LIMIT + 5;
const UNKNOWN_UPI = 'We could not find this UPI ID. Check it, or choose bank account.';
const UPI_LIMIT_REACHED = 'UPI verification limit reached; please try again shortly or choose bank account.';
const DETAILS_LOCKED = 'Your payout details are already submitted and locked for security. Write to contact@youthnic.com if you need a change.';
const CUSTOMER = { name: 'Customer (return portal)', role: 'CUSTOMER' };
const PICKUP_ACTIONS = ['CONFIRM_AVAILABLE', 'UPDATE_CONTACT', 'RESCHEDULE'] as const;
export type PickupAction = (typeof PICKUP_ACTIONS)[number];

export class PortalError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = 'PortalError';
  }
}

// ── Encryption (AES-256-GCM) ────────────────────────────────────────────

export function refundDetailsKey(raw = config.returnPortal.refundDetailsKey): Buffer | null {
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  return key.length === 32 ? key : null;
}

export function encryptRefundDetails(payload: Record<string, unknown>, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

export function decryptRefundDetails(blob: string, key: Buffer): Record<string, any> {
  const [version, iv, tag, data] = blob.split(':');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unreadable refund details.');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
}

// ── Validation ──────────────────────────────────────────────────────────

const clean = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export interface RefundDetails {
  method: 'UPI' | 'BANK';
  holder: string;
  upiId?: string;
  accountNumber?: string;
  ifsc?: string;
}

export function normalizeUpiId(value: unknown): string {
  const upiId = clean(value, 100).toLowerCase();
  if (!/^[a-z0-9._-]{2,64}@[a-z](?:[a-z0-9]|[.-](?=[a-z0-9])){1,62}[a-z0-9]$/.test(upiId)) {
    throw new PortalError('Enter a valid UPI ID, like name@okaxis.');
  }
  return upiId;
}

/**
 * Validate typed payout details and build the masked label staff see.
 * For UPI the holder is only ever the looked-up name, never typed text.
 */
export function normalizeRefundDetails(input: any, upiName?: string | null): RefundDetails & { masked: string } {
  const method = String(input?.method || '').toUpperCase();
  if (method === 'UPI') {
    const upiId = normalizeUpiId(input?.upiId);
    const [local, handle] = upiId.split('@');
    const holder = upiName || '';
    return { method, holder, upiId, masked: [holder, `UPI ${local.slice(0, 2)}••••@${handle}`].filter(Boolean).join(' · ') };
  }
  if (method === 'BANK') {
    const holder = clean(input?.accountHolder, 100);
    if (!/^[\p{L} .'-]{2,100}$/u.test(holder)) throw new PortalError('Enter the account holder name as it appears in the bank.');
    const accountNumber = String(input?.accountNumber ?? '').replace(/\s+/g, '');
    const confirm = String(input?.accountNumberConfirm ?? accountNumber).replace(/\s+/g, '');
    const ifsc = clean(input?.ifsc, 11).toUpperCase();
    if (!/^\d{9,18}$/.test(accountNumber)) throw new PortalError('Enter the bank account number (9 to 18 digits).');
    if (confirm !== accountNumber) throw new PortalError('The two account numbers do not match.');
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new PortalError('Enter a valid 11-character IFSC code, like HDFC0001234.');
    return { method, holder, accountNumber, ifsc, masked: `${holder} · ${ifsc} ••••${accountNumber.slice(-4)}` };
  }
  throw new PortalError('Choose UPI or bank account.');
}

/** YYYY-MM-DD from today to 7 days ahead (India time). */
export function validatePickupDate(value: unknown, now = new Date()): string {
  const date = String(value || '').trim();
  const istToday = new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
  const last = new Date(Date.parse(`${istToday}T00:00:00Z`) + 7 * 86400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || date < istToday || date > last) {
    throw new PortalError('Pick a pickup date within the next 7 days.');
  }
  return date;
}

// ── View ────────────────────────────────────────────────────────────────

type PortalRecord = NonNullable<Awaited<ReturnType<typeof loadRecord>>>;

function isRefunded(r: PortalRecord): boolean {
  return r.refundStatus === 'PROCESSED' || r.returnStatus === 'REFUNDED' || r.order.financialStatus === 'refunded' || r.order.status === 'REFUNDED';
}

function canShareRefundDetails(r: PortalRecord): boolean {
  return isCodOrder(r.order) && !r.isExchange && r.returnStatus !== 'CANCELLED' && r.issueDecision !== 'REJECT' && !isRefunded(r);
}

const STATUS_TEXT: Record<string, string> = {
  INITIATED: 'Return requested',
  PICKUP_SCHEDULED: 'Pickup scheduled',
  PICKED_UP: 'Picked up',
  IN_TRANSIT: 'On the way to our warehouse',
  RECEIVED: 'Received at our warehouse',
  QC_PENDING: 'Received at our warehouse',
  QC_APPROVED: 'Quality check passed',
  QC_REJECTED: 'Return not accepted',
  REFUND_PENDING: 'Refund being processed',
  REFUNDED: 'Refunded',
  CANCELLED: 'Return cancelled',
};

/** What the customer sees. No address, phone or raw bank/UPI account numbers. */
export function buildPortalView(r: PortalRecord) {
  const response = (r.pickupCustomerResponse as any) || null;
  const prePickup = PRE_PICKUP_STATUSES.includes(r.returnStatus);
  const refundRrn = r.refundRrn || r.order.refundRrn || null;
  const refundArn = r.refundArn || r.order.refundArn || null;
  const refundSource = r.refundSource || r.order.refundSource || null;
  const refundGatewayStatus = r.refundGatewayStatus || r.order.refundGatewayStatus || null;
  const detailsShared = Boolean(r.refundDetails && !r.refundDetails.purgedAt);
  const refunded = isRefunded(r);
  // Only the pieces coming back; a return recorded without them (warehouse scan) shows the order's.
  const returned = ((r as any).items || []).map((line: any) => ({ ...line.orderItem, quantity: line.quantity }));
  const lines = returned.length ? returned : (r.order as any).items;
  return {
    orderName: r.order.shopifyOrderName,
    customerFirstName: (r.order.customerName || '').trim().split(/\s+/)[0] || 'there',
    status: STATUS_TEXT[r.returnStatus] || 'In progress',
    returnStatusCode: r.returnStatus,
    returnAwb: r.returnWaybillNumber,
    carrier: r.carrier,
    isExchange: r.isExchange,
    orderTotal: Number(r.order.totalAmount || 0),
    items: Array.isArray(lines)
      ? lines.slice(0, 6).map((item: any) => ({
          title: String(item.title || ''),
          variantTitle: item.variantTitle || null,
          quantity: Number(item.quantity || 1),
          imageUrl: item.imageUrl || null,
        }))
      : [],
    pickup: {
      canRespond: prePickup,
      issue: prePickup && r.pickupIssue ? 'The courier could not complete your pickup.' : null,
      response: response ? { action: response.action, preferredDate: response.preferredDate || null, at: response.at } : null,
    },
    refund: {
      cod: isCodOrder(r.order),
      refunded,
      detailsLocked: detailsShared,
      canShareDetails: canShareRefundDetails(r) && !detailsShared && Boolean(refundDetailsKey()),
      shared: r.refundDetails ? { masked: r.refundDetails.masked, at: r.refundDetails.updatedAt } : null,
      amount: r.refundAmount ?? (refunded ? Number(r.order.totalAmount || 0) : null),
      rrn: refundRrn,
      arn: refundArn,
      source: refundSource,
      gatewayStatus: refundGatewayStatus,
      processedAt: r.refundProcessedAt || null,
      creditedAt: r.refundCreditedAt || null,
      referenceNote: r.issueReason || null,
    },
  };
}

// ── Actions ─────────────────────────────────────────────────────────────

const PORTAL_INCLUDE = {
  order: { include: { items: true } },
  items: { include: { orderItem: true } },
  refundDetails: true,
} as const;

function loadRecord(id: number) {
  return prisma.return.findUnique({ where: { id }, include: PORTAL_INCLUDE });
}

async function loadLatestCodOrActiveReturnByOrder(orderId: number) {
  const nonEx = await prisma.return.findFirst({
    where: { orderId, isExchange: false, returnStatus: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
    include: PORTAL_INCLUDE,
  });
  if (nonEx) return nonEx;
  return prisma.return.findFirst({
    where: { orderId, returnStatus: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'desc' },
    include: PORTAL_INCLUDE,
  });
}

async function loadByToken(token: string): Promise<PortalRecord> {
  const target = verifyPortalTarget(token);
  const record = target
    ? target.kind === 'order'
      ? await loadLatestCodOrActiveReturnByOrder(target.id)
      : await loadRecord(target.id)
    : null;
  if (!record) throw new PortalError('This link is invalid or no active return exists for this order. Write to contact@youthnic.com for help.', 404);
  return record;
}

export async function getPortalView(token: string) {
  return buildPortalView(await loadByToken(token));
}

export async function submitPickupResponse(token: string, body: any) {
  const r = await loadByToken(token);
  if (!PRE_PICKUP_STATUSES.includes(r.returnStatus)) throw new PortalError('Your parcel has already been picked up, so the pickup cannot be changed.', 409);
  const action = String(body?.action || '').toUpperCase() as PickupAction;
  if (!PICKUP_ACTIONS.includes(action)) throw new PortalError('Choose what you would like us to do.');

  const response: Record<string, string> = { action, at: new Date().toISOString() };
  const note = clean(body?.note, 300);
  if (note) response.note = note;
  if (action === 'UPDATE_CONTACT') {
    const phone = String(body?.phone ?? '').replace(/\D/g, '').slice(-10);
    const address = clean(body?.address, 250);
    const pincode = String(body?.pincode ?? '').replace(/\D/g, '');
    if (phone && !/^[6-9]\d{9}$/.test(phone)) throw new PortalError('Enter a 10-digit mobile number.');
    if (address && address.length < 10) throw new PortalError('Enter the full pickup address.');
    if (address && !/^\d{6}$/.test(pincode)) throw new PortalError('Enter the 6-digit pincode for the new address.');
    if (!phone && !address) throw new PortalError('Enter a new phone number or address.');
    if (phone) response.phone = phone;
    if (address) Object.assign(response, { address, pincode });
  }
  if (action === 'RESCHEDULE' || body?.preferredDate) response.preferredDate = validatePickupDate(body?.preferredDate);

  await prisma.return.update({ where: { id: r.id }, data: { pickupCustomerResponse: response } });
  await recordAccountTrailEvent({
    orderId: r.orderId,
    returnId: r.id,
    eventType: 'PICKUP_CUSTOMER_RESPONSE',
    actorType: 'EXTERNAL',
    actor: CUSTOMER,
    source: 'RETURN_PORTAL',
    status: 'COMPLETED',
    note: `${action.replace('_', ' ').toLowerCase()}${response.preferredDate ? ` on ${response.preferredDate}` : ''}${note ? `: ${note}` : ''}`,
    metadata: { action, preferredDate: response.preferredDate || null, newPhone: Boolean(response.phone), newAddress: Boolean(response.address) },
  }).catch((err: any) => logger.warn('Pickup response audit event not written', { returnId: r.id, error: err.message }));
  return buildPortalView({ ...r, pickupCustomerResponse: response });
}

function assertAwaitingDetails(r: PortalRecord): void {
  if (!canShareRefundDetails(r)) throw new PortalError('This return does not need bank or UPI details.', 409);
  if (r.refundDetails && !r.refundDetails.purgedAt && r.refundDetails.encrypted) throw new PortalError(DETAILS_LOCKED, 409);
}

// shortcut: kept in memory so the preview and the save share one paid call; move to the DB if the app runs as more than one process.
const upiLookups = new Map<string, { result: UpiLookup; at: number }>();

async function checkUpiId(returnId: number, upiId: string, limit = UPI_LOOKUP_LIMIT, failOnLimit = false): Promise<UpiLookup> {
  if (!upiLookupConfigured()) return null;
  const cacheKey = `${returnId}|${upiId}`;
  const hit = upiLookups.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.result;
  // Count before calling, atomically, so parallel requests cannot pass the limit.
  const reserved = await prisma.return.updateMany({
    where: { id: returnId, portalUpiLookups: { lt: limit } },
    data: { portalUpiLookups: { increment: 1 } },
  });
  if (!reserved.count) {
    if (failOnLimit) throw new PortalError(UPI_LIMIT_REACHED, 429);
    return null;
  }
  const result = await lookupUpiId(upiId);
  if (result) {
    if (upiLookups.size > 500) upiLookups.clear();
    upiLookups.set(cacheKey, { result, at: Date.now() });
  }
  return result;
}

/** The name a typed UPI ID is registered to, so the customer can check it before saving. */
export async function previewUpiName(token: string, body: any): Promise<{ name: string | null }> {
  const r = await loadByToken(token);
  assertAwaitingDetails(r);
  const result = await checkUpiId(r.id, normalizeUpiId(body?.upiId));
  if (result && !result.valid) throw new PortalError(UNKNOWN_UPI);
  return { name: result?.name ?? null };
}

export async function submitRefundDetails(token: string, body: any) {
  const key = refundDetailsKey();
  if (!key) throw new PortalError('We cannot collect bank details online right now. Please reply to our WhatsApp message.', 503);
  const r = await loadByToken(token);
  assertAwaitingDetails(r);
  let details = normalizeRefundDetails(body);
  if (details.method === 'UPI') {
    const found = await checkUpiId(r.id, details.upiId!, UPI_SAVE_LOOKUP_LIMIT, true);
    if (found && !found.valid) throw new PortalError(UNKNOWN_UPI);
    details = normalizeRefundDetails(body, found?.name);
  }
  const { masked, ...secret } = details;
  const data = { method: details.method, masked, encrypted: encryptRefundDetails(secret, key) };
  // Of two parallel submissions only one can win: a new row is a plain create,
  // an emptied one is replaced only if it is still the row read above.
  let saved;
  if (r.refundDetails) {
    const replaced = await prisma.customerRefundDetails.updateMany({
      where: { returnId: r.id, updatedAt: r.refundDetails.updatedAt },
      data: { ...data, purgedAt: null },
    });
    if (!replaced.count) throw new PortalError(DETAILS_LOCKED, 409);
    saved = { ...r.refundDetails, ...data, purgedAt: null, updatedAt: new Date() };
  } else {
    saved = await prisma.customerRefundDetails.create({ data: { returnId: r.id, ...data } }).catch((err: any) => {
      if (err?.code === 'P2002') throw new PortalError(DETAILS_LOCKED, 409);
      throw err;
    });
  }
  // New details put a waiting or failed payout back in the queue.
  await prisma.return.updateMany({ where: { id: r.id, errorMessage: { startsWith: 'Cashfree payout' } }, data: { errorMessage: null } });
  await recordAccountTrailEvent({
    orderId: r.orderId,
    returnId: r.id,
    eventType: 'REFUND_DETAILS_SUBMITTED',
    actorType: 'EXTERNAL',
    actor: CUSTOMER,
    source: 'RETURN_PORTAL',
    status: 'COMPLETED',
    note: `Customer shared ${details.method === 'UPI' ? 'a UPI ID' : 'a bank account'} for the COD refund: ${masked}`,
    metadata: { method: details.method, masked, replaced: Boolean(r.refundDetails) },
  }).catch((err: any) => logger.warn('Refund details audit event not written', { returnId: r.id, error: err.message }));
  return buildPortalView({ ...r, refundDetails: saved });
}

/** Staff: full payout details for the manual COD refund. Every view is audited. */
export async function revealRefundDetails(returnId: number, actor?: AccountTrailActor | null) {
  if (!actor?.uid) throw new PortalError('Sign in to view payout details.', 401);
  const row = await prisma.customerRefundDetails.findUnique({ where: { returnId }, include: { returnObj: { select: { orderId: true } } } });
  if (!row) throw new PortalError('The customer has not shared payout details yet.', 404);
  if (!row.encrypted) throw new PortalError('These details were deleted after the payout was recorded.', 410);
  const key = refundDetailsKey();
  if (!key) throw new PortalError('REFUND_DETAILS_KEY is not set on the server.', 503);
  const details = decryptRefundDetails(row.encrypted, key);
  await recordAccountTrailEvent({
    orderId: row.returnObj.orderId,
    returnId,
    eventType: 'REFUND_DETAILS_VIEWED',
    actorType: 'USER',
    actor,
    source: 'OMS_UI',
    status: 'COMPLETED',
    note: `Viewed customer payout details: ${row.masked}`,
  });
  return { method: row.method, masked: row.masked, ...details };
}

/**
 * Send the COD customer the link to share bank/UPI details, once per return
 * and only while none are on file. No-op unless the portal is configured.
 */
export async function requestCodRefundDetails(returnId: number): Promise<boolean> {
  if (!config.returnPortal.secret || !refundDetailsKey()) return false;
  const claimed = await prisma.return.updateMany({
    where: { id: returnId, refundDetailsRequestedAt: null, isExchange: false, refundDetails: { is: null } },
    data: { refundDetailsRequestedAt: new Date() },
  });
  if (!claimed.count) return false;
  const record = await prisma.return.findUnique({ where: { id: returnId }, include: { order: true } });
  const link = record ? orderPortalLink(record.orderId) || returnPortalLink(returnId) : null;
  if (!record?.order || !link || !isCodOrder(record.order)) return false;
  try {
    await notificationEngine.notifyCodRefundDetailsRequest(record.order, link, { amount: record.refundAmount });
  } catch (err: any) {
    logger.warn('COD refund details request not sent', { returnId, error: err.message });
  }
  return true;
}

/** A payout could not use these details: delete them and send the customer the form again. */
export async function reopenRefundDetails(returnId: number): Promise<void> {
  if (!config.returnPortal.secret || !refundDetailsKey()) return;
  await prisma.customerRefundDetails.updateMany({ where: { returnId }, data: { encrypted: null, purgedAt: new Date() } });
  await prisma.return.update({ where: { id: returnId }, data: { refundDetailsRequestedAt: new Date(), portalUpiLookups: 0 } });
  const record = await prisma.return.findUnique({ where: { id: returnId }, include: { order: true } });
  const link = record ? orderPortalLink(record.orderId) || returnPortalLink(returnId) : null;
  if (!record?.order || !link) return;
  try {
    await notificationEngine.notifyCodRefundDetailsRequest(record.order, link, { retry: true, amount: record.refundAmount });
  } catch (err: any) {
    logger.warn('COD refund details request not resent', { returnId, error: err.message });
  }
}

/** Manual Support Desk trigger: send (or resend) the /r/:token COD refund form via Gmail thread + WhatsApp. */
export async function sendCodRefundDetailsLink(
  returnId: number,
  options: {
    sendEmail?: (ctx: { order: PortalRecord['order']; link: string; text: string }) => Promise<void>;
  } = {}
): Promise<{
  sent: boolean;
  link: string | null;
  alreadyShared?: boolean;
  masked?: string | null;
  reason?: string;
}> {
  if (!config.returnPortal.secret || !refundDetailsKey()) {
    return {
      sent: false,
      link: null,
      reason: 'RETURN_PORTAL_SECRET / REFUND_DETAILS_KEY are not configured on the server.',
    };
  }
  const record = await loadRecord(returnId);
  if (!record) return { sent: false, link: null, reason: 'Return record not found.' };
  if (!isCodOrder(record.order)) return { sent: false, link: null, reason: 'Order is prepaid, not COD.' };
  if (record.refundDetails && !record.refundDetails.purgedAt) {
    return {
      sent: false,
      link: orderPortalLink(record.orderId) || returnPortalLink(returnId),
      alreadyShared: true,
      masked: record.refundDetails.masked,
      reason: 'Customer already submitted payout details.',
    };
  }
  if (!canShareRefundDetails(record)) {
    return { sent: false, link: null, reason: 'This return is not eligible for COD payout details collection.' };
  }
  const link = orderPortalLink(record.orderId) || returnPortalLink(returnId);
  if (!link) return { sent: false, link: null, reason: 'Could not sign return portal link.' };

  if (options.sendEmail) {
    const text = [
      `Hi ${record.order.customerName || 'Customer'},`,
      '',
      `Your return for Youthnic order ${record.order.shopifyOrderName} is being processed. Since you paid cash on delivery, please submit your UPI ID or bank account once using this permanent secure link:`,
      '',
      link,
      '',
      'You can bookmark the same link anytime to track your refund and bank RRN. For your safety, please do not send bank details in plain email or chat.',
      '',
      'Warm regards,',
      'Youthnic Support',
    ].join('\n');
    // Send on the Gmail thread first so a Gmail permission/connection failure aborts cleanly.
    await options.sendEmail({ order: record.order, link, text });
    await prisma.return.update({
      where: { id: returnId },
      data: { refundDetailsRequestedAt: new Date() },
    });
    await notificationEngine.notifyCodRefundDetailsRequest(record.order, link, { skipEmail: true, amount: record.refundAmount });
  } else {
    await prisma.return.update({
      where: { id: returnId },
      data: { refundDetailsRequestedAt: new Date() },
    });
    await notificationEngine.notifyCodRefundDetailsRequest(record.order, link, { amount: record.refundAmount });
  }
  await recordAccountTrailEvent({
    orderId: record.orderId,
    returnId,
    eventType: 'REFUND_DETAILS_LINK_SENT',
    actorType: 'USER',
    source: 'SUPPORT_DESK',
    status: 'COMPLETED',
    note: options.sendEmail
      ? 'Sent COD refund details form link via Gmail thread and WhatsApp'
      : 'Sent COD refund details form link via WhatsApp and Email',
  }).catch(() => {});

  return { sent: true, link };
}
