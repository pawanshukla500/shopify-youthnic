/**
 * Accounts reconciliation from uploaded reports.
 *
 * Delhivery has no API for COD remittances or actual billed charges, and a
 * gateway settlement API needs credentials the brand may not hold, so the
 * accounts team uploads the files those systems export:
 *
 *   DELHIVERY_REMITTANCE  Delhivery One > Finances > Remittance (AWB-wise export
 *                         and/or the remittance list with Bank Transaction ID)
 *   DELHIVERY_CHARGES     Delhivery One > Finances > Wallet > Download Ledger,
 *                         or an invoice's AWB-wise backup
 *   PG_SETTLEMENT         PhonePe / Easebuzz / GoKwik settlement report
 *
 * Each import matches rows to orders (by AWB, order number or gateway payment
 * ids), writes the money fields, and records a ReconciliationImport row with
 * whatever did not match.
 */
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { ParsedSheet, parseAmount, parseDateLoose, pickColumn } from './spreadsheet';
import { settlementEvidence } from './settlement-summary';
import { recordOrderAction } from '../orders/order-activity.service';
import { recordAccountTrailEvent, type AccountTrailActor } from './account-trail.service';
import velocityService from '../velocity/velocity.service';

export type ImportKind =
  | 'DELHIVERY_REMITTANCE'
  | 'DELHIVERY_CHARGES'
  | 'PG_SETTLEMENT'
  | 'GOKWIK_SETTLEMENT'
  | 'PHONEPE_SETTLEMENT'
  | 'AMAZON_SHIPPING'
  | 'EKART_SHIPPING'
  | 'GENERIC_CARRIER'
  | 'VELOCITY_REMITTANCE';

export interface MatchedOrderSummary {
  orderId?: number;
  shopifyOrderName?: string;
  waybillNumber?: string;
  amount?: number;
  utr?: string | null;
  status?: string;
  city?: string;
  remittanceRef?: string | null;
}

export interface ImportResult {
  importId?: number;
  kind: ImportKind;
  fileName: string;
  rowCount: number;
  matchedCount: number;
  unmatched: string[];
  skippedDuplicates?: string[];
  remittanceNumber?: string | null;
  remittanceDate?: string | null;
  bankTransactionId?: string | null;
  state?: 'Completed' | 'Pending';
  totalRemittance?: number;
  matchedOrders?: MatchedOrderSummary[];
  /** Which header was used for each field, so a wrong guess is visible. */
  columns: Record<string, string | undefined>;
  notes: string[];
  extractedFiles?: Array<{ fileName: string; sheetName: string; rowCount: number }>;
  storageMode?: string;
  zipStoredOnDisk?: boolean;
  dataQuality?: {
    scorePercentage: number;
    totalRows: number;
    matchedRows: number;
    unmatchedRows: number;
    skippedDuplicates: number;
    hasAnomalies: boolean;
    status: 'HEALTHY' | 'WARNING' | 'CRITICAL';
  };
  walletSummary?: {
    openingBalance: number;
    totalDeductions: number;
    totalRefunds: number;
    totalRecharges: number;
    closingBalance: number;
    netFreightBilled: number;
  };
  walletRecharges?: Array<{
    date: string;
    amount: number;
    miles: number;
    txnId: string;
    bankTxnId: string;
    status: string;
    walletId: string;
  }>;
}

export interface RemittanceDefaults {
  /** UTR / Bank Transaction ID for files whose rows do not carry one. */
  utr?: string;
  remittanceRef?: string;
  remittedAt?: string;
}

const AWB_COLUMN = [/^(waybill|awb|lrn)( number| no| num)?$/, /waybill|^awb|awb no|tracking (number|id)|\blrn\b/];
const ORDER_COLUMN = [
  /platform order (id|number|no|name)/,
  /merchant order (id|number|no)|merchantorderid/,
  /^(client )?order (number|no|id|name|ref|reference)$/,
  /merchant order id|order id|order no|order number|order name|client order|reference (number|no|id)|^reference$/,
  /udf[1-5]/,
];

function rowsOf(sheets: ParsedSheet[], skipSheet?: RegExp): Array<{ sheet: ParsedSheet; row: Record<string, string> }> {
  return sheets
    .filter((sheet) => !(skipSheet && skipSheet.test(sheet.name)))
    .flatMap((sheet) => sheet.rows.map((row) => ({ sheet, row })));
}

export function isDuplicateDraftPaymentOrder(order?: { paymentVerificationSource?: string | null } | null): boolean {
  return Boolean(order?.paymentVerificationSource?.startsWith('duplicate_draft_of:'));
}

export function isCloneOrDraftPaymentOrder(order: {
  sourceName?: string | null;
  paymentMethod?: string | null;
  shopifyOrderName?: string | null;
  tags?: string | null;
  totalAmount?: number | null;
  paymentVerificationSource?: string | null;
}): boolean {
  return (
    order.sourceName === 'shopify_draft_order' ||
    order.paymentMethod === 'EXCHANGE' ||
    isDuplicateDraftPaymentOrder(order) ||
    /-EX-FWD$/i.test(String(order.shopifyOrderName || '').replace(/^#/, '').trim()) ||
    /\bEXCHANGE_FORWARD\b/i.test(String(order.tags || '')) ||
    (typeof order.totalAmount === 'number' && order.totalAmount <= 0)
  );
}

/**
 * Shared canonical payout batch ID resolver so Gmail sync and settlement import
 * always agree on the same batch key (preferring Easebuzz `PT...` IDs over `SP...` split headers).
 */
export function resolveCanonicalPayoutBatchId(
  fileName: string,
  sheetPayoutRef?: string | null,
  fallbackRef?: string | null
): string | null {
  const cleanName = fileName.replace(/#[^#]+$/, '');
  const extractStrictPt = (s?: string | null) =>
    s ? s.match(/(?:^|[^A-Za-z0-9])(PT[A-Z0-9]{5,})(?:[^A-Za-z0-9]|$)/)?.[1] || null : null;
  const normalizeRef = (s?: string | null) => {
    const v = (s || '').trim();
    return /^PT[A-Z0-9]{5,}$/i.test(v) ? v.toUpperCase() : v || null;
  };
  const metaRef = normalizeRef(sheetPayoutRef);
  const defRef = normalizeRef(fallbackRef);
  return (
    (metaRef && /^PT/.test(metaRef) ? metaRef : null) ||
    extractStrictPt(fallbackRef) ||
    (defRef && /^PT/.test(defRef) ? defRef : null) ||
    extractStrictPt(cleanName) ||
    metaRef ||
    defRef ||
    null
  );
}

/**
 * Order lookup by anything a report may print: order name, Shopify id, or a
 * gateway payment id. When a manual draft/exchange order copied the parent's
 * payment IDs, disambiguate to the single non-clone original order; otherwise
 * return null so a payment is never attached to a guessed order.
 */
export async function findOrderByReference(reference: string) {
  const raw = (reference || '').trim();
  if (!raw) return null;
  const bare = raw.replace(/^#/, '');
  const baseOrderName = bare.replace(/[-.]\d+$/, '');
  const matches = (await prisma.order.findMany({
    where: {
      OR: [
        { shopifyOrderName: `#${bare}` },
        { shopifyOrderName: bare },
        ...(baseOrderName !== bare
          ? [
              { shopifyOrderName: `#${baseOrderName}` },
              { shopifyOrderName: baseOrderName },
            ]
          : []),
        { shopifyOrderId: bare },
        { gokwikPaymentId: bare },
        { paymentProviderPaymentId: bare },
        { gatewayTransactionId: bare },
        { paymentAuthorizationKey: bare },
        { paymentReference: bare },
        { shipment: { waybillNumber: bare } },
        { shipment: { waybillNumber: raw } },
      ],
    },
    include: { shipment: true },
    take: 20,
  })) || [];
  if (matches.length > 1) {
    const originals = matches.filter((m) => !isCloneOrDraftPaymentOrder(m as any));
    if (originals.length === 1) {
      logger.info('Resolved duplicate payment reference to original non-draft order', {
        reference: raw,
        selectedOrder: originals[0].shopifyOrderName,
        ignoredOrders: matches.filter((m) => m.id !== originals[0].id).map((m) => m.shopifyOrderName),
      });
      return originals[0];
    }
    logger.warn('Reference matches more than one order, not attaching it', { reference: raw });
    return null;
  }
  return matches[0] || null;
}

function getExtractedFiles(sheets: ParsedSheet[]): Array<{ fileName: string; sheetName: string; rowCount: number }> {
  return sheets
    .filter((s) => s.isZipExtracted && s.sourceFile)
    .map((s) => ({
      fileName: s.sourceFile!,
      sheetName: s.name,
      rowCount: s.rows.length,
    }));
}

async function saveImport(result: ImportResult, uploadedBy?: string): Promise<ImportResult> {
  const evidence = result.kind === 'DELHIVERY_CHARGES' ? {} : settlementEvidence(result.matchedOrders || []);
  result = { ...result, ...evidence };
  const isZip = result.fileName.toLowerCase().endsWith('.zip') || Boolean(result.extractedFiles?.length);

  const totalRows = result.rowCount || 0;
  const matchedRows = result.matchedCount || 0;
  const unmatchedRows = (result.unmatched || []).length;
  const skippedRows = (result.skippedDuplicates || []).length;
  const dataQualityScore = totalRows > 0 ? Math.round((matchedRows / totalRows) * 10000) / 100 : 100;
  const dataQuality = {
    scorePercentage: dataQualityScore,
    totalRows,
    matchedRows,
    unmatchedRows,
    skippedDuplicates: skippedRows,
    hasAnomalies: unmatchedRows > 0,
    status: (dataQualityScore >= 95 ? 'HEALTHY' : dataQualityScore >= 80 ? 'WARNING' : 'CRITICAL') as 'HEALTHY' | 'WARNING' | 'CRITICAL',
  };
  result = { ...result, dataQuality };

  try {
    const row = await prisma.reconciliationImport.create({
      data: {
        kind: result.kind,
        fileName: result.fileName,
        rowCount: result.rowCount,
        matchedCount: result.matchedCount,
        unmatched: result.unmatched.slice(0, 500),
        summary: {
          columns: result.columns,
          notes: result.notes,
          dataQuality,
          storageMode: result.storageMode || 'POSTGRESQL_RELATIONAL_DATA',
          zipStoredOnDisk: false,
          extractedFromZip: isZip,
          extractedFiles: result.extractedFiles || null,
          skippedDuplicates: (result.skippedDuplicates || []).slice(0, 500),
          alreadyRemittedCount: result.skippedDuplicates?.length || 0,
          remittanceNumber: result.remittanceNumber || null,
          remittanceDate: result.remittanceDate || null,
          bankTransactionId: result.bankTransactionId || null,
          state: result.state || (result.bankTransactionId ? 'Completed' : 'Pending'),
          totalRemittance: result.totalRemittance ?? null,
          matchedOrders: (result.matchedOrders || []).slice(0, 500),
          walletSummary: (result as any).walletSummary || null,
          walletRecharges: (result as any).walletRecharges || null,
          ...evidence,
        } as any,
        uploadedBy: uploadedBy || null,
      },
    });
    return { ...result, importId: row.id };
  } catch (error: any) {
    logger.warn('Could not record reconciliation import', { error: error.message });
    return result;
  }
}

/**
 * Write a received payment onto an order. Used by every source (remittance,
 * settlement report, gateway API, manual entry), so the fields mean the same
 * thing everywhere: money credited to Youthnic's bank for this order.
 */
export async function recordPaymentReceived(
  orderId: number,
  payment: {
    receivedAt: Date;
    amount?: number | null;
    utr?: string | null;
    ref?: string | null;
    source: string;
    gatewayFee?: number | null;
    deliveredAt?: Date | null;
    actor?: AccountTrailActor;
  }
): Promise<void> {
  payment = { ...payment, utr: payment.utr?.trim() || null, ref: payment.ref?.trim() || null };
  if (!Number.isFinite(payment.receivedAt.getTime()) || (payment.amount != null && (!Number.isFinite(payment.amount) || payment.amount < 0))) throw new Error('Payment date and amount must be valid.');
  const previous = await prisma.order.findUnique({ where: { id: orderId } });
  if (!previous) throw new Error('Order not found while recording payment.');
  const recorded = Boolean(previous.paymentReceivedAt);
  const isLegacyVelocityPlaceholder =
    recorded && !previous.paymentReceivedUtr && previous.paymentReceivedRef === 'VELOCITY_REMITTANCE' && Boolean(payment.utr);
  if (recorded && previous.paymentReceivedUtr && payment.utr && previous.paymentReceivedUtr !== payment.utr) {
    throw new Error('Order already has a different bank UTR. Use a settlement-scoped correction.');
  }
  if (recorded && !isLegacyVelocityPlaceholder && previous.paymentReceivedRef && payment.ref && previous.paymentReceivedRef !== payment.ref) {
    throw new Error('Order already belongs to another settlement; review before replacing it.');
  }
  if (recorded && previous.paymentReceivedUtr) return;
  if (recorded && !payment.utr) return;
  await prisma.$transaction(async (tx) => {
    const written = await tx.order.updateMany({
      where: { id: orderId, paymentReceivedAt: previous.paymentReceivedAt, paymentReceivedUtr: previous.paymentReceivedUtr, paymentReceivedRef: previous.paymentReceivedRef },
      data: {
        paymentReceivedAt: isLegacyVelocityPlaceholder ? payment.receivedAt : (previous.paymentReceivedAt || payment.receivedAt),
        paymentReceivedAmount: (recorded && !isLegacyVelocityPlaceholder) ? previous.paymentReceivedAmount : payment.amount ?? null,
        paymentReceivedUtr: payment.utr || previous.paymentReceivedUtr || null,
        paymentReceivedRef: isLegacyVelocityPlaceholder ? (payment.ref || payment.utr || null) : (previous.paymentReceivedRef || payment.ref || null),
        paymentReceivedSource: isLegacyVelocityPlaceholder ? payment.source : (previous.paymentReceivedSource || payment.source),
        ...((!recorded || previous.gatewayFee === null) && payment.gatewayFee !== undefined && payment.gatewayFee !== null
          ? { gatewayFee: payment.gatewayFee }
          : {}),
        paymentVerified: true,
        paymentVerifiedAt: isLegacyVelocityPlaceholder ? payment.receivedAt : (previous.paymentVerifiedAt || payment.receivedAt),
      },
    });
    if (written.count !== 1) throw new Error('Payment changed concurrently. Reload and retry.');
    // A person recording COD money means the courier has paid it out; without this the order
    // list keeps saying "Collection pending". Courier imports set these flags themselves.
    if (payment.source === 'MANUAL') {
      await tx.shipment.updateMany({
        where: { orderId, paymentMode: 'COD', codRemitted: false },
        data: {
          codCollected: true,
          codRemitted: true,
          codRemittedAt: payment.receivedAt,
          ...(payment.amount != null ? { codRemittedAmount: payment.amount } : {}),
          codRemittanceRef: payment.utr || payment.ref || null,
        },
      });
    }
    await recordAccountTrailEvent({
      orderId, eventType: (recorded && !isLegacyVelocityPlaceholder) ? 'BANK_UTR_UPDATED' : 'PAYMENT_RECEIVED',
      actor: payment.actor, actorType: payment.actor?.uid ? 'USER' : payment.actor?.email ? 'EXTERNAL' : 'SYSTEM',
      source: payment.source, status: payment.utr ? 'COMPLETED' : 'UTR_MISSING',
      note: (recorded && !isLegacyVelocityPlaceholder) ? 'Missing bank UTR added; existing amount and settlement date preserved.' : payment.utr ? 'Bank receipt recorded. Customer checkout reference is unchanged.' : 'Settlement reported without a bank UTR; this does not close the order for accounts.',
      amount: ((recorded && !isLegacyVelocityPlaceholder) ? previous.paymentReceivedAmount : payment.amount) ?? null,
      externalReference: payment.utr || null, metadata: { source: payment.source, settlementRef: isLegacyVelocityPlaceholder ? (payment.ref || payment.utr || null) : (previous.paymentReceivedRef || payment.ref || null) },
    }, tx);
  });
}

// ─── Delhivery COD remittance ──────────────────────────────

export async function importDelhiveryRemittance(
  fileName: string,
  sheets: ParsedSheet[],
  defaults: RemittanceDefaults = {},
  uploadedBy?: string,
  actor?: AccountTrailActor
): Promise<ImportResult> {
  const extractedFiles = getExtractedFiles(sheets);
  const headers = sheets.flatMap((s) => s.headers);
  const columns = {
    awb: pickColumn(headers, AWB_COLUMN),
    order: pickColumn(headers, ORDER_COLUMN),
    utr: pickColumn(headers, [/^utr( no| number)?$/, /bank transaction id|bank txn|utr|bank ref|transaction ref|payout ref|utr no/]),
    remittance: pickColumn(headers, [/remittance (number|no|id|ref)/, /\bcrn\b|batch (id|no)|payout (id|number|ref|no)/]),
    amount: pickColumn(headers, [
      /remitted amount|remittance amount/,
      /amount payable/,
      /^cod amount$|cod amount/,
      /payout amount|net payout/,
      /net amount/,
      /^amount$|amount/,
    ]),
    date: pickColumn(headers, [/remittance (processed )?date|processed date|remitted (on|at|date)/, /payment date|payout date|settlement date|^date$|date/]),
  };

  const notes: string[] = [];
  const unmatched: string[] = [];
  const skippedDuplicates: string[] = [];
  const seenInBatch = new Set<string>();
  let rowCount = 0;
  let matchedCount = 0;
  let missingUtr = 0;

  if (!columns.awb && !columns.order) {
    return saveImport(
      {
        kind: 'DELHIVERY_REMITTANCE',
        fileName,
        rowCount: 0,
        matchedCount: 0,
        unmatched: [],
        skippedDuplicates: [],
        columns,
        notes: [`No Waybill / AWB or Order Number column found. Columns in the file: ${headers.join(', ')}`],
        extractedFiles: getExtractedFiles(sheets),
        storageMode: 'POSTGRESQL_RELATIONAL_DATA',
        zipStoredOnDisk: false,
      },
      uploadedBy
    );
  }

  const refFromFileName = fileName.match(/\b(R\d{6,})\b/i)?.[1];
  const dateFromFileName = refFromFileName?.match(/(20\d{2})(0[1-9]|1[0-2])([0-2]\d|3[01])/);
  const inferredDate = dateFromFileName
    ? parseDateLoose(`${dateFromFileName[1]}-${dateFromFileName[2]}-${dateFromFileName[3]}`)
    : null;

  const fallbackDate = parseDateLoose(defaults.remittedAt || '') || inferredDate || new Date();
  const defaultRef = defaults.remittanceRef || refFromFileName || null;

  // A UTR typed on the form belongs to one remittance. A file covering
  // several remittances (several remittance numbers) must not borrow it.
  const remittanceRefsInFile = new Set(
    columns.remittance ? rowsOf(sheets).map(({ row }) => row[columns.remittance!]).filter(Boolean) : []
  );
  const defaultUtr = remittanceRefsInFile.size <= 1 ? defaults.utr : undefined;
  if (defaults.utr && !defaultUtr) {
    notes.push(
      `The file covers ${remittanceRefsInFile.size} remittances, so the UTR typed on the form was not applied. Upload each remittance's AWB list with its own UTR.`
    );
  }

  let totalAmountRemitted = 0;
  const matchedOrders: MatchedOrderSummary[] = [];

  for (const { row } of rowsOf(sheets)) {
    const awb = (columns.awb ? row[columns.awb] : '').trim();
    const orderRef = (columns.order ? row[columns.order] : '').trim();
    if (!awb && !orderRef) continue;
    rowCount++;

    const trackingKey = awb || orderRef;
    if (seenInBatch.has(trackingKey)) {
      skippedDuplicates.push(`${trackingKey} (duplicate row in file)`);
      continue;
    }
    seenInBatch.add(trackingKey);

    let shipment: any = await prisma.shipment.findFirst({
      where: {
        OR: [
          ...(awb ? [{ waybillNumber: awb }] : []),
          ...(orderRef
            ? [
                { order: { shopifyOrderName: `#${orderRef.replace(/^#/, '')}` } },
                { order: { shopifyOrderName: orderRef.replace(/^#/, '') } },
                { order: { shopifyOrderName: `#${orderRef.replace(/^#/, '').replace(/[-.]\d+$/, '')}` } },
                { order: { shopifyOrderName: orderRef.replace(/^#/, '').replace(/[-.]\d+$/, '') } },
              ]
            : []),
        ],
      },
      include: { order: true },
    });

    let order: any = shipment?.order;

    if (!shipment) {
      // Fallback: search order directly via findOrderByReference
      order = await findOrderByReference(orderRef || awb);
      if (order) {
        if (order.shipment) {
          shipment = order.shipment as any;
        }
      }
    }

    if (!shipment && !order) {
      unmatched.push(awb || orderRef);
      continue;
    }

    // STRICT IDEMPOTENCY / DUPLICATE GUARD:
    // If this shipment's COD remittance was already recorded and remitted,
    // do NOT re-credit or double-count the same tracking ID.
    if (shipment?.codRemitted && shipment.codRemittedAmount && shipment.codRemittedAmount > 0) {
      skippedDuplicates.push(awb || orderRef);
      continue;
    }

    const utr = (columns.utr && row[columns.utr]) || defaultUtr || null;
    const ref = (columns.remittance && row[columns.remittance]) || defaultRef || null;
    const remittedAt = (columns.date && parseDateLoose(row[columns.date])) || fallbackDate;
    const fileAmount = columns.amount ? parseAmount(row[columns.amount]) : null;
    if (fileAmount === null || fileAmount < 0) { unmatched.push(trackingKey); notes.push(`${trackingKey}: no non-negative remittance amount in the report; not inferred from the order total.`); continue; }
    const amount: number = fileAmount;
    if (!utr) missingUtr++;
    totalAmountRemitted += amount;

    const currentOrder = order || shipment?.order;
    matchedOrders.push({
      orderId: currentOrder?.id,
      shopifyOrderName: currentOrder?.shopifyOrderName,
      waybillNumber: shipment?.waybillNumber || awb,
      amount,
      utr,
      remittanceRef: ref,
      status: currentOrder?.status || 'Unknown',
      city: row['City'] || row['city'],
    });

    if (currentOrder) {
      try {
      await recordPaymentReceived(currentOrder.id, {
        receivedAt: remittedAt,
        amount,
        utr,
        ref,
        source: 'DELHIVERY_REMITTANCE',
        actor: actor || (uploadedBy ? { email: uploadedBy } : undefined),
        deliveredAt: currentOrder.deliveredAt || remittedAt,
      });
      } catch (error: any) {
        totalAmountRemitted -= amount; matchedOrders.pop(); unmatched.push(trackingKey);
        notes.push(`${trackingKey}: bank evidence conflicts or could not be recorded; review this order.`);
        logger.warn('Remittance row not recorded', { orderId: currentOrder.id, error: error.message });
        continue;
      }
    }
    if (shipment) {
      await prisma.shipment.update({
        where: { id: shipment.id },
        data: {
          codCollected: true,
          codCollectedAt: shipment.codCollectedAt || remittedAt,
          codRemitted: true,
          codRemittedAt: remittedAt,
          codRemittanceRef: ref || utr || 'DELHIVERY-REMITTANCE',
          codRemittedAmount: amount,
        },
      });
    }
    matchedCount++;
  }

  if (skippedDuplicates.length > 0) {
    notes.push(
      `${skippedDuplicates.length} tracking ID(s) were skipped because they have already been remitted previously or appeared more than once in the file (duplicate upload prevented).`
    );
  }

  if (missingUtr > 0) {
    notes.push(
      `${missingUtr} matched row(s) had no UTR. Use the import history UTR correction to add the Bank Transaction ID without re-crediting these orders.`
    );
  }

  const inferredRemittanceNum =
    defaultRef || (columns.remittance ? Array.from(remittanceRefsInFile)[0] : null) || null;
  const state: 'Completed' | 'Pending' =
    defaultUtr || matchedOrders.some((o) => o.utr) ? 'Completed' : 'Pending';

  return saveImport(
    {
      kind: 'DELHIVERY_REMITTANCE',
      fileName,
      rowCount,
      matchedCount,
      unmatched,
      skippedDuplicates,
      remittanceNumber: inferredRemittanceNum,
      remittanceDate: fallbackDate ? fallbackDate.toISOString() : null,
      bankTransactionId: defaultUtr || null,
      state,
      totalRemittance: Math.round(totalAmountRemitted * 100) / 100,
      matchedOrders,
      columns,
      notes,
      extractedFiles,
    },
    uploadedBy
  );
}

// ─── Delhivery shipping charges (wallet ledger / invoice backup) ───

type Leg = 'forward' | 'rto';

export interface WalletTransactionEntry {
  txnId: string;
  date: string;
  type: 'debit' | 'credit';
  amount: number;
  description: string;
  status: string;
  zone?: string;
  weight?: number;
  closureDate?: string;
  orderRef?: string;
}

/**
 * Billed shipping cost per AWB and leg from Delhivery Wallet Ledger / Invoice Backup.
 * Parses both Deductions (wallet debits) and Refunds (wallet credits e.g. "Not Picked"),
 * preserves the exact line-by-line wallet ledger with Txn IDs and timestamps,
 * computes net freight cost = debits - credits, and saves walletTransactions on Shipment.
 */
export async function importDelhiveryCharges(
  fileName: string,
  sheets: ParsedSheet[],
  uploadedBy?: string,
  actor?: AccountTrailActor
): Promise<ImportResult> {
  // Parse Summary sheet if present
  const summarySheet = sheets.find((s) => /^summary$/i.test(s.name.trim()));
  let walletSummary: {
    openingBalance: number;
    totalDeductions: number;
    totalRefunds: number;
    totalRecharges: number;
    closingBalance: number;
    netFreightBilled: number;
  } | undefined;

  if (summarySheet && summarySheet.headers.length >= 2) {
    const k0 = summarySheet.headers[0];
    const v0 = summarySheet.headers[1];
    const map: Record<string, number> = {};
    if (/deduction/i.test(k0)) {
      map['totalDeductions'] = parseAmount(v0) ?? 0;
    }
    for (const r of summarySheet.rows) {
      const key = (r[k0] || '').toLowerCase();
      const val = parseAmount(r[v0]) ?? 0;
      if (/deduction/i.test(key)) map['totalDeductions'] = val;
      if (/refund/i.test(key)) map['totalRefunds'] = val;
      if (/recharge/i.test(key)) map['totalRecharges'] = val;
      if (/opening/i.test(key)) map['openingBalance'] = val;
    }
    const opening = map['openingBalance'] ?? 0;
    const deductions = map['totalDeductions'] ?? 0;
    const refunds = map['totalRefunds'] ?? 0;
    const recharges = map['totalRecharges'] ?? 0;
    const closing = Math.round((opening + recharges - deductions + refunds) * 100) / 100;
    walletSummary = {
      openingBalance: opening,
      totalDeductions: deductions,
      totalRefunds: refunds,
      totalRecharges: recharges,
      closingBalance: closing,
      netFreightBilled: Math.round((deductions - refunds) * 100) / 100,
    };
  }

  // Parse Recharges sheet if present
  const rechargeSheet = sheets.find((s) => /^recharges?$/i.test(s.name.trim()));
  let walletRecharges: Array<{
    date: string;
    amount: number;
    miles: number;
    txnId: string;
    bankTxnId: string;
    status: string;
    walletId: string;
  }> = [];

  if (rechargeSheet) {
    walletRecharges = rechargeSheet.rows.map((r) => ({
      date: r['Date & Time'] || r['date'] || '',
      amount: parseAmount(r['Miles'] || r['amount']) ?? 0,
      miles: parseAmount(r['Miles']) ?? 0,
      txnId: r['Txn ID'] || r['txn id'] || '',
      bankTxnId: r['Bank Txn ID'] || r['bank txn id'] || '',
      status: r['Status'] || r['status'] || 'success',
      walletId: r['Wallet ID'] || r['wallet id'] || '',
    }));
  }

  const hasDeductions = sheets.some((s) => /^deductions$/i.test(s.name.trim()));
  const hasRefunds = sheets.some((s) => /^refunds$/i.test(s.name.trim()));

  const usable = sheets.filter((sheet) => {
    const name = sheet.name.trim();
    if (/summary|recharge/i.test(name)) return false;
    if (hasDeductions && /^awb\s+deductions$/i.test(name)) return false;
    if (hasRefunds && /^awb\s+refunds$/i.test(name)) return false;
    return true;
  });

  const headers = usable.flatMap((s) => s.headers);
  const columns = {
    awb: pickColumn(headers, AWB_COLUMN),
    amount: pickColumn(headers, [
      /^total( amount)?( incl(uding)? gst)?$/,
      /total amount|net amount|gross amount|invoice amount/,
      /^amount$|debit amount|^debit$/,
      /^miles$|miles/,
      /freight|charge|amount/,
    ]),
    rtoAmount: pickColumn(headers, [/rto (charge|charges|freight|amount)/]),
    type: pickColumn(headers, [/transaction type|^type$|dr cr|debit credit|^nature$/]),
    description: pickColumn(headers, [/description|narration|remarks/]),
    date: pickColumn(headers, [/date time|^date$|transaction date|date/]),
    weight: pickColumn(headers, [/charged weight|chargeable weight|billed weight/, /weight/]),
    zone: pickColumn(headers, [/zone/]),
    status: pickColumn(headers, [/shipment status|^status$|status/]),
    transaction: pickColumn(headers, [/txn id|transaction id|txn/]),
    closureDate: pickColumn(headers, [/closure date|closure/]),
    client: pickColumn(headers, [/client|client order/]),
  };

  const notes: string[] = [];
  const unmatched: string[] = [];
  if (!columns.awb || !columns.amount) {
    return saveImport(
      {
        kind: 'DELHIVERY_CHARGES',
        fileName,
        rowCount: 0,
        matchedCount: 0,
        unmatched: [],
        columns,
        notes: [`Need an AWB and an amount column. Columns in the file: ${headers.join(', ')}`],
        extractedFiles: getExtractedFiles(sheets),
        storageMode: 'POSTGRESQL_RELATIONAL_DATA',
        zipStoredOnDisk: false,
      },
      uploadedBy
    );
  }

  // Collect all transactions grouped by AWB
  const awbTransactions = new Map<string, (WalletTransactionEntry & { leg: 'forward' | 'rto' })[]>();
  let rowCount = 0;

  const safeStr = (v: any) => String(v ?? '').trim();

  for (const sheet of usable) {
    const isRefundSheet = /^refunds?$/i.test(sheet.name.trim());
    for (const row of sheet.rows) {
      let awb = safeStr(columns.awb ? row[columns.awb] : row['AWB'] || row['awb']);
      const rawTxnId = safeStr(columns.transaction ? row[columns.transaction] : row['Txn ID'] || row['txn id']);
      const rawDate = safeStr(columns.date ? row[columns.date] : row['Date & Time'] || row['date']);
      const rawAmount = columns.amount ? row[columns.amount] : row['Miles'] || row['amount'] || '';
      let amount = parseAmount(rawAmount) ?? 0;

      const rawType = safeStr(
        columns.type ? row[columns.type] : row['Type'] || (isRefundSheet ? 'credit' : 'debit')
      ).toLowerCase();
      const type: 'debit' | 'credit' = /credit|refund/i.test(rawType) || isRefundSheet ? 'credit' : 'debit';
      const status = safeStr(columns.status ? row[columns.status] : row['Status'] || 'success');
      const rawShipmentStatus = safeStr(row['Shipment status'] || row['shipment status']);
      const rawDesc = safeStr(columns.description ? row[columns.description] : row['Description']);
      const closureDate = safeStr(columns.closureDate ? row[columns.closureDate] : row['Closure date']);
      let zone = safeStr(columns.zone ? row[columns.zone] : row['Zone']);
      let weight = columns.weight ? parseAmount(row[columns.weight]) ?? undefined : undefined;
      let orderRef = safeStr(columns.client ? row[columns.client] : row['Client']);

      // Delhivery JSON payload embedded inside Description
      let parsedJson: any = null;
      if (rawDesc.startsWith('{') && rawDesc.endsWith('}')) {
        try {
          parsedJson = JSON.parse(rawDesc);
          if (!awb && parsedJson.wbn) awb = String(parsedJson.wbn).trim();
          if (!zone && parsedJson.zn) zone = String(parsedJson.zn).trim();
          if (!weight && parsedJson.wt) weight = Number(parsedJson.wt);
          if (parsedJson.client && !orderRef) orderRef = String(parsedJson.client).trim();
          if (parsedJson.rs && !amount) amount = Number(parsedJson.rs);
        } catch {
          // ignore json parse error
        }
      }

      if (!awb) continue;
      if (type === 'debit') rowCount++;

      let humanDesc = '';
      if (type === 'credit') {
        const creditReason = rawShipmentStatus || parsedJson?.st || 'Refund';
        humanDesc = /not picked/i.test(creditReason)
          ? 'Shipment Not Picked (Full Freight Refund)'
          : `Freight Credit / Refund (${creditReason})`;
      } else {
        const manifestStatus = rawShipmentStatus || parsedJson?.st || 'Manifested';
        humanDesc = `Shipment ${manifestStatus}${zone ? ` (Zone ${zone})` : ''}`;
      }

      // Check RTO column or text
      const rtoVal = columns.rtoAmount ? parseAmount(row[columns.rtoAmount]) : null;
      if (rtoVal && rtoVal > 0 && Math.abs(amount) > Math.abs(rtoVal)) {
        // Split row with both Forward and RTO columns
        const forwardPart = Math.abs(amount) - Math.abs(rtoVal);
        const rtoPart = Math.abs(rtoVal);

        if (!awbTransactions.has(awb)) awbTransactions.set(awb, []);
        awbTransactions.get(awb)!.push({
          txnId: rawTxnId || `TXN-FWD-${Date.now()}-${Math.random().toString(36).substring(7)}`,
          date: rawDate,
          type,
          amount: forwardPart,
          description: humanDesc,
          status: rawShipmentStatus || status,
          leg: 'forward',
          zone: zone || undefined,
          weight: weight || undefined,
          closureDate: closureDate || undefined,
          orderRef: orderRef || undefined,
        });
        awbTransactions.get(awb)!.push({
          txnId: rawTxnId ? `${rawTxnId}-RTO` : `TXN-RTO-${Date.now()}-${Math.random().toString(36).substring(7)}`,
          date: rawDate,
          type,
          amount: rtoPart,
          description: `RTO Charge${zone ? ` (Zone ${zone})` : ''}`,
          status: rawShipmentStatus || status,
          leg: 'rto',
          zone: zone || undefined,
          weight: weight || undefined,
          closureDate: closureDate || undefined,
          orderRef: orderRef || undefined,
        });
        continue;
      }

      const isRto = /\brto\b|return to origin|\breturned\b/i.test(`${rawDesc} ${rawShipmentStatus}`);
      const entry: WalletTransactionEntry & { leg: 'forward' | 'rto' } = {
        txnId: rawTxnId || `TXN-${Date.now()}-${Math.random().toString(36).substring(7)}`,
        date: rawDate,
        type,
        amount: Math.abs(amount),
        description: humanDesc,
        status: rawShipmentStatus || status,
        leg: isRto ? 'rto' : 'forward',
        zone: zone || undefined,
        weight: weight || undefined,
        closureDate: closureDate || undefined,
        orderRef: orderRef || undefined,
      };

      if (!awbTransactions.has(awb)) awbTransactions.set(awb, []);
      awbTransactions.get(awb)!.push(entry);
    }
  }

  let totalFreightBilled = 0;
  const matchedOrders: MatchedOrderSummary[] = [];
  const matchedAwbs = new Set<string>();
  const unmatchedAwbs = new Set<string>();

  for (const [awb, txns] of awbTransactions.entries()) {
    // 1. Check Reverse Pickups (Return model)
    const reverse = await prisma.return.findFirst({ where: { returnWaybillNumber: awb } });

    // 2. If not a reverse pickup, look up Shipment early so existing walletTransactions can be merged incrementally
    let shipment = !reverse
      ? await prisma.shipment.findFirst({
          where: { waybillNumber: awb },
          include: { order: true },
        })
      : null;

    if (!reverse && !shipment) {
      const orderRefHint = txns.find((t) => t.orderRef)?.orderRef;
      if (orderRefHint) {
        const order = await findOrderByReference(orderRefHint);
        if (order?.shipment) {
          shipment = await prisma.shipment.findUnique({
            where: { id: order.shipment.id },
            include: { order: true },
          });
          if (shipment && !shipment.waybillNumber) {
            await prisma.shipment.update({
              where: { id: shipment.id },
              data: { waybillNumber: awb },
            });
          }
        }
      }
    }

    if (!reverse && !shipment) {
      unmatchedAwbs.add(awb);
      continue;
    }

    // Merge prior non-Velocity Delhivery walletTransactions so uploading an incremental date range
    // (e.g. Nov RTOs after Oct forward upload) preserves earlier legs while deduplicating overlaps by txnId+type.
    const existingTxns = Array.isArray((shipment as any)?.walletTransactions)
      ? ((shipment as any).walletTransactions as Array<WalletTransactionEntry & { leg?: 'forward' | 'rto'; source?: string }>)
          .filter((t) => t && t.txnId && t.source !== 'VELOCITY_API')
          .map((t) => ({ ...t, leg: (t.leg === 'rto' ? 'rto' : 'forward') as 'forward' | 'rto' }))
      : [];

    const seenTxnKeys = new Set<string>();
    const dedupedTxns: (WalletTransactionEntry & { leg: 'forward' | 'rto' })[] = [];
    for (const t of [...existingTxns, ...txns]) {
      const key = `${t.txnId}_${t.type}`;
      if (!seenTxnKeys.has(key)) {
        seenTxnKeys.add(key);
        dedupedTxns.push(t);
      }
    }

    // Sort chronologically (earliest first)
    dedupedTxns.sort((a, b) => {
      const timeA = parseDateLoose(a.date)?.getTime() || 0;
      const timeB = parseDateLoose(b.date)?.getTime() || 0;
      return timeA - timeB;
    });

    const debits = dedupedTxns.filter((t) => t.type === 'debit');
    const credits = dedupedTxns.filter((t) => t.type === 'credit');
    const totalDebited = Math.round(debits.reduce((s, t) => s + t.amount, 0) * 100) / 100;
    const totalCredited = Math.round(credits.reduce((s, t) => s + t.amount, 0) * 100) / 100;
    const netBilledCost = Math.max(0, Math.round((totalDebited - totalCredited) * 100) / 100);

    const isNotPicked = credits.some(
      (c) => /not picked/i.test(c.description) || /not picked/i.test(c.status)
    );

    // Leg-wise breakdown
    const forwardDebits = dedupedTxns.filter((t) => t.type === 'debit' && t.leg === 'forward');
    const forwardCredits = dedupedTxns.filter((t) => t.type === 'credit' && t.leg === 'forward');
    const forwardNet = Math.max(
      0,
      Math.round(
        (forwardDebits.reduce((s, t) => s + t.amount, 0) -
          forwardCredits.reduce((s, t) => s + t.amount, 0)) *
          100
      ) / 100
    );

    const rtoDebits = dedupedTxns.filter((t) => t.type === 'debit' && t.leg === 'rto');
    const rtoCredits = dedupedTxns.filter((t) => t.type === 'credit' && t.leg === 'rto');
    const rtoNet = Math.max(
      0,
      Math.round(
        (rtoDebits.reduce((s, t) => s + t.amount, 0) -
          rtoCredits.reduce((s, t) => s + t.amount, 0)) *
          100
      ) / 100
    );

    const forwardCharge = isNotPicked || netBilledCost === 0 ? 0 : forwardNet;

    // Pick best zone and weight
    const lastWithZone = [...dedupedTxns].reverse().find((t) => t.zone);
    const zone = lastWithZone?.zone;
    const lastWithWeight = [...dedupedTxns].reverse().find((t) => t.weight);
    const weight = lastWithWeight?.weight;

    const billingStatus =
      isNotPicked || netBilledCost === 0
        ? 'REFUNDED'
        : credits.length > 0
          ? 'PARTIALLY_REFUNDED'
          : 'BILLED';

    if (reverse) {
      await prisma.return.update({
        where: { id: reverse.id },
        data: { shippingCharge: netBilledCost, shippingCostSource: 'ACTUAL' },
      });
      matchedAwbs.add(awb);
      totalFreightBilled += netBilledCost;
      matchedOrders.push({
        orderId: reverse.orderId,
        waybillNumber: awb,
        amount: netBilledCost,
        status: isNotPicked ? 'Reverse Pickup Cancelled (₹0.00)' : 'Reverse Pickup Billed',
        city: zone ? `Zone ${zone}` : undefined,
      });
      continue;
    }

    if (!shipment) continue;

    const hasRtoLeg = rtoDebits.length > 0;
    const hasForwardLeg = forwardDebits.length > 0;

    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        walletTransactions: dedupedTxns as any,
        totalDebited,
        totalCredited,
        netBilledCost,
        ...(hasForwardLeg || isNotPicked ? { forwardCharge, shippingCostSource: 'ACTUAL' } : {}),
        ...(hasRtoLeg ? { rtoCharge: rtoNet, rtoChargeSource: 'ACTUAL' } : {}),
        shippingCostUpdatedAt: new Date(),
        ...(weight ? { billedWeightGrams: weight < 50 ? weight * 1000 : weight } : {}),
        ...(zone ? { chargedZone: zone } : {}),
        billingStatus,
        lastBilledAt: new Date(),
      },
    });

    if (shipment.orderId) {
      await prisma.order.update({
        where: { id: shipment.orderId },
        data: {
          actualShippingCost: netBilledCost,
          shippingAudited: true,
        },
      });
    }

    matchedAwbs.add(awb);
    if (shipment.orderId) await recordOrderAction(shipment.orderId, 'FREIGHT_RECONCILED', actor || (uploadedBy ? { email: uploadedBy } : undefined), {
      note: 'Freight costs reconciled from the uploaded Delhivery wallet report.', amount: netBilledCost,
      reference: `${fileName}:${awb}`,
    });
    totalFreightBilled += netBilledCost;
    matchedOrders.push({
      orderId: shipment.order?.id,
      shopifyOrderName: shipment.order?.shopifyOrderName,
      waybillNumber: awb,
      amount: netBilledCost,
      status:
        isNotPicked || netBilledCost === 0
          ? 'Refunded (₹0.00 Net)'
          : credits.length > 0
            ? `Billed (₹${netBilledCost} after credit)`
            : `Freight Debited (₹${netBilledCost})`,
      city: shipment.order?.customerCity || (zone ? `Zone ${zone}` : undefined),
    });
  }

  for (const awb of unmatchedAwbs) {
    if (!matchedAwbs.has(awb)) unmatched.push(awb);
  }

  if (walletSummary && (prisma as any).setting?.upsert) {
    await prisma.setting.upsert({
      where: { key: 'delhivery_wallet_summary' },
      create: {
        key: 'delhivery_wallet_summary',
        value: JSON.stringify({
          ...walletSummary,
          rechargesCount: walletRecharges.length,
          reconciledAt: new Date().toISOString(),
          status: 'CLOSING_RECONCILED',
        }),
      },
      update: {
        value: JSON.stringify({
          ...walletSummary,
          rechargesCount: walletRecharges.length,
          reconciledAt: new Date().toISOString(),
          status: 'CLOSING_RECONCILED',
        }),
      },
    });
  }

  const cleanFileName = fileName.replace(/\.[^/.]+$/, '');
  return saveImport(
    {
      kind: 'DELHIVERY_CHARGES',
      fileName,
      rowCount,
      matchedCount: matchedAwbs.size,
      unmatched,
      columns,
      notes,
      state: 'Completed',
      totalRemittance: Math.round(totalFreightBilled * 100) / 100,
      remittanceNumber: cleanFileName,
      remittanceDate: new Date().toISOString(),
      matchedOrders,
      extractedFiles: getExtractedFiles(sheets),
      storageMode: 'POSTGRESQL_RELATIONAL_DATA',
      zipStoredOnDisk: false,
      walletSummary,
      walletRecharges,
    },
    uploadedBy
  );
}

// ─── Gateway settlement (PhonePe / Easebuzz / GoKwik) ──────

const SETTLED_STATES = /(success|settled|processed|completed|paid|credited|captured)/i;
const UNSETTLED_STATES = /(pending|failed|cancelled|canceled|rejected|declined|reversed|dropped)/i;
const round2 = (n: number) => Math.round(n * 100) / 100;

function parseRawAmount(value?: string | null): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value)
    .trim()
    .replace(/^(rs\.?|inr|₹)\s*/i, '')
    .replace(/\s*(dr|cr)\.?$/i, '');
  if (!text) return null;
  const negative = /^\(.*\)$/.test(text) || /^-/.test(text);
  const digits = text.replace(/[^0-9.]/g, '');
  if (!digits || !/\d/.test(digits)) return null;
  const amount = parseFloat(digits);
  if (!Number.isFinite(amount)) return null;
  return negative ? -amount : amount;
}

function rowVal(row: Record<string, string>, ...keys: string[]): string {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== '') return String(row[key]).trim();
  }
  const byNorm = new Map<string, string>();
  for (const [k, v] of Object.entries(row)) {
    if (v !== undefined && v !== '') byNorm.set(k.toLowerCase().replace(/[^a-z0-9]/g, ''), String(v).trim());
  }
  for (const key of keys) {
    const hit = byNorm.get(key.toLowerCase().replace(/[^a-z0-9]/g, ''));
    if (hit) return hit;
  }
  return '';
}

export function normalizePhonePeInstrument(raw?: string | null): string | null {
  const s = (raw || '').trim();
  if (!s) return null;
  const up = s.toUpperCase();
  if (up === 'UPI_FULFILMENT' || up === 'UPI') return 'UPI';
  if (up === 'UPI_CC_FULFILMENT') return 'RuPay Credit Card UPI';
  if (up === 'PG_CC_FULFILMENT' || up === 'CREDIT_CARD') return 'Credit Card';
  if (up === 'PG_DC_FULFILMENT' || up === 'DEBIT_CARD') return 'Debit Card';
  if (up === 'PG_NB_FULFILMENT' || up === 'NET_BANKING') return 'NetBanking';
  if (up.includes('WALLET')) return 'Wallet';
  return s;
}

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const istYmdOf = (d: Date) => new Date(d.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

function swapDayMonthIst(d: Date): Date | null {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  if (month > 12 || day > 12 || month === day) return null;
  const time = ist.toISOString().slice(11, 19);
  const swapped = new Date(`${year}-${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}T${time}+05:30`);
  return Number.isNaN(swapped.getTime()) ? null : swapped;
}

/**
 * PhonePe exports use DD-MM-YYYY, which US-locale Excel swaps to M/D/YYYY on days <= 12.
 * PhonePeReferenceId (TYYMMDD...) gives the exact transaction date to un-swap reliably.
 */
function resolveGatewayDates(
  txnStr: string,
  settleStr: string,
  phonePeRef: string
): { txnDate: Date | null; settleDate: Date | null } {
  let txnDate = parseDateLoose(txnStr);
  let settleDate = parseDateLoose(settleStr);
  const refMatch = phonePeRef.match(/^T(\d{2})(\d{2})(\d{2})/i);
  if (refMatch) {
    const refYmd = `20${refMatch[1]}-${refMatch[2]}-${refMatch[3]}`;
    if (txnDate && istYmdOf(txnDate) !== refYmd) {
      const swappedTxn = swapDayMonthIst(txnDate);
      if (swappedTxn && istYmdOf(swappedTxn) === refYmd) txnDate = swappedTxn;
    } else if (!txnDate) {
      txnDate = new Date(`${refYmd}T00:00:00+05:30`);
    }
  }
  const anchor = txnDate || settleDate;
  if (settleDate && txnDate) {
    const diffDays = (Date.parse(istYmdOf(settleDate)) - Date.parse(istYmdOf(txnDate))) / 86_400_000;
    if (diffDays < 0 || diffDays > 10) {
      const swappedSettle = swapDayMonthIst(settleDate);
      if (swappedSettle) {
        const swappedDiff = (Date.parse(istYmdOf(swappedSettle)) - Date.parse(istYmdOf(txnDate))) / 86_400_000;
        if (swappedDiff >= 0 && swappedDiff <= 7) settleDate = swappedSettle;
      }
    }
  }
  return { txnDate: anchor ? txnDate : null, settleDate };
}

export async function importGatewaySettlement(
  fileName: string,
  sheets: ParsedSheet[],
  uploadedBy?: string,
  kind: ImportKind = 'PG_SETTLEMENT',
  actor?: AccountTrailActor,
  defaults: RemittanceDefaults = {}
): Promise<ImportResult> {
  const headers = sheets.flatMap((s) => s.headers);
  const hasPhonePeColumns = headers.some((h) => /phonepe|merchantreferenceid|bankreferenceno/i.test(h.replace(/\s+/g, '')));
  const columns = {
    order: pickColumn(headers, ORDER_COLUMN),
    transaction: pickColumn(headers, [
      /merchant trxn id|easebuzz trxn id|merchant transaction id|merchant reference id|merchantreferenceid|pg transaction id|phonepe reference id|phonepereferenceid|provider reference id|pg reference id|transaction id|txn ?id|txnid|trxn ?id/,
      /easepayid|payment id|^reference$/,
    ]),
    settlementRef: pickColumn(headers, [/settlement (id|ref|reference|number)|settlementid|payout (id|ref)/]),
    utr: pickColumn(headers, [/settlement utr|payout utr|bankreferenceno|bank reference no/, /^utr( no| number)?$|bank transaction id|bank utr|bank reference/, /utr|bank ref/]),
    date: pickColumn(headers, [/settlement date|settlementdate|settled (on|date)|payout (actual )?date|settlement time/, /^date$|date/]),
    txnDate: pickColumn(headers, [/transaction date|transactiondate/]),
    netAmount: pickColumn(headers, [
      /settlement amount|settled amount|net settlement|payout amount|payable amount|net payable|net amount|amount settled/,
      /^credit$|^net credit$/,
    ]),
    grossAmount: pickColumn(headers, [/transaction amount|gross amount|order amount|split amount/]),
    amount: undefined as string | undefined,
    fee: pickColumn(headers, [/total charges|service charge|\bfee\b|\bmdr\b|commission/]),
    tax: undefined as string | undefined,
    status: pickColumn(headers, [/settlement status|^status$|^state$/]),
    paymentType: pickColumn(headers, [/transaction type|payment type|paymenttype|^type$/]),
  };
  columns.amount = columns.netAmount || pickColumn(headers, [/^amount$|amount/]);
  // "Fee (incl. GST)" matches both patterns; never add the same column twice.
  columns.tax = pickColumn(
    headers.filter((h) => h !== columns.fee),
    [/total tax|gst|service tax|\btax\b/]
  );

  const notes: string[] = [];
  const unmatched: string[] = [];
  const settlementRefs = new Set(columns.settlementRef ? rowsOf(sheets).map(({ row }) => row[columns.settlementRef!]).filter(Boolean) : []);
  const fileUtrs = new Set(columns.utr ? rowsOf(sheets).map(({ row }) => row[columns.utr!]).filter(Boolean) : []);
  const settleDates = new Set(columns.date ? rowsOf(sheets).map(({ row }) => row[columns.date!]).filter(Boolean) : []);
  const multiBatchFile = settlementRefs.size > 1 || fileUtrs.size > 1 || settleDates.size > 1;
  const typedUtr = settlementRefs.size <= 1 && fileUtrs.size <= 1 && (!fileUtrs.size || fileUtrs.has(defaults.utr || '')) ? defaults.utr : undefined;
  if (defaults.utr && !typedUtr) notes.push('The typed UTR was not applied to this mixed settlement file. Correct individual order evidence.');
  if (!columns.order && !columns.transaction) {
    return saveImport(
      {
        kind,
        fileName,
        rowCount: 0,
        matchedCount: 0,
        unmatched: [],
        columns,
        notes: [`No order or transaction id column found. Columns in the file: ${headers.join(', ')}`],
        extractedFiles: getExtractedFiles(sheets),
        storageMode: 'POSTGRESQL_RELATIONAL_DATA',
        zipStoredOnDisk: false,
      },
      uploadedBy
    );
  }

  // One settlement can list an order more than once (split payments,
  // refund adjustments), so amounts and fees are summed per order.
  const perOrder = new Map<
    number,
    {
      orderName?: string;
      city?: string;
      amount: number;
      fee: number;
      utr: string;
      at: Date;
      ref: string;
      phonePeRef?: string;
      instrument?: string | null;
      isPhonePe?: boolean;
      currentProvider?: string | null;
      currentRef?: string | null;
      currentInstrument?: string | null;
    }
  >();
  const ambiguousOrders = new Set<number>();
  const matchedOrders: MatchedOrderSummary[] = [];
  const collectedSettledRows: Array<{
    batchKey: string;
    settlementDate: Date | null;
    orderId: number | null;
    shopifyOrderName: string | null;
    merchantTrxnId: string | null;
    easebuzzTrxnId: string | null;
    customerPhone: string | null;
    customerEmail: string | null;
    transactionDate: Date | null;
    transactionAmount: number;
    serviceCharge: number;
    gst: number;
    netAmount: number;
    bankUtr: string | null;
    status: string;
  }> = [];
  const collectedRefundRows: Array<{
    batchKey: string;
    settlementDate: Date | null;
    orderId: number | null;
    returnId: number | null;
    shopifyOrderName: string | null;
    refundId: string | null;
    merchantTrxnId: string | null;
    easebuzzTrxnId: string | null;
    refundAmount: number;
    settlementAmount: number;
    bankUtr: string | null;
    status: string;
  }> = [];

  const merchantMetaSheet =
    sheets.find((s) => s.metadata && Object.keys(s.metadata).length > 0 && String(s.metadata.bankLabel || '').toUpperCase() !== 'GOKWIK') ||
    sheets.find((s) => s.metadata && Object.keys(s.metadata).length > 0);
  const sheetMeta = merchantMetaSheet?.metadata || {};
  const cleanNameForId = fileName.replace(/#[^#]+$/, '');
  const strictDefaultRef = resolveCanonicalPayoutBatchId(fileName, sheetMeta.payoutRef, defaults.remittanceRef);
  const fileDefaultBatchRef = strictDefaultRef || '';
  const fallbackFileBatchId = cleanNameForId.replace(/\.[^.]+$/, '');

  let rowCount = 0;
  let skippedState = 0;
  let codRows = 0;
  let gokwikSplitRows = 0;
  let refundDebitsMatched = 0;
  let totalSettled = 0;
  let sawPhonePeFrom = false;
  for (const { row } of rowsOf(sheets)) {
    const rowBankLabel = rowVal(row, 'Bank label', 'Bank Label').toUpperCase();
    // Easebuzz split payouts include GoKwik's commission share (Axis Bank) alongside GKMERCHANT (ICICI).
    if (rowBankLabel === 'GOKWIK') {
      gokwikSplitRows++;
      continue;
    }
    const orderRef = (columns.order && row[columns.order]) || '';
    const txn = (columns.transaction && row[columns.transaction]) || '';
    if (!orderRef && !txn) continue;
    rowCount++;
    if (columns.status && row[columns.status]) {
      const statusText = String(row[columns.status]).trim();
      if (UNSETTLED_STATES.test(statusText) || !SETTLED_STATES.test(statusText)) {
        skippedState++;
        continue;
      }
    }

    const txnType = String(
      (columns.paymentType && row[columns.paymentType]) || rowVal(row, 'Transaction Type', 'PaymentType', 'Type') || ''
    ).toLowerCase();
    const debitVal = parseAmount(rowVal(row, 'Debit'));
    const isRefundDebit = /^(refund|reversal|chargeback|debit)/.test(txnType) || (debitVal !== null && debitVal > 0);
    const utr = (columns.utr && row[columns.utr]) || typedUtr || '';
    const rawMerchantTrxnId = rowVal(row, 'Merchant Trxn ID', 'Merchant Transaction ID', 'Merchant Reference ID', 'MerchantReferenceId', 'Merchant Order Id', 'txnid') || txn.trim();
    const rawEasebuzzTrxnId = rowVal(row, 'Easebuzz Trxn ID', 'easepayid', 'PhonePe Reference ID', 'PhonePeReferenceId', 'PhonePe Transaction Id', 'Provider Reference ID');
    const rawPhone = rowVal(row, 'Customer Phone', 'Phone');
    const rawEmail = rowVal(row, 'Customer Email', 'Email');
    const rawRefundId = rowVal(row, 'Refund ID');
    const rawRrn = rowVal(row, 'Transaction Reference Number', 'Transaction Reference No', 'ref_no');
    const rawUdf1 = rowVal(row, 'UDF1');
    const rawFrom = rowVal(row, 'From');
    const rawInstrument = rowVal(row, 'Instrument');
    if (/phonepe/i.test(rawFrom)) sawPhonePeFrom = true;
    const isPhonePeRow = kind === 'PHONEPE_SETTLEMENT' || hasPhonePeColumns || /^T\d{6,}/i.test(rawEasebuzzTrxnId) || /phonepe/i.test(rawFrom);

    const { txnDate: parsedTxnDate, settleDate: parsedSettleDate } = resolveGatewayDates(
      (columns.txnDate && row[columns.txnDate]) || rowVal(row, 'Transaction Date', 'TransactionDate', 'CreationDate'),
      (columns.date && row[columns.date]) || '',
      rawEasebuzzTrxnId
    );
    const at = parsedSettleDate || parsedTxnDate || new Date();
    const rowTxnDate = parsedTxnDate || at;
    const rowSettlementRef = (columns.settlementRef && row[columns.settlementRef]) || '';
    const useCanonicalPtBatch =
      Boolean(fileDefaultBatchRef && /^PT/.test(fileDefaultBatchRef)) &&
      Boolean(sheetMeta.payoutRef && rowSettlementRef === sheetMeta.payoutRef && !/^PT/i.test(rowSettlementRef));
    const rowBatchKey =
      (useCanonicalPtBatch ? fileDefaultBatchRef : rowSettlementRef) ||
      fileDefaultBatchRef ||
      (multiBatchFile ? utr || istYmdOf(at) : '') ||
      '';

    const order =
      (orderRef && (await findOrderByReference(orderRef))) ||
      (rawMerchantTrxnId && (await findOrderByReference(rawMerchantTrxnId))) ||
      (rawEasebuzzTrxnId && (await findOrderByReference(rawEasebuzzTrxnId))) ||
      (txn && (await findOrderByReference(txn))) ||
      (rawRrn && (await findOrderByReference(rawRrn))) ||
      (rawUdf1 && (await findOrderByReference(rawUdf1))) ||
      null;

    if (isRefundDebit) {
      const debitAmount = Math.abs(debitVal || (columns.amount ? parseAmount(row[columns.amount]) : null) || 0);

      if (!order) {
        unmatched.push(orderRef || txn);
        collectedRefundRows.push({
          batchKey: rowBatchKey,
          settlementDate: parsedSettleDate || at,
          orderId: null,
          returnId: null,
          shopifyOrderName: null,
          refundId: rawRefundId || null,
          merchantTrxnId: rawMerchantTrxnId || null,
          easebuzzTrxnId: rawEasebuzzTrxnId || null,
          refundAmount: debitAmount,
          settlementAmount: debitAmount,
          bankUtr: utr || null,
          status: 'UNMATCHED',
        });
        continue;
      }

      // Match settlement debit to the actual refunded return (never hijack a newly-opened return when an older refund settles):
      // 1) Exact match by Gateway Refund ARN / Shopify Refund ID
      // 2) Oldest already-processed return awaiting settlement
      // 3) Any already-processed return (duplicate/re-imported settlement row)
      // 4) Fallback to an open non-cancelled return only when NO processed return exists on the order
      let matchingReturn = rawRefundId
        ? await prisma.return.findFirst({
            where: {
              orderId: order.id,
              isExchange: false,
              returnStatus: { not: 'CANCELLED' },
              OR: [{ refundArn: rawRefundId }, { shopifyRefundId: rawRefundId }],
            },
            orderBy: { createdAt: 'asc' },
          })
        : null;
      if (!matchingReturn) {
        matchingReturn = await prisma.return.findFirst({
          where: {
            orderId: order.id,
            isExchange: false,
            returnStatus: { not: 'CANCELLED' },
            refundStatus: 'PROCESSED',
            OR: [{ refundGatewayStatus: null }, { refundGatewayStatus: { not: 'SETTLED' } }],
          },
          orderBy: { createdAt: 'asc' },
        });
      }
      if (!matchingReturn) {
        const anyProcessedReturn = await prisma.return.findFirst({
          where: {
            orderId: order.id,
            isExchange: false,
            returnStatus: { not: 'CANCELLED' },
            refundStatus: 'PROCESSED',
          },
          orderBy: { createdAt: 'desc' },
        });
        matchingReturn =
          anyProcessedReturn ||
          (await prisma.return.findFirst({
            where: {
              orderId: order.id,
              isExchange: false,
              returnStatus: { not: 'CANCELLED' },
              refundStatus: { not: 'PROCESSED' },
            },
            orderBy: { createdAt: 'asc' },
          }));
      }
      if (matchingReturn) {
        await prisma.return.update({
          where: { id: matchingReturn.id },
          data: {
            refundStatus: 'PROCESSED',
            refundAmount: matchingReturn.refundAmount ?? debitAmount,
            refundProcessedAt: matchingReturn.refundProcessedAt || at,
            ...(rawRefundId && !matchingReturn.refundArn ? { refundArn: rawRefundId } : {}),
            refundGatewayStatus: 'SETTLED',
            refundCreditedAt: matchingReturn.refundCreditedAt || at,
          },
        });
      }

      try {
        await prisma.order.update({
          where: { id: order.id },
          data: {
            ...(rawRefundId && !(order as any).refundArn ? { refundArn: rawRefundId } : {}),
            refundGatewayStatus: 'SETTLED',
            refundReferenceUpdatedAt: at,
          },
        });
      } catch {
        // Non-fatal: settlement trail still recorded below
      }

      await recordAccountTrailEvent({
        orderId: order.id,
        returnId: matchingReturn?.id || null,
        eventType: 'REFUND_SETTLED',
        actorType: 'SYSTEM',
        source: kind === 'GOKWIK_SETTLEMENT' ? 'GOKWIK_SETTLEMENT' : isPhonePeRow ? 'PHONEPE_SETTLEMENT' : 'PG_SETTLEMENT_REPORT',
        status: 'COMPLETED',
        amount: debitAmount,
        refundMode: 'ORIGINAL_PAYMENT_METHOD',
        externalReference: utr || null,
        note: `Gateway refund debited against settlement batch UTR ${utr || 'pending'}.`,
        metadata: { settlementRef: rowSettlementRef || utr || txn },
      });

      refundDebitsMatched++;
      totalSettled -= debitAmount;
      matchedOrders.push({
        orderId: order.id,
        shopifyOrderName: order.shopifyOrderName,
        amount: -debitAmount,
        utr: utr || null,
        status: 'Gateway refund debited',
        remittanceRef: utr,
        city: (order as any).city || row['City'] || row['city'] || undefined,
      });

      collectedRefundRows.push({
        batchKey: rowBatchKey,
        settlementDate: parsedSettleDate || at,
        orderId: order.id,
        returnId: matchingReturn?.id || null,
        shopifyOrderName: order.shopifyOrderName,
        refundId: rawRefundId || null,
        merchantTrxnId: rawMerchantTrxnId || null,
        easebuzzTrxnId: rawEasebuzzTrxnId || null,
        refundAmount: debitAmount,
        settlementAmount: debitAmount,
        bankUtr: utr || null,
        status: 'MATCHED',
      });
      continue;
    }

    const igstRaw = parseRawAmount(rowVal(row, 'IGST'));
    const cgstRaw = parseRawAmount(rowVal(row, 'CGST'));
    const sgstRaw = parseRawAmount(rowVal(row, 'SGST'));
    const hasSplitGst = igstRaw !== null || cgstRaw !== null || sgstRaw !== null;
    const splitGstSigned = (igstRaw || 0) + (cgstRaw || 0) + (sgstRaw || 0);
    const feeStr = rowVal(row, 'Service Charge') || (columns.fee ? row[columns.fee] : '');
    const feeSigned = parseRawAmount(feeStr) ?? 0;
    const explicitGstStr = rowVal(row, 'GST', 'Total Tax');
    const explicitGst = parseRawAmount(explicitGstStr);
    const taxColVal = columns.tax ? parseRawAmount(row[columns.tax]) : null;
    const gstSigned = explicitGst ?? (hasSplitGst ? splitGstSigned : taxColVal ?? 0);

    const explicitNet = columns.netAmount ? parseRawAmount(row[columns.netAmount]) : null;
    const explicitGross = columns.grossAmount ? parseRawAmount(row[columns.grossAmount]) : null;
    const genericAmt = explicitNet === null && columns.amount ? parseRawAmount(row[columns.amount]) : null;
    const absFeeRaw = Math.abs(feeSigned);
    const absGstRaw = Math.abs(gstSigned);

    // PhonePe settlement exports report gross order value in "Amount" and negative Fee/IGST/CGST/SGST.
    const genericIsGross =
      genericAmt !== null &&
      explicitNet === null &&
      (feeSigned < 0 ||
        gstSigned < 0 ||
        (isPhonePeRow && (absFeeRaw > 0 || absGstRaw > 0)) ||
        (order && order.totalAmount > 0 && Math.abs(genericAmt - order.totalAmount) <= 0.05 && (absFeeRaw > 0 || absGstRaw > 0)));

    let rawTxnAmt = 0;
    let rawSc = 0;
    let rawGst = 0;
    let rawNet: number | null = null;
    let totalRowFee = 0;

    if (genericIsGross && genericAmt !== null) {
      rawTxnAmt = round2(genericAmt);
      rawNet = round2(genericAmt - absFeeRaw - absGstRaw);
      totalRowFee = Math.max(0, round2(rawTxnAmt - rawNet));
      rawSc = round2(absFeeRaw);
      rawGst = Math.max(0, round2(totalRowFee - rawSc));
    } else {
      rawSc = round2(absFeeRaw);
      rawGst = round2(absGstRaw);
      totalRowFee = round2(rawSc + rawGst);
      rawNet = explicitNet !== null ? round2(explicitNet) : (genericAmt !== null ? round2(genericAmt) : null);
      rawTxnAmt = explicitGross !== null ? round2(explicitGross) : (rawNet !== null ? round2(rawNet + totalRowFee) : 0);
    }

    if (!order) {
      unmatched.push(orderRef || txn);
      collectedSettledRows.push({
        batchKey: rowBatchKey,
        settlementDate: parsedSettleDate || at,
        orderId: null,
        shopifyOrderName: null,
        merchantTrxnId: rawMerchantTrxnId || null,
        easebuzzTrxnId: rawEasebuzzTrxnId || null,
        customerPhone: rawPhone || null,
        customerEmail: rawEmail || null,
        transactionDate: rowTxnDate,
        transactionAmount: rawTxnAmt,
        serviceCharge: rawSc,
        gst: rawGst,
        netAmount: rawNet ?? 0,
        bankUtr: utr || null,
        status: 'UNMATCHED',
      });
      continue;
    }

    if (ambiguousOrders.has(order.id)) continue;
    const isC2P =
      Boolean((order as any).gokwikPaymentId) ||
      /c2p|prepaid|converted/i.test((order as any).tags || '');
    if (order.paymentMethod === 'COD' && !isC2P) {
      codRows++;
      continue;
    }

    if (rawNet === null || rawNet < 0) {
      unmatched.push(orderRef || txn);
      notes.push(`${orderRef || txn}: settlement amount missing/negative; review instead of inferring a credit.`);
      continue;
    }

    collectedSettledRows.push({
      batchKey: rowBatchKey,
      settlementDate: parsedSettleDate || at,
      orderId: order.id,
      shopifyOrderName: order.shopifyOrderName,
      merchantTrxnId: rawMerchantTrxnId || null,
      easebuzzTrxnId: rawEasebuzzTrxnId || null,
      customerPhone: rawPhone || null,
      customerEmail: rawEmail || null,
      transactionDate: rowTxnDate,
      transactionAmount: rawTxnAmt,
      serviceCharge: rawSc,
      gst: rawGst,
      netAmount: rawNet,
      bankUtr: utr || null,
      status: 'MATCHED',
    });

    const entry = perOrder.get(order.id) || {
      orderName: order.shopifyOrderName,
      city: (order as any).city || row['City'] || row['city'] || undefined,
      amount: 0,
      fee: 0,
      at: new Date(0),
      utr: '',
      ref: '',
      phonePeRef: rawEasebuzzTrxnId || undefined,
      instrument: normalizePhonePeInstrument(rawInstrument),
      isPhonePe: isPhonePeRow,
      currentProvider: (order as any).paymentProvider ?? null,
      currentRef: (order as any).paymentReference ?? null,
      currentInstrument: (order as any).paymentInstrument ?? null,
    };
    entry.amount += rawNet;
    entry.fee += totalRowFee;
    if (entry.utr && utr && entry.utr !== utr) {
      ambiguousOrders.add(order.id); perOrder.delete(order.id); unmatched.push(orderRef || txn);
      notes.push(`${orderRef || txn}: multiple bank UTRs for one order; requires reconciliation rather than overwriting one.`);
      continue;
    }
    if (utr) entry.utr = utr;
    if (!entry.phonePeRef && rawEasebuzzTrxnId) entry.phonePeRef = rawEasebuzzTrxnId;
    if (!entry.instrument) {
      const normalizedInst = normalizePhonePeInstrument(rawInstrument);
      if (normalizedInst) entry.instrument = normalizedInst;
    }
    if (isPhonePeRow) entry.isPhonePe = true;
    entry.ref = rowSettlementRef || defaults.remittanceRef || utr || txn || entry.ref;
    if (at && at > entry.at) entry.at = at;
    perOrder.set(order.id, entry);
  }

  let missingUtr = 0;
  let recordedCount = 0;
  let primaryUtr: string | null = null;

  for (const [orderId, entry] of perOrder) {
    if (!entry.utr) missingUtr++;
    if (!primaryUtr && entry.utr) primaryUtr = entry.utr;
    const amount = round2(entry.amount);
    if (amount) totalSettled += amount;

    matchedOrders.push({
      orderId,
      shopifyOrderName: entry.orderName,
      amount: amount || 0,
      utr: entry.utr || null,
      status: 'Payment settlement',
      remittanceRef: entry.ref,
      city: entry.city,
    });

    const sourceLabel =
      kind === 'GOKWIK_SETTLEMENT'
        ? 'GOKWIK_SETTLEMENT'
        : kind === 'PHONEPE_SETTLEMENT' || (kind === 'PG_SETTLEMENT' && entry.isPhonePe)
          ? 'PHONEPE_SETTLEMENT'
          : 'PG_SETTLEMENT_REPORT';

    try {
      await recordPaymentReceived(orderId, {
        receivedAt: entry.at.getTime() > 0 ? entry.at : new Date(),
        amount,
        utr: entry.utr || null,
        ref: entry.ref || null,
        source: sourceLabel,
        actor: actor || (uploadedBy ? { email: uploadedBy } : undefined),
        gatewayFee: round2(entry.fee),
      });
      if (entry.isPhonePe) {
        const metaUpdate: Record<string, string> = {};
        if (!entry.currentProvider) metaUpdate.paymentProvider = 'PhonePe';
        if (entry.phonePeRef && (!entry.currentRef || /^OMO/i.test(entry.currentRef))) metaUpdate.paymentReference = entry.phonePeRef;
        if (entry.instrument && !entry.currentInstrument) metaUpdate.paymentInstrument = entry.instrument;
        if (Object.keys(metaUpdate).length > 0 && typeof prisma.order?.update === 'function') {
          await prisma.order.update({ where: { id: orderId }, data: metaUpdate }).catch(() => undefined);
        }
      }
      recordedCount++;
    } catch (error: any) {
      totalSettled -= amount; matchedOrders.pop(); unmatched.push(entry.orderName || String(orderId));
      notes.push(`${entry.orderName || orderId}: bank evidence conflicts or could not be recorded; review this order.`);
      logger.warn('Gateway settlement row not recorded', { orderId, error: error.message });
    }
  }

  if (skippedState) notes.push(`${skippedState} row(s) were not settled yet (status column) and were skipped.`);
  if (codRows) notes.push(`${codRows} row(s) matched COD orders and were skipped; COD money comes from the Delhivery remittance.`);
  if (gokwikSplitRows) notes.push(`${gokwikSplitRows} GoKwik commission split row(s) (paid to GoKwik's bank account, not merchant ICICI) were skipped.`);
  if (missingUtr) notes.push(`${missingUtr} order(s) were matched but the file has no UTR for them.`);

  const isPhonePeBatch = kind === 'PHONEPE_SETTLEMENT' || hasPhonePeColumns || sawPhonePeFrom;
  const gatewayName = isPhonePeBatch ? 'PHONEPE' : (kind === 'GOKWIK_SETTLEMENT' || kind === 'PG_SETTLEMENT' ? 'EASEBUZZ' : 'OTHER');
  const defaultSingleBatchId =
    strictDefaultRef ||
    primaryUtr ||
    fallbackFileBatchId;

  const bankUtrFinal =
    primaryUtr ||
    typedUtr ||
    sheetMeta.utr ||
    defaults.utr ||
    null;

  // Group settlement lines into batches by Settlement ID / Bank UTR so multi-day exports create one batch per payout.
  const batchGroups = new Map<
    string,
    {
      settlementDate: Date | null;
      bankUtr: string | null;
      settledRows: typeof collectedSettledRows;
      refundRows: typeof collectedRefundRows;
    }
  >();
  const ensureGroup = (key: string, dt: Date | null, utrVal: string | null) => {
    const resolvedKey = key || defaultSingleBatchId;
    let g = batchGroups.get(resolvedKey);
    if (!g) {
      g = { settlementDate: dt, bankUtr: utrVal, settledRows: [], refundRows: [] };
      batchGroups.set(resolvedKey, g);
    } else {
      if (!g.settlementDate && dt) g.settlementDate = dt;
      if (!g.bankUtr && utrVal) g.bankUtr = utrVal;
    }
    return g;
  };
  for (const r of collectedSettledRows) ensureGroup(r.batchKey, r.settlementDate, r.bankUtr).settledRows.push(r);
  for (const r of collectedRefundRows) ensureGroup(r.batchKey, r.settlementDate, r.bankUtr).refundRows.push(r);
  if (batchGroups.size === 0) ensureGroup(defaultSingleBatchId, sheetMeta.payoutDate ? new Date(sheetMeta.payoutDate) : new Date(), bankUtrFinal);

  const isSingleGroup = batchGroups.size === 1;
  const sumRows = (rows: typeof collectedSettledRows, fn: (r: (typeof collectedSettledRows)[number]) => number) =>
    round2(rows.reduce((s, r) => s + fn(r), 0));

  try {
    for (const [batchId, grp] of batchGroups) {
      const grpUtr = grp.bankUtr || (isSingleGroup ? bankUtrFinal : null);
      const grpDate = (isSingleGroup && sheetMeta.payoutDate ? new Date(sheetMeta.payoutDate) : null) || grp.settlementDate || new Date();
      const grpGross = isSingleGroup && sheetMeta.totalAmount !== undefined
        ? sheetMeta.totalAmount
        : (sumRows(grp.settledRows, (r) => r.transactionAmount) || (isSingleGroup ? totalSettled : 0));
      const grpFee = isSingleGroup && sheetMeta.totalServiceCharge !== undefined
        ? sheetMeta.totalServiceCharge
        : sumRows(grp.settledRows, (r) => r.serviceCharge);
      const grpGst = isSingleGroup && sheetMeta.totalGst !== undefined
        ? sheetMeta.totalGst
        : sumRows(grp.settledRows, (r) => r.gst);
      const grpRefundAmt = isSingleGroup && sheetMeta.refundedAmount !== undefined
        ? sheetMeta.refundedAmount
        : round2(grp.refundRows.reduce((s, r) => s + r.settlementAmount, 0));
      const grpNet = isSingleGroup && sheetMeta.totalPayableAmount !== undefined
        ? sheetMeta.totalPayableAmount
        : (grp.settledRows.length > 0 || grp.refundRows.length > 0)
          ? round2(sumRows(grp.settledRows, (r) => r.netAmount) - grpRefundAmt)
          : round2(totalSettled);
      const grpMatchedIds = [...new Set(grp.settledRows.map((r) => r.orderId).filter((id): id is number => id !== null))];

      if (prisma.gatewaySettlementBatch) {
        const batchPayload = {
          settlementDate: grpDate,
          grossAmount: grpGross,
          feeAmount: grpFee,
          gstAmount: grpGst,
          netAmount: grpNet,
          bankUtr: grpUtr,
          orderCount: isSingleGroup && sheetMeta.settledTransactions !== undefined ? sheetMeta.settledTransactions : grp.settledRows.length,
          refundCount: isSingleGroup && sheetMeta.refundedTransactions !== undefined ? sheetMeta.refundedTransactions : grp.refundRows.length,
          refundAmount: grpRefundAmt,
          details: {
            ...sheetMeta,
            fileName,
            uploadedBy,
            matchedOrderIds: grpMatchedIds,
          },
        };
        await prisma.gatewaySettlementBatch.upsert({
          where: { batchId },
          create: {
            gateway: gatewayName,
            batchId,
            ...batchPayload,
          },
          update: batchPayload,
        });
      }

      if (prisma.gatewaySettlementOrder && grp.settledRows.length > 0) {
        await prisma.gatewaySettlementOrder.deleteMany({ where: { batchId } });
        await prisma.gatewaySettlementOrder.createMany({
          data: grp.settledRows.map((r) => ({
            batchId,
            orderId: r.orderId,
            shopifyOrderName: r.shopifyOrderName,
            merchantTrxnId: r.merchantTrxnId,
            easebuzzTrxnId: r.easebuzzTrxnId,
            customerPhone: r.customerPhone,
            customerEmail: r.customerEmail,
            transactionDate: r.transactionDate,
            transactionAmount: r.transactionAmount,
            serviceCharge: r.serviceCharge,
            gst: r.gst,
            netAmount: r.netAmount,
            bankUtr: r.bankUtr || grpUtr,
            status: r.status,
          })),
        });
      }

      if (prisma.gatewaySettlementRefund && grp.refundRows.length > 0) {
        await prisma.gatewaySettlementRefund.deleteMany({ where: { batchId } });
        await prisma.gatewaySettlementRefund.createMany({
          data: grp.refundRows.map((r) => ({
            batchId,
            orderId: r.orderId,
            returnId: r.returnId,
            shopifyOrderName: r.shopifyOrderName,
            refundId: r.refundId,
            merchantTrxnId: r.merchantTrxnId,
            easebuzzTrxnId: r.easebuzzTrxnId,
            refundAmount: r.refundAmount,
            settlementAmount: r.settlementAmount,
            bankUtr: r.bankUtr || grpUtr,
            status: r.status,
          })),
        });
      }
    }
  } catch (batchErr: any) {
    logger.warn('Could not persist GatewaySettlementBatch / lines to DB', { batchId: defaultSingleBatchId, error: batchErr.message });
    notes.push(`Settlement batch ${defaultSingleBatchId} database header could not be saved: ${batchErr.message}`);
  }

  return saveImport(
    {
      kind,
      fileName,
      rowCount,
      matchedCount: recordedCount + refundDebitsMatched,
      unmatched,
      columns,
      notes,
      totalRemittance: round2(totalSettled),
      bankTransactionId: bankUtrFinal,
      state: bankUtrFinal ? 'Completed' : 'Pending',
      matchedOrders,
      extractedFiles: getExtractedFiles(sheets),
      storageMode: 'POSTGRESQL_RELATIONAL_DATA',
      zipStoredOnDisk: false,
    },
    uploadedBy
  );
}

// ─── Partner Carrier Remittance (Amazon Shipping / Ekart / Generic) ─────

export async function importCarrierRemittance(
  carrierKind: ImportKind,
  fileName: string,
  sheets: ParsedSheet[],
  defaults: RemittanceDefaults = {},
  uploadedBy?: string,
  actor?: AccountTrailActor
): Promise<ImportResult> {
  const headers = sheets.flatMap((s) => s.headers);
  const columns = {
    awb: pickColumn(headers, AWB_COLUMN),
    order: pickColumn(headers, ORDER_COLUMN),
    utr: pickColumn(headers, [/^utr( no| number)?$/, /bank transaction id|bank txn|utr|bank ref|transaction ref|payout ref|utr no/]),
    remittance: pickColumn(headers, [/remittance (number|no|id|ref)/, /\bcrn\b|batch (id|no)|payout (id|number|ref|no)/]),
    amount: pickColumn(headers, [
      /remitted amount|remittance amount/,
      /amount payable/,
      /^cod amount$|cod amount/,
      /payout amount|net payout/,
      /net amount/,
      /^amount$|amount/,
    ]),
    date: pickColumn(headers, [/remittance (processed )?date|processed date|remitted (on|at|date)/, /payment date|payout date|settlement date|^date$|date/]),
  };

  const notes: string[] = [];
  const unmatched: string[] = [];
  const skippedDuplicates: string[] = [];
  const seenInBatch = new Set<string>();
  let rowCount = 0;
  let matchedCount = 0;
  let missingUtr = 0;

  if (!columns.awb && !columns.order) {
    return saveImport(
      {
        kind: carrierKind,
        fileName,
        rowCount: 0,
        matchedCount: 0,
        unmatched: [],
        skippedDuplicates: [],
        columns,
        notes: [`No Waybill / AWB or Order Number column found. Columns in the file: ${headers.join(', ')}`],
        extractedFiles: getExtractedFiles(sheets),
        storageMode: 'POSTGRESQL_RELATIONAL_DATA',
        zipStoredOnDisk: false,
      },
      uploadedBy
    );
  }

  const fallbackDate = parseDateLoose(defaults.remittedAt || '') || new Date();
  const refCount = new Set(columns.remittance ? rowsOf(sheets).map(({ row }) => row[columns.remittance!]).filter(Boolean) : []).size;
  const defaultUtr = refCount <= 1 ? defaults.utr : undefined;
  const defaultRef = defaults.remittanceRef || fileName.replace(/\.zip|\.csv|\.xlsx/i, '');

  let totalAmountRemitted = 0;
  const matchedOrders: MatchedOrderSummary[] = [];

  for (const { row } of rowsOf(sheets)) {
    const awb = (columns.awb ? row[columns.awb] : '').trim();
    const orderRef = (columns.order ? row[columns.order] : '').trim();
    if (!awb && !orderRef) continue;
    rowCount++;

    const trackingKey = awb || orderRef;
    if (seenInBatch.has(trackingKey)) {
      skippedDuplicates.push(`${trackingKey} (duplicate row in file)`);
      continue;
    }
    seenInBatch.add(trackingKey);

    const shipment = await prisma.shipment.findFirst({
      where: {
        OR: [
          ...(awb ? [{ waybillNumber: awb }] : []),
          ...(orderRef
            ? [
                { order: { shopifyOrderName: `#${orderRef.replace(/^#/, '')}` } },
                { order: { shopifyOrderName: orderRef.replace(/^#/, '') } },
              ]
            : []),
        ],
      },
      include: { order: true },
    });
    if (!shipment) {
      unmatched.push(awb || orderRef);
      continue;
    }

    if (shipment.codRemitted && shipment.codRemittedAmount && shipment.codRemittedAmount > 0) {
      skippedDuplicates.push(awb || orderRef);
      continue;
    }

    const utr = (columns.utr && row[columns.utr]) || defaultUtr || null;
    const ref = (columns.remittance && row[columns.remittance]) || defaultRef || null;
    const remittedAt = (columns.date && parseDateLoose(row[columns.date])) || fallbackDate;
    const fileAmount = columns.amount ? parseAmount(row[columns.amount]) : null;
    if (fileAmount === null || fileAmount < 0) { unmatched.push(trackingKey); notes.push(`${trackingKey}: no non-negative remittance amount; not inferred from the order.`); continue; }
    const amount: number = fileAmount;
    if (!utr) missingUtr++;
    totalAmountRemitted += amount;

    matchedOrders.push({
      orderId: shipment.order?.id,
      shopifyOrderName: shipment.order?.shopifyOrderName,
      waybillNumber: shipment.waybillNumber || awb,
      amount,
      utr,
      status: shipment.order?.status || 'Unknown',
      remittanceRef: ref,
      city: row['City'] || row['city'],
    });

    if (shipment.order) {
      try {
      await recordPaymentReceived(shipment.order.id, {
        receivedAt: remittedAt,
        amount,
        utr,
        ref,
        source: carrierKind.endsWith('_REMITTANCE') ? carrierKind : `${carrierKind}_REMITTANCE`,
        actor: actor || (uploadedBy ? { email: uploadedBy } : undefined),
        deliveredAt: shipment.order.deliveredAt || remittedAt,
      });
      } catch (error: any) {
        totalAmountRemitted -= amount; matchedOrders.pop(); unmatched.push(trackingKey);
        notes.push(`${trackingKey}: bank evidence conflicts or could not be recorded; review this order.`);
        logger.warn('Carrier remittance row not recorded', { orderId: shipment.order.id, error: error.message });
        continue;
      }
    }
    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        codCollected: true,
        codCollectedAt: shipment.codCollectedAt || remittedAt,
        codRemitted: true,
        codRemittedAt: remittedAt,
        codRemittanceRef: ref || utr || `${carrierKind}-REMITTANCE`,
        codRemittedAmount: amount,
      },
    });
    matchedCount++;
  }

  if (missingUtr) notes.push(`${missingUtr} order(s) had no UTR in the file.`);
  if (skippedDuplicates.length > 0) {
    notes.push(`${skippedDuplicates.length} tracking ID(s) were skipped because they were already remitted or duplicated.`);
  }

  return saveImport(
    {
      kind: carrierKind,
      fileName,
      rowCount,
      matchedCount,
      unmatched,
      skippedDuplicates,
      remittanceNumber: defaultRef,
      remittanceDate: fallbackDate.toISOString().slice(0, 10),
      bankTransactionId: defaultUtr || null,
      state: defaultUtr ? 'Completed' : 'Pending',
      totalRemittance: Math.round(totalAmountRemitted * 100) / 100,
      matchedOrders,
      columns,
      notes,
      extractedFiles: getExtractedFiles(sheets),
      storageMode: 'POSTGRESQL_RELATIONAL_DATA',
      zipStoredOnDisk: false,
    },
    uploadedBy
  );
}

export const CORRUPT_METADATA_TRXN_RE =
  /^(TRANSACTION DETAILS|Total Transactions|Settled Transactions|Refunded Transactions|Bank|IFSC Code|Account Number|NEFT Ref|Payout Type|Bank Label|Loan Repayment|Lending Service|Express Service|Express GST|Total Payable)/i;

/**
 * Re-match previously UNMATCHED GatewaySettlementOrder rows against orders that
 * arrived in the OMS later (e.g. delayed Shopify sync) or became uniquely matchable
 * once duplicate draft clones were excluded. Idempotent via recordPaymentReceived.
 */
export async function reconcileUnmatchedSettlementOrders(): Promise<{ checked: number; matched: number; errors: number }> {
  if (!(prisma as any).gatewaySettlementOrder?.findMany) return { checked: 0, matched: 0, errors: 0 };
  const rows = await prisma.gatewaySettlementOrder.findMany({
    where: { status: 'UNMATCHED', orderId: null },
    take: 250,
    orderBy: { createdAt: 'desc' },
  });
  let matched = 0;
  let errors = 0;
  for (const row of rows) {
    const mt = (row.merchantTrxnId || '').trim();
    const et = (row.easebuzzTrxnId || '').trim();
    const validMt = Boolean(mt && !CORRUPT_METADATA_TRXN_RE.test(mt));
    const validEt = Boolean(et && !CORRUPT_METADATA_TRXN_RE.test(et));
    if (!validMt && !validEt) continue;
    const order = (validMt && (await findOrderByReference(mt))) || (validEt && (await findOrderByReference(et))) || null;
    if (!order || isCloneOrDraftPaymentOrder(order as any)) continue;
    const isC2P = Boolean((order as any).gokwikPaymentId) || /c2p|prepaid|converted/i.test((order as any).tags || '');
    if (order.paymentMethod === 'COD' && !isC2P) continue;
    try {
      const net = Number(row.netAmount || 0);
      const fee = Math.round((Number(row.serviceCharge || 0) + Number(row.gst || 0)) * 100) / 100;
      await recordPaymentReceived(order.id, {
        receivedAt: row.transactionDate || row.createdAt || new Date(),
        amount: net,
        utr: row.bankUtr || null,
        ref: row.batchId || row.bankUtr || null,
        source: 'GOKWIK_SETTLEMENT',
        gatewayFee: fee > 0 ? fee : null,
      });
      await prisma.gatewaySettlementOrder.update({
        where: { id: row.id },
        data: { orderId: order.id, shopifyOrderName: order.shopifyOrderName, status: 'MATCHED' },
      });
      if ((prisma as any).gatewaySettlementBatch?.findUnique) {
        const batch = await prisma.gatewaySettlementBatch.findUnique({ where: { batchId: row.batchId } });
        if (batch) {
          const details = ((batch.details as any) || {}) as Record<string, any>;
          const ids: number[] = Array.isArray(details.matchedOrderIds) ? details.matchedOrderIds : [];
          if (!ids.includes(order.id)) {
            await prisma.gatewaySettlementBatch.update({
              where: { batchId: row.batchId },
              data: { details: { ...details, matchedOrderIds: [...ids, order.id] } },
            });
          }
        }
      }
      matched++;
    } catch (err: any) {
      errors++;
      logger.warn('Could not rematch GatewaySettlementOrder row', { rowId: row.id, orderId: order.id, error: err.message });
    }
  }
  return { checked: rows.length, matched, errors };
}

/**
 * Detect manual Shopify draft/exchange orders that copied a parent GoKwik order's
 * payment IDs (e.g. #26YOU6084 -> #26YOU5970, #26YOU6156 -> #26YOU6063).
 * Clears the copied gateway reference columns on the draft clone (keeping additionalDetails
 * intact) and marks paymentVerificationSource = `duplicate_draft_of:<parent>` so the
 * single bank settlement stays exclusively on the parent without double-counting.
 */
export async function linkDuplicateDraftOrders(): Promise<{ checked: number; linked: number }> {
  const drafts = await prisma.order.findMany({
    where: {
      sourceName: 'shopify_draft_order',
      paymentReceivedAt: null,
      paymentReceivedUtr: null,
      OR: [
        { gokwikPaymentId: { not: null } },
        { paymentProviderPaymentId: { not: null } },
      ],
    },
    select: {
      id: true,
      shopifyOrderId: true,
      shopifyOrderName: true,
      gokwikPaymentId: true,
      paymentProviderPaymentId: true,
      paymentVerificationSource: true,
    },
    take: 250,
  });
  let linked = 0;
  for (const draft of drafts) {
    if (isDuplicateDraftPaymentOrder(draft)) continue;
    const refs = [
      ...(draft.gokwikPaymentId ? [{ gokwikPaymentId: draft.gokwikPaymentId }] : []),
      ...(draft.paymentProviderPaymentId ? [{ paymentProviderPaymentId: draft.paymentProviderPaymentId }] : []),
    ];
    if (!refs.length) continue;
    const parents = await prisma.order.findMany({
      where: {
        id: { not: draft.id },
        sourceName: { not: 'shopify_draft_order' },
        OR: refs,
      },
      select: { id: true, shopifyOrderName: true, gokwikPaymentId: true, paymentProviderPaymentId: true },
      take: 2,
    });
    if (parents.length !== 1) continue;
    const parent = parents[0];
    await prisma.order.update({
      where: { id: draft.id },
      data: {
        gokwikPaymentId: null,
        paymentProviderPaymentId: null,
        paymentReference: null,
        paymentVerificationSource: `duplicate_draft_of:${parent.shopifyOrderName}`,
      },
    });
    await recordAccountTrailEvent({
      orderId: draft.id,
      eventType: 'DUPLICATE_PAYMENT_REF_LINKED',
      actorType: 'SYSTEM',
      source: 'ACCOUNTS_MAINTENANCE',
      status: 'COMPLETED',
      note: `Draft/replacement order copied payment reference from ${parent.shopifyOrderName}; bank settlement belongs to ${parent.shopifyOrderName} (not double-counted).`,
      metadata: {
        parentOrderId: parent.id,
        parentOrderName: parent.shopifyOrderName,
        copiedGokwikPaymentId: draft.gokwikPaymentId,
        copiedPaymentProviderPaymentId: draft.paymentProviderPaymentId,
      },
    }).catch(() => null);
    linked++;
  }
  return { checked: drafts.length, linked };
}

/**
 * Direct Live API Sync for Velocity COD Remittances, Bank UTRs & Wallet Charges.
 * Pulls statement data from the Velocity API and automatically reconciles
 * orders in the database without requiring manual spreadsheet downloads/uploads.
 */
export async function syncVelocityRemittance(
  actor?: AccountTrailActor,
  params?: { startDate?: string; endDate?: string; awbs?: string[]; lookbackDays?: number }
): Promise<ImportResult> {
  const { velocityFinancialSyncService } = await import('../velocity/velocity-financial-sync.service');
  const syncRes = await velocityFinancialSyncService.syncVelocityFinancials({
    actor,
    startDate: params?.startDate,
    endDate: params?.endDate,
    awbs: params?.awbs,
    lookbackDays: params?.lookbackDays,
  });

  const defaultUtr = syncRes.matchedOrders.find((m) => m.utr)?.utr || null;
  const fileName = `Velocity-Auto-Sync-${new Date().toISOString().slice(0, 10)}`;

  return {
    importId: syncRes.importId,
    kind: 'VELOCITY_REMITTANCE',
    fileName,
    rowCount: syncRes.awbsChecked,
    matchedCount: syncRes.matchedCount,
    unmatched: syncRes.unmatchedAwbs,
    skippedDuplicates: [],
    remittanceNumber: `VEL-BATCH-${Date.now()}`,
    remittanceDate: new Date().toISOString().slice(0, 10),
    bankTransactionId: defaultUtr,
    state: defaultUtr ? 'Completed' : 'Pending',
    totalRemittance: syncRes.totalRemittanceAmount,
    matchedOrders: syncRes.matchedOrders.map((m) => ({
      orderId: m.orderId,
      shopifyOrderName: m.shopifyOrderName,
      waybillNumber: m.waybillNumber,
      amount: m.remittedAmount ?? m.codAmount,
      utr: m.utr || null,
      remittanceRef: m.remittanceRef || null,
      city: m.city,
      status: m.status,
    })),
    columns: {
      awb: 'awb',
      utr: 'utr_no',
      remittance: 'remittance_ref',
      amount: 'cod_amount',
      date: 'remittance_date',
      charges: 'shipping_charges',
    },
    notes: syncRes.notes,
  };
}

