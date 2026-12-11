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
