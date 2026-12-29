import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  order: {
    count: vi.fn(),
    aggregate: vi.fn(),
    findMany: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  return: {
    count: vi.fn(),
  },
  inboundEmail: {
    count: vi.fn(),
    findMany: vi.fn(),
  },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaMock }));

import { executeGraphql } from '../src/graphql/schema';

describe('Youthnic GraphQL API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.order.count.mockResolvedValue(12);
    prismaMock.order.aggregate.mockResolvedValue({ _sum: { totalAmount: 18450 } });
    prismaMock.return.count.mockResolvedValue(3);
    prismaMock.inboundEmail.count.mockResolvedValue(2);
    prismaMock.order.findMany.mockResolvedValue([
      {
        id: 101,
        shopifyOrderId: 'gid-101',
        shopifyOrderName: '#26YOU6924',
        shopifyOrderNumber: 6924,
        customerName: 'Nikita Prajapati',
        customerEmail: 'niki.p9ka@gmail.com',
        customerPhone: '9876543210',
        customerAddress: 'Surat',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1499,
        currency: 'INR',
        paymentMethod: 'Pre-paid',
        financialStatus: 'paid',
        status: 'DELIVERED',
        hasUrgentSupport: true,
        supportFlag: 'CRITICAL_EXCHANGE_DISPATCH_PENDING',
        createdAt: new Date('2026-12-20T10:00:00Z'),
        items: [{ id: 1, title: 'Floral Kurti', quantity: 1, price: 1499 }],
        shipment: { waybillNumber: 'VEHR1234', courier: 'Velocity', status: 'DELIVERED' },
        returns: [
          {
            id: 55,
            returnStatus: 'PICKED_UP',
            refundStatus: 'NONE',
            isExchange: false,
            refundDetails: {
              method: 'UPI',
              masked: 'Nikita · UPI ni••••@okaxis',
              updatedAt: new Date('2026-12-21T10:00:00Z'),
              purgedAt: null,
            },
          },
        ],
      },
    ]);
    prismaMock.order.update.mockImplementation(async ({ data }: any) => ({
      id: 101,
      shopifyOrderId: 'gid-101',
      shopifyOrderName: '#26YOU6924',
      shopifyOrderNumber: 6924,
      customerName: 'Nikita Prajapati',
      customerPhone: '9876543210',
      customerAddress: 'Surat',
      customerCity: 'Surat',
      customerState: 'Gujarat',
      customerPincode: '395002',
      totalAmount: 1499,
      currency: 'INR',
      status: 'DELIVERED',
      createdAt: new Date('2026-12-20T10:00:00Z'),
      items: [],
      returns: [],
      ...data,
    }));
  });

  it('serves dashboardSummary over GraphQL with IST range, isRealSaleOrder filtering, and C2P prepaid classification', async () => {
    prismaMock.order.findMany.mockResolvedValueOnce([
      // Real delivered prepaid sale
      {
        id: 101,
        shopifyOrderId: 'gid-101',
        shopifyOrderName: '#26YOU6924',
        totalAmount: 1499,
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        financialStatus: 'paid',
        paymentVerified: true,
        paymentVerificationSource: null,
        tags: '',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-12-21T10:00:00Z'),
        shipment: { waybillNumber: 'VEHR1234', courier: 'Velocity', status: 'DELIVERED' },
        returns: [],
      },
      // Real C2P converted COD order (should count as prepaid, pending dispatch)
      {
        id: 102,
        shopifyOrderId: 'gid-102',
        shopifyOrderName: '#26YOU6925',
        totalAmount: 999,
        paymentMethod: 'COD',
        paymentGateway: 'gokwik',
        financialStatus: 'paid',
        paymentVerified: true,
        paymentVerificationSource: null,
        tags: 'c2p_converted',
        status: 'DISPATCH_PENDING',
        shipment: null,
        returns: [],
      },
      // Real COD in transit
      {
        id: 103,
        shopifyOrderId: 'gid-103',
        shopifyOrderName: '#26YOU6926',
        totalAmount: 799,
        paymentMethod: 'COD',
        paymentGateway: 'Cash on Delivery',
        financialStatus: 'pending',
        paymentVerified: false,
        paymentVerificationSource: null,
        tags: 'COD_CONFIRMED',
        status: 'IN_TRANSIT',
        shipment: { waybillNumber: 'DEL999', courier: 'Delhivery', status: 'IN_TRANSIT' },
        returns: [],
      },
      // Label/AWB created awaiting carrier pickup ('ready' tab -> MUST count in pendingDispatch, NOT inTransit!)
      {
        id: 106,
        shopifyOrderId: 'gid-106',
        shopifyOrderName: '#26YOU6928',
        totalAmount: 650,
        paymentMethod: 'Pre-paid',
        paymentGateway: 'phonepe',
        financialStatus: 'paid',
        paymentVerified: true,
        paymentVerificationSource: null,
        tags: '',
        status: 'DISPATCHED',
        shipment: { waybillNumber: 'DEL106', courier: 'Delhivery', status: 'AWB_ASSIGNED', trackingStatus: 'Manifested' },
        returns: [],
      },
      // Exchange replacement — MUST be excluded from totalOrders & totalRevenue
      {
        id: 104,
        shopifyOrderId: 'EX-FWD-101',
        shopifyOrderName: '#26YOU6924-EX-FWD',
        totalAmount: 0,
        paymentMethod: 'EXCHANGE',
        tags: 'EXCHANGE_FORWARD',
        status: 'DISPATCH_PENDING',
        shipment: null,
        returns: [],
      },
      // Duplicate draft — MUST be excluded from totalOrders & totalRevenue
      {
        id: 105,
        shopifyOrderId: 'gid-105',
        shopifyOrderName: '#26YOU6927',
        totalAmount: 1499,
        paymentMethod: 'Pre-paid',
        paymentVerificationSource: 'duplicate_draft_of:#26YOU6924',
        status: 'DELIVERED',
        shipment: null,
        returns: [],
      },
    ]);

    const res = await executeGraphql({
      query: `{ dashboardSummary(period: "7days") { totalOrders pendingDispatch inTransit delivered totalRevenue codOrders prepaidOrders openReturns openTickets } }`,
    });
    expect(res.errors).toBeUndefined();
    expect(res.data?.dashboardSummary).toMatchObject({
      totalOrders: 4,
      pendingDispatch: 2, // dispatch (#102) + ready (#106)
      inTransit: 1,       // strictly transit (#103)
      delivered: 1,
      totalRevenue: 3947,
      prepaidOrders: 3,
      codOrders: 1,
      openReturns: 3,
      openTickets: 2,
    });
    // Verify IST date range was passed to prisma.order.findMany
    const callArg = prismaMock.order.findMany.mock.calls[0][0];
    expect(callArg.where.shopifyCreatedAt?.gte).toBeInstanceOf(Date);
  });

  it('returns orders with masked payout details only and clamps first <= 100', async () => {
    const res = await executeGraphql({
      query: `query ($first: Int) { orders(first: $first) { id shopifyOrderName shipment { courier waybillNumber } returns { refundDetails { method masked } } } }`,
      variables: { first: 500 },
    });
    expect(res.errors).toBeUndefined();
    expect(prismaMock.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 100 }));
    expect((res.data as any).orders[0].returns[0].refundDetails.masked).toBe('Nikita · UPI ni••••@okaxis');
    expect(JSON.stringify(res.data)).not.toContain('encrypted');
  });

  it('flags an order via GraphQL mutation', async () => {
    const res = await executeGraphql({
      query: `mutation { flagOrder(id: 101, hasUrgentSupport: true, supportFlag: "CRITICAL") { id hasUrgentSupport supportFlag } }`,
    });
    expect(res.errors).toBeUndefined();
    expect((res.data as any).flagOrder).toEqual({
      id: 101,
      hasUrgentSupport: true,
      supportFlag: 'CRITICAL',
    });
  });
});
