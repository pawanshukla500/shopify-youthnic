/** Documented OMS Guru stage codes used by Youthnic order flow. */
export const OMSGURU_STATUS = {
  READY_TO_SHIP: 1,
  PACKED: 9,
  NEW: 16,
  IN_TRANSIT: 18,
  PENDING: 23,
  DELIVERED: 3,
  RETURN_INIT: 10,
  CANCEL_INIT: 6,
  RETURN_RECEIVED: 5,
  CANCELLED_RETURN_RECEIVED: 13,
  CANCELLED: 15,
  CANCELLED_BEFORE_SHIPPING: 19,
  REMOVED_BEFORE_SHIPPING: 20,
  PARTIAL_RETURN_RECEIVED: 25,
} as const;

const STATUS_LABELS: Record<number, string> = {
  1: 'Ready To Ship', 9: 'Packed', 16: 'New', 18: 'InTransit', 23: 'Pending',
  3: 'Delivered', 10: 'Return Init', 6: 'Cancel Init', 5: 'Return Received',
  13: 'Cancelled Return Received', 15: 'Cancelled', 19: 'Cancelled Before Shipping',
  20: 'Removed Before Shipping', 25: 'Partial Return Received',
};

export function forwardStageRank(code: number | null): number {
  const ranks: Record<number, number> = { 23: 1, 16: 2, 9: 3, 1: 4, 18: 5, 3: 6 };
  return code == null ? 0 : ranks[code] ?? 0;
}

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

export interface OmsGuruOrderView {
  enabled: boolean;
  expectedStatus: string;
  expectedStatusCode: number;
  verified: boolean;
  awbMatch: 'NOT_CHECKED' | 'NOT_APPLICABLE' | 'MISSING_LOCAL' | 'MISSING_REMOTE' | 'MATCH' | 'CONFLICT';
  omsGuru: OmsGuruLinkState | null;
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
  const normalize = (text: string) => text.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const text = normalize(String(raw));
  if (text === 'pack') return OMSGURU_STATUS.PACKED;
  if (text === 'rts') return OMSGURU_STATUS.READY_TO_SHIP;
  const entry = Object.entries(STATUS_LABELS).find(([, label]) => normalize(label) === text);
  return entry ? Number(entry[0]) : null;
}

export function statusLabel(code?: number | null, fallback?: string | null): string {
  return (code == null ? null : STATUS_LABELS[code]) || fallback || (code == null ? 'unknown' : String(code));
}

/** Later stages that must not be rolled back when Youthnic lags behind. */
export function isLaterOrEqualStage(observed: number | null, expected: number): boolean {
  if (observed == null) return false;
  const o = forwardStageRank(observed);
  const e = forwardStageRank(expected);
  return o > 0 && e > 0 && o >= e;
}
