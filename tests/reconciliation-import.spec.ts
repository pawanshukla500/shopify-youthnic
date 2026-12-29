/**
 * Uploaded reconciliation files → money fields on orders and shipments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { gatewayExpenseService } from '../src/modules/accounts/gateway-expense.service';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub } = vi.hoisted(() => ({
  prismaStub: {
    order: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    shipment: { findFirst: vi.fn(), update: vi.fn(), create: vi.fn() },
    return: { findFirst: vi.fn(), update: vi.fn() },
    reconciliationImport: { create: vi.fn() },
    gatewaySettlementOrder: { deleteMany: vi.fn(), createMany: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    gatewaySettlementBatch: { upsert: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    gatewaySettlementRefund: { deleteMany: vi.fn(), createMany: vi.fn() },
    accountTrailEvent: { create: vi.fn(), findFirst: vi.fn() },
    setting: { upsert: vi.fn(), findUnique: vi.fn() },
  },
}));
vi.mock('../src/database/prisma', () => ({ default: { ...prismaStub, $transaction: vi.fn(async (fn: any) => fn(prismaStub)) } }));

import {
  findOrderByReference,
  importCarrierRemittance,
  importDelhiveryCharges,
  importDelhiveryRemittance,
  importGatewaySettlement,
  linkDuplicateDraftOrders,
  reconcileUnmatchedSettlementOrders,
  resolveCanonicalPayoutBatchId,
} from '../src/modules/accounts/reconciliation.service';
import { gridToSheet } from '../src/modules/accounts/spreadsheet';

function sheet(name: string, grid: string[][]) {
  return gridToSheet(name, grid);
}

beforeEach(() => {
  for (const group of Object.values(prismaStub)) for (const fn of Object.values(group)) (fn as any).mockReset();
  prismaStub.order.findMany.mockResolvedValue([]);
  prismaStub.order.findUnique.mockImplementation(async ({ where }: any) => ({ id: where.id, paymentReceivedAt: null, paymentReceivedUtr: null, paymentReceivedRef: null }));
  prismaStub.order.updateMany.mockResolvedValue({ count: 1 });
  prismaStub.order.update.mockResolvedValue({});
  prismaStub.accountTrailEvent.create.mockResolvedValue({ id: 1 });
  prismaStub.shipment.update.mockResolvedValue({});
  prismaStub.return.update.mockResolvedValue({});
  prismaStub.reconciliationImport.create.mockResolvedValue({ id: 1 });
});

describe('Delhivery COD remittance', () => {
  it('marks matched AWBs remitted and records the bank UTR on the order', async () => {
    prismaStub.shipment.findFirst.mockImplementation(async ({ where }: any) =>
      where.OR.some((c: any) => c.waybillNumber === '30100810011111')
        ? { id: 5, codAmount: 799, codCollectedAt: null, order: { id: 50, totalAmount: 799 } }
        : null
    );

    const result = await importDelhiveryRemittance('remit.csv', [
      sheet('remit', [
        ['Waybill Number', 'COD Amount', 'Remittance Number', 'Bank Transaction ID', 'Remittance Processed Date'],
        ['30100810011111', '799.00', 'RMT-91', 'UTIBR52026100800123', '08-10-2026'],
        ['30100899999999', '450.00', 'RMT-91', 'UTIBR52026100800123', '08-10-2026'],
      ]),
    ]);

    expect(result.matchedCount).toBe(1);
    expect(result.unmatched).toEqual(['30100899999999']);
    expect(prismaStub.shipment.update.mock.calls[0][0].data).toMatchObject({
      codRemitted: true,
      codRemittanceRef: 'RMT-91',
      codRemittedAmount: 799,
    });
    expect(prismaStub.order.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 50 },
      data: {
        paymentReceivedUtr: 'UTIBR52026100800123',
        paymentReceivedRef: 'RMT-91',
        paymentReceivedSource: 'DELHIVERY_REMITTANCE',
        paymentReceivedAmount: 799,
        paymentReceivedAt: new Date('2026-10-07T18:30:00.000Z'),
      },
    });
  });

  it('uses the UTR typed on the form when the AWB export has none, and says when it is missing', async () => {
    prismaStub.shipment.findFirst.mockResolvedValue({ id: 5, codAmount: 799, order: { id: 50, totalAmount: 799 } });
    const grid = [['Waybill Number', 'COD Amount'], ['30100810011111', '799']];

    await importDelhiveryRemittance('awbs.csv', [sheet('a', grid)], { utr: 'UTR-FROM-FORM', remittedAt: '09-10-2026' });
    expect(prismaStub.order.updateMany.mock.calls[0][0].data.paymentReceivedUtr).toBe('UTR-FROM-FORM');

    const withoutUtr = await importDelhiveryRemittance('awbs.csv', [sheet('a', grid)]);
    expect(withoutUtr.notes.join(' ')).toMatch(/had no UTR/);
  });

  it('explains a file with no AWB or order column', async () => {
    const result = await importDelhiveryRemittance('x.csv', [sheet('x', [['Foo', 'Bar'], ['1', '2']])]);
    expect(result.matchedCount).toBe(0);
    expect(result.notes[0]).toMatch(/No Waybill \/ AWB or Order Number column/);
  });

  it('skips duplicate AWBs already remitted in database and duplicate rows within the same batch', async () => {
    prismaStub.shipment.findFirst.mockImplementation(async ({ where }: any) => {
      const match = where.OR.find((c: any) => c.waybillNumber);
      if (!match) return null;
      if (match.waybillNumber === '30100810011111') {
        return {
          id: 5,
          codAmount: 799,
          codRemitted: true,
          codRemittedAmount: 799,
          order: { id: 50, totalAmount: 799 },
        };
      }
      if (match.waybillNumber === '30100810022222') {
        return {
          id: 6,
          codAmount: 1200,
          codRemitted: false,
          codRemittedAmount: null,
          order: { id: 60, totalAmount: 1200 },
        };
      }
      return null;
    });

    const result = await importDelhiveryRemittance('remit_dupes.csv', [
      sheet('remit', [
        ['Waybill Number', 'COD Amount', 'Remittance Number', 'Bank Transaction ID'],
        ['30100810011111', '799.00', 'RMT-1', 'UTR-1'],
        ['30100810022222', '1200.00', 'RMT-1', 'UTR-1'],
        ['30100810022222', '1200.00', 'RMT-1', 'UTR-1'],
      ]),
    ]);

    expect(result.matchedCount).toBe(1);
    expect(result.skippedDuplicates).toEqual([
      '30100810011111',
      '30100810022222 (duplicate row in file)',
    ]);
    expect(prismaStub.shipment.update).toHaveBeenCalledTimes(1);
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 6 },
        data: expect.objectContaining({ codRemittedAmount: 1200 }),
      })
    );
  });

  it('infers remittance number and processed date from Delhivery zip filename like R3359352026101200000.zip', async () => {
    prismaStub.shipment.findFirst.mockResolvedValue({
      id: 7,
      codAmount: 719.1,
      order: { id: 70, totalAmount: 719.1, shopifyOrderName: '#26YOU5840' },
    });

    const result = await importDelhiveryRemittance('R3359352026101200000.zip', [
      sheet('transactions', [
        ['Description', 'Payment Mode', 'COD Amount', 'Waybill Number', 'Order Number'],
        ['package', 'COD', '719.10', '30100810010975', '26YOU5840'],
      ]),
    ]);

    expect(result.matchedCount).toBe(1);
    expect(result.remittanceNumber).toBe('R3359352026101200000');
    expect(result.remittanceDate).toBe('2026-10-11T18:30:00.000Z');
    expect(result.totalRemittance).toBe(719.1);
    expect(result.state).toBe('Pending');
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 7 },
        data: expect.objectContaining({
          codRemittanceRef: 'R3359352026101200000',
          codRemittedAmount: 719.1,
        }),
      })
    );
  });
});

describe('Delhivery charges (wallet ledger)', () => {
  it('takes the latest debit per AWB and leg, ignores refunds, and routes reverse AWBs to returns', async () => {
    prismaStub.return.findFirst.mockImplementation(async ({ where }: any) =>
      where.returnWaybillNumber === '30100810077777' ? { id: 9 } : null
    );
    prismaStub.shipment.findFirst.mockImplementation(async ({ where }: any) =>
      where.waybillNumber === '30100810011111' ? { id: 5 } : null
    );

    const deductions = sheet('Deductions', [
      ['Date & Time', 'Miles', 'AWB', 'Type', 'Description'],
      ['01-10-2026 10:00', '70.22', '30100810011111', 'Debit', 'Forward manifest estimate'],
      ['04-10-2026 18:00', '82.60', '30100810011111', 'Debit', 'Forward final charge after delivery'],
      ['06-10-2026 09:00', '64.90', '30100810011111', 'Debit', 'RTO charge'],
      ['07-10-2026 09:00', '47.20', '30100810077777', 'Debit', 'DTO pickup'],
      ['07-10-2026 09:00', '55.00', '30100899999999', 'Debit', 'Forward'],
    ]);
    const refunds = sheet('Refunds', [
      ['Date & Time', 'Miles', 'AWB', 'Type', 'Description'],
      ['04-10-2026 17:59', '70.22', '30100810011111', 'Credit', 'Reversal of estimate'],
    ]);
    const summary = sheet('Summary', [['Total', 'Value'], ['Debits', '999']]);

    const result = await importDelhiveryCharges('ledger.xlsx', [deductions, refunds, summary]);

    const shipmentWrites = prismaStub.shipment.update.mock.calls.map((c: any[]) => c[0].data);
    expect(shipmentWrites).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ forwardCharge: 82.6, shippingCostSource: 'ACTUAL' }),
        expect.objectContaining({ rtoCharge: 64.9, rtoChargeSource: 'ACTUAL' }),
      ])
    );
    expect(prismaStub.return.update).toHaveBeenCalledWith({
      where: { id: 9 },
      data: { shippingCharge: 47.2, shippingCostSource: 'ACTUAL' },
    });
    expect(result.matchedCount).toBe(2);
    expect(result.unmatched).toEqual(['30100899999999']);
  });

  it('splits an invoice-backup row that has its own RTO charge column', async () => {
    prismaStub.return.findFirst.mockResolvedValue(null);
    prismaStub.shipment.findFirst.mockResolvedValue({ id: 5 });

    await importDelhiveryCharges('backup.csv', [
      sheet('b', [
        ['Waybill', 'Total Amount', 'RTO Charges', 'Zone', 'Charged Weight'],
        ['30100810011111', '150.00', '60.00', 'D', '0.5'],
      ]),
    ]);

    const writes = prismaStub.shipment.update.mock.calls.map((c: any[]) => c[0].data);
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ rtoCharge: 60, chargedZone: 'D', billedWeightGrams: 500 }),
        expect.objectContaining({ forwardCharge: 90 }),
      ])
    );
  });

  it('filters out duplicate sheets, extracts JSON metadata, zeroes out Not Picked parcels, and tallies totalRemittance', async () => {
    prismaStub.return.findFirst.mockResolvedValue(null);
    prismaStub.shipment.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.waybillNumber === '30100810010242') {
        return { id: 101, order: { id: 501, shopifyOrderName: '#26YOU5901', customerCity: 'Surat' } };
      }
      if (where.waybillNumber === '30100810009704') {
        return { id: 102, order: { id: 502, shopifyOrderName: '#26YOU5902', customerCity: 'Mumbai' } };
      }
      return null;
    });

    const deductions = sheet('Deductions', [
      ['Date & Time', 'Miles', 'AWB', 'Txn ID', 'Type', 'Description', 'Status', 'Zone'],
      [
        '2026-09-28 11:25:41',
        '92.88',
        '30100810010242',
        'MTX1',
        'debit',
        '{"zn": "B", "rs": 92.88, "st": "Manifested", "wt": 0.5}',
        'success',
        'B',
      ],
      [
        '2026-09-26 15:33:24',
        '89.94',
        '30100810009704',
        'MTX2',
        'debit',
        '{"st": "Manifested"}',
        'success',
        'B',
      ],
    ]);
    // Duplicate sheet exported by Delhivery ONE
    const duplicateAwbDeductions = sheet('AWB Deductions', [
      ['Date & Time', 'Miles', 'AWB', 'Txn ID', 'Type', 'Description', 'Status', 'Zone'],
      ['2026-09-28 11:25:41', '92.88', '30100810010242', 'MTX1', 'debit', '', 'success', 'B'],
    ]);
    // Refund sheet with cancelled parcel "Not Picked"
    const refunds = sheet('Refunds', [
      ['Date & Time', 'Miles', 'AWB', 'Txn ID', 'Type', 'Description', 'Status'],
      ['2026-09-26 15:33:24', '89.94', '30100810009704', 'MTX2', 'credit', '{"st": "Not Picked"}', 'success'],
    ]);
    const duplicateAwbRefunds = sheet('AWB Refunds', [
      ['Date & Time', 'Miles', 'AWB', 'Txn ID', 'Type', 'Description', 'Status'],
      ['2026-09-26 15:33:24', '89.94', '30100810009704', 'MTX2', 'credit', '', 'success'],
    ]);

    const result = await importDelhiveryCharges('WalletReport-10_14_2026.xlsx', [
      deductions,
      duplicateAwbDeductions,
      refunds,
      duplicateAwbRefunds,
    ]);

    expect(result.rowCount).toBe(2); // Only rows from Deductions counted, duplicate AWB Deductions ignored!
    expect(result.matchedCount).toBe(2);
    expect(result.totalRemittance).toBe(92.88); // 92.88 + 0 (refunded) = 92.88

    // 30100810010242 billed at 92.88
    const normalShipment = prismaStub.shipment.update.mock.calls.find((c: any[]) => c[0].where.id === 101);
    expect(normalShipment[0].data).toMatchObject({
      forwardCharge: 92.88,
      shippingCostSource: 'ACTUAL',
      chargedZone: 'B',
      billedWeightGrams: 500,
    });

    // 30100810009704 was refunded because Not Picked -> forwardCharge is 0
    const cancelledShipment = prismaStub.shipment.update.mock.calls.find((c: any[]) => c[0].where.id === 102);
    expect(cancelledShipment[0].data).toMatchObject({
      forwardCharge: 0,
      shippingCostSource: 'ACTUAL',
    });

    expect(result.matchedOrders).toHaveLength(2);
    expect(result.matchedOrders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          orderId: 501,
          shopifyOrderName: '#26YOU5901',
          waybillNumber: '30100810010242',
          amount: 92.88,
          city: 'Surat',
        }),
        expect.objectContaining({
          orderId: 502,
          shopifyOrderName: '#26YOU5902',
          waybillNumber: '30100810009704',
          amount: 0,
          city: 'Mumbai',
        }),
      ])
    );
  });
});

describe('Gateway settlement report', () => {
  const prepaid = { id: 70, paymentMethod: 'Pre-paid', totalAmount: 754.52 };

  it('sums split rows per order and records the settlement UTR and fees', async () => {
    prismaStub.order.findMany.mockImplementation(async ({ where }: any) =>
      where.OR.some((c: any) => c.shopifyOrderName === '#26YOU5913' || c.gokwikPaymentId === 'KWIK123') ? [prepaid] : []
    );

    const result = await importGatewaySettlement('phonepe.csv', [
      sheet('s', [
        ['Merchant Order Id', 'Transaction Id', 'Settlement Amount', 'Fee', 'GST', 'Settlement UTR', 'Settlement Date', 'Status'],
        ['26YOU5913', 'T1', '500.00', '8.00', '1.44', 'SBIN226281234567', '09-10-2026', 'SETTLED'],
        ['', 'KWIK123', '236.96', '3.80', '0.68', 'SBIN226281234567', '09-10-2026', 'SETTLED'],
        ['26YOU9999', 'T9', '100.00', '1.00', '0.18', 'SBIN2', '09-10-2026', 'SETTLED'],
        ['26YOU5913', 'T2', '10.00', '0', '0', 'X', '09-10-2026', 'PENDING'],
      ]),
    ]);

    expect(result.matchedCount).toBe(1);
    expect(result.unmatched).toEqual(['26YOU9999']);
    expect(result.notes.join(' ')).toMatch(/1 row\(s\) were not settled yet/);
    expect(prismaStub.order.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: 70 },
      data: {
        paymentReceivedAmount: 736.96,
        gatewayFee: 13.92,
        paymentReceivedUtr: 'SBIN226281234567',
        paymentReceivedSource: 'PG_SETTLEMENT_REPORT',
      },
    });
  });

  it('skips COD orders, whose money comes from the Delhivery remittance', async () => {
    prismaStub.order.findMany.mockResolvedValue([{ id: 71, paymentMethod: 'COD', totalAmount: 500 }]);

    const result = await importGatewaySettlement('s.csv', [
      sheet('s', [['Order Id', 'UTR', 'Amount'], ['26YOU1', 'U1', '500']]),
    ]);

    expect(result.matchedCount).toBe(0);
    expect(prismaStub.order.update).not.toHaveBeenCalled();
    expect(result.notes.join(' ')).toMatch(/matched COD orders/);
  });
});

describe('review fixes', () => {
  it('keeps an explicit zero remittance and never infers a missing amount or delivery state', async () => {
    prismaStub.shipment.findFirst.mockResolvedValue({ id: 5, codAmount: 799, status: 'CREATED', order: { id: 50, status: 'CANCELLED', totalAmount: 799 } });
    const result = await importDelhiveryRemittance('zero.csv', [sheet('m', [['Waybill Number', 'COD Amount', 'UTR'], ['A1', '0', 'U1'], ['A2', '', 'U1']])]);
    expect(result.matchedCount).toBe(1);
    expect(result.unmatched).toEqual(['A2']);
    expect(prismaStub.order.updateMany.mock.calls[0][0].data.paymentReceivedAmount).toBe(0);
    expect(prismaStub.shipment.update.mock.calls[0][0].data).not.toHaveProperty('status');
  });
  it('applies a typed gateway UTR to one settlement, not a mixed file', async () => {
    prismaStub.order.findMany.mockResolvedValue([{ id: 70, paymentMethod: 'Pre-paid', totalAmount: 1000 }]);
    const result = await importGatewaySettlement('gateway.csv', [sheet('s', [['Order Id', 'Settlement Id', 'Amount'], ['26YOU1', 'S1', '976.40']])], undefined, 'GOKWIK_SETTLEMENT', undefined, { utr: 'BANK-U1' });
    expect(result.matchedCount).toBe(1);
    expect(prismaStub.order.updateMany.mock.calls[0][0].data).toMatchObject({ paymentReceivedUtr: 'BANK-U1', paymentReceivedRef: 'S1' });
  });
  it('requires review instead of merging two UTRs into a single order bank record', async () => {
    prismaStub.order.findMany.mockResolvedValue([{ id: 70, paymentMethod: 'Pre-paid', totalAmount: 1000 }]);
    const result = await importGatewaySettlement('split.csv', [sheet('s', [['Order Id', 'UTR', 'Amount'], ['26YOU1', 'U1', '500'], ['26YOU1', 'U2', '500']])]);
    expect(result.matchedCount).toBe(0);
    expect(prismaStub.order.updateMany).not.toHaveBeenCalled();
    expect(result.notes.join(' ')).toMatch(/multiple bank UTRs/);
  });
  it('does not add a "Fee (incl. GST)" column twice', async () => {
    prismaStub.order.findMany.mockResolvedValue([{ id: 70, paymentMethod: 'Pre-paid', totalAmount: 1000 }]);
    await importGatewaySettlement('s.csv', [
      sheet('s', [['Order Id', 'Settlement UTR', 'Settlement Amount', 'Fee (incl. GST)'], ['26YOU1', 'U1', '976.40', '23.60']]),
    ]);
    expect(prismaStub.order.updateMany.mock.calls[0][0].data.gatewayFee).toBe(23.6);
  });

  it('does not lend the typed UTR to a file that covers several remittances', async () => {
    prismaStub.shipment.findFirst.mockResolvedValue({ id: 5, codAmount: 799, order: { id: 50, totalAmount: 799 } });
    const result = await importDelhiveryRemittance(
      'month.csv',
      [sheet('m', [['Waybill Number', 'Remittance Number', 'COD Amount'], ['1', 'RMT-1', '799'], ['2', 'RMT-2', '799']])],
      { utr: 'UTR-OF-RMT-1' }
    );
    expect(prismaStub.order.updateMany.mock.calls.every((c: any[]) => c[0].data.paymentReceivedUtr === null)).toBe(true);
    expect(result.notes.join(' ')).toMatch(/covers 2 remittances/);
  });

  it('attaches nothing when a reference matches more than one order', async () => {
    prismaStub.order.findMany.mockResolvedValue([
      { id: 70, paymentMethod: 'Pre-paid', totalAmount: 500 },
      { id: 71, paymentMethod: 'Pre-paid', totalAmount: 500 },
    ]);
    const result = await importGatewaySettlement('s.csv', [sheet('s', [['Transaction Id', 'UTR', 'Amount'], ['12345', 'U1', '500']])]);
    expect(result.matchedCount).toBe(0);
    expect(result.unmatched).toEqual(['12345']);
    expect(prismaStub.order.update).not.toHaveBeenCalled();
  });

  it('does not decide the cost leg from a Status column', async () => {
    prismaStub.return.findFirst.mockResolvedValue(null);
    prismaStub.shipment.findFirst.mockResolvedValue({ id: 5 });
    await importDelhiveryCharges('backup.csv', [sheet('b', [['Waybill', 'Total Amount', 'Status'], ['301', '150.00', 'RTO']])]);
    expect(prismaStub.shipment.update.mock.calls[0][0].data).toMatchObject({ forwardCharge: 150, shippingCostSource: 'ACTUAL' });
    expect(prismaStub.shipment.update.mock.calls[0][0].data.rtoCharge).toBeUndefined();
  });
});

describe('Carrier Remittance (Amazon Shipping / Ekart / Generic)', () => {
  it('marks matched waybills as remitted and captures UTR and amount', async () => {
    prismaStub.shipment.findFirst.mockImplementation(async ({ where }: any) =>
      where.OR.some((c: any) => c.waybillNumber === 'AMZ1001')
        ? { id: 10, codAmount: 950, codRemitted: false, order: { id: 60, totalAmount: 950, shopifyOrderName: '#26YOU5920' } }
        : null
    );

    const result = await importCarrierRemittance(
      'AMAZON_SHIPPING',
      'amazon_remit.csv',
      [
        sheet('amazon', [
          ['Waybill Number', 'COD Amount', 'Remittance Number', 'UTR Number', 'Payment Date'],
          ['AMZ1001', '950.00', 'AMZ-REM-01', 'HDFCN99281726', '12-10-2026'],
          ['AMZ9999', '500.00', 'AMZ-REM-01', 'HDFCN99281726', '12-10-2026'],
        ]),
      ]
    );

    expect(result.matchedCount).toBe(1);
    expect(result.unmatched).toEqual(['AMZ9999']);
    expect(result.totalRemittance).toBe(950);
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 10 },
        data: expect.objectContaining({
          codRemitted: true,
          codRemittedAmount: 950,
          codRemittanceRef: 'AMZ-REM-01',
        }),
      })
    );
  });

  it('skips duplicate tracking IDs if already remitted', async () => {
    prismaStub.shipment.findFirst.mockResolvedValue({
      id: 11,
      codAmount: 600,
      codRemitted: true,
      codRemittedAmount: 600,
      order: { id: 61, totalAmount: 600 },
    });

    const result = await importCarrierRemittance(
      'EKART_SHIPPING',
      'ekart_remit.csv',
      [
        sheet('ekart', [
          ['Waybill Number', 'COD Amount', 'Remittance Number'],
          ['EKART1001', '600.00', 'EKART-BATCH-1'],
        ]),
      ]
    );

    expect(result.matchedCount).toBe(0);
    expect(result.skippedDuplicates).toEqual(['EKART1001']);
    expect(prismaStub.shipment.update).not.toHaveBeenCalled();
  });

  it('parses Velocity COD remittance format with payout ref, net payout, and payout date', async () => {
    prismaStub.shipment.findFirst.mockImplementation(async ({ where }: any) =>
      where.OR.some((c: any) => c.waybillNumber === 'VEL1001')
        ? { id: 20, codAmount: 1200, codRemitted: false, order: { id: 80, totalAmount: 1200, shopifyOrderName: '#26YOU6001' } }
        : null
    );

    const result = await importCarrierRemittance(
      'VELOCITY_REMITTANCE',
      'velocity_payout.csv',
      [
        sheet('velocity', [
          ['Waybill Number', 'Net Payout', 'Payout ID', 'Payout Ref', 'Payout Date'],
          ['VEL1001', '1200.00', 'VEL-PAY-99', 'UTRVEL98765432', '15-10-2026'],
        ]),
      ]
    );

    expect(result.matchedCount).toBe(1);
    expect(result.totalRemittance).toBe(1200);
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 20 },
        data: expect.objectContaining({
          codRemitted: true,
          codRemittedAmount: 1200,
          codRemittanceRef: 'VEL-PAY-99',
        }),
      })
    );
  });

  it('merges incremental Delhivery wallet ledger uploads instead of erasing prior forward transactions', async () => {
    prismaStub.return.findFirst.mockResolvedValue(null);
    prismaStub.shipment.findFirst.mockResolvedValue({
      id: 30,
      orderId: 300,
      waybillNumber: '30100810012950',
      order: { id: 300, shopifyOrderName: '#26YOU5954', customerCity: 'Surat' },
      walletTransactions: [
        {
          txnId: 'MTX_FWD_1',
          date: '2026-10-28 22:25:46',
          type: 'debit',
          amount: 137.44,
          description: 'Shipment In Transit',
          status: 'In Transit',
          leg: 'forward',
        },
      ],
    });

    const result = await importDelhiveryCharges('WalletReport-Nov.xlsx', [
      sheet('Deductions', [
        ['Date & Time', 'Miles', 'AWB', 'Txn ID', 'Type', 'Description', 'Shipment status'],
        ['2026-11-08 10:00:00', '137.44', '30100810012950', 'MTX_RTO_2', 'debit', 'RTO Charge', 'RTO'],
      ]),
    ]);

    expect(result.matchedCount).toBe(1);
    expect(prismaStub.shipment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 30 },
        data: expect.objectContaining({
          rtoCharge: 137.44,
          rtoChargeSource: 'ACTUAL',
          totalDebited: 274.88,
          netBilledCost: 274.88,
        }),
      })
    );
  });

  it('imports PHONEPE_SETTLEMENT with PHONEPE batch gateway and split CGST+SGST fees', async () => {
    prismaStub.order.findMany.mockResolvedValue([
      { id: 75, shopifyOrderName: '#26YOU6352', paymentMethod: 'Pre-paid', totalAmount: 584.1 },
    ]);

    const result = await importGatewaySettlement(
      'phonepe-nov.csv',
      [
        sheet('s', [
          ['Merchant Reference ID', 'PhonePe Reference ID', 'Payable Amount', 'Fee', 'CGST', 'SGST', 'Bank Reference No', 'Settlement Date', 'Status'],
          ['rqWBORZNyMHj9NUmvgnMwddl3', 'OM261105', '572.42', '9.90', '0.89', '0.89', 'HDFCR520261108001', '08-11-2026', 'COMPLETED'],
        ]),
      ],
      'ops@youthnic.com',
      'PHONEPE_SETTLEMENT'
    );

    expect(result.matchedCount).toBe(1);
    expect(prismaStub.gatewaySettlementBatch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ gateway: 'PHONEPE', bankUtr: 'HDFCR520261108001' }),
      })
    );
    expect(prismaStub.order.updateMany.mock.calls[0][0].data).toMatchObject({
      paymentReceivedAmount: 572.42,
      gatewayFee: 11.68,
      paymentReceivedUtr: 'HDFCR520261108001',
      paymentReceivedSource: 'PHONEPE_SETTLEMENT',
    });
  });

  it('stores gross Transaction Amount, net Settlement Amount, Service Charge and GST on Easebuzz settlement rows', async () => {
    prismaStub.order.findMany.mockResolvedValue([
      { id: 88, shopifyOrderName: '#26YOU6896', paymentMethod: 'Pre-paid', totalAmount: 529.22 },
    ]);

    const result = await importGatewaySettlement(
      '2026-12-14-PTDG5FFRJJ-MID-159037.csv',
      [
        sheet('SETTLED TRANSACTIONS', [
          ['Easebuzz Trxn ID', 'Merchant Trxn ID', 'Transaction Date', 'Transaction Amount', 'Service Charge', 'TDR', 'GST', 'Settlement Amount', 'Settlement Date', 'Settlement UTR'],
          ['E2612111CHSRIQ', 'KWIK1NXLBAVR0670057MP', '2026-12-11', '529.22', '13.23', '2.5', '2.38', '513.61', '2026-12-14', 'HDFCH01473250566'],
        ]),
      ],
      'gmail-settlement-automation',
      'GOKWIK_SETTLEMENT'
    );

    expect(result.matchedCount).toBe(1);
    expect(prismaStub.gatewaySettlementOrder.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            orderId: 88,
            transactionAmount: 529.22,
            serviceCharge: 13.23,
            gst: 2.38,
            netAmount: 513.61,
            bankUtr: 'HDFCH01473250566',
          }),
        ],
      })
    );
    expect(prismaStub.order.updateMany.mock.calls[0][0].data).toMatchObject({
      paymentReceivedAmount: 513.61,
      gatewayFee: 15.61,
      paymentReceivedUtr: 'HDFCH01473250566',
    });
  });

  it('marks refund-only Easebuzz settlement batch Completed with sheet NEFT UTR and avoids receipt substring false match', async () => {
    prismaStub.order.findMany.mockResolvedValue([
      { id: 91, shopifyOrderName: '#26YOU6911', paymentMethod: 'Pre-paid', totalAmount: 900 },
    ]);
    prismaStub.return.findFirst.mockResolvedValue({ id: 501, orderId: 91, refundStatus: 'PROCESSED', refundAmount: 900 });

    const refundSheet = sheet('SPLIT REFUND TRANSACTIONS', [
      ['Refund ID', 'Easebuzz Trxn ID', 'Merchant Trxn ID', 'Transaction Type', 'Debit', 'Settlement UTR'],
      ['RF901', 'E261207R', '#26YOU6911', 'refund', '900', 'YESF263410099999'],
    ]);
    refundSheet.metadata = { payoutRef: 'ptgn2gd6co', utr: 'YESF263410099999', payoutDate: '2026-12-07' };

    const result = await importGatewaySettlement(
      'SettlementReceipt2026.csv#msg_123',
      [refundSheet],
      'gmail-settlement-automation',
      'GOKWIK_SETTLEMENT'
    );

    expect(result.matchedCount).toBe(1);
    expect(result.bankTransactionId).toBe('YESF263410099999');
    expect(result.state).toBe('Completed');
    expect(prismaStub.gatewaySettlementBatch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { batchId: 'PTGN2GD6CO' },
      })
    );
  });

  it('imports PhonePe 15-col settlement export with negative Fee/IGST, US M/D/YYYY date fix, multi-UTR batches & REFUND row', async () => {
    const orders = [
      {
        id: 101,
        shopifyOrderName: '#26YOU5793',
        paymentMethod: 'Pre-paid',
        totalAmount: 1945.0,
        paymentProviderPaymentId: 'B5nP484369a314002a749b218',
        gatewayTransactionId: 'B5nP484369a314002a749b218',
      },
      {
        id: 102,
        shopifyOrderName: '#26YOU5815',
        paymentMethod: 'Pre-paid',
        totalAmount: 944.0,
        paymentProviderPaymentId: 'K8mQ1234567890',
        gatewayTransactionId: 'K8mQ1234567890',
      },
    ];
    prismaStub.order.findMany.mockImplementation(async ({ where }: any) => {
      const ors: any[] = where?.OR || [];
      return orders.filter((o) =>
        ors.some((cond) =>
          (cond.paymentProviderPaymentId && cond.paymentProviderPaymentId === o.paymentProviderPaymentId) ||
          (cond.gatewayTransactionId && cond.gatewayTransactionId === o.gatewayTransactionId) ||
          (cond.shopifyOrderName && cond.shopifyOrderName === o.shopifyOrderName)
        )
      );
    });

    const result = await importGatewaySettlement(
      'PhonePe_Payments.xlsx',
      [
        sheet('Sheet1', [
          [
            'PaymentType',
            'MerchantReferenceId',
            'PhonePeReferenceId',
            'From',
            'Instrument',
            'Flow Type',
            'CreationDate',
            'TransactionDate',
            'SettlementDate',
            'BankReferenceNo',
            'Amount',
            'Fee',
            'IGST',
            'CGST',
            'SGST',
          ],
          [
            'PAYMENT',
            'B5nP484369a314002a749b218',
            'T2610012016550257941313',
            'PhonePe Private Limited',
            'UPI_QR',
            'PG',
            '10/1/2026',
            '10/1/2026',
            '10/2/2026',
            'AXNPN2750111222',
            '1945.00',
            '-35.9825',
            '-6.47685',
            '0',
            '0',
          ],
          [
            'PAYMENT',
            'K8mQ1234567890',
            'T2610051120001122334455',
            'PhonePe Private Limited',
            'UPI_COLLECT',
            'PG',
            '05-10-2026',
            '05-10-2026',
            '06-10-2026',
            'AXNPN2790333444',
            '944.00',
            '-17.464',
            '-3.14352',
            '0',
            '0',
          ],
          [
            'PAYMENT',
            'rnbnnPBqQWVxU4hbUCiydtC3w',
            'T2609242214012477495901',
            'PhonePe Private Limited',
            'UPI_QR',
            'PG',
            '24-09-2026',
            '24-09-2026',
            '25-09-2026',
            'AXNPN26890434269',
            '2022.30',
            '-37.41255',
            '-6.734259',
            '0',
            '0',
          ],
          [
            'REFUND',
            'K8mQ1234567890',
            'R2610071200001',
            'PhonePe Private Limited',
            'UPI_COLLECT',
            'PG',
            '07-10-2026',
            '07-10-2026',
            '08-10-2026',
            'AXNPN2810555666',
            '-200.00',
            '0',
            '0',
            '0',
            '0',
          ],
        ]),
      ],
      'ops@youthnic.com',
      'PHONEPE_SETTLEMENT'
    );

    expect(result.matchedCount).toBe(3);
    expect(result.unmatched).toContain('rnbnnPBqQWVxU4hbUCiydtC3w');
    expect(prismaStub.gatewaySettlementBatch.upsert).toHaveBeenCalledTimes(4);
    expect(prismaStub.gatewaySettlementBatch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { batchId: 'AXNPN2750111222' },
        create: expect.objectContaining({
          gateway: 'PHONEPE',
          bankUtr: 'AXNPN2750111222',
          settlementDate: new Date('2026-10-01T18:30:00.000Z'), // Oct 2 00:00 IST (NOT Feb 10)
        }),
      })
    );
    expect(prismaStub.gatewaySettlementBatch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { batchId: 'AXNPN2810555666' },
        create: expect.objectContaining({
          gateway: 'PHONEPE',
          refundCount: 1,
          refundAmount: 200,
          netAmount: -200,
        }),
      })
    );
    expect(prismaStub.order.updateMany.mock.calls.map((c: any) => c[0].data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          paymentReceivedAmount: 1902.54,
          gatewayFee: 42.46,
          paymentReceivedUtr: 'AXNPN2750111222',
          paymentReceivedRef: 'AXNPN2750111222',
          paymentReceivedSource: 'PHONEPE_SETTLEMENT',
        }),
        expect.objectContaining({
          paymentReceivedAmount: 923.39,
          gatewayFee: 20.61,
          paymentReceivedUtr: 'AXNPN2790333444',
          paymentReceivedSource: 'PHONEPE_SETTLEMENT',
        }),
      ])
    );
    expect(prismaStub.order.update.mock.calls.map((c: any) => c[0].data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          paymentProvider: 'PhonePe',
          paymentReference: 'T2610012016550257941313',
          paymentInstrument: 'UPI_QR',
        }),
        expect.objectContaining({
          paymentProvider: 'PhonePe',
          paymentReference: 'T2610051120001122334455',
          paymentInstrument: 'UPI_COLLECT',
        }),
      ])
    );
    expect(prismaStub.gatewaySettlementRefund.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            orderId: 102,
            settlementAmount: 200,
            easebuzzTrxnId: 'R2610071200001',
          }),
        ],
      })
    );
  });

  it('parsePhonePeRows excludes REFUND, negative Amount, and negative Net Settlement rows cleanly', () => {
    const settlementDate = new Date('2026-10-08T12:00:00Z');
    const parsed = gatewayExpenseService.parsePhonePeRows(
      [
        {
          MerchantReferenceId: 'OMO1001',
          PhonePeReferenceId: 'T2610080001',
          TransactionType: 'PAYMENT',
          Amount: '1000',
          Fee: '-20',
          CGST: '-1.80',
          SGST: '-1.80',
          BankReferenceNo: 'UTRPAY1',
        },
        {
          MerchantReferenceId: 'OMO1002',
          PhonePeReferenceId: 'T2610080002',
          TransactionType: 'PAYMENT',
          Amount: '-200',
          Fee: '0',
        },
        {
          MerchantReferenceId: 'OMO1003',
          PhonePeReferenceId: 'T2610080003',
          TransactionType: 'REFUND',
          Amount: '200',
          Fee: '0',
        },
        {
          MerchantReferenceId: 'OMO1004',
          PhonePeReferenceId: 'T2610080004',
          TransactionType: 'PAYMENT',
          Amount: '200',
          'Net Settlement': '-180',
        },
      ],
      'PP-BATCH-1',
      settlementDate
    );

    expect(parsed).toEqual([
      {
        orderReference: 'OMO1001',
        gateway: 'PHONEPE',
        transactionId: 'T2610080001',
        grossAmount: 1000,
        mdrFee: 20,
        gstOnFee: 3.6,
        netCredit: 976.4,
        batchId: 'PP-BATCH-1',
        bankUtr: 'UTRPAY1',
        settlementDate,
      },
    ]);
  });

  it('disambiguates duplicate payment refs when draft/exchange clones copy a parent checkout order', async () => {
    // Mirrors #26YOU5951 (real) + #26YOU6199 (draft) + #26YOU6611 (₹0 draft)
    prismaStub.order.findMany.mockResolvedValueOnce([
      { id: 10, shopifyOrderName: '#26YOU6199', sourceName: 'shopify_draft_order', paymentMethod: 'Pre-paid', totalAmount: 599 },
      { id: 11, shopifyOrderName: '#26YOU6611', sourceName: 'shopify_draft_order', paymentMethod: 'Pre-paid', totalAmount: 0 },
      { id: 12, shopifyOrderName: '#26YOU5951', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 1154.44 },
    ]);
    const matched = await findOrderByReference('KWIKOCDL805S0302795MP');
    expect(matched?.shopifyOrderName).toBe('#26YOU5951');

    // Two real non-draft orders sharing a ref must STILL return null (never guess)
    prismaStub.order.findMany.mockResolvedValueOnce([
      { id: 20, shopifyOrderName: '#26YOU7001', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 500 },
      { id: 21, shopifyOrderName: '#26YOU7002', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 500 },
    ]);
    expect(await findOrderByReference('KWIKAMBIGUOUS')).toBeNull();
  });

  it('skips GoKwik split-share payout rows and prefers canonical PT batchId over SP split header', async () => {
    prismaStub.order.findMany.mockResolvedValue([
      { id: 301, shopifyOrderName: '#26YOU7010', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 485.12 },
    ]);
    const merchantSheet = sheet('SETTLED TRANSACTIONS', [
      ['Easebuzz Trxn ID', 'Merchant Trxn ID', 'Transaction Amount', 'Service Charge', 'GST', 'Settlement Amount', 'Settlement UTR', 'Payout ID', 'Bank label'],
      ['E2612241DF6F1R', 'KWIK49OGK12O5772804MP', '485.12', '12.13', '2.18', '228.25', 'HDFCH01499592253', 'SP059TRI85', 'GKMERCHANT'],
    ]);
    merchantSheet.metadata = { payoutRef: 'SP059TRI85', utr: 'HDFCH01499592253', bankLabel: 'GKMERCHANT', totalPayableAmount: 228.25 };

    const gokwikSheet = sheet('SETTLED TRANSACTIONS', [
      ['Easebuzz Trxn ID', 'Merchant Trxn ID', 'Transaction Amount', 'Service Charge', 'GST', 'Settlement Amount', 'Settlement UTR', 'Payout ID', 'Bank label'],
      ['E2612241DF6F1R', 'KWIK49OGK12O5772804MP', '485.12', '0', '0', '242.56', 'HDFCH01499592254', 'SPJ9LLUIK8', 'GOKWIK'],
    ]);
    gokwikSheet.metadata = { payoutRef: 'SPJ9LLUIK8', utr: 'HDFCH01499592254', bankLabel: 'GOKWIK', totalPayableAmount: 242.56 };

    const res = await importGatewaySettlement(
      '2026-12-28-PT1SYC2UZB-MID-159037.csv#m1',
      [merchantSheet, gokwikSheet],
      'gmail-settlement-automation',
      'GOKWIK_SETTLEMENT'
    );

    expect(resolveCanonicalPayoutBatchId('2026-12-28-PT1SYC2UZB-MID-159037.csv#m1', 'SP059TRI85', 'SP059TRI85')).toBe('PT1SYC2UZB');
    expect(res.matchedCount).toBe(1);
    expect(res.totalRemittance).toBe(228.25); // Must NOT add GoKwik's 242.56 Axis payout!
    expect(res.notes.join(' ')).toMatch(/GoKwik commission split row/i);
    expect(prismaStub.gatewaySettlementBatch.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { batchId: 'PT1SYC2UZB' },
        create: expect.objectContaining({ bankUtr: 'HDFCH01499592253', netAmount: 228.25 }),
      })
    );
  });

  it('links existing duplicate draft orders to their parent and rematches delayed unmatched settlement rows', async () => {
    prismaStub.order.findMany
      .mockResolvedValueOnce([
        { id: 502, shopifyOrderName: '#26YOU6084', gokwikPaymentId: 'KWIK4LV9AX775073755MP', paymentProviderPaymentId: 'E261011183YO7P', paymentVerificationSource: 'shopify_gokwik_easebuzz' },
      ])
      .mockResolvedValueOnce([
        { id: 501, shopifyOrderName: '#26YOU5970', gokwikPaymentId: 'KWIK4LV9AX775073755MP', paymentProviderPaymentId: 'E261011183YO7P' },
      ]);
    const linked = await linkDuplicateDraftOrders();
    expect(linked).toEqual({ checked: 1, linked: 1 });
    expect(prismaStub.order.update).toHaveBeenCalledWith({
      where: { id: 502 },
      data: {
        gokwikPaymentId: null,
        paymentProviderPaymentId: null,
        paymentReference: null,
        paymentVerificationSource: 'duplicate_draft_of:#26YOU5970',
      },
    });

    // Rematch sweep ignores corrupt metadata rows without easebuzzTrxnId, falls back to easebuzzTrxnId when valid, and matches delayed orders
    prismaStub.gatewaySettlementOrder.findMany.mockResolvedValueOnce([
      { id: 1, batchId: 'PT1SYC2UZB', merchantTrxnId: 'TRANSACTION DETAILS', easebuzzTrxnId: '', netAmount: 0, serviceCharge: 0, gst: 0, bankUtr: 'X' },
      { id: 2, batchId: 'PT6ZWGBNB6', merchantTrxnId: 'KWIK4LV9AX775073755MP', easebuzzTrxnId: 'E261011183YO7P', netAmount: 972.97, serviceCharge: 25.06, gst: 4.51, bankUtr: 'YESF262857105016', transactionDate: new Date('2026-10-11') },
      { id: 3, batchId: 'PT6ZWGBNB6', merchantTrxnId: 'Total Transactions', easebuzzTrxnId: 'E261011183YO8Q', netAmount: 500, serviceCharge: 10, gst: 1.8, bankUtr: 'YESF262857105017', transactionDate: new Date('2026-10-11') },
    ]);
    prismaStub.order.findMany
      .mockResolvedValueOnce([
        { id: 501, shopifyOrderName: '#26YOU5970', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 1002.54 },
      ])
      .mockResolvedValueOnce([
        { id: 503, shopifyOrderName: '#26YOU5971', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 511.8 },
      ]);
    prismaStub.gatewaySettlementBatch.findUnique
      .mockResolvedValueOnce({ batchId: 'PT6ZWGBNB6', details: { matchedOrderIds: [] } })
      .mockResolvedValueOnce({ batchId: 'PT6ZWGBNB6', details: { matchedOrderIds: [501] } });
    const rematched = await reconcileUnmatchedSettlementOrders();
    expect(rematched).toEqual({ checked: 3, matched: 2, errors: 0 });
    expect(prismaStub.gatewaySettlementOrder.update).toHaveBeenCalledWith({
      where: { id: 2 },
      data: { orderId: 501, shopifyOrderName: '#26YOU5970', status: 'MATCHED' },
    });
    expect(prismaStub.gatewaySettlementOrder.update).toHaveBeenCalledWith({
      where: { id: 3 },
      data: { orderId: 503, shopifyOrderName: '#26YOU5971', status: 'MATCHED' },
    });
  });

  it('imports Easebuzz files containing both SETTLED (no Transaction Type) and SPLIT REFUND sheets without throwing', async () => {
    prismaStub.order.findMany.mockImplementation(async ({ where }: any) => {
      const ors: any[] = where?.OR || [];
      if (ors.some((c) => c.gokwikPaymentId === 'KWIKSETTLED1')) {
        return [{ id: 701, shopifyOrderName: '#26YOU7100', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 573.32 }];
      }
      if (ors.some((c) => c.gokwikPaymentId === 'KWIKREFUND1')) {
        return [{ id: 702, shopifyOrderName: '#26YOU6900', sourceName: '249596116993', paymentMethod: 'Pre-paid', totalAmount: 485.12 }];
      }
      return [];
    });
    prismaStub.return.findFirst.mockResolvedValue({ id: 901, orderId: 702, refundStatus: 'PROCESSED', refundAmount: 485.12 });

    const settledSheet = sheet('SETTLED TRANSACTIONS', [
      ['Easebuzz Trxn ID', 'Merchant Trxn ID', 'Transaction Amount', 'Settlement Amount', 'Settlement UTR', 'Payout ID'],
      ['E261228S1', 'KWIKSETTLED1', '573.32', '556.41', 'HDFCH01', 'SPX1'],
    ]);
    const refundSheet = sheet('SPLIT REFUND TRANSACTIONS', [
      ['Refund ID', 'Easebuzz Trxn ID', 'Merchant Trxn ID', 'Transaction Type', 'Debit', 'Settlement UTR', 'Payout ID'],
      ['RF1', 'E261228R1', 'KWIKREFUND1', 'refund', '485.12', 'HDFCH01', 'SPX1'],
    ]);

    const res = await importGatewaySettlement(
      '2026-12-28-PT856XWVDD-MID-159037.csv#m2',
      [settledSheet, refundSheet],
      'gmail-settlement-automation',
      'GOKWIK_SETTLEMENT'
    );
    expect(res.matchedCount).toBe(2);
    expect(res.unmatched).toEqual([]);
  });
});

