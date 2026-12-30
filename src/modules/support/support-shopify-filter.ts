/**
 * Shopify-Only Support Mail Filter, Order-Grounded Reply Builder & Safe Automation Rules.
 *
 * Keeps non-customer noise (newsletters, OTPs, bank alerts, GitHub/SaaS notifications,
 * vendor mail, marketplace digests) out of Support Desk before spending LLM tokens,
 * and grounds suggested/automated replies in real DB order facts (Velocity vs Delhivery,
 * live tracking URL, return status, and refund RRN/ARN).
 */

import prisma from '../../database/prisma';
import { getTrackingUrl, isVelocityCourier } from '../../utils/courier';
import { orderPortalLink } from '../returns/portal-link';
import { buildNonDeliveryReply, checkingLine, type CaseFacts } from './support-case';

export const SUPPORT_AUTOMATION_KEY = 'support_automation_config';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'you', 'your', 'with', 'have', 'has', 'had', 'this', 'that', 'from',
  'are', 'was', 'were', 'not', 'but', 'what', 'did', 'think', 'about', 'can', 'will', 'would',
  'please', 'kindly', 'hi', 'hello', 'dear', 'sir', 'mam', 'maam', 'regards', 'thanks', 'thank',
  're', 'fwd', 'order', 'youthnic', 'com', 'http', 'https', 'wrote', 'sent', 'mail', 'email',
]);

/** Separate the customer's latest reply from quoted thread history / Judge.me URL blobs. */
export function splitEmailQuotes(rawBody: string | null | undefined): { latest: string; quoted: string; lastYouthnicNote: string | null } {
  const text = String(rawBody || '').replace(/\r\n/g, '\n').trim();
  if (!text) return { latest: '', quoted: '', lastYouthnicNote: null };

  // Find common email quote boundaries: "On Mon, ... wrote:", "-----Original Message-----", first "> " block.
  const quoteIdx = text.search(
    /^(?:On\s+.{8,140}\bwrote:|On\s+(?=[^\n]*\d)[^\n]{8,160}\n[^\n]{0,80}?\bwrote:|From:\s+.+|-----Original Message-----|_{5,}|>{1,}\s)/m
  );
  let latest = quoteIdx > 0 ? text.slice(0, quoteIdx).trim() : quoteIdx === 0 ? '' : text;
  let quoted = quoteIdx >= 0 ? text.slice(quoteIdx).trim() : '';

  // Strip stray URL-encoded review/tracking noise left inline.
  latest = latest.replace(/https?:\/\/\S{60,}/g, '').replace(/%[0-9A-Fa-f]{2}\S{25,}/g, '').trim();
  if (!latest && quoteIdx > 0) {
    const cleanLine = text
      .slice(0, quoteIdx)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('>') && !/^On\s+.+wrote:/i.test(l) && !/https?:\/\/\S{50,}/.test(l));
    latest = cleanLine || '';
  }

  let lastYouthnicNote: string | null = null;
  if (quoted && /youthnic|contact@youthnic\.com|returns@youthnic\.com/i.test(quoted)) {
    const strippedQuote = quoted
      // The attribution itself, wrapped or not, is not part of what we said.
      .replace(/^[> ]*On\s+(?=[^\n]*\d)[^\n]{8,160}(?:\n[^\n]{0,80}?)?\bwrote:.*$/gm, '')
      .split('\n')
      .map((l) => l.replace(/^>+\s?/, '').trim())
      .filter((l) => l && !/^On\s+.+wrote:/i.test(l) && !/\[image:/i.test(l) && !/%[0-9A-Fa-f]{2}\S{20,}/.test(l) && !/^https?:\/\//.test(l));
    const idx = strippedQuote.findIndex((l) => !/^Hi\s/i.test(l) && l.length > 15);
    if (idx >= 0) lastYouthnicNote = strippedQuote.slice(idx, idx + 3).join(' ').slice(0, 260);
  }

  return { latest, quoted, lastYouthnicNote };
}

/** Extract meaningful lowercase keywords for Knowledge Base self-learning (never Judge.me stopwords). */
export function extractLearningKeywords(subject: string, latestBody: string): string {
  const tokens = `${subject} ${latestBody}`
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
  return [...new Set(tokens)].slice(0, 8).join(', ');
}

export type ShopifyMatchSource = 'ORDER_NUMBER' | 'CUSTOMER_EMAIL' | 'THREAD' | 'KEYWORD';

export interface ExchangeDispatchAlert {
  isCritical: boolean;
  parentOrderName?: string;
  exchangeOrderId?: number;
  exchangeOrderName?: string;
  exchangeStatus?: string;
  reason: string;
}

export interface RelatedOrderSummary {
  id: number;
  shopifyOrderName: string;
  status: string;
  paymentMethod?: string | null;
  totalAmount: number;
  waybillNumber?: string | null;
  courier?: string | null;
  isExchangeForward: boolean;
  undispatched: boolean;
}

export interface SupportAutomationConfig {
  shopifyOnlyFilter: boolean;
  skipNewsletters: boolean;
  autoReplyOrderStatus: boolean;
  autoReplyTransitDelay: boolean;
  autoReplyRefundStatus: boolean;
  autoFlagUrgentDamage: boolean;
  minConfidence: number;
  /** Email a ticket number back for every new customer ticket. */
  autoAcknowledge: boolean;
  /** Let the AI ask why, offer an exchange and ask for photos on return mail. */
  aiReturnAssistant: boolean;
  /** Create return, exchange and reshipment orders once the customer confirms, without a click. */
  autoCreateOrders: boolean;
}

export const DEFAULT_AUTOMATION_CONFIG: SupportAutomationConfig = {
  shopifyOnlyFilter: true,
  skipNewsletters: true,
  autoReplyOrderStatus: false,
  autoReplyTransitDelay: false,
  autoReplyRefundStatus: false,
  autoFlagUrgentDamage: true,
  minConfidence: 0.9,
  autoAcknowledge: true,
  aiReturnAssistant: true,
  autoCreateOrders: false,
};

export interface FilterClassification {
  accepted: boolean;
  matchedBy?: ShopifyMatchSource;
  reason: string;
}

const BLOCKED_LOCAL_PART = /^(noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster|bounce|bounces|newsletter|news|marketing|promotions?|offers?|alerts?|notifications?|updates?|billing|receipts?|statements?|security|automated|daemon|robot|sysadmin)([.+_-]|$)/i;

const BLOCKED_SENDER_DOMAINS = [
  'shopifyemail.com',
  'shopify.com',
  'easebuzz.com',
  'easebuzz.in',
  'phonepe.com',
  'razorpay.com',
  'gokwik.co',
  'delhivery.com',
  'velocityshipping.in',
  'velocity.in',
  'github.com',
  'google.com',
  'accounts.google.com',
  'facebookmail.com',
  'facebook.com',
  'instagram.com',
  'pinterest.com',
  'linkedin.com',
  'cloudflare.com',
  'hostinger.com',
  'resend.com',
  'kwikengage.ai',
  'sentry.io',
  'vercel.com',
  'stripe.com',
  'amazon.in',
  'amazon.com',
  'flipkart.com',
  'myntra.com',
  'meesho.com',
  'shiprocket.in',
  'zoho.com',
  'notion.so',
  'slack.com',
  'canva.com',
  'figma.com',
  'openai.com',
  'anthropic.com',
];

const SUPPORT_KEYWORD_RE = /\b(order|tracking|track|delivery|delivered|undelivered|where\s+is\s+my|shipment|parcel|package|awb|waybill|docket|courier|dispatch(?:ed)?|delay(?:ed)?|return(?:s|ed|ing)?|refund(?:s|ed|ing)?|exchange|replace(?:ment)?|size\s*(?:swap|change|issue|chart|exchange)?|fitting|tight|loose|damaged?|defective|torn|stain(?:ed)?|wrong\s+(?:item|product|size|color|colour)|missing\s+(?:item|piece)|cancel(?:lation|led)?|cod|upi|rrn|utr|arn|payment|invoice|pickup|reverse|kurti|youthnic|money\s*back|not\s+received|nahi\s*aaya|nhi\s*aaya|paise|wapas|kab\s+(?:aayega|milega|tak)|mil\s+gaya|galat|kharab|phata|badalna|bakwas|kahan?\s+hai|bheja|bhej\s+diya)\b/i;

export function isBlockedBulkOrVendorSender(
  fromEmail: string,
  headers: { autoSubmitted?: string; precedence?: string; listUnsubscribe?: string; autoSuppress?: string },
  skipNewsletters = true
): string | null {
  const email = fromEmail.trim().toLowerCase();
  if (!email || !email.includes('@')) return 'MISSING_SENDER';
  if (headers.autoSubmitted && headers.autoSubmitted.toLowerCase() !== 'no') return 'AUTO_SUBMITTED';
  if (skipNewsletters) {
    const prec = (headers.precedence || '').toLowerCase();
    if (/\b(bulk|list|junk|auto_reply)\b/.test(prec)) return 'BULK_PRECEDENCE';
    if (headers.listUnsubscribe && headers.listUnsubscribe.trim()) return 'NEWSLETTER_UNSUBSCRIBE';
    if (headers.autoSuppress && headers.autoSuppress.trim()) return 'AUTO_RESPONSE_SUPPRESS';
  }
  const [local, domain] = email.split('@');
  if (BLOCKED_LOCAL_PART.test(local || '')) return 'NOREPLY_OR_SYSTEM_SENDER';
  if (domain && BLOCKED_SENDER_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) {
    return 'NON_CUSTOMER_VENDOR_DOMAIN';
  }
  return null;
}

export function classifyShopifySupportEmail(input: {
  fromEmail: string;
  ownEmail: string;
  subject: string;
  bodyText: string;
  headers: { autoSubmitted?: string; precedence?: string; listUnsubscribe?: string; autoSuppress?: string };
  matchedOrderByNumber: boolean;
  matchedOrderByEmail: boolean;
  matchedByExistingThread?: boolean;
  config: Pick<SupportAutomationConfig, 'shopifyOnlyFilter' | 'skipNewsletters'>;
}): FilterClassification {
  const sender = input.fromEmail.trim().toLowerCase();
  if (sender === input.ownEmail.trim().toLowerCase()) {
    return { accepted: false, reason: 'SELF_SENT' };
  }
  const blocked = isBlockedBulkOrVendorSender(sender, input.headers, input.config.skipNewsletters);
  if (blocked) {
    return { accepted: false, reason: blocked };
  }
  if (input.matchedByExistingThread) {
    return { accepted: true, matchedBy: 'THREAD', reason: 'Follow-up reply in an existing Shopify support thread' };
  }
  if (input.matchedOrderByNumber) {
    return { accepted: true, matchedBy: 'ORDER_NUMBER', reason: 'Matched Shopify order number in OMS' };
  }
  if (input.matchedOrderByEmail) {
    return { accepted: true, matchedBy: 'CUSTOMER_EMAIL', reason: 'Sender email matches a Shopify customer order' };
  }
  const combined = `${input.subject}\n${input.bodyText}`;
  if (SUPPORT_KEYWORD_RE.test(combined)) {
    return { accepted: true, matchedBy: 'KEYWORD', reason: 'Matches Shopify order/return/delivery query keywords' };
  }
  if (!input.config.shopifyOnlyFilter) {
    return { accepted: true, matchedBy: 'KEYWORD', reason: 'Shopify-only filter disabled' };
  }
  return { accepted: false, reason: 'NOT_SHOPIFY_QUERY' };
}

/** Extract candidate Youthnic / Shopify order numbers, keeping -EX-FWD variants and their base parent order. */
export function extractCandidateOrderNumbers(text: string): string[] {
  const found = new Set<string>();
  const addWithBase = (raw: string) => {
    const clean = raw.toUpperCase().replace(/^#/, '');
    if (!clean) return;
    found.add(clean);
    const base = clean.replace(/-(?:EX-FWD|EX|FWD|RTO)$/i, '');
    if (base && base !== clean) found.add(base);
  };
  const patterns = [
    /(?:#|order\s*(?:id|no|number)?\s*(?:is\s+)?[:#-]?\s*)((?:26YOU\d{3,6}|YOU\d{3,6}|\d{4,6})(?:-(?:EX-FWD|EX|FWD|RS))?)/gi,
    /\b(26YOU\d{3,6}(?:-(?:EX-FWD|EX|FWD|RS))?)\b/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) addWithBase(m[1]);
    }
  }
  return [...found];
}

const UNDISPATCHED_STATUSES = new Set([
  'NEW',
  'PENDING',
  'CONFIRMED',
  'READY_TO_DISPATCH',
  'MANIFEST_PENDING',
  'PROCESSING',
  'ON_HOLD',
  'UNFULFILLED',
]);

export function isUndispatchedOrder(order: any): boolean {
  if (!order) return false;
  const status = String(order.status || '').toUpperCase();
  if (status === 'CANCELLED' || status === 'RTO' || status === 'DELIVERED' || status === 'IN_TRANSIT' || status === 'OUT_FOR_DELIVERY' || status === 'DISPATCHED') {
    return false;
  }
  if (order.shipment?.waybillNumber) return false;
  return !status || UNDISPATCHED_STATUSES.has(status);
}

/** Detect an exchange replacement order (e.g. #26YOU6924-EX-FWD) raised but not yet dispatched. */
export function detectExchangeDispatchIssue(orders: any[]): ExchangeDispatchAlert | null {
  const list = Array.isArray(orders) ? orders.filter(Boolean) : [];
  for (const ord of list) {
    const name = String(ord.shopifyOrderName || '');
    if (/-(EX-FWD|FWD)$/i.test(name) && isUndispatchedOrder(ord)) {
      const base = name.replace(/-(EX-FWD|FWD)$/i, '');
      return {
        isCritical: true,
        parentOrderName: base,
        exchangeOrderId: ord.id,
        exchangeOrderName: name,
        exchangeStatus: ord.status,
        reason: `CRITICAL: Exchange replacement order ${name} for ${base} is raised (${ord.status || 'NEW'}) but NOT dispatched yet (no AWB).`,
      };
    }
  }
  for (const ord of list) {
    const exRet = Array.isArray(ord.returns)
      ? ord.returns.find(
          (r: any) =>
            r.isExchange &&
            r.returnStatus !== 'CANCELLED' &&
            !r.exchangeForwardAwb &&
            !['DISPATCHED', 'IN_TRANSIT', 'DELIVERED'].includes(String(r.exchangeForwardStatus || '').toUpperCase())
        )
      : null;
    if (exRet) {
      const sibling = list.find((o) => String(o.shopifyOrderName || '').toUpperCase().startsWith(`${String(ord.shopifyOrderName || '').toUpperCase()}-EX`));
      if (sibling && !isUndispatchedOrder(sibling)) continue;
      return {
        isCritical: true,
        parentOrderName: ord.shopifyOrderName,
        exchangeOrderId: sibling?.id,
        exchangeOrderName: sibling?.shopifyOrderName || undefined,
        exchangeStatus: sibling?.status || exRet.exchangeForwardStatus || 'PENDING',
        reason: sibling?.shopifyOrderName
          ? `CRITICAL: Exchange replacement order ${sibling.shopifyOrderName} for ${ord.shopifyOrderName} has no forward AWB or dispatch scan yet.`
          : `CRITICAL: Exchange replacement for ${ord.shopifyOrderName} has no forward AWB or dispatch scan yet.`,
      };
    }
  }
  return null;
}

export function summarizeRelatedOrders(orders: any[]): RelatedOrderSummary[] {
  return (Array.isArray(orders) ? orders : [])
    .filter(Boolean)
    .map((o) => ({
      id: o.id,
      shopifyOrderName: o.shopifyOrderName,
      status: o.status,
      paymentMethod: o.paymentMethod || null,
      totalAmount: Number(o.totalAmount || 0),
      waybillNumber: o.shipment?.waybillNumber || null,
      courier: o.shipment?.courier || null,
      isExchangeForward: /-(EX-FWD|FWD)$/i.test(String(o.shopifyOrderName || '')),
      undispatched: isUndispatchedOrder(o),
    }));
}

export function findCodReturnNeedingDetails(order: any): any | null {
  if (!order) return null;
  const isCod = /cod|cash/i.test(String(order.paymentMethod || '')) || /cash/i.test(String(order.paymentGateway || ''));
  if (!isCod) return null;
  if (String(order.status || '').toUpperCase() === 'REFUNDED' || String(order.financialStatus || '').toLowerCase() === 'refunded') {
    return null;
  }
  const returns = Array.isArray(order.returns) ? order.returns : [];
  return (
    returns.find(
      (r: any) =>
        !r.isExchange &&
        r.returnStatus !== 'CANCELLED' &&
        r.returnStatus !== 'REFUNDED' &&
        r.returnStatus !== 'QC_REJECTED' &&
        r.refundStatus !== 'PROCESSED' &&
        r.issueDecision !== 'REJECT' &&
        (!r.refundDetails || Boolean(r.refundDetails.purgedAt))
    ) || null
  );
}

export function isRefundQueryText(text: string): boolean {
  return /\b(refund|money\s+back|payment\s+credited|paise|wapas|nhi\s*aaya|nahi\s*aaya|(?:refund|amount|money|payment)\s+(?:is\s+)?(?:still\s+)?not\s+received|upi\s*(?:id|details?|handle|number)|bank\s+details?|rrn|arn)\b/i.test(
    String(text || '')
  );
}

export function describeReturnStage(ret: any): {
  statusLabel: string;
  sentence: string;
  afterQcOnly: boolean;
} {
  const status = String(ret?.returnStatus || ret?.status || 'INITIATED').toUpperCase();
  const rAwb = ret?.returnWaybillNumber ? ` (Reverse AWB: ${ret.returnWaybillNumber})` : '';
  if (status === 'QC_APPROVED' || status === 'REFUND_PENDING') {
    return {
      statusLabel: status.replace(/_/g, ' ').toLowerCase(),
      sentence: `Your return${rAwb} has passed Quality Check at our Surat hub and is ready for refund payout.`,
      afterQcOnly: false,
    };
  }
  if (status === 'RECEIVED' || status === 'QC_PENDING') {
    return {
      statusLabel: status.replace(/_/g, ' ').toLowerCase(),
      sentence: `We have received your returned parcel${rAwb} at our Surat hub. Our team is currently completing the Quality Check.`,
      afterQcOnly: true,
    };
  }
  if (status === 'IN_TRANSIT' || status === 'PICKED_UP') {
    return {
      statusLabel: status.replace(/_/g, ' ').toLowerCase(),
      sentence: `Your returned parcel${rAwb} is currently on its way to our Surat hub.`,
      afterQcOnly: true,
    };
  }
  if (status === 'QC_REJECTED') {
    return {
      statusLabel: 'qc rejected',
      sentence: `Your return${rAwb} did not pass Quality Check at our Surat hub.`,
      afterQcOnly: false,
    };
  }
  return {
    statusLabel: status.replace(/_/g, ' ').toLowerCase(),
    sentence: `Your return${rAwb} is currently "${status.replace(/_/g, ' ').toLowerCase()}".`,
    afterQcOnly: true,
  };
}

/** Build a factual, hallucination-free reply grounded in live OMS order/shipment/exchange/COD-refund data. */
export function buildOrderGroundedReply(params: {
  customerName?: string | null;
  category: string;
  order?: any | null;
  exchangeAlert?: ExchangeDispatchAlert | null;
  codPortalLink?: string | null;
  lastYouthnicNote?: string | null;
  latestCustomerText?: string | null;
  caseFacts?: CaseFacts | null;
  offerReship?: boolean;
}): string {
  const name = (params.customerName || params.order?.customerName || 'Valued Customer').trim().split(/\s+/)[0];
  const order = params.order;
  const facts = params.caseFacts;

  if (params.exchangeAlert?.isCritical) {
    const parent = params.exchangeAlert.parentOrderName || order?.shopifyOrderName || 'your order';
    const exName = params.exchangeAlert.exchangeOrderName;
    const replacementPhrase = exName
      ? `your replacement order (${exName}) has been created but has not been dispatched yet`
      : `your replacement shipment has not been dispatched yet`;
    const escalateTarget = exName || `the exchange for ${parent}`;
    return `Hi ${name},\n\nThank you for following up on your exchange for order ${parent}. We checked our system and see that ${replacementPhrase}.\n\nI have escalated ${escalateTarget} as CRITICAL with our Surat dispatch team so it is prioritized immediately. As soon as the shipment is handed over to the courier, we will email and WhatsApp you the live tracking number right away.\n\nWe sincerely apologize for the delay and thank you for your patience.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (!order) {
    return `Hi ${name},\n\nThank you for reaching out to Youthnic. Could you please reply with your Shopify order number (for example #26YOU7009) or registered phone number so we can check your order status right away?\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  const orderName = order.shopifyOrderName || `#${order.id}`;
  const shipment = order.shipment || null;
  const awb = shipment?.waybillNumber || '';
  const isVel = isVelocityCourier(shipment?.courier, undefined, awb);
  const courierLabel = isVel ? 'Velocity Shipping' : shipment?.courier || 'Delhivery Express';
  const trackingUrl = awb ? getTrackingUrl(shipment?.courier, awb) : '';
  const hub = shipment?.trackingLocation || shipment?.trackingStatus || '';
  const latestReturn = Array.isArray(order.returns) && order.returns.length > 0 ? order.returns[0] : null;
  const refundRrn = latestReturn?.refundRrn || order.refundRrn || '';
  const refundArn = latestReturn?.refundArn || order.refundArn || '';
  const refundAmt = latestReturn?.refundAmount;
  const status = String(order.status || '').toUpperCase();

  // A parcel the courier could not deliver outranks everything but a question about the money.
  if (facts && params.category !== 'REFUND_STATUS') {
    const nonDelivery = buildNonDeliveryReply({ facts, order, name, offerReship: params.offerReship });
    if (nonDelivery) return nonDelivery;
  }

  if (refundRrn || refundArn || status === 'REFUNDED') {
    const refLines = [
      refundAmt ? `Refund Amount: ₹${Number(refundAmt).toLocaleString('en-IN')}` : '',
      refundRrn ? `Bank / UPI Refund RRN: ${refundRrn}` : '',
      refundArn ? `Gateway Refund ARN: ${refundArn}` : '',
    ].filter(Boolean).join('\n');
    return `Hi ${name},\n\nYour refund for order ${orderName} has been processed.\n${refLines ? `\n${refLines}\n` : ''}\nUPI refunds typically reflect within 2 hours, and card/net-banking refunds within 2–5 business days. Please reply if you need any help locating this credit.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  const codPendingReturn = findCodReturnNeedingDetails(order);
  const refundAsked = isRefundQueryText(params.latestCustomerText || '');
  const isRefundOrReturnQuery =
    refundAsked ||
    params.category === 'REFUND_STATUS' ||
    params.category === 'RETURN_REQUEST' ||
    params.category === 'GENERAL_INQUIRY';
  if (codPendingReturn && isRefundOrReturnQuery) {
    const stage = describeReturnStage(codPendingReturn);
    const customerClaimedSent = /\b(already\s+sent|sent\s+it|shared\s+it|bhej\s+diya|bheja\s+hai|de\s+diya)\b/i.test(String(params.latestCustomerText || ''));
    const intro = customerClaimedSent
      ? `Thank you for letting us know you already shared your details for order ${orderName}. We don't see them saved in our secure payout portal yet. ${stage.sentence}`
      : `Thank you for checking on your refund for order ${orderName}. ${stage.sentence}`;
    const timing = stage.afterQcOnly ? 'after Quality Check is completed for your order' : 'promptly';
    const formBlock = params.codPortalLink
      ? `\nPlease fill your UPI ID or bank account details once in this secure form so we can issue your refund ${timing}:\n${params.codPortalLink}\n\nOnce saved, you can bookmark the same link anytime to track your refund and bank RRN. For your safety, please do not send bank numbers over plain email.`
      : orderPortalLink(order.id)
        ? `\nFor your safety, we take refund details only through the secure form sent to the phone number and email on your order. Please write to us from that email address, or reply to our WhatsApp message, and we will send you the form.`
        : `\nPlease reply with your preferred refund method (UPI ID or Bank Account Number + IFSC + Account Holder Name) so we can issue your refund ${timing}.`;
    return `Hi ${name},\n\n${intro}\n\nSince your order was paid via Cash on Delivery (COD), we need your UPI ID or bank details to issue your refund.${formBlock}\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (
    latestReturn &&
    !latestReturn.isExchange &&
    latestReturn.refundDetails &&
    !latestReturn.refundDetails.purgedAt &&
    (refundAsked || params.category === 'REFUND_STATUS' || params.category === 'RETURN_REQUEST')
  ) {
    const stage = describeReturnStage(latestReturn);
    const masked = latestReturn.refundDetails.masked ? ` (${latestReturn.refundDetails.masked})` : '';
    const isRejected = String(latestReturn.returnStatus || '').toUpperCase() === 'QC_REJECTED';
    if (isRejected) {
      return `Hi ${name},\n\nThank you for checking on your refund for order ${orderName}. ${stage.sentence}\n\nBecause the returned item did not pass Quality Check, our team cannot process a payout right now. Please reply to this email if you need inspection details.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
    }
    const nextStep = stage.afterQcOnly
      ? 'Once Quality Check is completed at our Surat hub, we will issue your refund to those details and share your bank RRN.'
      : 'Our accounts team will process your payout to those details and share your bank RRN right away.';
    return `Hi ${name},\n\nThank you for checking on your refund for order ${orderName}. ${stage.sentence}\n\nWe already have your payout details safely on file${masked}. ${nextStep}\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (params.category === 'RETURN_REQUEST' || params.category === 'EXCHANGE_REQUEST' || params.category === 'DAMAGED_ITEM') {
    if (latestReturn) {
      const stage = describeReturnStage(latestReturn);
      const rAwb = latestReturn.returnWaybillNumber ? `Reverse AWB: ${latestReturn.returnWaybillNumber}\n` : '';
      const nextStep =
        String(latestReturn.returnStatus || '').toUpperCase() === 'QC_REJECTED'
          ? 'Please reply to this email if you need any further details regarding the inspection.'
          : stage.afterQcOnly
            ? 'Once Quality Check is completed at our Surat hub, your refund or replacement will be processed promptly.'
            : 'Our team is processing the next step promptly and will update you as soon as it is completed.';
      return `Hi ${name},\n\nWe checked your return/exchange for order ${orderName}.\nStatus: ${latestReturn.returnStatus || latestReturn.status || 'INITIATED'}\n${rAwb}${stage.sentence}\n\n${nextStep}\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
    }
    return `Hi ${name},\n\nWe are sorry for the inconvenience with order ${orderName}. Please reply with a quick photo (if damaged/wrong item) or your preferred size (for an exchange), and our team will arrange the reverse pickup right away.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (status === 'DELIVERED') {
    return `Hi ${name},\n\nOur records show order ${orderName} has been marked delivered via ${courierLabel}${awb ? ` (AWB ${awb})` : ''}.\n\nIf you haven't received the parcel or need a 7-day size exchange/return, please reply directly to this email and we will resolve it immediately.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (awb) {
    const doubt = /\b(?:fake|scam|genuine|fraud)\b/i.test(params.latestCustomerText || '')
      ? `Your order ${orderName} is a genuine Youthnic order and it is with the courier.\n\n`
      : '';
    return `Hi ${name},\n\n${doubt}Here is the latest update on your order ${orderName}:\nStatus: ${status.replace(/_/g, ' ') || 'IN TRANSIT'}\nCourier: ${courierLabel}\nAWB: ${awb}${hub ? `\nLatest Scan: ${hub}` : ''}${trackingUrl ? `\nLive Tracking: ${trackingUrl}` : ''}${checkingLine(facts)}\n\nPlease reply directly to this email if you need any further help with delivery.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  return `Hi ${name},\n\nYour order ${orderName} is currently in status "${order.status || 'Processing'}" at our Surat fulfillment hub. As soon as your courier AWB is assigned, we will share the live tracking link by email and WhatsApp.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
}

export function shouldAutoReplyTicket(params: {
  config: SupportAutomationConfig;
  category: string;
  sentiment: string;
  urgency: string;
  confidence: number;
  hasMatchedOrder: boolean;
  matchedBy?: ShopifyMatchSource;
}): boolean {
  if (!params.hasMatchedOrder || params.matchedBy === 'KEYWORD' || params.matchedBy === 'THREAD') return false;
  if (params.sentiment === 'FRUSTRATED' || params.urgency === 'URGENT') return false;
  if (params.category === 'DAMAGED_ITEM' || params.category === 'CANCELLATION' || params.category === 'RETURN_REQUEST' || params.category === 'EXCHANGE_REQUEST') {
    return false;
  }
  if (params.confidence < params.config.minConfidence) return false;
  if (params.category === 'TRANSIT_DELAY') return params.config.autoReplyTransitDelay;
  if (params.category === 'GENERAL_INQUIRY' || params.category === 'ORDER_STATUS') return params.config.autoReplyOrderStatus;
  if (params.category === 'REFUND_STATUS') return params.config.autoReplyRefundStatus;
  return false;
}

/**
 * Single source of truth for tickets requiring human review (used by Support Desk CRM
 * and the daily human-intervention pop-up).
 */
export function classifyNeedsHuman(
  ticket: {
    status?: string | null;
    urgency?: string | null;
    sentiment?: string | null;
    category?: string | null;
    orderId?: number | null;
    aiAnalysis?: any;
  },
  minConfidence = DEFAULT_AUTOMATION_CONFIG.minConfidence
): { needsHuman: boolean; reason: string | null } {
  const st = String(ticket.status || 'OPEN').toUpperCase();
  if (st === 'REPLIED' || st === 'RESOLVED' || st === 'CLOSED') {
    return { needsHuman: false, reason: null };
  }
  const analysis = ticket.aiAnalysis || {};
  if (analysis?.exchangeAlert?.isCritical || analysis?.exchangeAlert?.critical || analysis?.exchangeDispatchCritical) {
    return { needsHuman: true, reason: 'Critical exchange replacement dispatch pending (-EX-FWD)' };
  }
  if (analysis?.actionBlocked) {
    return { needsHuman: true, reason: String(analysis.actionBlocked) };
  }
  if (analysis?.reshipFlow?.stage === 'CONFIRMED') {
    return { needsHuman: true, reason: 'Customer confirmed reshipment: create the new order' };
  }
  if (analysis?.reshipFlow?.stage === 'NEEDS_AGENT') {
    return { needsHuman: true, reason: 'Reply to the reshipment offer is not a clear yes: check the address' };
  }
  if (Array.isArray(analysis?.discrepancies) && analysis.discrepancies.length) {
    return { needsHuman: true, reason: `Records need checking: ${analysis.discrepancies[0]}` };
  }
  if (ticket.category === 'DAMAGED_ITEM') {
    return { needsHuman: true, reason: 'Damaged or defective item claim needs manual approval' };
  }
  if (ticket.urgency === 'URGENT') {
    return { needsHuman: true, reason: 'Urgent escalation flagged for operator review' };
  }
  if (ticket.sentiment === 'FRUSTRATED') {
    return { needsHuman: true, reason: 'Frustrated customer tone — reply with human care' };
  }
  if (!ticket.orderId) {
    return { needsHuman: true, reason: 'Unmatched Shopify order — link order before replying' };
  }
  if (ticket.category === 'CANCELLATION') {
    return { needsHuman: true, reason: 'Cancellation request requires fulfillment check' };
  }
  if (ticket.category === 'EXCHANGE_REQUEST') {
    return { needsHuman: true, reason: 'Exchange request needs size/stock verification' };
  }
  if (ticket.category === 'RETURN_REQUEST') {
    return { needsHuman: true, reason: 'Return request needs pickup/COD refund check' };
  }
  if (ticket.urgency === 'HIGH') {
    return { needsHuman: true, reason: 'High-priority ticket awaiting manual confirmation' };
  }
  if (/Autonomous Harness/i.test(String(analysis?.agentTrace?.modelUsed || ''))) {
    return { needsHuman: true, reason: 'AI model unavailable: sorted by keyword rules, please check' };
  }
  const conf = typeof analysis?.confidence === 'number' ? analysis.confidence : null;
  if (conf !== null && conf < minConfidence) {
    return { needsHuman: true, reason: `Low LLM confidence (${Math.round(conf * 100)}% < ${Math.round(minConfidence * 100)}%)` };
  }
  return { needsHuman: false, reason: null };
}

export async function getAutomationConfig(): Promise<SupportAutomationConfig> {
  const row = await prisma.setting.findUnique({ where: { key: SUPPORT_AUTOMATION_KEY } });
  if (!row?.value) return { ...DEFAULT_AUTOMATION_CONFIG };
  try {
    const parsed = JSON.parse(String(row.value));
    return {
      shopifyOnlyFilter: parsed.shopifyOnlyFilter ?? DEFAULT_AUTOMATION_CONFIG.shopifyOnlyFilter,
      skipNewsletters: parsed.skipNewsletters ?? DEFAULT_AUTOMATION_CONFIG.skipNewsletters,
      autoReplyOrderStatus: Boolean(parsed.autoReplyOrderStatus),
      autoReplyTransitDelay: Boolean(parsed.autoReplyTransitDelay),
      autoReplyRefundStatus: Boolean(parsed.autoReplyRefundStatus),
      autoFlagUrgentDamage: parsed.autoFlagUrgentDamage ?? DEFAULT_AUTOMATION_CONFIG.autoFlagUrgentDamage,
      minConfidence: Math.min(0.99, Math.max(0.7, Number(parsed.minConfidence) || DEFAULT_AUTOMATION_CONFIG.minConfidence)),
      autoAcknowledge: parsed.autoAcknowledge ?? DEFAULT_AUTOMATION_CONFIG.autoAcknowledge,
      aiReturnAssistant: parsed.aiReturnAssistant ?? DEFAULT_AUTOMATION_CONFIG.aiReturnAssistant,
      autoCreateOrders: Boolean(parsed.autoCreateOrders),
    };
  } catch {
    return { ...DEFAULT_AUTOMATION_CONFIG };
  }
}

export async function updateAutomationConfig(
  patch: Partial<SupportAutomationConfig>
): Promise<SupportAutomationConfig> {
  const current = await getAutomationConfig();
  const next: SupportAutomationConfig = {
    shopifyOnlyFilter: typeof patch.shopifyOnlyFilter === 'boolean' ? patch.shopifyOnlyFilter : current.shopifyOnlyFilter,
    skipNewsletters: typeof patch.skipNewsletters === 'boolean' ? patch.skipNewsletters : current.skipNewsletters,
    autoReplyOrderStatus: typeof patch.autoReplyOrderStatus === 'boolean' ? patch.autoReplyOrderStatus : current.autoReplyOrderStatus,
    autoReplyTransitDelay: typeof patch.autoReplyTransitDelay === 'boolean' ? patch.autoReplyTransitDelay : current.autoReplyTransitDelay,
    autoReplyRefundStatus: typeof patch.autoReplyRefundStatus === 'boolean' ? patch.autoReplyRefundStatus : current.autoReplyRefundStatus,
    autoFlagUrgentDamage: typeof patch.autoFlagUrgentDamage === 'boolean' ? patch.autoFlagUrgentDamage : current.autoFlagUrgentDamage,
    minConfidence:
      patch.minConfidence !== undefined
        ? Math.min(0.99, Math.max(0.7, Number(patch.minConfidence) || current.minConfidence))
        : current.minConfidence,
    autoAcknowledge: typeof patch.autoAcknowledge === 'boolean' ? patch.autoAcknowledge : current.autoAcknowledge,
    aiReturnAssistant: typeof patch.aiReturnAssistant === 'boolean' ? patch.aiReturnAssistant : current.aiReturnAssistant,
    autoCreateOrders: typeof patch.autoCreateOrders === 'boolean' ? patch.autoCreateOrders : current.autoCreateOrders,
  };
  await prisma.setting.upsert({
    where: { key: SUPPORT_AUTOMATION_KEY },
    create: { key: SUPPORT_AUTOMATION_KEY, value: JSON.stringify(next) },
    update: { value: JSON.stringify(next) },
  });
  return next;
}
