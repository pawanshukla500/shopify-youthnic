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

  it('serves dashboardSummary over GraphQL', async () => {
    const res = await executeGraphql({
      query: `{ dashboardSummary(period: "7days") { totalOrders totalRevenue openReturns openTickets } }`,
    });
    expect(res.errors).toBeUndefined();
    expect(res.data?.dashboardSummary).toMatchObject({
      totalOrders: 12,
      totalRevenue: 18450,
      openReturns: 3,
      openTickets: 2,
    });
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
