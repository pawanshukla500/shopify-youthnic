import { describe, it, expect, vi, beforeEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  order: {
    findMany: vi.fn(),
  },
  return: {
    findMany: vi.fn(),
  },
  financialEvent: {
    upsert: vi.fn(),
  },
  monthlyClosingSnapshot: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    upsert: vi.fn(),
  },
  gatewaySettlementBatch: {
    count: vi.fn(),
  },
  bankStatementLine: {
    count: vi.fn(),
  },
  journalEntry: {
    findMany: vi.fn(),
  },
}));

const ledgerMocks = vi.hoisted(() => ({
  postSalesInvoice: vi.fn(),
  postCustomerReturnCreditNote: vi.fn(),
  getTrialBalance: vi.fn(),
}));

const freightMocks = vi.hoisted(() => ({
  parseDelhiveryChargesRows: vi.fn(() => [{ waybill: 'DEL1', total: 100 }]),
  parseVelocityChargesRows: vi.fn(() => [{ waybill: 'VEL1', total: 100 }]),
  processFreightInvoice: vi.fn(async () => ({ success: true, matched: 1 })),
}));

vi.mock('../src/database/prisma', () => ({ default: prismaMock }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/modules/accounts/ledger.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/accounts/ledger.service')>();
  return {
    ...actual,
    ledgerService: ledgerMocks,
  };
});
vi.mock('../src/modules/accounts/freight-engine.service', () => ({
  freightEngineService: freightMocks,
}));

import { buildGstRegister } from '../src/modules/accounts/gst-register.service';
import { buildStateAccountingSummary } from '../src/modules/accounts/accounts-report.service';
import { financialEventService } from '../src/modules/accounts/financial-event.service';
import { monthlyClosingService } from '../src/modules/accounts/monthly-closing.service';
import accountsRouter from '../src/routes/accounts';

function invokeAccountsRoute(
  method: string,
  path: string,
  body: Record<string, any> = {}
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const layer = (accountsRouter as any).stack.find(
      (l: any) => l.route?.path === path && l.route?.methods?.[method.toLowerCase()]
    );
    if (!layer) return reject(new Error(`Route ${method} ${path} not found`));
    const handler = layer.route.stack[layer.route.stack.length - 1].handle;
    let statusCode = 200;
    const req: any = { query: {}, params: {}, body, user: { email: 'owner@youthnic.com' } };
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

describe('Accounts & Tally Bugfix Regression Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('buildGstRegister excludes duplicate_draft_of:* and exchange orders from sales and returns', () => {
    const realOrder = {
      id: 1,
      shopifyOrderId: '1',
      shopifyOrderName: '#26YOU1',
      customerState: 'Gujarat',
      paymentMethod: 'Pre-paid',
      paymentGateway: 'gokwik',
      status: 'DELIVERED',
      shopifyCreatedAt: new Date('2026-10-10T10:00:00+05:30'),
      totalAmount: 1050,
      totalDiscounts: 0,
      taxLines: [
        { title: 'CGST', rate: 0.025, price: '25.00' },
        { title: 'SGST', rate: 0.025, price: '25.00' },
      ],
      items: [{ title: 'Kurti', price: 525, quantity: 2 }],
      shipment: { courier: 'Delhivery' },
    };
    const dupOrder = {
      ...realOrder,
      id: 2,
      shopifyOrderId: '2',
      shopifyOrderName: '#26YOU2',
      paymentVerificationSource: 'duplicate_draft_of:#26YOU1',
    };
    const exOrder = {
      ...realOrder,
      id: 3,
      shopifyOrderId: 'EX-FWD-1',
      shopifyOrderName: '#26YOU1-EX-FWD',
      paymentMethod: 'EXCHANGE',
      totalAmount: 1050,
    };

    const register = buildGstRegister(
      '2026-10',
      [realOrder, dupOrder, exOrder],
      [
        { isExchange: false, returnStatus: 'RECEIVED', refundAmount: 1050, order: realOrder, items: [] },
        { isExchange: false, returnStatus: 'RECEIVED', refundAmount: 1050, order: dupOrder, items: [] },
        { isExchange: true, returnStatus: 'RECEIVED', refundAmount: 1050, order: realOrder, items: [] },
      ]
    );

    const ebSales = register.sales['EaseBuzz-Prepaid'];
    const ebReturns = register.returns['EaseBuzz-Prepaid'];
    expect(ebSales).toHaveLength(1);
    expect(ebSales[0].gross).toBe(1050);
    expect(ebSales[0].qty).toBe(2);
    expect(ebReturns).toHaveLength(1);
    expect(ebReturns[0].gross).toBe(1050);
  });

  it('financialEventService.syncFinancialEvents skips exchanges & duplicate drafts and recognizes C2P orders as prepaid', async () => {
    const now = new Date('2026-10-15T10:00:00+05:30');
    prismaMock.order.findMany.mockResolvedValueOnce([
      // Real C2P order (paymentMethod still COD, tagged c2p_converted -> must NOT get DELHIVERY_COD provider)
      {
        id: 10,
        shopifyOrderId: '10',
        shopifyOrderName: '#26YOU10',
        customerState: 'Gujarat',
        totalAmount: 1200,
        paymentMethod: 'COD',
        paymentGateway: 'Cash on Delivery',
        tags: 'c2p_converted',
        financialStatus: 'paid',
        status: 'DELIVERED',
        shopifyCreatedAt: now,
        updatedAt: now,
        shipment: null,
        returns: [],
      },
      // Exchange replacement — must be skipped
      {
        id: 11,
        shopifyOrderId: 'EX-FWD-10',
        shopifyOrderName: '#26YOU10-EX-FWD',
        customerState: 'Gujarat',
        totalAmount: 0,
        paymentMethod: 'EXCHANGE',
        tags: 'EXCHANGE_FORWARD',
        status: 'DELIVERED',
        shopifyCreatedAt: now,
        updatedAt: now,
        shipment: null,
        returns: [],
      },
      // Duplicate draft — must be skipped
      {
        id: 12,
        shopifyOrderId: '12',
        shopifyOrderName: '#26YOU12',
        customerState: 'Gujarat',
        totalAmount: 1200,
        paymentMethod: 'Pre-paid',
        paymentVerificationSource: 'duplicate_draft_of:#26YOU10',
        status: 'DELIVERED',
        shopifyCreatedAt: now,
        updatedAt: now,
        shipment: null,
        returns: [],
      },
    ]);
    prismaMock.financialEvent.upsert.mockResolvedValue({ createdAt: now, updatedAt: now });

    const res = await financialEventService.syncFinancialEvents('2026-10');
    expect(res.created).toBe(1);
    expect(prismaMock.financialEvent.upsert).toHaveBeenCalledTimes(1);
    const call = prismaMock.financialEvent.upsert.mock.calls[0][0];
    expect(call.create.orderId).toBe(10);
    expect(call.create.provider).toBe('DIRECT'); // Not DELHIVERY_COD!
  });

  it('monthlyClosingService.closeMonth skips exchange & duplicate draft invoices and exchange returns', async () => {
    const dt = new Date('2026-10-10T10:00:00+05:30');
    prismaMock.monthlyClosingSnapshot.findUnique.mockResolvedValueOnce(null);
    prismaMock.order.findMany.mockResolvedValueOnce([
      { id: 1, shopifyOrderId: '1', shopifyOrderName: '#26YOU1', paymentMethod: 'Pre-paid', status: 'DELIVERED', shopifyCreatedAt: dt },
      { id: 2, shopifyOrderId: 'EX-FWD-1', shopifyOrderName: '#26YOU1-EX-FWD', paymentMethod: 'EXCHANGE', status: 'DELIVERED', shopifyCreatedAt: dt },
      { id: 3, shopifyOrderId: '3', shopifyOrderName: '#26YOU3', paymentMethod: 'Pre-paid', paymentVerificationSource: 'duplicate_draft_of:#26YOU1', status: 'DELIVERED', shopifyCreatedAt: dt },
    ]);
    prismaMock.return.findMany.mockResolvedValueOnce([
      { id: 50, isExchange: false, receivedAt: dt, createdAt: dt, order: { shopifyOrderId: '1', shopifyOrderName: '#26YOU1', paymentMethod: 'Pre-paid' } },
      { id: 51, isExchange: true, receivedAt: dt, createdAt: dt, order: { shopifyOrderId: '1', shopifyOrderName: '#26YOU1', paymentMethod: 'Pre-paid' } },
    ]);
    prismaMock.gatewaySettlementBatch.count.mockResolvedValueOnce(0);
    prismaMock.bankStatementLine.count.mockResolvedValueOnce(1);
    ledgerMocks.getTrialBalance.mockResolvedValueOnce({
      isBalanced: true,
      totalDebit: 1000,
      totalCredit: 1000,
      rows: [],
    });
    prismaMock.journalEntry.findMany.mockResolvedValue([]);
    prismaMock.monthlyClosingSnapshot.findFirst.mockResolvedValueOnce(null);
    prismaMock.monthlyClosingSnapshot.upsert.mockResolvedValueOnce({ id: 1 });

    await monthlyClosingService.closeMonth('2026-10', 'owner@youthnic.com', true);

    expect(ledgerMocks.postSalesInvoice).toHaveBeenCalledTimes(1);
    expect(ledgerMocks.postSalesInvoice).toHaveBeenCalledWith(expect.objectContaining({ orderId: 1 }));
    expect(prismaMock.return.findMany.mock.calls[0][0].where).toMatchObject({ isExchange: false });
    expect(ledgerMocks.postCustomerReturnCreditNote).toHaveBeenCalledTimes(1);
    expect(ledgerMocks.postCustomerReturnCreditNote).toHaveBeenCalledWith(expect.objectContaining({ returnId: 50 }));
  });

  it('POST /api/accounts/freight/upload validates YYYY-MM-DD dates correctly after regex fix', async () => {
    const valid = await invokeAccountsRoute('POST', '/freight/upload', {
      carrier: 'DELHIVERY',
      invoiceNumber: 'INV-2026-001',
      invoiceDate: '2026-10-15',
      rows: [{ waybill: 'DEL1', charge: 100 }],
    });
    expect(valid.status).toBe(200);
    expect(freightMocks.processFreightInvoice).toHaveBeenCalledTimes(1);

    const badFormat = await invokeAccountsRoute('POST', '/freight/upload', {
      carrier: 'DELHIVERY',
      invoiceNumber: 'INV-2026-002',
      invoiceDate: '15-10-2026',
      rows: [{ waybill: 'DEL1', charge: 100 }],
    });
    expect(badFormat.status).toBe(400);
    expect(badFormat.body.error).toMatch(/YYYY-MM-DD/);

    const impossibleDate = await invokeAccountsRoute('POST', '/freight/upload', {
      carrier: 'DELHIVERY',
      invoiceNumber: 'INV-2026-003',
      invoiceDate: '2026-02-31',
      rows: [{ waybill: 'DEL1', charge: 100 }],
    });
    expect(impossibleDate.status).toBe(400);
    expect(impossibleDate.body.error).toMatch(/valid calendar date/);
  });

  it('buildStateAccountingSummary computes totalQty per state and totals while excluding exchanges and duplicate drafts', () => {
    const { states, totals } = buildStateAccountingSummary([
      {
        id: 1,
        shopifyOrderId: '1',
        shopifyOrderName: '#26YOU1',
        customerState: 'Gujarat',
        totalAmount: 1000,
        paymentMethod: 'Pre-paid',
        status: 'DELIVERED',
        items: [{ quantity: 2 }, { quantity: 1 }],
      },
      {
        id: 2,
        shopifyOrderId: 'EX-FWD-1',
        shopifyOrderName: '#26YOU1-EX-FWD',
        customerState: 'Gujarat',
        totalAmount: 0,
        paymentMethod: 'EXCHANGE',
        status: 'DELIVERED',
        items: [{ quantity: 2 }],
      },
      {
        id: 3,
        shopifyOrderId: '3',
        shopifyOrderName: '#26YOU3',
        customerState: 'Gujarat',
        totalAmount: 1000,
        paymentMethod: 'Pre-paid',
        paymentVerificationSource: 'duplicate_draft_of:#26YOU1',
        status: 'DELIVERED',
        items: [{ quantity: 5 }],
      },
    ]);

    expect(states).toHaveLength(1);
    expect(states[0].orderCount).toBe(1);
    expect(states[0].totalQty).toBe(3);
    expect(totals.totalOrders).toBe(1);
    expect(totals.totalQty).toBe(3);
  });
});
