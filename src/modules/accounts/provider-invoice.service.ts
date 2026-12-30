/**
 * Provider bill reconciliation (payment gateways and couriers).
 *
 * Easebuzz / PhonePe deduct their charges from every settlement and Velocity / Delhivery
 * from the wallet per AWB. That per-transaction deduction is the "consumption". Once a
 * month the provider raises one tax invoice for it (e.g. Easebuzz Oct-2026: ₹4,426.11 +
 * IGST ₹796.70 = ₹5,222.81). The invoice must equal our consumption for the month.
 *
 * Tally treatment:
 *   Purchase (the bill):  Dr expense ledger + Dr input GST   / Cr provider ledger (invoice total)
 *   Journal (nullify):    Dr provider ledger (consumption)    / Cr where the deduction sat
 *                         (Sundry Debtors for gateway fees kept out of settlements,
 *                          the prepaid wallet for courier freight)
 * The provider ledger then closes to zero; anything left is a real variance to raise with them.
 */
import { monthRange, money, sum } from './accounts-helpers';

export type ProviderCode = 'EASEBUZZ' | 'PHONEPE' | 'VELOCITY' | 'DELHIVERY';

export const PROVIDERS: Record<ProviderCode, {
  label: string;
  kind: 'GATEWAY' | 'FREIGHT';
  partyLedger: string;
  expenseLedger: string;
  consumedFromLedger: string;
}> = {
  EASEBUZZ: {
    label: 'Easebuzz',
    kind: 'GATEWAY',
    partyLedger: 'Easebuzz Pvt Ltd',
    expenseLedger: 'Payment Gateway Processing Fees (Easebuzz)',
    consumedFromLedger: 'Sundry Debtors - Online Store Customers',
  },
  PHONEPE: {
    label: 'PhonePe',
    kind: 'GATEWAY',
    partyLedger: 'PhonePe Pvt Ltd',
    expenseLedger: 'Payment Gateway Processing Fees (PhonePe)',
    consumedFromLedger: 'Sundry Debtors - Online Store Customers',
  },
  VELOCITY: {
    label: 'Velocity',
    kind: 'FREIGHT',
    partyLedger: 'Velocity Technologies (Vendor Payable)',
    expenseLedger: 'Freight Charges - Forward Shipments',
    consumedFromLedger: 'Velocity Prepaid Logistics Wallet',
  },
  DELHIVERY: {
    label: 'Delhivery',
    kind: 'FREIGHT',
    partyLedger: 'Delhivery Limited (Vendor Payable)',
    expenseLedger: 'Freight Charges - Forward Shipments',
    consumedFromLedger: 'Delhivery Prepaid Logistics Wallet',
  },
};

export const PROVIDER_CODES = Object.keys(PROVIDERS) as ProviderCode[];
/** Rupee tolerance for calling a bill matched (paise rounding across hundreds of lines). */
export const MATCH_TOLERANCE = 1;

export interface ProviderInvoiceLike {
  id?: number;
  invoiceNumber: string;
  invoiceDate: Date | string;
  taxableAmount: number;
  igst: number;
  cgst: number;
  sgst: number;
  totalAmount: number;
  note?: string | null;
  files?: string[]; // names of the stored invoice files
}

export interface Consumption {
  taxable: number;
  gst: number;
  total: number;
  lines: number;     // transactions / shipment legs counted
  estimated: number; // legs still on an estimate or with no charge yet (freight only)
  basis: string;
}

/** One charge on an itemised provider bill. */
export interface BillLine {
  awb: string; // '' when the charge is not for one parcel
  ref: string; // the provider's order reference
  kind: 'Forward' | 'RTO' | 'Reverse' | 'Exchange' | 'Other';
  total: number; // GST inclusive; negative for a credit
  gst: number;
  previous?: number; // already billed for this parcel on an earlier invoice
}

/** How an itemised bill compares, parcel by parcel, with our own records. */
export interface BillOrderCheck {
  matched: number;
  notFound: Array<{ reference: string; ref: string; total: number }>;
  differs: Array<{ reference: string; orderNo: string; billed: number; recorded: number }>;
}

export interface ProviderReconRow {
  provider: ProviderCode;
  label: string;
  kind: 'GATEWAY' | 'FREIGHT';
  period: string;
  invoices: ProviderInvoiceLike[];
  invoiceTaxable: number;
  invoiceGst: number;
  invoiceTotal: number;
  consumption: Consumption;
  variance: number | null; // invoice total − consumption total
  status: 'MATCHED' | 'VARIANCE' | 'INVOICE_PENDING' | 'NOT_USED';
  orderCheck?: BillOrderCheck;
  orders?: Array<{ orderNo: string; reference: string; category: string; total: number; actual: boolean }>;
  ledgers: (typeof PROVIDERS)[ProviderCode];
}

const n = (v: unknown): number => Number(v) || 0;

/** Status wording for the Excel pack and reports. Matching totals still needs a look when billed parcels do not tally. */
export function billStatusLabel(row: Pick<ProviderReconRow, 'status' | 'orderCheck'>): string {
  if (row.status === 'VARIANCE') return 'Variance: check';
  if (row.status === 'NOT_USED') return 'Not in use';
  if (row.status === 'INVOICE_PENDING') return 'Bill not entered';
  const issues = (row.orderCheck?.notFound.length || 0) + (row.orderCheck?.differs.length || 0);
  return issues ? `Totals match, ${issues} parcel(s) to check` : 'Matched';
}

/** Compare one provider's invoices for the month with what it already deducted. Pure. */
export function reconcileProvider(
  provider: ProviderCode,
  period: string,
  invoices: ProviderInvoiceLike[],
  consumption: Consumption
): ProviderReconRow {
  const invoiceTaxable = sum(invoices.map((i) => n(i.taxableAmount)));
  const invoiceGst = sum(invoices.map((i) => n(i.igst) + n(i.cgst) + n(i.sgst)));
  const invoiceTotal = sum(invoices.map((i) => n(i.totalAmount)));
  const variance = invoices.length ? money(invoiceTotal - consumption.total) : null;
  return {
    provider,
    label: PROVIDERS[provider].label,
    kind: PROVIDERS[provider].kind,
    period,
    invoices,
    invoiceTaxable,
    invoiceGst,
    invoiceTotal,
    consumption,
    variance,
    status: variance === null ? 'INVOICE_PENDING' : Math.abs(variance) <= MATCH_TOLERANCE ? 'MATCHED' : 'VARIANCE',
    ledgers: PROVIDERS[provider],
  };
}

/** Rows in the monthly workbook's "Tally Vouchers" layout: one Purchase per bill + one nullifying Journal. Pure. */
export function providerTallyRows(row: ProviderReconRow, monthEnd: Date): Array<Record<string, any>> {
  if (!row.invoices.length) return [];
  const { partyLedger, expenseLedger, consumedFromLedger } = row.ledgers;
  const out: Array<Record<string, any>> = row.invoices.map((inv) => ({
    voucherDate: new Date(inv.invoiceDate),
    voucherType: 'Purchase',
    voucherNo: inv.invoiceNumber,
    partyLedger,
    particulars: `${expenseLedger} + Input GST`,
    gstPos: '',
    taxableAmount: n(inv.taxableAmount),
    igst: n(inv.igst),
    cgst: n(inv.cgst),
    sgst: n(inv.sgst),
    totalAmount: n(inv.totalAmount),
    drCr: 'Cr',
    paymentRail: row.label,
    utr: '',
    narration: `${row.label} bill ${inv.invoiceNumber} for ${row.period}: Dr ${expenseLedger} ₹${n(inv.taxableAmount).toFixed(2)} + input GST, Cr ${partyLedger}`,
  }));
  out.push({
    voucherDate: monthEnd,
    voucherType: 'Journal',
    voucherNo: `NULLIFY-${row.provider}-${row.period}`,
    partyLedger,
    particulars: consumedFromLedger,
    gstPos: '',
    taxableAmount: row.consumption.total,
    igst: 0,
    cgst: 0,
    sgst: 0,
    totalAmount: row.consumption.total,
    drCr: 'Dr',
    paymentRail: row.label,
    utr: '',
    narration:
      `Nullify ${row.label} bill against charges already deducted in ${row.period}: Dr ${partyLedger}, Cr ${consumedFromLedger}` +
      (row.status === 'VARIANCE' ? `. Variance ₹${row.variance?.toFixed(2)} stays on ${partyLedger}: raise it with ${row.label}.` : ''),
  });
  return out;
}

/** Validate a bill typed in from the provider's PDF. Throws a readable message. Pure. */
export function validateProviderInvoice(body: any): {
  provider: ProviderCode; period: string; invoiceNumber: string; invoiceDate: Date;
  taxableAmount: number; igst: number; cgst: number; sgst: number; totalAmount: number; note: string | null;
} {
  const provider = String(body?.provider || '').toUpperCase() as ProviderCode;
  if (!PROVIDERS[provider]) throw new Error(`Provider must be one of ${PROVIDER_CODES.join(', ')}`);
  const period = String(body?.period || '');
  monthRange(period);
  const invoiceNumber = String(body?.invoiceNumber || '').trim();
  if (!invoiceNumber) throw new Error('Invoice number is required');
  const invoiceDate = new Date(body?.invoiceDate);
  if (Number.isNaN(invoiceDate.getTime())) throw new Error('Invoice date is invalid');
  const amounts = ['taxableAmount', 'igst', 'cgst', 'sgst', 'totalAmount'].map((k) => {
    const v = body?.[k] === undefined || body?.[k] === '' ? 0 : Number(body[k]);
    if (!Number.isFinite(v) || v < 0) throw new Error(`${k} must be a non-negative number`);
    return money(v) || 0;
  });
  const [taxableAmount, igst, cgst, sgst, totalAmount] = amounts;
  if (totalAmount <= 0) throw new Error('Invoice total must be more than zero');
  if (igst > 0 && (cgst > 0 || sgst > 0)) throw new Error('An invoice has either IGST or CGST + SGST, not both');
  if (Math.abs(taxableAmount + igst + cgst + sgst - totalAmount) > 0.05) {
    throw new Error(`Taxable ₹${taxableAmount} + GST ₹${money(igst + cgst + sgst)} does not equal the invoice total ₹${totalAmount}`);
  }
  return { provider, period, invoiceNumber, invoiceDate, taxableAmount, igst, cgst, sgst, totalAmount, note: body?.note ? String(body.note) : null };
}
