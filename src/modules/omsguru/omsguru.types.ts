/** Documented OMS Guru stage codes used by Youthnic order flow. */
export const OMSGURU_STATUS = {
  READY_TO_SHIP: 1,
  PACKED: 9,
  NEW: 16,
  IN_TRANSIT: 18,
} as const;

export type OmsGuruStatusCode = (typeof OMSGURU_STATUS)[keyof typeof OMSGURU_STATUS];

export type OmsGuruTransition =
  | 'IMPORT_MATCH'
  | 'PACKED'
  | 'READY_TO_SHIP'
  | 'IN_TRANSIT'
  | 'RECONCILE';

export type OmsGuruSyncOutcome =
  | 'MATCHED'
  | 'PENDING_MATCH'
  | 'VERIFIED'
  | 'BLOCKED_WRITE'
  | 'CONFLICT'
  | 'ERROR'
  | 'SKIPPED';

export interface OmsGuruOrderItem {
  channel_order_id?: string | null;
  channel_sub_order_id?: string | null;
  sku_code?: string | null;
  qty?: string | number | null;
  status?: string | null;
  status_id?: string | number | null;
  listing_sku?: string | null;
}

export interface OmsGuruOrderDetails {
  last_id?: string | number | null;
  warehouse?: string | null;
  channel?: string | null;
  company?: string | null;
  shipping_company?: string | null;
  shipment_tracker?: string | null;
  pack_log?: unknown;
  order_items?: OmsGuruOrderItem[];
  [key: string]: unknown;
}

export interface OmsGuruLinkState {
  matched: boolean;
  pendingReason?: string | null;
  lastId?: string | null;
  channelOrderId?: string | null;
  channelSubOrderIds?: string[];
  warehouse?: string | null;
  channel?: string | null;
  company?: string | null;
  observedStatus?: string | null;
  observedStatusCode?: number | null;
  shippingCompany?: string | null;
  shipmentTracker?: string | null;
  lastTransition?: OmsGuruTransition | null;
  lastOutcome?: OmsGuruSyncOutcome | null;
  lastError?: string | null;
  blockedCapabilities?: string[];
  updatedAt?: string | null;
  history?: Array<{
    at: string;
    trigger: string;
    expected?: string | null;
    observed?: string | null;
    outcome: OmsGuruSyncOutcome;
    shipmentRef?: string | null;
    note?: string | null;
  }>;
}

export function normalizeOrderName(value?: string | null): string {
  return String(value || '')
    .trim()
    .replace(/^#/, '')
    .toUpperCase();
}

export function maskAwb(awb?: string | null): string | null {
  const value = String(awb || '').trim();
  if (!value) return null;
  if (value.length <= 4) return '****';
  return `${value.slice(0, 4)}***`;
}

export function parseStatusCode(raw?: string | number | null): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const asNum = Number(raw);
  if (Number.isFinite(asNum)) return asNum;
  const text = String(raw).trim().toLowerCase();
  if (text === 'new') return OMSGURU_STATUS.NEW;
  if (text === 'packed' || text === 'pack') return OMSGURU_STATUS.PACKED;
  if (text === 'ready to ship' || text === 'ready_to_ship' || text === 'rts') return OMSGURU_STATUS.READY_TO_SHIP;
  if (text === 'intransit' || text === 'in transit' || text === 'in_transit') return OMSGURU_STATUS.IN_TRANSIT;
  return null;
}

export function statusLabel(code?: number | null, fallback?: string | null): string {
  switch (code) {
    case OMSGURU_STATUS.NEW:
      return 'New';
    case OMSGURU_STATUS.PACKED:
      return 'Packed';
    case OMSGURU_STATUS.READY_TO_SHIP:
      return 'Ready To Ship';
    case OMSGURU_STATUS.IN_TRANSIT:
      return 'InTransit';
    default:
      return fallback || (code == null ? 'unknown' : String(code));
  }
}

/** Later stages that must not be rolled back when Youthnic lags behind. */
export function isLaterOrEqualStage(observed: number | null, expected: number): boolean {
  if (observed == null) return false;
  const rank: Record<number, number> = {
    [OMSGURU_STATUS.NEW]: 1,
    [OMSGURU_STATUS.PACKED]: 2,
    [OMSGURU_STATUS.READY_TO_SHIP]: 3,
    [OMSGURU_STATUS.IN_TRANSIT]: 4,
  };
  const o = rank[observed];
  const e = rank[expected];
  if (o == null || e == null) return observed === expected;
  return o >= e;
}
