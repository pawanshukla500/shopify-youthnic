import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  order: { findMany: vi.fn(), count: vi.fn() },
  shipment: { update: vi.fn(), updateMany: vi.fn() },
}));
const velocityMock = vi.hoisted(() => ({ getShipmentsList: vi.fn(), trackShipmentsBulk: vi.fn() }));

vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/modules/velocity/velocity.service', () => ({ default: velocityMock }));

import { dispatchSla, summarizeDispatchSla } from '../src/modules/orders/order-tabs';
import {
  betterReason,
  causeIn,
  classifyDeliveryFailure,
  velocityFailureReason,
} from '../src/modules/tracking/delivery-failure';
import { loadLeakage, refreshVelocityReasons } from '../src/modules/tracking/leakage.service';

const NOW = new Date('2026-03-10T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

const order = (over: any = {}) => ({
  id: 1,
  shopifyOrderName: '#26YOU1001',
  status: 'NEW',
  paymentMethod: 'Prepaid',
  financialStatus: 'paid',
  paymentVerified: true,
  tags: '',
  totalAmount: 999,
  shopifyCreatedAt: hoursAgo(30),
  dispatchedAt: null,
  customerName: 'Aarav Mehta',
  customerCity: 'Surat',
  customerPincode: '395002',
  shipment: null,
  returns: [],
  ...over,
});
const cod = (tags: string, hours: number) =>
  order({ paymentMethod: 'COD', financialStatus: 'pending', paymentVerified: false, tags, shopifyCreatedAt: hoursAgo(hours) });

const shipment = (over: any = {}) => ({
  id: 7,
  courier: 'Velocity',
  waybillNumber: 'VEL1001',
  status: 'RTO',
  trackingStatus: 'Return to Origin Initiated',
  trackingUpdatedAt: hoursAgo(1),
  trackingHistory: [],
  trackingLogs: [],
  failureReason: null,
  faultSide: null,
  forwardCharge: 60,
  rtoCharge: 40,
  labelUrl: null,
  ...over,
});
const scan = (activity: string, h: number) => ({ activity, date: hoursAgo(h).toISOString() });
const returned = (history: any[], over: any = {}) =>
  order({ status: 'RTO_INITIATED', shipment: shipment({ trackingHistory: history, ...over }) });

describe('dispatch SLA', () => {
  it('gives prepaid 24h and confirmed COD 48h from order received', () => {
    expect(dispatchSla(order(), NOW)).toMatchObject({ kind: 'PREPAID', hours: 24, overdue: true, overdueHours: 6 });
    expect(dispatchSla(cod('COD_CONFIRMED', 30), NOW)).toMatchObject({ kind: 'COD', hours: 48, pending: true, overdue: false });
    expect(dispatchSla(cod('COD_CONFIRMED', 50), NOW)).toMatchObject({ overdue: true, overdueHours: 2 });
  });

  it('runs no clock on unconfirmed COD, keeps it running on a printed label, and stops at pickup', () => {
    expect(dispatchSla(cod('', 90), NOW)).toMatchObject({ pending: false, overdue: false });
    const labelled = order({ status: 'DISPATCHED', shipment: shipment({ status: 'CREATED', trackingStatus: 'Ready for Pickup' }) });
    expect(dispatchSla(labelled, NOW)).toMatchObject({ pending: true, overdue: true });
    const moving = order({ status: 'IN_TRANSIT', shipment: shipment({ status: 'IN_TRANSIT', trackingStatus: 'In Transit' }) });
    expect(dispatchSla(moving, NOW)).toMatchObject({ pending: false, overdue: false });
  });

  it('counts waiting and late orders by payment type', () => {
    const summary = summarizeDispatchSla([order(), cod('COD_CONFIRMED', 30), cod('', 90)], NOW);
    expect(summary).toEqual({ prepaid: { hours: 24, waiting: 1, late: 1 }, cod: { hours: 48, waiting: 1, late: 0 } });
  });
});

describe('delivery failure reading', () => {
  it('reads courier codes and prefers a reason that names a cause', () => {
    expect(causeIn('customer_not_available')).toBe('UNREACHABLE');
    expect(causeIn('address_incomplete')).toBe('ADDRESS');
    expect(causeIn('Shipment damaged in transit')).toBe('COURIER_OPS');
    expect(velocityFailureReason({ rto_reason: 'max_attempts', ndr_reason: ['customer_refused'] })).toBe('customer_refused');
    expect(velocityFailureReason({ sub_status: 'rto_in_transit' })).toBeNull();
    expect(betterReason('customer_refused', 'max_attempts')).toBe('customer_refused');
  });

  it('blames the courier for "not reachable" only when it never went out for delivery', () => {
    const out = returned([scan('RTO Initiated', 2), scan('Customer not available', 5), scan('Out for Delivery', 8), scan('Picked Up', 40)]);
    expect(classifyDeliveryFailure(out)).toMatchObject({ outcome: 'RTO_IN_TRANSIT', cause: 'UNREACHABLE', side: 'CUSTOMER' });
    const neverOut = returned([scan('RTO Initiated', 2), scan('Customer not available', 5), scan('In Transit', 20)]);
    expect(classifyDeliveryFailure(neverOut)).toMatchObject({ cause: 'UNREACHABLE', side: 'COURIER' });
  });

  it('does not count an out-for-delivery scan on the way back to the seller', () => {
    const history = [scan('Out for Delivery', 1), scan('RTO Initiated', 6), scan('Customer not available', 8), scan('In Transit', 20)];
    expect(classifyDeliveryFailure(returned(history))).toMatchObject({ cause: 'UNREACHABLE', side: 'COURIER' });
  });

  it('ignores trouble on the return leg, and lets the team override the side', () => {
    const history = [scan('Damaged in transit', 1), scan('RTO Initiated - refused by consignee', 6)];
    expect(classifyDeliveryFailure(returned(history))).toMatchObject({ cause: 'REFUSED', side: 'CUSTOMER', sideSource: 'AUTO' });
    expect(classifyDeliveryFailure(returned(history, { faultSide: 'OURS' }))).toMatchObject({ side: 'OURS', sideSource: 'MANUAL' });
    expect(classifyDeliveryFailure(returned([], { failureReason: null }))).toMatchObject({ cause: 'NOT_GIVEN', side: 'UNKNOWN' });
  });

  it('flags a late hand-over and drops parcels delivered after an NDR', () => {
    const late = returned([scan('Picked Up', 1)], { failureReason: 'address_incomplete' });
    expect(classifyDeliveryFailure(late)).toMatchObject({ side: 'OURS', dispatchedLate: true });
    expect(classifyDeliveryFailure(order({ status: 'DELIVERED', shipment: shipment({ status: 'DELIVERED', trackingStatus: 'Delivered' }) }))).toBeNull();
  });
});

describe('leakage report', () => {
  beforeEach(() => vi.clearAllMocks());

  it('totals by side without counting exchange value', async () => {
    prismaMock.order.count.mockResolvedValue(10);
    prismaMock.order.findMany.mockResolvedValue([
      returned([], { failureReason: 'customer_refused' }),
      { ...returned([], { failureReason: 'customer_refused' }), id: 2, paymentMethod: 'EXCHANGE', totalAmount: 500 },
    ]);
    const report = await loadLeakage('all');
    expect(report.dispatched).toBe(10);
    expect(report.summary).toMatchObject({ total: 2, value: 999, freight: 200 });
    expect(report.summary.bySide.CUSTOMER).toEqual({ count: 2, value: 999 });
  });

  it('saves Velocity reasons and scans without moving any status', async () => {
    prismaMock.order.findMany.mockResolvedValue([
      returned([]),
      { ...returned([], { id: 8, waybillNumber: 'VEL1002' }), id: 2 },
    ]);
    velocityMock.getShipmentsList.mockImplementation(async ({ status }: any) => ({
      data: status === 'rto_in_transit' ? [{ attributes: { tracking_number: 'VEL1001', rto_reason: 'customer_refused' } }] : [],
    }));
    velocityMock.trackShipmentsBulk.mockResolvedValue({
      VEL1002: { raw: {}, activities: [scan('Address incorrect', 9)] },
    });

    const result = await refreshVelocityReasons('all');

    expect(result).toMatchObject({ checked: 2, updated: 1, failed: false });
    expect(velocityMock.trackShipmentsBulk).toHaveBeenCalledWith(['VEL1002']);
    expect(prismaMock.shipment.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { failureReason: 'customer_refused' } });
    expect(prismaMock.shipment.update).toHaveBeenCalledWith({ where: { id: 8 }, data: { trackingHistory: [scan('Address incorrect', 9)] } });
  });

  it('reports failure when Velocity answers nothing', async () => {
    prismaMock.order.findMany.mockResolvedValue([returned([])]);
    velocityMock.getShipmentsList.mockRejectedValue(new Error('timeout'));
    velocityMock.trackShipmentsBulk.mockRejectedValue(new Error('timeout'));
    expect(await refreshVelocityReasons('all')).toMatchObject({ failed: true, updated: 0 });
    expect(prismaMock.shipment.update).not.toHaveBeenCalled();
  });
});
