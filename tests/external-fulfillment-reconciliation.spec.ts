import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isDelhiveryCourier, isVelocityCourier, normalizeCourierName } from '../src/utils/courier';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Mock axios for shopify client
vi.mock('axios', () => {
  const client = {
    interceptors: { request: { use: vi.fn() } },
    get: vi.fn(async () => ({ data: {} })),
    post: vi.fn(async () => ({ data: {} })),
    put: vi.fn(async () => ({ data: {} })),
  };
  return { default: { create: vi.fn(() => client) } };
});

const { delhiveryStub } = vi.hoisted(() => ({
  delhiveryStub: {
    trackShipment: vi.fn(),
    mapTrackingToShipmentStatus: vi.fn((_type: string, desc: string) => {
      if (/delivered/i.test(desc)) return 'DELIVERED';
      if (/in transit|dispatched/i.test(desc)) return 'IN_TRANSIT';
      return 'CREATED';
    }),
    fetchPackagesByRefIds: vi.fn(),
  },
}));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));

vi.mock('../src/modules/notifications/notification.service', () => ({
  default: {
    notifyOrderConfirmed: vi.fn(async () => undefined),
    notifyOutForDelivery: vi.fn(async () => undefined),
    notifyDelivered: vi.fn(async () => undefined),
    notifyNDR: vi.fn(async () => undefined),
    sendCustomMessage: vi.fn(async () => undefined),
  },
}));

vi.mock('../src/modules/payments/payment.service', () => ({
  default: {
    verifyPayment: vi.fn(async () => undefined),
  },
}));

const { prismaStub } = vi.hoisted(() => ({
  prismaStub: {
    order: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
    },
    shipment: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      upsert: vi.fn(),
    },
    syncLog: { create: vi.fn() },
    trackingLog: { findMany: vi.fn(), create: vi.fn(), createMany: vi.fn() },
  },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaStub }));

import orderService from '../src/modules/orders/order.service';
import shopifyService from '../src/modules/shopify/shopify.service';
import velocityService from '../src/modules/velocity/velocity.service';
import { velocityFinancialSyncService } from '../src/modules/velocity/velocity-financial-sync.service';
import omsGuruSyncService from '../src/modules/omsguru/omsguru-sync.service';
import { config } from '../src/config';

describe('External Fulfillment & Courier Normalization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('normalizeCourierName and isDelhiveryCourier', () => {
    it('normalizes Delhivery variants correctly', () => {
      expect(isDelhiveryCourier('Delhivery Surface', null, '1411234567890')).toBe(true);
      expect(normalizeCourierName('Delhivery Surface', null, '1411234567890')).toBe('Delhivery Surface');

      expect(isDelhiveryCourier('delhivery express', null, '1411234567890')).toBe(true);
      expect(normalizeCourierName('delhivery express', null, '1411234567890')).toBe('Delhivery Express');

      expect(isDelhiveryCourier('DELHIVERY', null, '1411234567890')).toBe(true);
      expect(normalizeCourierName('DELHIVERY', null, '1411234567890')).toBe('Delhivery');
    });

    it('infers Delhivery for generic OMS / OMS Guru when waybill is 12-15 digits', () => {
      expect(isDelhiveryCourier('OMS Guru', null, '1411234567890')).toBe(true);
      expect(normalizeCourierName('OMS Guru', null, '1411234567890')).toBe('Delhivery');

      expect(isDelhiveryCourier('omsguru', null, '123456789012')).toBe(true);
      expect(normalizeCourierName('omsguru', null, '123456789012')).toBe('Delhivery');

      expect(isDelhiveryCourier('', null, '1411234567890')).toBe(true);
      expect(normalizeCourierName('', null, '1411234567890')).toBe('Delhivery');

      expect(isDelhiveryCourier('Other', null, '1411234567890')).toBe(true);
      expect(normalizeCourierName('Other', null, '1411234567890')).toBe('Delhivery');
    });

    it('preserves and formats known third-party couriers', () => {
      expect(isDelhiveryCourier('blue dart', null, '78912345678')).toBe(false);
      expect(normalizeCourierName('blue dart', null, '78912345678')).toBe('Blue Dart');

      expect(isDelhiveryCourier('ekart', null, 'FMPP0012345678')).toBe(false);
      expect(normalizeCourierName('ekart', null, 'FMPP0012345678')).toBe('Ekart');

      expect(isDelhiveryCourier('DTDC', null, 'D12345678')).toBe(false);
      expect(normalizeCourierName('DTDC', null, 'D12345678')).toBe('DTDC');

      expect(isDelhiveryCourier('shadowfax', null, 'SFX12345678')).toBe(false);
      expect(normalizeCourierName('shadowfax', null, 'SFX12345678')).toBe('Shadowfax');

      expect(isDelhiveryCourier('xpressbees', null, '1234567890')).toBe(false);
      expect(normalizeCourierName('xpressbees', null, '1234567890')).toBe('Xpressbees');
    });
  });

  describe('orderService.fetchAndReconcileOrderFulfillment', () => {
    it('retrieves fulfillment from Shopify when processed via external OMS Guru', async () => {
      const mockOrder = {
        id: 101,
        shopifyOrderId: '6200000000001',
        shopifyOrderName: '#26YOU5701',
        shopifyOrderNumber: 5701,
        totalAmount: 1499,
        paymentMethod: 'Pre-paid',
        status: 'DISPATCH_PENDING',
        fulfillmentStatus: null,
        shipment: null,
      };

      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);

      // Shopify returns order with fulfillment created by OMS Guru
      const fetchOrderSpy = vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
        id: 6200000000001,
        name: '#26YOU5701',
        number: 5701,
        created_at: '2026-09-28T10:00:00Z',
        total_price: '1499.00',
        fulfillment_status: 'fulfilled',
        fulfillments: [
          {
            id: 88881,
            status: 'success',
            tracking_number: '1411234567891',
            tracking_company: 'OMS Guru',
            tracking_url: 'https://www.delhivery.com/track/package/1411234567891',
            shipment_status: 'in_transit',
            created_at: '2026-09-28T12:00:00Z',
          },
        ],
      } as any);

      const syncOrderToDbSpy = vi.spyOn(shopifyService, 'syncOrderToDb').mockResolvedValueOnce(undefined);

      // Mock DB reload with updated shipment
      const updatedOrder = {
        ...mockOrder,
        status: 'IN_TRANSIT',
        fulfillmentStatus: 'fulfilled',
        shipment: {
          id: 501,
          orderId: 101,
          waybillNumber: '1411234567891',
          courier: 'Delhivery',
          status: 'IN_TRANSIT',
        },
      };
      prismaStub.order.findUnique.mockResolvedValueOnce(updatedOrder);

      const result = await orderService.fetchAndReconcileOrderFulfillment(101);

      expect(fetchOrderSpy).toHaveBeenCalledWith('6200000000001');
      expect(syncOrderToDbSpy).toHaveBeenCalled();
      expect(result.found).toBe(true);
      expect(result.source).toBe('shopify');
      expect(result.waybillNumber).toBe('1411234567891');
      expect(result.courier).toBe('Delhivery');
    });

    it('retrieves fulfillment from Delhivery ONE Packages API when manifested directly in portal and pushes to Shopify', async () => {
      const mockOrder = {
        id: 102,
        shopifyOrderId: '6200000000002',
        shopifyOrderName: '#26YOU5702',
        shopifyOrderNumber: 5702,
        totalAmount: 1999,
        paymentMethod: 'COD',
        status: 'NEW',
        fulfillmentStatus: null,
        dispatchedAt: null,
        shipment: null,
      };

      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);

      // Shopify has no fulfillment yet
      vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
        id: 6200000000002,
        name: '#26YOU5702',
        number: 5702,
        created_at: '2026-09-28T10:00:00Z',
        total_price: '1999.00',
        fulfillment_status: null,
        fulfillments: [],
      } as any);

      // Delhivery ONE has the package manifested under ReferenceNo
      delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([
        {
          Shipment: {
            AWB: '1411999988881',
            ReferenceNo: '26YOU5702',
            Status: {
              Status: 'Manifested',
              StatusType: 'UD',
              StatusLocation: 'Surat_Warehouse',
            },
            PickedUpDate: null,
          },
        },
      ]);

      prismaStub.shipment.upsert.mockResolvedValueOnce({
        id: 502,
        orderId: 102,
        waybillNumber: '1411999988881',
        courier: 'Delhivery',
        status: 'CREATED',
        trackingStatus: 'Manifested',
      });

      prismaStub.order.update.mockResolvedValueOnce({
        ...mockOrder,
        status: 'DISPATCH_PENDING',
        dispatchedAt: new Date(),
        shipment: {
          id: 502,
          orderId: 102,
          waybillNumber: '1411999988881',
          courier: 'Delhivery',
        },
      });

      const fulfillShopifySpy = vi.spyOn(shopifyService, 'fulfillOrderOnShopify').mockResolvedValueOnce({
        success: true,
        fulfillmentId: '999901',
      });

      const result = await orderService.fetchAndReconcileOrderFulfillment(102);

      expect(delhiveryStub.fetchPackagesByRefIds).toHaveBeenCalled();
      expect(prismaStub.shipment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { orderId: 102 },
          create: expect.objectContaining({
            waybillNumber: '1411999988881',
            courier: 'Delhivery',
          }),
        })
      );
      // Confirms fulfillment was pushed to Shopify so Shopify reflects the external manifest!
      expect(fulfillShopifySpy).toHaveBeenCalledWith('6200000000002', '1411999988881', 'Delhivery');
      expect(result.found).toBe(true);
      expect(result.source).toBe('delhivery_one');
      expect(result.waybillNumber).toBe('1411999988881');
      expect(result.courier).toBe('Delhivery');
    });

    it('returns found: false when neither Shopify nor Delhivery ONE has fulfillment', async () => {
      const mockOrder = {
        id: 103,
        shopifyOrderId: '6200000000003',
        shopifyOrderName: '#26YOU5703',
        shopifyOrderNumber: 5703,
        totalAmount: 999,
        paymentMethod: 'Pre-paid',
        status: 'NEW',
        fulfillmentStatus: null,
        shipment: null,
      };

      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);
      vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
        id: 6200000000003,
        name: '#26YOU5703',
        number: 5703,
        created_at: '2026-09-28T10:00:00Z',
        total_price: '999.00',
        fulfillments: [],
      } as any);

      delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([]);

      const result = await orderService.fetchAndReconcileOrderFulfillment(103);
      expect(result.found).toBe(false);
      expect(result.message).toContain('No external fulfillment found');
    });

    it('reconciles orders processed externally in OMS Guru using Velocity API and pulls full live tracking & charges', async () => {
      const prevToken = config.velocity.apiToken;
      (config.velocity as any).apiToken = 'test-velocity-token';

      try {
        const mockOrder = {
          id: 104,
          shopifyOrderId: '6200000000004',
          shopifyOrderName: '#26YOU6825',
          shopifyOrderNumber: 6825,
          totalAmount: 1499,
          paymentMethod: 'Pre-paid',
          tags: 'Prepaid, #CONFIRMED',
          status: 'DISPATCH_PENDING',
          fulfillmentStatus: null,
          dispatchedAt: null,
          shipment: null,
        };

        prismaStub.order.findUnique
          .mockResolvedValueOnce(mockOrder)
          .mockResolvedValueOnce({
            ...mockOrder,
            status: 'IN_TRANSIT',
            fulfillmentStatus: 'fulfilled',
            shipment: {
              id: 504,
              orderId: 104,
              waybillNumber: 'VELC1323856142',
              courier: 'Velocity',
              status: 'IN_TRANSIT',
              trackingStatus: 'In Transit',
              trackingLocation: 'Mumbai Hub',
              labelUrl: 'https://velocityshipping.in/labels/VELC1323856142.pdf',
            },
          });

        vi.spyOn(omsGuruSyncService, 'isEnabled').mockReturnValue(true);
        const guruSpy = vi.spyOn(omsGuruSyncService, 'syncOrder').mockResolvedValue({
          matched: true,
          lastId: '829275172',
          channelOrderId: '26YOU6825',
          channelSubOrderIds: ['51048257749191'],
          observedStatus: 'InTransit',
          observedStatusCode: 18,
          shippingCompany: 'Ekart',
          shipmentTracker: 'VELC1323856142',
          lastOutcome: 'VERIFIED',
          history: [],
        } as any);
        vi.spyOn(omsGuruSyncService, 'enqueue').mockImplementation(() => undefined);

        // Shopify doesn't have the fulfillment pushed yet
        vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
          id: 6200000000004,
          name: '#26YOU6825',
          number: 6825,
          created_at: '2026-10-15T10:00:00Z',
          total_price: '1499.00',
          fulfillment_status: null,
          fulfillments: [],
        } as any);

        delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([]);

        const velFindSpy = vi.spyOn(velocityService, 'findShipmentForReconciliation').mockResolvedValueOnce({
          orderId: '26YOU6825',
          shipmentId: 'SH-901',
          awbCode: 'VELC1323856142',
          courierName: 'Velocity',
          labelUrl: 'https://velocityshipping.in/labels/VELC1323856142.pdf',
          status: 'IN_TRANSIT',
        });

        const velDetailSpy = vi.spyOn(velocityFinancialSyncService, 'syncSingleOrderVelocityDetails').mockResolvedValueOnce({
          success: true,
          orderId: 104,
          waybillNumber: 'VELC1323856142',
          courier: 'Velocity',
          trackingStatus: 'In Transit',
          message: 'Velocity details synced',
        } as any);

        const fulfillSpy = vi.spyOn(shopifyService, 'fulfillOrderOnShopify').mockResolvedValueOnce({ success: true });
        prismaStub.shipment.upsert.mockResolvedValueOnce({
          id: 504,
          orderId: 104,
          waybillNumber: 'VELC1323856142',
          courier: 'Velocity',
          status: 'IN_TRANSIT',
        });
        prismaStub.order.update.mockResolvedValueOnce({});

        const result = await orderService.fetchAndReconcileOrderFulfillment(104);

        expect(isVelocityCourier('Shadowfax Standard', null, 'SF4739073109VEO')).toBe(true);
        expect(guruSpy).toHaveBeenCalledWith(104, 'manual_retry', { awb: undefined, courier: undefined });
        expect(velFindSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            shopifyOrderName: '#26YOU6825',
            knownAwb: 'VELC1323856142',
            candidateOrderIds: expect.arrayContaining(['829275172', '51048257749191']),
          })
        );
        expect(velDetailSpy).toHaveBeenCalledWith(104);
        expect(fulfillSpy).toHaveBeenCalledWith(
          '6200000000004',
          'VELC1323856142',
          'Velocity',
          'https://www.velocityshipping.in/track/VELC1323856142'
        );
        expect(result.found).toBe(true);
        expect(result.source).toBe('omsguru_velocity');
        expect(result.waybillNumber).toBe('VELC1323856142');
        expect(result.courier).toBe('Velocity');
      } finally {
        (config.velocity as any).apiToken = prevToken;
      }
    });

    it('hydrates live Velocity tracking logs when external OMS Guru already pushed a Velocity fulfillment to Shopify', async () => {
      const prevToken = config.velocity.apiToken;
      (config.velocity as any).apiToken = 'test-velocity-token';

      try {
        const mockOrder = {
          id: 105,
          shopifyOrderId: '6200000000005',
          shopifyOrderName: '#26YOU6937',
          shopifyOrderNumber: 6937,
          totalAmount: 999,
          paymentMethod: 'COD',
          status: 'DISPATCH_PENDING',
          fulfillmentStatus: null,
          shipment: null,
        };

        prismaStub.order.findUnique
          .mockResolvedValueOnce(mockOrder)
          .mockResolvedValueOnce({
            ...mockOrder,
            status: 'IN_TRANSIT',
            fulfillmentStatus: 'fulfilled',
            shipment: {
              id: 505,
              orderId: 105,
              waybillNumber: 'SF4739073109VEO',
              courier: 'Velocity',
              status: 'IN_TRANSIT',
            },
          });

        vi.spyOn(omsGuruSyncService, 'isEnabled').mockReturnValue(false);
        vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
          id: 6200000000005,
          name: '#26YOU6937',
          number: 6937,
          created_at: '2026-10-16T10:00:00Z',
          total_price: '999.00',
          fulfillment_status: 'fulfilled',
          fulfillments: [
            {
              id: 9991,
              status: 'success',
              tracking_number: 'SF4739073109VEO',
              tracking_company: 'Shadowfax Standard',
              created_at: '2026-10-16T12:00:00Z',
            },
          ],
        } as any);

        vi.spyOn(shopifyService, 'syncOrderToDb').mockResolvedValueOnce(undefined);
        vi.spyOn(velocityService, 'findShipmentForReconciliation').mockResolvedValueOnce({
          orderId: '26YOU6937',
          shipmentId: 'SH-905',
          awbCode: 'SF4739073109VEO',
          courierName: 'Velocity',
          labelUrl: 'https://velocityshipping.in/labels/SF4739073109VEO.pdf',
          status: 'IN_TRANSIT',
        });
        const velDetailSpy = vi.spyOn(velocityFinancialSyncService, 'syncSingleOrderVelocityDetails').mockResolvedValueOnce({
          success: true,
          orderId: 105,
          waybillNumber: 'SF4739073109VEO',
          courier: 'Velocity',
          trackingStatus: 'In Transit',
          message: 'Velocity details synced',
        } as any);
        prismaStub.shipment.updateMany = vi.fn(async () => ({ count: 1 }));

        const result = await orderService.fetchAndReconcileOrderFulfillment(105);

        expect(velDetailSpy).toHaveBeenCalledWith(105);
        expect(result.found).toBe(true);
        expect(result.source).toBe('shopify');
        expect(result.courier).toBe('Velocity');
        expect(result.waybillNumber).toBe('SF4739073109VEO');
      } finally {
        (config.velocity as any).apiToken = prevToken;
      }
    });
  });

  describe('orderService.reconcilePendingChannelOrders', () => {
    it('batch reconciles orders with Delhivery ONE and updates Shopify', async () => {
      const orders = [
        {
          id: 201,
          shopifyOrderId: '6200000000201',
          shopifyOrderName: '#26YOU5801',
          shopifyOrderNumber: 5801,
          totalAmount: 1200,
          paymentMethod: 'Pre-paid',
          fulfillmentStatus: null,
          dispatchedAt: null,
        },
      ];

      prismaStub.order.findMany.mockResolvedValueOnce(orders);

      delhiveryStub.fetchPackagesByRefIds.mockResolvedValueOnce([
        {
          Shipment: {
            AWB: '1411777777771',
            ReferenceNo: '26YOU5801',
            Status: { Status: 'Manifested', StatusType: 'UD' },
          },
        },
      ]);

      prismaStub.shipment.upsert.mockResolvedValueOnce({
        id: 601,
        orderId: 201,
        waybillNumber: '1411777777771',
      });

      prismaStub.order.update.mockResolvedValueOnce({});

      const fulfillShopifySpy = vi.spyOn(shopifyService, 'fulfillOrderOnShopify').mockResolvedValueOnce({
        success: true,
      });

      const count = await orderService.reconcilePendingChannelOrders();

      expect(count).toBe(1);
      expect(fulfillShopifySpy).toHaveBeenCalledWith('6200000000201', '1411777777771', 'Delhivery');
    });

    it('does not falsely match non-Velocity AWBs when trackShipmentsBulk only synthesizes in_transit fallback', async () => {
      vi.spyOn(velocityService, 'getForwardOrderDetails').mockResolvedValue(null);
      vi.spyOn(velocityService, 'getShipmentsList').mockResolvedValue({ data: [] } as any);
      vi.spyOn(velocityService, 'trackShipment').mockResolvedValueOnce({
        awb: 'NOTVEL999',
        shipmentStatus: 'in_transit',
        currentStatus: 'in_transit',
        activities: [],
        raw: {},
      } as any);

      const res = await velocityService.findShipmentForReconciliation({
        candidateOrderIds: ['#26YOU9999', '26YOU9999'],
        shopifyOrderName: '#26YOU9999',
        knownAwb: 'NOTVEL999',
      });
      expect(res).toBeNull();
    });
  });
});
