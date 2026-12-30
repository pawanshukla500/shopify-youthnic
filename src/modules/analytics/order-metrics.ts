import {
  isHighRtoCancel,
  orderTagTokens,
  resolveCourierStage,
} from '../orders/order-tabs';

export type AnalyticsOrderOutcome =
  | 'CANCELLED'
  | 'RTO'
  | 'CUSTOMER_RETURN'
  | 'DELIVERED'
  | 'IN_TRANSIT';

const SELLER_CANCEL_TOKENS = new Set(['cancel_by_seller', 'seller_cancelled', 'out_of_stock']);

export interface AnalyticsOrderLike {
  status?: string | null;
  tags?: string | null;
  deliveredAt?: Date | string | null;
  totalAmount?: number | null;
  totalDiscounts?: number | null;
  totalShipping?: number | null;
  totalTax?: number | null;
  actualShippingCost?: number | null;
  shippingAudited?: boolean | null;
  paymentReceivedAt?: Date | string | null;
  paymentReceivedAmount?: number | null;
  paymentReceivedUtr?: string | null;
  gatewayFee?: number | null;
  items?: Array<{ quantity?: number | null }> | null;
  shipment?: {
    status?: string | null;
    waybillNumber?: string | null;
    trackingStatus?: string | null;
    trackingUpdatedAt?: Date | string | null;
    courier?: string | null;
    labelUrl?: string | null;
    forwardCharge?: number | null;
    rtoCharge?: number | null;
    netBilledCost?: number | null;
    shippingCostSource?: string | null;
    rtoChargeSource?: string | null;
    codRemitted?: boolean | null;
    codRemittanceRef?: string | null;
    codRemittedAmount?: number | null;
  } | null;
  returns?: Array<{
    returnStatus?: string | null;
    refundStatus?: string | null;
    refundAmount?: number | null;
    shippingCharge?: number | null;
    isExchange?: boolean | null;
  }> | null;
}

/**
 * Mutually exclusive canonical order outcome for analytics, overview & P&L reporting.
 * Never uses loose substring regexes on tags (so GoKwik `Low RTO` / `High RTO`
 * risk tags never falsely classify an order as RTO or Cancelled).
 */
export function classifyAnalyticsOutcome(order: AnalyticsOrderLike): {
  outcome: AnalyticsOrderOutcome;
  isSellerCancel: boolean;
  isExchange: boolean;
} {
  const status = order.status || '';
  const stage = resolveCourierStage(order);
  const returns = order.returns || [];
  const hasCustomerReturn = returns.some((r) => !r.isExchange && r.returnStatus !== 'CANCELLED');
  const isExchange =
    status === 'EXCHANGE_REQUESTED' ||
    returns.some((r) => Boolean(r.isExchange) && r.returnStatus !== 'CANCELLED');

  if (status === 'RTO_INITIATED' || status === 'RTO_DELIVERED' || stage === 'rto') {
    return { outcome: 'RTO', isSellerCancel: false, isExchange };
  }

  const awaitingPickup = stage === 'none' || stage === 'label';
  const isPreShipRefundCancel =
    status === 'REFUNDED' && !hasCustomerReturn && !order.deliveredAt && awaitingPickup;
  if (
    status === 'CANCELLED' ||
    stage === 'cancel' ||
    (isHighRtoCancel(order) && awaitingPickup) ||
    isPreShipRefundCancel
  ) {
    const isSellerCancel = orderTagTokens(order.tags).some((t) => SELLER_CANCEL_TOKENS.has(t));
    return { outcome: 'CANCELLED', isSellerCancel, isExchange };
  }

  if (
    hasCustomerReturn ||
    status === 'RETURN_REQUESTED' ||
    status === 'RETURN_DISPATCHED' ||
    status === 'RETURN_RECEIVED' ||
    status === 'REFUNDED'
  ) {
    return { outcome: 'CUSTOMER_RETURN', isSellerCancel: false, isExchange };
  }

  if (status === 'DELIVERED' || stage === 'delivered' || Boolean(order.deliveredAt)) {
    return { outcome: 'DELIVERED', isSellerCancel: false, isExchange };
  }

  return { outcome: 'IN_TRANSIT', isSellerCancel: false, isExchange };
}

/** Total unit quantity across line items (sum of item.quantity, never SKU line count). */
export function orderUnitQty(order: { items?: Array<{ quantity?: number | null }> | null }): number {
  if (!order.items || order.items.length === 0) return 0;
  return order.items.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
}

/** True when an order has verified bank receipt evidence (UTR or COD remittance reference). */
export function hasBankReceiptEvidence(order: {
  paymentReceivedAt?: Date | string | null;
  paymentReceivedUtr?: string | null;
  shipment?: { codRemitted?: boolean | null; codRemittanceRef?: string | null } | null;
}): boolean {
  if (!order.paymentReceivedAt) return false;
  if (String(order.paymentReceivedUtr || '').trim()) return true;
  return Boolean(order.shipment?.codRemitted && String(order.shipment?.codRemittanceRef || '').trim());
}

/** Bank receipt net of processed refunds, plus gateway fee deducted on settled orders. */
export function orderPaymentReceipt(order: AnalyticsOrderLike): {
  received: number;
  refunded: number;
  netReceived: number;
  feeDeducted: number;
  pendingForCollectible: number;
} {
  const gross = Math.max(0, Number(order.totalAmount || 0));
  const refunded = (order.returns || [])
    .filter((r) => r.refundStatus === 'PROCESSED')
    .reduce((sum, r) => sum + Math.max(0, Number(r.refundAmount || 0)), 0);
  const hasReceipt = hasBankReceiptEvidence(order);
  const rawReceived = hasReceipt
    ? Math.max(0, Number(order.paymentReceivedAmount ?? order.shipment?.codRemittedAmount ?? 0))
    : 0;
  const netReceived = Math.max(0, Math.round((rawReceived - refunded) * 100) / 100);
  const feeDeducted = hasReceipt ? Math.max(0, Number(order.gatewayFee || 0)) : 0;
  const pendingForCollectible = hasReceipt
    ? Math.max(0, Math.round((gross - rawReceived - feeDeducted) * 100) / 100)
    : Math.round(gross * 100) / 100;
  return {
    received: Math.round(rawReceived * 100) / 100,
    refunded: Math.round(refunded * 100) / 100,
    netReceived,
    feeDeducted: Math.round(feeDeducted * 100) / 100,
    pendingForCollectible,
  };
}

export function actualForwardShippingCost(order: AnalyticsOrderLike): number {
  if (!order.shipment?.waybillNumber || order.shipment.status === 'CANCELLED') return 0;
  const cost = order.shipment.forwardCharge ?? order.shipment.netBilledCost ?? order.actualShippingCost ?? 0;
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

export function actualRtoShippingCost(order: AnalyticsOrderLike): number {
  const rtoCost = Number(order.shipment?.rtoCharge || 0);
  return Number.isFinite(rtoCost) && rtoCost > 0 ? rtoCost : 0;
}

export function actualReturnShippingCost(order: AnalyticsOrderLike): number {
  const returnCost = (order.returns || [])
    .filter((r) => r.returnStatus !== 'CANCELLED')
    .reduce((sum, r) => {
      const charge = Number(r.shippingCharge || 0);
      return sum + (Number.isFinite(charge) && charge > 0 ? charge : 0);
    }, 0);
  return returnCost;
}

export function actualReverseShippingCost(order: AnalyticsOrderLike): number {
  return actualRtoShippingCost(order) + actualReturnShippingCost(order);
}

const STATE_CANONICAL_MAP: Record<string, string> = {
  'andaman and nicobar islands': 'Andaman and Nicobar Islands',
  'andaman & nicobar islands': 'Andaman and Nicobar Islands',
  'andaman and nicobar': 'Andaman and Nicobar Islands',
  'andhra pradesh': 'Andhra Pradesh',
  ap: 'Andhra Pradesh',
  'arunachal pradesh': 'Arunachal Pradesh',
  assam: 'Assam',
  bihar: 'Bihar',
  chandigarh: 'Chandigarh',
  chhattisgarh: 'Chhattisgarh',
  chattisgarh: 'Chhattisgarh',
  'dadra and nagar haveli': 'Dadra and Nagar Haveli and Daman and Diu',
  'daman and diu': 'Dadra and Nagar Haveli and Daman and Diu',
  'dadra and nagar haveli and daman and diu': 'Dadra and Nagar Haveli and Daman and Diu',
  delhi: 'Delhi',
  'new delhi': 'Delhi',
  'nct of delhi': 'Delhi',
  'delhi ncr': 'Delhi',
  dl: 'Delhi',
  goa: 'Goa',
  gujarat: 'Gujarat',
  gj: 'Gujarat',
  haryana: 'Haryana',
  hr: 'Haryana',
  'himachal pradesh': 'Himachal Pradesh',
  hp: 'Himachal Pradesh',
  'jammu and kashmir': 'Jammu and Kashmir',
  'jammu & kashmir': 'Jammu and Kashmir',
  jk: 'Jammu and Kashmir',
  jharkhand: 'Jharkhand',
  karnataka: 'Karnataka',
  ka: 'Karnataka',
  kerala: 'Kerala',
  kl: 'Kerala',
  ladakh: 'Ladakh',
  lakshadweep: 'Lakshadweep',
  'madhya pradesh': 'Madhya Pradesh',
  mp: 'Madhya Pradesh',
  maharashtra: 'Maharashtra',
  mh: 'Maharashtra',
  manipur: 'Manipur',
  meghalaya: 'Meghalaya',
  mizoram: 'Mizoram',
  nagaland: 'Nagaland',
  odisha: 'Odisha',
  orissa: 'Odisha',
  puducherry: 'Puducherry',
  pondicherry: 'Puducherry',
  punjab: 'Punjab',
  pb: 'Punjab',
  rajasthan: 'Rajasthan',
  rj: 'Rajasthan',
  sikkim: 'Sikkim',
  'tamil nadu': 'Tamil Nadu',
  tamilnadu: 'Tamil Nadu',
  tn: 'Tamil Nadu',
  telangana: 'Telangana',
  ts: 'Telangana',
  tripura: 'Tripura',
  'uttar pradesh': 'Uttar Pradesh',
  up: 'Uttar Pradesh',
  uttarakhand: 'Uttarakhand',
  uttaranchal: 'Uttarakhand',
  uk: 'Uttarakhand',
  'west bengal': 'West Bengal',
  wb: 'West Bengal',
};

/** Normalize Indian state names (aliases, casing, whitespace) so Geographic Volume does not split states. */
export function normalizeIndianState(raw?: string | null): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned) return 'Other';
  const key = cleaned.toLowerCase().replace(/[^a-z0-9 &]/g, '').replace(/\s+/g, ' ').trim();
  if (STATE_CANONICAL_MAP[key]) return STATE_CANONICAL_MAP[key];
  return cleaned
    .split(' ')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ');
}

/** Normalize Indian phone numbers (+91 / 91 / 0 / spaces / punctuation) to canonical 10-digit mobile for customer grouping. */
export function normalizeCustomerPhone(raw?: string | null): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const digits = trimmed.replace(/\D+/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1);
  if (digits.length === 10) return digits;
  return digits || trimmed.toLowerCase();
}
