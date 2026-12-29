import { isPrepaidOrder } from '../orders/order-tabs';
import { monthOf } from '../accounts/accounts-helpers';

export interface DailyTrendPoint {
  date: string;
  label: string;
  orders: number;
  revenue: number;
  codOrders: number;
  prepaidOrders: number;
}

export interface TrendOrderInput {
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
      buckets.set(id, {
        date: id,
        label: `${hh}:00`,
        orders: 0,
        revenue: 0,
        codOrders: 0,
        prepaidOrders: 0,
      });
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
      bucket.orders += 1;
      bucket.revenue = Math.round((bucket.revenue + (order.totalAmount || 0)) * 100) / 100;
      if (isCod(order)) bucket.codOrders += 1;
      else bucket.prepaidOrders += 1;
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
      return [
        {
          date: fallback,
          label: formatShortMonthLabel(fallback),
          orders: 0,
          revenue: 0,
          codOrders: 0,
          prepaidOrders: 0,
        },
      ];
    }

    let cursorKey = earliestKey;
    while (cursorKey <= latestKey) {
      buckets.set(cursorKey, {
        date: cursorKey,
        label: formatShortMonthLabel(cursorKey),
        orders: 0,
        revenue: 0,
        codOrders: 0,
        prepaidOrders: 0,
      });
      cursorKey = nextMonthKey(cursorKey);
    }

    for (const order of orders) {
      const mk = monthOf(order.shopifyCreatedAt);
      if (!mk) continue;
      const bucket = buckets.get(mk);
      if (!bucket) continue;
      bucket.orders += 1;
      bucket.revenue = Math.round((bucket.revenue + (order.totalAmount || 0)) * 100) / 100;
      if (isCod(order)) bucket.codOrders += 1;
      else bucket.prepaidOrders += 1;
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
    buckets.set(dayKey, {
      date: dayKey,
      label: formatDayLabel(dayKey),
      orders: 0,
      revenue: 0,
      codOrders: 0,
      prepaidOrders: 0,
    });
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  for (const order of orders) {
    const dt = new Date(order.shopifyCreatedAt);
    if (!Number.isFinite(dt.getTime())) continue;
    const bucket = buckets.get(toIstDateKey(dt));
    if (!bucket) continue;
    bucket.orders += 1;
    bucket.revenue = Math.round((bucket.revenue + (order.totalAmount || 0)) * 100) / 100;
    if (isCod(order)) bucket.codOrders += 1;
    else bucket.prepaidOrders += 1;
  }

  return Array.from(buckets.values());
}
