import { describe, it, expect, vi, beforeEach } from 'vitest';
import { analyticsService, classifyAnalyticsOutcome } from '../src/modules/analytics/analytics.service';
import prisma from '../src/database/prisma';
import { resendService } from '../src/modules/email/resend.service';

vi.mock('../src/database/prisma', () => ({
  default: {
    order: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
    return: {
      findMany: vi.fn(),
    },
    emailLog: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('../src/modules/email/resend.service', () => ({
  resendService: {
    sendEmail: vi.fn(),
  },
}));

describe('AnalyticsService (Executive Reporter, Account Strategist, Report Distribution)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes comprehensive analytics with executive insights and RFM customer accounts', async () => {
    const mockOrders = [
      {
        id: 1,
        shopifyOrderName: '#26YOU101',
        customerName: 'Aarav Patel',
        customerPhone: '919876543210',
        customerEmail: 'aarav@example.com',
        customerCity: 'Ahmedabad',
        customerState: 'Gujarat',
        totalAmount: 1200,
        paymentMethod: 'Pre-paid',
        status: 'DELIVERED',
        gatewayFee: 30,
        createdAt: new Date('2026-10-01'),
        shopifyCreatedAt: new Date('2026-10-01'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'AWB101', courier: 'Delhivery', forwardCharge: 110, netBilledCost: 110, shippingCostSource: 'ACTUAL' },
        returns: [],
      },
      {
        id: 2,
        shopifyOrderName: '#26YOU102',
        customerName: 'Aarav Patel',
        customerPhone: '919876543210',
        customerEmail: 'aarav@example.com',
        customerCity: 'Ahmedabad',
        customerState: 'Gujarat',
        totalAmount: 2000,
        paymentMethod: 'Pre-paid',
        status: 'DELIVERED',
        gatewayFee: 50,
        createdAt: new Date('2026-10-15'),
        shopifyCreatedAt: new Date('2026-10-15'),
        items: [{ quantity: 2 }],
        shipment: { waybillNumber: 'AWB102', courier: 'Delhivery', forwardCharge: 120, netBilledCost: 120, shippingCostSource: 'ACTUAL' },
        returns: [],
      },
      {
        id: 3,
        shopifyOrderName: '#26YOU103',
        customerName: 'Priya Sharma',
        customerPhone: '919876543211',
        customerEmail: 'priya@example.com',
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        totalAmount: 850,
        paymentMethod: 'COD',
        status: 'RTO_DELIVERED',
        gatewayFee: null,
        createdAt: new Date('2026-10-20'),
        shopifyCreatedAt: new Date('2026-10-20'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'AWB103', courier: 'Velocity', forwardCharge: 100, rtoCharge: 95, reversalAmount: 70 },
        returns: [],
      },
    ];

    (prisma.order.findMany as any).mockResolvedValueOnce(mockOrders);
    (prisma.return.findMany as any).mockResolvedValueOnce([{ refundAmount: 0 }]);
    (prisma.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prisma.emailLog.count as any).mockResolvedValueOnce(0);

    const report = await analyticsService.computeComprehensiveAnalyticsReport();

    expect(report.success).toBe(true);
    expect(report.kpis.totalOrders).toBe(3);
    expect(report.kpis.totalGrossRevenue).toBe(4050);
    expect(report.kpis.totalPrepaidOrders).toBe(2);
    expect(report.kpis.totalCodOrders).toBe(1);

    // Executive Insights (/agency-analytics-reporter)
    expect(report.executiveInsights).toBeDefined();
    expect(report.executiveInsights.realizedNetMargin).toBeGreaterThan(0);
    expect(report.executiveInsights.deliverySuccessRate).toBeGreaterThan(0);
    expect(report.executiveInsights.strategicRecommendations).toHaveLength(3);

    // Account Strategist (/agency-account-strategist)
    expect(report.accountStrategist.totalCustomerAccounts).toBe(2);
    expect(report.accountStrategist.repeatCustomerAccounts).toBe(1); // Aarav has 2 orders
    expect(report.accountStrategist.repeatCustomerRate).toBe(50);
    expect(report.accountStrategist.topAccounts).toHaveLength(2);

    // Aarav should be a Champion (2 delivered prepaid orders, >3000 spend) with normalized 10-digit Indian phone
    const aarav = report.accountStrategist.topAccounts.find((a) => a.phone === '9876543210');
    expect(aarav?.accountKey).toBe('9876543210');
    expect(aarav).toBeDefined();
    expect(aarav?.segment).toBe('CHAMPION');
    expect(aarav?.healthScore).toBe('GREEN');

    // Priya should be flagged as AT_RISK due to RTO (normalized 10-digit phone)
    const priya = report.accountStrategist.topAccounts.find((a) => a.phone === '9876543211');
    expect(priya).toBeDefined();
    expect(priya?.segment).toBe('AT_RISK');
    expect(priya?.healthScore).toBe('RED');

    // Report Distribution Status (honest manual schedule until crons exist in scheduler.ts)
    expect(report.distributionSchedule).toBeDefined();
    expect(report.distributionSchedule.dailyReport.status).toBe('NOT_SCHEDULED');
    expect(report.distributionSchedule.weeklyReport.status).toBe('NOT_SCHEDULED');
    // No hardcoded static "184 prepaid orders" recommendation or hardcoded 98.7 score
    expect(report.executiveInsights.strategicRecommendations.some((r) => r.action.includes('184'))).toBe(false);
    expect(report.executiveInsights.dataQualityScore).not.toBe(98.7);
  });

  it('fixes P0 bugs: Low RTO tag, double seller-cancel, exchanges/duplicate drafts, IST months, bank receipts, and shipping costs', async () => {
    const mockOrders = [
      // 1. Confirmed COD with GoKwik "Low RTO" tag — MUST stay DELIVERED (never RTO/cancelled!)
      {
        id: 10,
        shopifyOrderId: '10',
        shopifyOrderName: '#26YOU10',
        customerName: 'Ravi',
        customerPhone: '919000000010',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1000,
        paymentMethod: 'COD',
        tags: 'Low RTO, COD_CONFIRMED',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-11-05T10:00:00Z'),
        paymentReceivedAt: new Date('2026-11-10T10:00:00Z'),
        paymentReceivedAmount: 1000,
        paymentReceivedUtr: 'UTR-COD-10',
        shopifyCreatedAt: new Date('2026-10-31T19:00:00Z'), // 2026-11-01 00:30 IST -> November!
        createdAt: new Date('2026-10-31T19:00:00Z'),
        items: [{ quantity: 2 }],
        shipment: {
          waybillNumber: 'DEL10',
          courier: 'Delhivery',
          status: 'DELIVERED',
          trackingStatus: 'Delivered - return window open', // generic "return" text must NOT trigger RTO
          forwardCharge: 80,
          reversalAmount: 70, // weight credit, NOT RTO freight!
          shippingCostSource: 'ACTUAL',
        },
        returns: [],
      },
      // 2. Seller cancelled order (unshipped) — MUST be subtracted ONCE, zero forward/reverse/COD shipping
      {
        id: 11,
        shopifyOrderId: '11',
        shopifyOrderName: '#26YOU11',
        customerName: 'Meera',
        customerPhone: '919000000011',
        customerCity: 'Pune',
        customerState: 'Maharashtra',
        customerPincode: '411001',
        totalAmount: 500,
        paymentMethod: 'COD',
        tags: 'cancel_by_seller',
        status: 'CANCELLED',
        shopifyCreatedAt: new Date('2026-11-02T10:00:00Z'),
        createdAt: new Date('2026-11-02T10:00:00Z'),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [],
      },
      // 3. C2P converted order (paymentMethod still COD, tagged c2p_converted) — MUST count as Prepaid
      {
        id: 12,
        shopifyOrderId: '12',
        shopifyOrderName: '#26YOU12',
        customerName: 'Neha',
        customerPhone: '919000000012',
        customerCity: 'Delhi',
        customerState: 'Delhi',
        customerPincode: '110001',
        totalAmount: 1500,
        paymentMethod: 'COD',
        financialStatus: 'paid',
        tags: 'c2p_converted, GoKwik',
        status: 'IN_TRANSIT',
        paymentVerified: true,
        paymentReceivedAt: new Date('2026-11-04T10:00:00Z'),
        paymentReceivedAmount: 1470,
        paymentReceivedUtr: null, // missing UTR -> NOT yet counted in bank receivedPayment!
        gatewayFee: 30,
        shopifyCreatedAt: new Date('2026-11-03T10:00:00Z'),
        createdAt: new Date('2026-11-03T10:00:00Z'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'VEL12', courier: 'Velocity', status: 'IN_TRANSIT', forwardCharge: 90 },
        returns: [],
      },
      // 4. Exchange replacement (-EX-FWD) — MUST be completely excluded
      {
        id: 13,
        shopifyOrderId: 'EX-FWD-10',
        shopifyOrderName: '#26YOU10-EX-FWD',
        customerName: 'Ravi',
        customerPhone: '919000000010',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 0,
        paymentMethod: 'EXCHANGE',
        tags: 'EXCHANGE_FORWARD',
        status: 'DELIVERED',
        shopifyCreatedAt: new Date('2026-11-06T10:00:00Z'),
        createdAt: new Date('2026-11-06T10:00:00Z'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'EX13', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 65 },
        returns: [],
      },
      // 5. Duplicate draft order — MUST be completely excluded
      {
        id: 14,
        shopifyOrderId: '14',
        shopifyOrderName: '#26YOU14',
        customerName: 'Ravi',
        customerPhone: '919000000010',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1000,
        paymentMethod: 'Pre-paid',
        paymentVerificationSource: 'duplicate_draft_of:#26YOU10',
        status: 'DELIVERED',
        shopifyCreatedAt: new Date('2026-11-06T12:00:00Z'),
        createdAt: new Date('2026-11-06T12:00:00Z'),
        items: [{ quantity: 2 }],
        shipment: null,
        returns: [],
      },
    ];

    (prisma.order.findMany as any).mockResolvedValueOnce(mockOrders);
    (prisma.return.findMany as any).mockResolvedValueOnce([]);
    (prisma.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prisma.emailLog.count as any).mockResolvedValueOnce(0);

    const report = await analyticsService.computeComprehensiveAnalyticsReport();

    // Exchanges and duplicate drafts excluded -> only 3 real orders
    expect(report.kpis.totalOrders).toBe(3);
    expect(report.kpis.totalGrossRevenue).toBe(3000);
    // C2P order (#12) counted as Prepaid -> 1 prepaid, 2 COD
    expect(report.kpis.totalPrepaidOrders).toBe(1);
    expect(report.kpis.totalCodOrders).toBe(2);

    // IST boundary: order #10 placed 2026-10-31T19:00Z (00:30 IST Nov 1) MUST be in 2026-11 only
    expect(report.monthlyReport).toHaveLength(1);
    const nov = report.monthlyReport[0];
    expect(nov.monthKey).toBe('2026-11');
    expect(nov.noOfOrders).toBe(3);
    expect(nov.grossAmount).toBe(3000);
    expect(nov.grossQty).toBe(4); // 2 + 1 + 1
    // Low RTO order #10 is NOT in rtoCancel; seller cancel #11 is ONLY in sellerCancel (no double subtraction!)
    expect(nov.rtoCancelAmount).toBe(0);
    expect(nov.rtoCancelQty).toBe(0);
    expect(nov.sellerCancelAmount).toBe(500);
    expect(nov.sellerCancelQty).toBe(1);
    expect(nov.forwardSalesAmount).toBe(2500);
    expect(nov.forwardSalesQty).toBe(3);
    // Forward shipping: 80 (#10) + 90 (#12); unshipped cancel #11 = 0 (no ₹106.44 fallback!)
    expect(nov.shippingCostF).toBe(170);
    // Reverse shipping: 0 (reversalAmount 70 is weight credit, not RTO charge!)
    expect(nov.shippingCostR).toBe(0);
    // COD fee: only delivered COD #10 = 38 (cancelled COD #11 = 0!)
    expect(nov.codCollectionFee).toBe(38);
    // Bank receivedPayment: only #10 (has UTR) = 1000; #12 lacks UTR -> 0!
    expect(nov.receivedPayment).toBe(1000);

    // Courier report excludes unshipped #11 and exchange #13; Delhivery #10 has 0 RTO despite "return" text
    const delhivery = report.courierReport.find((c) => c.courierName === 'Delhivery');
    const velocity = report.courierReport.find((c) => c.courierName === 'Velocity');
    expect(delhivery).toMatchObject({ totalOrders: 1, totalCost: 80, totalRtoOrders: 0 });
    expect(velocity).toMatchObject({ totalOrders: 1, totalCost: 90, totalRtoOrders: 0 });

    // Ravi only has 1 real order (exchange #13 and duplicate #14 excluded) -> NOT a repeat buyer!
    expect(report.accountStrategist.repeatCustomerAccounts).toBe(0);
    // Realized net margin starts from delivered order #10 (1000) minus shipping (170) & pgFee (30) = 800
    expect(report.executiveInsights.realizedNetMargin).toBe(800);
  });

  it('classifyAnalyticsOutcome keeps Low RTO / High RTO risk tags and NDR out of RTO/Cancelled', () => {
    expect(classifyAnalyticsOutcome({ status: 'DELIVERED', tags: 'Low RTO, COD_CONFIRMED' }).outcome).toBe('DELIVERED');
    expect(classifyAnalyticsOutcome({ status: 'IN_TRANSIT', tags: 'High RTO, gokwik_cod_blocking' }).outcome).toBe('IN_TRANSIT');
    expect(classifyAnalyticsOutcome({ status: 'FAILED_DELIVERY', tags: 'COD' }).outcome).toBe('IN_TRANSIT');
    expect(classifyAnalyticsOutcome({ status: 'CANCELLED', tags: 'cancel_by_seller' })).toMatchObject({
      outcome: 'CANCELLED',
      isSellerCancel: true,
    });
    expect(
      classifyAnalyticsOutcome({
        status: 'DELIVERED',
        returns: [{ returnStatus: 'RECEIVED', isExchange: false }],
      }).outcome
    ).toBe('CUSTOMER_RETURN');
    expect(
      classifyAnalyticsOutcome({
        status: 'DELIVERED',
        returns: [{ returnStatus: 'RECEIVED', isExchange: true }],
      })
    ).toMatchObject({ outcome: 'DELIVERED', isExchange: true });
  });

  it('distributes analytics report and creates an audit log entry', async () => {
    (prisma.order.findMany as any).mockResolvedValueOnce([]);
    (prisma.return.findMany as any).mockResolvedValueOnce([]);
    (prisma.emailLog.findFirst as any).mockResolvedValueOnce(null);
    (prisma.emailLog.count as any).mockResolvedValueOnce(1);

    (resendService.sendEmail as any).mockResolvedValueOnce({
      success: true,
      mode: 'SENT',
      logId: 999,
      recipient: 'accounts@youthnic.com',
      subject: 'Youthnic Executive Analytics Digest',
    });
    (prisma.emailLog.update as any).mockResolvedValueOnce({ id: 999 });

    const result = await analyticsService.distributeAnalyticsReport({
      recipientEmail: 'accounts@youthnic.com',
      recipientName: 'Finance Desk',
      reportType: 'EXECUTIVE_PL_DIGEST',
      notes: 'Weekly financial distribution for board review',
    });

    expect(result.success).toBe(true);
    expect(result.logId).toBe(999);
    expect(result.status).toBe('SENT');
    expect(resendService.sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'accounts@youthnic.com',
        templateType: 'CUSTOM',
      })
    );
    expect(prisma.emailLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 999 },
        data: expect.objectContaining({
          templateType: 'ANALYTICS_REPORT_DISTRIBUTION',
        }),
      })
    );
  });

  it('validates recipient email before distribution', async () => {
    await expect(
      analyticsService.distributeAnalyticsReport({
        recipientEmail: 'invalid-email',
        reportType: 'EXECUTIVE_PL_DIGEST',
      })
    ).rejects.toThrow('A valid recipient email address is required');
  });
});
