/**
 * Payments & Accounts API (mounted at /api/accounts, Firebase auth required).
 *
 *   GET  /overview?month=YYYY-MM   month totals, upload history, report status
 *   GET  /report?month=YYYY-MM     download the monthly closing report (.xlsx)
 *   POST /report/email             { month } email it to the accounts team now
 *   GET  /settings  PUT /settings  report recipients
 *   POST /import                   { kind, fileName, contentBase64, defaults? }
 *   POST /orders/:id/payment-received  { utr, amount, receivedAt, ref } manual entry
 *   POST /run                      run closing + cost estimates + gateway sync now
 *   GET  /gst-register?month=      state-wise Sales & Returns register per channel (.xlsx, Tally format)
 *   GET  /provider-bills?month=    Easebuzz/PhonePe/Velocity/Delhivery bill vs charges in our books
 *   POST /provider-bills           { provider, period, invoiceNumber, invoiceDate, taxableAmount, igst, cgst, sgst, totalAmount }
 *   POST /provider-bills/upload    { fileName, contentBase64 } PhonePe/Easebuzz invoice PDF
 *   GET  /provider-bills/:id/documents/:index   short-lived link to a stored bill file
 *   DELETE /provider-bills/:id
 *   GET  /pack?month=              monthly accounts pack (.zip of the 5 reports, same as the 12th email)
 *   GET  /pack/file?month=&file=1  one report of the pack (.xlsx), file 1-5
 *   GET  /pack/checks?month=       pack checks, warnings, roll-forward and send status
 *   POST /pack/email               { month, force? } send it (held for review when checks fail, unless force)
 */
import { randomUUID } from 'crypto';
import { Router, Response } from 'express';
import { BankReconciliationStatus } from '@prisma/client';
import prisma from '../database/prisma';
import { config } from '../config';
import logger from '../utils/logger';
import { isVelocityCourier } from '../utils/courier';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import { readSpreadsheet, parseDateLoose } from '../modules/accounts/spreadsheet';
import {
  ImportKind,
  importCarrierRemittance,
  importDelhiveryCharges,
  importDelhiveryRemittance,
  importGatewaySettlement,
  recordPaymentReceived,
} from '../modules/accounts/reconciliation.service';
import { runAccountsMaintenance } from '../modules/accounts/accounts.service';
import { estimatePendingShippingCosts } from '../modules/accounts/shipping-cost.service';
import {
  easebuzzConfigured,
  phonePeConfigured,
  syncGatewaySettlements,
} from '../modules/accounts/gateway-settlement.service';
import {
  buildReportData,
  emailMonthlyReport,
  generateDateRangeReport,
  generateMonthlyReport,
  getReportRecipients,
  getReportCcRecipients,
  getStateMonthlyAccounting,
  isRealSaleOrder,
  parseRecipients,
  monthRange,
  previousMonth,
  reportSentAt,
  setReportRecipients,
} from '../modules/accounts/accounts-report.service';
import resendService from '../modules/email/resend.service';
import gmailSettlementService, { LAST_GMAIL_SYNC_KEY } from '../modules/accounts/gmail-settlement.service';
import { correctImportUtr } from '../modules/accounts/settlement-utr.service';
import { istDateRange } from '../modules/accounts/settlement-summary';
import { financialEventService } from '../modules/accounts/financial-event.service';
import { generateGstRegister } from '../modules/accounts/gst-register.service';
import { validateProviderInvoice } from '../modules/accounts/provider-invoice.service';
import { getMonthStatement, saveOtherExpenses } from '../modules/accounts/month-statement.service';
import { importUploadedBill, syncProviderBillsFromGmail } from '../modules/accounts/provider-bill-sync.service';
import { decodeEvidence } from '../modules/accounts/account-trail.service';
import { recordAccountTrailEvent } from '../modules/accounts/account-trail.writer';
import firebaseService from '../modules/firebase/firebase.service';
import {
  buildMonthlyPackData,
  generateMonthlyPack,
  generateMonthlyPackFile,
  getProviderReconciliation,
  packHoldRecipients,
  packStatus,
  sendMonthlyPack,
} from '../modules/accounts/monthly-pack.service';
import { isPrepaidOrder } from '../modules/orders/order-tabs';
import { invalidateDashboardStatsCache } from './api-dashboard';
import { databaseId } from './request-guards';

const router = Router();
router.param('id', databaseId);

function parsePositiveInt(val: any): number | null {
  // Whole string must be digits: parseInt('12junk') would otherwise act on record 12.
  if (!/^\d+$/.test(String(val ?? '').trim())) return null;
  const n = Number(String(val).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// The file arrives base64-encoded in JSON (express.json limit 10 MB; base64
// adds a third), so 7 MB of file is the most that fits.
const MAX_UPLOAD_BYTES = 7 * 1024 * 1024;
const IMPORT_KINDS: ImportKind[] = [
  'DELHIVERY_REMITTANCE',
  'VELOCITY_REMITTANCE',
  'DELHIVERY_CHARGES',
  'PG_SETTLEMENT',
  'GOKWIK_SETTLEMENT',
  'PHONEPE_SETTLEMENT',
  'AMAZON_SHIPPING',
  'EKART_SHIPPING',
  'GENERIC_CARRIER',
];

/**
 * Resolves and validates the requested accounting month parameter in YYYY-MM format.
 * Defaults to previous calendar month if omitted or empty.
 *
 * @param value - Query or body value representing requested month
 * @returns Validated "YYYY-MM" period string
 */
function requestedMonth(value: unknown): string {
  const month = typeof value === 'string' && value ? value : previousMonth();
  monthRange(month); // validates
  return month;
}

router.get('/state-monthly', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = typeof req.query.month === 'string' && req.query.month ? req.query.month : previousMonth();
    const data = await getStateMonthlyAccounting(month);
    res.json(data);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/overview', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { startDate, endDate } = req.query;
    let start: Date;
    let end: Date;
    let month: string;
    let label: string;

    if (startDate && endDate) {
      ({ start, end } = istDateRange(String(startDate), String(endDate)));
      month = String(startDate).slice(0, 7);
      label = `${String(startDate)} to ${String(endDate)}`;
    } else {
      month = requestedMonth(req.query.month);
      const range = monthRange(month);
      start = range.start;
      end = range.end;
      label = range.label;
    }

    const [orders, periodReturns, recipients, sentAt, imports] = await Promise.all([
      prisma.order.findMany({
        where: { shopifyCreatedAt: { gte: start, lt: end } },
        include: { shipment: true, returns: true },
      }),
      prisma.return.findMany({
        where: {
          OR: [
            { refundProcessedAt: { gte: start, lt: end } },
            { refundProcessedAt: null, createdAt: { gte: start, lt: end }, returnStatus: { not: 'CANCELLED' } },
          ],
        },
        include: { order: { include: { shipment: true } } },
      }),
      getReportRecipients(),
      reportSentAt(month),
      prisma.reconciliationImport.findMany({ orderBy: { createdAt: 'desc' }, take: 250 }),
    ]);
    const data = buildReportData(
      label,
      orders,
      periodReturns,
      new Date(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { start, end }
    );
    const deliveredUnremitted = orders
      .filter((o) => {
        const isDelivered =
          o.status === 'DELIVERED' ||
          o.shipment?.status === 'DELIVERED' ||
          Boolean(o.deliveredAt);
        if (!isDelivered) return false;
        if (!isRealSaleOrder(o)) return false;
        if (!(Number(o.totalAmount || 0) > 0)) return false;
        if (['CANCELLED', 'REFUNDED', 'RTO_INITIATED', 'RTO_DELIVERED'].includes(o.status)) return false;
        // Match accountsStatus: a payment is remitted only when recorded with a bank UTR.
        const remitted = Boolean(o.paymentReceivedAt && String(o.paymentReceivedUtr || '').trim());
        return !remitted;
      })
      .map((o) => {
        const isCod = !isPrepaidOrder(o);
        const isVel = isVelocityCourier(
          o.shipment?.courier,
          o.shipment?.labelUrl,
          o.shipment?.waybillNumber
        );
        const gatewayText = `${o.paymentGateway || ''} ${o.paymentProvider || ''} ${o.salesChannel || ''}`.toLowerCase();
        const provider = isCod
          ? isVel
            ? 'Velocity'
            : 'Delhivery'
          : gatewayText.includes('phonepe')
            ? 'PhonePe'
            : gatewayText.includes('gokwik') || gatewayText.includes('kwik') || gatewayText.includes('easebuzz')
              ? 'GoKwik'
              : 'Other providers';
        const delDate = o.deliveredAt || o.shipment?.trackingUpdatedAt || o.updatedAt;
        const daysPending = delDate
          ? Math.max(0, Math.floor((Date.now() - new Date(delDate).getTime()) / (24 * 3600 * 1000)))
          : 0;
        const hasOpenReturn = o.returns.some(
          (r) => !r.isExchange && !['CANCELLED', 'REFUNDED'].includes(r.returnStatus)
        );
        return {
          orderId: o.id,
          shopifyOrderName: o.shopifyOrderName,
          customerName: o.customerName,
          paymentMode: isCod ? ('COD' as const) : ('Prepaid' as const),
          provider,
          courier: isVel ? 'Velocity' : o.shipment?.courier || 'Delhivery',
          waybillNumber: o.shipment?.waybillNumber || null,
          amount: Number(o.totalAmount || 0),
          deliveredAt: delDate ? new Date(delDate).toISOString() : null,
          daysPending,
          hasOpenReturn,
        };
      })
      .sort((a, b) => b.daysPending - a.daysPending);

    // Compute exact full-set totals and per-provider summaries BEFORE slicing to 200 rows.
    const byProvider: Record<string, { count: number; totalAmount: number; overdueCount: number }> = {};
    for (const row of deliveredUnremitted) {
      if (!byProvider[row.provider]) {
        byProvider[row.provider] = { count: 0, totalAmount: 0, overdueCount: 0 };
      }
      const bucket = byProvider[row.provider];
      bucket.count += 1;
      bucket.totalAmount = Math.round((bucket.totalAmount + row.amount) * 100) / 100;
      if (row.daysPending >= 7) bucket.overdueCount += 1;
    }

    res.json({
      month,
      label: data.label,
      summary: data.summary,
      deliveredUnremitted: deliveredUnremitted.slice(0, 200),
      deliveredUnremittedSummary: {
        count: deliveredUnremitted.length,
        totalAmount: Math.round(deliveredUnremitted.reduce((s, r) => s + r.amount, 0) * 100) / 100,
        overdueCount: deliveredUnremitted.filter((r) => r.daysPending >= 7).length,
        truncated: deliveredUnremitted.length > 200,
        byProvider,
      },
      openOrders: data.orders
        .filter((row) => row.accountsStatus === 'Open')
        .slice(0, 200)
        .map((row) => ({
          orderNo: row.orderNo,
          paymentMode: row.paymentMode,
          orderValue: row.orderValue,
          pending: row.pending,
        })),
      recipients,
      reportSentAt: sentAt,
      reportDay: config.accounts.reportDayOfMonth,
      imports,
      connectors: {
        delhiveryRateApi: Boolean(config.delhivery.apiToken),
        phonepeSettlementApi: phonePeConfigured(),
        easebuzzPayoutApi: easebuzzConfigured(),
        email: resendService.getStatus().apiKeyConfigured,
      },
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/report', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { startDate, endDate } = req.query;
    let buffer: Buffer;
    let fileName: string;

    if (startDate && endDate) {
      const result = await generateDateRangeReport(String(startDate), String(endDate));
      buffer = result.buffer;
      fileName = result.fileName;
    } else {
      const month = requestedMonth(req.query.month);
      const result = await generateMonthlyReport(month);
      buffer = result.buffer;
      fileName = result.fileName;
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/gst-register', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { buffer, fileName } = await generateGstRegister(requestedMonth(req.query.month));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buffer);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/pack', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { zip, zipName } = await generateMonthlyPack(requestedMonth(req.query.month));
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
    res.send(zip);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/pack/file', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const index = parsePositiveInt(req.query.file);
    if (!index || index > 6) throw new Error('file must be 1-6');
    const file = await generateMonthlyPackFile(requestedMonth(req.query.month), index);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
    res.send(file.buffer);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/pack/checks', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.query.month);
    const [pack, status, to, cc] = await Promise.all([
      buildMonthlyPackData(month),
      packStatus(month),
      getReportRecipients(),
      getReportCcRecipients(),
    ]);
    const deductedReturns = pack.current.returns.filter((r) => r.deducted);
    const rtoRows = pack.current.returns.filter((r) => r.kind === 'RTO');
    const exchangeRows = pack.current.returns.filter((r) => r.kind === 'Exchange');
    const cancelRows = pack.current.returns.filter((r) => r.kind === 'Cancellation');
    const sumQty = (rows: Array<{ qty?: number; order?: { items?: Array<{ quantity?: number }> } }>) =>
      rows.reduce((t, r) => t + (r.qty || (r.order?.items || []).reduce((s, i) => s + (i.quantity || 0), 0)), 0);
    res.json({
      month,
      label: pack.label,
      passed: pack.passed,
      checks: pack.checks,
      warnings: pack.warnings,
      gaps: pack.gaps.length,
      gapItems: pack.gaps,
      roll: pack.roll,
      counts: {
        sales: pack.current.sales.length,
        salesQty: pack.current.sales.reduce((s, r) => s + (r.qty || 0), 0),
        returns: deductedReturns.length,
        returnsQty: deductedReturns.reduce((s, r) => s + (r.qty || 0), 0),
        rto: rtoRows.length,
        rtoQty: sumQty(rtoRows),
        exchanges: exchangeRows.length,
        exchangesQty: sumQty(exchangeRows),
        cancellations: cancelRows.length,
        charges: pack.current.charges.filter((c) => c.actual).length,
      },
      status,
      recipients: { to, cc, hold: packHoldRecipients() },
      reportDay: config.accounts.reportDayOfMonth,
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/pack/email', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.body?.month);
    const result = await sendMonthlyPack(month, { force: req.body?.force === true });
    logger.info('Accounts pack emailed on request', { month, by: req.user?.email, held: result.held, force: req.body?.force === true });
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/provider-bills', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.query.month);
    res.json({ month, rows: await getProviderReconciliation(month) });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

async function assertPeriodOpen(period: string): Promise<void> {
  const closed = await prisma.monthlyClosingSnapshot.findUnique({ where: { period } });
  if (closed?.status === 'CLOSED') throw new Error(`Accounting period ${period} is closed`);
}

router.post('/provider-bills', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const bill = validateProviderInvoice(req.body);
    await assertPeriodOpen(bill.period);
    const existing = await prisma.providerInvoice.findUnique({
      where: { provider_invoiceNumber: { provider: bill.provider, invoiceNumber: bill.invoiceNumber } },
    });
    if (existing && existing.period !== bill.period) await assertPeriodOpen(existing.period);
    const saved = await prisma.providerInvoice.upsert({
      where: { provider_invoiceNumber: { provider: bill.provider, invoiceNumber: bill.invoiceNumber } },
      create: { ...bill, createdBy: req.user?.email || null },
      update: bill,
    });
    res.json(saved);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/provider-bills/upload', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const buffer = Buffer.from(String(req.body?.contentBase64 || ''), 'base64');
    if (!buffer.length || buffer.length > 10 * 1024 * 1024) throw new Error('Upload a PDF or Excel file smaller than 10 MB.');
    const period = typeof req.body?.period === 'string' && req.body.period ? requestedMonth(req.body.period) : undefined;
    res.json(await importUploadedBill(String(req.body?.fileName || 'invoice.pdf'), buffer, req.user?.email || undefined, period));
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

/** A short-lived link to the stored copy of a bill file. */
router.get('/provider-bills/:id/documents/:index', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePositiveInt(req.params.id);
    const bill = id ? await prisma.providerInvoice.findUnique({ where: { id }, select: { documents: true } }) : null;
    const file = (bill?.documents as Array<{ path: string }> | null)?.[Number(req.params.index)];
    if (!file) {
      res.status(404).json({ error: 'Bill file not found' });
      return;
    }
    res.json({ url: await firebaseService.createPrivateDownloadUrl(file.path) });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.delete('/provider-bills/:id', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const id = parsePositiveInt(req.params.id);
    if (!id) throw new Error('Invalid bill id');
    const bill = await prisma.providerInvoice.findUnique({ where: { id } });
    if (!bill) {
      res.status(404).json({ error: 'Bill not found' });
      return;
    }
    await assertPeriodOpen(bill.period);
    await prisma.providerInvoice.delete({ where: { id } });
    res.json({ deleted: id });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/provider-bills/sync', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = typeof req.body?.month === 'string' && req.body.month ? requestedMonth(req.body.month) : undefined;
    const sync = await syncProviderBillsFromGmail({
      period: req.body?.onlyMonth && month ? month : undefined,
      maxMessages: parsePositiveInt(req.body?.maxMessages) || 12,
      syncVelocityApiCharges: req.body?.syncVelocityApiCharges !== false,
    });
    const targetMonth = month || previousMonth();
    const rows = await getProviderReconciliation(targetMonth);
    res.json({ sync, month: targetMonth, rows });
  } catch (error: any) {
    logger.error('Provider bills API sync failed', { error: error.message });
    res.status(error.message.startsWith('Month must be') ? 400 : 500).json({ error: error.message });
  }
});

router.get('/template/:type', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  const { type } = req.params;
  if (type === 'delhivery-remittance') {
    const csv = [
      'Waybill Number,Client Order ID,COD Amount,Remittance Number,Bank Transaction ID,Remittance Processed Date',
      '30100810011111,#26YOU5913,719.10,R3359352026101300001,AXISP00847547449,13-10-2026',
      '30100810011112,#26YOU5914,1499.00,R3359352026101300001,AXISP00847547449,13-10-2026',
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="delhivery_remittance_sample_template.csv"');
    res.send(csv);
    return;
  }
  if (type === 'delhivery-charges') {
    const csv = [
      'Waybill Number,Transaction Type,Amount (incl. GST),Description,Date,Charged Weight (gm),Zone',
      '30100810011111,Debit,78.40,Forward Freight,10-10-2026,500,D',
      '30100810011112,Debit,92.50,Forward Freight,10-10-2026,600,B',
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="delhivery_charges_ledger_sample_template.csv"');
    res.send(csv);
    return;
  }
  if (type === 'gokwik-settlement') {
    const csv = [
      'Order ID,Merchant Transaction ID,Settlement UTR,Amount Settled,Total Charges,Total Tax,Settlement Date,Status',
      '#26YOU6010,gokwik_txn_101,UTIBR52026101000123,1038.60,11.80,2.12,11-10-2026,Success',
      '#26YOU6013,gokwik_txn_102,UTIBR52026101000123,565.40,6.71,1.21,11-10-2026,Success',
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="gokwik_settlement_sample_template.csv"');
    res.send(csv);
    return;
  }
  if (type === 'phonepe-settlement') {
    const csv = [
      'Order ID,Payment ID,Merchant Order ID,Amount,Fee,Tax,Settlement Date,UTR',
      '#26YOU6020,T26101014523,26YOU6020,899.00,16.18,2.91,11-10-2026,AXISCN002938475',
      '#26YOU6021,T26101014524,26YOU6021,1249.00,22.48,4.05,11-10-2026,AXISCN002938475',
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="phonepe_settlement_sample_template.csv"');
    res.send(csv);
    return;
  }
  if (type === 'carrier-remittance') {
    const csv = [
      'Waybill Number,Client Order ID,COD Amount,Remittance Number,Bank Transaction ID,Remittance Processed Date',
      'AMZIN00192837,#26YOU5920,850.00,AMZREM20261012,HDFCN00892718,12-10-2026',
      'AMZIN00192838,#26YOU5921,1150.00,AMZREM20261012,HDFCN00892718,12-10-2026',
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="carrier_remittance_sample_template.csv"');
    res.send(csv);
    return;
  }
  res.status(404).json({ error: 'Template type not found' });
});

router.post('/report/email', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.body?.month);
    const recipients = req.body?.recipients ? parseRecipients(req.body.recipients) : undefined;
    const ccRecipients = req.body?.ccRecipients ? parseRecipients(req.body.ccRecipients) : undefined;
    const result = await emailMonthlyReport(month, recipients, ccRecipients);
    logger.info('Accounts report emailed on request', { month, by: req.user?.email, result });
    res.json({ success: true, month, ...result });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Express 4 does not catch a rejected handler, so each read handles its own failure.
router.get('/settings', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const [to, cc] = await Promise.all([getReportRecipients(), getReportCcRecipients()]);
    res.json({ recipients: to, ccRecipients: cc, reportDay: config.accounts.reportDayOfMonth });
  } catch (error: any) {
    logger.error('Failed to read accounts settings', { error: error.message });
    res.status(500).json({ error: 'Could not load the settings' });
  }
});

router.put('/settings', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { to, cc } = await setReportRecipients(
      String(req.body?.recipients ?? ''),
      req.body?.ccRecipients !== undefined ? String(req.body.ccRecipients) : undefined
    );
    logger.info('Accounts report recipients changed', { to, cc, by: req.user?.email });
    res.json({ recipients: to, ccRecipients: cc });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/import', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { kind, fileName, contentBase64, defaults, force } = req.body || {};
    if (!IMPORT_KINDS.includes(kind)) {
      res.status(400).json({ error: `kind must be one of ${IMPORT_KINDS.join(', ')}` });
      return;
    }
    if (!fileName || typeof contentBase64 !== 'string' || !contentBase64) {
      res.status(400).json({ error: 'fileName and contentBase64 are required' });
      return;
    }

    const cleanFileName = String(fileName).trim();

    // Strict duplicate check unless explicitly overridden with force: true
    if (!force) {
      // An upload that read no rows (wrong columns, empty file) counted nothing, so it never blocks.
      const readRows = { rowCount: { gt: 0 } };

      // 1. Exact file name match
      let existing = await prisma.reconciliationImport.findFirst({
        where: { ...readRows, fileName: cleanFileName },
        orderBy: { createdAt: 'desc' },
      });

      // 2. Remittance batch number match in file name (e.g. R3359352026101200000)
      if (!existing) {
        const refMatch = cleanFileName.match(/\b(R\d{6,})\b/i);
        if (refMatch) {
          existing = await prisma.reconciliationImport.findFirst({
            where: {
              ...readRows,
              fileName: { contains: refMatch[1] },
            },
            orderBy: { createdAt: 'desc' },
          });
        }
      }

      // 3. User provided remittanceRef match. A blank or very short one would match unrelated files.
      const ref = String(defaults?.remittanceRef ?? '').trim();
      if (!existing && ref.length >= 6) {
        existing = await prisma.reconciliationImport.findFirst({
          where: {
            ...readRows,
            fileName: { contains: ref },
          },
          orderBy: { createdAt: 'desc' },
        });
      }

      if (existing) {
        const uploadDate = new Date(existing.createdAt).toLocaleDateString('en-IN', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
        });
        const summaryData =
          existing.summary && typeof existing.summary === 'object'
            ? (existing.summary as Record<string, any>)
            : {};
        res.status(409).json({
          error: `Duplicate File: "${cleanFileName}" was already uploaded on ${uploadDate} with ${existing.matchedCount} orders matched. Duplicate uploads are blocked to prevent double-counting.`,
          code: 'DUPLICATE_FILE_ALREADY_UPLOADED',
          existingImport: {
            id: existing.id,
            fileName: existing.fileName,
            createdAt: existing.createdAt,
            matchedCount: existing.matchedCount,
            totalRemittance: summaryData.totalRemittance ?? null,
            bankTransactionId: summaryData.bankTransactionId ?? null,
            remittanceNumber: summaryData.remittanceNumber ?? null,
          },
        });
        return;
      }
    }

    const content = Buffer.from(contentBase64, 'base64');
    if (content.length > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'File is larger than 7 MB. Split it by date range and upload the parts.' });
      return;
    }

    const sheets = await readSpreadsheet(cleanFileName, content);
    if (!sheets.length) {
      res.status(400).json({ error: 'The file has no rows that could be read.' });
      return;
    }
    const by = req.user?.email;
    let result;
    if (kind === 'DELHIVERY_REMITTANCE') {
      result = await importDelhiveryRemittance(cleanFileName, sheets, defaults || {}, by, req.user);
    } else if (kind === 'DELHIVERY_CHARGES') {
      result = await importDelhiveryCharges(cleanFileName, sheets, by, req.user);
    } else if (kind === 'GOKWIK_SETTLEMENT' || kind === 'PHONEPE_SETTLEMENT' || kind === 'PG_SETTLEMENT') {
      result = await importGatewaySettlement(cleanFileName, sheets, by, kind, req.user, defaults || {});
    } else {
      result = await importCarrierRemittance(kind, cleanFileName, sheets, defaults || {}, by, req.user);
    }

    // Newly paid orders may now be past their return window.
    const maintenance = await runAccountsMaintenance().catch((error) => {
      logger.warn('Accounts closing after import failed', { error: error.message });
      return null;
    });
    invalidateDashboardStatsCache();
    res.json({ ...result, closedNow: maintenance?.closed ?? 0 });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/imports', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const imports = await prisma.reconciliationImport.findMany({ orderBy: { createdAt: 'desc' }, take: 250 });
    res.json(imports);
  } catch (error: any) {
    logger.error('Failed to list imports', { error: error.message });
    res.status(500).json({ error: 'Could not load the import history' });
  }
});

router.get('/gmail/status', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const configured = gmailSettlementService.isConfigured();
    const [lastSyncRow, batchCount] = await Promise.all([
      prisma.setting.findUnique({ where: { key: LAST_GMAIL_SYNC_KEY } }).catch(() => null),
      prisma.gatewaySettlementBatch.count({ where: { gateway: { in: ['EASEBUZZ', 'GOKWIK'] } } }).catch(() => 0),
    ]);
    let lastSync: Record<string, any> | null = null;
    if (lastSyncRow?.value) {
      try {
        lastSync = JSON.parse(String(lastSyncRow.value));
      } catch {
        lastSync = null;
      }
    }
    res.json({
      configured,
      userEmail: config.gmail.userEmail || 'me',
      query: config.gmail.settlementQuery,
      cron: config.cron.gmailSettlementSync,
      startDate: config.gmail.startDate,
      enabled: config.gmail.enabled,
      batchCount,
      lastSync,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/gmail/audit', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const query = typeof req.query.query === 'string' && req.query.query.trim() ? req.query.query.trim() : undefined;
    const maxMessages = req.query.maxMessages ? Number(req.query.maxMessages) : undefined;
    const audit = await gmailSettlementService.auditSettlementCoverage({ query, maxMessages });
    res.json(audit);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/gmail/sync', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { query, maxMessages, forceReimport, auditMissed, unreadOnly } = req.body || {};
    const result = await gmailSettlementService.syncSettlementEmails({
      query,
      maxMessages: maxMessages ? Number(maxMessages) : undefined,
      forceReimport: Boolean(forceReimport),
      auditMissed: auditMissed !== undefined ? Boolean(auditMissed) : true,
      unreadOnly: Boolean(unreadOnly),
    });
    invalidateDashboardStatsCache();
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.patch('/remittance/:importId/utr', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const importId = parsePositiveInt(req.params.importId);
    if (!importId) {
      res.status(400).json({ error: 'Valid positive integer import ID is required' });
      return;
    }
    const utr = String(req.body?.utr || '').trim();
    if (!utr) {
      res.status(400).json({ error: 'utr is required' });
      return;
    }

    if (!req.user?.uid) { res.status(401).json({ error: 'Authentication required.' }); return; }
    const requestedOrder = req.body?.orderId === undefined ? undefined : Number(req.body.orderId);
    const updated = await correctImportUtr(importId, utr, req.user, requestedOrder);

    const maintenance = await runAccountsMaintenance().catch(() => ({ closed: 0 }));
    invalidateDashboardStatsCache();
    res.json({ success: true, import: updated, closedNow: maintenance?.closed ?? 0 });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

import { ledgerService } from '../modules/accounts/ledger.service';
import { tallyIntegrationService } from '../modules/accounts/tally-integration.service';
import { monthlyClosingService } from '../modules/accounts/monthly-closing.service';
import { bankReconciliationService } from '../modules/accounts/bank-reconciliation.service';
import { freightEngineService } from '../modules/accounts/freight-engine.service';
import { gatewayExpenseService } from '../modules/accounts/gateway-expense.service';

router.post('/orders/:id/payment-received', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const order = await prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const utr = String(req.body?.utr || '').trim();
    if (!utr) {
      res.status(400).json({ error: 'The bank UTR is required.' });
      return;
    }
    const receivedAt = parseDateLoose(String(req.body?.receivedAt || '')) || new Date();
    // New bank receipts require the actual net credit, not an assumed order total.
    // Existing receipt enrichment preserves its stored amount.
    const rawAmount = req.body?.amount;
    const amount =
      rawAmount === undefined || rawAmount === ''
        ? order.paymentReceivedAt ? order.paymentReceivedAmount : NaN
        : rawAmount === null
          ? NaN
          : Number(String(rawAmount).replace(/[₹,\s]/g, ''));
    if ((amount !== null && (!Number.isFinite(amount) || amount < 0)) || (amount === null && !order.paymentReceivedAt)) {
      res.status(400).json({ error: 'Enter the actual net amount credited to the bank.' });
      return;
    }
    // Optional screenshot of the credit. Stored privately first: if the upload fails nothing is recorded.
    let proof: { path: string; fileName: string; contentType: string } | null = null;
    if (req.body?.evidence) {
      const evidence = req.body.evidence;
      const decoded = decodeEvidence(
        { fileName: String(evidence.fileName || ''), contentType: evidence.contentType, contentBase64: String(evidence.contentBase64 || '') },
        'Payment screenshot'
      );
      const uploaded = await firebaseService.uploadPrivateBuffer(
        `orders/${orderId}/payment-proof-${randomUUID()}.${decoded.extension}`,
        decoded.buffer,
        evidence.contentType
      );
      proof = { path: uploaded.path, fileName: decoded.fileName, contentType: evidence.contentType };
    }
    await recordPaymentReceived(orderId, {
      receivedAt,
      amount,
      utr,
      ref: String(req.body?.ref || '').trim() || null,
      source: 'MANUAL',
      actor: req.user,
    });
    if (proof) {
      await recordAccountTrailEvent({
        orderId,
        eventType: 'PAYMENT_PROOF',
        actorType: 'USER',
        actor: req.user,
        source: 'OMS_UI',
        status: 'COMPLETED',
        amount,
        externalReference: proof.path,
        note: `Payment screenshot for UTR ${utr}`,
        evidenceStoragePath: proof.path,
        evidenceFileName: proof.fileName,
        evidenceContentType: proof.contentType,
      });
    }
    await prisma.syncLog.create({
      data: {
        orderId,
        syncType: 'PAYMENT_VERIFY',
        status: 'SUCCESS',
        message: `Payment received entered manually by ${req.user?.email || 'unknown user'}: ₹${amount}, UTR ${utr}`,
      },
    });
    const maintenance = await runAccountsMaintenance();
    invalidateDashboardStatsCache();
    res.json({ success: true, closedNow: maintenance.closed });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/run', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const maintenance = await runAccountsMaintenance();
    const settlements = await syncGatewaySettlements().catch((error) => ({ error: error.message }));
    const estimated = await estimatePendingShippingCosts({ limit: 4 });
    invalidateDashboardStatsCache();
    logger.info('Accounts run on request', { by: req.user?.email });
    res.json({ ...maintenance, settlements, shippingEstimates: estimated });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Phase 2 & 5: Double-Entry Ledger & Trial Balance ─────────
router.get('/ledger/trial-balance', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const period = typeof req.query.period === 'string' ? req.query.period : undefined;
    const tb = await ledgerService.getTrialBalance(period);
    res.json(tb);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/ledger/vouchers', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const period = typeof req.query.period === 'string' ? req.query.period : undefined;
    const limit = Math.min(parsePositiveInt(req.query.limit) ?? 50, 500);
    const vouchers = await prisma.journalEntry.findMany({
      where: period ? { accountingPeriod: period } : undefined,
      include: {
        lines: { include: { account: true } },
      },
      orderBy: { documentDate: 'desc' },
      take: Math.min(limit, 200),
    });
    res.json(vouchers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Phase 8: TallyPrime XML Export ───────────────────────────
router.get('/tally/xml', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const period = typeof req.query.period === 'string' ? req.query.period : previousMonth();
    const includeMasters = req.query.includeMasters === 'true';
    const xml = await tallyIntegrationService.generateTallyXml({ period, includeMasters });
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="Youthnic-Tally-${period}.xml"`);
    res.send(xml);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/tally/masters', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const xml = tallyIntegrationService.generateTallyMastersXml();
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', 'attachment; filename="Youthnic-Tally-Masters.xml"');
    res.send(xml);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Phase 11: Monthly Closing & Snapshots ────────────────────
router.get('/closing/history', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const snapshots = await prisma.monthlyClosingSnapshot.findMany({
      orderBy: { period: 'desc' },
      take: 24,
    });
    res.json(snapshots);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/closing/close', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const period = String(req.body?.period || previousMonth()).trim();
    const isProvisional = Boolean(req.body?.isProvisional);
    const result = await monthlyClosingService.closeMonth(period, req.user?.email || 'SYSTEM', isProvisional);
    invalidateDashboardStatsCache();
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ─── Phase 7: Bank Statement Upload & Reconciliation ──────────
router.post('/bank-statement/upload', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const file = (req as any).file;
    const { fileName: bodyFileName, contentBase64 } = req.body || {};
    const hasBase64File = typeof bodyFileName === 'string' && bodyFileName.trim().length > 0 &&
      typeof contentBase64 === 'string' && contentBase64.length > 0;
    if (!file && !hasBase64File && !Array.isArray(req.body?.rows)) {
      res.status(400).json({ error: 'Please upload a bank statement file (CSV or Excel), base64 file, or JSON rows.' });
      return;
    }
    const bankName = String(req.body?.bankName || 'HDFC Bank').trim();
    let rows: any[] = [];
    let fileName = 'bank_statement_upload.csv';

    if (file) {
      fileName = file.originalname || 'statement.xlsx';
      const parsed = await readSpreadsheet(fileName, file.buffer);
      rows = bankReconciliationService.parseBankCsv(parsed[0]?.rows || []);
    } else if (hasBase64File) {
      fileName = bodyFileName.trim();
      const parsed = await readSpreadsheet(fileName, Buffer.from(contentBase64, 'base64'));
      rows = bankReconciliationService.parseBankCsv(parsed[0]?.rows || []);
    } else if (Array.isArray(req.body.rows)) {
      rows = bankReconciliationService.parseBankCsv(req.body.rows);
    }

    const summary = await bankReconciliationService.ingestAndReconcileStatement({
      fileName,
      bankName,
      statementPeriod: req.body?.period,
      rows,
      uploadedBy: req.user?.email,
    });
    res.json(summary);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/bank-statement/lines', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const limit = Math.min(parsePositiveInt(req.query.limit) ?? 50, 500);
    const status = req.query.status;
    if (status !== undefined && (typeof status !== 'string' ||
      !Object.values(BankReconciliationStatus).includes(status as BankReconciliationStatus))) {
      res.status(400).json({ error: 'Invalid bank reconciliation status.' });
      return;
    }
    const where = status ? { status: status as BankReconciliationStatus } : {};
    const lines = await prisma.bankStatementLine.findMany({
      where,
      include: { statement: true },
      orderBy: { transactionDate: 'desc' },
      take: Math.min(limit, 200),
    });
    res.json(lines);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Phase 3: Payment Gateway Batches ─────────────────────────
router.get('/gateway/batches', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const limit = Math.min(parsePositiveInt(req.query.limit) ?? 50, 100);
    const batches = await prisma.gatewaySettlementBatch.findMany({
      orderBy: { settlementDate: 'desc' },
      take: limit,
      include: {
        _count: {
          select: { settledOrders: true, settledRefunds: true },
        },
      },
    });
    res.json(batches);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/gateway/batches/:batchId', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { batchId } = req.params;
    const batch = await prisma.gatewaySettlementBatch.findUnique({
      where: { batchId },
      include: {
        settledOrders: true,
        settledRefunds: true,
      },
    });
    if (!batch) {
      res.status(404).json({ error: 'Gateway settlement batch not found' });
      return;
    }
    res.json(batch);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ─── Phase 4: Freight Bills (Delhivery & Velocity) ────────────
router.get('/freight/bills', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const bills = await prisma.freightBill.findMany({
      orderBy: { invoiceDate: 'desc' },
      take: 50,
    });
    res.json(bills);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

router.post('/freight/upload', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const file = (req as any).file;
    const { carrier, invoiceNumber, invoiceDate: rawDate, contentBase64, fileName: bodyFileName } = req.body || {};
    const parsedCarrier = carrier === 'VELOCITY' ? 'VELOCITY' : 'DELHIVERY';
    // Billing identifiers and dates must be supplied by the original carrier invoice.
    if (typeof invoiceNumber !== 'string' || !invoiceNumber.trim()) {
      res.status(400).json({ error: 'A stable carrier invoiceNumber is required to prevent duplicate freight postings.' });
      return;
    }
    const invNum = invoiceNumber.trim();
    if (typeof rawDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      res.status(400).json({ error: 'invoiceDate must use YYYY-MM-DD.' });
      return;
    }
    const invDate = new Date(rawDate + 'T12:00:00+05:30');
    if (Number.isNaN(invDate.getTime()) ||
      new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(invDate) !== rawDate) {
      res.status(400).json({ error: 'invoiceDate is not a valid calendar date.' });
      return;
    }

    let rows: any[] = [];
    if (file) {
      const parsed = await readSpreadsheet(file.originalname, file.buffer);
      rows = parsed[0]?.rows || [];
    } else if (contentBase64 && bodyFileName) {
      const parsed = await readSpreadsheet(bodyFileName, Buffer.from(contentBase64, 'base64'));
      rows = parsed[0]?.rows || [];
    } else if (Array.isArray(req.body?.rows)) {
      rows = req.body.rows;
    } else {
      res.status(400).json({ error: 'Please upload a freight billing file (CSV or Excel) or JSON rows.' });
      return;
    }

    const records = parsedCarrier === 'VELOCITY'
      ? freightEngineService.parseVelocityChargesRows(rows, invNum, invDate)
      : freightEngineService.parseDelhiveryChargesRows(rows, invNum, invDate);

    const summary = await freightEngineService.processFreightInvoice(parsedCarrier, invNum, invDate, records);
    invalidateDashboardStatsCache();
    res.json(summary);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});


router.get('/settlement-bridge', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.query.month);
    const data = await financialEventService.getStateSettlementBridge(month);
    res.json(data);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/month-statement', async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ rows: await getMonthStatement() });
  } catch (error: any) {
    logger.error('Month statement failed', { error: error.message });
    res.status(500).json({ error: 'The month statement could not be built.' });
  }
});

router.put('/month-statement/expenses', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    res.json({ items: await saveOtherExpenses(requestedMonth(req.body?.month), req.body?.items) });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/monthly-expenses', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.query.month);
    const data = await financialEventService.buildMonthlyExpenseReport(month);
    res.json(data);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.get('/monthly-contribution', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const month = requestedMonth(req.query.month);
    const data = await financialEventService.buildMonthlyContributionReport(month);
    res.json(data);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

router.post('/events/sync', async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const period = requestedMonth(req.body?.period);
    const result = await financialEventService.syncFinancialEvents(period);
    res.json(result);
  } catch (error: any) {
    logger.error('Financial event sync failed', { error: error.message });
    res.status(500).json({ error: 'Financial event sync failed.' });
  }
});

export default router;

