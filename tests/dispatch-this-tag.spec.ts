import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DISPATCH_THIS_TAG,
  appendOrderTagString,
  classifyOrderTab,
  hasDispatchThisTag,
  isApprovedForDispatch,
  isConfirmationTagToken,
} from '../src/modules/orders/order-tabs';
import { config } from '../src/config';

const { prismaStub, trailStub, omsguruStub } = vi.hoisted(() => {
  const stub: any = {
    order: {
      findUnique: vi.fn(),
      findMany: vi.fn(async () => []),
      update: vi.fn(async (args: any) => ({ id: args?.where?.id, ...args?.data })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      upsert: vi.fn(async () => ({ id: 501, shipment: null })),
    },
    orderItem: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
    },
    shipment: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
    },
    $transaction: vi.fn(async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(stub))),
  };
  return {
    prismaStub: stub,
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
  };
});

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/accounts/account-trail.service', () => trailStub);
vi.mock('../src/modules/omsguru/omsguru-sync.service', () => ({
  default: omsguruStub,
  omsGuruSyncService: omsguruStub,
}));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({
  default: {
    cancelShipment: vi.fn(async () => true),
  },
}));
vi.mock('../src/modules/orders/order-activity.service', () => ({
  addStaffNote: vi.fn(async () => undefined),
  getOrderActivity: vi.fn(async () => []),
  recordOrderAction: vi.fn(async () => undefined),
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
  const layer = (router.stack || []).find((entry: any) => {
    const p = entry.route?.path;
    const matches = Array.isArray(p) ? p.includes(path) : p === path;
    return matches && entry.route?.methods?.[method];
  });
  if (!layer) throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}

describe('Ready to Dispatch #DISPATCH_THIS Tag Lifecycle & Backfill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaStub.order.findMany.mockResolvedValue([]);
    prismaStub.order.updateMany.mockResolvedValue({ count: 1 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recognizes #DISPATCH_THIS variants, preserves across webhook checks, and treats as dispatch-approved', () => {
    expect(hasDispatchThisTag('COD, #DISPATCH_THIS')).toBe(true);
    expect(hasDispatchThisTag('GoKwik, dispatch_this')).toBe(true);
    expect(hasDispatchThisTag('GoKwik, #DISPATCH THIS')).toBe(true);
    expect(hasDispatchThisTag('#DISPATCH_THIS_OLD')).toBe(false);
    expect(hasDispatchThisTag('GoKwik, #CONFIRMED')).toBe(false);
    expect(isConfirmationTagToken('#DISPATCH_THIS')).toBe(true);

    expect(appendOrderTagString('GoKwik, Prepaid', DISPATCH_THIS_TAG, '#dispatch_this')).toBe(
      'GoKwik, Prepaid, #DISPATCH_THIS'
    );
    expect(appendOrderTagString('dispatch_this', DISPATCH_THIS_TAG)).toBe('dispatch_this');
    expect(appendOrderTagString('#DISPATCH THIS', DISPATCH_THIS_TAG)).toBe('#DISPATCH THIS');

    const prepaidTagged = {
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      tags: 'Prepaid, #DISPATCH_THIS',
      shipment: null,
    };
    const codTagged = {
      status: 'DISPATCH_PENDING',
      paymentMethod: 'COD',
      financialStatus: 'pending',
      tags: 'COD, #DISPATCH_THIS',
      shipment: null,
    };
    const cancelledOverride = { ...codTagged, tags: 'COD, #DISPATCH_THIS, COD_CANCELLED' };

    expect(isApprovedForDispatch(prepaidTagged)).toBe(true);
    expect(isApprovedForDispatch(codTagged)).toBe(true);
    expect(classifyOrderTab(prepaidTagged)).toBe('dispatch');
    expect(classifyOrderTab(codTagged)).toBe('dispatch');
    expect(isApprovedForDispatch(cancelledOverride)).toBe(false);
    expect(classifyOrderTab(cancelledOverride)).toBe('cancel');
  });

  it('shopifyService.syncOrderToDb appends #DISPATCH_THIS and pushes to Shopify only for DISPATCH_PENDING orders', async () => {
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;
    const addTagSpy = vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValue({ success: true, tags: ['#DISPATCH_THIS'] });
    const after = new Date(config.shopify.syncStartDate.getTime() + 48 * 3600 * 1000).toISOString();

    // 1. Unconfirmed Prepaid stays NEW and must NOT receive #DISPATCH_THIS
    prismaStub.order.findUnique.mockResolvedValueOnce(null);
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 501, shipment: null });
    await shopifyService.syncOrderToDb({
      id: 7201,
      name: '#26YOU7201',
      number: 7201,
      created_at: after,
      updated_at: after,
      currency: 'INR',
      total_price: '999.00',
      financial_status: 'paid',
      fulfillment_status: null,
      tags: 'Prepaid',
      source_name: 'web',
      customer: { first_name: 'Riya', last_name: 'Sen', email: 'riya@example.com' },
      shipping_address: { address1: '1 Main', city: 'Surat', province: 'Gujarat', zip: '395002', phone: '9999999999' },
      line_items: [{ title: 'Top', quantity: 1, price: '999.00' }],
      fulfillments: [],
    } as any);

    expect(prismaStub.order.upsert.mock.calls[0][0].create.tags).toBe('Prepaid');
    expect(addTagSpy).not.toHaveBeenCalled();

    // 2. Approved COD (COD_CONFIRMED -> DISPATCH_PENDING) gets #DISPATCH_THIS in DB + Shopify
    prismaStub.order.findUnique.mockResolvedValueOnce(null);
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 502, shipment: null });
    await shopifyService.syncOrderToDb({
      id: 7202,
      name: '#26YOU7202',
      number: 7202,
      created_at: after,
      updated_at: after,
      currency: 'INR',
      total_price: '1199.00',
      financial_status: 'pending',
      fulfillment_status: null,
      tags: 'COD, COD_CONFIRMED',
      source_name: 'web',
      customer: { first_name: 'Riya', last_name: 'Sen', email: 'riya@example.com' },
      shipping_address: { address1: '1 Main', city: 'Surat', province: 'Gujarat', zip: '395002', phone: '9999999999' },
      line_items: [{ title: 'Kurti', quantity: 1, price: '1199.00' }],
      fulfillments: [],
    } as any);

    expect(prismaStub.order.upsert.mock.calls[1][0].create.status).toBe('DISPATCH_PENDING');
    expect(prismaStub.order.upsert.mock.calls[1][0].create.tags).toBe('COD, COD_CONFIRMED, #DISPATCH_THIS');
    expect(addTagSpy).toHaveBeenCalledWith('7202', ['#DISPATCH_THIS']);

    // 3. Failed Shopify tag push leaves DB untagged so later sync / backfill can retry
    addTagSpy.mockResolvedValueOnce({ success: false, tags: [] });
    prismaStub.order.findUnique.mockResolvedValueOnce(null);
    prismaStub.order.upsert.mockResolvedValueOnce({ id: 503, shipment: null });
    await shopifyService.syncOrderToDb({
      id: 7203,
      name: '#26YOU7203',
      number: 7203,
      created_at: after,
      updated_at: after,
      currency: 'INR',
      total_price: '1299.00',
      financial_status: 'pending',
      fulfillment_status: null,
      tags: 'COD, COD_CONFIRMED',
      source_name: 'web',
      customer: { first_name: 'Riya', last_name: 'Sen', email: 'riya@example.com' },
      shipping_address: { address1: '1 Main', city: 'Surat', province: 'Gujarat', zip: '395002', phone: '9999999999' },
      line_items: [{ title: 'Kurti', quantity: 1, price: '1299.00' }],
      fulfillments: [],
    } as any);

    expect(prismaStub.order.upsert.mock.calls[2][0].create.status).toBe('DISPATCH_PENDING');
    expect(prismaStub.order.upsert.mock.calls[2][0].create.tags).toBe('COD, COD_CONFIRMED');
  });

  it('orderService.backfillDispatchThisTags tags existing Dispatch queue orders, skips ineligible/EX pushes, and avoids duplicates', async () => {
    const orderService = (await import('../src/modules/orders/order.service')).default;
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;
    const addTagSpy = vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValue({ success: true, tags: ['#DISPATCH_THIS'] });

    prismaStub.order.findMany.mockResolvedValueOnce([
      {
        id: 601,
        shopifyOrderId: '6200000000601',
        shopifyOrderName: '#26YOU7601',
        status: 'DISPATCH_PENDING',
        paymentMethod: 'Pre-paid',
        fulfillmentStatus: 'unfulfilled',
        tags: 'Prepaid, #CONFIRMED',
        shipment: null,
        returns: [],
      },
      {
        id: 602,
        shopifyOrderId: 'EX-602-1',
        shopifyOrderName: '#26YOU7602-EX-FWD',
        status: 'DISPATCH_PENDING',
        paymentMethod: 'EXCHANGE',
        financialStatus: 'paid',
        fulfillmentStatus: 'unfulfilled',
        tags: 'EXCHANGE_FORWARD, NeedsDispatch, #CONFIRMED',
        shipment: null,
        returns: [],
      },
      {
        id: 603,
        shopifyOrderId: '6200000000603',
        shopifyOrderName: '#26YOU7603',
        status: 'DISPATCH_PENDING',
        paymentMethod: 'COD',
        fulfillmentStatus: 'unfulfilled',
        tags: 'COD, #CONFIRMED, #DISPATCH_THIS',
        shipment: null,
        returns: [],
      },
    ]);

    const result = await orderService.backfillDispatchThisTags(250);

    expect(result).toEqual({ scanned: 3, updated: 2, shopifySynced: 1 });
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 601 },
      data: { tags: 'Prepaid, #CONFIRMED, #DISPATCH_THIS' },
    });
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 602 },
      data: { tags: 'EXCHANGE_FORWARD, NeedsDispatch, #CONFIRMED, #DISPATCH_THIS' },
    });
    expect(addTagSpy).toHaveBeenCalledTimes(1);
    expect(addTagSpy).toHaveBeenCalledWith('6200000000601', ['#DISPATCH_THIS']);
  });

  it('ensureDispatchThisTag skips open-return / non-dispatch resets, leaves DB untagged when Shopify push fails, and backfill filters before applying limit', async () => {
    const orderService = (await import('../src/modules/orders/order.service')).default;
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;

    const cancelledOrder = {
      id: 609,
      shopifyOrderId: '6200000000609',
      shopifyOrderName: '#26YOU7609',
      status: 'CANCELLED',
      paymentMethod: 'Pre-paid',
      financialStatus: 'refunded',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: null,
      returns: [],
    };
    expect(await orderService.ensureDispatchThisTag(cancelledOrder)).toEqual({
      updated: false,
      shopifySynced: false,
      tags: 'Prepaid, #CONFIRMED',
    });

    const withOpenReturn = {
      id: 610,
      shopifyOrderId: '6200000000610',
      shopifyOrderName: '#26YOU7610',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: null,
      returns: [{ status: 'REQUESTED', returnStatus: 'REQUESTED', isExchange: false }],
    };
    expect(await orderService.ensureDispatchThisTag(withOpenReturn)).toEqual({
      updated: false,
      shopifySynced: false,
      tags: 'Prepaid, #CONFIRMED',
    });

    const addTagSpy = vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValueOnce({ success: false, tags: [] });
    const eligibleOldestIneligibleFirst = {
      id: 611,
      shopifyOrderId: '6200000000611',
      shopifyOrderName: '#26YOU7611',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: null,
      returns: [],
    };
    expect(await orderService.ensureDispatchThisTag(eligibleOldestIneligibleFirst)).toEqual({
      updated: false,
      shopifySynced: false,
      tags: 'Prepaid, #CONFIRMED',
    });
    expect(prismaStub.order.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 611 } }));

    // Older ineligible order must not block newer eligible order when limit = 1, and concurrent DB tags stay preserved
    addTagSpy.mockResolvedValueOnce({ success: true, tags: ['#DISPATCH_THIS'] });
    prismaStub.order.findMany.mockResolvedValueOnce([
      withOpenReturn,
      eligibleOldestIneligibleFirst,
    ]);
    prismaStub.order.findUnique.mockResolvedValueOnce({ tags: 'Prepaid, #CONFIRMED, VIP_PRIORITY' });
    const bounded = await orderService.backfillDispatchThisTags(1);
    expect(bounded).toEqual({ scanned: 2, updated: 1, shopifySynced: 1 });
    expect(prismaStub.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 611 },
      data: { tags: 'Prepaid, #CONFIRMED, VIP_PRIORITY, #DISPATCH_THIS' },
    });
  });

  it('POST /api/orders/:id/confirm keeps DB free of #DISPATCH_THIS when Shopify push fails so backfill retries later', async () => {
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;
    vi.spyOn(shopifyService, 'updateOrderTags').mockRejectedValueOnce(new Error('Shopify 503'));
    prismaStub.order.findUnique
      .mockResolvedValueOnce({
        id: 750,
        shopifyOrderId: '6200000000750',
        shopifyOrderName: '#26YOU7750',
        status: 'NEW',
        paymentMethod: 'Pre-paid',
        financialStatus: 'paid',
        tags: 'GoKwik, Prepaid',
        shipment: null,
      })
      .mockResolvedValueOnce({
        id: 750,
        shopifyOrderId: '6200000000750',
        shopifyOrderName: '#26YOU7750',
        status: 'DISPATCH_PENDING',
        tags: 'GoKwik, Prepaid, #CONFIRMED',
      });

    const apiRouter = (await import('../src/routes/api')).default;
    const confirmHandler = routeHandler(apiRouter, 'post', '/orders/:id/confirm');
    const resConfirm: any = {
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
    await confirmHandler({ params: { id: '750' }, user: { uid: 'op-1' } }, resConfirm);
    expect(resConfirm.statusCode).toBe(200);
    expect(resConfirm.body.tagsAdded).toEqual(['#CONFIRMED']);
    expect(prismaStub.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { tags: 'GoKwik, Prepaid, #CONFIRMED', status: 'DISPATCH_PENDING' },
      })
    );
  });

  it('POST /api/orders/sync-dispatch-tags triggers backfill and POST /api/shipments/:waybill/cancel ensures #DISPATCH_THIS on reset', async () => {
    const orderService = (await import('../src/modules/orders/order.service')).default;
    const apiRouter = (await import('../src/routes/api')).default;

    const backfillSpy = vi.spyOn(orderService, 'backfillDispatchThisTags').mockResolvedValueOnce({
      scanned: 4,
      updated: 3,
      shopifySynced: 3,
    });
    const syncHandler = routeHandler(apiRouter, 'post', '/orders/sync-dispatch-tags');
    const resSync: any = {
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
    await syncHandler({ body: { limit: 100 } }, resSync);
    expect(backfillSpy).toHaveBeenCalledWith(100, { reconcileShopify: true });
    expect(resSync.body.success).toBe(true);
    expect(resSync.body.tag).toBe('#DISPATCH_THIS');
    expect(resSync.body.updated).toBe(3);

    prismaStub.shipment.findUnique.mockResolvedValueOnce({
      id: 91,
      orderId: 701,
      waybillNumber: '1411000000701',
      courier: 'Delhivery',
      status: 'CREATED',
      labelUrl: null,
    });
    prismaStub.order.findUnique.mockResolvedValueOnce({
      id: 701,
      shopifyOrderId: '6200000000701',
      shopifyOrderName: '#26YOU7701',
      status: 'DISPATCH_PENDING',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: { status: 'CANCELLED', waybillNumber: '1411000000701' },
    });
    const ensureSpy = vi.spyOn(orderService, 'ensureDispatchThisTag').mockResolvedValueOnce({
      updated: true,
      shopifySynced: true,
      tags: 'Prepaid, #CONFIRMED, #DISPATCH_THIS',
    });

    const cancelHandler = routeHandler(apiRouter, 'post', '/delhivery/shipment/:waybill/cancel');
    const resCancel: any = {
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
    await cancelHandler({ params: { waybill: '1411000000701' }, user: { uid: 'op-1' } }, resCancel);
    expect(resCancel.statusCode).toBe(200);
    expect(ensureSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 701, status: 'DISPATCH_PENDING' }));
  });

  it('ensureDispatchThisTag reconciles Shopify when DB already has #DISPATCH_THIS and skips DB write if tag re-read fails', async () => {
    const orderService = (await import('../src/modules/orders/order.service')).default;
    const shopifyService = (await import('../src/modules/shopify/shopify.service')).default;

    const addTagSpy = vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValue({
      success: true,
      tags: ['#DISPATCH_THIS'],
    });

    prismaStub.order.findUnique.mockResolvedValueOnce({ tags: 'Prepaid, #CONFIRMED, #DISPATCH_THIS' });
    const dbTaggedOrder = {
      id: 760,
      shopifyOrderId: '6200000000760',
      shopifyOrderName: '#26YOU7760',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED, #DISPATCH_THIS',
      shipment: null,
      returns: [],
    };
    const reconciled = await orderService.ensureDispatchThisTag(dbTaggedOrder);
    expect(addTagSpy).toHaveBeenCalledWith('6200000000760', ['#DISPATCH_THIS']);
    expect(reconciled).toEqual({
      updated: false,
      shopifySynced: true,
      tags: 'Prepaid, #CONFIRMED, #DISPATCH_THIS',
    });
    expect(prismaStub.order.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 760 } }));

    prismaStub.order.findUnique.mockRejectedValueOnce(new Error('DB connection lost'));
    const readFailedOrder = {
      id: 761,
      shopifyOrderId: '6200000000761',
      shopifyOrderName: '#26YOU7761',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: null,
      returns: [],
    };
    const deferred = await orderService.ensureDispatchThisTag(readFailedOrder);
    expect(deferred).toEqual({
      updated: false,
      shopifySynced: true,
      tags: 'Prepaid, #CONFIRMED',
    });
    expect(prismaStub.order.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 761 } }));

    // Re-read reveals the order was dispatched concurrently while Shopify push was in flight -> skip DB write
    prismaStub.order.findUnique.mockResolvedValueOnce({
      id: 762,
      status: 'DISPATCHED',
      fulfillmentStatus: 'fulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: { waybillNumber: 'AWB762', status: 'MANIFESTED' },
      returns: [],
    });
    const concurrentlyDispatched = {
      id: 762,
      shopifyOrderId: '6200000000762',
      shopifyOrderName: '#26YOU7762',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: null,
      returns: [],
    };
    const skippedDispatched = await orderService.ensureDispatchThisTag(concurrentlyDispatched);
    expect(skippedDispatched).toEqual({
      updated: false,
      shopifySynced: true,
      tags: 'Prepaid, #CONFIRMED',
    });
    expect(prismaStub.order.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 762 } }));

    // Manual backfill with { reconcileShopify: true } prioritizes untagged orders over DB-tagged rows and bounds attempts to limit
    const untaggedLaterOrder = {
      id: 763,
      shopifyOrderId: '6200000000763',
      shopifyOrderName: '#26YOU7763',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      financialStatus: 'paid',
      fulfillmentStatus: 'unfulfilled',
      tags: 'Prepaid, #CONFIRMED',
      shipment: null,
      returns: [],
    };
    prismaStub.order.findMany.mockResolvedValueOnce([dbTaggedOrder, untaggedLaterOrder]);
    prismaStub.order.findUnique.mockResolvedValueOnce({ ...untaggedLaterOrder });
    const prioritizedBatch = await orderService.backfillDispatchThisTags(1, { reconcileShopify: true });
    expect(prioritizedBatch).toEqual({ scanned: 2, updated: 1, shopifySynced: 1 });
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 763 },
      data: { tags: 'Prepaid, #CONFIRMED, #DISPATCH_THIS' },
    });

    // And when only DB-tagged orders remain, reconcileShopify pushes Shopify without rewriting Postgres
    prismaStub.order.findMany.mockResolvedValueOnce([dbTaggedOrder]);
    prismaStub.order.findUnique.mockResolvedValueOnce(dbTaggedOrder);
    const reconciledBatch = await orderService.backfillDispatchThisTags(10, { reconcileShopify: true });
    expect(reconciledBatch).toEqual({ scanned: 1, updated: 0, shopifySynced: 1 });
  });
});
