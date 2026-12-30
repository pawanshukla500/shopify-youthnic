/**
 * Verified case facts for a support ticket: where the parcel is, why the courier
 * failed, what was returned or refunded, and where the records disagree.
 * Pure functions over database rows; nothing here calls a model or a courier.
 */

import { getTrackingUrl, isVelocityCourier } from '../../utils/courier';
import { resolveCourierStage } from '../orders/order-tabs';
import { latestScanAt, PARCEL_MOVING_ON_CLOSED_ORDER } from '../orders/order-lifecycle';

export type ParcelStage =
  | 'NOT_DISPATCHED'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERY_FAILED'
  | 'DELIVERED'
  | 'RTO_IN_TRANSIT'
  | 'RTO_RECEIVED'
  | 'CANCELLED';

export type FailureReason = 'UNREACHABLE' | 'ADDRESS' | 'REFUSED' | 'PAYMENT' | 'UNSERVICEABLE';

export interface CaseFacts {
  orderId: number;
  orderName: string;
  orderStatus: string;
  stage: ParcelStage;
  courier: string | null;
  awb: string | null;
  trackingUrl: string | null;
  lastScan: { text: string; location: string | null; at: string | null } | null;
  /** `reason` is set only when every courier remark points at the same cause; `causes` lists them all. */
  nonDelivery: { reason: FailureReason | null; causes: FailureReason[]; courierRemarks: string[] };
  customerReturn: { status: string; awb: string | null; exchange: boolean } | null;
  payment: { method: 'COD' | 'PREPAID' | 'EXCHANGE'; financialStatus: string | null; amount: number };
  refund: { status: string; amount: number | null; reference: string | null } | null;
  replacement: { orderName: string; status: string } | null;
  /** For the team. */
  discrepancies: string[];
  /** For the customer: what is still being confirmed. */
  checking: string[];
}

const STALE_SCAN_DAYS = 3;

export const REASONS: Array<[FailureReason, RegExp]> = [
  ['REFUSED', /refus|reject|denied|not\s+interested|cancel(?:l?ed)?\s+by\s+(?:consignee|customer|receiver)/i],
  ['ADDRESS', /(?:bad|wrong|incorrect|incomplete|invalid|insufficient)\s+(?:\w+\s+)?address|address\s+(?:issue|problem|incomplete|incorrect|not\s+found|unlocatable)|wrong\s+pin/i],
  ['PAYMENT', /(?:cod|cash)\s+(?:amount\s+)?not\s+(?:ready|available)|payment\s+not\s+ready/i],
  ['UNREACHABLE', /unavailable|not\s+(?:available|reachable|answering|responding|contactable)|unreachable|no\s+(?:response|answer)|(?:phone|mobile)\s+(?:switched\s+off|busy|off)|premises?\s+(?:closed|locked)|door\s+locked|office\s+closed|(?:could|unable)\s+(?:not\s+|to\s+)(?:contact|reach)/i],
  ['UNSERVICEABLE', /unserviceable|non[-\s]?serviceable|out\s+of\s+delivery\s+area|\bODA\b/i],
];

export const REASON_TEXT: Record<FailureReason, string> = {
  UNREACHABLE: 'they could not reach you at the address or on your phone',
  ADDRESS: 'they could not find the address as it was written',
  REFUSED: 'the parcel was recorded as declined at the door',
  PAYMENT: 'the cash payment was not ready at delivery',
  UNSERVICEABLE: 'they could not service the delivery address',
};

/** Every cause a remark names. A phrase counts once, for the first pattern that takes it. */
function reasonsIn(text: string): FailureReason[] {
  let rest = text;
  return REASONS.filter(([, re]) => {
    const found = re.test(rest);
    rest = rest.replace(new RegExp(re.source, 'gi'), ' ');
    return found;
  }).map(([reason]) => reason);
}

/** Courier scans from both stores, newest first. */
export function scans(shipment: any): Array<{ text: string; location: string | null; at: string | null }> {
  const rows = [
    ...(Array.isArray(shipment?.trackingLogs) ? shipment.trackingLogs : []),
    ...(Array.isArray(shipment?.trackingHistory) ? shipment.trackingHistory : []),
  ];
  return rows
    .map((row: any) => {
      const at = row?.scannedAt || row?.dateTime || row?.date || null;
      const time = at ? new Date(at).getTime() : NaN;
      return {
        text: [row?.activity || row?.status || row?.Scan, row?.remark || row?.ndr_reason || row?.instructions || row?.Instructions]
          .filter(Boolean)
          .join(' · '),
        location: row?.location || row?.ScanLocation || null,
        at: Number.isNaN(time) ? null : new Date(time).toISOString(),
      };
    })
    .filter((row) => row.text)
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
}

function parcelStage(order: any): ParcelStage {
  const status = String(order.status || '').toUpperCase();
  const shipStatus = String(order.shipment?.status || '').toUpperCase();
  const courierStage = resolveCourierStage(order);
  if (shipStatus === 'RTO_DELIVERED' || status === 'RTO_DELIVERED') return 'RTO_RECEIVED';
  if (status === 'RTO_INITIATED' || courierStage === 'rto') return 'RTO_IN_TRANSIT';
  if (order.deliveredAt || courierStage === 'delivered' || status === 'DELIVERED' || /^(RETURN|EXCHANGE)_/.test(status)) {
    return 'DELIVERED';
  }
  if (status === 'CANCELLED') return 'CANCELLED';
  if (status === 'OUT_FOR_DELIVERY' || shipStatus === 'OUT_FOR_DELIVERY') return 'OUT_FOR_DELIVERY';
  if (status === 'FAILED_DELIVERY' || shipStatus === 'FAILED') return 'DELIVERY_FAILED';
  if (order.shipment?.waybillNumber && (courierStage === 'transit' || status === 'IN_TRANSIT' || status === 'SHIPPED')) {
    return 'IN_TRANSIT';
  }
  return 'NOT_DISPATCHED';
}

export function paymentKind(order: any): CaseFacts['payment']['method'] {
  const method = String(order?.paymentMethod || '');
  if (method === 'EXCHANGE') return 'EXCHANGE';
  return /cod|cash/i.test(method) ? 'COD' : 'PREPAID';
}

const bareOrderName = (name: unknown) => String(name || '').replace(/^#+/, '').trim().toUpperCase();

/** The reshipment order for `order` among its siblings, when one was already made. */
export function findReplacement(order: any, relatedOrders: any[] = []): any | null {
  const wanted = `${bareOrderName(order?.shopifyOrderName)}-RS`;
  return relatedOrders.find((o) => bareOrderName(o?.shopifyOrderName) === wanted && o.status !== 'CANCELLED') || null;
}

export function buildCaseFacts(
  order: any,
  options: { relatedOrders?: any[]; senderEmail?: string | null; customerText?: string; now?: number } = {}
): CaseFacts {
  const now = options.now ?? Date.now();
  const shipment = order.shipment || null;
  const awb = shipment?.waybillNumber || null;
  const stage = parcelStage(order);
  const status = String(order.status || '').toUpperCase();
  const shipStatus = String(shipment?.status || '').toUpperCase();
  const timeline = scans(shipment);

  const remarks = [...new Set([...timeline.map((s) => s.text), String(shipment?.trackingStatus || '')])].filter((text) =>
    REASONS.some(([, re]) => re.test(text))
  );
  const causes = [...new Set(remarks.flatMap(reasonsIn))];

  const returns: any[] = Array.isArray(order.returns) ? order.returns : [];
  const openReturn = returns.find((r) => r.returnStatus !== 'CANCELLED') || null;
  const reference = order.refundRrn || openReturn?.refundRrn || order.refundArn || openReturn?.refundArn || null;
  const financialStatus = order.financialStatus || null;
  const refunded = Boolean(reference) || status === 'REFUNDED' || /^refunded$/i.test(String(financialStatus));
  const replacement = findReplacement(order, options.relatedOrders);
  const method = paymentKind(order);

  const discrepancies: string[] = [];
  const checking: string[] = [];
  const flag = (team: string, customer?: string) => {
    discrepancies.push(team);
    if (customer && !checking.includes(customer)) checking.push(customer);
  };

  const failed = stage === 'DELIVERY_FAILED' || stage === 'RTO_IN_TRANSIT' || stage === 'RTO_RECEIVED';
  if (failed && causes.length === 0) {
    flag('Courier has not given a clear reason for non-delivery', 'why the courier could not deliver it');
  } else if (failed && causes.length > 1) {
    flag(`Courier remarks give different reasons: ${remarks.slice(0, 3).join(' | ')}`, 'why the courier could not deliver it');
  }

  if (stage === 'DELIVERED' && ['DISPATCHED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_DELIVERY'].includes(status)) {
    flag(`Courier shows delivered but the order is still ${status}`, 'the current delivery status with the courier');
  }
  if ((stage === 'RTO_IN_TRANSIT' || stage === 'RTO_RECEIVED') && (status === 'DELIVERED' || order.deliveredAt)) {
    flag('Order is marked delivered but the courier shows it returning', 'the current delivery status with the courier');
  }
  if (
    order.supportFlag === PARCEL_MOVING_ON_CLOSED_ORDER ||
    ((status === 'CANCELLED' || status === 'REFUNDED') && ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(shipStatus))
  ) {
    flag(`Order is ${status} but the parcel is still moving`, 'the current delivery status with the courier');
  }

  const lastScanAt = latestScanAt(shipment?.trackingHistory) || (timeline[0]?.at ? new Date(timeline[0].at) : null);
  if (['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERY_FAILED'].includes(stage) && lastScanAt) {
    const days = Math.floor((now - lastScanAt.getTime()) / 86_400_000);
    if (days >= STALE_SCAN_DAYS) flag(`No courier scan for ${days} days`, 'where the parcel is now, as the courier tracking has not updated');
  }
  if (stage === 'RTO_RECEIVED' && method === 'PREPAID' && !refunded) {
    flag('Prepaid parcel is back but no refund is recorded', 'your payment');
  }
  if (
    stage === 'DELIVERED' &&
    /\b(?:not|never|haven'?t|didn'?t|nahi|nhi)\b[^.!?\n]{0,25}\b(?:received?|got|delivered|mila)\b/i.test(options.customerText || '')
  ) {
    flag('Customer says the parcel marked delivered has not arrived', 'the delivery proof with the courier');
  }
  const sender = String(options.senderEmail || '').trim().toLowerCase();
  if (sender && sender !== String(order.customerEmail || '').trim().toLowerCase()) {
    flag('Sender email does not match the email on the order');
  }

  return {
    orderId: order.id,
    orderName: order.shopifyOrderName,
    orderStatus: status,
    stage,
    courier: awb ? (isVelocityCourier(shipment?.courier, undefined, awb) ? 'Velocity Shipping' : shipment?.courier || 'Delhivery Express') : null,
    awb,
    trackingUrl: (awb && getTrackingUrl(shipment?.courier, awb)) || null,
    lastScan: timeline[0] || null,
    nonDelivery: {
      reason: failed && causes.length === 1 ? causes[0] : null,
      causes: failed ? causes : [],
      courierRemarks: remarks.slice(0, 5),
    },
    customerReturn: openReturn
      ? { status: openReturn.returnStatus, awb: openReturn.returnWaybillNumber || null, exchange: Boolean(openReturn.isExchange) }
      : null,
    payment: { method, financialStatus, amount: Number(order.totalAmount || 0) },
    refund: refunded
      ? {
          status: openReturn?.refundStatus && openReturn.refundStatus !== 'NONE' ? openReturn.refundStatus : 'PROCESSED',
          amount: openReturn?.refundAmount ?? (status === 'REFUNDED' ? Number(order.totalAmount || 0) : null),
          reference,
        }
      : null,
    replacement: replacement ? { orderName: replacement.shopifyOrderName, status: replacement.status } : null,
    discrepancies,
    checking,
  };
}

/** The line that asks the customer to confirm; its presence in a sent mail means the offer was made. */
export const RESHIP_CONFIRM_LINE = 'Reply YES to confirm, or send us the corrected address.';

export function orderAddress(order: any): string {
  return [order.customerName, order.customerAddress, `${order.customerCity}, ${order.customerState} ${order.customerPincode}`]
    .filter(Boolean)
    .join('\n');
}

export function checkingLine(facts: CaseFacts | null | undefined): string {
  if (!facts?.checking.length) return '';
  return `\n\nWe are still checking ${facts.checking.join(' and ')}, and will write to you here once it is confirmed.`;
}

/** Reply for a parcel the courier could not deliver. Null for every other stage. */
export function buildNonDeliveryReply(input: {
  facts: CaseFacts;
  order: any;
  name: string;
  offerReship?: boolean;
}): string | null {
  const { facts, order, name } = input;
  if (!['DELIVERY_FAILED', 'RTO_IN_TRANSIT', 'RTO_RECEIVED'].includes(facts.stage)) return null;

  const courier = facts.courier || 'The courier';
  const why = facts.nonDelivery.reason ? ` because ${REASON_TEXT[facts.nonDelivery.reason]}` : '';
  const parts = [`${courier} could not deliver your order ${facts.orderName}${why}.`];

  if (facts.stage === 'DELIVERY_FAILED') {
    parts.push('The parcel is still with the courier. Reply with a landmark or another phone number and we will ask them to try again.');
  } else {
    parts.push(
      facts.stage === 'RTO_RECEIVED'
        ? 'The parcel has been returned and has reached our Surat hub.'
        : 'The parcel is on its way back to our Surat hub and has not reached us yet.'
    );
    if (facts.refund) {
      const amount = facts.refund.amount ? ` of ₹${Number(facts.refund.amount).toLocaleString('en-IN')}` : '';
      parts.push(`A refund${amount} is recorded on this order${facts.refund.reference ? ` (reference ${facts.refund.reference})` : ''}.`);
    } else if (facts.payment.method === 'PREPAID') {
      parts.push('You paid for this order online, so our team will confirm your refund or a new delivery with you.');
    }
  }
  if (facts.replacement) {
    parts.push(`A new order ${facts.replacement.orderName} has already been created for you.`);
  }

  let offer = '';
  if (input.offerReship) {
    offer = `\n\nWould you like us to send a new order to the same address?\n\n${orderAddress(order)}\n\nIt would be Cash on Delivery: ₹${facts.payment.amount.toLocaleString('en-IN')}, payable when it arrives. ${RESHIP_CONFIRM_LINE}`;
  }

  return `Hi ${name},\n\n${parts.join('\n\n')}${checkingLine(facts)}${offer}\n\nWarm regards,\nYouthnic Support\ncontact@youthnic.com`;
}
