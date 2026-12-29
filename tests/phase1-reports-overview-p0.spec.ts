import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Router } from 'express';

const prismaMock = vi.hoisted(() => ({
  order: {
    findMany: vi.fn(),
  },
  shipment: {
    findMany: vi.fn(),
  },
  return: {
    findMany: vi.fn(),
  },
  gatewaySettlementBatch: {
    findFirst: vi.fn(),
  },
  setting: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  reconciliationImport: {
    findMany: vi.fn(),
  },
}));

vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/shipping/shipping-router.service', () => ({
  default: { getCarrierPriority: vi.fn(async () => 'DELHIVERY_FIRST') },
}));

import {
  isDuplicateDraft,
  isRealSaleOrder,
  monthOf,
} from '../src/modules/accounts/accounts-helpers';
import {
  buildLedger,
  computeMonth,
  saleMonth,
  type PackData,
} from '../src/modules/accounts/monthly-pack.service';
import { buildReportData } from '../src/modules/accounts/accounts-report.service';
import { registerDashboardRoutes, invalidateDashboardStatsCache } from '../src/routes/api-dashboard';
import accountsRouter from '../src/routes/accounts';
import orderService from '../src/modules/orders/order.service';

function invokeRoute(
  router: Router,
  method: string,
  path: string,
  query: Record<string, any> = {}
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const layer = (router as any).stack.find(
      (l: any) => l.route?.path === path && l.route?.methods?.[method.toLowerCase()]
    );
    if (!layer) return reject(new Error(`Route ${method} ${path} not found`));
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    let statusCode = 200;
    const req: any = { query, params: {}, body: {}, user: { email: 'test@youthnic.com' } };
    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(body: any) {
        resolve({ status: statusCode, body });
        return this;
      },
    };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });
}

describe('Phase 1 P0 Regression Suite — Canonical Helpers, Dashboard, Monthly Pack, Tab Counts & Remittances', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateDashboardStatsCache();
  });

  it('canonical helpers identify duplicate drafts, exchange replacements, and IST month boundaries', () => {
    expect(isDuplicateDraft({ paymentVerificationSource: 'duplicate_draft_of:#26YOU100' })).toBe(true);
    expect(isDuplicateDraft({ paymentVerificationSource: 'gokwik_easebuzz' })).toBe(false);

    expect(isRealSaleOrder({ paymentMethod: 'EXCHANGE', shopifyOrderId: 'EX-FWD-1' })).toBe(false);
    expect(isRealSaleOrder({ shopifyOrderName: '#26YOU100-EX-FWD' })).toBe(false);
    expect(isRealSaleOrder({ paymentVerificationSource: 'duplicate_draft_of:#26YOU100' })).toBe(false);
    expect(isRealSaleOrder({ shopifyOrderName: '#26YOU100', paymentMethod: 'COD' })).toBe(true);

    // 2026-10-31T18:30:00Z is 2026-11-01T00:00:00+05:30 (IST)
    expect(monthOf('2026-10-31T18:29:59Z')).toBe('2026-10');
    expect(monthOf('2026-10-31T18:30:00Z')).toBe('2026-11');
  });

  it('GET /api/dashboard/stats excludes exchanges & duplicate drafts, keeps gateway/pipeline partitions mutually exclusive, and sums funnel === totalOrders', async () => {
    const orders = [
      // 1. Delivered GoKwik + PhonePe gateway -> PhonePe only (no double-counting with GoKwik!)
      {
        id: 1,
        shopifyOrderId: '1',
        shopifyOrderName: '#26YOU1',
        customerName: 'A',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        customerPhone: '911111111111',
        totalAmount: 1000,
        currency: 'INR',
        status: 'DELIVERED',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'phonepe',
        salesChannel: 'Youthnic <> Gokwik',
        sourceName: '249596116993',
        paymentVerified: true,
        shopifyCreatedAt: new Date('2026-10-10T10:00:00+05:30'),
        createdAt: new Date('2026-10-10T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { id: 1, orderId: 1, status: 'DELIVERED', waybillNumber: 'W1', courier: 'Delhivery' },
        returns: [],
      },
      // 2. Active NDR (FAILED_DELIVERY) — must NOT be double-counted in Stage 3 + Stage 5
      {
        id: 2,
        shopifyOrderId: '2',
        shopifyOrderName: '#26YOU2',
        customerName: 'B',
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        customerPincode: '400001',
        customerPhone: '911111111112',
        totalAmount: 800,
        currency: 'INR',
        status: 'FAILED_DELIVERY',
        paymentMethod: 'COD',
        paymentGateway: 'Cash on Delivery',
        tags: 'COD_CONFIRMED',
        paymentVerified: false,
        shopifyCreatedAt: new Date('2026-11-05T10:00:00+05:30'),
        createdAt: new Date('2026-11-05T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { id: 2, orderId: 2, status: 'FAILED', waybillNumber: 'W2', courier: 'Delhivery', paymentMode: 'COD', codAmount: 800 },
        returns: [],
      },
      // 3. Cancelled order — must appear in funnel.finalMile.cancelled
      {
        id: 3,
        shopifyOrderId: '3',
        shopifyOrderName: '#26YOU3',
        customerName: 'C',
        customerCity: 'Pune',
        customerState: 'Maharashtra',
        customerPincode: '411001',
        customerPhone: '911111111113',
        totalAmount: 600,
        currency: 'INR',
        status: 'CANCELLED',
        paymentMethod: 'COD',
        tags: 'cod_cancelled',
        paymentVerified: false,
        shopifyCreatedAt: new Date('2026-11-06T10:00:00+05:30'),
        createdAt: new Date('2026-11-06T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [],
      },
      // 4. RTO Delivered (C2P converted -> Prepaid!) — must appear in funnel.finalMile.rtoDelivered
      {
        id: 4,
        shopifyOrderId: '4',
        shopifyOrderName: '#26YOU4',
        customerName: 'D',
        customerCity: 'Jaipur',
        customerState: 'Rajasthan',
        customerPincode: '302001',
        customerPhone: '911111111114',
        totalAmount: 1200,
        currency: 'INR',
        status: 'RTO_DELIVERED',
        paymentMethod: 'COD',
        paymentGateway: 'gokwik',
        tags: 'c2p_converted',
        financialStatus: 'paid',
        paymentVerified: true,
        shopifyCreatedAt: new Date('2026-12-01T10:00:00+05:30'),
        createdAt: new Date('2026-12-01T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { id: 4, orderId: 4, status: 'RTO_DELIVERED', waybillNumber: 'W4', courier: 'Velocity' },
        returns: [],
      },
      // 5. Return received — must appear in funnel.returns.received
      {
        id: 5,
        shopifyOrderId: '5',
        shopifyOrderName: '#26YOU5',
        customerName: 'E',
        customerCity: 'Delhi',
        customerState: 'Delhi',
        customerPincode: '110001',
        customerPhone: '911111111115',
        totalAmount: 900,
        currency: 'INR',
        status: 'RETURN_RECEIVED',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        paymentVerified: true,
        shopifyCreatedAt: new Date('2026-12-02T10:00:00+05:30'),
        createdAt: new Date('2026-12-02T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { id: 5, orderId: 5, status: 'DELIVERED', waybillNumber: 'W5', courier: 'Delhivery' },
        returns: [{ id: 50, orderId: 5, returnStatus: 'RECEIVED', isExchange: false }],
      },
      // 6. Exchange replacement (-EX-FWD) — MUST be excluded from totalOrders, revenue, dailyTrend, and funnel
      {
        id: 6,
        shopifyOrderId: 'EX-FWD-1',
        shopifyOrderName: '#26YOU1-EX-FWD',
        customerName: 'A',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        customerPhone: '911111111111',
        totalAmount: 0,
        currency: 'INR',
        status: 'DISPATCH_PENDING',
        paymentMethod: 'EXCHANGE',
        tags: 'EXCHANGE_FORWARD, #CONFIRMED',
        paymentVerified: true,
        shopifyCreatedAt: new Date('2026-12-03T10:00:00+05:30'),
        createdAt: new Date('2026-12-03T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [],
      },
      // 7. Duplicate draft — MUST be excluded from totalOrders, revenue, dailyTrend, and funnel
      {
        id: 7,
        shopifyOrderId: '7',
        shopifyOrderName: '#26YOU7',
        customerName: 'A',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        customerPhone: '911111111111',
        totalAmount: 1000,
        currency: 'INR',
        status: 'DELIVERED',
        paymentMethod: 'Pre-paid',
        paymentVerificationSource: 'duplicate_draft_of:#26YOU1',
        shopifyCreatedAt: new Date('2026-12-04T10:00:00+05:30'),
        createdAt: new Date('2026-12-04T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [],
      },
    ];

    prismaMock.order.findMany.mockResolvedValueOnce(orders);
    prismaMock.shipment.findMany.mockResolvedValueOnce(
      orders.filter((o) => o.shipment).map((o) => ({ ...o.shipment, order: o }))
    );
    prismaMock.return.findMany.mockResolvedValueOnce([
      { id: 50, orderId: 5, returnStatus: 'RECEIVED', isExchange: false, items: [] },
      { id: 51, orderId: 1, returnStatus: 'INITIATED', isExchange: true, items: [] }, // exchange -> excluded
      { id: 52, orderId: 1, returnStatus: 'CANCELLED', isExchange: false, items: [] }, // cancelled -> excluded
    ]);
    prismaMock.gatewaySettlementBatch.findFirst.mockResolvedValueOnce(null);
    prismaMock.setting.findUnique.mockResolvedValueOnce(null);

    const router = Router();
    registerDashboardRoutes(router);
    const { status, body } = await invokeRoute(router, 'GET', '/dashboard/stats', { period: 'all', fresh: 'true' });

    expect(status).toBe(200);
    // 5 real sale orders (exchange #6 and duplicate draft #7 excluded)
    expect(body.kpis.totalOrders).toBe(5);
    expect(body.kpis.totalRevenue).toBe(4500);
    // Prepaid: #1 (PhonePe), #4 (C2P GoKwik), #5 (GoKwik) = 3; COD: #2, #3 = 2
    expect(body.kpis.prepaidCount).toBe(3);
    expect(body.kpis.codCount).toBe(2);
    expect(body.kpis.prepaidCount + body.kpis.codCount).toBe(body.kpis.totalOrders);
    // Exchanges and cancelled returns excluded from totalReturnsCount
    expect(body.kpis.totalReturnsCount).toBe(1);

    // Mutually exclusive gateway partitions sum exactly to totalRevenue (4500)
    const recon = body.reconciliation;
    expect(recon.phonepePrepaid.orderCount).toBe(1);
    expect(recon.gokwikPrepaid.orderCount).toBe(2);
    expect(recon.manualPrepaid.orderCount).toBe(0);
    expect(recon.delhiveryCod.orderCount).toBe(2);
    expect(
      recon.delhiveryCod.totalAmount +
        recon.gokwikPrepaid.totalAmount +
        recon.phonepePrepaid.totalAmount +
        recon.manualPrepaid.totalAmount
    ).toBe(body.kpis.totalRevenue);

    // Funnel leaves are mutually exclusive and sum === totalOrders (NDR #2 not in logistics!)
    const f = body.funnel;
    expect(f.logistics.shipped + f.logistics.inTransit + f.logistics.outForDelivery).toBe(0);
    expect(f.finalMile.failedDelivery).toBe(1);
    expect(f.finalMile.cancelled).toBe(1);
    expect(f.finalMile.rtoDelivered).toBe(1);
    expect(f.returns.received).toBe(1);
    const funnelSum =
      f.intake.total +
      f.warehouse.dispatchPending +
      f.warehouse.dispatched +
      f.logistics.shipped +
      f.logistics.inTransit +
      f.logistics.outForDelivery +
      f.finalMile.delivered +
      f.finalMile.failedDelivery +
      f.finalMile.rtoInitiated +
      f.finalMile.rtoDelivered +
      f.finalMile.cancelled +
      f.returns.requested +
      f.returns.dispatched +
      f.returns.received +
      f.returns.refunded;
    expect(funnelSum).toBe(body.kpis.totalOrders);

    // All-time dailyTrend aggregates by month across Oct–Dec and totals match all-time KPIs
    expect(body.dailyTrend.map((p: any) => p.date)).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(body.dailyTrend.reduce((s: number, p: any) => s + p.orders, 0)).toBe(5);
    expect(body.dailyTrend.reduce((s: number, p: any) => s + p.revenue, 0)).toBe(4500);
  });

  it('orderService.getOrderTabCounts selects returns.isExchange, shipment.codRemitted, and identity fields so exchanges stay in delivered', async () => {
    prismaMock.order.findMany.mockResolvedValueOnce([
      {
        status: 'DELIVERED',
        shopifyOrderId: '100',
        shopifyOrderName: '#26YOU100',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        financialStatus: 'paid',
        paymentVerified: true,
        paymentVerificationSource: null,
        tags: '',
        shipment: { status: 'DELIVERED', waybillNumber: 'W100', trackingStatus: 'Delivered', trackingUpdatedAt: new Date(), courier: 'Delhivery', codRemitted: false },
        returns: [{ returnStatus: 'INITIATED', isExchange: true }],
        deliveredAt: new Date(),
        paymentReceivedAt: null,
        paymentReceivedUtr: null,
        accountsClosedAt: null,
      },
    ]);

    const counts = await orderService.getOrderTabCounts(true);
    const selectArg = prismaMock.order.findMany.mock.calls[0][0].select;
    expect(selectArg.shopifyOrderId).toBe(true);
    expect(selectArg.shopifyOrderName).toBe(true);
    expect(selectArg.paymentVerificationSource).toBe(true);
    expect(selectArg.shipment.select.codRemitted).toBe(true);
    expect(selectArg.returns.select.isExchange).toBe(true);
    // Delivered order with active exchange (isExchange: true) is NOT misclassified into 'return'
    expect(counts.delivered).toBe(1);
    expect(counts.return).toBe(0);
  });

  it('monthly-pack excludes duplicate_draft_of orders from saleMonth, computeMonth, and buildLedger', () => {
    const now = new Date('2026-11-15T05:00:00Z');
    const dupOrder = {
      id: 99,
      shopifyOrderId: '99',
      shopifyOrderName: '#26YOU99',
      shopifyCreatedAt: new Date('2026-10-05T12:00:00+05:30'),
      customerState: 'Gujarat',
      paymentMethod: 'Pre-paid',
      paymentVerificationSource: 'duplicate_draft_of:#26YOU1',
      status: 'DELIVERED',
      totalAmount: 1050,
      totalDiscounts: 0,
      deliveredAt: new Date('2026-10-09T12:00:00+05:30'),
      items: [{ title: 'Kurta', price: 1050, quantity: 1 }],
      shipment: null,
      returns: [],
    };
    const packData: PackData = {
      orders: [dupOrder],
      rtoStart: new Map(),
      replacementShipments: new Map(),
      settlementRows: [],
      gatewayRefunds: [],
      invoices: [],
      sentAt: new Map(),
    };

    expect(saleMonth(dupOrder, new Map(), now)).toBeNull();
    expect(computeMonth(packData, '2026-10', now).sales).toHaveLength(0);
    expect(buildLedger(packData, '2026-10', now)).toHaveLength(0);
  });

  it('GET /api/accounts/overview computes full >200 deliveredUnremitted totals per provider, excludes RTO_INITIATED, requires UTR, and applies custom date bounds', async () => {
    const now = new Date();
    const tenDaysAgo = new Date(now.getTime() - 10 * 24 * 3600 * 1000);
    // 205 delivered unremitted Delhivery COD orders (100 each) + 5 GoKwik orders (200 each)
    const manyOrders: any[] = [];
    for (let i = 1; i <= 205; i++) {
      manyOrders.push({
        id: i,
        shopifyOrderId: String(i),
        shopifyOrderName: `#26YOU${i}`,
        customerName: `Cust ${i}`,
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        paymentMethod: 'COD',
        paymentGateway: 'Cash on Delivery',
        status: 'DELIVERED',
        totalAmount: 100,
        shopifyCreatedAt: new Date('2026-10-05T10:00:00+05:30'),
        deliveredAt: tenDaysAgo,
        paymentReceivedAt: i === 1 ? tenDaysAgo : null, // order #1 has paymentReceivedAt WITHOUT UTR -> still unremitted!
        paymentReceivedUtr: null,
        shipment: { courier: 'Delhivery', status: 'DELIVERED', waybillNumber: `D${i}`, codRemitted: false },
        returns: [],
      });
    }
    for (let i = 206; i <= 210; i++) {
      manyOrders.push({
        id: i,
        shopifyOrderId: String(i),
        shopifyOrderName: `#26YOU${i}`,
        customerName: `GK ${i}`,
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        customerPincode: '400001',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        status: 'DELIVERED',
        totalAmount: 200,
        shopifyCreatedAt: new Date('2026-10-05T10:00:00+05:30'),
        deliveredAt: tenDaysAgo,
        paymentReceivedAt: null,
        paymentReceivedUtr: null,
        shipment: { courier: 'Delhivery', status: 'DELIVERED', waybillNumber: `G${i}`, codRemitted: false },
        returns: [],
      });
    }
    // Add RTO_INITIATED order with deliveredAt set — MUST be excluded from deliveredUnremitted
    manyOrders.push({
      id: 999,
      shopifyOrderId: '999',
      shopifyOrderName: '#26YOU999',
      customerName: 'RTO User',
      customerCity: 'Delhi',
      customerState: 'Delhi',
      customerPincode: '110001',
      paymentMethod: 'COD',
      status: 'RTO_INITIATED',
      totalAmount: 999,
      shopifyCreatedAt: new Date('2026-10-05T10:00:00+05:30'),
      deliveredAt: tenDaysAgo,
      paymentReceivedAt: null,
      paymentReceivedUtr: null,
      shipment: { courier: 'Delhivery', status: 'RTO', waybillNumber: 'RTO999' },
      returns: [],
    });

    prismaMock.order.findMany.mockResolvedValueOnce(manyOrders);
    prismaMock.return.findMany.mockResolvedValueOnce([]);
    prismaMock.setting.findUnique.mockResolvedValue(null);
    prismaMock.reconciliationImport.findMany.mockResolvedValueOnce([]);

    const { status, body } = await invokeRoute(accountsRouter, 'GET', '/overview', {
      startDate: '2026-10-01',
      endDate: '2026-10-15',
    });

    expect(status).toBe(200);
    // List is capped at 200, while summary reflects ALL 210 orders (205 * 100 + 5 * 200 = 21500)
    expect(body.deliveredUnremitted).toHaveLength(200);
    expect(body.deliveredUnremittedSummary).toMatchObject({
      count: 210,
      totalAmount: 21500,
      overdueCount: 210,
      truncated: true,
    });
    expect(body.deliveredUnremittedSummary.byProvider.Delhivery).toMatchObject({
      count: 205,
      totalAmount: 20500,
      overdueCount: 205,
    });
    expect(body.deliveredUnremittedSummary.byProvider.GoKwik).toMatchObject({
      count: 5,
      totalAmount: 1000,
      overdueCount: 5,
    });

    // Custom date bounds in buildReportData must NOT deduct a post-range return in the custom period
    const customOrder = {
      id: 1,
      shopifyOrderName: '#26YOU-RANGE',
      shopifyCreatedAt: new Date('2026-10-05T10:00:00+05:30'),
      customerName: 'A',
      customerCity: 'Surat',
      customerState: 'Gujarat',
      customerPincode: '395002',
      paymentMethod: 'Pre-paid',
      status: 'RETURN_RECEIVED',
      totalAmount: 1000,
      shipment: null,
      returns: [
        {
          id: 1,
          returnStatus: 'RECEIVED',
          refundStatus: 'PROCESSED',
          refundAmount: 1000,
          createdAt: new Date('2026-10-20T10:00:00+05:30'), // AFTER 2026-10-15 custom end date!
          refundProcessedAt: new Date('2026-10-20T10:00:00+05:30'),
        },
      ],
    };
    const report = buildReportData('2026-10-01 to 2026-10-15', [customOrder]);
    expect(report.orders[0].returnDeductedInPeriod).toBe(0);
    expect(report.orders[0].returnTimingNote).toMatch(/post-period/i);
  });
});
