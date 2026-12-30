/**
 * Order actions a support ticket may take: resend a returned parcel, book a
 * return, book an exchange. Code checks eligibility against fresh records, and
 * one claim row per order and action keeps repeated emails and retries from
 * creating anything twice.
 */

import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { returnWindowClosesAt } from '../orders/order-tabs';
import { isExchangeReplacement } from '../accounts/accounts-helpers';
import { isOrderContact } from '../returns/portal-link';
import { ticketNumber } from './support-assistant';
import { buildCaseFacts, findReplacement, paymentKind, type CaseFacts } from './support-case';

export type SupportActionType = 'RESHIP' | 'RETURN' | 'EXCHANGE';
export type ReshipStage = 'OFFERED' | 'CONFIRMED' | 'DECLINED' | 'NEEDS_AGENT' | 'CREATED';

export interface SupportActionResult {
  type: SupportActionType;
  /** Plain sentence for the customer. */
  message: string;
  orderName?: string;
  returnId?: number;
  alreadyDone?: boolean;
}

/** A rule said no; the ticket goes to a person with this reason. */
export class SupportActionBlocked extends Error {}

const STALE_CLAIM_MS = 10 * 60 * 1000;

// Loaded on first use: the email sync imports this module and must not pull in every courier client.
const shopify = async () => (await import('../shopify/shopify.service')).default;

const orderInclude = {
  shipment: { include: { trackingLogs: { orderBy: { scannedAt: 'desc' as const }, take: 15 } } },
  items: true,
  returns: { orderBy: { createdAt: 'desc' as const }, include: { refundDetails: true } },
};

/** Read the courier's latest scan before quoting it; a slow or failing courier leaves the stored one. */
export async function refreshCourierStatus(order: any, timeoutMs = 8000): Promise<boolean> {
  const status = String(order?.shipment?.status || '').toUpperCase();
  if (!order?.shipment?.waybillNumber || order.deliveredAt || ['DELIVERED', 'RTO_DELIVERED', 'CANCELLED'].includes(status)) {
    return false;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const { default: orderService } = await import('../orders/order.service');
    await Promise.race([
      orderService.getOrderNdrDetails(order.id, true),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('courier refresh timed out')), timeoutMs);
      }),
    ]);
    return true;
  } catch (error: any) {
    logger.warn('[SupportActions] Courier refresh skipped', { orderId: order.id, error: error?.message });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function findRelatedOrders(order: any): Promise<any[]> {
  const base = String(order?.shopifyOrderName || '').replace(/-(?:EX-FWD|EX|FWD|RS)$/i, '');
  if (!base) return [];
  return prisma.order.findMany({
    where: {
      OR: [
        { shopifyOrderName: { equals: base, mode: 'insensitive' } },
        { shopifyOrderName: { startsWith: `${base}-`, mode: 'insensitive' } },
      ],
    },
    include: orderInclude,
  });
}

/** Why this order cannot be resent automatically, or null when it can. */
export function reshipBlocker(order: any, facts: CaseFacts, relatedOrders: any[] = []): string | null {
  if (facts.stage !== 'RTO_IN_TRANSIT' && facts.stage !== 'RTO_RECEIVED') return 'The parcel is not returning to us';
  if (isExchangeReplacement(order)) return 'Exchange replacement parcels are handled by the team';
  if (/-RS$/i.test(String(order.shopifyOrderName || ''))) return 'This order is already a reshipment';
  if (findReplacement(order, relatedOrders)) return 'A reshipment order already exists';
  if (order.status === 'CANCELLED') return 'The order is cancelled';
  if (paymentKind(order) !== 'COD') return 'Prepaid order: the team decides between refund and reshipment';
  if (facts.refund) return 'A refund is recorded on this order';
  // A new order collects the full total, so any advance already paid would be charged twice.
  const outstanding = order.totalOutstanding;
  if (
    /^(?:partially_)?(?:paid|refunded)$/i.test(String(order.financialStatus || '')) ||
    (typeof outstanding === 'number' && outstanding > 0 && outstanding < Number(order.totalAmount) - 1)
  ) {
    return 'Part or all of this order was already paid: the team decides';
  }
  if (facts.nonDelivery.causes.includes('REFUSED')) return 'The courier recorded that the parcel was refused';
  if (facts.nonDelivery.causes.includes('UNSERVICEABLE')) return 'The courier cannot service this address';
  if (!(Number(order.totalAmount) > 0)) return 'The order has no amount to collect';
  const items: any[] = order.items || [];
  if (!items.length || items.some((item) => !item.shopifyVariantId)) return 'An item has no Shopify variant to check stock for';
  return null;
}

/** Why a return or exchange cannot be booked without a person, or null when it can. */
export function returnBlocker(order: any, now = Date.now()): string | null {
  if (isExchangeReplacement(order)) return 'Exchange replacement orders are handled by the team';
  const closesAt = returnWindowClosesAt(order);
  if (!closesAt) return 'The order has no delivery date yet';
  if (closesAt.getTime() < now) return 'The return window is over';
  if ((order.returns || []).some((r: any) => r.returnStatus !== 'CANCELLED')) return 'This order already has a return or exchange';
  const items: any[] = order.items || [];
  if (items.length !== 1 || items[0].quantity !== 1) return 'The order has more than one item: confirm which one';
  return null;
}

const NEGATION_RE = /\b(?:no|not|never|nahi+|nhi|don'?t|cancel|stop)\b|n't\b/i;
const ADDRESS_CHANGE_RE = /\b(?:new|different|another|change[ds]?|update|instead|but)\b|\b\d{6}\b/i;

// Every word must belong to a plain yes; any other ("office", "brother") goes to a person.
const CONFIRM_WORDS = new Set(
  (
    'yes yeah yep sure ok okay confirm confirmed haan ha ji please pls plz kindly send resend ship dispatch it this that ' +
    'again same the to address on at my me order parcel i agree go ahead proceed correct is fine hi hello sir madam team ' +
    'dear thanks thank you cash cod delivery'
  ).split(' ')
);
const SIGN_OFF_RE = /\n\s*(?:thanks|thank\s+you|regards|best|warm\s+regards|sent\s+from)\b/i;

/** A clear yes to "same address?": anything hedged, negated or naming another place goes to a person. */
export function isAddressConfirmation(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean || clean.length > 160 || clean.includes('?')) return false;
  if (NEGATION_RE.test(clean) || ADDRESS_CHANGE_RE.test(clean)) return false;
  if (!/^\s*(?:yes|yeah|yep|sure|ok(?:ay)?|confirm(?:ed)?|haan|ha\s+ji|please\s+(?:send|resend|ship)|same\s+address)\b/i.test(clean)) {
    return false;
  }
  const words = clean.split(SIGN_OFF_RE)[0].toLowerCase().match(/[\p{L}\p{N}']+/gu) || [];
  return words.every((word) => CONFIRM_WORDS.has(word));
}

export function isDecline(text: string): boolean {
  return /^\s*(?:no|nope|nahi+|nhi|don'?t|do\s+not|cancel)\b/i.test(String(text || ''));
}

const SIZE_WORDS: Record<string, string> = {
  'extra small': 'xs', small: 's', medium: 'm', large: 'l', 'extra large': 'xl', 'double xl': 'xxl',
};

/** Spelled-out sizes as letters, so "large" in an email and a "Large" or "L" option compare equal. */
const asSizes = (text: string) =>
  // Longest phrases first, so "extra large" is not read as "large".
  Object.entries(SIZE_WORDS)
    .sort((a, b) => b[0].length - a[0].length)
    .reduce((out, [word, size]) => out.replace(new RegExp(`\\b${word}\\b`, 'g'), size), text.toLowerCase());

const mentions = (text: string, value: string) => {
  const escaped = value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Apostrophes are not boundaries, so "I'm" never reads as size M.
  return new RegExp(`(?:^|[\\s,.:;(/-])${escaped}(?=$|[\\s,.:;)!?/-])`, 'i').test(text);
};

/**
 * The one other variant the customer asked for: every option they name changes,
 * every option they do not name stays. Null when that is not exactly one variant.
 */
export function pickExchangeVariant<T extends { id: string; options: Record<string, string> }>(
  variants: T[],
  currentId: string,
  text: string
): T | null {
  const current = variants.find((v) => v.id === currentId);
  if (!current) return null;
  const clean = asSizes(String(text || ''));
  const wanted: Record<string, string> = {};
  for (const name of Object.keys(current.options)) {
    const named = [...new Set(variants.map((v) => v.options[name]))].filter(
      (value) => value !== current.options[name] && mentions(clean, asSizes(value))
    );
    if (named.length > 1) return null;
    if (named.length === 1) wanted[name] = named[0];
  }
  if (!Object.keys(wanted).length) return null;
  const matches = variants.filter((v) =>
    Object.keys(current.options).every((name) => v.options[name] === (wanted[name] ?? current.options[name]))
  );
  return matches.length === 1 ? matches[0] : null;
}

/** The action a ticket is waiting for, from the conversation stage it reached. */
export function pendingSupportAction(ai: any): SupportActionType | null {
  if (ai?.reshipFlow?.stage === 'CONFIRMED') return 'RESHIP';
  const stage = ai?.assistant?.stage || ai?.returnFlow?.stage;
  const done = (type: string) => (ai?.actions || []).some((a: any) => a.type === type);
  if (stage === 'CONFIRMED_EXCHANGE' && !done('EXCHANGE')) return 'EXCHANGE';
  if (stage === 'ARRANGING_RETURN' && !done('RETURN')) return 'RETURN';
  return null;
}

interface Claim {
  status: 'PENDING' | 'DONE' | 'FAILED';
  at: string;
  ticketId: number;
  result?: SupportActionResult;
  error?: string;
}

/** A finished booking that was cancelled since may be made again, by a person. */
async function wasCancelled(result: SupportActionResult): Promise<boolean> {
  if (result.returnId) {
    return (await prisma.return.findUnique({ where: { id: result.returnId } }))?.returnStatus === 'CANCELLED';
  }
  if (result.type !== 'RESHIP' || !result.orderName) return false;
  const rows = await prisma.order.findMany({ where: { shopifyOrderName: result.orderName } });
  return rows.length > 0 && rows.every((row) => row.status === 'CANCELLED');
}

/**
 * Take the one claim for this order and action. A finished claim returns its
 * result; a failed or abandoned one can only be taken again by a person.
 */
async function claimAction(key: string, pending: string, manual: boolean): Promise<SupportActionResult | null> {
  try {
    await prisma.setting.create({ data: { key, value: pending } });
    return null;
  } catch (error: any) {
    if (error?.code !== 'P2002') throw error;
  }
  const row = await prisma.setting.findUnique({ where: { key } });
  // Gone again: the other request was refused and released its claim a moment ago.
  if (!row) throw new SupportActionBlocked('This action is already running');
  const claim = JSON.parse(row.value) as Claim;
  if (claim.status === 'DONE' && claim.result) {
    if (!(await wasCancelled(claim.result))) return { ...claim.result, alreadyDone: true };
    if (!manual) throw new SupportActionBlocked('The earlier booking was cancelled: a person decides whether to make it again');
  } else if (claim.status === 'PENDING' && Date.now() - new Date(claim.at).getTime() < STALE_CLAIM_MS) {
    throw new SupportActionBlocked('This action is already running');
  }
  if (!manual) throw new SupportActionBlocked(`An earlier attempt did not finish${claim.error ? `: ${claim.error}` : ''}`);
  const taken = await prisma.setting.updateMany({ where: { key, value: row.value }, data: { value: pending } });
  if (!taken.count) throw new SupportActionBlocked('This action is already running');
  return null;
}

/** Writes only over this attempt's own claim: a later retry that took it over keeps it. */
async function settleClaim(key: string, pending: string, claim: Claim): Promise<void> {
  await prisma.setting.updateMany({ where: { key, value: pending }, data: { value: JSON.stringify(claim) } });
}

async function reship(order: any, related: any[], ticket: any): Promise<SupportActionResult> {
  const facts = buildCaseFacts(order, { relatedOrders: related });
  const blocker = reshipBlocker(order, facts, related);
  if (blocker) throw new SupportActionBlocked(blocker);

  const shopifyService = await shopify();
  const stock = await shopifyService.getVariantStock(order.items.map((i: any) => i.shopifyVariantId));
  // Two lines can be the same variant, so compare the running total with its stock.
  const needed = new Map<string, number>();
  for (const item of order.items) {
    const id = String(item.shopifyVariantId).replace(/\D/g, '');
    needed.set(id, (needed.get(id) ?? 0) + item.quantity);
    if ((stock.get(id) ?? 0) < needed.get(id)!) {
      throw new SupportActionBlocked(`${item.title}${item.variantTitle ? ` (${item.variantTitle})` : ''} is out of stock`);
    }
  }

  const bare = order.shopifyOrderName.replace(/^#+/, '');
  const created = await shopifyService.createReshipmentOrderOnShopify({
    parentShopifyOrderId: order.shopifyOrderId,
    parentOrderName: order.shopifyOrderName,
    orderName: `${bare}-RS`,
    items: order.items.map((i: any) => ({ variantId: i.shopifyVariantId, quantity: i.quantity, price: i.price })),
    totalAmount: Number(order.totalAmount),
    note: `Reshipment of ${order.shopifyOrderName} after return to origin. Customer confirmed the address by email (ticket ${ticketNumber(ticket.id)}).`,
    customer: order,
  });

  // Import now so it reaches the dispatch queue; the Shopify webhook covers a failure here.
  try {
    const { default: orderService } = await import('../orders/order.service');
    await orderService.syncOrderFromWebhook(await shopifyService.fetchOrder(created.shopifyOrderId));
  } catch (error: any) {
    logger.warn('[SupportActions] Reshipment created on Shopify; OMS import will follow the webhook', {
      orderName: created.shopifyOrderName,
      error: error?.message,
    });
  }
  await shopifyService.addOrderTags(order.shopifyOrderId, [`Reshipped:${bare}-RS`]).catch(() => undefined);

  const amount = Number(order.totalAmount).toLocaleString('en-IN');
  return {
    type: 'RESHIP',
    orderName: created.shopifyOrderName,
    message: `We have created your new order ${created.shopifyOrderName} to the same address. It is Cash on Delivery: ₹${amount}. We will send you the tracking link once it ships.`,
  };
}

const RETURN_REASONS: Record<string, string> = {
  SIZE: 'Size or fit issue',
  COLOR: 'Colour not as expected',
  OTHER: 'Customer did not want the item',
};

async function bookReturn(order: any, ticket: any): Promise<SupportActionResult> {
  const blocker = returnBlocker(order);
  if (blocker) throw new SupportActionBlocked(blocker);
  const ai = ticket.aiAnalysis || {};
  const reason = RETURN_REASONS[ai.returnReason] || 'Return requested by email';
  const { default: returnService } = await import('../returns/return.service');
  const result = await returnService.createReturn(order.id, `${reason} (ticket ${ticketNumber(ticket.id)})`, [
    { orderItemId: order.items[0].id, quantity: 1 },
  ]);
  return {
    type: 'RETURN',
    returnId: result.returnId,
    message: `Your return for order ${order.shopifyOrderName} is booked. ${result.carrier || 'The courier'} will collect it; reverse pickup AWB ${result.returnWaybill}.`,
  };
}

async function bookExchange(order: any, ticket: any): Promise<SupportActionResult> {
  const blocker = returnBlocker(order);
  if (blocker) throw new SupportActionBlocked(blocker);
  const item = order.items[0];
  const currentId = String(item.shopifyVariantId || '').replace(/\D/g, '');
  if (!currentId) throw new SupportActionBlocked('The item has no Shopify variant to exchange');

  const variants = await (await shopify()).getSiblingVariants(currentId);
  const ai = ticket.aiAnalysis || {};
  const chosen = pickExchangeVariant(variants, currentId, ai.exchangeChoiceText || ai.cleanLatestText || '');
  if (!chosen) throw new SupportActionBlocked('Which size or colour they want is not clear');
  if (chosen.quantity < 1) throw new SupportActionBlocked(`${chosen.title} is out of stock`);

  const ask = ai.returnReason === 'COLOR' ? 'Colour not as expected' : 'Size or fit issue';
  const { default: returnService } = await import('../returns/return.service');
  const result = await returnService.createExchange(order.id, {
    returnOrderItemId: item.id,
    returnQuantity: 1,
    returnReason: `${ask} (ticket ${ticketNumber(ticket.id)})`,
    exchangeType: 'SIZE',
    exchangeVariantId: chosen.id,
    exchangeSku: chosen.sku || undefined,
    exchangeTitle: chosen.title,
  });
  return {
    type: 'EXCHANGE',
    returnId: result.returnId,
    message: `Your exchange for ${chosen.title} is booked. ${result.carrier} will collect the old item; reverse pickup AWB ${result.returnWaybill}.`,
  };
}

/**
 * Run one action for a ticket. `manual` is a person clicking: it may retry a
 * failed attempt. The automatic path never retries.
 */
export async function runSupportAction(input: {
  ticketId: number;
  type: SupportActionType;
  actor: string;
  manual?: boolean;
}): Promise<SupportActionResult> {
  const ticket = await prisma.inboundEmail.findUnique({ where: { id: input.ticketId } });
  if (!ticket?.orderId) throw new SupportActionBlocked('Link the ticket to an order first');
  const order = await prisma.order.findUnique({ where: { id: ticket.orderId }, include: orderInclude });
  if (!order) throw new SupportActionBlocked('The linked order no longer exists');
  if (!isOrderContact(order, ticket.fromEmail)) {
    throw new SupportActionBlocked('The sender email does not match the order');
  }

  const key = `support_action:${input.type}:${order.id}`;
  const pending = JSON.stringify({ status: 'PENDING', at: new Date().toISOString(), ticketId: ticket.id } satisfies Claim);
  const done = await claimAction(key, pending, Boolean(input.manual));
  let result = done;
  if (!result) {
    try {
      result =
        input.type === 'RESHIP'
          ? await reship(order, await findRelatedOrders(order), ticket)
          : input.type === 'RETURN'
            ? await bookReturn(order, ticket)
            : await bookExchange(order, ticket);
    } catch (error: any) {
      // A rule that said no created nothing, so the claim is free again.
      if (error instanceof SupportActionBlocked) await prisma.setting.deleteMany({ where: { key, value: pending } }).catch(() => undefined);
      else await settleClaim(key, pending, { status: 'FAILED', at: new Date().toISOString(), ticketId: ticket.id, error: String(error?.message).slice(0, 200) });
      throw error;
    }
    await settleClaim(key, pending, { status: 'DONE', at: new Date().toISOString(), ticketId: ticket.id, result });
  }

  // Link the action to the ticket (and through it to both orders).
  const fresh = await prisma.inboundEmail.findUnique({ where: { id: ticket.id } });
  const ai = (fresh?.aiAnalysis as Record<string, any>) || {};
  if (!result.alreadyDone || !(ai.actions || []).some((a: any) => a.type === input.type)) {
    await prisma.inboundEmail.update({
      where: { id: ticket.id },
      data: {
        aiAnalysis: {
          ...ai,
          actionBlocked: null,
          ...(input.type === 'RESHIP' ? { reshipFlow: { stage: 'CREATED', at: new Date().toISOString() } } : {}),
          actions: [
            ...(ai.actions || []),
            { type: input.type, at: new Date().toISOString(), by: input.actor, detail: result.message, orderName: result.orderName || null, returnId: result.returnId || null },
          ],
        },
      },
    });
    await prisma.syncLog
      .create({
        data: {
          orderId: order.id,
          syncType: input.type === 'RESHIP' ? 'SHIPMENT_CREATE' : 'RETURN_CREATE',
          status: 'SUCCESS',
          message: `Support ${input.type.toLowerCase()} from ${ticketNumber(ticket.id)} by ${input.actor}${result.orderName ? `: created ${result.orderName}` : ''}`,
        },
      })
      .catch(() => undefined);
  }
  return result;
}
