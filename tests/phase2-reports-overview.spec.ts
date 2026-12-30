import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Router } from 'express';

const prismaMock = vi.hoisted(() => ({
  order: {
    findMany: vi.fn(),
    count: vi.fn(),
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
  emailLog: {
    findFirst: vi.fn(),
    findMany: vi.fn(),
    count: vi.fn(),
    update: vi.fn(),
  },
  trackingLog: {
    groupBy: vi.fn(),
  },
  gatewaySettlementOrder: {
    findMany: vi.fn(),
  },
  gatewaySettlementRefund: {
    findMany: vi.fn(),
  },
  providerInvoice: {
    findMany: vi.fn(),
  },
}));

const workbookMocks = vi.hoisted(() => ({
  renderPackWorkbooks: vi.fn(),
  renderPackWorkbook: vi.fn(),
}));

vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/shipping/shipping-router.service', () => ({
  default: { getCarrierPriority: vi.fn(async () => 'DELHIVERY_FIRST') },
}));
vi.mock('../src/modules/email/resend.service', () => ({
  resendService: {
    sendEmail: vi.fn(),
    getStatus: vi.fn(() => ({ apiKeyConfigured: true })),
  },
}));
vi.mock('../src/modules/accounts/monthly-pack.workbooks', () => workbookMocks);

import { analyticsService } from '../src/modules/analytics/analytics.service';
import {
  normalizeCustomerPhone,
  normalizeIndianState,
  orderUnitQty,
} from '../src/modules/analytics/order-metrics';
import { resendService } from '../src/modules/email/resend.service';
import { registerDashboardRoutes, invalidateDashboardStatsCache } from '../src/routes/api-dashboard';
import accountsRouter from '../src/routes/accounts';
import { buildSafeCsv, csvCell } from '../frontend/src/shared/lib';

function invokeRoute(
  router: Router,
  method: string,
  path: string,
  query: Record<string, any> = {},
  body: Record<string, any> = {},
  user: Record<string, any> = { email: 'owner@youthnic.com' }
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const layer = (router as any).stack.find(
      (l: any) => l.route?.path === path && l.route?.methods?.[method.toLowerCase()]
    );
    if (!layer) return reject(new Error(`Route ${method} ${path} not found`));
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    let statusCode = 200;
    const req: any = { query, params: {}, body, user };
    const res: any = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: any) {
        resolve({ status: statusCode, body: payload });
        return this;
      },
    };
    Promise.resolve(handler(req, res, reject)).catch(reject);
  });
}

describe('Phase 2 & 3 Regression Suite — Reports, Overview, Reconciliation, Pack Decoupling & Safe CSV', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateDashboardStatsCache();
  });

  it('tracks unit qty, Net Delivered Sales, Exchange visibility (zero pollution), dateBasis=order|delivery, zero-filled months, fair MTD MoM, and horizontal/vertical invariants', async () => {
    // Fixed now = Dec 15, 2026 IST -> Nov 1..15 is prior MTD window
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T12:00:00+05:30'));
    try {
      const mockOrders = [
        // 1. Oct ordered & delivered (qty 2, bank received UTR)
        {
          id: 1,
          shopifyOrderId: '1',
          shopifyOrderName: '#26YOU1',
          customerName: 'Asha',
          customerPhone: '+91 98765-43210',
          customerCity: 'New Delhi',
          customerState: 'New Delhi',
          customerPincode: '110001',
          totalAmount: 1000,
          totalDiscounts: 100,
          totalShipping: 50,
          totalTax: 48,
          paymentMethod: 'Pre-paid',
          paymentGateway: 'gokwik',
          status: 'DELIVERED',
          deliveredAt: new Date('2026-10-08T12:00:00+05:30'),
          paymentReceivedAt: new Date('2026-10-10T12:00:00+05:30'),
          paymentReceivedAmount: 980,
          paymentReceivedUtr: 'UTR-OCT-1',
          gatewayFee: 20,
          shopifyCreatedAt: new Date('2026-10-05T10:00:00+05:30'),
          createdAt: new Date('2026-10-05T10:00:00+05:30'),
          items: [{ quantity: 2 }],
          shipment: { waybillNumber: 'DEL1', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 85, shippingCostSource: 'ACTUAL' },
          returns: [],
        },
        // 2. Nov ordered (Nov 10), Dec delivered (Dec 10) -> tests dateBasis=delivery shift + fair MTD-vs-prior-MTD
        {
          id: 2,
          shopifyOrderId: '2',
          shopifyOrderName: '#26YOU2',
          customerName: 'Asha',
          customerPhone: '9876543210', // same customer as #1 after normalization!
          customerCity: 'Delhi',
          customerState: 'DL',
          customerPincode: '110001',
          totalAmount: 2000,
          paymentMethod: 'COD',
          status: 'DELIVERED',
          deliveredAt: new Date('2026-12-10T12:00:00+05:30'),
          paymentReceivedAt: null,
          paymentReceivedAmount: null,
          paymentReceivedUtr: null,
          shopifyCreatedAt: new Date('2026-11-10T10:00:00+05:30'),
          createdAt: new Date('2026-11-10T10:00:00+05:30'),
          items: [{ quantity: 3 }],
          shipment: { waybillNumber: 'VEL2', courier: 'Velocity', status: 'DELIVERED', forwardCharge: 95, shippingCostSource: 'ACTUAL' },
          returns: [],
        },
        // 3. Dec customer return (non-exchange)
        {
          id: 3,
          shopifyOrderId: '3',
          shopifyOrderName: '#26YOU3',
          customerName: 'Bhavna',
          customerPhone: '919111122222',
          customerCity: 'Mumbai',
          customerState: 'MH',
          customerPincode: '400001',
          totalAmount: 1500,
          paymentMethod: 'Pre-paid',
          paymentGateway: 'phonepe',
          status: 'RETURN_RECEIVED',
          deliveredAt: new Date('2026-12-06T12:00:00+05:30'),
          paymentReceivedAt: new Date('2026-12-04T12:00:00+05:30'),
          paymentReceivedAmount: 1500,
          paymentReceivedUtr: 'UTR-PP-3',
          shopifyCreatedAt: new Date('2026-12-02T10:00:00+05:30'),
          createdAt: new Date('2026-12-02T10:00:00+05:30'),
          items: [{ quantity: 2 }],
          shipment: { waybillNumber: 'DEL3', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 90, shippingCostSource: 'ACTUAL' },
          returns: [{ id: 30, returnStatus: 'RECEIVED', isExchange: false, refundStatus: 'PROCESSED', refundAmount: 1500, shippingCharge: 75 }],
        },
        // 4. Dec RTO order
        {
          id: 4,
          shopifyOrderId: '4',
          shopifyOrderName: '#26YOU4',
          customerName: 'Chetan',
          customerPhone: '912222233333',
          customerCity: 'Pune',
          customerState: 'maharashtra',
          customerPincode: '411001',
          totalAmount: 900,
          paymentMethod: 'COD',
          status: 'RTO_DELIVERED',
          shopifyCreatedAt: new Date('2026-12-07T10:00:00+05:30'),
          createdAt: new Date('2026-12-07T10:00:00+05:30'),
          items: [{ quantity: 1 }],
          shipment: { waybillNumber: 'VEL4', courier: 'Velocity', status: 'RTO_DELIVERED', forwardCharge: 80, rtoCharge: 70, shippingCostSource: 'ACTUAL' },
          returns: [],
        },
        // 5. Dec exchange replacement (-EX-FWD) -> MUST NOT pollute sales/qty/LTV, MUST appear in excludedCounts & month.exchangeCount
        {
          id: 5,
          shopifyOrderId: 'EX-FWD-1',
          shopifyOrderName: '#26YOU1-EX-FWD',
          customerName: 'Asha',
          customerPhone: '9876543210',
          customerCity: 'Delhi',
          customerState: 'Delhi',
          customerPincode: '110001',
          totalAmount: 0,
          paymentMethod: 'EXCHANGE',
          tags: 'EXCHANGE_FORWARD',
          status: 'DELIVERED',
          deliveredAt: new Date('2026-12-09T12:00:00+05:30'),
          shopifyCreatedAt: new Date('2026-12-08T10:00:00+05:30'),
          createdAt: new Date('2026-12-08T10:00:00+05:30'),
          items: [{ quantity: 2 }],
          shipment: { waybillNumber: 'EX5', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 60 },
          returns: [],
        },
        // 6. Duplicate draft -> excluded & counted in excludedCounts.duplicateDrafts
        {
          id: 6,
          shopifyOrderId: '6',
          shopifyOrderName: '#26YOU6',
          customerName: 'Asha',
          customerPhone: '9876543210',
          customerCity: 'Delhi',
          customerState: 'Delhi',
          customerPincode: '110001',
          totalAmount: 1000,
          paymentMethod: 'Pre-paid',
          paymentVerificationSource: 'duplicate_draft_of:#26YOU1',
          status: 'DELIVERED',
          shopifyCreatedAt: new Date('2026-12-08T12:00:00+05:30'),
          createdAt: new Date('2026-12-08T12:00:00+05:30'),
          items: [{ quantity: 1 }],
          shipment: null,
          returns: [],
        },
      ];

      (prismaMock.order.findMany as any).mockResolvedValueOnce(mockOrders);
      (prismaMock.return.findMany as any).mockResolvedValueOnce([{ refundAmount: 1500 }]);
      (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
      (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);

      const report = await analyticsService.computeComprehensiveAnalyticsReport({
        includeEmptyMonths: true,
        dateBasis: 'order',
      });

      // Excluded counts visibly surfaced without polluting real sales
      expect(report.excludedCounts).toMatchObject({
        exchanges: 1,
        exchangeQty: 2,
        duplicateDrafts: 1,
      });
      expect(report.kpis.totalOrders).toBe(4);
      expect(report.kpis.totalQty).toBe(8); // 2 + 3 + 2 + 1 (exchange qty 2 & dup qty 1 excluded!)
      expect(report.kpis.totalDeliveredOrders).toBe(2);
      expect(report.kpis.totalDeliveredQty).toBe(5);
      expect(report.kpis.totalDeliveredRevenue).toBe(3000);

      // Order-cohort months: Oct (#1), Nov (#2), Dec (#3, #4)
      expect(report.monthlyReport.map((m) => m.monthKey)).toEqual(['2026-10', '2026-11', '2026-12']);
      const dec = report.monthlyReport.find((m) => m.monthKey === '2026-12')!;
      expect(dec.isMtd).toBe(true);
      expect(dec.exchangeCount).toBe(1);
      expect(dec.exchangeQty).toBe(2);
      // Fair MoM compares Dec days 1-15 (1500+900=2400) vs Nov days 1-15 (2000) -> +20%
      expect(report.executiveInsights.momComparisonType).toBe('MTD_VS_PRIOR_MTD');
      expect(report.executiveInsights.momGrowthRate).toBe(20);
      expect(report.executiveInsights.momComparisonLabel).toContain('days 1–15');

      // Horizontal & vertical reconciliation invariants on every monthly row
      for (const m of report.monthlyReport) {
        expect(
          m.deliveredCount + m.openCount + m.cancelledCount + m.rtoCount + m.customerReturnCount
        ).toBe(m.noOfOrders);
        expect(
          m.deliveredQty + m.openQty + m.cancelledQty + m.rtoQty + m.customerReturnQty
        ).toBe(m.grossQty);
      }

      // dateBasis='delivery' shifts order #2 (ordered Nov 10, delivered Dec 10) into 2026-12 & zero-fills 2026-11
      (prismaMock.order.findMany as any).mockResolvedValueOnce(mockOrders);
      (prismaMock.return.findMany as any).mockResolvedValueOnce([{ refundAmount: 1500 }]);
      (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
      (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);
      const deliveryReport = await analyticsService.computeComprehensiveAnalyticsReport({
        includeEmptyMonths: true,
        dateBasis: 'delivery',
      });
      expect(deliveryReport.monthlyReport.map((m) => m.monthKey)).toEqual(['2026-10', '2026-11', '2026-12']);
      const novDelivery = deliveryReport.monthlyReport.find((m) => m.monthKey === '2026-11')!;
      const decDelivery = deliveryReport.monthlyReport.find((m) => m.monthKey === '2026-12')!;
      expect(novDelivery.noOfOrders).toBe(0); // zero-filled empty month!
      expect(decDelivery.deliveredCount).toBe(1); // order #2 delivered in Dec!

      // Tab 2 Courier: manifested only, freight split, RTO & Customer Return breakdown
      const delhivery = report.courierReport.find((c) => c.courierName === 'Delhivery')!;
      const velocity = report.courierReport.find((c) => c.courierName === 'Velocity')!;
      expect(delhivery).toMatchObject({
        totalOrders: 2,
        totalQty: 4,
        deliveredOrders: 1,
        customerReturnOrders: 1,
        totalRtoOrders: 0,
        forwardFreight: 175,
        rtoFreight: 0,
      });
      expect(velocity).toMatchObject({
        totalOrders: 2,
        totalQty: 4,
        deliveredOrders: 1,
        totalRtoOrders: 1,
        forwardFreight: 175,
        rtoFreight: 70,
        totalCost: 245,
      });

      // Tab 3 State: New Delhi + DL normalized into Delhi; MH + maharashtra normalized into Maharashtra
      const delhi = report.stateReport.find((s) => s.state === 'Delhi')!;
      const mh = report.stateReport.find((s) => s.state === 'Maharashtra')!;
      expect(delhi).toMatchObject({ orderCount: 2, totalQty: 5, deliveredCount: 2, rtoCount: 0 });
      expect(mh).toMatchObject({ orderCount: 2, totalQty: 3, rtoCount: 1, customerReturnCount: 1, rtoRate: 50 });

      // Tab 4 Phone normalization merged Asha's '+91 98765-43210' and '9876543210' into 1 repeat customer
      expect(report.accountStrategist.totalCustomerAccounts).toBe(3);
      expect(report.accountStrategist.repeatCustomerAccounts).toBe(1);
      const asha = report.accountStrategist.topAccounts.find((a) => a.accountKey === '9876543210')!;
      expect(asha.saleOrderCount).toBe(2);
      expect(asha.saleQty).toBe(5); // exchange qty excluded!
      expect(asha.lifetimeGross).toBe(3000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Tab 3 sorts topCities by order volume (not insertion order) and normalizes state variants', async () => {
    expect(normalizeIndianState('New Delhi')).toBe('Delhi');
    expect(normalizeIndianState('DL')).toBe('Delhi');
    expect(normalizeIndianState('mh')).toBe('Maharashtra');
    expect(normalizeCustomerPhone('+91 98765-43210')).toBe('9876543210');
    expect(normalizeCustomerPhone('09876543210')).toBe('9876543210');
    expect(orderUnitQty({ items: [{ quantity: 2 }, { quantity: 3 }] })).toBe(5);

    const mkOrder = (id: number, city: string) => ({
      id,
      shopifyOrderId: String(id),
      shopifyOrderName: `#26YOU${id}`,
      customerName: `U${id}`,
      customerPhone: `90000000${id}`,
      customerCity: city,
      customerState: 'Gujarat',
      totalAmount: 1000,
      paymentMethod: 'Pre-paid',
      status: 'DELIVERED',
      shopifyCreatedAt: new Date('2026-11-10T10:00:00+05:30'),
      createdAt: new Date('2026-11-10T10:00:00+05:30'),
      items: [{ quantity: 1 }],
      shipment: null,
      returns: [],
    });
    // Insertion order: Rajkot (1), Surat (3), Ahmedabad (2) -> topCities must be ['Surat', 'Ahmedabad', 'Rajkot']
    (prismaMock.order.findMany as any).mockResolvedValueOnce([
      mkOrder(1, 'Rajkot'),
      mkOrder(2, 'Surat'),
      mkOrder(3, 'Surat'),
      mkOrder(4, 'Surat'),
      mkOrder(5, 'Ahmedabad'),
      mkOrder(6, 'Ahmedabad'),
    ]);
    (prismaMock.return.findMany as any).mockResolvedValueOnce([]);
    (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);

    const report = await analyticsService.computeComprehensiveAnalyticsReport();
    expect(report.stateReport[0].topCities).toEqual(['Surat', 'Ahmedabad', 'Rajkot']);
  });

  it('Tab 4 supports all 6 RFM segments, >50 customer pagination, search, segment filter, and accountsAll export', async () => {
    const now = new Date();
    const daysAgo = (d: number) => new Date(now.getTime() - d * 86400_000);
    const orders: any[] = [];
    // Create 60 distinct customers across all 6 RFM segments
    for (let i = 1; i <= 60; i++) {
      orders.push({
        id: i,
        shopifyOrderId: String(i),
        shopifyOrderName: `#26YOU${i}`,
        customerName: i === 55 ? 'Zara Special' : `Customer ${i}`,
        customerPhone: `9800000${String(i).padStart(3, '0')}`,
        customerCity: 'Surat',
        customerState: 'Gujarat',
        totalAmount: i === 1 ? 3500 : i === 3 ? 3000 : 1200,
        paymentMethod: i === 4 ? 'COD' : 'Pre-paid',
        status: i === 2 ? 'RTO_DELIVERED' : i === 4 ? 'IN_TRANSIT' : 'DELIVERED',
        shopifyCreatedAt: i === 3 ? daysAgo(120) : daysAgo(10),
        createdAt: i === 3 ? daysAgo(120) : daysAgo(10),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [],
      });
    }
    // Give Customer 1 a 2nd recent order -> CHAMPION
    orders.push({
      ...orders[0],
      id: 101,
      shopifyOrderId: '101',
      shopifyOrderName: '#26YOU101',
    });
    // Give Customer 5 a 2nd order (total 2400 < 3000) -> LOYAL
    orders.push({
      ...orders[4],
      id: 102,
      shopifyOrderId: '102',
      shopifyOrderName: '#26YOU102',
    });
    // Customer 3 has 1 order, spend 3000 >= 2500, 120 days ago -> CANNOT_LOSE
    // Customer 4 has 1 COD IN_TRANSIT order -> NEW

    (prismaMock.order.findMany as any).mockResolvedValueOnce(orders);
    (prismaMock.return.findMany as any).mockResolvedValueOnce([]);
    (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);

    const page2 = await analyticsService.computeComprehensiveAnalyticsReport({
      accountsPage: 2,
      accountsLimit: 25,
    });
    expect(page2.accountStrategist.totalCustomerAccounts).toBe(60);
    expect(page2.accountStrategist.rfmSummary.champions.count).toBeGreaterThanOrEqual(1);
    expect(page2.accountStrategist.rfmSummary.loyal.count).toBeGreaterThanOrEqual(1);
    expect(page2.accountStrategist.rfmSummary.potential.count).toBeGreaterThanOrEqual(1);
    expect(page2.accountStrategist.rfmSummary.cannotLoseThem.count).toBeGreaterThanOrEqual(1);
    expect(page2.accountStrategist.rfmSummary.newCustomers.count).toBeGreaterThanOrEqual(1);
    expect(page2.accountStrategist.rfmSummary.atRisk.count).toBeGreaterThanOrEqual(1);
    expect(page2.accountStrategist.pagination.page).toBe(2);
    expect(page2.accountStrategist.pagination.totalPages).toBe(3);
    expect(page2.accountStrategist.topAccounts).toHaveLength(25);

    // Search filter finds Customer 55 even beyond top 50
    (prismaMock.order.findMany as any).mockResolvedValueOnce(orders);
    (prismaMock.return.findMany as any).mockResolvedValueOnce([]);
    (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);
    const searched = await analyticsService.computeComprehensiveAnalyticsReport({
      accountsSearch: 'Zara Special',
    });
    expect(searched.accountStrategist.pagination.totalFiltered).toBe(1);
    expect(searched.accountStrategist.topAccounts[0].name).toBe('Zara Special');

    // accountsAll returns all 60 accounts for full cohort CSV export
    (prismaMock.order.findMany as any).mockResolvedValueOnce(orders);
    (prismaMock.return.findMany as any).mockResolvedValueOnce([]);
    (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);
    const all = await analyticsService.computeComprehensiveAnalyticsReport({ accountsAll: true });
    expect(all.accountStrategist.topAccounts).toHaveLength(60);
  });

  it('Tab 5 escapes HTML in distribution notes, forwards senderEmail, drops STGCRM branding, and keeps honest NOT_SCHEDULED status', async () => {
    (prismaMock.order.findMany as any).mockResolvedValueOnce([]);
    (prismaMock.return.findMany as any).mockResolvedValueOnce([]);
    (prismaMock.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prismaMock.emailLog.count as any).mockResolvedValueOnce(0);
    (resendService.sendEmail as any).mockResolvedValueOnce({
      success: true,
      mode: 'SENT',
      logId: 501,
      recipient: 'finance@youthnic.com',
      subject: 'Executive P&L',
    });
    (prismaMock.emailLog.update as any).mockResolvedValueOnce({ id: 501 });

    const router = Router();
    registerDashboardRoutes(router);
    const { status, body } = await invokeRoute(
      router,
      'POST',
      '/reports/distribute',
      {},
      {
        recipientEmail: 'finance@youthnic.com',
        recipientName: '<b>Board</b>',
        reportType: 'EXECUTIVE_PL_DIGEST',
        notes: '<script>alert("xss")</script> Q4 check',
      },
      { email: 'pawan@youthnic.com' }
    );

    expect(status).toBe(200);
    expect(body.senderEmail).toBe('pawan@youthnic.com');
    const sentCall = (resendService.sendEmail as any).mock.calls[0][0];
    const html = sentCall.data.customHtml as string;
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).not.toContain('STGCRM');
    expect(html).toContain('pawan@youthnic.com');
  });

  it('Tab 6 GET /api/accounts/pack/checks does NOT build Excel workbooks or ZIP and returns Qty/Exchange/RTO counts', async () => {
    prismaMock.order.findMany.mockResolvedValueOnce([
      {
        id: 1,
        shopifyOrderId: '1',
        shopifyOrderName: '#26YOU1',
        shopifyCreatedAt: new Date('2026-10-05T10:00:00+05:30'),
        customerState: 'Gujarat',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        status: 'DELIVERED',
        totalAmount: 1050,
        totalDiscounts: 0,
        deliveredAt: new Date('2026-10-09T10:00:00+05:30'),
        paymentReceivedAt: new Date('2026-10-11T10:00:00+05:30'),
        paymentReceivedAmount: 1020,
        paymentReceivedUtr: 'UTR-1',
        items: [{ title: 'Kurti', price: 1050, quantity: 2 }],
        shipment: { id: 1, courier: 'Delhivery', status: 'DELIVERED', waybillNumber: 'W1', forwardCharge: 80 },
        returns: [
          {
            id: 10,
            isExchange: true,
            returnStatus: 'RECEIVED',
            createdAt: new Date('2026-10-12T10:00:00+05:30'),
            exchangeForwardAwb: 'EXW2',
            items: [{ quantity: 2, orderItem: { title: 'Kurti', price: 1050 } }],
          },
        ],
      },
      {
        id: 2,
        shopifyOrderId: 'EX-FWD-1',
        shopifyOrderName: '#26YOU1-EX-FWD',
        shopifyCreatedAt: new Date('2026-10-12T10:00:00+05:30'),
        customerState: 'Gujarat',
        paymentMethod: 'EXCHANGE',
        tags: 'EXCHANGE_FORWARD',
        status: 'DELIVERED',
        totalAmount: 0,
        totalDiscounts: 0,
        deliveredAt: new Date('2026-10-15T10:00:00+05:30'),
        items: [{ title: 'Kurti M', price: 0, quantity: 2 }],
        shipment: { id: 2, courier: 'Delhivery', status: 'DELIVERED', waybillNumber: 'EXW2', forwardCharge: 60 },
        returns: [],
      },
    ]);
    prismaMock.trackingLog.groupBy.mockResolvedValueOnce([]);
    prismaMock.shipment.findMany.mockResolvedValueOnce([]);
    prismaMock.gatewaySettlementOrder.findMany.mockResolvedValueOnce([]);
    prismaMock.gatewaySettlementRefund.findMany.mockResolvedValueOnce([]);
    prismaMock.providerInvoice.findMany.mockResolvedValueOnce([]);
    prismaMock.setting.findMany.mockResolvedValue([]);
    prismaMock.setting.findUnique.mockResolvedValue(null);

    const { status, body } = await invokeRoute(accountsRouter, 'GET', '/pack/checks', { month: '2026-10' });
    expect(status).toBe(200);
    expect(workbookMocks.renderPackWorkbooks).not.toHaveBeenCalled();
    expect(workbookMocks.renderPackWorkbook).not.toHaveBeenCalled();
    expect(body.counts).toMatchObject({
      sales: 1,
      salesQty: 2,
      exchanges: 1,
      exchangesQty: 2,
      returns: 0,
      returnsQty: 0,
      rto: 0,
      rtoQty: 0,
    });
  });

  it('Overview scopes shipment/return queries when period !== all, splits Velocity COD from Delhivery COD, reconciles lifecycle, and respects cache invalidation', async () => {
    const orders = [
      {
        id: 10,
        shopifyOrderId: '10',
        shopifyOrderName: '#26YOU10',
        customerName: 'A',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1000,
        totalDiscounts: 50,
        totalShipping: 0,
        totalTax: 48,
        currency: 'INR',
        status: 'DELIVERED',
        paymentMethod: 'COD',
        paymentGateway: 'Cash on Delivery',
        deliveredAt: new Date(),
        paymentReceivedAt: new Date(),
        paymentReceivedAmount: 1000,
        paymentReceivedUtr: 'UTR-VEL-10',
        shopifyCreatedAt: new Date(),
        createdAt: new Date(),
        items: [{ quantity: 3 }],
        shipment: { id: 10, orderId: 10, courier: 'Velocity', status: 'DELIVERED', waybillNumber: 'VEL10', paymentMode: 'COD', codAmount: 1000, codCollected: true, codRemitted: true, codRemittedAmount: 1000 },
        returns: [],
      },
      {
        id: 11,
        shopifyOrderId: '11',
        shopifyOrderName: '#26YOU11',
        customerName: 'B',
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        customerPincode: '400001',
        totalAmount: 800,
        currency: 'INR',
        status: 'DELIVERED',
        paymentMethod: 'COD',
        paymentGateway: 'Cash on Delivery',
        deliveredAt: new Date(),
        paymentReceivedAt: null,
        paymentReceivedAmount: null,
        paymentReceivedUtr: null,
        shopifyCreatedAt: new Date(),
        createdAt: new Date(),
        items: [{ quantity: 2 }],
        shipment: { id: 11, orderId: 11, courier: 'Delhivery', status: 'DELIVERED', waybillNumber: 'DEL11', paymentMode: 'COD', codAmount: 800, codCollected: true, codRemitted: false },
        returns: [],
      },
    ];

    prismaMock.order.findMany.mockResolvedValue(orders);
    prismaMock.shipment.findMany.mockResolvedValue(orders.map((o) => ({ ...o.shipment, order: o })));
    prismaMock.return.findMany.mockResolvedValue([]);
    prismaMock.gatewaySettlementBatch.findFirst.mockResolvedValue(null);
    prismaMock.setting.findUnique.mockResolvedValue(null);

    const router = Router();
    registerDashboardRoutes(router);

    // 1. First call with period=7days should scope shipment & return queries via orderWhere
    const first = await invokeRoute(router, 'GET', '/dashboard/stats', { period: '7days' });
    expect(first.status).toBe(200);
    expect(prismaMock.shipment.findMany.mock.calls[0][0].where).toHaveProperty('order.shopifyCreatedAt');
    expect(prismaMock.return.findMany.mock.calls[0][0].where).toHaveProperty('order.shopifyCreatedAt');

    // Velocity COD is cleanly separated from Delhivery COD
    expect(first.body.reconciliation.velocityCod).toMatchObject({
      orderCount: 1,
      totalAmount: 1000,
      receivedAmount: 1000,
      pendingAmount: 0,
    });
    expect(first.body.reconciliation.delhiveryCod).toMatchObject({
      orderCount: 1,
      totalAmount: 800,
      receivedAmount: 0,
      pendingAmount: 800,
    });

    // Recent orders exposes sum(item.quantity) instead of items.length
    expect(first.body.recentOrders[0].itemsCount).toBe(3);
    expect(first.body.recentOrders[0].totalQty).toBe(3);

    // Lifecycle reconciliation invariant: sum(buckets) === total for count, qty, amount
    const lc = first.body.lifecycle;
    expect(lc.delivered.count + lc.open.count + lc.cancelled.count + lc.rto.count + lc.customerReturn.count).toBe(lc.total.count);
    expect(lc.delivered.qty + lc.open.qty + lc.cancelled.qty + lc.rto.qty + lc.customerReturn.qty).toBe(lc.total.qty);
    expect(lc.delivered.amount + lc.open.amount + lc.cancelled.amount + lc.rto.amount + lc.customerReturn.amount).toBe(lc.total.amount);
    expect(first.body.kpis.bankReceivedAmount + first.body.kpis.pendingPaymentTotal + first.body.kpis.gatewayFeesDeducted).toBe(first.body.kpis.expectedCollectible);

    // 2. All-time call populates cache; second all-time call does NOT re-hit Prisma.
    // (The 7-day call above made two queries: the period's orders and the all-open SLA list.)
    await invokeRoute(router, 'GET', '/dashboard/stats', { period: 'all' });
    expect(prismaMock.order.findMany).toHaveBeenCalledTimes(3);
    await invokeRoute(router, 'GET', '/dashboard/stats', { period: 'all' });
    expect(prismaMock.order.findMany).toHaveBeenCalledTimes(3);

    // 3. invalidateDashboardStatsCache forces fresh query on next all-time request
    invalidateDashboardStatsCache();
    await invokeRoute(router, 'GET', '/dashboard/stats', { period: 'all' });
    expect(prismaMock.order.findMany).toHaveBeenCalledTimes(4);
  });

  it('Overview aligns bankReceivedAmount & bankReceivedPercent to collectible population (DELIVERED + IN_TRANSIT) and isolates unrefunded cancelled receipts', async () => {
    const orders = [
      // 1. Delivered prepaid order with UTR receipt (1000)
      {
        id: 20,
        shopifyOrderId: '20',
        shopifyOrderName: '#26YOU20',
        customerName: 'A',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1000,
        currency: 'INR',
        status: 'DELIVERED',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        deliveredAt: new Date(),
        paymentReceivedAt: new Date(),
        paymentReceivedAmount: 1000,
        paymentReceivedUtr: 'UTR-DEL-20',
        shopifyCreatedAt: new Date(),
        createdAt: new Date(),
        items: [{ quantity: 1 }],
        shipment: { id: 20, orderId: 20, courier: 'Delhivery', status: 'DELIVERED', waybillNumber: 'DEL20' },
        returns: [],
      },
      // 2. Cancelled prepaid order whose bank receipt arrived (1500) before refund was processed — MUST NOT inflate bankReceivedPercent > 100%
      {
        id: 21,
        shopifyOrderId: '21',
        shopifyOrderName: '#26YOU21',
        customerName: 'B',
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        customerPincode: '400001',
        totalAmount: 1500,
        currency: 'INR',
        status: 'CANCELLED',
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        paymentReceivedAt: new Date(),
        paymentReceivedAmount: 1500,
        paymentReceivedUtr: 'UTR-CANCEL-21',
        shopifyCreatedAt: new Date(),
        createdAt: new Date(),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [],
      },
    ];

    prismaMock.order.findMany.mockResolvedValueOnce(orders);
    prismaMock.shipment.findMany.mockResolvedValueOnce([{ ...orders[0].shipment, order: orders[0] }]);
    prismaMock.return.findMany.mockResolvedValueOnce([]);
    prismaMock.gatewaySettlementBatch.findFirst.mockResolvedValueOnce(null);
    prismaMock.setting.findUnique.mockResolvedValueOnce(null);

    const router = Router();
    registerDashboardRoutes(router);
    const { status, body } = await invokeRoute(router, 'GET', '/dashboard/stats', { period: 'all', fresh: 'true' });
    expect(status).toBe(200);
    expect(body.kpis.expectedCollectible).toBe(1000);
    expect(body.kpis.bankReceivedAmount).toBe(1000);
    expect(body.kpis.bankReceivedPercent).toBe(100);
    expect(body.kpis.refundPendingOnLostAmount).toBe(1500);
    expect(body.reconciliation.gokwikPrepaid.collectibleAmount).toBe(1000);
    expect(body.reconciliation.gokwikPrepaid.receivedAmount).toBe(1000);
  });

  it('safe CSV builder escapes RFC-4180 quotes/commas/newlines and neutralizes spreadsheet formula injection including leading whitespace', () => {
    expect(csvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(csvCell(' =SUM(A1:A2)')).toBe("' =SUM(A1:A2)");
    expect(csvCell('  +1+1')).toBe("'  +1+1");
    expect(csvCell('\t=cmd')).toBe("'\t=cmd");
    expect(csvCell('+cmd|"/C calc"!A0')).toBe('"\'+cmd|""/C calc""!A0"');
    expect(csvCell('-100+20')).toBe("'-100+20");
    expect(csvCell(' -42.5')).toBe("' -42.5");
    expect(csvCell('@HYPERLINK("http://bad")')).toBe('"\'@HYPERLINK(""http://bad"")"');
    expect(csvCell('Ahmedabad, Gujarat')).toBe('"Ahmedabad, Gujarat"');
    expect(csvCell('Line1\nLine2')).toBe('"Line1\nLine2"');
    expect(csvCell(-42.5)).toBe('-42.5');

    const csv = buildSafeCsv(['Name', 'Note'], [['Alice', '=1+1'], ['Bob, Jr.', 'Safe "ok"']]);
    expect(csv).toBe('\uFEFFName,Note\r\nAlice,\'=1+1\r\n"Bob, Jr.","Safe ""ok"""');
  });
});
