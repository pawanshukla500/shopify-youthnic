import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('axios', () => {
  const client = {
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    get: vi.fn(async () => ({ data: {} })),
    post: vi.fn(async () => ({ data: {} })),
    put: vi.fn(async () => ({ data: {} })),
  };
  return { default: { create: vi.fn(() => client), get: vi.fn(async () => ({ data: Buffer.from('') })) } };
});

const { delhiveryStub, notificationStub, trailStub, omsGuruClientStub } = vi.hoisted(() => ({
  delhiveryStub: {
    createShipment: vi.fn(),
    cancelShipment: vi.fn(async () => true),
    trackShipment: vi.fn(),
    fetchPackagesByRefIds: vi.fn(async () => []),
    mapTrackingToShipmentStatus: vi.fn((_type: string, desc: string) => {
      if (/delivered/i.test(desc)) return 'DELIVERED';
      if (/in transit|dispatched/i.test(desc)) return 'IN_TRANSIT';
      return 'CREATED';
    }),
  },
  notificationStub: {
    notifyOrderConfirmed: vi.fn(async () => undefined),
    notifyOutForDelivery: vi.fn(async () => undefined),
    notifyDelivered: vi.fn(async () => undefined),
    notifyNDR: vi.fn(async () => undefined),
    sendCustomMessage: vi.fn(async () => undefined),
  },
  trailStub: {
    recordAccountTrailEvent: vi.fn(async () => ({ id: 1 })),
  },
  omsGuruClientStub: {
    isConfigured: vi.fn(() => false),
    orderDetails: vi.fn(),
    listChannels: vi.fn(async () => []),
    packLogs: vi.fn(async () => []),
    assertNoShopifyCreateOrder: vi.fn(),
  },
}));

vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));
vi.mock('../src/modules/notifications/notification.service', () => ({ default: notificationStub }));
vi.mock('../src/modules/payments/payment.service', () => ({
  default: {
    verifyPayment: vi.fn(async () => undefined),
    isReadyForDispatch: vi.fn(async () => ({ ready: true, reason: 'Verified paid' })),
  },
}));
vi.mock('../src/modules/accounts/account-trail.service', () => trailStub);
vi.mock('../src/modules/omsguru/omsguru.client', () => ({
  default: omsGuruClientStub,
  omsGuruClient: omsGuruClientStub,
}));
vi.mock('../src/modules/email/resend.service', () => ({
  default: { sendEmail: vi.fn(async () => undefined) },
}));

const { prismaStub } = vi.hoisted(() => {
  const stub: any = {
    order: {
      findUnique: vi.fn(),
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
      upsert: vi.fn(),
    },
    orderItem: { findMany: vi.fn(async () => []), create: vi.fn(), update: vi.fn() },
    shipment: {
      findFirst: vi.fn(),
      findMany: vi.fn(async () => []),
      create: vi.fn(async (arg: any) => ({ id: 1, ...arg?.data })),
      update: vi.fn(async (arg: any) => ({ id: 1, ...arg?.data })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      upsert: vi.fn(async (arg: any) => ({ id: 1, ...arg?.create })),
    },
    return: { findMany: vi.fn(async () => []) },
    syncLog: { create: vi.fn(async () => ({ id: 1 })) },
    trackingLog: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: 1 })),
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    accountTrailEvent: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ id: 1 })) },
    emailLog: { findFirst: vi.fn(async () => null) },
    notification: { create: vi.fn(async () => ({ id: 1 })) },
    $transaction: vi.fn(async (fn: any) => fn(stub)),
    $queryRaw: vi.fn(async () => []),
  };
  return { prismaStub: stub };
});

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));

import { config } from '../src/config';
import orderService from '../src/modules/orders/order.service';
import shopifyService from '../src/modules/shopify/shopify.service';
import velocityService, {
  extractVelocityShipmentOrderIds,
  hasRealVelocityTrackingData,
} from '../src/modules/velocity/velocity.service';
import { velocityFinancialSyncService } from '../src/modules/velocity/velocity-financial-sync.service';
import trackingService from '../src/modules/tracking/tracking.service';
import omsGuruSyncService from '../src/modules/omsguru/omsguru-sync.service';

describe('Anywhere Order-ID Sync, Velocity Tracking Parity & OMS Guru Continuity', () => {
  const prevVelToken = config.velocity.apiToken;
  const prevGuruEnabled = config.omsguru.enabled;
  const prevGuruToken = config.omsguru.token;
  const prevGuruCid = config.omsguru.cid;

  beforeEach(() => {
    vi.clearAllMocks();
    (config.velocity as any).apiToken = '';
    (config.omsguru as any).enabled = false;
    (config.omsguru as any).token = '';
    (config.omsguru as any).cid = '';
    omsGuruClientStub.isConfigured.mockReturnValue(false);
    prismaStub.order.findMany.mockResolvedValue([]);
    prismaStub.order.updateMany.mockResolvedValue({ count: 1 });
    prismaStub.shipment.findMany.mockResolvedValue([]);
    prismaStub.shipment.updateMany.mockResolvedValue({ count: 1 });
    prismaStub.trackingLog.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    (config.velocity as any).apiToken = prevVelToken;
    (config.omsguru as any).enabled = prevGuruEnabled;
    (config.omsguru as any).token = prevGuruToken;
    (config.omsguru as any).cid = prevGuruCid;
    vi.restoreAllMocks();
  });

  it('extractVelocityShipmentOrderIds extracts all Velocity display/external/channel IDs uniquely', () => {
    const ids = extractVelocityShipmentOrderIds({
      order_id: '26YOU7001',
      external_id: '#26YOU7001',
      channel_order_id: '62000007001',
      reference_number: '7001',
      order: { display_id: '26YOU7001', reference_id: 'SUB-7001' },
    });
    expect(ids).toEqual(['26YOU7001', 'SUB-7001', '#26YOU7001', '62000007001', '7001']);
    expect(hasRealVelocityTrackingData({ awb: 'X', shipmentStatus: 'in_transit', currentStatus: 'in_transit', activities: [], raw: {} } as any)).toBe(false);
    expect(hasRealVelocityTrackingData({ awb: 'X', shipmentStatus: 'DELIVERED', currentStatus: 'DELIVERED', activities: [{ date: '2026-12-18', activity: 'Delivered' }], raw: { shipment_status: 'DELIVERED' } } as any)).toBe(true);
  });

  it('reconcilePendingChannelOrders matches Velocity external_id / OMS Guru subOrderIds, skips cancelled AWBs, and marks Shopify fulfilled', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    const order = {
      id: 301,
      shopifyOrderId: '6200000000301',
      shopifyOrderName: '#26YOU7010',
      shopifyOrderNumber: 7010,
      totalAmount: 1499,
      paymentMethod: 'Pre-paid',
      fulfillmentStatus: null,
      dispatchedAt: null,
      additionalDetails: {
        omsGuru: { lastId: '99887766', channelSubOrderIds: ['SUB-7010'] },
      },
    };
    prismaStub.order.findMany.mockResolvedValueOnce([order]);
    delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([]);
    vi.spyOn(velocityService, 'getShipmentsList').mockResolvedValueOnce({
      data: [
        {
          id: 'vel-cancelled',
          tracking_number: 'VEL_CANCELLED_1',
          external_id: '26YOU7010',
          status: 'CANCELLED',
        },
        {
          id: 'vel-live',
          tracking_number: 'SF701000001VE',
          external_id: 'SUB-7010',
          status: 'IN_TRANSIT',
          label_url: 'https://shazam.velocity.in/labels/SF701000001VE.pdf',
        },
      ],
    } as any);
    prismaStub.shipment.upsert.mockResolvedValueOnce({ id: 901, orderId: 301, waybillNumber: 'SF701000001VE' });
    vi.spyOn(shopifyService, 'fulfillOrderOnShopify').mockResolvedValueOnce({ success: true });
    vi.spyOn(velocityFinancialSyncService, 'syncSingleOrderVelocityDetails').mockResolvedValueOnce({
      success: true,
      orderId: 301,
      waybillNumber: 'SF701000001VE',
    } as any);

    const count = await orderService.reconcilePendingChannelOrders();

    expect(count).toBe(1);
    expect(prismaStub.shipment.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { orderId: 301 },
        create: expect.objectContaining({
          waybillNumber: 'SF701000001VE',
          courier: 'Velocity',
          labelUrl: 'https://shazam.velocity.in/labels/SF701000001VE.pdf',
        }),
      })
    );
    expect(shopifyService.fulfillOrderOnShopify).toHaveBeenCalledWith(
      '6200000000301',
      'SF701000001VE',
      'Velocity',
      'https://www.velocityshipping.in/track/SF701000001VE'
    );
    expect(prismaStub.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 301 },
        data: expect.objectContaining({ status: 'IN_TRANSIT' }),
      })
    );
    expect(prismaStub.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 301 },
        data: expect.objectContaining({ fulfillmentStatus: 'fulfilled' }),
      })
    );
    expect(velocityFinancialSyncService.syncSingleOrderVelocityDetails).toHaveBeenCalledWith(301);
  });

  it('dispatchOrder adopts an existing external Velocity AWB before Delhivery booking instead of double-booking', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    const orderRow = {
      id: 401,
      shopifyOrderId: '6200000000401',
      shopifyOrderName: '#26YOU7020',
      shopifyOrderNumber: 7020,
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      tags: 'GoKwik, #CONFIRMED',
      shopifyCreatedAt: new Date(config.shopify.syncStartDate.getTime() + 86_400_000),
      totalAmount: 1999,
      customerName: 'Asha Mehta',
      customerPhone: '9876543210',
      shippingAddress: { city: 'Surat', province: 'Gujarat', zip: '395006' },
      items: [{ id: 1, title: 'Kurti', sku: 'YN-7020', quantity: 1, price: 1999 }],
      shipment: null,
      additionalDetails: null,
    };
    prismaStub.order.findUnique.mockResolvedValue(orderRow);
    vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({ id: 6200000000401, fulfillments: [] } as any);
    vi.spyOn(velocityService, 'findShipmentForReconciliation').mockResolvedValueOnce({
      orderId: '26YOU7020',
      shipmentId: 'SH-7020',
      awbCode: 'VEL702000999',
      courierName: 'Velocity',
      labelUrl: 'https://shazam.velocity.in/labels/VEL702000999.pdf',
      status: 'CREATED',
    });
    const reconcileSpy = vi.spyOn(orderService, 'fetchAndReconcileOrderFulfillment').mockResolvedValueOnce({
      found: true,
      source: 'velocity',
      waybillNumber: 'VEL702000999',
      courier: 'Velocity',
      message: 'Synced existing Velocity AWB VEL702000999',
    });

    const result = await orderService.dispatchOrder(401, undefined, 'Delhivery');

    expect(delhiveryStub.createShipment).not.toHaveBeenCalled();
    expect(reconcileSpy).toHaveBeenCalledWith(401);
    expect(result).toEqual({ waybillNumber: 'VEL702000999', courier: 'Velocity' });
  });

  it('fetchAndReconcileOrderFulfillment Step 3 pushes an unfulfilled live local AWB to Shopify and sets fulfilled', async () => {
    prismaStub.order.findUnique.mockResolvedValueOnce({
      id: 402,
      shopifyOrderId: '6200000000402',
      shopifyOrderName: '#26YOU7030',
      shopifyOrderNumber: 7030,
      status: 'DISPATCHED',
      fulfillmentStatus: 'unfulfilled',
      dispatchedAt: new Date(),
      additionalDetails: null,
      shipment: {
        id: 88,
        waybillNumber: 'SF7030112233VE',
        courier: 'shipfastt',
        status: 'CREATED',
      },
    });
    vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({ id: 6200000000402, fulfillments: [] } as any);
    vi.spyOn(shopifyService, 'fulfillOrderOnShopify').mockResolvedValueOnce({ success: true });
    vi.spyOn(velocityFinancialSyncService, 'syncSingleOrderVelocityDetails').mockResolvedValueOnce({
      success: true,
      orderId: 402,
      waybillNumber: 'SF7030112233VE',
    } as any);

    const result = await orderService.fetchAndReconcileOrderFulfillment(402);

    expect(result.found).toBe(true);
    expect(result.waybillNumber).toBe('SF7030112233VE');
    expect(shopifyService.fulfillOrderOnShopify).toHaveBeenCalledWith(
      '6200000000402',
      'SF7030112233VE',
      'Velocity',
      'https://www.velocityshipping.in/track/SF7030112233VE'
    );
    expect(prismaStub.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 402 },
        data: expect.objectContaining({ fulfillmentStatus: 'fulfilled' }),
      })
    );
  });

  it('trackingService.syncAllTracking(true) polls Velocity & SF...VE shipments in bulk, skips synthetic fallback, and applies real DELIVERED scans', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    prismaStub.shipment.findMany
      .mockResolvedValueOnce([]) // Delhivery query
      .mockResolvedValueOnce([
        {
          id: 501,
          orderId: 601,
          waybillNumber: 'SF601000001VE',
          courier: 'shipfastt',
          paymentMode: 'COD',
          status: 'CREATED',
          codAmount: 1499,
          labelUrl: null,
          deliveredAt: null,
          ndrReason: null,
          ndrCount: 0,
          order: { id: 601, shopifyOrderName: '#26YOU601', paymentMethod: 'COD', status: 'DISPATCHED' },
        },
        {
          id: 502,
          orderId: 602,
          waybillNumber: 'VEL602000002',
          courier: 'Velocity',
          status: 'CREATED',
          labelUrl: null,
          deliveredAt: null,
          ndrReason: null,
          ndrCount: 0,
          order: { id: 602, shopifyOrderName: '#26YOU602', paymentMethod: 'Pre-paid', status: 'DISPATCHED' },
        },
      ]);

    const bulkSpy = vi.spyOn(velocityService, 'trackShipmentsBulk').mockResolvedValueOnce({
      SF601000001VE: {
        awb: 'SF601000001VE',
        shipmentStatus: 'DELIVERED',
        currentStatus: 'Delivered',
        statusCode: 'DL',
        destination: 'Surat Hub',
        activities: [{ date: '2026-12-18T08:00:00Z', activity: 'Delivered to customer', location: 'Surat' }],
        raw: { shipment_status: 'DELIVERED', label_url: 'https://shazam.velocity.in/labels/SF601.pdf' },
      } as any,
      VEL602000002: {
        awb: 'VEL602000002',
        shipmentStatus: 'in_transit',
        currentStatus: 'in_transit',
        activities: [],
        raw: {},
      } as any,
    });

    const updated = await trackingService.syncAllTracking(true);

    expect(bulkSpy).toHaveBeenCalledWith(['SF601000001VE', 'VEL602000002']);
    expect(updated).toBe(1);
    expect(prismaStub.shipment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 501, status: 'CREATED' }),
        data: expect.objectContaining({
          status: 'DELIVERED',
          codCollected: true,
        }),
      })
    );
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 501 },
        data: expect.objectContaining({
          courier: 'Velocity',
          labelUrl: 'https://shazam.velocity.in/labels/SF601.pdf',
        }),
      })
    );
    expect(prismaStub.shipment.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 502 },
        data: expect.objectContaining({ courier: 'Velocity' }),
      })
    );
    expect(prismaStub.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 601 },
        data: expect.objectContaining({ status: 'DELIVERED' }),
      })
    );
    expect(notificationStub.notifyDelivered).toHaveBeenCalledWith(
      expect.objectContaining({ id: 601 }),
      'SF601000001VE',
      'shipfastt'
    );
  });

  it('trackingService.syncShipmentTracking probes non-Delhivery AWBs on Velocity when configured', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    prismaStub.shipment.findFirst.mockResolvedValueOnce({
      id: 701,
      orderId: 702,
      waybillNumber: 'SF702999888VE',
      courier: 'Shadowfax',
      status: 'CREATED',
      labelUrl: null,
      deliveredAt: null,
      ndrReason: null,
      ndrCount: 0,
      order: { id: 702, shopifyOrderName: '#26YOU702', paymentMethod: 'Pre-paid', status: 'DISPATCHED' },
    });
    vi.spyOn(velocityService, 'trackShipment').mockResolvedValueOnce({
      awb: 'SF702999888VE',
      shipmentStatus: 'OUT_FOR_DELIVERY',
      currentStatus: 'Out For Delivery',
      statusCode: 'OFD',
      destination: 'Mumbai Hub',
      activities: [{ date: '2026-12-18T07:30:00Z', activity: 'Out for Delivery', location: 'Mumbai Hub' }],
      raw: { shipment_status: 'OUT_FOR_DELIVERY', label_url: 'https://shazam.velocity.in/labels/SF702.pdf' },
    } as any);

    const result = await trackingService.syncShipmentTracking('SF702999888VE');

    expect(result.tracking?.waybill).toBe('SF702999888VE');
    expect(result.tracking?.courier).toBe('Velocity');
    expect(delhiveryStub.trackShipment).not.toHaveBeenCalled();
    expect(notificationStub.notifyOutForDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ id: 702 }),
      'SF702999888VE',
      'Mumbai Hub',
      'Shadowfax'
    );
  });

  it('omsGuruSyncService.retryPending continues checking MATCHED open orders with no AWB and triggers reconciliation when shipmentTracker appears', async () => {
    (config.omsguru as any).enabled = true;
    (config.omsguru as any).token = 'guru-token';
    (config.omsguru as any).cid = 'guru-cid';
    (config.omsguru as any).warehouseName = 'DEFAULT 33299';
    (config.omsguru as any).channelId = '43072';
    omsGuruClientStub.isConfigured.mockReturnValue(true);

    const openOrder = {
      id: 801,
      shopifyOrderName: '#26YOU8010',
      shopifyOrderId: '6200000000801',
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      tags: '#CONFIRMED',
      shipment: null,
      additionalDetails: {
        omsGuru: {
          channelId: '43072',
          channelOrderId: '26YOU8010',
          channelSubOrderIds: ['SUB-8010'],
          lastId: '9100801',
          lastOutcome: 'MATCHED',
          lastTransition: 'shopify_import',
          observedStatusCode: 16,
          observedStatus: 'New',
          pendingReason: null,
          shipmentTracker: null,
          history: [],
          updatedAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
        },
      },
    };
    prismaStub.order.findMany.mockResolvedValueOnce([openOrder]);
    prismaStub.order.findUnique.mockResolvedValueOnce(openOrder);
    omsGuruClientStub.listChannels.mockResolvedValueOnce([
      { channel_id: '43072', channel_name: 'VB EXPORT - Shopify', store_type: 'shopify' },
    ]);
    omsGuruClientStub.orderDetails.mockResolvedValueOnce({
      last_id: '9100801',
      channel: 'VB EXPORT - Shopify',
      channel_order_id: '26YOU8010',
      order_status_id: '1',
      order_status: 'Ready To Ship',
      warehouse: 'DEFAULT 33299',
      order_items: [
        {
          channel_sub_order_id: 'SUB-8010',
          shipment_tracker: 'SF801000099VE',
          shipping_company: 'Shipfastt',
        },
      ],
    });
    const reconcileSpy = vi.spyOn(orderService, 'fetchAndReconcileOrderFulfillment').mockResolvedValueOnce({
      found: true,
      source: 'omsguru',
      waybillNumber: 'SF801000099VE',
      courier: 'Velocity',
      message: 'Synced from OMS Guru',
    });

    const summary = await omsGuruSyncService.retryPending(10);

    expect(summary.attempted).toBe(1);
    expect(summary.matched).toBe(1);
    expect(reconcileSpy).toHaveBeenCalledWith(801);
  });

  it('dispatchOrder refuses to double-book when Delhivery ONE has a matching ReferenceNo and reconciliation cannot link it', async () => {
    const orderRow = {
      id: 901,
      shopifyOrderId: '6200000000901',
      shopifyOrderName: '#26YOU9010',
      shopifyOrderNumber: 9010,
      status: 'DISPATCH_PENDING',
      paymentMethod: 'Pre-paid',
      tags: '#CONFIRMED',
      shopifyCreatedAt: new Date(config.shopify.syncStartDate.getTime() + 86_400_000),
      totalAmount: 1499,
      customerName: 'Kavita Shah',
      customerPhone: '9876501234',
      shippingAddress: { city: 'Surat', province: 'Gujarat', zip: '395006' },
      items: [{ id: 1, title: 'Saree', sku: 'YN-9010', quantity: 1, price: 1499 }],
      shipment: null,
      additionalDetails: null,
    };
    prismaStub.order.findUnique.mockResolvedValue(orderRow);
    vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({ id: 6200000000901, fulfillments: [] } as any);
    delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([
      { Shipment: { AWB: '1411999900011', ReferenceNo: 'OTHER_ORDER', Status: { Instructions: '' } } },
      { Shipment: { AWB: '1411999900022', ReferenceNo: '26YOU9010', Status: { Instructions: '' } } },
    ]);
    vi.spyOn(orderService, 'fetchAndReconcileOrderFulfillment').mockResolvedValueOnce({
      found: false,
      message: 'Could not persist in race',
    });

    await expect(orderService.dispatchOrder(901, undefined, 'Delhivery')).rejects.toThrow(
      /1411999900022.*refusing to double-book/i
    );
    expect(delhiveryStub.createShipment).not.toHaveBeenCalled();
  });

  it('trackingService.syncShipmentTracking does not overwrite terminal DELIVERED trackingStatus or trackingHistory on conflicting non-terminal Velocity data', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    const existingHistory = [{ date: '2026-12-17T10:00:00Z', activity: 'Delivered', location: 'Surat' }];
    prismaStub.shipment.findFirst.mockResolvedValueOnce({
      id: 951,
      orderId: 952,
      waybillNumber: 'SF952000111VE',
      courier: 'Velocity',
      status: 'DELIVERED',
      trackingStatus: 'Delivered',
      trackingHistory: existingHistory,
      labelUrl: null,
      deliveredAt: new Date('2026-12-17T10:00:00Z'),
      ndrReason: null,
      ndrCount: 0,
      order: { id: 952, shopifyOrderName: '#26YOU952', paymentMethod: 'Pre-paid', status: 'DELIVERED' },
    });
    vi.spyOn(velocityService, 'trackShipment').mockResolvedValueOnce({
      awb: 'SF952000111VE',
      shipmentStatus: 'IN_TRANSIT',
      currentStatus: 'In Transit',
      statusCode: 'IT',
      activities: [{ date: '2026-12-18T06:00:00Z', activity: 'Bagged at Hub', location: 'Delhi' }],
      raw: { shipment_status: 'IN_TRANSIT', label_url: 'https://shazam.velocity.in/labels/SF952.pdf' },
    } as any);

    const result = await trackingService.syncShipmentTracking('SF952000111VE');

    expect(result.tracking?.status).toBe('Delivered');
    expect(result.tracking?.history).toEqual(existingHistory);
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 951 },
        data: expect.not.objectContaining({
          trackingStatus: 'In Transit',
        }),
      })
    );
  });

  it('reconcilePendingChannelOrders skips marking seller-cancelled Delhivery AWBs fulfilled and adopts replacement Velocity AWB', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    const order = {
      id: 971,
      shopifyOrderId: '6200000000971',
      shopifyOrderName: '#26YOU9710',
      shopifyOrderNumber: 9710,
      totalAmount: 1499,
      paymentMethod: 'Pre-paid',
      fulfillmentStatus: null,
      dispatchedAt: null,
      additionalDetails: null,
    };
    prismaStub.order.findMany.mockResolvedValueOnce([order]);
    delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([
      {
        Shipment: {
          AWB: '1411999900971',
          ReferenceNo: '26YOU9710',
          Status: { Status: 'Cancelled', StatusType: 'UD', Instructions: 'Seller cancelled' },
        },
      },
    ]);
    vi.spyOn(velocityService, 'getShipmentsList').mockResolvedValueOnce({
      data: [
        {
          id: 'vel-replace',
          tracking_number: 'SF971000001VE',
          external_id: '26YOU9710',
          status: 'IN_TRANSIT',
        },
      ],
    } as any);
    const fulfillSpy = vi.spyOn(shopifyService, 'fulfillOrderOnShopify').mockResolvedValue({ success: true });
    vi.spyOn(velocityFinancialSyncService, 'syncSingleOrderVelocityDetails').mockResolvedValueOnce({
      success: true,
      orderId: 971,
      waybillNumber: 'SF971000001VE',
    } as any);

    const count = await orderService.reconcilePendingChannelOrders();

    expect(count).toBe(1);
    expect(fulfillSpy).not.toHaveBeenCalledWith('6200000000971', '1411999900971', expect.anything());
    expect(fulfillSpy).toHaveBeenCalledWith(
      '6200000000971',
      'SF971000001VE',
      'Velocity',
      'https://www.velocityshipping.in/track/SF971000001VE'
    );
  });

  it('trackingService.syncAllTracking(true) falls back to single trackShipment when bulkMap omits an AWB', async () => {
    (config.velocity as any).apiToken = 'vel-test-token';
    prismaStub.shipment.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 981,
          orderId: 982,
          waybillNumber: 'VEL982000111',
          courier: 'Velocity',
          status: 'CREATED',
          paymentMode: 'Pre-paid',
          codAmount: 0,
          labelUrl: null,
          deliveredAt: null,
          ndrReason: null,
          ndrCount: 0,
          order: { id: 982, shopifyOrderName: '#26YOU982', paymentMethod: 'Pre-paid', status: 'DISPATCHED' },
        },
      ]);
    vi.spyOn(velocityService, 'trackShipmentsBulk').mockResolvedValueOnce({});
    const singleSpy = vi.spyOn(velocityService, 'trackShipment').mockResolvedValueOnce({
      awb: 'VEL982000111',
      shipmentStatus: 'IN_TRANSIT',
      currentStatus: 'In Transit',
      statusCode: 'IT',
      activities: [{ date: '2026-12-18T08:00:00Z', activity: 'In Transit', location: 'Surat' }],
      raw: { shipment_status: 'IN_TRANSIT' },
    } as any);

    const updated = await trackingService.syncAllTracking(true);

    expect(singleSpy).toHaveBeenCalledWith('VEL982000111');
    expect(updated).toBe(1);
  });
});
