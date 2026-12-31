import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleVelocityWebhook } from '../src/routes/velocity-webhooks';
import returnService from '../src/modules/returns/return.service';
import velocityService from '../src/modules/velocity/velocity.service';
import shopifyService from '../src/modules/shopify/shopify.service';

const { prismaStub, delhiveryStub, notificationStub, whatsappStub } = vi.hoisted(() => ({
  prismaStub: {
    order: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    shipment: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    return: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    returnItem: {
      findMany: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    orderItem: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    trackingLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    syncLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    refundPayout: { findFirst: vi.fn() },
    accountTrailEvent: {
      create: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
  delhiveryStub: {
    createReturnShipment: vi.fn(),
    generateLabel: vi.fn(),
  },
  notificationStub: {
    notifyReturnInitiated: vi.fn().mockResolvedValue(true),
    notifyReturnReceived: vi.fn().mockResolvedValue(true),
    notifyRefundProcessed: vi.fn().mockResolvedValue(true),
  },
  whatsappStub: {
    notifyEktaPrepaidReturnRefund: vi.fn().mockResolvedValue({ success: true }),
    notifyEktaPrepaidRtoRefund: vi.fn().mockResolvedValue({ success: true }),
    notifyEktaCodReturnReceived: vi.fn().mockResolvedValue({ success: true }),
    notifyEktaCodRtoReceived: vi.fn().mockResolvedValue({ success: true }),
    sendTextMessage: vi.fn().mockResolvedValue({ success: true }),
    ping: vi.fn().mockResolvedValue({ success: true, status: 'CONNECTED' }),
  },
}));

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));
vi.mock('../src/modules/notifications/notification.service', () => ({ default: notificationStub }));
vi.mock('../src/modules/whatsapp/whatsapp-gateway.service', () => ({ default: whatsappStub }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('Exchange Orders API & Workflow (/agency-api-tester)', () => {
  const mockOrder = {
    id: 99101,
    shopifyOrderId: 'gid://shopify/Order/99101',
    shopifyOrderName: '#26YOU99101',
    shopifyOrderNumber: 99101,
    customerName: 'Aarav Mehta',
    customerEmail: 'aarav@example.com',
    customerPhone: '9876543210',
    customerAddress: '42 MG Road, Bandra West',
    customerCity: 'Mumbai',
    customerState: 'Maharashtra',
    customerPincode: '400050',
    customerCountry: 'India',
    totalAmount: 799,
    status: 'DELIVERED',
    deliveredAt: new Date(),
    paymentMethod: 'PREPAID',
    items: [
      {
        id: 101,
        orderId: 99101,
        title: 'Floral Print Anarkali Kurta - M',
        sku: 'KURTA-ANARKALI-M',
        shopifyVariantId: 'gid://shopify/ProductVariant/5001',
        variantTitle: 'M',
        quantity: 1,
        price: 799,
        returnable: true,
      },
    ],
    shipment: {
      id: 201,
      orderId: 99101,
      waybillNumber: 'VEL-FWD-99101',
      courier: 'Velocity',
      status: 'DELIVERED',
    },
    returns: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    prismaStub.return.updateMany.mockResolvedValue({ count: 1 });
    prismaStub.order.updateMany.mockResolvedValue({ count: 1 });
  });

  describe('1. Input Validation & Error Handling', () => {
    it('throws error when order is not delivered', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce({
        ...mockOrder,
        status: 'IN_TRANSIT',
        deliveredAt: null,
        shipment: { ...mockOrder.shipment, status: 'IN_TRANSIT', trackingStatus: 'In Transit' },
      });

      await expect(
        returnService.createExchange(99101, {
          returnOrderItemId: 101,
          returnQuantity: 1,
          returnReason: 'Size too small',
          exchangeVariantId: '5002',
          exchangeTitle: 'L',
        })
      ).rejects.toThrow('Exchange request becomes available after the forward shipment is delivered');
    });

    it('throws error when order already has an active return or exchange', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce({
        ...mockOrder,
        returns: [
          {
            id: 88,
            returnStatus: 'PICKUP_SCHEDULED',
            returnWaybillNumber: 'REV-ACTIVE-1',
          },
        ],
      });

      await expect(
        returnService.createExchange(99101, {
          returnOrderItemId: 101,
          returnQuantity: 1,
          returnReason: 'Size too small',
          exchangeVariantId: '5002',
          exchangeTitle: 'L',
        })
      ).rejects.toThrow('already has an active return or exchange');
    });

    it('throws error when selected item does not belong to order', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);

      await expect(
        returnService.createExchange(99101, {
          returnOrderItemId: 99999, // non-existent item ID
          returnQuantity: 1,
          returnReason: 'Size too small',
          exchangeVariantId: '5002',
          exchangeTitle: 'L',
        })
      ).rejects.toThrow('The selected item to return was not found in this order');
    });
  });

  describe('2. Size Exchange Creation (Immediate Dispatch)', () => {
    it('orchestrates reverse pickup and forward replacement with Velocity and syncs to Shopify', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);

      // Mock Velocity Reverse Pickup
      vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'VEL-REV-334455',
        shipmentId: 'SHI-REV-1',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/rev-334455.pdf',
        raw: {},
      });

      // Mock Velocity Forward Replacement Shipment
      vi.spyOn(velocityService, 'createExchangeForwardShipment').mockResolvedValueOnce({
        orderId: '26YOU99101-EX-FWD',
        shipmentId: 'SHI-FWD-2',
        awbCode: 'VEL-FWD-778899',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/fwd-778899.pdf',
      });

      // Mock Shopify Exchange Registration
      vi.spyOn(shopifyService, 'registerExchangeOnShopify').mockResolvedValueOnce({
        success: true,
        shopifyReturnId: 'gid://shopify/Return/7711',
        tagsAdded: ['Exchange-Initiated', 'Exchange-Size:L'],
        fulfillmentId: 'gid://shopify/Fulfillment/9922',
      });

      // Mock Prisma return creation and order update
      prismaStub.return.create.mockResolvedValueOnce({
        id: 501,
        orderId: 99101,
        isExchange: true,
        returnWaybillNumber: 'VEL-REV-334455',
        exchangeForwardAwb: 'VEL-FWD-778899',
        exchangeTitle: 'L',
        carrier: 'Velocity',
        exchangeDispatchMode: 'IMMEDIATE',
      });
      prismaStub.order.update.mockResolvedValueOnce({});

      const result = await returnService.createExchange(99101, {
        returnOrderItemId: 101,
        returnQuantity: 1,
        returnReason: 'Size too small',
        exchangeVariantId: '5002',
        exchangeSku: 'KURTA-ANARKALI-L',
        exchangeTitle: 'L',
        dispatchMode: 'IMMEDIATE',
        carrier: 'Velocity',
      });

      expect(result.returnId).toBe(501);
      expect(result.returnWaybill).toBe('VEL-REV-334455');
      expect(result.exchangeForwardAwb).toBe('VEL-FWD-778899');
      expect(result.carrier).toBe('Velocity');
      expect(result.shopifyTriggered).toBe(true);

      // Verify Velocity reverse payload passed customer address & Surat warehouse
      expect(velocityService.createReverseShipment).toHaveBeenCalledWith(
        expect.objectContaining({
          pickupCustomerName: 'Aarav',
          pickupCity: 'Mumbai',
          storeName: 'youthnic2024',
          totalAmount: 799,
        })
      );

      // Verify Velocity forward replacement shipment passed correct replacement SKU & size
      expect(velocityService.createExchangeForwardShipment).toHaveBeenCalledWith(
        expect.objectContaining({
          exchangeItem: expect.objectContaining({
            sku: 'KURTA-ANARKALI-L',
            name: 'Floral Print Anarkali Kurta - M (L)',
          }),
        })
      );

      // Verify Shopify received exchangeLineItems
      expect(shopifyService.registerExchangeOnShopify).toHaveBeenCalledWith(
        'gid://shopify/Order/99101',
        expect.objectContaining({
          exchangeItems: [{ variantId: '5002', quantity: 1 }],
          exchangeTitle: 'L',
          forwardTrackingNumber: 'VEL-FWD-778899',
        })
      );

      // Verify Order status moved to EXCHANGE_REQUESTED
      expect(prismaStub.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { status: 'EXCHANGE_REQUESTED' },
        })
      );
    });
  });

  describe('3. Size Exchange Creation (On-Pickup Dispatch)', () => {
    it('schedules reverse pickup and leaves forward shipment pending until pickup scan', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);

      // Mock Velocity Reverse Pickup
      vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'VEL-REV-990011',
        shipmentId: 'SHI-REV-2',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/rev-990011.pdf',
        raw: {},
      });

      const forwardSpy = vi.spyOn(velocityService, 'createExchangeForwardShipment');

      // Mock Shopify Exchange Registration
      vi.spyOn(shopifyService, 'registerExchangeOnShopify').mockResolvedValueOnce({
        success: true,
        shopifyReturnId: 'gid://shopify/Return/7712',
        tagsAdded: ['Exchange-Initiated'],
      });

      prismaStub.return.create.mockResolvedValueOnce({
        id: 502,
        orderId: 99101,
        isExchange: true,
        returnWaybillNumber: 'VEL-REV-990011',
        exchangeForwardAwb: null,
        exchangeForwardStatus: 'PENDING',
        exchangeDispatchMode: 'ON_PICKUP',
        carrier: 'Velocity',
      });
      prismaStub.order.update.mockResolvedValueOnce({});

      const result = await returnService.createExchange(99101, {
        returnOrderItemId: 101,
        returnQuantity: 1,
        returnReason: 'Size mismatch',
        exchangeVariantId: '5002',
        exchangeSku: 'KURTA-ANARKALI-L',
        exchangeTitle: 'L',
        dispatchMode: 'ON_PICKUP',
        carrier: 'Velocity',
      });

      expect(result.returnId).toBe(502);
      expect(result.returnWaybill).toBe('VEL-REV-990011');
      expect(result.exchangeForwardAwb).toBeUndefined();
      expect(result.dispatchMode).toBe('ON_PICKUP');

      // Forward shipment must NOT be called yet in ON_PICKUP mode
      expect(forwardSpy).not.toHaveBeenCalled();
    });
  });

  describe('4. Velocity Webhook Dispatch Tab Provisioning for ON_PICKUP Exchanges', () => {
    it('creates ₹0 Shopify -EX-FWD order and places it in Dispatch tab when reverse pickup is scanned in-transit', async () => {
      const mockReturnRecord = {
        id: 602,
        orderId: 99101,
        isExchange: true,
        returnStatus: 'PICKUP_SCHEDULED',
        exchangeDispatchMode: 'ON_PICKUP',
        exchangeForwardStatus: 'PENDING',
        returnWaybillNumber: 'REV-ON-PICKUP-1',
        exchangeVariantId: '5003',
        exchangeTitle: 'XL',
        exchangeSku: 'KURTA-ANARKALI-XL',
        carrier: 'Velocity',
        order: mockOrder,
        items: [{ orderItem: mockOrder.items[0], quantity: 1 }],
      };

      prismaStub.shipment.findFirst.mockResolvedValueOnce(null);
      prismaStub.return.findFirst.mockResolvedValueOnce(mockReturnRecord);
      prismaStub.return.update.mockResolvedValue({});
      prismaStub.return.findUnique.mockResolvedValueOnce({
        ...mockReturnRecord,
        returnStatus: 'IN_TRANSIT',
        pickedUpAt: new Date(),
      });
      prismaStub.order.findFirst.mockResolvedValueOnce(null);
      prismaStub.order.create.mockResolvedValueOnce({
        id: 99155,
        shopifyOrderId: '1908888602',
        shopifyOrderName: '#26YOU99101-EX-FWD',
        status: 'DISPATCH_PENDING',
        paymentMethod: 'EXCHANGE',
        totalAmount: 0,
      });

      vi.spyOn(velocityService, 'mapTrackingToShipmentStatus').mockReturnValueOnce({
        shipmentStatus: 'IN_TRANSIT',
        description: 'In Transit',
      });

      const forwardSpy = vi.spyOn(velocityService, 'createExchangeForwardShipment');
      const shopifyCreateFwdSpy = vi.spyOn(shopifyService, 'createExchangeForwardOrderOnShopify').mockResolvedValueOnce({
        shopifyOrderId: '1908888602',
        shopifyOrderName: '#26YOU99101-EX-FWD',
        alreadyExisted: false,
      });
      vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValueOnce({ success: true } as any);

      const req: any = {
        body: {
          event: 'shipment_status_changed',
          data: {
            tracking_number: 'REV-ON-PICKUP-1',
            status: 'in_transit',
            location: 'Velocity Mumbai Hub',
          },
        },
        headers: {},
      };

      let jsonRes: any = null;
      let statusCode = 0;
      const res: any = {
        status: (code: number) => {
          statusCode = code;
          return {
            json: (data: any) => { jsonRes = data; },
          };
        },
      };

      await handleVelocityWebhook(req, res);

      expect(statusCode).toBe(200);
      expect(jsonRes.success).toBe(true);
      expect(forwardSpy).not.toHaveBeenCalled();
      expect(shopifyCreateFwdSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          parentShopifyOrderId: 'gid://shopify/Order/99101',
          parentOrderName: '#26YOU99101',
          exchangeOrderName: '26YOU99101-EX-FWD',
          forwardTrackingNumber: null,
        })
      );
      expect(prismaStub.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            shopifyOrderId: '1908888602',
            shopifyOrderName: '#26YOU99101-EX-FWD',
            totalAmount: 0,
            paymentMethod: 'EXCHANGE',
            status: 'DISPATCH_PENDING',
          }),
        })
      );
      expect(prismaStub.return.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 602 },
          data: expect.objectContaining({
            exchangeForwardStatus: 'READY_FOR_DISPATCH',
          }),
        })
      );
    });

    it('advances parent order to RETURN_RECEIVED when reverse package arrives at warehouse', async () => {
      const mockReturnRecord = {
        id: 603,
        orderId: 99101,
        isExchange: false,
        returnStatus: 'IN_TRANSIT',
        returnWaybillNumber: 'REV-DELIVERY-1',
        order: { ...mockOrder, status: 'RETURN_DISPATCHED' },
      };

      prismaStub.shipment.findFirst.mockResolvedValueOnce(null);
      prismaStub.return.findFirst.mockResolvedValueOnce(mockReturnRecord);
      prismaStub.return.update.mockResolvedValue({});

      vi.spyOn(velocityService, 'mapTrackingToShipmentStatus').mockReturnValueOnce({
        shipmentStatus: 'DELIVERED',
        description: 'Delivered to warehouse',
      });

      const req: any = {
        body: {
          event: 'shipment_status_changed',
          data: {
            tracking_number: 'REV-DELIVERY-1',
            status: 'delivered',
            location: 'Warehouse Hub',
          },
        },
        headers: {},
      };

      let jsonRes: any = null;
      let statusCode = 0;
      const res: any = {
        status: (code: number) => {
          statusCode = code;
          return {
            json: (data: any) => { jsonRes = data; },
          };
        },
      };

      await handleVelocityWebhook(req, res);

      expect(statusCode).toBe(200);
      expect(jsonRes.success).toBe(true);
      expect(prismaStub.return.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 603 },
          data: expect.objectContaining({
            returnStatus: 'RECEIVED',
            order: { update: { status: 'RETURN_RECEIVED' } },
          }),
        })
      );
    });

    it('ignores delayed IN_TRANSIT scan if return is already CANCELLED (CodeAnt regression check)', async () => {
      const mockReturnRecord = {
        id: 605,
        orderId: 99101,
        isExchange: false,
        returnStatus: 'CANCELLED',
        returnWaybillNumber: 'REV-LATE-1',
        order: { ...mockOrder, status: 'DELIVERED' },
      };

      prismaStub.shipment.findFirst.mockResolvedValueOnce(null);
      prismaStub.return.findFirst.mockResolvedValueOnce(mockReturnRecord);
      prismaStub.return.update.mockResolvedValue({});

      vi.spyOn(velocityService, 'mapTrackingToShipmentStatus').mockReturnValueOnce({
        shipmentStatus: 'IN_TRANSIT',
        description: 'Late In Transit scan',
      });

      const req: any = {
        body: {
          event: 'shipment_status_changed',
          data: {
            tracking_number: 'REV-LATE-1',
            status: 'in_transit',
          },
        },
        headers: {},
      };

      const res: any = {
        status: (_code: number) => ({ json: (_d: any) => {} }),
      };

      await handleVelocityWebhook(req, res);

      // Verify returnStatus remains CANCELLED and order status is NOT touched
      expect(prismaStub.return.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 605 },
          data: expect.objectContaining({
            returnStatus: 'CANCELLED',
          }),
        })
      );
      const updateCalls = prismaStub.return.update.mock.calls;
      const lastCall = updateCalls[updateCalls.length - 1][0];
      expect(lastCall.data.order).toBeUndefined();
    });

    it('rolls back parent order to DELIVERED when reverse pickup is cancelled without replacement', async () => {
      const mockReturnRecord = {
        id: 604,
        orderId: 99101,
        isExchange: false,
        returnStatus: 'PICKUP_SCHEDULED',
        returnWaybillNumber: 'REV-CANCEL-1',
        order: { ...mockOrder, status: 'RETURN_REQUESTED' },
      };

      prismaStub.shipment.findFirst.mockResolvedValueOnce(null);
      prismaStub.return.findFirst.mockResolvedValueOnce(mockReturnRecord);
      prismaStub.return.update.mockResolvedValue({});

      vi.spyOn(velocityService, 'mapTrackingToShipmentStatus').mockReturnValueOnce({
        shipmentStatus: 'CANCELLED',
        description: 'Pickup cancelled by customer',
      });

      const req: any = {
        body: {
          event: 'shipment_status_changed',
          data: {
            tracking_number: 'REV-CANCEL-1',
            status: 'cancelled',
          },
        },
        headers: {},
      };

      let statusCode = 0;
      const res: any = {
        status: (code: number) => {
          statusCode = code;
          return {
            json: (_data: any) => {},
          };
        },
      };

      await handleVelocityWebhook(req, res);

      expect(statusCode).toBe(200);
      expect(prismaStub.return.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 604 },
          data: expect.objectContaining({
            returnStatus: 'CANCELLED',
            order: { update: { status: 'DELIVERED' } },
          }),
        })
      );
    });
  });
  describe('5. Exchange Forward Order Creation & Prepaid Received Return Refund (/agency-senior-developer)', () => {
    it('creates companion forward replacement order with revised size and status DISPATCHED', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);
      prismaStub.order.findFirst.mockResolvedValueOnce(null); // not exists yet
      prismaStub.shipment.findUnique.mockResolvedValueOnce(null);

      vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'VEL-REV-99101',
        shipmentId: 'SHI-REV-99',
        courierName: 'Velocity',
        raw: {},
      });

      vi.spyOn(velocityService, 'createExchangeForwardShipment').mockResolvedValueOnce({
        orderId: '26YOU99101-EX-FWD',
        shipmentId: 'SHI-FWD-99',
        awbCode: 'VEL-FWD-889900',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/fwd-889900.pdf',
      });

      vi.spyOn(shopifyService, 'registerExchangeOnShopify').mockResolvedValueOnce({
        success: true,
        shopifyReturnId: 'gid://shopify/Return/9900',
      });

      const createdReturnRow = {
        id: 701,
        orderId: 99101,
        isExchange: true,
        returnStatus: 'PICKUP_SCHEDULED',
        exchangeType: 'SIZE',
        exchangeVariantId: '5003',
        exchangeSku: 'KURTA-ANARKALI-XL',
        exchangeForwardAwb: 'VEL-FWD-889900',
        exchangeForwardStatus: 'PENDING',
        exchangeTitle: 'XL',
        carrier: 'Velocity',
        order: mockOrder,
        items: [{ orderItem: mockOrder.items[0], quantity: 1 }],
      };
      prismaStub.return.create.mockResolvedValueOnce(createdReturnRow);
      prismaStub.return.findUnique.mockResolvedValueOnce(createdReturnRow);
      prismaStub.return.update.mockResolvedValue({});
      prismaStub.order.update.mockResolvedValueOnce({});

      vi.spyOn(shopifyService, 'createExchangeForwardOrderOnShopify').mockResolvedValueOnce({
        shopifyOrderId: '19099102',
        shopifyOrderName: '#26YOU99101-EX-FWD',
        alreadyExisted: false,
      });
      vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValueOnce({ success: true } as any);

      const createdExchangeOrder = {
        id: 99102,
        shopifyOrderId: '19099102',
        shopifyOrderName: '#26YOU99101-EX-FWD',
        status: 'DISPATCHED',
      };
      prismaStub.order.create.mockResolvedValueOnce(createdExchangeOrder);

      const res = await returnService.createExchange(99101, {
        returnOrderItemId: 101,
        returnQuantity: 1,
        returnReason: 'Size exchange to XL',
        exchangeVariantId: '5003',
        exchangeSku: 'KURTA-ANARKALI-XL',
        exchangeTitle: 'XL',
        dispatchMode: 'IMMEDIATE',
        carrier: 'Velocity',
      });

      expect(res.returnId).toBe(701);
      expect(res.exchangeForwardAwb).toBe('VEL-FWD-889900');
      expect(res.exchangeForwardOrderId).toBe(99102);
      expect(res.exchangeForwardOrderName).toBe('#26YOU99101-EX-FWD');

      expect(prismaStub.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            shopifyOrderId: '19099102',
            shopifyOrderName: '#26YOU99101-EX-FWD',
            paymentMethod: 'EXCHANGE',
            totalAmount: 0,
            status: 'DISPATCHED',
            items: expect.objectContaining({
              create: expect.arrayContaining([
                expect.objectContaining({
                  variantTitle: 'XL',
                  sku: 'KURTA-ANARKALI-XL',
                  price: 0,
                }),
              ]),
            }),
          }),
        })
      );
    });

    it('approves QC and processes refund when approveQc: true is passed for received prepaid return', async () => {
      const mockPrepaidReturn = {
        id: 601,
        orderId: 99101,
        isExchange: false,
        returnStatus: 'QC_PENDING',
        returnWaybillNumber: '30100810012681',
        trackingStatus: 'DTO',
        qcStatus: null,
        refundStatus: 'NONE',
        order: {
          ...mockOrder,
          id: 99101,
          shopifyOrderName: '#26YOU5892',
          paymentMethod: 'Prepaid',
          financialStatus: 'paid',
          status: 'DELIVERED',
        },
        items: [
          {
            id: 11,
            returnId: 601,
            orderItemId: 101,
            quantity: 1,
            orderItem: mockOrder.items[0],
          },
        ],
      };

      prismaStub.return.findUnique.mockResolvedValueOnce(mockPrepaidReturn);
      prismaStub.return.update.mockResolvedValueOnce({ ...mockPrepaidReturn, qcStatus: 'APPROVED' });
      prismaStub.return.updateMany.mockResolvedValueOnce({ count: 1 }); // claim refund

      vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
        id: 99101,
        line_items: [{ id: 501, sku: 'KURTA-ANARKALI-M', quantity: 1, price: '799.00' }],
      } as any);

      vi.spyOn(shopifyService, 'createRefund').mockResolvedValueOnce({
        refundId: 'gid://shopify/Refund/88991',
        success: true,
        amount: 799,
        moneyMoved: true,
        alreadyRefunded: false,
      });

      const refundResult = await returnService.processRefund(601, false, null, true);

      expect(refundResult.success).toBe(true);
      expect(refundResult.refundAmount).toBe(799);
      expect(refundResult.shopifyRefundId).toBe('gid://shopify/Refund/88991');

      // Verify QC was approved automatically
      expect(prismaStub.return.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 601 },
          data: expect.objectContaining({
            qcStatus: 'APPROVED',
            returnStatus: 'RECEIVED',
          }),
        })
      );
    });

    it('rejects approveQc if return package has not yet arrived at warehouse', async () => {
      const mockNotReceivedReturn = {
        id: 605,
        orderId: 99101,
        isExchange: false,
        returnStatus: 'PICKUP_SCHEDULED',
        returnWaybillNumber: '30100810014232',
        trackingStatus: 'Scheduled',
        qcStatus: null,
        refundStatus: 'NONE',
        receivedAt: null,
        order: {
          ...mockOrder,
          shopifyOrderName: '#26YOU6052',
          paymentMethod: 'Prepaid',
          financialStatus: 'paid',
        },
        items: [],
      };

      prismaStub.return.findUnique.mockResolvedValueOnce(mockNotReceivedReturn);
      const res = await returnService.processRefund(605, false, null, true);

      expect(res.success).toBe(false);
      expect(res.error).toContain('because the package has not yet been received at the warehouse');
    });

    it('rejects refund on exchange return to prevent cash refund for size swap', async () => {
      prismaStub.return.findUnique.mockResolvedValueOnce({
        id: 602,
        orderId: 99101,
        isExchange: true,
        order: mockOrder,
        items: [],
      });

      const res = await returnService.processRefund(602, false, null, true);
      expect(res.success).toBe(false);
      expect(res.error).toContain('size exchange order; replacement item is fulfilled instead of a monetary refund');
    });

    it('rejects refund when order is already refunded (single-refund invariant)', async () => {
      prismaStub.return.findUnique.mockResolvedValueOnce({
        id: 603,
        orderId: 99101,
        isExchange: false,
        order: { ...mockOrder, financialStatus: 'refunded' },
        items: [],
      });

      const res = await returnService.processRefund(603, false, null, true);
      expect(res.success).toBe(false);
      expect(res.error).toContain('Only one refund per order is permitted');
    });

    it('warehouse scan on received exchange return does not trigger auto-refund', async () => {
      const mockExchangeReturn = {
        id: 606,
        orderId: 99101,
        isExchange: true,
        returnStatus: 'IN_TRANSIT',
        returnWaybillNumber: 'R2757220019VE0',
        order: mockOrder,
        items: [],
      };

      prismaStub.return.findFirst.mockResolvedValueOnce(mockExchangeReturn);
      prismaStub.return.update.mockResolvedValueOnce({
        ...mockExchangeReturn,
        returnStatus: 'RECEIVED',
        qcStatus: 'APPROVED',
      });

      const createRefundSpy = vi.spyOn(shopifyService, 'createRefund');

      const res = await returnService.scanReturn('R2757220019VE0', 'APPROVED', 'Size looks good');

      expect(res.refundProcessed).toBe(false);
      expect(res.isExchange).toBe(true);
      expect(res.message).toContain('Size replacement order will be dispatched');
      expect(createRefundSpy).not.toHaveBeenCalled();
    });

    it('retryFailedRefunds explicitly excludes exchange returns', async () => {
      prismaStub.return.updateMany.mockResolvedValueOnce({ count: 0 });
      prismaStub.return.findMany.mockResolvedValueOnce([]);

      await returnService.retryFailedRefunds();

      expect(prismaStub.return.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isExchange: false,
            refundStatus: 'FAILED',
          }),
        })
      );
    });

    it('orderService.processRtoRefund marks exchange order RTO_DELIVERED without issuing monetary refund', async () => {
      const orderService = (await import('../src/modules/orders/order.service')).default;
      const mockExchangeForwardOrder = {
        ...mockOrder,
        id: 99102,
        shopifyOrderName: '26YOU99101-EX-FWD',
        paymentMethod: 'EXCHANGE',
        tags: 'EXCHANGE_FORWARD, Parent:#26YOU99101',
        totalAmount: 0,
      };

      prismaStub.order.findUnique.mockResolvedValueOnce(mockExchangeForwardOrder);
      prismaStub.order.update.mockResolvedValueOnce({ ...mockExchangeForwardOrder, status: 'RTO_DELIVERED' });

      const createRefundSpy = vi.spyOn(shopifyService, 'createRefund');

      const res = await orderService.processRtoRefund(99102);

      expect(res.success).toBe(true);
      expect(res.message).toContain('Exchange forward order marked RTO Delivered');
      expect(createRefundSpy).not.toHaveBeenCalled();
      expect(prismaStub.order.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 99102 },
          data: { status: 'RTO_DELIVERED' },
        })
      );
    });
  });

  describe('6. Cross-Carrier Return & Velocity Non-Serviceable Fallback (/agency-senior-developer)', () => {
    const mockDelhiveryDeliveredOrder = {
      ...mockOrder,
      id: 6138,
      shopifyOrderName: '#26YOU6138',
      customerName: 'Khushbu Savla',
      customerPincode: '400080',
      status: 'DELIVERED',
      deliveredAt: new Date(),
      shipment: {
        id: 1471,
        orderId: 6138,
        waybillNumber: '30100810014000',
        courier: 'Delhivery',
        status: 'DELIVERED',
      },
      items: [
        {
          id: 2235,
          orderId: 6138,
          title: 'Navy Blue Embroidered Kurti',
          sku: 'BT248-Albela-Navy_XL',
          variantTitle: 'XL',
          quantity: 1,
          price: 1149,
          returnable: true,
        },
      ],
      returns: [],
    };

    it('creates return via Velocity for Delhivery forward order when Velocity is selected', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockDelhiveryDeliveredOrder);
      prismaStub.return.create.mockResolvedValueOnce({
        id: 801,
        orderId: 6138,
        carrier: 'Velocity',
        returnWaybillNumber: 'R2757220019VE0',
      });
      prismaStub.order.update.mockResolvedValueOnce({});

      const velSpy = vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'R2757220019VE0',
        shipmentId: 'SHI-REV-801',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/r801.pdf',
        raw: {},
      });

      const res = await returnService.createReturn(
        6138,
        'Size mismatch',
        [{ orderItemId: 2235, quantity: 1 }],
        { carrier: 'Velocity', triggerShopify: false }
      );

      expect(res.returnWaybill).toBe('R2757220019VE0');
      expect(res.pickupAutomatic).toBe(true);
      expect(velSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orderId: '26YOU6138-RET',
          forwardAwb: '30100810014000',
          pickupPincode: '400080',
        })
      );
      expect(prismaStub.return.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            carrier: 'Velocity',
            returnWaybillNumber: 'R2757220019VE0',
            forwardWaybill: '30100810014000',
          }),
        })
      );
    });

    it('automatically falls back to Velocity reverse pickup when Delhivery throws non-serviceable pincode exception', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockDelhiveryDeliveredOrder);
      prismaStub.return.create.mockResolvedValueOnce({
        id: 802,
        orderId: 6138,
        carrier: 'Velocity',
        returnWaybillNumber: 'R2757220019VE0',
      });
      prismaStub.order.update.mockResolvedValueOnce({});

      delhiveryStub.createReturnShipment.mockRejectedValueOnce(
        new Error("Crashing while saving package due to exception '400080 is non serviceable pincode'. Package might have been partially saved.")
      );

      const velSpy = vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'R2757220019VE0',
        shipmentId: 'SHI-REV-802',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/r802.pdf',
        raw: {},
      });

      const res = await returnService.createReturn(
        6138,
        'Size mismatch',
        [{ orderItemId: 2235, quantity: 1 }],
        { carrier: 'Delhivery', triggerShopify: false }
      );

      expect(res.returnWaybill).toBe('R2757220019VE0');
      expect(res.pickupAutomatic).toBe(true);
      expect(delhiveryStub.createReturnShipment).toHaveBeenCalled();
      expect(velSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          orderId: '26YOU6138-RET',
          forwardAwb: '30100810014000',
          pickupPincode: '400080',
        })
      );
      expect(prismaStub.return.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            carrier: 'Velocity',
            returnWaybillNumber: 'R2757220019VE0',
          }),
        })
      );
    });

    it('falls back to Velocity in exchange reverse leg when Delhivery reports non-serviceable pincode', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockDelhiveryDeliveredOrder);
      prismaStub.order.findFirst.mockResolvedValueOnce(null);
      prismaStub.shipment.findUnique.mockResolvedValueOnce(null);

      delhiveryStub.createReturnShipment.mockRejectedValueOnce(
        new Error("Crashing while saving package due to exception '400080 is non serviceable pincode'. Package might have been partially saved.")
      );

      vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'R2757220019VE0',
        shipmentId: 'SHI-REV-803',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/r803.pdf',
        raw: {},
      });

      vi.spyOn(velocityService, 'createExchangeForwardShipment').mockResolvedValueOnce({
        orderId: '26YOU6138-EX-FWD',
        shipmentId: 'SHI-FWD-803',
        awbCode: 'VEL-FWD-6138',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/fwd-6138.pdf',
      });

      vi.spyOn(shopifyService, 'registerExchangeOnShopify').mockResolvedValueOnce({
        success: true,
        shopifyReturnId: 'gid://shopify/Return/6138',
      });

      prismaStub.return.create.mockResolvedValueOnce({
        id: 803,
        orderId: 6138,
        isExchange: true,
        carrier: 'Velocity',
        exchangeForwardAwb: 'VEL-FWD-6138',
      });
      prismaStub.order.update.mockResolvedValueOnce({});
      prismaStub.order.create.mockResolvedValueOnce({ id: 99103, shopifyOrderName: '26YOU6138-EX-FWD' });

      const res = await returnService.createExchange(6138, {
        returnOrderItemId: 2235,
        returnQuantity: 1,
        returnReason: 'Size exchange',
        exchangeVariantId: '47015814660295',
        exchangeSku: 'BT248-Albela-Navy_XXL',
        exchangeTitle: 'XXL',
        dispatchMode: 'IMMEDIATE',
        carrier: 'Delhivery',
      });

      expect(res.returnId).toBe(803);
      expect(res.exchangeForwardAwb).toBe('VEL-FWD-6138');
      expect(delhiveryStub.createReturnShipment).toHaveBeenCalled();
    });

    it('carrierTrackingUrl resolves Velocity reverse AWBs starting with R to velocityshipping.in', async () => {
      const { carrierTrackingUrl } = await import('../frontend/src/shared/lib');
      const url = carrierTrackingUrl(null, 'R2757220019VE0');
      expect(url).toBe('https://www.velocityshipping.in/track/R2757220019VE0');
    });
  });

  describe('SKU change exchange workflow & listings validation', () => {
    it('shopifyService.searchExchangeSkus finds matching variants by SKU/title', async () => {
      const mockGqlVariants = [
        {
          id: 'gid://shopify/ProductVariant/778899',
          sku: '26YOU-RED-M',
          title: 'M',
          price: '899.00',
          inventoryQuantity: 5,
          availableForSale: true,
          product: { id: 'gid://shopify/Product/1234', title: 'Printed Cotton Kurti Red' },
          image: { url: 'https://cdn.shopify.com/red.jpg' },
        },
      ];

      vi.spyOn(shopifyService, 'graphql').mockResolvedValueOnce({
        productVariants: {
          nodes: mockGqlVariants,
        },
      } as any);

      const res = await shopifyService.searchExchangeSkus('26YOU');
      expect(res.length).toBe(1);
      expect(res[0].sku).toBe('26YOU-RED-M');
      expect(res[0].variantId).toBe('778899');
      expect(res[0].title).toBe('Printed Cotton Kurti Red');
      expect(res[0].price).toBe(899);
      expect(res[0].inventoryQuantity).toBe(5);
    });

    it('shopifyService.validateExchangeSku validates against listings or rejects missing SKU', async () => {
      vi.spyOn(shopifyService, 'searchExchangeSkus').mockResolvedValueOnce([
        {
          variantId: '778899',
          gid: 'gid://shopify/ProductVariant/778899',
          sku: '26YOU-RED-M',
          title: 'Printed Cotton Kurti Red',
          variantTitle: 'M',
          price: 899,
          inventoryQuantity: 5,
          availableForSale: true,
        },
      ]);

      const validResult = await shopifyService.validateExchangeSku('26YOU-RED-M');
      expect(validResult.valid).toBe(true);

      const emptyResult = await shopifyService.validateExchangeSku('');
      expect(emptyResult.valid).toBe(false);

      const notFoundSpy = vi.spyOn(shopifyService, 'searchExchangeSkus')
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      const notFoundResult = await shopifyService.validateExchangeSku('NON-EXISTENT-SKU');
      expect(notFoundResult.valid).toBe(false);
      expect(notFoundResult.error).toContain('not found in the product listings');
      expect(notFoundSpy).toHaveBeenCalledWith('sku:"NON-EXISTENT-SKU"');
      expect(notFoundSpy).toHaveBeenCalledWith('NON-EXISTENT-SKU');
    });

    it('shopifyService.validateExchangeSku rejects unavailable variants and mismatched variant IDs', async () => {
      vi.spyOn(shopifyService, 'searchExchangeSkus').mockResolvedValueOnce([
        {
          variantId: '778899',
          gid: 'gid://shopify/ProductVariant/778899',
          sku: '26YOU-RED-M',
          title: 'Printed Cotton Kurti Red',
          variantTitle: 'M',
          price: 899,
          availableForSale: false,
        },
      ]);
      const unavailResult = await shopifyService.validateExchangeSku('26YOU-RED-M');
      expect(unavailResult.valid).toBe(false);
      expect(unavailResult.error).toContain('unavailable for sale');

      vi.spyOn(shopifyService, 'searchExchangeSkus').mockResolvedValueOnce([
        {
          variantId: '778899',
          gid: 'gid://shopify/ProductVariant/778899',
          sku: '26YOU-RED-M',
          title: 'Printed Cotton Kurti Red',
          variantTitle: 'M',
          price: 899,
          availableForSale: true,
        },
      ]);
      const mismatchResult = await shopifyService.validateExchangeSku('26YOU-RED-M', '999999');
      expect(mismatchResult.valid).toBe(false);
      expect(mismatchResult.error).toContain('does not match');
    });

    it('shopifyService.validateExchangeSku falls back to local catalog when Shopify search throws', async () => {
      vi.spyOn(shopifyService, 'searchExchangeSkus').mockRejectedValueOnce(new Error('Shopify search network timeout'));
      prismaStub.orderItem.findFirst.mockResolvedValueOnce({
        id: 101,
        sku: 'OFFLINE-SKU',
        title: 'Offline Kurta',
        shopifyVariantId: 'gid://shopify/ProductVariant/556677',
        price: 999,
      });

      const fallbackResult = await shopifyService.validateExchangeSku('OFFLINE-SKU');
      expect(fallbackResult.valid).toBe(true);
      expect(fallbackResult.variantId).toBe('556677');
      expect(fallbackResult.sku).toBe('OFFLINE-SKU');
    });

    it('creates SKU exchange successfully when valid SKU is selected and records exchangeType SKU', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce({
        ...mockOrder,
        status: 'DELIVERED',
        shipment: { courier: 'Velocity', waybillNumber: 'V99101', status: 'DELIVERED' },
      });

      vi.spyOn(shopifyService, 'validateExchangeSku').mockResolvedValueOnce({ valid: true });

      vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'R-SKU-99101',
        shipmentId: 'SHI-REV-99101',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/r-sku.pdf',
        raw: {},
      });

      const forwardSpy = vi.spyOn(velocityService, 'createExchangeForwardShipment').mockResolvedValueOnce({
        orderId: '26YOU99101-EX-FWD',
        shipmentId: 'SHI-FWD-99101',
        awbCode: 'VEL-FWD-SKU-99101',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/fwd-sku.pdf',
      });

      vi.spyOn(shopifyService, 'registerExchangeOnShopify').mockResolvedValueOnce({
        success: true,
        shopifyReturnId: 'gid://shopify/Return/99101',
      });

      let createdPayload: any = null;
      prismaStub.return.create.mockImplementationOnce(async (args: any) => {
        createdPayload = args.data;
        return {
          id: 991,
          orderId: mockOrder.id,
          isExchange: true,
          exchangeType: 'SKU',
          exchangeSku: '26YOU-BLUE-XL',
          exchangeTitle: 'Printed Blue Kurta (XL)',
          carrier: 'Velocity',
          exchangeForwardAwb: 'VEL-FWD-SKU-99101',
        };
      });
      prismaStub.order.update.mockResolvedValueOnce({});
      prismaStub.order.create.mockResolvedValueOnce({ id: 99199, shopifyOrderName: '26YOU99101-EX-FWD' });

      const res = await returnService.createExchange(mockOrder.id, {
        returnOrderItemId: 101,
        returnQuantity: 1,
        returnReason: 'Exchange with another design/SKU',
        exchangeType: 'SKU',
        exchangeVariantId: '889900',
        exchangeSku: '26YOU-BLUE-XL',
        exchangeTitle: 'Printed Blue Kurta (XL)',
        dispatchMode: 'IMMEDIATE',
        carrier: 'Velocity',
      });

      expect(res.returnId).toBe(991);
      expect(res.exchangeForwardAwb).toBe('VEL-FWD-SKU-99101');
      expect(createdPayload.exchangeType).toBe('SKU');
      expect(createdPayload.exchangeSku).toBe('26YOU-BLUE-XL');

      // Verify that replacement title was forwarded into Velocity shipment
      expect(forwardSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          exchangeItem: expect.objectContaining({
            name: 'Printed Blue Kurta (XL)',
            sku: '26YOU-BLUE-XL',
          }),
        })
      );
    });

    it('rejects SKU exchange when exchangeSku is invalid or missing from listings', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce({
        ...mockOrder,
        status: 'DELIVERED',
        shipment: { courier: 'Velocity', waybillNumber: 'V99101', status: 'DELIVERED' },
      });

      vi.spyOn(shopifyService, 'validateExchangeSku').mockResolvedValueOnce({
        valid: false,
        error: 'Exchange SKU "INVALID-SKU" is not found in Shopify listings.',
      });

      await expect(
        returnService.createExchange(mockOrder.id, {
          returnOrderItemId: 101,
          returnQuantity: 1,
          returnReason: 'Exchange with another design/SKU',
          exchangeType: 'SKU',
          exchangeSku: 'INVALID-SKU',
        })
      ).rejects.toThrow('Exchange SKU "INVALID-SKU" is not found in Shopify listings.');
    });

    it('registers /orders/exchange-sku-search ahead of /orders/:id to prevent route shadowing', async () => {
      const apiRoutes = (await import('../src/routes/api')).default;
      const stack = (apiRoutes as any).stack || [];
      const searchIndex = stack.findIndex((l: any) => l.route?.path === '/orders/exchange-sku-search');
      const orderIdIndex = stack.findIndex((l: any) => l.route?.path === '/orders/:id');

      expect(searchIndex).toBeGreaterThan(-1);
      expect(orderIdIndex).toBeGreaterThan(-1);
      expect(searchIndex).toBeLessThan(orderIdIndex);
    });
  });

  describe('7. Shopify <OrderID>-EX-FWD (₹0) + Pickup Gate + Dispatch Tab + #26YOU6924 Catch-up', () => {
    it('blocks creating -EX-FWD in Shopify and Dispatch tab before original return pickup is done', async () => {
      prismaStub.order.findUnique.mockResolvedValueOnce(mockOrder);

      vi.spyOn(velocityService, 'createReverseShipment').mockResolvedValueOnce({
        awbCode: 'VELR1947751058',
        shipmentId: 'SHI-REV-6924',
        courierName: 'Velocity',
        labelUrl: 'https://cdn.velocity.in/labels/rev.pdf',
        raw: {},
      });
      const shopifyFwdSpy = vi.spyOn(shopifyService, 'createExchangeForwardOrderOnShopify');
      vi.spyOn(shopifyService, 'registerExchangeOnShopify').mockResolvedValueOnce({
        success: true,
        shopifyReturnId: 'gid://shopify/Return/6924',
      });

      prismaStub.return.create.mockResolvedValueOnce({
        id: 6924,
        orderId: 99101,
        isExchange: true,
        returnStatus: 'PICKUP_SCHEDULED',
        exchangeForwardStatus: 'PENDING',
        exchangeDispatchMode: 'ON_PICKUP',
        returnWaybillNumber: 'VELR1947751058',
        carrier: 'Velocity',
      });
      prismaStub.order.update.mockResolvedValueOnce({});

      const result = await returnService.createExchange(99101, {
        returnOrderItemId: 101,
        returnQuantity: 1,
        returnReason: 'Size mismatch',
        exchangeVariantId: '5002',
        exchangeTitle: 'XL',
      });

      expect(result.dispatchMode).toBe('ON_PICKUP');
      expect(result.exchangeForwardOrderId).toBeNull();
      expect(shopifyFwdSpy).not.toHaveBeenCalled();
      expect(prismaStub.order.create).not.toHaveBeenCalled();

      prismaStub.return.findUnique.mockResolvedValueOnce({
        id: 6924,
        isExchange: true,
        returnStatus: 'PICKUP_SCHEDULED',
        pickedUpAt: null,
        exchangeForwardStatus: 'PENDING',
        order: { ...mockOrder, shopifyOrderName: '#26YOU6924', shopifyOrderNumber: 6924 },
        items: [],
      });
      const prePickup = await returnService.provisionExchangeForwardOrder(6924, { requirePickupDone: true });
      expect(prePickup.created).toBe(false);
      expect(shopifyFwdSpy).not.toHaveBeenCalled();
    });

    it('creates ₹0 #26YOU6924-EX-FWD on Shopify via orderCreate and syncs AWB back when dispatched', async () => {
      vi.spyOn(shopifyService, 'graphql')
        .mockResolvedValueOnce({ orders: { nodes: [] } } as any)
        .mockResolvedValueOnce({
          orderCreate: {
            userErrors: [],
            order: {
              id: 'gid://shopify/Order/19099996924',
              legacyResourceId: '19099996924',
              name: '#26YOU6924-EX-FWD',
              createdAt: '2026-12-24T06:00:00Z',
              totalPriceSet: { shopMoney: { amount: '0.00', currencyCode: 'INR' } },
            },
          },
        } as any);
      vi.spyOn(shopifyService, 'fetchOrder').mockResolvedValueOnce({
        id: 19079003177159,
        name: '#26YOU6924',
        email: 'buyer@youthnic.shop',
        currency: 'INR',
        customer: { id: 99887766, first_name: 'Riya', last_name: 'Patel', email: 'buyer@youthnic.shop' },
        shipping_address: {
          first_name: 'Riya',
          last_name: 'Patel',
          address1: '12 Ring Road',
          city: 'Surat',
          province: 'Gujarat',
          province_code: 'GJ',
          zip: '395002',
          country_code: 'IN',
          phone: '9876543210',
        },
        billing_address: null,
      } as any);

      const created = await shopifyService.createExchangeForwardOrderOnShopify({
        parentShopifyOrderId: '19079003177159',
        parentOrderName: '#26YOU6924',
        exchangeItem: {
          variantId: '47015814660295',
          sku: 'KURTA-XL',
          title: 'Cotton Kurta',
          variantTitle: 'XL',
          quantity: 1,
        },
        tags: ['#CONFIRMED', '#DISPATCH_THIS'],
      });

      expect(created.shopifyOrderId).toBe('19099996924');
      expect(created.shopifyOrderName).toBe('#26YOU6924-EX-FWD');
      expect(created.alreadyExisted).toBe(false);

      const gqlCall = vi.mocked(shopifyService.graphql).mock.calls[1];
      const vars = gqlCall[1] as any;
      expect(vars.order.name).toBe('#26YOU6924-EX-FWD');
      expect(vars.order.financialStatus).toBe('PAID');
      expect(vars.order.lineItems[0].priceSet.shopMoney.amount).toBe('0.00');
      expect(vars.order.tags).toEqual(expect.arrayContaining(['EXCHANGE_FORWARD', 'REPLACEMENT', '#CONFIRMED', '#DISPATCH_THIS']));

      const { classifyOrderTab } = await import('../src/modules/orders/order-tabs');
      const { syncExchangeForwardAwbForReplacement } = await import('../src/modules/returns/return-tracking');

      const tab = classifyOrderTab({
        status: 'DISPATCH_PENDING',
        paymentMethod: 'EXCHANGE',
        financialStatus: 'paid',
        tags: 'EXCHANGE_FORWARD, REPLACEMENT, #CONFIRMED, #DISPATCH_THIS',
      } as any);
      expect(tab).toBe('dispatch');

      prismaStub.return.findFirst.mockResolvedValueOnce({
        id: 6924,
        exchangeForwardAwb: null,
        exchangeForwardStatus: 'READY_FOR_DISPATCH',
      });
      prismaStub.return.update.mockResolvedValueOnce({});

      await syncExchangeForwardAwbForReplacement(
        {
          shopifyOrderId: '19099996924',
          shopifyOrderName: '#26YOU6924-EX-FWD',
          paymentMethod: 'EXCHANGE',
          tags: 'EXCHANGE_FORWARD, Parent:26YOU6924',
        },
        'VELP9996924'
      );

      expect(prismaStub.return.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            order: expect.objectContaining({ shopifyOrderName: { in: ['26YOU6924', '#26YOU6924'] } }),
          }),
        })
      );
      expect(prismaStub.return.update).toHaveBeenCalledWith({
        where: { id: 6924 },
        data: { exchangeForwardAwb: 'VELP9996924', exchangeForwardStatus: 'DISPATCHED' },
      });
    });

    it('triggers -EX-FWD provisioning via Delhivery/poll applyReturnCarrierScan and catch-up >= 26YOU6924', async () => {
      const { applyReturnCarrierScan } = await import('../src/modules/returns/return-tracking');
      const pickedReturn = {
        id: 6925,
        orderId: 69250,
        isExchange: true,
        returnStatus: 'PICKUP_SCHEDULED',
        pickedUpAt: null,
        exchangeForwardStatus: 'PENDING',
        returnWaybillNumber: 'DELH-REV-6925',
        exchangeVariantId: '5009',
        exchangeSku: 'SKU-6925-L',
        exchangeTitle: 'L',
        carrier: 'Delhivery',
        trackingHistory: [],
        order: { ...mockOrder, id: 69250, shopifyOrderId: '19079996925', shopifyOrderName: '#26YOU6925', shopifyOrderNumber: 6925 },
        items: [],
      };
      prismaStub.return.findFirst.mockResolvedValueOnce(pickedReturn);
      prismaStub.return.findUnique.mockResolvedValueOnce({ ...pickedReturn, returnStatus: 'PICKED_UP', pickedUpAt: new Date() });
      prismaStub.order.findFirst.mockResolvedValueOnce(null);
      prismaStub.order.create.mockResolvedValueOnce({ id: 996925, shopifyOrderId: '1908886925', shopifyOrderName: '#26YOU6925-EX-FWD', status: 'DISPATCH_PENDING' });
      vi.spyOn(shopifyService, 'createExchangeForwardOrderOnShopify').mockResolvedValueOnce({
        shopifyOrderId: '1908886925',
        shopifyOrderName: '#26YOU6925-EX-FWD',
        alreadyExisted: false,
      });
      vi.spyOn(shopifyService, 'addOrderTags').mockResolvedValueOnce({ success: true } as any);

      await applyReturnCarrierScan('DELH-REV-6925', {
        statusType: 'PU',
        status: 'Picked Up',
        location: 'Surat',
        remarks: 'Reverse pickup completed',
        scannedAt: new Date(),
      });

      expect(prismaStub.order.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ shopifyOrderName: '#26YOU6925-EX-FWD', status: 'DISPATCH_PENDING', totalAmount: 0 }),
        })
      );

      prismaStub.return.findMany.mockResolvedValueOnce([{ id: 6924 }]);
      const provSpy = vi.spyOn(returnService, 'provisionExchangeForwardOrder').mockResolvedValueOnce({ created: true });
      const count = await returnService.syncPendingExchangeForwardOrders();
      expect(count).toBe(1);
      expect(provSpy).toHaveBeenCalledWith(6924, { requirePickupDone: true });
    });
  });
});
