/**
 * The Orders page's filters and summary cards. The server applies them so only one
 * page of orders is sent; the browser uses the same rules for rows ticked on
 * another page.
 */
import { classifyOrderTab, isActiveNdrOrder, isExchangeForward, isManifestRejected, isPrepaidOrder, type OrderTabSnapshot } from './order-tabs';
import { isVelocityCourier } from '../../utils/courier';

export const ORDER_CHANNELS = [
  'ALL', 'DELHIVERY_PENDING_AWB', 'NEEDS_DISPATCH', 'DELAYED_DISPATCH', 'NDR', 'EXCHANGE', 'PREPAID_PENDING', 'COD', 'GOKWIK', 'PHONEPE',
] as const;
export type OrderChannel = (typeof ORDER_CHANNELS)[number];

export interface OrderListFilters {
  channel?: OrderChannel;
  state?: string;
  search?: string;
}

export type OrderListRow = OrderTabSnapshot & {
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  customerCity?: string | null;
  customerState?: string | null;
  customerPincode?: string | null;
  salesChannel?: string | null;
  paymentProvider?: string | null;
  paymentAggregator?: string | null;
  fulfillmentStatus?: string | null;
  totalAmount?: number | null;
  isDispatchOverdue?: boolean;
  estimatedShippingCost?: number | null;
  shipment?: (NonNullable<OrderTabSnapshot['shipment']> & { labelUrl?: string | null; paymentMode?: string | null }) | null;
  items?: Array<{ sku?: string | null; title?: string | null; variantTitle?: string | null }> | null;
};

const lower = (value?: string | null) => (value || '').toLowerCase();

const needsAwb = (o: OrderListRow) =>
  (!o.shipment?.waybillNumber || isManifestRejected(o)) && o.fulfillmentStatus !== 'fulfilled' && o.status !== 'CANCELLED';

const viaPhonePe = (o: OrderListRow) =>
  [o.paymentGateway, o.tags, o.paymentAggregator, o.paymentProvider].some((v) => lower(v).includes('phonepe')) ||
  lower(o.paymentGateway).includes('phone_pe');

const viaGokwik = (o: OrderListRow) =>
  ['gokwik', 'kwik', 'easebuzz'].some((name) => lower(o.paymentGateway).includes(name)) ||
  lower(o.salesChannel).includes('gokwik') ||
  lower(o.tags).includes('gokwik') ||
  lower(o.paymentProvider).includes('gokwik') ||
  lower(o.paymentProvider).includes('easebuzz') ||
  lower(o.paymentAggregator).includes('gokwik');

function matchesChannel(o: OrderListRow, channel: OrderChannel): boolean {
  switch (channel) {
    case 'DELHIVERY_PENDING_AWB':
      return needsAwb(o);
    case 'PREPAID_PENDING':
    case 'NEEDS_DISPATCH':
      return classifyOrderTab(o) === 'dispatch';
    case 'DELAYED_DISPATCH':
      return Boolean(o.isDispatchOverdue);
    case 'NDR':
      return isActiveNdrOrder(o);
    case 'EXCHANGE':
      return isExchangeForward(o);
    case 'COD':
      return !isPrepaidOrder(o) && !isExchangeForward(o);
    case 'GOKWIK': {
      if (!isPrepaidOrder(o) || isExchangeForward(o)) return false;
      const phonePe = ['phonepe', 'phone_pe'].some((name) => lower(o.paymentGateway).includes(name)) || lower(o.paymentProvider).includes('phonepe');
      return !phonePe && viaGokwik(o);
    }
    case 'PHONEPE':
      return isPrepaidOrder(o) && !isExchangeForward(o) && viaPhonePe(o);
    default:
      return true;
  }
}

/** Channel filter, state filter and search, as typed on the Orders page. */
export function matchesOrderFilters(o: OrderListRow, { channel = 'ALL', state = '', search = '' }: OrderListFilters): boolean {
  if (!matchesChannel(o, channel)) return false;
  if (state && (o.customerState || '').trim().toLowerCase() !== state.toLowerCase()) return false;
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  const fields = [
    o.shopifyOrderName, o.shopifyOrderId, o.customerName, o.customerPhone, o.customerEmail, o.customerCity,
    o.customerState, o.customerPincode, o.salesChannel, o.paymentGateway, o.tags, o.shipment?.waybillNumber,
  ];
  return (
    fields.some((value) => value?.toLowerCase().includes(needle)) ||
    (o.items || []).some((item) => [item.sku, item.title, item.variantTitle].some((value) => value?.toLowerCase().includes(needle)))
  );
}

export function orderListStates(orders: OrderListRow[]): string[] {
  const states = new Set<string>();
  for (const o of orders) if (o.customerState) states.add(o.customerState.trim());
  return Array.from(states).sort();
}

/** Summary cards over every order in the open tab (not narrowed by filter or search). */
export function orderListMetrics(orders: OrderListRow[]) {
  const m = {
    totalCount: orders.length, totalAmt: 0, codCount: 0, codAmt: 0, gokwikCount: 0, gokwikAmt: 0, phonepeCount: 0, phonepeAmt: 0,
    needsDispatchCount: 0, delayedDispatchCount: 0, ndrCount: 0, ndrVelocityCount: 0, ndrDelhiveryCount: 0,
    pendingAwbCount: 0, exchangeCount: 0, totalShippingCost: 0, avgShippingCost: 0,
  };
  for (const o of orders) {
    if (needsAwb(o)) m.pendingAwbCount++;
    if (classifyOrderTab(o) === 'dispatch') m.needsDispatchCount++;
    if (o.isDispatchOverdue) m.delayedDispatchCount++;
    if (isActiveNdrOrder(o)) {
      m.ndrCount++;
      if (isVelocityCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber)) m.ndrVelocityCount++;
      else m.ndrDelhiveryCount++;
    }
    m.totalShippingCost += o.estimatedShippingCost || 106.44;
    // A free replacement costs freight but is not a sale.
    if (isExchangeForward(o)) {
      m.exchangeCount++;
      continue;
    }
    const amount = o.totalAmount || 0;
    m.totalAmt += amount;
    if (o.paymentMethod === 'COD' || o.shipment?.paymentMode === 'COD') {
      m.codCount++;
      m.codAmt += amount;
    } else if (viaPhonePe(o)) {
      m.phonepeCount++;
      m.phonepeAmt += amount;
    } else if (viaGokwik(o)) {
      m.gokwikCount++;
      m.gokwikAmt += amount;
    }
  }
  m.avgShippingCost = orders.length ? m.totalShippingCost / orders.length : 0;
  return m;
}

export type OrderListMetrics = ReturnType<typeof orderListMetrics>;
