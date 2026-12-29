/**
 * Reading uploaded reports: quoted CSV, title rows above the header, Indian
 * dates, rupee amounts, and real .xlsx files.
 */
import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  gridToSheet,
  normalizeHeader,
  parseAmount,
  parseDateLoose,
  parseDelimited,
  pickColumn,
  readSpreadsheet,
} from '../src/modules/accounts/spreadsheet';

describe('parseDelimited', () => {
  it('keeps commas inside quoted fields and unescapes doubled quotes', () => {
    const rows = parseDelimited('AWB,Amount,Address\r\n"301008",\"1,299.00\","Flat 4C, ""Lake View"""\r\n');
    expect(rows).toEqual([
      ['AWB', 'Amount', 'Address'],
      ['301008', '1,299.00', 'Flat 4C, "Lake View"'],
    ]);
  });

  it('detects tab and semicolon delimiters and strips a BOM', () => {
    expect(parseDelimited('﻿a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseDelimited('a;b\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
  });
});

describe('gridToSheet', () => {
  it('finds the header below title rows', () => {
    const sheet = gridToSheet('x', [
      ['Remittance Report'],
      ['01-10-2026 to 31-10-2026'],
      ['Waybill Number', 'COD Amount', 'Order Number'],
      ['301', '799', '26YOU1'],
    ]);
    expect(sheet.headers).toEqual(['Waybill Number', 'COD Amount', 'Order Number']);
    expect(sheet.rows).toEqual([{ 'Waybill Number': '301', 'COD Amount': '799', 'Order Number': '26YOU1' }]);
  });
});

describe('column matching', () => {
  it('normalizes headers and prefers earlier patterns', () => {
    expect(normalizeHeader(' Bank_Txn-ID ')).toBe('bank txn id');
    const headers = ['COD Amount', 'Remitted Amount', 'Bank Transaction ID'];
    expect(pickColumn(headers, [/remitted amount/, /amount/])).toBe('Remitted Amount');
    expect(pickColumn(headers, [/utr/, /bank transaction id/])).toBe('Bank Transaction ID');
    expect(pickColumn(headers, [/nothing/])).toBeUndefined();
  });
});

describe('parseAmount', () => {
  it('reads rupee formats', () => {
    expect(parseAmount('₹1,299.50')).toBe(1299.5);
    expect(parseAmount('Rs. 1,299.50')).toBe(1299.5);
    expect(parseAmount('INR 450')).toBe(450);
    expect(parseAmount('82.60 Dr')).toBe(82.6);
    expect(parseAmount('(45.00)')).toBe(-45);
    expect(parseAmount('-12')).toBe(-12);
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('N/A')).toBeNull();
  });
});

describe('parseDateLoose', () => {
  it('reads day-first Indian dates as IST', () => {
    expect(parseDateLoose('08/10/2026')?.toISOString()).toBe('2026-10-07T18:30:00.000Z');
    expect(parseDateLoose('08-10-2026 14:05')?.toISOString()).toBe('2026-10-08T08:35:00.000Z');
    expect(parseDateLoose('8-Oct-2026')?.toISOString()).toBe('2026-10-07T18:30:00.000Z');
    expect(parseDateLoose('2026-10-08')?.toISOString()).toBe('2026-10-07T18:30:00.000Z');
    expect(parseDateLoose('Oct 8, 2026')?.toISOString()).toBe('2026-10-07T18:30:00.000Z');
  });

  it('keeps explicit-offset ISO timestamps and reads Excel serials', () => {
    expect(parseDateLoose('2026-10-08T10:00:00Z')?.toISOString()).toBe('2026-10-08T10:00:00.000Z');
    expect(parseDateLoose('46303')?.toISOString().slice(0, 10)).toBe('2026-10-08');
    expect(parseDateLoose('not a date')).toBeNull();
  });
});

describe('readSpreadsheet', () => {
  it('reads every sheet of an .xlsx file, numbers and dates included', async () => {
    const workbook = new ExcelJS.Workbook();
    const deductions = workbook.addWorksheet('Deductions');
    deductions.addRow(['Wallet ledger']);
    deductions.addRow(['AWB', 'Miles', 'Date & Time']);
    deductions.addRow(['30100810011111', 82.6, new Date('2026-10-02T06:00:00.000Z')]);
    workbook.addWorksheet('Empty');
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const sheets = await readSpreadsheet('ledger.xlsx', buffer);
    expect(sheets.map((s) => s.name)).toEqual(['Deductions']);
    // The cell reads 06:00; Indian reports mean 06:00 IST = 00:30 UTC.
    expect(sheets[0].rows).toEqual([
      { AWB: '30100810011111', Miles: '82.6', 'Date & Time': '2026-10-02T00:30:00.000Z' },
    ]);
  });

  it('ignores a merged title row when finding the header', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Remittance');
    sheet.addRow(['Remittance report October 2026', '', '', '']);
    sheet.mergeCells('A1:D1');
    sheet.addRow(['Waybill Number', 'COD Amount', 'Order Number', 'Bank Transaction ID']);
    sheet.addRow(['301', '799', '26YOU1', 'UTR1']);
    const sheets = await readSpreadsheet('r.xlsx', Buffer.from(await workbook.xlsx.writeBuffer()));
    expect(sheets[0].headers).toEqual(['Waybill Number', 'COD Amount', 'Order Number', 'Bank Transaction ID']);
  });

  it('reads a large ledger quickly (no per-cell column recount)', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Deductions');
    sheet.addRow(['Date & Time', 'Miles', 'AWB', 'Type', 'Description']);
    for (let i = 0; i < 5000; i++) sheet.addRow([`02-10-2026 10:00`, 82.6, `3010081${String(i).padStart(7, '0')}`, 'Debit', 'Forward']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const started = Date.now();
    const sheets = await readSpreadsheet('ledger.xlsx', buffer);
    expect(sheets[0].rows).toHaveLength(5000);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('reads a CSV upload and refuses old binary .xls', async () => {
    const sheets = await readSpreadsheet('r.csv', Buffer.from('AWB,Amount\n1,2\n'));
    expect(sheets[0].rows).toEqual([{ AWB: '1', Amount: '2' }]);
    await expect(readSpreadsheet('old.xls', Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))).rejects.toThrow(/save it as \.xlsx or \.csv/);
  });

  it('reads a .zip archive directly, extracting CSV files inside it', async () => {
    const zip = new JSZip();
    zip.file(
      'remittance_transactions_export_abc123.csv',
      'Description,Payment Mode,COD Amount,Waybill Number,Order Number\npackage,COD,719.10,30100810010975,26YOU5840\n'
    );
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });
    const sheets = await readSpreadsheet('R3359352026101200000.zip', buffer);
    expect(sheets).toHaveLength(1);
    expect(sheets[0].headers).toEqual(['Description', 'Payment Mode', 'COD Amount', 'Waybill Number', 'Order Number']);
    expect(sheets[0].rows[0]).toEqual({
      Description: 'package',
      'Payment Mode': 'COD',
      'COD Amount': '719.10',
      'Waybill Number': '30100810010975',
      'Order Number': '26YOU5840',
    });
  });

  it('reads Easebuzz / multi-section settlement CSVs with top metadata and sections', async () => {
    const csv = [
      '"PAYOUTS - PT7WVA6KEQ"',
      '"Date - 2026-11-12"',
      '"BANK DETAILS","","","TRANSACTION DETAILS"',
      '"Bank","ICICI Bank","","Total Transactions","2"',
      '"NEFT Ref. No.","YESF263166456982","","Total GST","26.14"',
      '""',
      '"SETTLED TRANSACTIONS"',
      '"#","Easebuzz Trxn ID","Merchant Trxn ID","Transaction Date","Transaction Amount","Settlement Amount"',
      '"1","E2611111A8MBE1","KWIKBTV1GPNP7802938MP","2026-11-11","1052.52","1021.47"',
      '"2","E2611111A8OLO5","KWIK4H0B91S29531715MP","2026-11-11","730.02","708.48"',
      '""',
      '"SPLIT REFUND TRANSACTIONS"',
      '"#","Refund ID","Easebuzz Trxn ID"',
    ].join('\r\n');

    const sheets = await readSpreadsheet('2026-11-12-PT7WVA6KEQ-MID-159037.csv', Buffer.from(csv, 'utf8'));
    expect(sheets).toHaveLength(1); // SETTLED TRANSACTIONS has data rows, SPLIT REFUND is empty
    expect(sheets[0].name).toBe('SETTLED TRANSACTIONS');
    expect(sheets[0].rows).toHaveLength(2);
    expect(sheets[0].rows[0]['Merchant Trxn ID']).toBe('KWIKBTV1GPNP7802938MP');
    expect(sheets[0].rows[0]['Settlement UTR']).toBe('YESF263166456982');
    expect(sheets[0].rows[0]['Payout ID']).toBe('PT7WVA6KEQ');
  });

  it('extracts Easebuzz Payout ID and NEFT UTR even on flat reports and .xlsx files without SETTLED TRANSACTIONS banner', async () => {
    const flatCsv = [
      '"PAYOUTS - PTV179J56Z"',
      '"Date - 2026-12-07"',
      '"NEFT Ref. No.","YESF263410099111"',
      '"#","Easebuzz Trxn ID","Merchant Trxn ID","Settlement Amount"',
      '"1","E261207X","KWIK120701","1079.37"',
    ].join('\r\n');

    const flatSheets = await readSpreadsheet('2026-12-07-PTV179J56Z-MID-159037.csv', Buffer.from(flatCsv, 'utf8'));
    expect(flatSheets).toHaveLength(1);
    expect(flatSheets[0].metadata?.payoutRef).toBe('PTV179J56Z');
    expect(flatSheets[0].metadata?.utr).toBe('YESF263410099111');
    expect(flatSheets[0].rows[0]['Settlement UTR']).toBe('YESF263410099111');
    expect(flatSheets[0].rows[0]['Payout ID']).toBe('PTV179J56Z');

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Payout');
    ws.addRow(['PAYOUTS - PTGN2GD6CO']);
    ws.addRow(['Date - 2026-12-07']);
    ws.addRow(['NEFT Ref. No.', 'YESF263410099222']);
    ws.addRow(['SETTLED TRANSACTIONS']);
    ws.addRow(['#', 'Easebuzz Trxn ID', 'Merchant Trxn ID', 'Settlement Amount']);
    ws.addRow(['1', 'E261207Y', 'KWIK120702', '8468.50']);
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

    const xlsxSheets = await readSpreadsheet('2026-12-07-PTGN2GD6CO.xlsx', xlsxBuf);
    expect(xlsxSheets).toHaveLength(1);
    expect(xlsxSheets[0].metadata?.payoutRef).toBe('PTGN2GD6CO');
    expect(xlsxSheets[0].rows[0]['Settlement UTR']).toBe('YESF263410099222');
    expect(xlsxSheets[0].rows[0]['Payout ID']).toBe('PTGN2GD6CO');

    // A table header starting with "Payout ID | Settlement UTR | ..." must NOT treat "Settlement UTR" as metadata payoutRef
    const flatHeaderCsv = [
      '"Payout ID","Settlement UTR","Merchant Trxn ID","Settlement Amount"',
      '"PTHEADER99","YESF99","ORD99","150.00"',
    ].join('\r\n');
    const headerOnlySheets = await readSpreadsheet('2026-12-07-PTHEADER99.csv', Buffer.from(flatHeaderCsv, 'utf8'));
    expect(headerOnlySheets[0].metadata?.payoutRef).toBeUndefined();
    expect(headerOnlySheets[0].rows[0]['Payout ID']).toBe('PTHEADER99');
  });

  it('splits multi-block Easebuzz split CSVs (GKMERCHANT + GOKWIK) without turning headers into refund rows', async () => {
    const multiBlockCsv = [
      '"PAYOUTS - SP059TRI85"',
      '"Date - 2026-12-28"',
      '""',
      '"BANK DETAILS","","","TRANSACTION DETAILS","","","PAYOUT SUMMARY",""',
      '"Bank","ICICI Bank","","Total Transactions","2","","Total Amount","1000.00"',
      '"NEFT Ref. No.","HDFCH01499592253","","Settled Transactions","2","","Refunded Amount","485.12"',
      '"Bank Label","GKMERCHANT","","Refunded Transactions","1","","Total Payable Amount","500.00"',
      '"SETTLED TRANSACTIONS"',
      '"#","Easebuzz Trxn ID","Merchant Trxn ID","Transaction Amount","Settlement Amount","Bank label"',
      '"1","E2612241DF6F1R","KWIK49OGK12O5772804MP","485.12","228.25","GKMERCHANT"',
      '"SPLIT REFUND TRANSACTIONS"',
      '"#","Refund ID","Easebuzz Trxn ID","Merchant Trxn ID","Transaction Amount","Refund Amount","Settlement Amount","Bank label"',
      '"1","ROSLSUS2RB","E2611261BBA8UA","KWIKE5V4UOBC4645932MP","485.12","485.12","485.12","GKMERCHANT"',
      '"PAYOUTS - SPJ9LLUIK8"',
      '"Date - 2026-12-28"',
      '""',
      '"BANK DETAILS","","","TRANSACTION DETAILS","","","PAYOUT SUMMARY",""',
      '"Bank","Axis Bank","","Total Transactions","1","","Total Amount","242.56"',
      '"NEFT Ref. No.","HDFCH01499592254","","Settled Transactions","1","","Total Payable Amount","242.56"',
      '"Bank Label","GOKWIK"',
      '"SETTLED TRANSACTIONS"',
      '"#","Easebuzz Trxn ID","Merchant Trxn ID","Transaction Amount","Settlement Amount","Bank label"',
      '"1","E2612241DF6F1R","KWIK49OGK12O5772804MP","485.12","242.56","GOKWIK"',
      '"SPLIT REFUND TRANSACTIONS"',
      '"#","Refund ID","Easebuzz Trxn ID","Merchant Trxn ID"',
    ].join('\r\n');

    const sheets = await readSpreadsheet('2026-12-28-PT1SYC2UZB-MID-159037.csv', Buffer.from(multiBlockCsv, 'utf8'));
    expect(sheets).toHaveLength(3);
    expect(sheets[0].metadata?.payoutRef).toBe('SP059TRI85');
    expect(sheets[0].metadata?.bankLabel).toBe('GKMERCHANT');
    expect(sheets[0].rows).toHaveLength(1);
    expect(sheets[1].name).toBe('SPLIT REFUND TRANSACTIONS');
    expect(sheets[1].rows).toHaveLength(1); // Only ROSLSUS2RB — no TRANSACTION DETAILS / Total Transactions garbage rows
    expect(sheets[1].rows[0]['Merchant Trxn ID']).toBe('KWIKE5V4UOBC4645932MP');
    expect(sheets[2].metadata?.payoutRef).toBe('SPJ9LLUIK8');
    expect(sheets[2].metadata?.utr).toBe('HDFCH01499592254');
    expect(sheets[2].metadata?.bankLabel).toBe('GOKWIK');
    expect(sheets[2].rows[0]['Settlement UTR']).toBe('HDFCH01499592254');
  });
});
