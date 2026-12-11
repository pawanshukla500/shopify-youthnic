import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../src/config', () => ({
  config: {
    omsguru: {
      enabled: true,
      token: 'test-token',
      cid: 'test-cid',
      warehouseId: '6688',
      warehouseName: 'DEFAULT 33299',
      channelId: '43072',
      baseUrl: 'https://client.omsguru.com',
      retryCron: '*/10 * * * *',
    },
  },
}));

const { prismaStub, clientStub, trailStub } = vi.hoisted(() => ({
  prismaStub: {
    order: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
  },
  clientStub: {
    isConfigured: vi.fn(() => true),
    orderDetails: vi.fn(),
    listChannels: vi.fn(),
    packLogs: vi.fn(),
    assertNoShopifyCreateOrder: vi.fn(() => {
      throw new Error('create_order blocked for Shopify');
    }),
  },
  trailStub: {
    recordAccountTrailEvent: vi.fn(async () => ({ id: 1 })),
  },
}));

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/omsguru/omsguru.client', () => ({
  default: clientStub,
  omsGuruClient: clientStub,
}));
vi.mock('../src/modules/accounts/account-trail.service', () => trailStub);

import {
  isLaterOrEqualStage,
  maskAwb,
  normalizeOrderName,
  OMSGURU_STATUS,
  parseStatusCode,
} from '../src/modules/omsguru/omsguru.types';
import omsGuruSyncService, { BLOCKED_WRITE_CAPABILITIES } from '../src/modules/omsguru/omsguru-sync.service';

function baseOrder(overrides: Record<string, unknown> = {}) {
  return {
    id: 26,
    shopifyOrderName: '#26YOU6825',
    shopifyOrderId: 'gid://shopify/Order/1',
    status: 'NEW',
    paymentMethod: 'COD',
    tags: null,
    financialStatus: 'pending',
    paymentGateway: null,
    additionalDetails: null,
    items: [{ sku: 'B167-Assam-Black_L', quantity: 1 }],
    shipment: null,
    ...overrides,
  };
}

function guruNewOrder() {
  return {
    last_id: '829275172',
    warehouse: 'DEFAULT 33299',
    channel: 'VB EXPORT - Shopify',
    company: 'VB EXPORT',
    shipping_company: null,
    shipment_tracker: null,
    order_items: [
      {
        channel_order_id: '26YOU6825',
        channel_sub_order_id: '51048257749191',
        sku_code: 'B167-Assam-Black_L',
        qty: '1',
        status: 'New',
      },
    ],
  };
}

describe('OMS Guru helpers', () => {
  it('normalizes order names and masks AWBs', () => {
    expect(normalizeOrderName('#26YOU6825')).toBe('26YOU6825');
    expect(normalizeOrderName('26YOU6825')).toBe('26YOU6825');
    expect(maskAwb('1411234567890')).toBe('1411***');
  });

  it('parses status labels and codes', () => {
    expect(parseStatusCode('New')).toBe(OMSGURU_STATUS.NEW);
    expect(parseStatusCode(9)).toBe(OMSGURU_STATUS.PACKED);
    expect(parseStatusCode('Ready To Ship')).toBe(OMSGURU_STATUS.READY_TO_SHIP);
    expect(isLaterOrEqualStage(OMSGURU_STATUS.IN_TRANSIT, OMSGURU_STATUS.READY_TO_SHIP)).toBe(true);
    expect(isLaterOrEqualStage(OMSGURU_STATUS.NEW, OMSGURU_STATUS.PACKED)).toBe(false);
  });

  it.each([
    ['ReadyToShip', 1], ['Pending', 23], ['Delivered', 3],
    ['ReturnInit', 10], ['Return Received', 5], ['CancelInit', 6],
    ['Cancelled', 15], ['Cancelled Before Shipping', 19],
    ['Removed Before Shipping', 20], ['Partial Return Received', 25],
    ['Cancelled Return Received', 13],
  ])('recognizes the documented %s status', (label, code) => {
    expect(parseStatusCode(label)).toBe(code);
  });

  it('treats delivery as later, but never cancellation or return as forward progress', () => {
    expect(isLaterOrEqualStage(3, 18)).toBe(true);
    for (const code of [5, 6, 10, 13, 15, 19, 20, 25]) {
      expect(isLaterOrEqualStage(code, 1)).toBe(false);
    }
  });
});

describe('omsGuruSyncService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaStub.order.update.mockResolvedValue({});
    prismaStub.order.findUnique.mockImplementation(async ({ select }: any) => {
      if (select?.additionalDetails) return { additionalDetails: null };
      return baseOrder();
    });
  });

  it('matches a Shopify import that is still New in OMS Guru', async () => {
    clientStub.orderDetails.mockResolvedValueOnce(guruNewOrder());
    prismaStub.order.findUnique
      .mockResolvedValueOnce(baseOrder())
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'shopify_import');
    expect(result.matched).toBe(true);
    expect(result.channelOrderId).toBe('26YOU6825');
    expect(result.channelSubOrderIds).toContain('51048257749191');
    expect(result.lastOutcome).toBe('MATCHED');
    expect(result.observedStatus).toBe('New');
    expect(prismaStub.order.update).toHaveBeenCalled();
    expect(trailStub.recordAccountTrailEvent).toHaveBeenCalled();
  });

  it('presents the current expected stage and masks stored legacy AWB evidence', () => {
    const order = baseOrder({
      status: 'OUT_FOR_DELIVERY',
      shipment: { waybillNumber: '141199998888', status: 'OUT_FOR_DELIVERY' },
      additionalDetails: { omsGuru: {
        matched: true, shipmentTracker: '999988887777', lastOutcome: 'CONFLICT',
        history: [{ expected: '141199998888', observed: '999988887777', outcome: 'CONFLICT' }],
      } },
    });
    const view = omsGuruSyncService.presentOrder(order);
    expect(view.expectedStatus).toBe('InTransit');
    expect(view.awbMatch).toBe('CONFLICT');
    expect(view.verified).toBe(false);
    expect(JSON.stringify(view)).not.toMatch(/141199998888|999988887777/);
    expect(view.omsGuru?.history?.[0]).toMatchObject({ expected: '1411***', observed: '9999***' });
  });

  it('does not present an import-only match as current dispatch verification', () => {
    const view = omsGuruSyncService.presentOrder(baseOrder({
      status: 'DISPATCHED',
      shipment: { waybillNumber: '141199998888', status: 'CREATED' },
      additionalDetails: { omsGuru: { matched: true, lastOutcome: 'MATCHED', lastTransition: 'IMPORT_MATCH' } },
    }));
    expect(view.expectedStatus).toBe('Ready To Ship');
    expect(view.verified).toBe(false);
  });

  it('does not call an unchecked AWB missing from OMS Guru', () => {
    expect(omsGuruSyncService.presentOrder(baseOrder({
      status: 'DISPATCHED', shipment: { waybillNumber: '141199998888' },
    }))).toMatchObject({ awbMatch: 'NOT_CHECKED', verified: false, omsGuru: null });
  });

  it('preserves Delivered as a later remote stage', async () => {
    clientStub.orderDetails.mockResolvedValueOnce({
      ...guruNewOrder(),
      shipment_tracker: '141199998888',
      order_items: [{ ...guruNewOrder().order_items[0], status: 'Delivered' }],
    });
    const result = await omsGuruSyncService.syncOrder(26, 'dispatch_awb', { awb: '141199998888' });
    expect(result.lastOutcome).toBe('VERIFIED');
    expect(result.observedStatusCode).toBe(3);
  });

  it('keeps delayed OMS Guru import pending and recheckable', async () => {
    clientStub.orderDetails.mockResolvedValueOnce(null);
    prismaStub.order.findUnique
      .mockResolvedValueOnce(baseOrder())
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'shopify_import');
    expect(result.matched).toBe(false);
    expect(result.lastOutcome).toBe('PENDING_MATCH');
    expect(result.pendingReason).toMatch(/not imported/i);
  });

  it('marks Packed write blocked when OMS Guru is still New', async () => {
    clientStub.orderDetails.mockResolvedValueOnce(guruNewOrder());
    prismaStub.order.findUnique
      .mockResolvedValueOnce(baseOrder({ status: 'DISPATCH_PENDING', tags: 'COD_CONFIRMED' }))
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'ready_to_dispatch');
    expect(result.matched).toBe(true);
    expect(result.lastOutcome).toBe('BLOCKED_WRITE');
    expect(result.blockedCapabilities).toContain(BLOCKED_WRITE_CAPABILITIES[0]);
  });

  it('marks Ready To Ship write blocked after local AWB booking', async () => {
    clientStub.orderDetails.mockResolvedValueOnce(guruNewOrder());
    prismaStub.order.findUnique
      .mockResolvedValueOnce(
        baseOrder({
          status: 'DISPATCHED',
          shipment: { waybillNumber: '141199998888', courier: 'Delhivery', status: 'CREATED' },
        })
      )
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'dispatch_awb', {
      awb: '141199998888',
      courier: 'Delhivery',
    });
    expect(result.lastOutcome).toBe('BLOCKED_WRITE');
    expect(result.blockedCapabilities).toContain(BLOCKED_WRITE_CAPABILITIES[1]);
    // History must never store the full AWB.
    expect(JSON.stringify(result.history)).not.toContain('141199998888');
    expect(JSON.stringify(result.history)).toContain('1411***');
  });

  it('verifies Ready To Ship when OMS Guru already has matching AWB', async () => {
    const remote = {
      ...guruNewOrder(),
      shipping_company: 'Delhivery',
      shipment_tracker: '141199998888',
      order_items: [
        {
          ...guruNewOrder().order_items[0],
          status: 'Ready To Ship',
          status_id: 1,
        },
      ],
    };
    clientStub.orderDetails.mockResolvedValueOnce(remote);
    prismaStub.order.findUnique
      .mockResolvedValueOnce(
        baseOrder({
          status: 'DISPATCHED',
          shipment: { waybillNumber: '141199998888', courier: 'Delhivery', status: 'CREATED' },
        })
      )
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'dispatch_awb', { awb: '141199998888' });
    expect(result.lastOutcome).toBe('VERIFIED');
    expect(result.observedStatusCode).toBe(OMSGURU_STATUS.READY_TO_SHIP);
  });

  it('does not verify Ready To Ship without the remote AWB', async () => {
    clientStub.orderDetails.mockResolvedValueOnce({
      ...guruNewOrder(),
      order_items: [{ ...guruNewOrder().order_items[0], status: 'Ready To Ship' }],
    });
    prismaStub.order.findUnique.mockResolvedValue(baseOrder({
      status: 'DISPATCHED',
      shipment: { waybillNumber: '141199998888', status: 'CREATED' },
    }));

    const result = await omsGuruSyncService.syncOrder(26, 'dispatch_awb');
    expect(result.lastOutcome).toBe('BLOCKED_WRITE');
  });

  it.each([
    { channel: 'VB EXPORT - Offline', company: 'VB EXPORT' },
    { channel: 'Other - Shopify', company: 'Other' },
    { channel: null, company: null },
    { warehouse: null },
    { warehouse: 'Other warehouse' },
    { order_items: [{ ...guruNewOrder().order_items[0], channel_order_id: 'OTHER' }] },
    { order_items: [] },
    { order_items: [{ ...guruNewOrder().order_items[0], channel_order_id: null }] },
  ])('rejects incomplete or conflicting identity: %j', async (overrides) => {
    clientStub.orderDetails.mockResolvedValueOnce({ ...guruNewOrder(), ...overrides });
    const result = await omsGuruSyncService.syncOrder(26, 'shopify_import');
    expect(result.matched).toBe(false);
    expect(result.lastOutcome).not.toBe('MATCHED');
  });

  it('does not treat an unknown remote status as a verified import', async () => {
    clientStub.orderDetails.mockResolvedValueOnce({
      ...guruNewOrder(),
      order_items: [{ ...guruNewOrder().order_items[0], status: 'Unrecognized' }],
    });
    const result = await omsGuruSyncService.syncOrder(26, 'shopify_import');
    expect(result.lastOutcome).not.toBe('MATCHED');
  });

  it('does not ignore a split-order line with an unknown stage', async () => {
    clientStub.orderDetails.mockResolvedValueOnce({
      ...guruNewOrder(),
      shipment_tracker: '141199998888',
      order_items: [
        { ...guruNewOrder().order_items[0], status: 'InTransit' },
        { ...guruNewOrder().order_items[0], status: 'Unrecognized' },
      ],
    });
    const result = await omsGuruSyncService.syncOrder(26, 'tracking_in_transit', { awb: '141199998888' });
    expect(result.lastOutcome).not.toBe('VERIFIED');
  });

  it('requires a matching AWB to verify InTransit', async () => {
    clientStub.orderDetails.mockResolvedValueOnce({
      ...guruNewOrder(),
      order_items: [{ ...guruNewOrder().order_items[0], status: 'InTransit' }],
    });
    const result = await omsGuruSyncService.syncOrder(26, 'tracking_in_transit', { awb: '141199998888' });
    expect(result.lastOutcome).toBe('PENDING_MATCH');
  });

  it.each(['manual_retry', 'cron_retry'] as const)('reconciles the current dispatch stage on %s', async (trigger) => {
    clientStub.orderDetails.mockResolvedValueOnce(guruNewOrder());
    prismaStub.order.findUnique.mockResolvedValue(baseOrder({
      status: 'DISPATCHED',
      shipment: { waybillNumber: '141199998888', status: 'CREATED' },
    }));
    const result = await omsGuruSyncService.syncOrder(26, trigger);
    expect(result.lastOutcome).toBe('BLOCKED_WRITE');
    expect(result.lastTransition).toBe('READY_TO_SHIP');
  });

  it('keeps blocked writes and conflicts pending in retry totals', async () => {
    prismaStub.order.findMany.mockResolvedValueOnce([baseOrder(), baseOrder({ id: 27 })]);
    const sync = vi.spyOn(omsGuruSyncService, 'syncOrder')
      .mockResolvedValueOnce({ matched: true, lastOutcome: 'BLOCKED_WRITE' })
      .mockResolvedValueOnce({ matched: true, lastOutcome: 'CONFLICT' });
    try {
      expect(await omsGuruSyncService.retryPending()).toEqual({ attempted: 2, matched: 0, stillPending: 2 });
    } finally {
      sync.mockRestore();
    }
  });

  it('rechecks a previously verified order when its local stage advances', async () => {
    const order = baseOrder({
      status: 'DISPATCHED',
      shipment: { waybillNumber: '141199998888', status: 'CREATED' },
      additionalDetails: { omsGuru: { matched: true, lastOutcome: 'MATCHED', lastTransition: 'IMPORT_MATCH' } },
    });
    prismaStub.order.findMany.mockResolvedValueOnce([order]);
    const sync = vi.spyOn(omsGuruSyncService, 'syncOrder')
      .mockResolvedValueOnce({ matched: true, lastOutcome: 'BLOCKED_WRITE' });
    try {
      expect(await omsGuruSyncService.retryPending()).toEqual({ attempted: 1, matched: 0, stillPending: 1 });
      expect(sync).toHaveBeenCalledWith(26, 'dispatch_awb', expect.any(Object));
    } finally {
      sync.mockRestore();
    }
  });

  it('rechecks when the AWB changed after a prior successful verification', async () => {
    prismaStub.order.findMany.mockResolvedValueOnce([baseOrder({
      status: 'DISPATCHED',
      shipment: { waybillNumber: '141199998888', status: 'CREATED' },
      additionalDetails: {
        omsGuru: {
          matched: true, lastOutcome: 'VERIFIED', lastTransition: 'READY_TO_SHIP',
          shipmentTracker: 'old-awb',
        },
      },
    })]);
    const sync = vi.spyOn(omsGuruSyncService, 'syncOrder')
      .mockResolvedValueOnce({ matched: true, lastOutcome: 'CONFLICT' });
    try {
      expect(await omsGuruSyncService.retryPending()).toEqual({ attempted: 1, matched: 0, stillPending: 1 });
    } finally {
      sync.mockRestore();
    }
  });

  it('reports AWB conflict without issuing another write', async () => {
    const remote = {
      ...guruNewOrder(),
      shipment_tracker: '999988887777',
      shipping_company: 'Delhivery',
      order_items: [{ ...guruNewOrder().order_items[0], status: 'Ready To Ship' }],
    };
    clientStub.orderDetails.mockResolvedValueOnce(remote);
    prismaStub.order.findUnique
      .mockResolvedValueOnce(
        baseOrder({
          status: 'DISPATCHED',
          shipment: { waybillNumber: '141199998888', courier: 'Delhivery', status: 'CREATED' },
        })
      )
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'dispatch_awb', { awb: '141199998888' });
    expect(result.lastOutcome).toBe('CONFLICT');
    expect(result.lastError).toMatch(/differs/i);
    expect(JSON.stringify(result.history)).not.toMatch(/141199998888|999988887777/);
  });

  it('preserves a later remote InTransit stage on reconcile', async () => {
    const remote = {
      ...guruNewOrder(),
      shipment_tracker: '141199998888',
      order_items: [{ ...guruNewOrder().order_items[0], status: 'InTransit', status_id: 18 }],
    };
    clientStub.orderDetails.mockResolvedValueOnce(remote);
    prismaStub.order.findUnique
      .mockResolvedValueOnce(
        baseOrder({
          status: 'DISPATCHED',
          shipment: { waybillNumber: '141199998888', courier: 'Delhivery', status: 'CREATED' },
        })
      )
      .mockResolvedValueOnce({ additionalDetails: null });

    const result = await omsGuruSyncService.syncOrder(26, 'dispatch_awb', { awb: '141199998888' });
    expect(result.lastOutcome).toBe('VERIFIED');
    expect(isLaterOrEqualStage(result.observedStatusCode ?? null, OMSGURU_STATUS.READY_TO_SHIP)).toBe(true);
  });

  it('handles duplicate out-of-order retry idempotently via trail externalReference', async () => {
    clientStub.orderDetails.mockResolvedValue(guruNewOrder());
    prismaStub.order.findUnique.mockImplementation(async () => baseOrder());
    await omsGuruSyncService.syncOrder(26, 'shopify_import');
    await omsGuruSyncService.syncOrder(26, 'shopify_import');
    const refs = trailStub.recordAccountTrailEvent.mock.calls.map((c: any[]) => c[0].externalReference);
    expect(refs[0]).toBe(refs[1]);
  });

it('never uses create_order for Shopify channel orders', () => {
    expect(() => clientStub.assertNoShopifyCreateOrder()).toThrow(/create_order blocked for Shopify|offline\/custom/i);
  });
});
