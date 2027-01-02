/**
 * Exchange linking, private bill storage, PhonePe invoices, itemised courier bills and the
 * month-by-month statement. All names, numbers and amounts here are made up.
 */
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../src/database/prisma', () => ({ default: {} }));
vi.mock('../src/modules/shopify/shopify.service', () => ({ default: {} }));

import { PRIVATE_OBJECT_PATH } from '../src/modules/firebase/firebase.service';
import { exchangeLinkBlocker } from '../src/modules/orders/exchange-link';
import { exchangeParentName } from '../src/modules/orders/order-tabs';
import { parsePhonePeInvoicePdf } from '../src/modules/accounts/provider-bill-sync.service';
import { applyBillLines, computeMonth, type ChargeLine, type PackData } from '../src/modules/accounts/monthly-pack.service';
import { buildMonthStatement } from '../src/modules/accounts/month-statement.service';
import { formatRefundSource } from '../src/modules/returns/refund-details';
import { billStatusLabel } from '../src/modules/accounts/provider-invoice.service';

const IST = (d: string) => new Date(`${d}T12:00:00+05:30`);
const data = (orders: any[], extra: Partial<PackData> = {}): PackData => ({
  orders, rtoStart: new Map(), replacementShipments: new Map(), settlementRows: [], gatewayRefunds: [], invoices: [], sentAt: new Map(), ...extra,
});

describe('linking a replacement to its original order', () => {
  const parent = { id: 1, status: 'RETURN_REQUESTED', shopifyOrderId: '1', shopifyOrderName: '#1001', shopifyCreatedAt: IST('2027-01-01'), paymentMethod: 'COD', totalAmount: 500, customerPhone: '+91 90000 00001' };
  const replacement = { ...parent, id: 2, status: 'DELIVERED', shopifyOrderId: '2', shopifyOrderName: '#1002', shopifyCreatedAt: IST('2027-01-09'), shipment: { codCollected: false, codAmount: 0 } };

  it('allows an uncollected COD parcel of the same customer', () => {
    expect(exchangeLinkBlocker(replacement, parent)).toBeNull();
  });

  it('refuses anything that was really a sale or belongs to someone else', () => {
    expect(exchangeLinkBlocker({ ...replacement, shipment: { codRemitted: true } }, parent)).toMatch(/already collected/);
    expect(exchangeLinkBlocker({ ...replacement, paymentMethod: 'PREPAID', financialStatus: 'paid' }, parent)).toMatch(/paid online/);
    expect(exchangeLinkBlocker({ ...replacement, customerPhone: '9000000002' }, parent)).toMatch(/different customer/);
    expect(exchangeLinkBlocker(parent, replacement)).toMatch(/older/);
    expect(exchangeLinkBlocker({ ...replacement, paymentMethod: 'EXCHANGE' }, parent)).toMatch(/already an exchange/);
  });

  it('reads the original order from the tag or the name', () => {
    expect(exchangeParentName({ tags: 'EXCHANGE_FORWARD, Parent:1001' })).toBe('#1001');
    expect(exchangeParentName({ shopifyOrderName: '#1001-EX-FWD' })).toBe('#1001');
    expect(exchangeParentName({ shopifyOrderName: '#1001' })).toBeNull();
  });
});

describe('private storage paths', () => {
  it('accepts every kind of file the app stores', () => {
    for (const path of [
      'orders/7/refund-proof-0a1b-2c.pdf',
      'orders/7/payment-proof-0a1b-2c.jpg',
      'orders/7/return-issue-12-0a1b-2c.webp',
      `bills/velocity/2027-01/${'a'.repeat(32)}.xlsx`,
    ]) expect(PRIVATE_OBJECT_PATH.test(path), path).toBe(true);
  });
  it('refuses anything else', () => {
    for (const path of ['orders/7/other-1.pdf', 'orders/../secrets.pdf', 'bills/unknown/2027-01/abc.pdf', 'service-account.json']) {
      expect(PRIVATE_OBJECT_PATH.test(path), path).toBe(false);
    }
  });
});

describe('PhonePe invoice PDF', () => {
  it('reads the number, month and GST split', () => {
    const stream = zlib.deflateSync(Buffer.from(`BT
      (Rs 118.00 /- Total invoice value) Tj
      (MONTH: January, 2027 Invoice Date: 31-01-2027 Invoice No: P2700000000001) Tj
      (1 Processing Fee for the month 997158 -- 100.00 18 18.00 0 0.00 0 0.00) Tj
      ET`));
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\nstream\n'), stream, Buffer.from('\nendstream\n%%EOF')]);
    expect(parsePhonePeInvoicePdf(pdf)).toMatchObject({
      provider: 'PHONEPE', period: '2027-01', invoiceNumber: 'P2700000000001', invoiceDate: '2027-01-31',
      taxableAmount: 100, igst: 18, cgst: 0, sgst: 0, totalAmount: 118,
    });
  });
});

describe("a courier's itemised bill", () => {
  const orders = [
    { shopifyOrderName: '#1001', shipment: { waybillNumber: 'AWB1', forwardCharge: 60, rtoCharge: null }, returns: [] },
    { shopifyOrderName: '#1002', shipment: { waybillNumber: 'AWB2', forwardCharge: 70, rtoCharge: 30 }, returns: [] },
  ];
  const invoices = [{
    provider: 'VELOCITY', period: '2027-01', invoiceNumber: 'INV-1', invoiceDate: IST('2027-02-01'),
    lines: [
      { awb: 'AWB1', ref: '#1001', kind: 'Forward', total: 70.8, gst: 10.8 },
      { awb: 'AWB2', ref: '#1002', kind: 'RTO', total: 30, gst: 4.58, previous: 70 },
      { awb: 'AWB9', ref: '#9999', kind: 'Forward', total: 40, gst: 6.1 },
    ],
  }] as any;
  const ours = [
    { category: 'Forward', provider: 'VELOCITY', total: 999, actual: true, reference: 'AWB1', date: IST('2027-01-05') },
    { category: 'Gateway', provider: 'EASEBUZZ', total: 5, actual: true },
  ] as ChargeLine[];

  it('replaces our entries and lists what does not match parcel by parcel', () => {
    const { charges, checks } = applyBillLines(ours, { orders, invoices }, '2027-01');
    expect(charges.map((c) => c.total)).toEqual([5, 70.8, 30, 40]);
    expect(charges[1]).toMatchObject({ orderNo: '#1001', reference: 'AWB1', taxable: 60, gst: 10.8, actual: true, date: IST('2027-01-05') });
    expect(charges[3].date).toEqual(IST('2027-02-01')); // no event of ours: the bill date
    expect(checks.get('VELOCITY')).toEqual({
      matched: 2,
      notFound: [{ reference: 'AWB9', ref: '#9999', total: 40 }],
      differs: [{ reference: 'AWB1', orderNo: '#1001', billed: 70.8, recorded: 60 }],
    });
  });

  it('maps exchange replacements (-EX-FWD, -EX-FWD-R1), split parcels (-P2) and blank-ref reverse returns', () => {
    const extOrders = [
      {
        shopifyOrderName: '#26YOU6924',
        shipment: { waybillNumber: 'VELP-FWD', forwardCharge: 37.76, rtoCharge: null },
        returns: [{ returnWaybillNumber: 'VELR-RET', shippingCharge: 118, exchangeForwardAwb: 'VELP-EX' }],
      },
      {
        shopifyOrderName: '#26YOU6731',
        shipment: { waybillNumber: 'VELP-P1', forwardCharge: 53.1, rtoCharge: null },
        returns: [],
      },
    ];
    const replacementShipments = new Map<string, any>([
      ['VELP-EX', { waybillNumber: 'VELP-EX', forwardCharge: 37.76, rtoCharge: null, order: { shopifyOrderName: '#26YOU6924-EX-FWD' } }],
    ]);
    const extInvoices = [{
      provider: 'VELOCITY', period: '2026-12', invoiceNumber: 'SF/0127/2486', invoiceDate: IST('2027-01-01'),
      lines: [
        { awb: 'VELP-EX', ref: '26YOU6924-EX-FWD', kind: 'Exchange', total: 37.76, gst: 5.76 },
        { awb: 'VELP-EX-R1', ref: '#26YOU6924-EX-FWD-R1', kind: 'Exchange', total: 31.86, gst: 4.86 },
        { awb: 'VELP-P2', ref: '#26YOU6731-P2', kind: 'Forward', total: 53.1, gst: 8.1 },
        { awb: 'VELR-RET', ref: '', kind: 'Reverse', total: 118, gst: 18 },
      ],
    }] as any;
    const { charges, checks } = applyBillLines([], { orders: extOrders, invoices: extInvoices, replacementShipments }, '2026-12');
    expect(charges.map((c) => c.orderNo)).toEqual(['#26YOU6924', '#26YOU6924', '#26YOU6731', '#26YOU6924']);
    expect(checks.get('VELOCITY')).toEqual({ matched: 4, notFound: [], differs: [] });
  });

  it('leaves a month without an itemised bill alone', () => {
    expect(applyBillLines(ours, { orders, invoices }, '2027-02').charges).toBe(ours);
  });

  it('does not call a bill matched while billed parcels are unaccounted for', () => {
    const orderCheck = applyBillLines(ours, { orders, invoices }, '2027-01').checks.get('VELOCITY')!;
    expect(billStatusLabel({ status: 'MATCHED', orderCheck })).toBe('Totals match, 2 parcel(s) to check');
    expect(billStatusLabel({ status: 'MATCHED' })).toBe('Matched');
    expect(billStatusLabel({ status: 'NOT_USED' })).toBe('Not in use');
    expect(billStatusLabel({ status: 'INVOICE_PENDING' })).toBe('Bill not entered');
  });

  it('shows Delhivery as not in use from November 2026', () => {
    const status = (month: string) => computeMonth(data([]), month, IST('2027-01-15')).bills.find((b) => b.provider === 'DELHIVERY')!.status;
    expect(status('2026-10')).toBe('INVOICE_PENDING');
    expect(status('2026-11')).toBe('NOT_USED');
  });
});

describe('month-by-month statement', () => {
  const paid = {
    id: 1, shopifyOrderId: '1', shopifyOrderName: '#1001', shopifyCreatedAt: IST('2027-01-05'), deliveredAt: IST('2027-01-09'),
    status: 'DELIVERED', paymentMethod: 'PREPAID', totalAmount: 1000, gatewayFee: 20, paymentReceivedAt: IST('2027-01-12'), paymentReceivedAmount: 980,
    items: [{ title: 'Kurta', price: 1000, quantity: 1 }], returns: [],
    shipment: { id: 10, courier: 'Velocity', waybillNumber: 'AWB1', status: 'DELIVERED', forwardCharge: 60, shippingCostSource: 'ACTUAL', rtoCharge: null, createdAt: IST('2027-01-06'), omsManifestedAt: IST('2027-01-06') },
  };

  it('carries each month\'s net into the next one', () => {
    const rows = buildMonthStatement(data([paid]), new Map([['2027-02', [{ label: 'Meta ads', amount: 100 }]]]), IST('2027-02-20'));
    expect(rows.map((r) => r.month)).toEqual(['2027-01', '2027-02']);
    expect(rows[0]).toMatchObject({ opening: 0, collected: 1000, gatewayFees: 20, forward: 60, expenses: 80, net: 920, closing: 920, outstanding: 0 });
    expect(rows[1]).toMatchObject({ opening: 920, collected: 0, otherExpenses: 100, net: -100, closing: 820 });
  });
});

describe('refund source', () => {
  it('is empty for an exchange replacement, which took no money', () => {
    expect(formatRefundSource({ paymentGateway: 'exchange_replacement' })).toBeNull();
    expect(formatRefundSource({ paymentGateway: 'phonepe' })).toBe('Original Payment Method · PhonePe');
  });
});
