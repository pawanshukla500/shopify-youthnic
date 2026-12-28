import { describe, expect, it } from 'vitest';
import { buildDailyTrend } from '../src/modules/analytics/daily-trend';

describe('buildDailyTrend', () => {
  it('buckets 7days orders in IST with zero-filled days and COD/prepaid split', () => {
    const now = new Date('2026-12-28T12:00:00+05:30');
    const orders = [
      // 2026-12-27 23:30 UTC == 2026-12-28 05:00 IST
      { shopifyCreatedAt: '2026-12-27T23:30:00Z', totalAmount: 1200, paymentMethod: 'Pre-paid', paymentGateway: 'gokwik' },
      { shopifyCreatedAt: '2026-12-28T06:00:00+05:30', totalAmount: 799.5, paymentMethod: 'COD', paymentGateway: 'Cash on Delivery' },
      { shopifyCreatedAt: '2026-12-25T10:00:00+05:30', totalAmount: 1500, paymentMethod: 'Pre-paid', paymentGateway: 'phonepe' },
    ];

    const series = buildDailyTrend(orders, '7days', now);
    expect(series).toHaveLength(7);
    expect(series[0].date).toBe('2026-12-22');
    expect(series[6].date).toBe('2026-12-28');
    expect(series[6]).toMatchObject({ orders: 2, revenue: 1999.5, codOrders: 1, prepaidOrders: 1 });
    expect(series[3]).toMatchObject({ orders: 1, revenue: 1500, codOrders: 0, prepaidOrders: 1 });
    expect(series[0].orders).toBe(0);
  });

  it('uses 12 two-hour IST buckets for today', () => {
    const now = new Date('2026-12-28T16:00:00+05:30');
    const orders = [
      { shopifyCreatedAt: '2026-12-28T09:15:00+05:30', totalAmount: 999, paymentMethod: 'COD' },
      { shopifyCreatedAt: '2026-12-28T09:45:00+05:30', totalAmount: 500, paymentMethod: 'Pre-paid' },
    ];

    const series = buildDailyTrend(orders, 'today', now);
    expect(series).toHaveLength(12);
    const slot8 = series.find((p) => p.label === '08:00');
    expect(slot8).toMatchObject({ orders: 2, revenue: 1499, codOrders: 1, prepaidOrders: 1 });
  });

  it('anchors all-time window to the latest real order date', () => {
    const now = new Date('2026-12-28T12:00:00+05:30');
    const orders = [
      { shopifyCreatedAt: '2026-11-17T10:00:00+05:30', totalAmount: 2000, paymentMethod: 'Pre-paid' },
    ];

    const series = buildDailyTrend(orders, 'all', now);
    expect(series).toHaveLength(30);
    expect(series[29]).toMatchObject({ date: '2026-11-17', orders: 1, revenue: 2000 });
  });
});
