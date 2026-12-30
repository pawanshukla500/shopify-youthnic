import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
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
}));

vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/email/resend.service', () => ({
  resendService: { sendEmail: vi.fn() },
}));

import { analyticsService } from '../src/modules/analytics/analytics.service';
import { buildMonthlyReconCsvData, computeMonthlyReconTotals } from '../frontend/src/shared/monthly-recon';
import { buildSafeCsv } from '../frontend/src/shared/lib';

describe('Monthly Financial & Status Reconciliation — Rupee Bridge, Freight Split & CSV Export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('isolates unrefunded Customer Return / Cancel / RTO bank receipts into unrefundedOnLostAmount so receivedPayment + pendingPayment never exceeds collectibleAmount', async () => {
    const orders = [
      // 1. Delivered Prepaid (settled net of gateway MDR fee)
      {
        id: 1,
        shopifyOrderId: '1',
        shopifyOrderName: '#26YOU-S1',
        customerName: 'Asha',
        customerPhone: '9876543210',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1500.5,
        totalDiscounts: 100.25,
        totalShipping: 0,
        totalTax: 71.45,
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-09-08T10:00:00+05:30'),
        paymentReceivedAt: new Date('2026-09-10T10:00:00+05:30'),
        paymentReceivedAmount: 1470.5,
        paymentReceivedUtr: 'UTR-PRE-1',
        gatewayFee: 30,
        shopifyCreatedAt: new Date('2026-09-05T10:00:00+05:30'),
        createdAt: new Date('2026-09-05T10:00:00+05:30'),
        items: [{ quantity: 2 }],
        shipment: {
          waybillNumber: 'DEL1',
          courier: 'Delhivery',
          status: 'DELIVERED',
          forwardCharge: 82.4,
          shippingCostSource: 'ACTUAL',
        },
        returns: [],
      },
      // 2. Delivered COD (remitted in bank)
      {
        id: 2,
        shopifyOrderId: '2',
        shopifyOrderName: '#26YOU-S2',
        customerName: 'Bina',
        customerPhone: '9876543211',
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        customerPincode: '400001',
        totalAmount: 1200,
        totalDiscounts: 50,
        paymentMethod: 'COD',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-09-12T10:00:00+05:30'),
        paymentReceivedAt: new Date('2026-09-15T10:00:00+05:30'),
        paymentReceivedAmount: 1200,
        paymentReceivedUtr: 'UTR-COD-2',
        shopifyCreatedAt: new Date('2026-09-09T10:00:00+05:30'),
        createdAt: new Date('2026-09-09T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: {
          waybillNumber: 'VEL2',
          courier: 'Velocity',
          status: 'DELIVERED',
          forwardCharge: 75.6,
          codRemitted: true,
          codRemittanceRef: 'REM-2',
          codRemittedAmount: 1200,
          shippingCostSource: 'ACTUAL',
        },
        returns: [],
      },
      // 3. Delivered COD (unremitted -> pendingOnDelivered)
      {
        id: 3,
        shopifyOrderId: '3',
        shopifyOrderName: '#26YOU-S3',
        customerName: 'Chetan',
        customerPhone: '9876543212',
        customerCity: 'Pune',
        customerState: 'Maharashtra',
        customerPincode: '411001',
        totalAmount: 899.92,
        totalDiscounts: 0,
        paymentMethod: 'COD',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-09-20T10:00:00+05:30'),
        paymentReceivedAt: null,
        paymentReceivedAmount: null,
        paymentReceivedUtr: null,
        shopifyCreatedAt: new Date('2026-09-16T10:00:00+05:30'),
        createdAt: new Date('2026-09-16T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: {
          waybillNumber: 'DEL3',
          courier: 'Delhivery',
          status: 'DELIVERED',
          forwardCharge: 70,
          shippingCostSource: 'ACTUAL',
        },
        returns: [],
      },
      // 4. Open / In-Transit COD (-> pendingOnOpen, included in collectibleAmount)
      {
        id: 4,
        shopifyOrderId: '4',
        shopifyOrderName: '#26YOU-S4',
        customerName: 'Dev',
        customerPhone: '9876543213',
        customerCity: 'Delhi',
        customerState: 'Delhi',
        customerPincode: '110001',
        totalAmount: 1450.25,
        totalDiscounts: 75,
        paymentMethod: 'COD',
        status: 'IN_TRANSIT',
        shopifyCreatedAt: new Date('2026-09-25T10:00:00+05:30'),
        createdAt: new Date('2026-09-25T10:00:00+05:30'),
        items: [{ quantity: 2 }],
        shipment: {
          waybillNumber: 'DEL4',
          courier: 'Delhivery',
          status: 'IN_TRANSIT',
          forwardCharge: 88,
          shippingCostSource: 'ACTUAL',
        },
        returns: [],
      },
      // 5. Customer Return whose bank receipt arrived (1070.49) with NO processed refund yet -> MUST go to unrefundedOnLostAmount!
      {
        id: 5,
        shopifyOrderId: '5',
        shopifyOrderName: '#26YOU-S5',
        customerName: 'Esha',
        customerPhone: '9876543214',
        customerCity: 'Jaipur',
        customerState: 'Rajasthan',
        customerPincode: '302001',
        totalAmount: 1070.49,
        totalDiscounts: 20,
        paymentMethod: 'Pre-paid',
        paymentGateway: 'phonepe',
        status: 'RETURN_RECEIVED',
        deliveredAt: new Date('2026-09-14T10:00:00+05:30'),
        paymentReceivedAt: new Date('2026-09-12T10:00:00+05:30'),
        paymentReceivedAmount: 1070.49,
        paymentReceivedUtr: 'UTR-RET-5',
        shopifyCreatedAt: new Date('2026-09-10T10:00:00+05:30'),
        createdAt: new Date('2026-09-10T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: {
          waybillNumber: 'DEL5',
          courier: 'Delhivery',
          status: 'DELIVERED',
          forwardCharge: 80,
          shippingCostSource: 'ACTUAL',
        },
        returns: [
          { returnStatus: 'RECEIVED', isExchange: false, refundStatus: 'PENDING', refundAmount: 0, shippingCharge: 92.5 },
          { returnStatus: 'CANCELLED', isExchange: false, refundStatus: 'NONE', refundAmount: 0, shippingCharge: 55 }, // cancelled return freight ignored
        ],
      },
      // 6. Cancelled prepaid order with UTR receipt (600) and partial processed refund (200) -> net 400 in unrefundedOnLostAmount
      {
        id: 6,
        shopifyOrderId: '6',
        shopifyOrderName: '#26YOU-S6',
        customerName: 'Farah',
        customerPhone: '9876543215',
        customerCity: 'Ahmedabad',
        customerState: 'Gujarat',
        customerPincode: '380001',
        totalAmount: 600,
        totalDiscounts: 0,
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        status: 'CANCELLED',
        paymentReceivedAt: new Date('2026-09-11T10:00:00+05:30'),
        paymentReceivedAmount: 600,
        paymentReceivedUtr: 'UTR-CAN-6',
        shopifyCreatedAt: new Date('2026-09-11T09:00:00+05:30'),
        createdAt: new Date('2026-09-11T09:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: null,
        returns: [
          { returnStatus: 'REFUNDED', isExchange: false, refundStatus: 'PROCESSED', refundAmount: 200, shippingCharge: 0 },
        ],
      },
      // 7. RTO COD order with forward + RTO freight
      {
        id: 7,
        shopifyOrderId: '7',
        shopifyOrderName: '#26YOU-S7',
        customerName: 'Gaurav',
        customerPhone: '9876543216',
        customerCity: 'Indore',
        customerState: 'Madhya Pradesh',
        customerPincode: '452001',
        totalAmount: 799.33,
        totalDiscounts: 30,
        paymentMethod: 'COD',
        status: 'RTO_DELIVERED',
        shopifyCreatedAt: new Date('2026-09-18T10:00:00+05:30'),
        createdAt: new Date('2026-09-18T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: {
          waybillNumber: 'VEL7',
          courier: 'Velocity',
          status: 'RTO_DELIVERED',
          forwardCharge: 90,
          rtoCharge: 84.75,
          shippingCostSource: 'ACTUAL',
        },
        returns: [],
      },
    ];

    prismaMock.order.findMany.mockResolvedValueOnce(orders);
    prismaMock.return.findMany.mockResolvedValueOnce([{ orderId: 6, refundAmount: 200 }]);
    prismaMock.emailLog.findFirst.mockResolvedValueOnce(null);
    prismaMock.emailLog.count.mockResolvedValueOnce(0);

    const report = await analyticsService.computeComprehensiveAnalyticsReport();
    expect(report.monthlyReport).toHaveLength(1);
    const sep = report.monthlyReport[0];

    // 1. Exact rupee partition: Delivered + Open + Cancel + RTO + Customer Return === Gross (<= 0.02)
    const partitionSum =
      sep.deliveredAmount +
      sep.openAmount +
      sep.cancelAmount +
      sep.rtoAmount +
      sep.customerReturnAmount;
    expect(Math.abs(partitionSum - sep.grossAmount)).toBeLessThanOrEqual(0.02);
    expect(sep.deliveredAmount).toBe(3600.42);
    expect(sep.netDeliveredAmount).toBe(3600.42);
    expect(sep.openAmount).toBe(1450.25);
    expect(sep.cancelAmount).toBe(600);
    expect(sep.rtoAmount).toBe(799.33);
    expect(sep.customerReturnAmount).toBe(1070.49);
    expect(sep.discountAmount).toBe(275.25);

    // 2. Exact bank collectible bridge: unrefunded lost receipts (1070.49 + 400 = 1470.49) NEVER inflate receivedPayment
    expect(sep.collectibleAmount).toBe(5050.67);
    expect(sep.receivedPrepaid).toBe(1470.5);
    expect(sep.receivedCod).toBe(1200);
    expect(sep.receivedPayment).toBe(2670.5);
    expect(sep.gatewayFeesDeducted).toBe(30);
    expect(sep.pendingOnDelivered).toBe(899.92);
    expect(sep.pendingOnOpen).toBe(1450.25);
    expect(sep.pendingPayment).toBe(2350.17);
    expect(sep.unrefundedOnLostAmount).toBe(1470.49);

    // Exact collectible equality: receivedPayment + gatewayFeesDeducted + pendingPayment === collectibleAmount
    expect(
      Math.round((sep.receivedPayment + sep.gatewayFeesDeducted + sep.pendingPayment) * 100) / 100
    ).toBe(sep.collectibleAmount);
    expect(sep.receivedPayment + sep.pendingPayment).toBeLessThanOrEqual(sep.collectibleAmount);

    // 3. Exact freight split: forwardFreight + rtoFreight + returnFreight === actualFreight
    expect(sep.forwardFreight).toBe(486); // 82.4 + 75.6 + 70 + 88 + 80 + 90
    expect(sep.rtoFreight).toBe(84.75);
    expect(sep.returnFreight).toBe(92.5); // cancelled return freight (55) excluded
    expect(sep.shippingCostR).toBe(177.25);
    expect(sep.actualFreight).toBe(663.25);
    expect(Math.round((sep.forwardFreight + sep.rtoFreight + sep.returnFreight) * 100) / 100).toBe(
      sep.actualFreight
    );
    expect(sep.manifestedCount).toBe(6);

    // 4. KPI totals carry through new summary fields
    expect(report.kpis.totalDiscounts).toBe(275.25);
    expect(report.kpis.totalOpenAmount).toBe(1450.25);
    expect(report.kpis.totalCollectibleAmount).toBe(5050.67);
    expect(report.kpis.totalBankReceived).toBe(2670.5);
    expect(report.kpis.totalPendingPayment).toBe(2350.17);
    expect(report.kpis.totalUnrefundedOnLostAmount).toBe(1470.49);
    expect(report.kpis.totalForwardFreight).toBe(486);
    expect(report.kpis.totalRtoFreight).toBe(84.75);
    expect(report.kpis.totalReturnFreight).toBe(92.5);
  });

  it('satisfies strict receivedPayment + pendingPayment === collectibleAmount when gatewayFeesDeducted is zero', async () => {
    const orders = [
      {
        id: 11,
        shopifyOrderId: '11',
        shopifyOrderName: '#26YOU-C1',
        customerName: 'Kiran',
        customerPhone: '9800000011',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1000,
        paymentMethod: 'COD',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-10-05T10:00:00+05:30'),
        paymentReceivedAt: new Date('2026-10-09T10:00:00+05:30'),
        paymentReceivedAmount: 1000,
        paymentReceivedUtr: 'UTR-COD-11',
        shopifyCreatedAt: new Date('2026-10-01T10:00:00+05:30'),
        createdAt: new Date('2026-10-01T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'W11', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 75, shippingCostSource: 'ACTUAL' },
        returns: [],
      },
      {
        id: 12,
        shopifyOrderId: '12',
        shopifyOrderName: '#26YOU-C2',
        customerName: 'Lata',
        customerPhone: '9800000012',
        customerCity: 'Mumbai',
        customerState: 'Maharashtra',
        customerPincode: '400001',
        totalAmount: 1250.75,
        paymentMethod: 'COD',
        status: 'IN_TRANSIT',
        shopifyCreatedAt: new Date('2026-10-02T10:00:00+05:30'),
        createdAt: new Date('2026-10-02T10:00:00+05:30'),
        items: [{ quantity: 2 }],
        shipment: { waybillNumber: 'W12', courier: 'Delhivery', status: 'IN_TRANSIT', forwardCharge: 85, shippingCostSource: 'ACTUAL' },
        returns: [],
      },
    ];

    prismaMock.order.findMany.mockResolvedValueOnce(orders);
    prismaMock.return.findMany.mockResolvedValueOnce([]);
    prismaMock.emailLog.findFirst.mockResolvedValueOnce(null);
    prismaMock.emailLog.count.mockResolvedValueOnce(0);

    const report = await analyticsService.computeComprehensiveAnalyticsReport();
    const oct = report.monthlyReport[0];
    expect(oct.gatewayFeesDeducted).toBe(0);
    expect(oct.receivedPayment + oct.pendingPayment).toBe(oct.collectibleAmount);
    expect(oct.unrefundedOnLostAmount).toBe(0);
  });

  it('builds safe RFC-4180 CSV with all ₹ bridge, freight split, and totals columns neutralized via csvCell', () => {
    const sampleRows = [
      {
        month: '=September 2026', // adversarial formula string to verify neutralization
        monthKey: '2026-09',
        isMtd: false,
        noOfOrders: 7,
        prepaidCount: 3,
        codCount: 4,
        prepaidPercent: 42.9,
        grossAmount: 7520.49,
        grossQty: 9,
        discounts: 275.25,
        discountAmount: 275.25,
        shippingCollected: 0,
        taxAmount: 71.45,
        deliveredCount: 3,
        deliveredQty: 4,
        deliveredAmount: 3600.42,
        netDeliveredAmount: 3600.42,
        openCount: 1,
        openQty: 2,
        openAmount: 1450.25,
        cancelledCount: 1,
        cancelledQty: 1,
        cancelQty: 1,
        cancelledAmount: 600,
        cancelAmount: 600,
        sellerCancelCount: 0,
        sellerCancelAmount: 0,
        sellerCancelQty: 0,
        rtoCount: 1,
        rtoQty: 1,
        rtoAmount: 799.33,
        customerReturnCount: 1,
        customerReturnQty: 1,
        customerReturnAmount: 1070.49,
        exchangeCount: 1,
        exchangeQty: 1,
        rtoCancelAmount: 2469.82,
        rtoCancelQty: 3,
        forwardSalesAmount: 5050.67,
        forwardSalesQty: 6,
        manifestedCount: 6,
        shippingCostF: 486,
        shippingCostR: 177.25,
        forwardFreight: 486,
        rtoFreight: 84.75,
        returnFreight: 92.5,
        actualFreight: 663.25,
        actualFreightCoveragePct: 100,
        codCollectionFee: 114,
        paymentGatewayFee: 30,
        gatewayFeesDeducted: 30,
        collectibleAmount: 5050.67,
        expectedCollectible: 5050.67,
        receivedPayment: 2670.5,
        receivedPrepaid: 1470.5,
        receivedCod: 1200,
        pendingPayment: 2350.17,
        pendingOnDelivered: 899.92,
        pendingOnOpen: 1450.25,
        unrefundedOnLostAmount: 1470.49,
      },
    ];

    const totals = computeMonthlyReconTotals(sampleRows)!;
    expect(totals.discounts).toBe(275.25);
    expect(totals.collectibleAmount).toBe(5050.67);
    expect(totals.unrefundedOnLostAmount).toBe(1470.49);
    expect(totals.actualFreight).toBe(663.25);
    expect(totals.reconciledOrders).toBe(totals.noOfOrders);
    expect(totals.reconciledQty).toBe(totals.grossQty);

    const { headers, csvRows } = buildMonthlyReconCsvData(sampleRows);
    expect(headers).toContain('Open / NDR Amount (INR)');
    expect(headers).toContain('Customer Return Amount (INR)');
    expect(headers).toContain('Collectible Amount (INR)');
    expect(headers).toContain('RTO Freight (INR)');
    expect(headers).toContain('Return Freight (INR)');
    expect(headers).toContain('Received Prepaid (INR)');
    expect(headers).toContain('Received COD (INR)');
    expect(headers).toContain('Pending on Delivered (INR)');
    expect(headers).toContain('Pending on Open (INR)');
    expect(headers).toContain('Unrefunded on Lost Orders (INR)');
    expect(csvRows).toHaveLength(2); // 1 month row + TOTAL row

    const csv = buildSafeCsv(headers, csvRows);
    // Formula injection neutralized on adversarial month string
    expect(csv).toContain("'=September 2026");
    // Exact paise values present in both month row and TOTAL row
    expect(csv).toContain('1470.49');
    expect(csv).toContain('5050.67');
    expect(csv).toContain('275.25');
    expect(csv).toContain('84.75');
    expect(csv).toContain('92.50');
    expect(csv).toContain('\r\nTOTAL,');
  });

  it('tracks refundsOnCollectible for partial processed refunds on delivered orders so receivedPayment + refundsOnCollectible + gatewayFeesDeducted + pendingPayment === collectibleAmount', async () => {
    const orders = [
      // 1. Delivered prepaid order with settled bank receipt (980 + 20 MDR = 1000) and partial processed refund (250) on an exchange return
      {
        id: 21,
        shopifyOrderId: '21',
        shopifyOrderName: '#26YOU-R1',
        customerName: 'Meera',
        customerPhone: '9800000021',
        customerCity: 'Surat',
        customerState: 'Gujarat',
        customerPincode: '395002',
        totalAmount: 1000,
        paymentMethod: 'Pre-paid',
        paymentGateway: 'gokwik',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-11-05T10:00:00+05:30'),
        paymentReceivedAt: new Date('2026-11-07T10:00:00+05:30'),
        paymentReceivedAmount: 980,
        paymentReceivedUtr: 'UTR-R1',
        gatewayFee: 20,
        shopifyCreatedAt: new Date('2026-11-02T10:00:00+05:30'),
        createdAt: new Date('2026-11-02T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'W21', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 80, shippingCostSource: 'ACTUAL' },
        returns: [{ returnStatus: 'RECEIVED', isExchange: true, refundStatus: 'PROCESSED', refundAmount: 250, shippingCharge: 0 }],
      },
      // 2. Unsettled delivered order with a processed refund (200) but no bank receipt yet -> refund must NOT inflate refundsOnCollectible above rawReceived (0)
      {
        id: 22,
        shopifyOrderId: '22',
        shopifyOrderName: '#26YOU-R2',
        customerName: 'Nikhil',
        customerPhone: '9800000022',
        customerCity: 'Pune',
        customerState: 'Maharashtra',
        customerPincode: '411001',
        totalAmount: 800,
        paymentMethod: 'COD',
        status: 'DELIVERED',
        deliveredAt: new Date('2026-11-08T10:00:00+05:30'),
        paymentReceivedAt: null,
        paymentReceivedAmount: null,
        paymentReceivedUtr: null,
        shopifyCreatedAt: new Date('2026-11-03T10:00:00+05:30'),
        createdAt: new Date('2026-11-03T10:00:00+05:30'),
        items: [{ quantity: 1 }],
        shipment: { waybillNumber: 'W22', courier: 'Delhivery', status: 'DELIVERED', forwardCharge: 70, shippingCostSource: 'ACTUAL' },
        returns: [{ returnStatus: 'RECEIVED', isExchange: true, refundStatus: 'PROCESSED', refundAmount: 200, shippingCharge: 0 }],
      },
    ];

    prismaMock.order.findMany.mockResolvedValueOnce(orders);
    prismaMock.return.findMany.mockResolvedValueOnce([
      { orderId: 21, refundAmount: 250 },
      { orderId: 22, refundAmount: 200 },
    ]);
    prismaMock.emailLog.findFirst.mockResolvedValueOnce(null);
    prismaMock.emailLog.count.mockResolvedValueOnce(0);

    const report = await analyticsService.computeComprehensiveAnalyticsReport();
    const nov = report.monthlyReport[0];
    expect(nov.collectibleAmount).toBe(1800);
    expect(nov.receivedPayment).toBe(730);
    expect(nov.refundsOnCollectible).toBe(250);
    expect(nov.gatewayFeesDeducted).toBe(20);
    expect(nov.pendingPayment).toBe(800);
    expect(
      Math.round((nov.receivedPayment + nov.refundsOnCollectible + nov.gatewayFeesDeducted + nov.pendingPayment) * 100) / 100
    ).toBe(nov.collectibleAmount);
    expect(report.kpis.totalRefundsOnCollectible).toBe(250);
  });

  it('uses consistent pendingPayment and actualFreightCoveragePct fallbacks between CSV export and computeMonthlyReconTotals', () => {
    const partialRows = [
      {
        month: 'November 2026',
        monthKey: '2026-11',
        noOfOrders: 2,
        prepaidCount: 1,
        prepaidPercent: 50,
        grossAmount: 1000,
        grossQty: 2,
        deliveredCount: 1,
        deliveredQty: 1,
        deliveredAmount: 600,
        openCount: 1,
        openQty: 1,
        openAmount: 400,
        rtoCancelAmount: 0,
        rtoCancelQty: 0,
        sellerCancelAmount: 0,
        sellerCancelQty: 0,
        forwardSalesAmount: 1000,
        forwardSalesQty: 2,
        shippingCostF: 100,
        shippingCostR: 0,
        codCollectionFee: 0,
        paymentGatewayFee: 0,
        refundsOnCollectible: 250,
        receivedPayment: 250,
        // pendingPayment & actualFreightCoveragePct intentionally omitted to test fallback parity
        pendingOnDelivered: 320.5,
        pendingOnOpen: 179.5,
      },
      {
        month: 'December 2026',
        monthKey: '2026-12',
        noOfOrders: 1,
        prepaidCount: 1,
        prepaidPercent: 100,
        grossAmount: 500,
        grossQty: 1,
        openCount: 1,
        openQty: 1,
        openAmount: 500,
        rtoCancelAmount: 0,
        rtoCancelQty: 0,
        sellerCancelAmount: 0,
        sellerCancelQty: 0,
        forwardSalesAmount: 500,
        forwardSalesQty: 1,
        shippingCostF: 0,
        shippingCostR: 0,
        codCollectionFee: 0,
        paymentGatewayFee: 0,
        receivedPayment: 0,
        pendingOnOpen: 500,
      },
    ];

    const totals = computeMonthlyReconTotals(partialRows)!;
    expect(totals.pendingPayment).toBe(1000);
    expect(totals.refundsOnCollectible).toBe(250);
    // Row 1 has freight > 0 -> fallback 100%, Row 2 has freight = 0 -> fallback 0%, average = 50%
    expect(totals.actualFreightCoveragePct).toBe(50);

    const { headers, csvRows } = buildMonthlyReconCsvData(partialRows);
    const pendingIdx = headers.indexOf('Pending Payment (INR)');
    const freightPctIdx = headers.indexOf('Actual Freight %');
    const refundsCollIdx = headers.indexOf('Refunds on Collectible (INR)');

    expect(pendingIdx).toBeGreaterThan(-1);
    expect(freightPctIdx).toBeGreaterThan(-1);
    expect(refundsCollIdx).toBeGreaterThan(-1);

    // Row 1 fallback matches computeMonthlyReconTotals: 320.5 + 179.5 = 500.00 (NOT 0.00!)
    expect(csvRows[0][pendingIdx]).toBe('500.00');
    expect(csvRows[0][freightPctIdx]).toBe('100%');
    expect(csvRows[0][refundsCollIdx]).toBe('250.00');
    // Row 2 fallback: 500.00 pending, 0% actual freight (consistent with totals)
    expect(csvRows[1][pendingIdx]).toBe('500.00');
    expect(csvRows[1][freightPctIdx]).toBe('0%');
    // TOTAL row
    expect(csvRows[2][pendingIdx]).toBe('1000.00');
    expect(csvRows[2][freightPctIdx]).toBe('50%');
    expect(csvRows[2][refundsCollIdx]).toBe('250.00');
  });
});
