/**
 * Automated Provider Monthly Tax Invoice Sync (Easebuzz & Velocity)
 *
 * Fetches vendor monthly GST tax invoices directly via Gmail API:
 * - Easebuzz: `from:info@easebuzz.com "GST Invoice" has:attachment`
 *   Parses Invoice No, Date, Base Amount, IGST/CGST/SGST & Total directly from the
 *   compressed Easebuzz PDF tax invoice using pure Node zlib + ToUnicode CMap decoding.
 * - PhonePe sends no invoice mail: its PDF is uploaded by hand (`importUploadedBill`).
 * - Velocity: `from:velocity.in ("New Invoice" OR "itemised_bill") has:attachment`
 *   Parses Invoice No, Date & Amount from the invoice email and computes exact
 *   taxable/GST totals from the attached `itemised_bill_*.xlsx` (Shipping Charges +
 *   VAS Charges + Platform Fee + Early COD), resolving service month from AWB dates.
 */

import axios, { AxiosInstance } from 'axios';
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import zlib from 'node:zlib';
import type { Prisma } from '@prisma/client';
import { config } from '../../config';
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import firebaseService from '../firebase/firebase.service';
import { monthRange } from './accounts-helpers';
import gmailSettlementService from './gmail-settlement.service';
import { shiftMonth } from './monthly-pack.service';
import { BillLine, ProviderCode, validateProviderInvoice } from './provider-invoice.service';
import { parseDateLoose } from './spreadsheet';

const round2 = (n: number) => Math.round(n * 100) / 100;

const MONTH_MAP: Record<string, string> = {
  jan: '01', january: '01',
  feb: '02', february: '02',
  mar: '03', march: '03',
  apr: '04', april: '04',
  may: '05',
  jun: '06', june: '06',
  jul: '07', july: '07',
  aug: '08', august: '08',
  sep: '09', sept: '09', september: '09',
  oct: '10', october: '10',
  nov: '11', november: '11',
  dec: '12', december: '12',
};

export interface ParsedProviderBill {
  provider: ProviderCode;
  period: string;
  invoiceNumber: string;
  invoiceDate: string; // YYYY-MM-DD
  taxableAmount: number;
  igst: number;
  cgst: number;
  sgst: number;
  totalAmount: number;
  note: string;
  lines?: BillLine[];
}

interface BillFile {
  fileName: string;
  buffer: Buffer;
}

export interface ProviderBillSyncResult {
  success: boolean;
  configured: boolean;
  scanned: number;
  imported: number;
  updated: number;
  skippedClosed: number;
  skippedHistorical: number;
  velocityChargesSynced?: number;
  bills: Array<{
    provider: ProviderCode;
    period: string;
    invoiceNumber: string;
    totalAmount: number;
    status: 'IMPORTED' | 'UPDATED' | 'SKIPPED_CLOSED';
  }>;
  errors: string[];
}

function toIstYmd(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Extract readable text from PDF streams (supports FlateDecode compression,
 * literal strings, kerning-spaced TJ arrays, and ToUnicode CMap hex glyphs).
 */
export function extractPdfText(buf: Buffer): string {
  const raw = buf.toString('latin1');
  const streams: string[] = [];
  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(raw)) !== null) {
    let chunk = Buffer.from(m[1], 'latin1');
    try {
      chunk = zlib.inflateSync(chunk);
    } catch {
      // Uncompressed stream; inspect as-is
    }
    const txt = chunk.toString('latin1');
    if (txt.includes('beginbfchar') || txt.includes('beginbfrange') || txt.includes('BT')) {
      streams.push(txt);
    }
  }

  const cmap = new Map<string, string>();
  for (const s of streams) {
    let bm: RegExpExecArray | null;
    const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
    while ((bm = bfchar.exec(s)) !== null) {
      const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
      let pm: RegExpExecArray | null;
      while ((pm = pairRe.exec(bm[1])) !== null) {
        let str = '';
        for (let i = 0; i < pm[2].length; i += 4) {
          str += String.fromCharCode(parseInt(pm[2].slice(i, i + 4), 16));
        }
        cmap.set(pm[1].toUpperCase(), str);
      }
    }
    const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
    while ((bm = bfrange.exec(s)) !== null) {
      const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
      let rm: RegExpExecArray | null;
      while ((rm = rangeRe.exec(bm[1])) !== null) {
        const start = parseInt(rm[1], 16);
        const end = parseInt(rm[2], 16);
        const pad = rm[1].length;
        let dst = parseInt(rm[3], 16);
        for (let c = start; c <= end; c++, dst++) {
          cmap.set(c.toString(16).toUpperCase().padStart(pad, '0'), String.fromCharCode(dst));
        }
      }
    }
  }

  const decodeHex = (hex: string): string => {
    if (!cmap.size) return '';
    let out = '';
    const step = cmap.has(hex.slice(0, 4).toUpperCase()) ? 4 : 2;
    for (let i = 0; i < hex.length; i += step) {
      out += cmap.get(hex.slice(i, i + step).toUpperCase()) ?? '';
    }
    return out;
  };

  const decoded: string[] = [];
  for (const s of streams) {
    if (!s.includes('BT')) continue;
    const tokenRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|')|<([0-9a-fA-F]+)>\s*(?:Tj|')|\[([\s\S]*?)\]\s*TJ/g;
    let tm: RegExpExecArray | null;
    const lineTokens: string[] = [];
    while ((tm = tokenRe.exec(s)) !== null) {
      if (tm[1] !== undefined) {
        const clean = tm[1].replace(/\\([()\\])/g, '$1').replace(/[^\x20-\x7E]/g, '').trim();
        if (clean) lineTokens.push(clean);
      } else if (tm[2] !== undefined) {
        const out = decodeHex(tm[2]).trim();
        if (out) lineTokens.push(out);
      } else if (tm[3] !== undefined) {
        const innerRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)|<([0-9a-fA-F]+)>|(-?\d+(?:\.\d+)?)/g;
        let im: RegExpExecArray | null;
        let piece = '';
        while ((im = innerRe.exec(tm[3])) !== null) {
          if (im[1] !== undefined) piece += im[1].replace(/\\([()\\])/g, '$1').replace(/[^\x20-\x7E]/g, '');
          else if (im[2] !== undefined) piece += decodeHex(im[2]);
          else if (im[3] !== undefined && Number(im[3]) < -120) piece += ' ';
        }
        if (piece.trim()) lineTokens.push(piece.trim());
      }
    }
    if (lineTokens.length) decoded.push(lineTokens.join(' '));
  }
  return decoded.join('\n').replace(/[^\x20-\x7E\n]/g, ' ');
}

/** Parse Easebuzz's monthly "GST Invoice - <Month>-<Year>" PDF attachment into a ProviderInvoice payload. */
export function parseEasebuzzGstInvoicePdf(
  pdfBuffer: Buffer,
  emailMeta: { subject?: string } = {}
): ParsedProviderBill {
  const txt = extractPdfText(pdfBuffer);
  const invMatch = txt.match(/INVOICE NO\.?\s*:\s*([A-Z0-9/-]+)/i);
  const dateMatch = txt.match(/DATE\s*:\s*([A-Za-z]+\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}[-/][A-Za-z0-9]{2,4}[-/]\d{4})/i);
  if (!invMatch || !dateMatch) {
    throw new Error(`Could not extract Easebuzz invoice number/date (${emailMeta.subject || 'PDF'}).`);
  }

  const normalizedDateStr = dateMatch[1].replace(/\./g, '');
  const parsedDate = parseDateLoose(normalizedDateStr);
  if (!parsedDate) {
    throw new Error(`Unrecognized Easebuzz invoice date "${dateMatch[1]}" on ${invMatch[1]}.`);
  }
  const invoiceDate = toIstYmd(parsedDate);

  let period = invoiceDate.slice(0, 7);
  const subjPeriodMatch = (emailMeta.subject || '').match(/([A-Za-z]+)[\s-]+(20\d{2})/);
  if (subjPeriodMatch && MONTH_MAP[subjPeriodMatch[1].toLowerCase()]) {
    period = `${subjPeriodMatch[2]}-${MONTH_MAP[subjPeriodMatch[1].toLowerCase()]}`;
  }

  const summaryBlock =
    txt.match(/Invoice Summary[\s\S]*?Invoice Amount\s+([\s\S]*?)Invoiced Amount/i)?.[1] || '';
  const nums = (summaryBlock.replace(/,/g, '').match(/\d+(?:\.\d+)?/g) || []).map(Number);

  // Invoice Summary table has 6 numbers: [Base, IGST, CGST, SGST, TaxTotal, InvoiceTotal]
  if (nums.length < 6) {
    throw new Error(`Could not extract summary totals from Easebuzz GST Invoice ${invMatch[1]}.`);
  }
  const [taxableAmount, igst, cgst, sgst, , totalAmount] = nums;

  return {
    provider: 'EASEBUZZ',
    period,
    invoiceNumber: invMatch[1].trim(),
    invoiceDate,
    taxableAmount: round2(taxableAmount),
    igst: round2(igst),
    cgst: round2(cgst),
    sgst: round2(sgst),
    totalAmount: round2(totalAmount),
    note: 'Fetched automatically from Easebuzz GST Invoice PDF (Gmail API)',
  };
}

/** Parse PhonePe's monthly processing-fee tax invoice PDF. */
export function parsePhonePeInvoicePdf(pdfBuffer: Buffer): ParsedProviderBill {
  const txt = extractPdfText(pdfBuffer).replace(/\s+/g, ' ');
  const invoiceNumber = txt.match(/Invoice No\s*:\s*([A-Z0-9/-]+)/i)?.[1];
  const day = txt.match(/Invoice Date\s*:\s*(\d{2})-(\d{2})-(20\d{2})/i);
  const month = txt.match(/MONTH\s*:\s*([A-Za-z]+),?\s*(20\d{2})/i);
  if (!invoiceNumber || !day) throw new Error('Could not read the invoice number and date from this PhonePe PDF.');
  const invoiceDate = `${day[3]}-${day[2]}-${day[1]}`;
  const period = month && MONTH_MAP[month[1].toLowerCase()] ? `${month[2]}-${MONTH_MAP[month[1].toLowerCase()]}` : invoiceDate.slice(0, 7);

  // One row per SAC: discount, taxable value, then rate + amount for IGST, CGST and SGST.
  const rows = [...txt.matchAll(/\b99\d{4}\s+\S+\s+([\d,]+\.\d{2})\s+[\d.]+\s+([\d,]+\.\d{2})\s+[\d.]+\s+([\d,]+\.\d{2})\s+[\d.]+\s+([\d,]+\.\d{2})/g)];
  const total = txt.match(/Rs\.?\s*([\d,]+(?:\.\d+)?)\s*\/-/)?.[1];
  if (!rows.length || !total) throw new Error(`Could not read the amounts on PhonePe invoice ${invoiceNumber}.`);
  const add = (i: number) => round2(rows.reduce((sum, r) => sum + Number(r[i].replace(/,/g, '')), 0));

  return {
    provider: 'PHONEPE', period, invoiceNumber, invoiceDate,
    taxableAmount: add(1), igst: add(2), cgst: add(3), sgst: add(4), totalAmount: Number(total.replace(/,/g, '')),
    note: 'Read from the uploaded PhonePe invoice PDF',
  };
}

/** Parse Velocity's monthly GST tax invoice PDF (White Wizard Technologies Pvt. Ltd.). */
export function parseVelocityInvoicePdf(pdfBuffer: Buffer): ParsedProviderBill {
  const txt = extractPdfText(pdfBuffer).replace(/\s+/g, ' ');
  const invNo = txt.match(/Invoice No\.?\s*:\s*([A-Z0-9/-]+)/i)?.[1]?.trim();
  const dateRaw = txt.match(/Invoice Date\s*:\s*(\d{1,2}[-/][A-Za-z0-9]{2,9}[-/]20\d{2})/i)?.[1];
  if (!invNo || !dateRaw) {
    throw new Error('Could not read the invoice number and date from this Velocity PDF.');
  }
  const parsedDate = parseDateLoose(dateRaw);
  if (!parsedDate) throw new Error(`Unrecognized Velocity invoice date "${dateRaw}" on ${invNo}.`);
  const invoiceDate = toIstYmd(parsedDate);

  const periodMatch = txt.match(/Invoice Period\s*:\s*(\d{1,2})[-/](\d{1,2})[-/](20\d{2})\s+to\s+(\d{1,2})[-/](\d{1,2})[-/](20\d{2})/i);
  const day = Number(invoiceDate.slice(8, 10));
  const period = periodMatch
    ? `${periodMatch[3]}-${periodMatch[2].padStart(2, '0')}`
    : day <= 10 ? shiftMonth(invoiceDate.slice(0, 7), -1) : invoiceDate.slice(0, 7);

  const numAfter = (re: RegExp): number | null => {
    const m = txt.match(re)?.[1];
    return m ? round2(Number(m.replace(/,/g, ''))) : null;
  };
  const taxableAmount = numAfter(/Velocity Freight Charges\s*(?:Rs\.?|INR)?\s*([\d,]+\.\d{2})/i)
    ?? numAfter(/\b996812\s+.*?([\d,]+\.\d{2})/i);
  const igst = numAfter(/IGST\s*(?:\(?\d+(?:\.\d+)?%\)?)?\s*(?:Rs\.?|INR)?\s*([\d,]+\.\d{2})/i) ?? 0;
  const cgst = numAfter(/CGST\s*(?:\(?\d+(?:\.\d+)?%\)?)?\s*(?:Rs\.?|INR)?\s*([\d,]+\.\d{2})/i) ?? 0;
  const sgst = numAfter(/SGST\s*(?:\(?\d+(?:\.\d+)?%\)?)?\s*(?:Rs\.?|INR)?\s*([\d,]+\.\d{2})/i) ?? 0;
  const totalAmount = numAfter(/Grand Total Value\s*(?:Rs\.?|INR)?\s*([\d,]+\.\d{2})/i);
  if (taxableAmount === null || totalAmount === null) {
    throw new Error(`Could not read the amounts on Velocity invoice ${invNo}.`);
  }

  return {
    provider: 'VELOCITY',
    period,
    invoiceNumber: invNo,
    invoiceDate,
    taxableAmount,
    igst,
    cgst,
    sgst,
    totalAmount,
    note: 'Read from the Velocity tax invoice PDF',
  };
}

/** Extract a Velocity invoice number like SF/0127/2486 from an itemised_bill filename. */
export function extractVelocityInvoiceNumberFromFileName(fileName: string): string | null {
  const base = fileName.replace(/\.[^.]+$/, '');
  const sf = base.match(/\b([A-Z]{2,4})[_/-](\d{4})[_/-](\d+)\b/i);
  if (sf) return `${sf[1].toUpperCase()}/${sf[2]}/${sf[3]}`;
  const stripped = base.replace(/^itemi[sz]ed[_ -]*bill[_ -]*/i, '').trim();
  return stripped ? stripped.replace(/_/g, '/') : null;
}

/** Parse Velocity invoice email + itemised_bill_*.xlsx (and optional tax invoice PDF) into a ProviderInvoice payload. */
export async function parseVelocityInvoiceEmailAndXlsx(params: {
  subject?: string;
  emailBody: string;
  xlsxBuffer?: Buffer | null;
  pdfBuffer?: Buffer | null;
  resolvePeriodForAwbs?: (awbs: string[]) => Promise<string | null>;
  sellerStateCode?: string;
  velocityStateCode?: string;
}): Promise<ParsedProviderBill & { awbs: string[] }> {
  const { subject = '', emailBody } = params;
  let pdfBill: ParsedProviderBill | null = null;
  if (params.pdfBuffer) {
    try {
      pdfBill = parseVelocityInvoicePdf(params.pdfBuffer);
    } catch {
      pdfBill = null;
    }
  }
  const invNo =
    pdfBill?.invoiceNumber ||
    subject.match(/#([A-Z0-9/-]+)/i)?.[1] ||
    emailBody.match(/Invoice Number\s+([A-Z0-9/-]+)/i)?.[1];
  const dateRaw = emailBody.match(/Invoice Date\s+(\d{4}-\d{2}-\d{2}|\d{1,2}[-/][A-Za-z0-9]{2,9}[-/]\d{4})/i)?.[1];
  const amountRaw = emailBody.match(/Invoice Amount\s*(?:₹|INR|Rs\.?)?\s*([0-9,]+(?:\.\d+)?)/i)?.[1];

  if (!invNo || (!dateRaw && !pdfBill)) {
    throw new Error(`Could not extract Velocity invoice number/date from "${subject}".`);
  }
  let invoiceDate: string;
  if (pdfBill) {
    invoiceDate = pdfBill.invoiceDate;
  } else {
    const parsedDate = parseDateLoose(dateRaw!);
    if (!parsedDate) {
      throw new Error(`Unrecognized Velocity invoice date "${dateRaw}" on ${invNo}.`);
    }
    invoiceDate = toIstYmd(parsedDate);
  }
  const emailAmount = pdfBill?.totalAmount ?? (amountRaw ? round2(Number(amountRaw.replace(/,/g, ''))) : null);

  let taxableAmount = 0;
  let totalGst = 0;
  let totalAmount = 0;
  const awbs: string[] = [];
  const lines: BillLine[] = [];
  const vasMonths: string[] = [];
  const sheetNotes: string[] = [];

  if (params.xlsxBuffer) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(params.xlsxBuffer as any);

    const readSheetRows = (ws: ExcelJS.Worksheet) => {
      const headers: string[] = [];
      for (let c = 1; c <= ws.columnCount; c++) {
        headers.push(String(ws.getRow(1).getCell(c).value || '').trim());
      }
      const out: Record<string, any>[] = [];
      for (let r = 2; r <= ws.rowCount; r++) {
        const rec: Record<string, any> = {};
        let nonEmpty = false;
        for (let c = 1; c <= ws.columnCount; c++) {
          const val = ws.getRow(r).getCell(c).value;
          if (val !== null && val !== undefined && val !== '') nonEmpty = true;
          rec[headers[c - 1]] = val;
        }
        if (nonEmpty) out.push(rec);
      }
      return out;
    };

    const shipSheet = wb.getWorksheet('Shipping Charges');
    if (shipSheet) {
      let sGst = 0;
      let sTotal = 0;
      for (const r of readSheetRows(shipSheet)) {
        const awb = String(r['AWB Code'] || r['AWB'] || '').trim();
        if (awb) awbs.push(awb);
        const gst = Number(r['GST'] || 0) || 0;
        const total = Number(r['Billing Amount (Inclusive GST)'] || 0) || 0;
        sGst += gst;
        sTotal += total;
        if (!total && !gst) continue; // cancelled parcels are listed at zero
        const ref = String(r['Order ID'] || '').trim();
        const kind: BillLine['kind'] = /^return/i.test(String(r['Awb Status'] || ''))
          ? 'Reverse'
          : Number(r['RTO Charges'] || 0)
            ? 'RTO'
            : /-EX-FWD/i.test(ref) ? 'Exchange' : 'Forward';
        lines.push({ awb, ref, kind, total: round2(total), gst: round2(gst), previous: round2(Number(r['Billing Amount In Previous Invoice (Inclusive GST)'] || 0) || 0) });
      }
      if (sTotal !== 0 || sGst !== 0) {
        taxableAmount += sTotal - sGst;
        totalGst += sGst;
        totalAmount += sTotal;
        sheetNotes.push(`Shipping ₹${round2(sTotal).toFixed(2)}`);
      }
    }

    const vasSheet = wb.getWorksheet('VAS Charges');
    if (vasSheet) {
      let vTaxable = 0;
      let vGst = 0;
      let vTotal = 0;
      for (const r of readSheetRows(vasSheet)) {
        vTaxable += Number(r['Amount (Exclusive GST)'] || 0) || 0;
        vGst += Number(r['GST'] || 0) || 0;
        vTotal += Number(r['Total Amount (Inclusive GST)'] || 0) || 0;
        const amount = Number(r['Total Amount (Inclusive GST)'] || 0) || 0;
        if (amount) lines.push({ awb: String(r['AWB Code'] || r['AWB'] || '').trim(), ref: '', kind: 'Other', total: round2(amount), gst: round2(Number(r['GST'] || 0) || 0) });
        const dt = r['Transaction Date'] ? parseDateLoose(String(r['Transaction Date'])) : null;
        if (dt) vasMonths.push(toIstYmd(dt).slice(0, 7));
      }
      if (vTotal !== 0 || vGst !== 0) {
        taxableAmount += vTaxable;
        totalGst += vGst;
        totalAmount += vTotal;
        sheetNotes.push(`VAS ₹${round2(vTotal).toFixed(2)}`);
      }
    }

    for (const [sheetName, colCandidates] of [
      ['Platform Fee', ['Platform Fee (Inclusive of GST)', 'Total Amount', 'Amount']],
      ['Early COD', ['COD Charges', 'Total Amount', 'Amount']],
    ] as const) {
      const extra = wb.getWorksheet(sheetName);
      if (!extra) continue;
      let extraTotal = 0;
      let extraGst = 0;
      for (const r of readSheetRows(extra)) {
        const tot = Number(colCandidates.map((k) => r[k]).find((v) => v !== undefined && v !== '') || 0) || 0;
        const explicitGst = r['GST'] !== undefined && r['GST'] !== '' ? Number(r['GST']) || 0 : null;
        const gst = explicitGst !== null ? explicitGst : tot - tot / 1.18;
        extraTotal += tot;
        extraGst += gst;
        if (tot) lines.push({ awb: '', ref: '', kind: 'Other', total: round2(tot), gst: round2(gst) });
      }
      if (extraTotal !== 0) {
        taxableAmount += extraTotal - extraGst;
        totalGst += extraGst;
        totalAmount += extraTotal;
        sheetNotes.push(`${sheetName} ₹${round2(extraTotal).toFixed(2)}`);
      }
    }

    taxableAmount = round2(taxableAmount);
    totalGst = round2(totalGst);
    totalAmount = round2(totalAmount);

    if (emailAmount !== null && Math.abs(totalAmount - emailAmount) > 1.0) {
      throw new Error(
        `Velocity invoice ${invNo}: itemised XLSX total ₹${totalAmount} differs from email ₹${emailAmount}.`
      );
    }
  } else if (emailAmount !== null) {
    // Fallback when XLSX is missing: 18% GST inclusive split
    totalAmount = emailAmount;
    taxableAmount = round2(emailAmount / 1.18);
    totalGst = round2(emailAmount - taxableAmount);
    sheetNotes.push('18% GST split from email total');
  } else {
    throw new Error(`Velocity invoice ${invNo} has neither itemised XLSX nor email amount.`);
  }

  // Use PDF tax summary when available; otherwise reconcile <=₹1 paise rounding drift between XLSX lines and email total.
  const finalTotal = emailAmount ?? totalAmount;
  let igst: number;
  let cgst: number;
  let sgst: number;
  if (pdfBill) {
    taxableAmount = pdfBill.taxableAmount;
    igst = pdfBill.igst;
    cgst = pdfBill.cgst;
    sgst = pdfBill.sgst;
  } else {
    if (Math.abs(taxableAmount + totalGst - finalTotal) > 0.01 && Math.abs(taxableAmount + totalGst - finalTotal) <= 1.0) {
      taxableAmount = round2(finalTotal - totalGst);
    }
    // White Wizard Technologies Pvt Ltd GSTIN state is Karnataka (29); Youthnic is Gujarat (24) -> IGST
    const sellerState = (params.sellerStateCode || config.company?.gstin || '24').slice(0, 2);
    const vendorState = (params.velocityStateCode || '29').slice(0, 2);
    const isInterState = sellerState !== vendorState;
    igst = isInterState ? totalGst : 0;
    cgst = isInterState ? 0 : round2(totalGst / 2);
    sgst = isInterState ? 0 : round2(totalGst - cgst);
  }

  // Determine service month: PDF Invoice Period -> resolved AWB manifest dates -> VAS dates -> early-month previous month -> invoice month
  let period: string | null = pdfBill?.period || null;
  if (!period && params.resolvePeriodForAwbs && awbs.length > 0) {
    period = await params.resolvePeriodForAwbs([...new Set(awbs)]);
  }
  if (!period && vasMonths.length > 0) {
    const counts = new Map<string, number>();
    for (const m of vasMonths) counts.set(m, (counts.get(m) || 0) + 1);
    period = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  if (!period) {
    const day = Number(invoiceDate.slice(8, 10));
    period = day <= 10 ? shiftMonth(invoiceDate.slice(0, 7), -1) : invoiceDate.slice(0, 7);
  }

  return {
    provider: 'VELOCITY',
    period,
    invoiceNumber: invNo.trim(),
    invoiceDate,
    taxableAmount,
    igst,
    cgst,
    sgst,
    totalAmount: finalTotal,
    note: `Fetched automatically from Velocity Gmail (${sheetNotes.join(', ') || 'email'})`,
    lines,
    awbs: [...new Set(awbs)],
  };
}

function extractBodyText(payload: any): string {
  const parts: string[] = [];
  const walk = (p: any) => {
    if (!p) return;
    if ((p.mimeType === 'text/plain' || p.mimeType === 'text/html') && p.body?.data) {
      parts.push(Buffer.from(p.body.data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    }
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  return parts
    .join('\n')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#8377;|&#x20b9;/gi, '₹')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectAttachments(part: any): Array<{ filename: string; attachmentId: string }> {
  const out: Array<{ filename: string; attachmentId: string }> = [];
  if (part?.filename && part?.body?.attachmentId) {
    out.push({ filename: part.filename, attachmentId: part.body.attachmentId });
  }
  if (Array.isArray(part?.parts)) {
    for (const sub of part.parts) out.push(...collectAttachments(sub));
  }
  return out;
}

async function resolveServicePeriodFromDbAwbs(awbs: string[]): Promise<string | null> {
  if (!awbs.length) return null;
  const shipments = await prisma.shipment.findMany({
    where: { waybillNumber: { in: awbs.slice(0, 2000) } },
    select: { omsManifestedAt: true, createdAt: true },
  });
  if (!shipments.length) return null;
  const counts = new Map<string, number>();
  for (const s of shipments) {
    const dt = s.omsManifestedAt || s.createdAt;
    if (!dt) continue;
    const m = toIstYmd(dt).slice(0, 7);
    counts.set(m, (counts.get(m) || 0) + 1);
  }
  if (!counts.size) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

const CONTENT_TYPES = { pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } as const;

/** Keep the provider's own file in private Firebase Storage. Named by content, so a re-fetch overwrites itself. */
async function storeBillFile(parsed: ParsedProviderBill, file: BillFile) {
  const ext = /\.xlsx$/i.test(file.fileName) ? 'xlsx' : 'pdf';
  const hash = createHash('sha256').update(file.buffer).digest('hex').slice(0, 32);
  const path = `bills/${parsed.provider.toLowerCase()}/${parsed.period}/${hash}.${ext}`;
  await firebaseService.uploadPrivateBuffer(path, file.buffer, CONTENT_TYPES[ext]);
  return { path, fileName: file.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120), contentType: CONTENT_TYPES[ext] };
}

async function saveSyncedBill(
  parsed: ParsedProviderBill,
  result: ProviderBillSyncResult,
  files: BillFile[] = [],
  createdBy = 'gmail-bill-sync',
  mergeDocuments = false
): Promise<void> {
  const validated = validateProviderInvoice(parsed);
  const closed = await prisma.monthlyClosingSnapshot.findUnique({ where: { period: validated.period } });
  if (closed?.status === 'CLOSED') {
    result.skippedClosed++;
    result.bills.push({
      provider: validated.provider as ProviderCode,
      period: validated.period,
      invoiceNumber: validated.invoiceNumber,
      totalAmount: Number(validated.totalAmount),
      status: 'SKIPPED_CLOSED',
    });
    return;
  }

  const existing = await prisma.providerInvoice.findUnique({
    where: { provider_invoiceNumber: { provider: validated.provider, invoiceNumber: validated.invoiceNumber } },
  });
  const documents: Array<{ path: string; fileName: string; contentType: string }> = [];
  for (const file of files) {
    try {
      documents.push(await storeBillFile(parsed, file));
    } catch (err: any) {
      // The bill still counts; only its copy is missing.
      result.errors.push(`${parsed.provider} ${parsed.invoiceNumber}: ${file.fileName} was not stored in Firebase (${err.message})`);
    }
  }
  let finalDocuments: typeof documents | undefined;
  if (documents.length && (documents.length === files.length || !existing?.documents)) {
    if (mergeDocuments && Array.isArray(existing?.documents)) {
      const prior = (existing.documents as typeof documents).filter(
        (d) => !documents.some((n) => n.path === d.path || n.fileName === d.fileName)
      );
      finalDocuments = [...prior, ...documents];
    } else {
      finalDocuments = documents;
    }
  }
  const data = {
    ...validated,
    ...(parsed.lines?.length ? { lines: parsed.lines as unknown as Prisma.InputJsonValue } : {}),
    // A copy that failed on a re-fetch must not drop a file stored earlier.
    ...(finalDocuments ? { documents: finalDocuments } : {}),
  };
  await prisma.providerInvoice.upsert({
    where: { provider_invoiceNumber: { provider: validated.provider, invoiceNumber: validated.invoiceNumber } },
    create: { ...data, createdBy },
    update: data,
  });

  if (existing) result.updated++;
  else result.imported++;
  result.bills.push({
    provider: validated.provider as ProviderCode,
    period: validated.period,
    invoiceNumber: validated.invoiceNumber,
    totalAmount: Number(validated.totalAmount),
    status: existing ? 'UPDATED' : 'IMPORTED',
  });
}

/**
 * Scan Gmail via API for Easebuzz & Velocity monthly tax invoices and upsert them into ProviderInvoice.
 * Optionally re-syncs Velocity shipping charges via Shazam API so shipment debits/credits stay current.
 */
export async function syncProviderBillsFromGmail(options: {
  period?: string;
  maxMessages?: number;
  syncVelocityApiCharges?: boolean;
} = {}): Promise<ProviderBillSyncResult> {
  if (!gmailSettlementService.isConfigured()) {
    return {
      success: false,
      configured: false,
      scanned: 0,
      imported: 0,
      updated: 0,
      skippedClosed: 0,
      skippedHistorical: 0,
      bills: [],
      errors: ['Gmail API credentials are not configured (GMAIL_CLIENT_ID / GMAIL_REFRESH_TOKEN).'],
    };
  }

  if (options.period) monthRange(options.period); // validate YYYY-MM

  const startDate = config.gmail.startDate ? new Date(config.gmail.startDate) : new Date('2026-09-24');
  // Operational live accounts start at the full month following a late-month launch (e.g. 2026-09-24 -> 2026-10)
  const startMonth = toIstYmd(startDate).slice(0, 7);
  const minAutoPeriod = Number(toIstYmd(startDate).slice(8, 10)) >= 15 ? shiftMonth(startMonth, 1) : startMonth;

  const result: ProviderBillSyncResult = {
    success: true,
    configured: true,
    scanned: 0,
    imported: 0,
    updated: 0,
    skippedClosed: 0,
    skippedHistorical: 0,
    bills: [],
    errors: [],
  };

  const token = await gmailSettlementService.getAccessToken();
  const userEmail = config.gmail.userEmail || 'me';
  const client: AxiosInstance = axios.create({
    baseURL: 'https://gmail.googleapis.com/gmail/v1/users',
    headers: { Authorization: `Bearer ${token}` },
    timeout: 30000,
  });

  const maxPerProvider = options.maxMessages || 12;
  const collectedVelocityAwbs = new Set<string>();

  const queries: Array<{ provider: 'EASEBUZZ' | 'VELOCITY'; q: string }> = [
    // in:anywhere so an invoice mail someone binned is still picked up.
    { provider: 'EASEBUZZ', q: 'from:info@easebuzz.com "GST Invoice" has:attachment in:anywhere -in:spam' },
    { provider: 'VELOCITY', q: 'from:velocity.in ("New Invoice" OR "itemised_bill") has:attachment in:anywhere -in:spam' },
  ];

  for (const { provider, q } of queries) {
    try {
      const listRes = await client.get(`/${userEmail}/messages`, { params: { q, maxResults: maxPerProvider } });
      const msgs: Array<{ id: string }> = listRes.data?.messages || [];

      for (const m of msgs) {
        result.scanned++;
        try {
          const msgRes = await client.get(`/${userEmail}/messages/${m.id}`, { params: { format: 'full' } });
          const payload = msgRes.data?.payload;
          const headers: Array<{ name: string; value: string }> = payload?.headers || [];
          const subject = headers.find((h) => h.name.toLowerCase() === 'subject')?.value || '';
          const atts = collectAttachments(payload);

          const fetchAttachmentBuffer = async (attachmentId: string): Promise<Buffer> => {
            const attRes = await client.get(`/${userEmail}/messages/${m.id}/attachments/${attachmentId}`);
            const raw = String(attRes.data?.data || '');
            return Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
          };

          let parsed: ParsedProviderBill;
          const files: BillFile[] = [];
          const download = async (att: { filename: string; attachmentId: string }) => {
            const buffer = await fetchAttachmentBuffer(att.attachmentId);
            files.push({ fileName: att.filename, buffer });
            return buffer;
          };
          if (provider === 'EASEBUZZ') {
            const pdfAtt = atts.find((a) => /\.pdf$/i.test(a.filename));
            if (!pdfAtt) continue;
            parsed = parseEasebuzzGstInvoicePdf(await download(pdfAtt), { subject });
          } else {
            const xlsxAtt = atts.find((a) => /\.xlsx$/i.test(a.filename));
            const xlsxBuf = xlsxAtt ? await download(xlsxAtt) : null;
            const pdfAtt = atts.find((a) => /\.pdf$/i.test(a.filename));
            const pdfBuf = pdfAtt ? await download(pdfAtt) : null;
            const body = extractBodyText(payload);
            const vParsed = await parseVelocityInvoiceEmailAndXlsx({
              subject,
              emailBody: body,
              xlsxBuffer: xlsxBuf,
              pdfBuffer: pdfBuf,
              resolvePeriodForAwbs: resolveServicePeriodFromDbAwbs,
            });
            vParsed.awbs.forEach((a) => collectedVelocityAwbs.add(a));
            parsed = vParsed;
          }

          if (options.period && parsed.period !== options.period) continue;
          if (!options.period && parsed.period < minAutoPeriod) {
            result.skippedHistorical++;
            continue;
          }

          await saveSyncedBill(parsed, result, files);
        } catch (msgErr: any) {
          result.errors.push(`${provider} message ${m.id}: ${msgErr.message}`);
          logger.warn('Failed parsing provider invoice email', { provider, messageId: m.id, error: msgErr.message });
        }
      }
    } catch (qErr: any) {
      result.errors.push(`${provider} query failed: ${qErr.response?.data?.error?.message || qErr.message}`);
    }
  }

  if (options.syncVelocityApiCharges && config.velocity.apiToken) {
    try {
      const { velocityFinancialSyncService } = await import('../velocity/velocity-financial-sync.service');
      const syncRes = await velocityFinancialSyncService.syncVelocityFinancials(
        collectedVelocityAwbs.size > 0
          ? { awbs: Array.from(collectedVelocityAwbs) }
          : { lookbackDays: 45, forceAll: true }
      );
      result.velocityChargesSynced = syncRes.chargesAudited;
    } catch (velErr: any) {
      result.errors.push(`Velocity API charge sync: ${velErr.message}`);
      logger.warn('Velocity charge sync during provider bill sync failed', { error: velErr.message });
    }
  }

  if (result.errors.length > 0 && result.imported === 0 && result.updated === 0 && result.bills.length === 0) {
    result.success = false;
  }
  logger.info('Completed provider bills sync from Gmail/API', {
    scanned: result.scanned,
    imported: result.imported,
    updated: result.updated,
    skippedClosed: result.skippedClosed,
    velocityChargesSynced: result.velocityChargesSynced,
  });
  return result;
}

/** Read a PhonePe, Easebuzz, or Velocity invoice PDF (or Velocity itemised .xlsx), store it and record the bill. */
export async function importUploadedBill(fileName: string, buffer: Buffer, createdBy?: string, fallbackPeriod?: string) {
  const isPdf = buffer.subarray(0, 5).equals(Buffer.from('%PDF-'));
  const isXlsx = buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && /\.xlsx$/i.test(fileName);
  if (!isPdf && !isXlsx) throw new Error('Upload a PDF invoice or a Velocity itemised_bill .xlsx file.');

  let parsed: ParsedProviderBill;
  if (isPdf) {
    const text = extractPdfText(buffer);
    if (/PhonePe/i.test(text)) parsed = parsePhonePeInvoicePdf(buffer);
    else if (/Easebuzz/i.test(text)) parsed = parseEasebuzzGstInvoicePdf(buffer, { subject: fileName });
    else if (/White Wizard|Velocity/i.test(text)) parsed = parseVelocityInvoicePdf(buffer);
    else throw new Error('Only PhonePe, Easebuzz and Velocity invoice PDFs can be read. Enter other bills with the form.');
  } else {
    const invNo = extractVelocityInvoiceNumberFromFileName(fileName);
    if (!invNo) throw new Error('Could not read the Velocity invoice number from this Excel filename (expected e.g. itemised_bill_SF_0127_2486.xlsx).');
    const existing = await prisma.providerInvoice.findUnique({
      where: { provider_invoiceNumber: { provider: 'VELOCITY', invoiceNumber: invNo } },
    });
    const fallbackDate = existing
      ? toIstYmd(existing.invoiceDate)
      : fallbackPeriod
        ? `${shiftMonth(fallbackPeriod, 1)}-01`
        : toIstYmd(new Date());
    const vParsed = await parseVelocityInvoiceEmailAndXlsx({
      subject: `#${invNo}`,
      emailBody: `Invoice Number ${invNo} Invoice Date ${fallbackDate}`,
      xlsxBuffer: buffer,
      resolvePeriodForAwbs: async (awbs) => existing?.period || (await resolveServicePeriodFromDbAwbs(awbs)) || fallbackPeriod || null,
    });
    parsed = existing
      ? {
          ...vParsed,
          period: existing.period,
          invoiceDate: toIstYmd(existing.invoiceDate),
          // Keep exact PDF/entered tax summary when within ₹1 of XLSX lines, while attaching all parcel lines.
          ...(Math.abs(Number(existing.totalAmount) - vParsed.totalAmount) <= 1.0
            ? {
                taxableAmount: Number(existing.taxableAmount),
                igst: Number(existing.igst),
                cgst: Number(existing.cgst),
                sgst: Number(existing.sgst),
                totalAmount: Number(existing.totalAmount),
              }
            : {}),
          note: `Uploaded Velocity itemised Excel (${vParsed.lines?.length || 0} parcel lines)`,
        }
      : { ...vParsed, note: `Uploaded Velocity itemised Excel (${vParsed.lines?.length || 0} parcel lines)` };
  }

  const result: ProviderBillSyncResult = {
    success: true, configured: true, scanned: 1, imported: 0, updated: 0, skippedClosed: 0, skippedHistorical: 0, bills: [], errors: [],
  };
  await saveSyncedBill(parsed, result, [{ fileName, buffer }], createdBy, true);
  if (result.skippedClosed) throw new Error(`Accounting period ${parsed.period} is closed`);
  const { period, invoiceNumber, totalAmount, provider } = parsed;
  return { provider, period, invoiceNumber, totalAmount, linesCount: parsed.lines?.length || 0, warning: result.errors[0] || null };
}
