/**
 * Operational order tabs for the Orders page.
 *
 * The eight queues follow warehouse reality, not the raw order.status column.
 * Delhivery's live tracking text (written by the tracking poll / scan webhook)
 * decides whether a labelled parcel is still at the seller or already moving.
 * Shopify tags decide whether an order is approved for dispatch (paid online or
 * #CONFIRMED / Confirmed for prepaid; COD_CONFIRMED / Low RTO / #CONFIRMED for COD)
 * or cancelled (COD_CANCELLED / High RTO) before it ever reaches the courier.
 *
 *   all        every received order
 *   new        received, not approved (unpaid/unconfirmed), not shipped
 *   dispatch   paid/confirmed prepaid or COD_CONFIRMED, no label, no courier update
 *   ready      label generated, still under pickup (not picked from the seller)
 *   transit    picked up and moving until the customer receives it
 *   delivered  delivered to the customer
 *   closed     "Payment Received": delivered, money in Youthnic's bank (UTR),
 *              return window over, no open return. Ready for accounts.
 *   return     RTO and customer returns
 *   cancel     cancelled before pickup, including COD_CANCELLED / High RTO
 */

export const OPERATIONAL_TABS = [
  'new',
  'dispatch',
  'ready',
  'transit',
  'delivered',
  'closed',
  'return',
  'cancel',
] as const;

export type OperationalTab = (typeof OPERATIONAL_TABS)[number];
export type OrderTab = OperationalTab | 'all';

export interface OrderTabShipment {
  status?: string | null;
  waybillNumber?: string | null;
  trackingStatus?: string | null;
  trackingLocation?: string | null;
  trackingUpdatedAt?: Date | string | null;
  trackingHistory?: unknown;
  courier?: string | null;
  errorMessage?: string | null;
  codRemitted?: boolean | null;
}

export interface OrderTabSnapshot {
  status?: string | null;
  shopifyOrderId?: string | null;
  shopifyOrderName?: string | null;
  paymentMethod?: string | null;
  paymentGateway?: string | null;
  financialStatus?: string | null;
  tags?: string | null;
  shipment?: OrderTabShipment | null;
  returns?: Array<{ status?: string | null; returnStatus?: string | null; isExchange?: boolean | null }> | null;
  /** When the order was received; the dispatch SLA counts from here. */
  shopifyCreatedAt?: Date | string | null;
  /** When the order first became approved for dispatch. */
  confirmedAt?: Date | string | null;
  // Accounts reconciliation (see accountsStatus)
  deliveredAt?: Date | string | null;
  paymentReceivedAt?: Date | string | null;
  paymentReceivedUtr?: string | null;
  paymentVerified?: boolean | null;
  paymentVerificationSource?: string | null;
  accountsClosedAt?: Date | string | null;
}

// ─── Accounts closing ("Payment Received") ─────────────────

/** Days after delivery in which a customer may still ask for a return or exchange (7-day policy). */
export const RETURN_WINDOW_DAYS = 7;

export type AccountsState = 'CLOSED' | 'OPEN' | 'NOT_A_SALE';

export interface AccountsStatus {
  state: AccountsState;
  delivered: boolean;
  paymentReceived: boolean;
  returnWindowClosesAt: Date | null;
  returnWindowClosed: boolean;
  openReturn: boolean;
  /** What still stops an OPEN order from closing, in plain words. */
  pending: string[];
}

function toDate(value?: Date | string | null): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Delivery date + the return window, or null while the order is not delivered. */
export function returnWindowClosesAt(order: Pick<OrderTabSnapshot, 'deliveredAt'>): Date | null {
  const delivered = toDate(order.deliveredAt);
  return delivered ? new Date(delivered.getTime() + RETURN_WINDOW_DAYS * 24 * 3600 * 1000) : null;
}

/**
 * Where an order stands for the accounts team.
 *
 *   CLOSED      delivered, payment received in the bank (prepaid settlement
 *               or Delhivery COD remittance), return window over, no open
 *               return. The order is done and can be booked.
 *   OPEN        a sale that is still waiting for one of those; `pending`
 *               says which.
 *   NOT_A_SALE  cancelled, returned to origin, or refunded: nothing to collect.
 */
/** A ₹0 replacement parcel (`…-EX-FWD`, or linked to its original by tag): never money due. */
export function isExchangeForward(order: {
  paymentMethod?: string | null;
  shopifyOrderId?: string | null;
  shopifyOrderName?: string | null;
  tags?: string | null;
}): boolean {
  return (
    order.paymentMethod === 'EXCHANGE' ||
    /^EX-FWD-/.test(order.shopifyOrderId || '') ||
    /-EX-FWD$/i.test((order.shopifyOrderName || '').replace(/^#+/, '').trim()) ||
    (order.tags || '').toUpperCase().includes('EXCHANGE_FORWARD')
  );
}

/** The order an exchange replacement stands in for, from its `Parent:` tag or `-EX-FWD` name. */
export function exchangeParentName(order: { shopifyOrderName?: string | null; tags?: string | null }): string | null {
  const tagged = /(?:^|,)\s*Parent:#*([^,]+)/i.exec(order.tags || '')?.[1]?.trim();
  if (tagged) return `#${tagged}`;
  const named = /^#*(.+?)-EX-FWD(?:-R\d+)?$/i.exec((order.shopifyOrderName || '').trim())?.[1];
  return named ? `#${named}` : null;
}

export function accountsStatus(order: OrderTabSnapshot, now: Date = new Date()): AccountsStatus {
  const closesAt = returnWindowClosesAt(order);
  const delivered =
    Boolean(toDate(order.deliveredAt)) ||
    order.status === 'DELIVERED' ||
    (order.status === 'EXCHANGE_REQUESTED' && Boolean(toDate(order.deliveredAt) || order.shipment?.status === 'DELIVERED'));
  // Received means the bank credit is identified: a payment recorded without
  // its UTR (e.g. a remittance file with no Bank Transaction ID) stays open.
  const paymentRecorded = Boolean(toDate(order.paymentReceivedAt));
  const paymentReceived = paymentRecorded && Boolean((order.paymentReceivedUtr || '').trim());
  const returnWindowClosed = Boolean(closesAt && now.getTime() >= closesAt.getTime());
  const openReturn = hasOpenReturn(order);
  const base = { delivered, paymentReceived, returnWindowClosesAt: closesAt, returnWindowClosed, openReturn };

  const status = order.status || '';
  if (
    isExchangeForward(order) ||
    status === 'CANCELLED' ||
    status === 'REFUNDED' ||
    status === 'RTO_INITIATED' ||
    status === 'RTO_DELIVERED' ||
    resolveCourierStage(order) === 'rto' ||
    String(order.paymentVerificationSource || '').startsWith('duplicate_draft_of:')
  ) {
    return { ...base, state: 'NOT_A_SALE', pending: [] };
  }

  const pending: string[] = [];
  if (!delivered) pending.push('Not delivered yet');
  if (!paymentRecorded) pending.push('Payment not received in bank (no UTR yet)');
  else if (!paymentReceived) pending.push('Payment recorded but the bank UTR is missing');
  const hasActiveExchange =
    order.status === 'EXCHANGE_REQUESTED' ||
    (order.returns || []).some((r: any) => {
      const status = r?.returnStatus || r?.status;
      return r?.isExchange && Boolean(status) && status !== 'CANCELLED' && status !== 'REFUNDED';
    });
  if (hasActiveExchange) {
    pending.push('Exchange in progress');
  } else if (openReturn) {
    pending.push('Return in progress');
  }
  if (delivered && !returnWindowClosed) {
    pending.push(
      closesAt
        ? `Return window open until ${closesAt.toISOString().slice(0, 10)}`
        : 'Delivery date not recorded yet'
    );
  }
  return { ...base, state: pending.length === 0 ? 'CLOSED' : 'OPEN', pending };
}

const RETURN_ORDER_STATUSES = new Set([
  'RTO_INITIATED',
  'RTO_DELIVERED',
  'RETURN_REQUESTED',
  'EXCHANGE_REQUESTED',
  'RETURN_DISPATCHED',
  'RETURN_RECEIVED',
]);

const TRANSIT_ORDER_STATUSES = new Set([
  'SHIPPED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'FAILED_DELIVERY',
]);

const COD_CONFIRMED_TAGS = new Set([
  'cod_confirmed',
  'codconfirmed',
  'confirmed_cod',
  'cod_verified',
  'verified_cod',
  'low_rto',
  'low_rto_risk',
  'rto_low',
  'c2p_converted',
  'c2p_prepaid_order',
  'confirmed',
  'order_confirmed',
  'auto_confirmed',
  'whatsapp_confirmed',
  'wa_confirmed',
  'kwik_confirmed',
  'gokwik_confirmed',
  'dispatch_this',
]);

const PREPAID_CONFIRMED_TAGS = new Set([
  'confirmed',
  'order_confirmed',
  'auto_confirmed',
  'prepaid_confirmed',
  'prepaidconfirmed',
  'whatsapp_confirmed',
  'wa_confirmed',
  'kwik_confirmed',
  'gokwik_confirmed',
  'c2p_converted',
  'c2p_prepaid_order',
  'dispatch_this',
]);

/** The order was actually cancelled before pickup. A risk flag is not a cancel. */
const HIGH_RTO_CANCEL_TAGS = new Set([
  'cod_cancelled',
  'cod_canceled',
  'c2p_order_cancelled',
  'c2p_order_canceled',
  'high_rto_cancel',
]);

/**
 * GoKwik can leave gokwik_cod_blocking on a prepaid order or on a shipment
 * that already left the warehouse. That tag is a risk signal, not a cancel.
 */
const COD_RISK_TAGS = new Set([
  'gokwik_cod_blocking',
  'cod_blocking',
  'high_rto',
  'high_rto_risk',
]);

/** Split Shopify's comma-separated tags into exact tokens (stripping leading #; never a substring). */
export function orderTagTokens(tags?: string | null): string[] {
  return (tags || '')
    .split(',')
    .map((tag) => tag.trim().replace(/^#+/, '').toLowerCase().replace(/[\s-]+/g, '_'))
    .filter(Boolean);
}

/** Canonical Shopify/OMS tag applied to orders entering the Ready to Dispatch queue. */
export const DISPATCH_THIS_TAG = '#DISPATCH_THIS';

const PRESERVED_CONFIRMATION_TOKENS = new Set([
  'confirmed',
  'order_confirmed',
  'auto_confirmed',
  'cod_confirmed',
  'codconfirmed',
  'confirmed_cod',
  'cod_verified',
  'verified_cod',
  'prepaid_confirmed',
  'prepaidconfirmed',
  'whatsapp_confirmed',
  'wa_confirmed',
  'kwik_confirmed',
  'gokwik_confirmed',
  'c2p_converted',
  'c2p_prepaid_order',
  'dispatch_this',
]);

/** True when an individual raw Shopify tag is a confirmation or dispatch-queue approval token. */
export function isConfirmationTagToken(tag: string): boolean {
  const token = String(tag || '')
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return PRESERVED_CONFIRMATION_TOKENS.has(token);
}

/** True when the raw tag list explicitly carries the #CONFIRMED tag (case-insensitive). */
export function hasConfirmedTag(tags?: string | null): boolean {
  return (tags || '')
    .split(',')
    .some((tag) => tag.trim().toUpperCase() === '#CONFIRMED');
}

/** True when the raw tag list carries #DISPATCH_THIS (or DISPATCH_THIS / dispatch-this, case-insensitive). */
export function hasDispatchThisTag(tags?: string | null): boolean {
  return orderTagTokens(tags).includes('dispatch_this');
}

/** Append one or more tags to a comma-separated Shopify tag string without normalized duplicate variants. */
export function appendOrderTagString(existingTags?: string | null, ...tagsToAdd: string[]): string {
  const normalizeKey = (raw: string) =>
    raw.trim().replace(/^#+/, '').toLowerCase().replace(/[\s-]+/g, '_');
  const list = (existingTags || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const seen = new Set(list.map(normalizeKey).filter(Boolean));
  for (const raw of tagsToAdd) {
    const clean = String(raw || '').trim();
    if (!clean) continue;
    const key = normalizeKey(clean);
    if (key && !seen.has(key)) {
      list.push(clean);
      seen.add(key);
    }
  }
  return list.join(', ');
}

export function isDelhiveryCourierName(courier?: string | null): boolean {
  if (!courier || !courier.trim()) return true;
  return courier.toLowerCase().includes('delhivery');
}

export function isHighRtoCancel(order: OrderTabSnapshot): boolean {
  return orderTagTokens(order.tags).some((tag) => HIGH_RTO_CANCEL_TAGS.has(tag));
}

/** GoKwik COD block / High RTO risk. Shown on the row. Does not move the tab to Cancel. */
export function isCodRiskHold(order: OrderTabSnapshot): boolean {
  return (
    isHighRtoCancel(order) || orderTagTokens(order.tags).some((tag) => COD_RISK_TAGS.has(tag))
  );
}

export function isPrepaidOrder(order: OrderTabSnapshot): boolean {
  const method = (order.paymentMethod || '').toLowerCase();
  const tokens = orderTagTokens(order.tags);
  const fin = (order.financialStatus || '').toLowerCase();
  const gateway = (order.paymentGateway || '').toLowerCase();

  if (method === 'exchange' || tokens.includes('exchange_forward')) {
    return true;
  }

  // C2P conversions and paid online-tagged orders override stale COD labels left at checkout creation.
  const hasExplicitPrepaidTag =
    tokens.includes('c2p_converted') ||
    tokens.includes('c2p_prepaid_order') ||
    tokens.includes('prepaid') ||
    tokens.includes('prepaid_discount') ||
    tokens.includes('upi') ||
    tokens.includes('phonepe') ||
    tokens.includes('cards') ||
    tokens.includes('card');
  if (tokens.includes('c2p_converted') || tokens.includes('c2p_prepaid_order')) {
    return true;
  }
  if (fin === 'paid' && hasExplicitPrepaidTag) {
    return true;
  }

  if (method === 'cod' || method.includes('cash')) return false;
  if (
    method.includes('pre-paid') ||
    method.includes('prepaid') ||
    method === 'upi' ||
    method.includes('phonepe') ||
    method.includes('card')
  ) {
    return true;
  }

  if (fin === 'paid') return true;
  if (gateway.includes('phonepe') || gateway.includes('razorpay') || gateway.includes('easebuzz')) {
    return true;
  }
  if (
    (gateway.includes('gokwik') || gateway.includes('kwik')) &&
    (hasExplicitPrepaidTag || fin === 'authorized')
  ) {
    return true;
  }
  if (tokens.includes('cod') && !hasExplicitPrepaidTag) return false;
  return hasExplicitPrepaidTag;
}

/** Prepaid approved for dispatch: paid online, verified, exchange, or carrying a confirmation tag. */
export function isPrepaidConfirmed(order: OrderTabSnapshot): boolean {
  if (!isPrepaidOrder(order) || isHighRtoCancel(order)) return false;
  const method = (order.paymentMethod || '').toLowerCase();
  const tokens = orderTagTokens(order.tags);
  const fin = (order.financialStatus || '').toLowerCase();
  if (method === 'exchange' || tokens.includes('exchange_forward')) return true;
  if (order.paymentVerified) return true;
  if (fin === 'paid' || fin === 'authorized' || fin === 'partially_refunded') return true;
  if (fin === 'partially_paid' && !tokens.includes('cod')) return true;
  return tokens.some((tag) => PREPAID_CONFIRMED_TAGS.has(tag));
}

/** COD approved for dispatch: Low RTO / COD_CONFIRMED / #CONFIRMED / Confirmed, not a High RTO cancel. */
export function isCodConfirmed(order: OrderTabSnapshot): boolean {
  if (isPrepaidOrder(order) || isHighRtoCancel(order)) return false;
  const method = (order.paymentMethod || '').toLowerCase();
  if (method && method !== 'cod' && !method.includes('cash')) return false;
  return orderTagTokens(order.tags).some((tag) => COD_CONFIRMED_TAGS.has(tag));
}

/** True when either a Prepaid order or a COD order has been confirmed/approved for dispatch. */
export function isOrderConfirmed(order: OrderTabSnapshot): boolean {
  return isPrepaidOrder(order) ? isPrepaidConfirmed(order) : isCodConfirmed(order);
}

/** Paid/confirmed Prepaid or confirmed COD. These wait in Ready to Dispatch until a label exists. */
export function isApprovedForDispatch(order: OrderTabSnapshot): boolean {
  if (isHighRtoCancel(order)) return false;
  return isPrepaidConfirmed(order) || isCodConfirmed(order);
}

export function mapShopifyShipmentStatus(
  shipmentStatus?: string | null
): 'CREATED' | 'IN_TRANSIT' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'FAILED' | 'RTO' | 'RTO_DELIVERED' {
  switch ((shipmentStatus || '').toLowerCase()) {
    case 'delivered':
      return 'DELIVERED';
    case 'rto_delivered':
      return 'RTO_DELIVERED';
    case 'rto':
    case 'return_to_origin':
      return 'RTO';
    case 'failure':
    case 'attempted_delivery':
      return 'FAILED';
    case 'out_for_delivery':
      return 'OUT_FOR_DELIVERY';
    case 'in_transit':
      return 'IN_TRANSIT';
    default:
      // confirmed / label_printed / label_purchased / ready_for_pickup / empty
      // means the label exists and the seller is still waiting for pickup.
      return 'CREATED';
  }
}

export function trackingLabelFromShopify(shipmentStatus?: string | null): string {
  if (!shipmentStatus || mapShopifyShipmentStatus(shipmentStatus) === 'CREATED') {
    return 'Label generated';
  }
  return shipmentStatus.replace(/_/g, ' ');
}

function hasWaybill(order: OrderTabSnapshot): boolean {
  return Boolean(order.shipment?.waybillNumber);
}

function hasOpenReturn(order: OrderTabSnapshot): boolean {
  return (order.returns || []).some((entry) => {
    const status = entry?.returnStatus || entry?.status;
    return !entry?.isExchange && Boolean(status) && status !== 'CANCELLED' && status !== 'REFUNDED';
  });
}

function isFinancialCancel(order: OrderTabSnapshot): boolean {
  const financial = (order.financialStatus || '').toLowerCase();
  return financial === 'voided' || financial === 'refunded';
}

function isShopifySyntheticTracking(text: string): boolean {
  return /^in transit\s*·/i.test(text.trim());
}

function isNotPickedText(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  if (/seller\s*cancel/i.test(value)) return false;
  if (isShopifySyntheticTracking(value)) return true;
  const withoutNotPicked = value.replace(/not\s*pick(?:ed)?/gi, '');
  const mentionsMovement = /in\s*transit|out\s*for\s*delivery|picked\s*up|pickup\s*done|\bdispatched\b|reached/i.test(
    withoutNotPicked
  );
  if (mentionsMovement) return false;
  return /manifest|not\s*pick|label\s*generated|softdata|awaiting\s*pickup|pickup\s*scheduled|\bopen\b|\bscheduled\b/i.test(
    value
  );
}

function isPickedText(text: string): boolean {
  const value = text.trim();
  if (!value || isNotPickedText(value)) return false;
  return /picked\s*up|pickup\s*done|in\s*transit|out\s*for\s*delivery|\bdispatched\b|reached|\bpending\b/i.test(
    value
  );
}

function isRtoSignal(text: string, shipStatus: string): boolean {
  if (shipStatus === 'RTO' || shipStatus === 'RTO_DELIVERED') return true;
  if (/seller\s*cancel/i.test(text)) return false;
  return /\brto\b|return to origin|\bdto\b/i.test(text);
}

function isDeliveredSignal(text: string, shipStatus: string): boolean {
  if (isRtoSignal(text, shipStatus)) return false;
  if (shipStatus === 'DELIVERED') return true;
  return /\bdelivered\b/i.test(text);
}

function isSellerCancelSignal(text: string, shipStatus: string): boolean {
  if (/seller\s*cancel/i.test(text)) return true;
  if (shipStatus === 'CANCELLED') return true;
  if (/\bcancel(?:l)?ed\b/i.test(text) && !isPickedText(text)) return true;
  return false;
}

export type CourierStage = 'none' | 'label' | 'transit' | 'delivered' | 'rto' | 'cancel';

/**
 * Where the parcel actually is, preferring a Delhivery poll over Shopify's
 * fulfillment status. A Delhivery waybill with no live scan yet is "label"
 * (Ready to Ship), including the case where Shopify already said in_transit.
 */
export function resolveCourierStage(order: OrderTabSnapshot): CourierStage {
  const shipment = order.shipment;
  if (!shipment?.waybillNumber) {
    return (shipment?.status || '').toUpperCase() === 'CANCELLED' ? 'cancel' : 'none';
  }

  const text = shipment.trackingStatus || '';
  const shipStatus = (shipment.status || '').toUpperCase();
  const live = Boolean(shipment.trackingUpdatedAt);

  if (isRtoSignal(text, shipStatus)) return 'rto';
  if (isDeliveredSignal(text, shipStatus)) return 'delivered';
  if (isSellerCancelSignal(text, shipStatus)) return 'cancel';

  if (live) {
    if (isNotPickedText(text)) return 'label';
    if (isPickedText(text)) return 'transit';
    if (['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED'].includes(shipStatus)) return 'transit';
    return 'label';
  }

  if (isDelhiveryCourierName(shipment.courier)) {
    if (['OUT_FOR_DELIVERY', 'FAILED', 'PICKED_UP'].includes(shipStatus)) return 'transit';
    // IN_TRANSIT / CREATED / PENDING with no Delhivery poll is still at the seller.
    return 'label';
  }

  if (['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED'].includes(shipStatus)) return 'transit';
  return 'label';
}

/** Map a live Delhivery shipment back onto the order status machine. */
export function orderStatusFromLiveTracking(shipment?: OrderTabShipment | null): string | null {
  if (!shipment?.trackingUpdatedAt) return null;
  const stage = resolveCourierStage({ status: 'NEW', shipment });
  switch (stage) {
    case 'delivered':
      return 'DELIVERED';
    case 'rto':
      return (shipment.status || '').toUpperCase() === 'RTO_DELIVERED' ? 'RTO_DELIVERED' : 'RTO_INITIATED';
    case 'cancel':
      return 'CANCELLED';
    case 'label':
      return 'DISPATCHED';
    case 'transit': {
      const shipStatus = (shipment.status || '').toUpperCase();
      const text = shipment.trackingStatus || '';
      if (shipStatus === 'OUT_FOR_DELIVERY' || /out for delivery/i.test(text)) return 'OUT_FOR_DELIVERY';
      if (shipStatus === 'FAILED') return 'FAILED_DELIVERY';
      if (shipStatus === 'PICKED_UP') return 'SHIPPED';
      return 'IN_TRANSIT';
    }
    default:
      return null;
  }
}

/**
 * A waybill saved when Delhivery rejected the manifest (low prepaid wallet,
 * or any other create failure). That number is only reserved — Delhivery has
 * no package, so tracking and webhooks never move it. A later live scan means
 * the package does exist.
 */
export function isManifestRejected(order: OrderTabSnapshot): boolean {
  const shipStatus = (order.shipment?.status || '').toUpperCase();
  // Successfully manifested parcels with an active AWB are never rejected
  if (shipStatus === 'CREATED' && Boolean(order.shipment?.waybillNumber)) {
    return false;
  }
  const err = (order.shipment?.errorMessage || '').toLowerCase();
  const rejected =
    shipStatus === 'ERROR' ||
    /insufficient balance|manifest failed|manifest was rejected|low delhivery wallet/.test(err);
  if (!rejected) return false;
  if (!order.shipment?.trackingUpdatedAt) return true;
  const text = (order.shipment.trackingStatus || '').trim();
  if (!text || /^unknown$/i.test(text) || /not manifested/i.test(text)) return true;
  const stage = resolveCourierStage(order);
  return stage !== 'label' && stage !== 'transit' && stage !== 'delivered' && stage !== 'rto';
}

/**
 * Exactly one operational tab. Higher-priority outcomes (RTO, delivered,
 * cancel-before-pickup) win over the forward pipeline.
 */
export function classifyOrderTab(order: OrderTabSnapshot): OperationalTab {
  const stage = resolveCourierStage(order);

  if (RETURN_ORDER_STATUSES.has(order.status || '') || stage === 'rto' || hasOpenReturn(order)) {
    return 'return';
  }

  if (order.status === 'REFUNDED') {
    if (stage === 'none' || stage === 'label' || stage === 'cancel') return 'cancel';
    return 'return';
  }

  if (stage === 'delivered' || order.status === 'DELIVERED') {
    // Delivered and bank payment received (via UTR, Delhivery remittance, or verified settlement):
    // Move immediately to "Payment Received" (closed) tab.
    const paymentRecorded = Boolean(toDate(order.paymentReceivedAt));
    const paymentReceived =
      paymentRecorded &&
      Boolean((order.paymentReceivedUtr || '').trim() || order.paymentVerified || order.shipment?.codRemitted);
    if (paymentReceived && !hasOpenReturn(order)) {
      return 'closed';
    }
    return accountsStatus(order).state === 'CLOSED' ? 'closed' : 'delivered';
  }

  const status = order.status || '';
  const liveNotPicked = Boolean(order.shipment?.trackingUpdatedAt) && isNotPickedText(order.shipment?.trackingStatus || '');
  // Shipped / in-transit wins over a leftover GoKwik block tag. A live
  // "Manifested" or "Not Picked" scan still means the parcel is at the seller.
  if (
    (TRANSIT_ORDER_STATUSES.has(status) || stage === 'transit') &&
    !liveNotPicked &&
    stage !== 'cancel' &&
    status !== 'CANCELLED'
  ) {
    return 'transit';
  }

  const awaitingPickup = stage === 'none' || stage === 'label' || !hasWaybill(order);
  const preShipCancel =
    status === 'CANCELLED' ||
    stage === 'cancel' ||
    (isHighRtoCancel(order) && awaitingPickup && !TRANSIT_ORDER_STATUSES.has(status)) ||
    (isFinancialCancel(order) && awaitingPickup && !TRANSIT_ORDER_STATUSES.has(status));

  if (preShipCancel && stage !== 'transit') {
    return 'cancel';
  }

  // Low-wallet / rejected manifests keep a reserved AWB that is not a shipment.
  // Those orders go back to Ready to Dispatch. Cancel and RTO already returned.
  if (isManifestRejected(order)) return 'dispatch';

  if (stage === 'transit') return 'transit';
  if (stage === 'label' || hasWaybill(order)) return 'ready';

  if (isApprovedForDispatch(order)) return 'dispatch';
  return 'new';
}

// ─── Dispatch SLA ──────────────────────────────────────────

/** Hours until the packed parcel must be with the courier: prepaid from order received, COD from confirmation. */
export const DISPATCH_SLA_HOURS = { PREPAID: 24, COD: 48 } as const;

/** Order statuses that can never be waiting for dispatch: a cheap database pre-filter. */
export const DISPATCH_SLA_CLOSED_STATUSES = [
  'DELIVERED',
  'CANCELLED',
  'REFUNDED',
  ...RETURN_ORDER_STATUSES,
] as const;

export interface DispatchSla {
  kind: keyof typeof DISPATCH_SLA_HOURS;
  hours: number;
  dueAt: Date | null;
  /** Approved and not picked up yet: no label ('dispatch') or label printed ('ready'). */
  pending: boolean;
  overdue: boolean;
  overdueHours: number;
}

/**
 * Prepaid (and exchange replacements) get 24h, confirmed COD gets 48h. An
 * unconfirmed COD order has no clock running until it is confirmed, and the
 * clock stops only when the courier has the parcel, not when a label is printed.
 */
export function dispatchSla(order: OrderTabSnapshot, now: Date = new Date()): DispatchSla {
  const kind = isPrepaidOrder(order) ? 'PREPAID' : 'COD';
  const hours = DISPATCH_SLA_HOURS[kind];
  // shortcut: COD orders confirmed before confirmedAt existed fall back to the order time (shows late sooner).
  const start = (kind === 'COD' && toDate(order.confirmedAt)) || toDate(order.shopifyCreatedAt);
  const dueAt = start ? new Date(start.getTime() + hours * 3_600_000) : null;
  const tab = classifyOrderTab(order);
  const pending = tab === 'dispatch' || tab === 'ready';
  const lateMs = pending && dueAt ? now.getTime() - dueAt.getTime() : 0;
  return {
    kind,
    hours,
    dueAt,
    pending,
    overdue: lateMs > 0,
    overdueHours: lateMs > 0 ? Math.round(lateMs / 3_600_000) : 0,
  };
}

/** Orders still to reach the courier, split by SLA. `waiting` includes the late ones. */
export function summarizeDispatchSla(orders: OrderTabSnapshot[], now: Date = new Date()) {
  const summary = {
    prepaid: { hours: DISPATCH_SLA_HOURS.PREPAID, waiting: 0, late: 0 },
    cod: { hours: DISPATCH_SLA_HOURS.COD, waiting: 0, late: 0 },
  };
  for (const order of orders) {
    const sla = dispatchSla(order, now);
    if (!sla.pending) continue;
    const bucket = sla.kind === 'PREPAID' ? summary.prepaid : summary.cod;
    bucket.waiting += 1;
    if (sla.overdue) bucket.late += 1;
  }
  return summary;
}

export function isOperationalTab(tab?: string | null): tab is OperationalTab {
  return OPERATIONAL_TABS.includes((tab || '') as OperationalTab);
}

const NDR_CLOSED_ORDER_STATUSES = new Set([
  'DELIVERED',
  'RTO_INITIATED',
  'RTO_DELIVERED',
  'CANCELLED',
  'REFUNDED',
  'RETURN_REQUESTED',
  'EXCHANGE_REQUESTED',
  'RETURN_DISPATCHED',
  'RETURN_RECEIVED',
]);

const NDR_CLOSED_SHIPMENT_STATUSES = new Set([
  'DELIVERED',
  'RTO',
  'RTO_DELIVERED',
  'CANCELLED',
  'ERROR',
]);

const NDR_NON_EXCEPTION_TEXT_RE =
  /manifest\s*fail|seller\s*cancel|order\s*cancel|\bdelivered\b|\brto\b|return\s*to\s*origin|\bdto\b/i;

const NDR_EXCEPTION_TEXT_RE =
  /(?:delivery\s+attempt\s+failed|attempt(?:ed)?\s+fail|undeliver|\bndr\b|need\s*attention|re-?attempt|customer\s+(?:not\s+available|unavailable|refused|rejected))/i;

/** True when an order has already entered RTO, delivery, cancellation, or manifest error and cannot act as an open NDR. */
export function isClosedForNdr(order: OrderTabSnapshot): boolean {
  const status = String(order.status || '').toUpperCase();
  if (NDR_CLOSED_ORDER_STATUSES.has(status)) return true;
  const shipStatus = String(order.shipment?.status || '').toUpperCase();
  if (NDR_CLOSED_SHIPMENT_STATUSES.has(shipStatus)) return true;
  const stage = resolveCourierStage(order);
  if (stage === 'rto' || stage === 'delivered' || stage === 'cancel') return true;
  const text = (order.shipment?.trackingStatus || '').trim();
  if (text && NDR_NON_EXCEPTION_TEXT_RE.test(text)) return true;
  return false;
}

/**
 * Single source of truth for open, actionable NDR exceptions across backend,
 * Dashboard KPIs, and Orders filters. Matches Velocity's active `ndr_raised` state
 * rather than inflating counts with RTO-initiated or delivered shipments.
 */
export function isActiveNdrOrder(order: OrderTabSnapshot & { hasNdrException?: boolean }): boolean {
  if (isClosedForNdr(order)) return false;
  const status = String(order.status || '').toUpperCase();
  const shipStatus = String(order.shipment?.status || '').toUpperCase();
  const tracking = (order.shipment?.trackingStatus || '').trim();
  if (status === 'FAILED_DELIVERY' || shipStatus === 'FAILED') return true;
  if (tracking && NDR_EXCEPTION_TEXT_RE.test(tracking)) return true;
  return Boolean(order.hasNdrException);
}

/** Extract human-readable failure reason and attempt count from stored tracking logs/history. */
export function extractOrderNdrSummary(order: {
  shipment?: {
    trackingStatus?: string | null;
    trackingHistory?: unknown;
    trackingLogs?: Array<{
      status?: string | null;
      remark?: string | null;
      instructions?: string | null;
    }> | null;
  } | null;
}): { reason: string | null; attempts: number } {
  const logs = Array.isArray(order.shipment?.trackingLogs) ? order.shipment!.trackingLogs! : [];
  const rawHistory = Array.isArray(order.shipment?.trackingHistory)
    ? (order.shipment!.trackingHistory as Array<Record<string, any>>)
    : [];

  let reason: string | null = null;
  let attempts = 0;

  for (const log of logs) {
    const label = `${log.status || ''} ${log.remark || ''} ${log.instructions || ''}`.trim();
    if (NDR_EXCEPTION_TEXT_RE.test(label) || /out\s*for\s*delivery/i.test(label)) {
      if (NDR_EXCEPTION_TEXT_RE.test(label)) attempts += 1;
      if (!reason) {
        const candidate = (log.remark || log.instructions || log.status || '').trim();
        if (candidate && !/^delivery attempt failed \(ndr\)$/i.test(candidate)) {
          reason = candidate;
        }
      }
    }
  }

  if (attempts === 0 || !reason) {
    for (const scan of rawHistory) {
      const activity = String(scan?.activity || scan?.status || scan?.Scan || '').trim();
      const remark = String(scan?.remark || scan?.ndr_reason || scan?.Instructions || scan?.instructions || '').trim();
      const combined = `${activity} ${remark}`.trim();
      if (NDR_EXCEPTION_TEXT_RE.test(combined)) {
        if (logs.length === 0) attempts += 1;
        if (!reason) {
          const candidate = remark || activity;
          if (candidate && !/^delivery attempt failed \(ndr\)$/i.test(candidate)) {
            reason = candidate;
          }
        }
      }
    }
  }

  if (!reason && order.shipment?.trackingStatus) {
    const parts = order.shipment.trackingStatus.split('·').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) reason = parts.slice(1).join(' · ');
    else if (!/^delivery attempt failed(?:\s*\(ndr\))?$/i.test(parts[0] || '')) reason = parts[0] || null;
  }

  return { reason, attempts };
}

/**
 * Prioritizes orders for dispatch execution:
 * 1. PREPAID orders ALWAYS take absolute priority over COD.
 *    Within prepaid orders, they are processed strictly on a FIFO basis (oldest placed order first).
 * 2. COD orders are processed after prepaid orders, strictly on a FIFO basis (oldest placed order first).
 */
export function prioritizeOrdersForDispatch<
  T extends {
    id?: number | string;
    paymentMethod?: string | null;
    paymentGateway?: string | null;
    financialStatus?: string | null;
    tags?: string | null;
    shopifyCreatedAt?: Date | string | null;
    createdAt?: Date | string | null;
    shipment?: any;
  }
>(orders: T[]): T[] {
  return [...orders].sort((a, b) => {
    const aIsPrepaid = isPrepaidOrder(a);
    const bIsPrepaid = isPrepaidOrder(b);

    // Rule 1: Priority to Prepaid over COD
    if (aIsPrepaid && !bIsPrepaid) return -1;
    if (!aIsPrepaid && bIsPrepaid) return 1;

    // Rule 2: Within same category (both Prepaid or both COD), sort strictly FIFO (oldest first)
    const aDate = new Date(a.shopifyCreatedAt || a.createdAt || 0).getTime();
    const bDate = new Date(b.shopifyCreatedAt || b.createdAt || 0).getTime();

    if (aDate !== bDate) {
      return aDate - bDate;
    }

    // Tie-breaker: lowest numeric ID first
    const aId = Number(a.id) || 0;
    const bId = Number(b.id) || 0;
    return aId - bId;
  });
}

