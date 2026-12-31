import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub, velocityStub, delhiveryStub, shopifyStub, notifyStub, trackingStub } = vi.hoisted(() => ({
  prismaStub: {
    order: { findUnique: vi.fn(), findMany: vi.fn(async () => []), update: vi.fn(async () => ({})) },
    shipment: { findMany: vi.fn(async () => []), update: vi.fn(async () => ({})) },
    syncLog: { create: vi.fn(async () => ({ id: 1 })), findMany: vi.fn(async () => []) },
  },
  velocityStub: {
    submitNdrAction: vi.fn(),
    fetchOpenNdrShipments: vi.fn(),
    trackShipmentsBulk: vi.fn(),
    trackShipment: vi.fn(),
    getForwardOrderDetails: vi.fn(),
    extractVelocityShipmentOrderIds: vi.fn(() => []),
  },
  delhiveryStub: {
    ndrAction: vi.fn(),
    trackShipment: vi.fn(),
    calculateRateCardMatrix: vi.fn(() => ({ totalAmount: 90, zone: 'Zone B', zoneCode: 'B' })),
  },
  shopifyStub: {
    updateOrderTags: vi.fn(async () => ({ success: true })),
  },
  notifyStub: {
    sendCustomMessage: vi.fn(async () => ({ success: true })),
    notifyRtoInitiated: vi.fn(async () => undefined),
  },
  trackingStub: {
    applyVelocityResult: vi.fn(async () => ({ progressed: true, shipment: {} })),
    syncShipmentTracking: vi.fn(async () => ({ shipment: { status: 'DELIVERED' } })),
  },
}));

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/velocity/velocity.service', () => ({
  default: velocityStub,
  extractVelocityShipmentOrderIds: velocityStub.extractVelocityShipmentOrderIds,
}));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));
vi.mock('../src/modules/shopify/shopify.service', () => ({ default: shopifyStub }));
vi.mock('../src/modules/notifications/notification.service', () => ({ default: notifyStub }));
vi.mock('../src/modules/tracking/tracking.service', () => ({ default: trackingStub }));

import orderService from '../src/modules/orders/order.service';
import { config } from '../src/config';

function makeVelocityOrder(over: Record<string, any> = {}) {
  return {
    id: 701,
    shopifyOrderId: '99701',
    shopifyOrderName: '#26YOU6940',
    shopifyOrderNumber: 6940,
    customerName: 'Riya Shah',
    customerPhone: '9876543210',
    customerAddress: '12 Linking Road',
    customerCity: 'Mumbai',
    customerState: 'Maharashtra',
    customerPincode: '400050',
    totalAmount: 1344,
    currency: 'INR',
    paymentMethod: 'COD',
    financialStatus: 'pending',
    fulfillmentStatus: 'fulfilled',
    tags: 'COD, COD_CONFIRMED',
    status: 'FAILED_DELIVERY',
    shopifyCreatedAt: '2026-12-13T10:00:00Z',
    shipment: {
      id: 801,
      orderId: 701,
      waybillNumber: 'VELC9988399973',
      courier: 'Velocity',
      status: 'FAILED',
      trackingStatus: 'Delivery Attempt Failed (NDR) · Consignee not available',
      trackingLocation: 'Aurangabad Hub',
      trackingUpdatedAt: new Date('2026-12-20T08:00:00Z'),
      trackingHistory: [
        { activity: 'Delivery Attempt Failed (NDR)', remark: 'Consignee not available', location: 'Aurangabad', date: '2026-12-20T08:00:00Z' },
      ],
      trackingLogs: [],
    },
    returns: [],
    notifications: [],
    ...over,
  };
}

describe('Orders NDR resolution, Velocity API routing, and sync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.velocity.apiToken = 'test-vel-token';
    config.delhivery.apiToken = 'test-del-token';
  });

  it('routes Velocity EDIT_DETAILS to /reattempt and updates order phone/address on success', async () => {
    const order = makeVelocityOrder();
    prismaStub.order.findUnique.mockResolvedValue(order);
    velocityStub.submitNdrAction.mockResolvedValue({ success: true, endpoint: '/custom/api/v1/reattempt', message: 'Reattempt initiated' });

    const res = await orderService.handleNdrAction(701, 'EDIT_DETAILS', {
      phone: '9988776655',
      address: '45 Hill Road, Bandra West',
      landmark: 'Near Mehboob Studio',
      notes: 'Evening 5-7pm',
    });

    expect(velocityStub.submitNdrAction).toHaveBeenCalledWith({
      awb: 'VELC9988399973',
      action: 'reattempt',
      phone: '9988776655',
      address: '45 Hill Road, Bandra West',
      landmark: 'Near Mehboob Studio',
      remarks: 'Evening 5-7pm',
    });
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 701 },
      data: { customerPhone: '9988776655', customerAddress: '45 Hill Road, Bandra West' },
    });
    expect(res).toMatchObject({ success: true, courier: 'Velocity' });
  });

  it('propagates Velocity NDR rejection loudly instead of faking success', async () => {
    prismaStub.order.findUnique.mockResolvedValue(makeVelocityOrder());
    velocityStub.submitNdrAction.mockRejectedValue(new Error('Velocity reattempt failed: More than 2 attempts completed'));

    await expect(orderService.handleNdrAction(701, 'RE-ATTEMPT')).rejects.toThrow('More than 2 attempts completed');
    expect(prismaStub.syncLog.create).not.toHaveBeenCalled();
  });

  it('rejects Delhivery-only DEFER_DLV on Velocity orders and blocks actions on already RTO_INITIATED orders', async () => {
    prismaStub.order.findUnique.mockResolvedValue(makeVelocityOrder());
    await expect(
      orderService.handleNdrAction(701, 'DEFER_DLV', { deferredDate: '2026-12-23' })
    ).rejects.toThrow('Deferred delivery date is only supported on Delhivery shipments');

    prismaStub.order.findUnique.mockResolvedValue(makeVelocityOrder({ status: 'RTO_INITIATED', shipment: { status: 'RTO', waybillNumber: 'VELC1207524659', courier: 'Velocity' } }));
    await expect(orderService.handleNdrAction(701, 'RE-ATTEMPT')).rejects.toThrow('RTO is already initiated');
  });

  it('initiates RTO on Velocity via /initiate-rto and marks DB RTO_INITIATED', async () => {
    prismaStub.order.findUnique.mockResolvedValue(makeVelocityOrder());
    velocityStub.submitNdrAction.mockResolvedValue({ success: true, endpoint: '/custom/api/v1/initiate-rto', message: 'RTO initiated' });

    const res = await orderService.handleNdrAction(701, 'RTO', 'Customer refused parcel');
    expect(velocityStub.submitNdrAction).toHaveBeenCalledWith({
      awb: 'VELC9988399973',
      action: 'rto',
      remarks: 'Customer refused parcel',
    });
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 701 },
      data: { status: 'RTO_INITIATED' },
    });
    expect(res).toMatchObject({ success: true, courier: 'Velocity' });
    // The customer hears through the RTO template, never with the internal note.
    expect(notifyStub.notifyRtoInitiated).toHaveBeenCalledWith(expect.objectContaining({ id: 701 }), 'VELC9988399973');
  });

  it('routes Delhivery DEFER_DLV through delhiveryService.ndrAction and returns UPL id', async () => {
    prismaStub.order.findUnique.mockResolvedValue({
      ...makeVelocityOrder(),
      shipment: {
        id: 802,
        orderId: 701,
        waybillNumber: '30100810099999',
        courier: 'Delhivery',
        status: 'FAILED',
        trackingStatus: 'Undelivered',
      },
    });
    delhiveryStub.ndrAction.mockResolvedValue({ success: true, uplId: 'UPL-4455' });

    const res = await orderService.handleNdrAction(701, 'DEFER_DLV', { deferredDate: '2026-12-23', notes: 'Buyer traveling' });
    expect(delhiveryStub.ndrAction).toHaveBeenCalledWith('30100810099999', 'DEFER_DLV', {
      deferredDate: '2026-12-23',
      phone: undefined,
      address: undefined,
    });
    expect(res).toMatchObject({ success: true, courier: 'Delhivery', uplId: 'UPL-4455' });
  });

  it('returns live NDR details with supportedActions tailored to Velocity vs closed RTO', async () => {
    prismaStub.order.findUnique.mockResolvedValue(makeVelocityOrder());
    velocityStub.trackShipment.mockResolvedValue({
      awb: 'VELC9988399973',
      shipmentStatus: 'ndr_raised',
      currentStatus: 'NDR Raised',
      ndrReason: 'Phone unreachable',
      attemptsCount: 2,
      subCarrier: 'Ekart Standard',
      activities: [{ date: '2026-12-20T08:00:00Z', activity: 'NDR Raised', location: 'Mumbai Hub', remark: 'Phone unreachable' }],
    });
    velocityStub.getForwardOrderDetails.mockResolvedValue({ courier_name: 'Ekart Standard', attempts_count: 2 });

    const details = await orderService.getOrderNdrDetails(701, true);
    expect(details).toMatchObject({
      orderId: 701,
      courier: 'Velocity',
      subCarrier: 'Ekart Standard',
      isActiveNdr: true,
      ndrReason: 'Phone unreachable',
      attemptsCount: 2,
      maxReattempts: 2,
      supportedActions: ['RE-ATTEMPT', 'EDIT_DETAILS', 'RTO'],
    });
  });

  it('syncs active Velocity NDRs and clears drifted shipments that moved out of ndr_raised', async () => {
    const activeNdr = makeVelocityOrder({ id: 701 });
    const staleMovedToRto = makeVelocityOrder({
      id: 702,
      shopifyOrderName: '#26YOU6970',
      shipment: {
        id: 802,
        orderId: 702,
        waybillNumber: 'VELC1207524659',
        courier: 'Velocity',
        status: 'FAILED',
        trackingStatus: 'Delivery Attempt Failed',
      },
    });

    prismaStub.order.findMany
      .mockResolvedValueOnce([activeNdr, staleMovedToRto])
      .mockResolvedValueOnce([activeNdr]);
    prismaStub.shipment.findMany.mockResolvedValue([activeNdr.shipment, staleMovedToRto.shipment]);
    velocityStub.fetchOpenNdrShipments.mockResolvedValue([
      { awb: 'VELC9988399973', orderIds: ['#26YOU6940'], status: 'ndr_raised', ndrReason: 'Consignee unavailable', attemptsCount: 1 },
    ]);
    velocityStub.trackShipmentsBulk.mockResolvedValue({
      VELC9988399973: { awb: 'VELC9988399973', shipmentStatus: 'ndr_raised', currentStatus: 'NDR Raised', activities: [] },
      VELC1207524659: { awb: 'VELC1207524659', shipmentStatus: 'rto_initiated', currentStatus: 'RTO Initiated', activities: [] },
    });

    const syncRes = await orderService.syncNdrStatuses();
    expect(trackingStub.applyVelocityResult).toHaveBeenCalledTimes(2);
    expect(syncRes).toMatchObject({
      checked: 2,
      velocityOpenNdrs: 1,
      activeNdrs: 1,
      byCourier: { velocity: 1, delhivery: 0 },
    });
  });

  it('blocks closed RETURN_REQUESTED orders, unknown couriers, avoids duplicating Velocity landmark into address, and forwards Delhivery landmark', async () => {
    prismaStub.order.findUnique.mockResolvedValueOnce(
      makeVelocityOrder({ status: 'RETURN_REQUESTED', shipment: { status: 'DELIVERED', courier: 'Velocity', waybillNumber: 'VEL1' } })
    );
    await expect(orderService.handleNdrAction(701, 'RE-ATTEMPT')).rejects.toThrow('closed and cannot accept NDR actions');

    prismaStub.order.findUnique.mockResolvedValueOnce(
      makeVelocityOrder({ shipment: { id: 809, orderId: 701, courier: 'Shadowfax', waybillNumber: 'SFX999', status: 'FAILED' } })
    );
    await expect(orderService.handleNdrAction(701, 'RE-ATTEMPT')).rejects.toThrow('only supported for Velocity and Delhivery shipments');

    prismaStub.order.findUnique.mockResolvedValueOnce(makeVelocityOrder());
    velocityStub.submitNdrAction.mockResolvedValueOnce({ success: true, endpoint: '/custom/api/v1/reattempt', message: 'OK' });
    await orderService.handleNdrAction(701, 'EDIT_DETAILS', { landmark: 'Opposite Metro Gate' });
    expect(velocityStub.submitNdrAction).toHaveBeenLastCalledWith(
      expect.objectContaining({ address: undefined, landmark: 'Opposite Metro Gate' })
    );

    prismaStub.order.findUnique.mockResolvedValueOnce({
      ...makeVelocityOrder(),
      shipment: { id: 802, orderId: 701, waybillNumber: '30100810099999', courier: 'Delhivery', status: 'FAILED' },
    });
    delhiveryStub.ndrAction.mockResolvedValueOnce({ success: true, uplId: 'UPL-888' });
    await orderService.handleNdrAction(701, 'EDIT_DETAILS', { landmark: 'Near City Mall' });
    expect(delhiveryStub.ndrAction).toHaveBeenLastCalledWith('30100810099999', 'EDIT_DETAILS', {
      deferredDate: undefined,
      phone: undefined,
      address: '12 Linking Road, Near City Mall',
    });
  });
});
