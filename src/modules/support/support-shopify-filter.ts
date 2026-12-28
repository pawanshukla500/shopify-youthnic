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

export const SUPPORT_AUTOMATION_KEY = 'support_automation_config';

export type ShopifyMatchSource = 'ORDER_NUMBER' | 'CUSTOMER_EMAIL' | 'KEYWORD';

export interface SupportAutomationConfig {
  shopifyOnlyFilter: boolean;
  skipNewsletters: boolean;
  autoReplyOrderStatus: boolean;
  autoReplyTransitDelay: boolean;
  autoReplyRefundStatus: boolean;
  autoFlagUrgentDamage: boolean;
  minConfidence: number;
}

export const DEFAULT_AUTOMATION_CONFIG: SupportAutomationConfig = {
  shopifyOnlyFilter: true,
  skipNewsletters: true,
  autoReplyOrderStatus: false,
  autoReplyTransitDelay: false,
  autoReplyRefundStatus: false,
  autoFlagUrgentDamage: true,
  minConfidence: 0.9,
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

const SUPPORT_KEYWORD_RE = /\b(order|tracking|track|delivery|delivered|undelivered|where\s+is\s+my|shipment|parcel|package|awb|waybill|courier|dispatch(?:ed)?|delay(?:ed)?|return(?:s|ed|ing)?|refund(?:s|ed|ing)?|exchange|replace(?:ment)?|size\s*(?:swap|change|issue|chart|exchange)?|fitting|tight|loose|damaged?|defective|torn|stain(?:ed)?|wrong\s+(?:item|product|size|color|colour)|missing\s+(?:item|piece)|cancel(?:lation|led)?|cod|upi|rrn|utr|arn|payment|invoice|pickup|reverse|kurti|youthnic|money\s*back|not\s+received)\b/i;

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

/** Extract candidate Youthnic / Shopify order number from subject/body. */
export function extractCandidateOrderNumbers(text: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /(?:#|order\s*(?:id|no|number)?\s*(?:is\s+)?[:#-]?\s*)(\d{4,6}|26YOU\d{3,6}|YOU\d{3,6})/gi,
    /\b(26YOU\d{3,6})\b/gi,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m[1]) found.add(m[1].toUpperCase());
    }
  }
  return [...found];
}

/** Build a factual, hallucination-free reply grounded in live OMS order/shipment/refund data. */
export function buildOrderGroundedReply(params: {
  customerName?: string | null;
  category: string;
  order?: any | null;
}): string {
  const name = (params.customerName || params.order?.customerName || 'Valued Customer').trim().split(/\s+/)[0];
  const order = params.order;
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

  if (refundRrn || refundArn || status === 'REFUNDED') {
    const refLines = [
      refundAmt ? `Refund Amount: ₹${Number(refundAmt).toLocaleString('en-IN')}` : '',
      refundRrn ? `Bank / UPI Refund RRN: ${refundRrn}` : '',
      refundArn ? `Gateway Refund ARN: ${refundArn}` : '',
    ].filter(Boolean).join('\n');
    return `Hi ${name},\n\nYour refund for order ${orderName} has been processed.\n${refLines ? `\n${refLines}\n` : ''}\nUPI refunds typically reflect within 2 hours, and card/net-banking refunds within 2–5 business days. Please reply if you need any help locating this credit.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (params.category === 'RETURN_REQUEST' || params.category === 'EXCHANGE_REQUEST' || params.category === 'DAMAGED_ITEM') {
    if (latestReturn) {
      const rAwb = latestReturn.returnWaybillNumber ? `Reverse AWB: ${latestReturn.returnWaybillNumber}\n` : '';
      return `Hi ${name},\n\nWe checked your return/exchange for order ${orderName}.\nStatus: ${latestReturn.returnStatus || latestReturn.status || 'INITIATED'}\n${rAwb}\nOnce the parcel arrives at our Surat hub and clears quality check, your refund or replacement is processed promptly.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
    }
    return `Hi ${name},\n\nWe are sorry for the inconvenience with order ${orderName}. Please reply with a quick photo (if damaged/wrong item) or your preferred size (for an exchange), and our team will arrange the reverse pickup right away.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (status === 'DELIVERED') {
    return `Hi ${name},\n\nOur records show order ${orderName} has been marked delivered via ${courierLabel}${awb ? ` (AWB ${awb})` : ''}.\n\nIf you haven't received the parcel or need a 7-day size exchange/return, please reply directly to this email and we will resolve it immediately.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
  }

  if (awb) {
    return `Hi ${name},\n\nHere is the latest update on your order ${orderName}:\nStatus: ${status || 'In Transit'}\nCourier: ${courierLabel}\nAWB: ${awb}${hub ? `\nLatest Scan: ${hub}` : ''}${trackingUrl ? `\nLive Tracking: ${trackingUrl}` : ''}\n\nPlease reply directly to this email if you need any further help with delivery.\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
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
  if (!params.hasMatchedOrder || params.matchedBy === 'KEYWORD') return false;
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
  };
  await prisma.setting.upsert({
    where: { key: SUPPORT_AUTOMATION_KEY },
    create: { key: SUPPORT_AUTOMATION_KEY, value: JSON.stringify(next) },
    update: { value: JSON.stringify(next) },
  });
  return next;
}
