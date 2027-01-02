import zlib from 'node:zlib';
import ExcelJS from 'exceljs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub, gmailStub, velSyncStub, axiosGetMock, firebaseStub } = vi.hoisted(() => ({
  firebaseStub: { uploadPrivateBuffer: vi.fn(async (path: string) => ({ path, bucket: 'test' })) },
  prismaStub: {
    providerInvoice: { findUnique: vi.fn(), upsert: vi.fn() },
    monthlyClosingSnapshot: { findUnique: vi.fn() },
    shipment: { findMany: vi.fn() },
  },
  gmailStub: {
    isConfigured: vi.fn(() => true),
    getAccessToken: vi.fn(async () => 'gmail-access-token'),
  },
  velSyncStub: {
    syncVelocityFinancials: vi.fn(async () => ({ chargesAudited: 5 })),
  },
  axiosGetMock: vi.fn(),
}));

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/firebase/firebase.service', () => ({ default: firebaseStub }));
vi.mock('../src/modules/accounts/gmail-settlement.service', () => ({ default: gmailStub }));
vi.mock('../src/modules/velocity/velocity-financial-sync.service', () => ({
  velocityFinancialSyncService: velSyncStub,
}));
vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => ({ get: axiosGetMock })),
  },
}));

import { config } from '../src/config';
import {
  extractPdfText,
  extractVelocityInvoiceNumberFromFileName,
  importUploadedBill,
  parseEasebuzzGstInvoicePdf,
  parseVelocityInvoiceEmailAndXlsx,
  parseVelocityInvoicePdf,
  syncProviderBillsFromGmail,
} from '../src/modules/accounts/provider-bill-sync.service';

/** Build a minimal FlateDecode PDF containing the provided text lines / TJ operators. */
function makeCompressedPdf(contentStreamText: string): Buffer {
  const compressed = zlib.deflateSync(Buffer.from(contentStreamText, 'latin1'));
  return Buffer.concat([
    Buffer.from('%PDF-1.4\n1 0 obj\n<< /Length ' + compressed.length + ' >>\nstream\n', 'latin1'),
    compressed,
    Buffer.from('\nendstream\nendobj\n%%EOF', 'latin1'),
  ]);
}

async function makeVelocityXlsx(opts: { includeVas?: boolean } = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ship = wb.addWorksheet('Shipping Charges');
  ship.addRow([
    'AWB Code', 'Order ID', 'Courier', 'GST', 'Billing Amount (Inclusive GST)',
    'Forward charges', 'RTO Charges', 'COD Charges', 'COD Adjusted',
  ]);
  ship.addRow(['900000000000001', '#26YOU0001', 'Xpressbees', 12.04, 78.92, 34, 0, 32.88, 0]);
  ship.addRow(['900000000002', '#26YOU0002', 'Amazon', -0.9, -5.9, 0, 22, 0, -27]);

  if (opts.includeVas) {
    const vas = wb.addWorksheet('VAS Charges');
    vas.addRow(['Order ID', 'Amount (Exclusive GST)', 'GST', 'Total Amount (Inclusive GST)', 'Transaction Date']);
    vas.addRow(['#26YOU6518', 2.0, 0.36, 2.36, '17/11/2026 07:43:35']);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

beforeEach(() => {
  vi.clearAllMocks();
  gmailStub.isConfigured.mockReturnValue(true);
  gmailStub.getAccessToken.mockResolvedValue('gmail-access-token');
  prismaStub.monthlyClosingSnapshot.findUnique.mockResolvedValue(null);
  prismaStub.providerInvoice.findUnique.mockResolvedValue(null);
  prismaStub.providerInvoice.upsert.mockResolvedValue({ id: 1 });
  prismaStub.shipment.findMany.mockResolvedValue([]);
  config.velocity.apiToken = 'vel-token';
});

describe('Easebuzz & Velocity automated provider bill parsing', () => {
  it('extracts FlateDecode Easebuzz GST invoice totals without merging kerning-spaced columns', () => {
    const pdf = makeCompressedPdf(`
      BT
      (DATE : Nov. 30, 2026) Tj
      (INVOICE NO. : N2627/000113134) Tj
      (Invoice Summary) Tj
      (Base Amount IGST 18% CGST 9% SGST 9% Tax Amount Invoice Amount) Tj
      [(5377.51) -3000 (967.95) -3000 (0.0) -3000 (0.0) -3000 (967.95) -3000 (6345.46)] TJ
      (Invoiced Amount in Words) Tj
      ET
    `);

    const txt = extractPdfText(pdf);
    expect(txt).toContain('5377.51 967.95 0.0 0.0 967.95 6345.46');

    const bill = parseEasebuzzGstInvoicePdf(pdf, { subject: 'GST Invoice - November-2026' });
    expect(bill).toMatchObject({
      provider: 'EASEBUZZ',
      period: '2026-11',
      invoiceNumber: 'N2627/000113134',
      invoiceDate: '2026-11-30',
      taxableAmount: 5377.51,
      igst: 967.95,
      cgst: 0,
      sgst: 0,
      totalAmount: 6345.46,
    });
  });

  it('parses Velocity invoice email and itemised XLSX with IGST split and service-month resolution', async () => {
    const xlsx = await makeVelocityXlsx({ includeVas: true });
    const body = 'Invoice Number SF/1226/2243 Invoice Date 01-Dec-2026 Due Date 08-Dec-2026 Invoice Amount ₹ 75.38';
    const parsed = await parseVelocityInvoiceEmailAndXlsx({
      subject: 'New Invoice from Velocity Shipping #SF/1226/2243',
      emailBody: body,
      xlsxBuffer: xlsx,
      sellerStateCode: '24', // Gujarat
      velocityStateCode: '29', // Karnataka -> IGST
    });

    expect(parsed).toMatchObject({
      provider: 'VELOCITY',
      period: '2026-11',
      invoiceNumber: 'SF/1226/2243',
      invoiceDate: '2026-12-01',
      taxableAmount: 63.88,
      igst: 11.5,
      cgst: 0,
      sgst: 0,
      totalAmount: 75.38,
    });
    expect(parsed.awbs).toEqual(['900000000000001', '900000000002']);
  });

  it('parses Easebuzz PDF dates with full month names like July, June, April and March', () => {
    for (const [dateStr, expected] of [
      ['July 31, 2026', '2026-07-31'],
      ['June 30, 2026', '2026-06-30'],
      ['April 30, 2026', '2026-04-30'],
      ['March 31, 2026', '2026-03-31'],
    ] as const) {
      const pdf = makeCompressedPdf(`
        BT
        (DATE : ${dateStr}) Tj
        (INVOICE NO. : N2627/0000001) Tj
        (Invoice Summary Base Amount IGST 18% CGST 9% SGST 9% Tax Amount Invoice Amount) Tj
        [(100.0) -3000 (18.0) -3000 (0.0) -3000 (0.0) -3000 (18.0) -3000 (118.0)] TJ
        (Invoiced Amount) Tj
        ET
      `);
      expect(parseEasebuzzGstInvoicePdf(pdf).invoiceDate).toBe(expected);
    }
  });

  it('rejects Velocity bills whose XLSX sum disagrees with the email invoice amount', async () => {
    const xlsx = await makeVelocityXlsx({ includeVas: true });
    await expect(
      parseVelocityInvoiceEmailAndXlsx({
        subject: 'New Invoice from Velocity Shipping #SF/1226/9999',
        emailBody: 'Invoice Number SF/1226/9999 Invoice Date 01-Dec-2026 Invoice Amount ₹ 999.00',
        xlsxBuffer: xlsx,
      })
    ).rejects.toThrow(/differs from email/);
  });

  it('reconciles <=₹1 paise rounding drift between Velocity XLSX lines and email total so validation passes', async () => {
    const xlsx = await makeVelocityXlsx({ includeVas: true }); // XLSX total = 75.38, GST = 11.50
    const parsed = await parseVelocityInvoiceEmailAndXlsx({
      subject: 'New Invoice from Velocity Shipping #SF/0127/2486',
      emailBody: 'Invoice Number SF/0127/2486 Invoice Date 01-Jan-2027 Invoice Amount ₹ 75.46',
      xlsxBuffer: xlsx,
    });
    expect(parsed.totalAmount).toBe(75.46);
    expect(Number((parsed.taxableAmount + parsed.igst).toFixed(2))).toBe(75.46);
  });

  it('parses Velocity Tax Invoice PDF including Invoice Period and exact IGST summary', () => {
    const pdf = makeCompressedPdf(`
      BT
      (White Wizard Technologies Pvt. Ltd.) Tj
      (TAX INVOICE) Tj
      (Invoice Period: 01/12/2026 to 31/12/2026) Tj
      (Invoice No.: SF/0127/2486) Tj
      (Invoice Date: 01/01/2027) Tj
      (996812 Velocity Freight Charges 29,586.54) Tj
      (IGST \\(18%\\) 5,325.58) Tj
      (Grand Total Value 34,912.12) Tj
      ET
    `);
    expect(parseVelocityInvoicePdf(pdf)).toMatchObject({
      provider: 'VELOCITY',
      period: '2026-12',
      invoiceNumber: 'SF/0127/2486',
      invoiceDate: '2027-01-01',
      taxableAmount: 29586.54,
      igst: 5325.58,
      cgst: 0,
      sgst: 0,
      totalAmount: 34912.12,
    });
  });

  it('extracts Velocity invoice numbers from itemised_bill filenames and imports uploaded XLSX + PDF merging documents', async () => {
    expect(extractVelocityInvoiceNumberFromFileName('itemised_bill_SF_0127_2486.xlsx')).toBe('SF/0127/2486');
    const xlsx = await makeVelocityXlsx({ includeVas: true });
    prismaStub.providerInvoice.findUnique.mockResolvedValue({
      provider: 'VELOCITY',
      period: '2026-12',
      invoiceNumber: 'SF/0127/2486',
      invoiceDate: new Date('2027-01-01T00:00:00+05:30'),
      taxableAmount: 63.88,
      igst: 11.5,
      cgst: 0,
      sgst: 0,
      totalAmount: 75.38,
      documents: [{ path: 'bills/velocity/2026-12/existing.pdf', fileName: 'SF_0127_2486.pdf', contentType: 'application/pdf' }],
    });
    const res = await importUploadedBill('itemised_bill_SF_0127_2486.xlsx', xlsx, 'ops@youthnic.com', '2026-12');
    expect(res).toMatchObject({
      provider: 'VELOCITY',
      period: '2026-12',
      invoiceNumber: 'SF/0127/2486',
      totalAmount: 75.38,
      linesCount: 3,
    });
    const upsertArg = prismaStub.providerInvoice.upsert.mock.calls[0][0];
    expect(upsertArg.update.lines).toHaveLength(3);
    expect(upsertArg.update.documents).toHaveLength(2);
    expect(upsertArg.update.documents.map((d: any) => d.fileName)).toEqual(['SF_0127_2486.pdf', 'itemised_bill_SF_0127_2486.xlsx']);
  });
});

describe('syncProviderBillsFromGmail', () => {
  it('fetches Easebuzz and Velocity invoices via Gmail API, skips closed months, and triggers Velocity API sync', async () => {
    const ebNovPdf = makeCompressedPdf(`
      BT
      (DATE : Nov. 30, 2026) Tj
      (INVOICE NO. : N2627/000113134) Tj
      (Invoice Summary Base Amount IGST 18% CGST 9% SGST 9% Tax Amount Invoice Amount) Tj
      [(5377.51) -3000 (967.95) -3000 (0.0) -3000 (0.0) -3000 (967.95) -3000 (6345.46)] TJ
      (Invoiced Amount) Tj
      ET
    `);
    const ebOctPdf = makeCompressedPdf(`
      BT
      (DATE : Oct. 31, 2026) Tj
      (INVOICE NO. : N2627/000099618) Tj
      (Invoice Summary Base Amount IGST 18% CGST 9% SGST 9% Tax Amount Invoice Amount) Tj
      [(4426.11) -3000 (796.7) -3000 (0.0) -3000 (0.0) -3000 (796.7) -3000 (5222.81)] TJ
      (Invoiced Amount) Tj
      ET
    `);
    const velXlsx = await makeVelocityXlsx({ includeVas: true });
    const velBodyB64 = Buffer.from(
      'Invoice Number SF/1226/2243 Invoice Date 01-Dec-2026 Invoice Amount ₹ 75.38'
    ).toString('base64url');

    // Mark 2026-10 as closed so Oct is skipped cleanly while Nov bills are upserted
    prismaStub.monthlyClosingSnapshot.findUnique.mockImplementation(async ({ where }: any) =>
      where.period === '2026-10' ? { period: '2026-10', status: 'CLOSED' } : null
    );

    axiosGetMock.mockImplementation(async (url: string, opts?: any) => {
      if (url.endsWith('/messages') && opts?.params?.q?.includes('easebuzz')) {
        return { data: { messages: [{ id: 'm-eb-nov' }, { id: 'm-eb-oct' }] } };
      }
      if (url.endsWith('/messages') && opts?.params?.q?.includes('velocity')) {
        return { data: { messages: [{ id: 'm-vel-nov' }] } };
      }
      if (url.endsWith('/messages/m-eb-nov')) {
        return {
          data: {
            id: 'm-eb-nov',
            payload: {
              headers: [{ name: 'Subject', value: 'GST Invoice - November-2026' }],
              parts: [{ filename: 'Invoice-Nov.pdf', body: { attachmentId: 'att-eb-nov' } }],
            },
          },
        };
      }
      if (url.endsWith('/messages/m-eb-oct')) {
        return {
          data: {
            id: 'm-eb-oct',
            payload: {
              headers: [{ name: 'Subject', value: 'GST Invoice - October-2026' }],
              parts: [{ filename: 'Invoice-Oct.pdf', body: { attachmentId: 'att-eb-oct' } }],
            },
          },
        };
      }
      if (url.endsWith('/messages/m-vel-nov')) {
        return {
          data: {
            id: 'm-vel-nov',
            payload: {
              headers: [{ name: 'Subject', value: 'New Invoice from Velocity Shipping #SF/1226/2243' }],
              parts: [
                { mimeType: 'text/plain', body: { data: velBodyB64 } },
                { filename: 'itemised_bill_SF/1226/2243.xlsx', body: { attachmentId: 'att-vel-xlsx' } },
              ],
            },
          },
        };
      }
      if (url.endsWith('/attachments/att-eb-nov')) return { data: { data: ebNovPdf.toString('base64url') } };
      if (url.endsWith('/attachments/att-eb-oct')) return { data: { data: ebOctPdf.toString('base64url') } };
      if (url.endsWith('/attachments/att-vel-xlsx')) return { data: { data: velXlsx.toString('base64url') } };
      throw new Error(`Unexpected GET ${url}`);
    });

    const res = await syncProviderBillsFromGmail({ syncVelocityApiCharges: true });
    expect(res.success).toBe(true);
    expect(res.imported).toBe(2);
    expect(res.skippedClosed).toBe(1);
    expect(res.velocityChargesSynced).toBe(5);
    expect(prismaStub.providerInvoice.upsert).toHaveBeenCalledTimes(2);
    expect(velSyncStub.syncVelocityFinancials).toHaveBeenCalledWith({
      awbs: ['900000000000001', '900000000002'],
    });
    // Binned mail is still searched, and each bill keeps its file and parcel lines.
    expect(axiosGetMock.mock.calls.filter(([url]) => String(url).endsWith('/messages')).every(([, opts]) => opts.params.q.includes('in:anywhere -in:spam'))).toBe(true);
    expect(res.errors).toEqual([]);
    const velocity = prismaStub.providerInvoice.upsert.mock.calls.map(([args]) => args.create).find((row) => row.provider === 'VELOCITY');
    expect(velocity.documents).toEqual([expect.objectContaining({ path: expect.stringMatching(/^bills\/velocity\/2026-11\/[a-f0-9]{32}\.xlsx$/) })]);
    expect(velocity.lines.map((l: any) => [l.awb, l.kind, l.total])).toEqual([
      ['900000000000001', 'Forward', 78.92],
      ['900000000002', 'RTO', -5.9],
      ['', 'Other', 2.36],
    ]);

    // A second fetch where storage fails keeps the files stored the first time.
    prismaStub.providerInvoice.findUnique.mockResolvedValue({ documents: [{ path: 'bills/x', fileName: 'x.pdf' }] });
    firebaseStub.uploadPrivateBuffer.mockRejectedValue(new Error('storage down'));
    prismaStub.providerInvoice.upsert.mockClear();
    const again = await syncProviderBillsFromGmail({});
    expect(again.errors.join(' ')).toContain('was not stored in Firebase');
    expect(prismaStub.providerInvoice.upsert.mock.calls.every(([args]) => !('documents' in args.update))).toBe(true);
  });
});
