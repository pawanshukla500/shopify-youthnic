import { isPrepaidOrder } from '../orders/order-tabs';
import { monthOf } from '../accounts/accounts-helpers';
import { classifyAnalyticsOutcome, orderUnitQty, type AnalyticsOrderLike } from './order-metrics';

export interface DailyTrendPoint {
  date: string;
  label: string;
  orders: number;
  revenue: number;
  qty: number;
  codOrders: number;
  prepaidOrders: number;
  deliveredOrders: number;
  deliveredRevenue: number;
  deliveredQty: number;
  openOrders: number;
  openRevenue: number;
  openQty: number;
  excludedOrders: number;
  excludedRevenue: number;
  excludedQty: number;
}

export interface TrendOrderInput extends AnalyticsOrderLike {
  shopifyCreatedAt: Date | string;
  totalAmount?: number | null;
  paymentMethod?: string | null;
  paymentGateway?: string | null;
  financialStatus?: string | null;
  tags?: string | null;
}

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function toIstDateKey(d: Date): string {
  return new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function formatDayLabel(dateKey: string): string {
  const [, mm, dd] = dateKey.split('-');
  return `${Number(dd)} ${MONTH_NAMES[Math.max(0, Number(mm) - 1)]}`;
}

function formatShortMonthLabel(monthKey: string): string {
  const [yyyy, mm] = monthKey.split('-');
  return `${MONTH_NAMES[Math.max(0, Number(mm) - 1)]} ${yyyy}`;
}

function nextMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function isCod(order: TrendOrderInput): boolean {
  return !isPrepaidOrder(order);
}

function emptyBucket(date: string, label: string): DailyTrendPoint {
  return {
    date,
    label,
    orders: 0,
    revenue: 0,
    qty: 0,
    codOrders: 0,
    prepaidOrders: 0,
    deliveredOrders: 0,
    deliveredRevenue: 0,
    deliveredQty: 0,
    openOrders: 0,
    openRevenue: 0,
    openQty: 0,
    excludedOrders: 0,
    excludedRevenue: 0,
    excludedQty: 0,
  };
}

function addOrderToBucket(bucket: DailyTrendPoint, order: TrendOrderInput): void {
  const amt = Number(order.totalAmount || 0);
  const qty = orderUnitQty(order);
  bucket.orders += 1;
  bucket.revenue = Math.round((bucket.revenue + amt) * 100) / 100;
  bucket.qty += qty;
  if (isCod(order)) bucket.codOrders += 1;
  else bucket.prepaidOrders += 1;

  const { outcome } = classifyAnalyticsOutcome(order);
  if (outcome === 'DELIVERED') {
    bucket.deliveredOrders += 1;
    bucket.deliveredRevenue = Math.round((bucket.deliveredRevenue + amt) * 100) / 100;
    bucket.deliveredQty += qty;
  } else if (outcome === 'IN_TRANSIT') {
    bucket.openOrders += 1;
    bucket.openRevenue = Math.round((bucket.openRevenue + amt) * 100) / 100;
    bucket.openQty += qty;
  } else {
    bucket.excludedOrders += 1;
    bucket.excludedRevenue = Math.round((bucket.excludedRevenue + amt) * 100) / 100;
    bucket.excludedQty += qty;
  }
}

/**
 * Aggregate real order rows into zero-filled IST (+05:30) time buckets for Overview charts.
 * Single-day views (`today`, `yesterday`) use 12 two-hour buckets; multi-day views use daily buckets.
 */
export function buildDailyTrend(
  orders: TrendOrderInput[],
  period: string,
  now = new Date()
): DailyTrendPoint[] {
  const key = (period || 'all').toLowerCase();
  const buckets = new Map<string, DailyTrendPoint>();

  if (key === 'today' || key === 'yesterday') {
    const dayDate = key === 'yesterday' ? new Date(now.getTime() - DAY_MS) : now;
    const dayKey = toIstDateKey(dayDate);
    for (let h = 0; h < 24; h += 2) {
      const hh = String(h).padStart(2, '0');
      const id = `${dayKey}T${hh}`;
      buckets.set(id, emptyBucket(id, `${hh}:00`));
    }
    for (const order of orders) {
      const dt = new Date(order.shopifyCreatedAt);
      if (!Number.isFinite(dt.getTime())) continue;
      const istIso = new Date(dt.getTime() + IST_OFFSET_MS).toISOString();
      if (istIso.slice(0, 10) !== dayKey) continue;
      const slotHour = Math.floor(Number(istIso.slice(11, 13)) / 2) * 2;
      const id = `${dayKey}T${String(slotHour).padStart(2, '0')}`;
      const bucket = buckets.get(id);
      if (!bucket) continue;
      addOrderToBucket(bucket, order);
    }
    return Array.from(buckets.values());
  }

  if (key !== '7days' && key !== 'month') {
    // All-time view aggregates by IST month across the full order history so chart totals match all-time KPIs.
    let earliestKey: string | null = null;
    let latestKey: string | null = null;
    for (const o of orders) {
      const mk = monthOf(o.shopifyCreatedAt);
      if (!mk) continue;
      if (!earliestKey || mk < earliestKey) earliestKey = mk;
      if (!latestKey || mk > latestKey) latestKey = mk;
    }
    if (!earliestKey || !latestKey) {
      const fallback = monthOf(now) || toIstDateKey(now).slice(0, 7);
      return [emptyBucket(fallback, formatShortMonthLabel(fallback))];
    }

    let cursorKey = earliestKey;
    while (cursorKey <= latestKey) {
      buckets.set(cursorKey, emptyBucket(cursorKey, formatShortMonthLabel(cursorKey)));
      cursorKey = nextMonthKey(cursorKey);
    }

    for (const order of orders) {
      const mk = monthOf(order.shopifyCreatedAt);
      if (!mk) continue;
      const bucket = buckets.get(mk);
      if (!bucket) continue;
      addOrderToBucket(bucket, order);
    }

    return Array.from(buckets.values());
  }

  const todayKey = toIstDateKey(now);
  const endKey = todayKey;
  const startKey =
    key === '7days'
      ? toIstDateKey(new Date(now.getTime() - 6 * DAY_MS))
      : `${todayKey.slice(0, 7)}-01`;

  const cursor = new Date(`${startKey}T00:00:00Z`);
  const endUtc = new Date(`${endKey}T00:00:00Z`);
  while (cursor <= endUtc) {
    const dayKey = cursor.toISOString().slice(0, 10);
    buckets.set(dayKey, emptyBucket(dayKey, formatDayLabel(dayKey)));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  for (const order of orders) {
    const dt = new Date(order.shopifyCreatedAt);
    if (!Number.isFinite(dt.getTime())) continue;
    const bucket = buckets.get(toIstDateKey(dt));
    if (!bucket) continue;
    addOrderToBucket(bucket, order);
  }

  return Array.from(buckets.values());
}
