import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Router } from 'express';

const prismaMock = vi.hoisted(() => ({
  order: { findMany: vi.fn(), findFirst: vi.fn() },
  shipment: { findFirst: vi.fn(), update: vi.fn() },
  financialEvent: { findMany: vi.fn(), upsert: vi.fn() },
}));

vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { cached, clearDataCache } from '../src/database/data-cache';
import { matchesOrderFilters, orderListMetrics } from '../src/modules/orders/order-list';
import orderService from '../src/modules/orders/order.service';
import { registerOrdersCoreRoutes } from '../src/routes/api-orders-core';
import { registerReturnsPaymentsRoutes } from '../src/routes/api-returns-payments';
import { financialEventService } from '../src/modules/accounts/financial-event.service';

function call(register: (router: Router) => void, method: 'get' | 'post', path: string, req: Record<string, any>) {
  const router = Router();
  register(router);
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  const handler = layer.route.stack.at(-1).handle;
  return new Promise<{ status: number; body: any }>((resolve) => {
    let status = 200;
    const res: any = {
      status(code: number) { status = code; return this; },
      json(body: any) { resolve({ status, body }); return this; },
    };
    handler({ query: {}, params: {}, body: {}, ...req }, res);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearDataCache();
});

describe('shared report cache', () => {
  it('shares one build between requests that arrive together, until a write clears it', async () => {
    const build = vi.fn(async () => Symbol('report'));
    const [a, b] = await Promise.all([cached('k', 1000, build), cached('k', 1000, build)]);
    expect(a).toBe(b);
    expect(await cached('k', 1000, build)).toBe(a);
    clearDataCache();
    expect(await cached('k', 1000, build)).not.toBe(a);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('gives a request made after a write its own build, even while an older one is running', async () => {
    let finishOld!: (value: string) => void;
    const before = cached('slow', 1000, () => new Promise<string>((resolve) => { finishOld = resolve; }));
    clearDataCache();
    const after = cached('slow', 1000, async () => 'new');
    finishOld('old');
    expect(await after).toBe('new');
    expect(await before).toBe('old');
    expect(await cached('slow', 1000, async () => 'unused')).toBe('new');
  });

  it('does not keep a failed build, and rebuilds after the time limit', async () => {
    await expect(cached('bad', 1000, async () => { throw new Error('db down'); })).rejects.toThrow('db down');
    expect(await cached('bad', 1000, async () => 'ok')).toBe('ok');
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 2000);
      expect(await cached('bad', 1000, async () => 'later')).toBe('later');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Orders page', () => {
  const order = (over: Record<string, any>) => ({ status: 'NEW', totalAmount: 100, items: [], returns: [], ...over });

  it('keeps free replacements out of revenue and searches SKUs', () => {
    const rows = [
      order({ paymentMethod: 'COD', customerState: 'Gujarat', items: [{ sku: 'TEE-BLK-L' }] }),
      order({ paymentMethod: 'EXCHANGE', totalAmount: 0 }),
    ];
    expect(orderListMetrics(rows)).toMatchObject({ totalCount: 2, totalAmt: 100, codCount: 1, exchangeCount: 1 });
    expect(rows.filter((row) => matchesOrderFilters(row, { search: 'tee-blk' }))).toEqual([rows[0]]);
    expect(rows.filter((row) => matchesOrderFilters(row, { channel: 'EXCHANGE' }))).toEqual([rows[1]]);
    expect(rows.filter((row) => matchesOrderFilters(row, { state: 'gujarat' }))).toEqual([rows[0]]);
  });

  it('rejects values it cannot act on with 400 and reads nothing', async () => {
    const getPage = vi.spyOn(orderService, 'getOrderPage');
    for (const query of [{ tab: 'junk' }, { channel: 'junk' }, { page: '-1' }, { page: '1.5' }, { pageSize: '5000' }, { search: 'x'.repeat(101) }]) {
      const res = await call(registerOrdersCoreRoutes, 'get', '/orders/page', { query });
      expect(res.status, JSON.stringify(query).slice(0, 40)).toBe(400);
    }
    expect(getPage).not.toHaveBeenCalled();
    getPage.mockRestore();
  });
});

describe('COD remittance input', () => {
  it.each([-5, 'abc', '1,200', '', {}])('refuses the amount %j before writing anything', async (bad) => {
    const res = await call(registerReturnsPaymentsRoutes, 'post', '/cod/remittance', {
      body: { remittanceRef: 'R1', waybills: ['AWB1', 'AWB2'], amounts: { AWB1: 100, AWB2: bad } },
    });
    expect(res.status).toBe(400);
    expect(prismaMock.shipment.update).not.toHaveBeenCalled();
  });

  it('refuses a collection date it cannot read', async () => {
    const res = await call(registerReturnsPaymentsRoutes, 'post', '/cod/mark-collected', { body: { waybillNumber: 'AWB1', collectedAt: 'soon' } });
    expect(res.status).toBe(400);
    expect(prismaMock.shipment.update).not.toHaveBeenCalled();
  });
});

describe('financial event sync', () => {
  const placed = new Date('2026-11-05T06:00:00Z');
  const sale = {
    id: 7, shopifyOrderName: '#T1001', shopifyCreatedAt: placed, updatedAt: placed, status: 'NEW', paymentMethod: 'COD',
    customerState: 'Gujarat', totalAmount: 1234.56, returns: [], shipment: null,
  };
  const stored = {
    eventId: 'ORD-7-BOOKING', customerState: 'Gujarat', gstStateCode: '24', grossAmount: '1234.56', netAmount: '1234.56', reference: '#T1001',
  };

  it('writes nothing when the stored event already matches, and writes when the amount changed', async () => {
    prismaMock.order.findMany.mockResolvedValue([sale]);
    prismaMock.financialEvent.findMany.mockResolvedValue([stored]);
    prismaMock.financialEvent.upsert.mockResolvedValue({ createdAt: placed, updatedAt: new Date() });

    expect(await financialEventService.syncFinancialEvents('2026-11')).toEqual({ created: 0, updated: 0 });
    expect(prismaMock.financialEvent.upsert).not.toHaveBeenCalled();

    prismaMock.order.findMany.mockResolvedValue([{ ...sale, totalAmount: 1300 }]);
    expect(await financialEventService.syncFinancialEvents('2026-11')).toEqual({ created: 0, updated: 1 });
    expect(prismaMock.financialEvent.upsert).toHaveBeenCalledTimes(1);
  });
});
