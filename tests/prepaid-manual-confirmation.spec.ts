import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  classifyOrderTab,
  hasConfirmedTag,
  isApprovedForDispatch,
  isOrderConfirmed,
  isPrepaidConfirmed,
  orderTagTokens,
} from '../src/modules/orders/order-tabs';
import { config } from '../src/config';

const { prismaStub, shopifyStub, trailStub, omsguruStub } = vi.hoisted(() => ({
  prismaStub: {
    order: {
      findUnique: vi.fn(),
      findMany: vi.fn(async () => []),
      upsert: vi.fn(),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    orderItem: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
    },
    shipment: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
    },
  },
  shopifyStub: {
    updateOrderTags: vi.fn(async () => undefined),
  },
  trailStub: {
    recordAccountTrailEvent: vi.fn(async () => ({ id: 1 })),
    presentAccountTrailEvent: vi.fn(async (e: any) => e),
    getOrderAccountTrail: vi.fn(async () => []),
    recordManualRefund: vi.fn(async () => ({})),
  },
  omsguruStub: {
    isEnabled: vi.fn(() => false),
    enqueue: vi.fn(),
    getLinkFromOrder: vi.fn(() => null),
  },
}));

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/accounts/account-trail.service', () => trailStub);
vi.mock('../src/modules/omsguru/omsguru-sync.service', () => ({
  default: omsguruStub,
  omsGuruSyncService: omsguruStub,
}));
vi.mock('axios', () => {
  const client = {
    interceptors: { request: { use: vi.fn() } },
    get: vi.fn(async () => ({ data: {} })),
    post: vi.fn(async () => ({ data: {} })),
    put: vi.fn(async () => ({ data: {} })),
  };
  return { default: { create: vi.fn(() => client) } };
});

function routeHandler(router: any, method: 'post', path: string) {
  const layer = (router.stack || []).find(
    (entry: any) => entry.route?.path === path && entry.route?.methods?.[method]
  );
  if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

describe('Manual PREPAID Order Confirmation & #CONFIRMED Tag', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaStub.order.updateMany.mockResolvedValue({ count: 1 });
    prismaStub.order.findMany.mockResolvedValue([]);
  });

  it('tokenizes #CONFIRMED cleanly and detects raw #CONFIRMED presence', () => {
    expect(orderTagTokens('GoKwik, Prepaid, #CONFIRMED')).toEqual(['gokwik', 'prepaid', 'confirmed']);
    expect(hasConfirmedTag('GoKwik, #CONFIRMED')).toBe(true);
    expect(hasConfirmedTag('GoKwik, Prepaid')).toBe(false);
    expect(hasConfirmedTag('COD_CONFIRMED')).toBe(false);
  });

  it('automatically moves paid Prepaid orders to Dispatch while holding unpaid pending Prepaid until confirmed', () => {
    const paidPrepaid = {
      status: 'NEW',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      paymentGateway: 'Gokwik UPI',
      tags: 'GoKwik, PREPAID-DISCOUNT, UPI',
      shipment: null,
    };

    expect(isPrepaidConfirmed(paidPrepaid)).toBe(true);
    expect(isOrderConfirmed(paidPrepaid)).toBe(true);
    expect(isApprovedForDispatch(paidPrepaid)).toBe(true);
    expect(classifyOrderTab(paidPrepaid)).toBe('dispatch');

    const pendingPrepaid = {
      ...paidPrepaid,
      financialStatus: 'pending',
    };

    expect(isPrepaidConfirmed(pendingPrepaid)).toBe(false);
    expect(isOrderConfirmed(pendingPrepaid)).toBe(false);
    expect(isApprovedForDispatch(pendingPrepaid)).toBe(false);
    expect(classifyOrderTab(pendingPrepaid)).toBe('new');

    const confirmedPendingPrepaid = {
      ...pendingPrepaid,
      status: 'DISPATCH_PENDING',
      tags: 'GoKwik, Prepaid, #CONFIRMED',
    };

    expect(isPrepaidConfirmed(confirmedPendingPrepaid)).toBe(true);
    expect(isOrderConfirmed(confirmedPendingPrepaid)).toBe(true);
    expect(isApprovedForDispatch(confirmedPendingPrepaid)).toBe(true);
    expect(classifyOrderTab(confirmedPendingPrepaid)).toBe('dispatch');
  });

  it('POST /api/orders/:id/confirm confirms a Prepaid order, writes #CONFIRMED on Shopify & DB, and logs trail event', async () => {
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;
    const tagSpy = vi.spyOn(shopifyService, 'updateOrderTags').mockResolvedValueOnce(undefined);

    const existingPrepaid = {
      id: 401,
      shopifyOrderId: '6200000000401',
      shopifyOrderName: '#26YOU7001',
      status: 'NEW',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      tags: 'GoKwik, Prepaid',
      shipment: null,
    };
    const updatedPrepaid = {
      ...existingPrepaid,
      status: 'DISPATCH_PENDING',
      tags: 'GoKwik, Prepaid, #CONFIRMED',
    };

    prismaStub.order.findUnique
      .mockResolvedValueOnce(existingPrepaid)
      .mockResolvedValueOnce(updatedPrepaid);

    const apiRouter = (await import('../src/routes/api')).default;
    const handler = routeHandler(apiRouter, 'post', '/orders/:id/confirm');

    const res: any = {
      statusCode: 200,
      body: null as any,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    };

    await handler(
      { params: { id: '401' }, user: { uid: 'op-1', email: 'ops@youthnic.in', name: 'Pawan' } },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.tagAdded).toBe('#CONFIRMED');
    expect(res.body.tagsAdded).toEqual(['#CONFIRMED', '#DISPATCH_THIS']);
    expect(tagSpy).toHaveBeenCalledWith('6200000000401', ['GoKwik', 'Prepaid', '#CONFIRMED', '#DISPATCH_THIS']);
    expect(prismaStub.order.updateMany).toHaveBeenCalledWith({
      where: { id: 401, status: 'NEW', tags: 'GoKwik, Prepaid' },
      data: { tags: 'GoKwik, Prepaid, #CONFIRMED, #DISPATCH_THIS', status: 'DISPATCH_PENDING' },
    });
    expect(trailStub.recordAccountTrailEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 401,
        eventType: 'PREPAID_APPROVED',
        externalReference: '#CONFIRMED',
      })
    );
    expect(omsguruStub.enqueue).toHaveBeenCalledWith(401, 'ready_to_dispatch');
  });

  it('POST /api/orders/:id/confirm-cod works for COD orders too and adds both #CONFIRMED and COD_CONFIRMED', async () => {
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;
    const tagSpy = vi.spyOn(shopifyService, 'updateOrderTags').mockResolvedValueOnce(undefined);

    const existingCod = {
      id: 402,
      shopifyOrderId: '6200000000402',
      shopifyOrderName: '#26YOU7002',
      status: 'NEW',
      paymentMethod: 'COD',
      financialStatus: 'pending',
      tags: 'COD',
      shipment: null,
    };

    prismaStub.order.findUnique
      .mockResolvedValueOnce(existingCod)
      .mockResolvedValueOnce({ ...existingCod, status: 'DISPATCH_PENDING', tags: 'COD, #CONFIRMED, COD_CONFIRMED, Confirmed' });

    const apiRouter = (await import('../src/routes/api')).default;
    const handler = routeHandler(apiRouter, 'post', '/orders/:id/confirm-cod');

    const res: any = {
      statusCode: 200,
      body: null as any,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    };

    await handler({ params: { id: '402' }, user: { uid: 'op-1', email: 'ops@youthnic.in' } }, res);

    expect(res.statusCode).toBe(200);
    expect(tagSpy).toHaveBeenCalledWith('6200000000402', ['COD', '#CONFIRMED', 'COD_CONFIRMED', 'Confirmed', '#DISPATCH_THIS']);
    expect(trailStub.recordAccountTrailEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 402,
        eventType: 'COD_APPROVED',
        externalReference: 'COD_CONFIRMED',
      })
    );
  });

  it('shopifyService.syncOrderToDb auto-moves paid Prepaid to DISPATCH_PENDING, holds unpaid pending Prepaid in NEW, and preserves #CONFIRMED across webhook refreshes', async () => {
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;
    const after = new Date(config.shopify.syncStartDate.getTime() + 48 * 3600 * 1000).toISOString();

    prismaStub.order.findUnique.mockResolvedValueOnce(null);
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 500, shipment: null });

    await shopifyService.syncOrderToDb({
      id: 7100,
      name: '#26YOU7100',
      number: 7100,
      email: 'paid@example.com',
      created_at: after,
      updated_at: after,
      currency: 'INR',
      total_price: '1299.00',
      financial_status: 'paid',
      fulfillment_status: null,
      tags: 'GoKwik, PREPAID-DISCOUNT, UPI',
      source_name: 'web',
      payment_gateway_names: ['Gokwik UPI'],
      customer: { first_name: 'Asha', last_name: 'Patel', email: 'paid@example.com' },
      shipping_address: { address1: '10 Ring Rd', city: 'Surat', province: 'Gujarat', zip: '395002', country: 'India', phone: '9999999999' },
      line_items: [{ title: 'Linen Kurta', quantity: 1, price: '1299.00' }],
      fulfillments: [],
    } as any);

    expect(prismaStub.order.upsert.mock.calls[0][0].create.status).toBe('DISPATCH_PENDING');
    expect(prismaStub.order.upsert.mock.calls[0][0].create.tags).toBe('GoKwik, PREPAID-DISCOUNT, UPI, #DISPATCH_THIS');

    prismaStub.order.findUnique.mockResolvedValueOnce(null);
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 501, shipment: null });

    await shopifyService.syncOrderToDb({
      id: 7101,
      name: '#26YOU7101',
      number: 7101,
      email: 'prepaid@example.com',
      created_at: after,
      updated_at: after,
      currency: 'INR',
      total_price: '1299.00',
      financial_status: 'pending',
      fulfillment_status: null,
      tags: 'GoKwik, Prepaid',
      source_name: 'web',
      customer: { first_name: 'Asha', last_name: 'Patel', email: 'prepaid@example.com' },
      shipping_address: { address1: '10 Ring Rd', city: 'Surat', province: 'Gujarat', zip: '395002', country: 'India', phone: '9999999999' },
      line_items: [{ title: 'Linen Kurta', quantity: 1, price: '1299.00' }],
      fulfillments: [],
    } as any);

    expect(prismaStub.order.upsert.mock.calls[1][0].create.status).toBe('NEW');

    // Out-of-order Shopify webhook without #CONFIRMED arrives after manual confirmation in OMS
    prismaStub.order.findUnique.mockResolvedValueOnce({
      dispatchedAt: null,
      status: 'DISPATCH_PENDING',
      tags: 'GoKwik, Prepaid, #CONFIRMED',
      shopifyUpdatedAt: new Date(new Date(after).getTime() - 1000),
      shipment: null,
    });
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 501, shipment: null });

    await shopifyService.syncOrderToDb({
      id: 7101,
      name: '#26YOU7101',
      number: 7101,
      email: 'prepaid@example.com',
      created_at: after,
      updated_at: after,
      currency: 'INR',
      total_price: '1299.00',
      financial_status: 'pending',
      fulfillment_status: null,
      tags: 'GoKwik, Prepaid',
      source_name: 'web',
      customer: { first_name: 'Asha', last_name: 'Patel', email: 'prepaid@example.com' },
      shipping_address: { address1: '10 Ring Rd', city: 'Surat', province: 'Gujarat', zip: '395002', country: 'India', phone: '9999999999' },
      line_items: [{ title: 'Linen Kurta', quantity: 1, price: '1299.00' }],
      fulfillments: [],
    } as any);

    const preservedWrite = prismaStub.order.upsert.mock.calls[2][0].update;
    expect(preservedWrite.tags).toContain('#CONFIRMED');
    expect(preservedWrite.status).toBe('DISPATCH_PENDING');

    // Intentional tag removal (>15 min after local update) must NOT resurrect #CONFIRMED
    const muchLater = new Date(new Date(after).getTime() + 60 * 60 * 1000).toISOString();
    prismaStub.order.findUnique.mockResolvedValueOnce({
      dispatchedAt: null,
      status: 'DISPATCH_PENDING',
      tags: 'GoKwik, Prepaid, #CONFIRMED',
      updatedAt: new Date(after),
      shopifyUpdatedAt: new Date(after),
      shipment: null,
    });
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 501, shipment: null });

    await shopifyService.syncOrderToDb({
      id: 7101,
      name: '#26YOU7101',
      number: 7101,
      email: 'prepaid@example.com',
      created_at: after,
      updated_at: muchLater,
      currency: 'INR',
      total_price: '1299.00',
      financial_status: 'pending',
      fulfillment_status: null,
      tags: 'GoKwik, Prepaid',
      source_name: 'web',
      customer: { first_name: 'Asha', last_name: 'Patel', email: 'prepaid@example.com' },
      shipping_address: { address1: '10 Ring Rd', city: 'Surat', province: 'Gujarat', zip: '395002', country: 'India', phone: '9999999999' },
      line_items: [{ title: 'Linen Kurta', quantity: 1, price: '1299.00' }],
      fulfillments: [],
    } as any);

    const removedWrite = prismaStub.order.upsert.mock.calls[3][0].update;
    expect(removedWrite.tags).not.toContain('#CONFIRMED');
    expect(removedWrite.status).toBe('NEW');
  });
});
