import { describe, it, expect, vi } from 'vitest';
import { Router } from 'express';

const prismaMock = vi.hoisted(() => ({ order: { count: vi.fn() }, reconciliationImport: { findFirst: vi.fn() } }));
vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { databaseId, safeErrors } from '../src/routes/request-guards';
import { registerOrdersCoreRoutes } from '../src/routes/api-orders-core';
import { registerReturnsPaymentsRoutes } from '../src/routes/api-returns-payments';
import accountsRouter from '../src/routes/accounts';

function reply() {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = (body: unknown) => { res.body = body; return res; };
  return res;
}

async function get(register: (router: Router) => void, path: string, query: Record<string, string>) {
  const router = Router();
  register(router);
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods.get);
  const res = reply();
  await layer.route.stack.at(-1).handle({ query, params: {} }, res);
  return res;
}

describe('route id', () => {
  const run = (path: string, id: string) => {
    const res = reply();
    const next = vi.fn();
    databaseId({ path } as any, res, next, id, 'id');
    return next.mock.calls.length ? 'ok' : res.statusCode;
  };

  it('accepts database ids and refuses anything that would reach the database as NaN', () => {
    expect(run('/orders/42', '42')).toBe('ok');
    for (const id of ['abc', '-1', '0', '12abc', '1.5', '9999999999']) expect(run(`/orders/${id}`, id), id).toBe(400);
  });

  it('leaves text ids alone', () => {
    expect(run('/products/8234567890123', '8234567890123')).toBe('ok');
    expect(run('/settings/users/aB3xY', 'aB3xY')).toBe('ok');
  });
});

describe('error replies', () => {
  const send = (status: number, error: string) => {
    const res = reply();
    safeErrors({ method: 'GET', baseUrl: '/api', path: '/x' } as any, res, () => undefined);
    res.status(status).json({ error });
    return [res.statusCode, res.body.error];
  };

  it('keeps database messages out of the reply', () => {
    const [status, error] = send(500, "Invalid `prisma.order.findMany()` invocation:\nCan't reach database server at `db:5432`");
    expect(status).toBe(500);
    expect(error).not.toMatch(/prisma|5432/);
  });

  it('turns a missing record into 404 and leaves other messages as they are', () => {
    expect(send(500, 'Order #99 not found')).toEqual([404, 'Order #99 not found']);
    expect(send(500, 'Invalid `prisma.order.update()` invocation: Record to update not found.')).toEqual([404, 'Record not found']);
    expect(send(500, 'Delhivery did not answer')).toEqual([500, 'Delhivery did not answer']);
    expect(send(400, 'Amount is required')).toEqual([400, 'Amount is required']);
  });
});

describe('status filters', () => {
  it('refuses a status the database does not have', async () => {
    expect((await get(registerOrdersCoreRoutes, '/orders', { status: 'zzz' })).statusCode).toBe(400);
    expect((await get(registerOrdersCoreRoutes, '/orders', { statuses: 'NEW,zzz' })).statusCode).toBe(400);
    expect((await get(registerOrdersCoreRoutes, '/orders/count', { status: 'zzz' })).statusCode).toBe(400);
    expect((await get(registerReturnsPaymentsRoutes, '/returns', { status: 'zzz' })).statusCode).toBe(400);

    prismaMock.order.count.mockResolvedValue(3);
    expect((await get(registerOrdersCoreRoutes, '/orders/count', { status: 'NEW' })).body).toEqual({ count: 3 });
  });
});

describe('re-uploading a settlement file', () => {
  it('is not blocked by unreadable earlier uploads or by a blank reference', async () => {
    prismaMock.reconciliationImport.findFirst.mockResolvedValue(null);
    const layer = (accountsRouter as any).stack.find((l: any) => l.route?.path === '/import');
    const res = reply();
    await layer.route.stack.at(-1).handle({
      body: { kind: 'DELHIVERY_REMITTANCE', fileName: 'remit.csv', contentBase64: Buffer.from('%PDF').toString('base64'), defaults: { remittanceRef: '   ' } },
    }, res);
    const searches = prismaMock.reconciliationImport.findFirst.mock.calls.map(([query]) => query.where);
    expect(searches).toEqual([{ rowCount: { gt: 0 }, fileName: 'remit.csv' }]);
  });
});
