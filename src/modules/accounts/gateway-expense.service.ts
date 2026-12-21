/**
 * Payment Gateway Expense Accounting & Settlement Reconciliation Service
 *
 * Implements strict fee segregation and deduplication for:
 * - GoKwik (Checkout Aggregator) vs Easebuzz (Payment Processing Partner)
 * - PhonePe Direct Gateway
 *
 * Core Invariant:
 * Gross Collection (Clearing Credit) = Bank Receipt (Debit) + MDR Expense (Debit) + Input GST (Debit)
 * Sales revenue is NEVER reduced by gateway processing deductions.
 */

import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { ledgerService } from './ledger.service';
import { gstService } from './gst.service';

export interface RawGatewaySettlementRow {
  orderReference: string; // #26YOU5754, 26YOU5754, or shopifyOrderId
  gateway: 'EASEBUZZ' | 'GOKWIK' | 'PHONEPE';
  transactionId: string;
  paymentId?: string;
  grossAmount: number;
  mdrFee: number;
  gstOnFee: number;
  netCredit: number;
  batchId: string;
  bankUtr?: string;
  settlementDate: Date;
  isPlatformFeeSeparate?: boolean;
  platformFee?: number;
}

export interface GatewayReconciliationResult {
  batchId: string;
  gateway: string;
  ordersProcessed: number;
  totalGross: number;
  totalMdrFee: number;
  totalFeeGst: number;
  totalNetCredit: number;
  bankUtr?: string;
  journalEntryId?: number;
}

export class GatewayExpenseService {
  /**
   * Reconcile and post a payment gateway settlement batch.
   * Enforces deduplication between GoKwik checkout events and Easebuzz processing fee records.
   */
  public async reconcileAndPostBatch(
    gateway: 'EASEBUZZ' | 'GOKWIK' | 'PHONEPE',
    batchId: string,
    settlementDate: Date,
    rows: RawGatewaySettlementRow[],
    bankUtr?: string
  ): Promise<GatewayReconciliationResult> {
    if (!rows.length) {
      throw new Error(`Empty settlement batch ${batchId}`);
    }

    // Validate source figures before modifying orders, settlement batches or journal entries.
    const uniqueRows = rows.filter((row, index) => rows.findIndex((other) => other.transactionId === row.transactionId) === index);
    const values = uniqueRows.flatMap((row) => [row.grossAmount, row.mdrFee, row.gstOnFee, row.netCredit]);
    if (uniqueRows.some((row) => row.gateway !== gateway || row.batchId !== batchId || !row.transactionId.trim()) ||
        values.some((value) => !Number.isFinite(value) || value < 0)) {
      throw new Error(`Invalid provider, transaction ID or monetary values in gateway settlement batch ${batchId}`);
    }
    const sourceGross = Math.round(uniqueRows.reduce((sum, row) => sum + row.grossAmount, 0) * 100) / 100;
    const sourceFees = Math.round(uniqueRows.reduce((sum, row) => sum + row.mdrFee + row.gstOnFee, 0) * 100) / 100;
    const sourceNet = Math.round(uniqueRows.reduce((sum, row) => sum + row.netCredit, 0) * 100) / 100;
    if (Math.abs(sourceGross - sourceFees - sourceNet) > 0.05) {
      throw new Error(`Gateway settlement ${batchId} has a source amount discrepancy: gross ₹${sourceGross}, deductions ₹${sourceFees}, reported net ₹${sourceNet}. Review before posting.`);
    }

    const period = ledgerService.toPeriod(settlementDate);
    const existingClose = await prisma.monthlyClosingSnapshot.findUnique({ where: { period } });
    if (existingClose?.status === 'CLOSED') {
      throw new Error(`Cannot reconcile gateway batch ${batchId}: accounting period ${period} is CLOSED.`);
    }

    let totalGross = 0;
    let totalMdrFee = 0;
    let totalFeeGst = 0;
    let totalNetCredit = 0;
    let matchedGrossAmount = 0;
    const matchedOrderIds: number[] = [];

    // Deduplication tracker: prevent double-booking if both GoKwik and Easebuzz report the same transaction
    const seenTxnIds = new Set<string>();

    for (const r of rows) {
      if (seenTxnIds.has(r.transactionId)) {
        logger.warn('Duplicate transaction in gateway batch skipped', {
          batchId,
          transactionId: r.transactionId,
          orderRef: r.orderReference,
        });
        continue;
      }
      seenTxnIds.add(r.transactionId);

      // Resolve order in database
      const cleanRef = r.orderReference.replace(/^#/, '');
      const order = await prisma.order.findFirst({
        where: {
          OR: [
            { shopifyOrderName: cleanRef },
            { shopifyOrderName: `#${cleanRef}` },
            { shopifyOrderId: cleanRef },
            { paymentProviderPaymentId: r.paymentId || r.transactionId },
            { gatewayTransactionId: r.transactionId },
          ],
        },
      });

      if (order) {
        matchedOrderIds.push(order.id);
        matchedGrossAmount += r.grossAmount;

        // Update order payment tracking fields
        const totalFeeDeduction = r.mdrFee + r.gstOnFee;
        await prisma.order.update({
          where: { id: order.id },
          data: {
            paymentReceivedAt: r.settlementDate,
            paymentReceivedAmount: r.netCredit,
            paymentReceivedUtr: r.bankUtr || bankUtr || order.paymentReceivedUtr,
            paymentReceivedRef: batchId,
            paymentReceivedSource: `PG_${gateway}`,
            gatewayFee: totalFeeDeduction,
            // paymentVerified remains false until confirmed by bank statement line per reconciliation rule
          },
        });
      }

      totalGross += r.grossAmount;
      totalMdrFee += r.mdrFee;
      totalFeeGst += r.gstOnFee;
      totalNetCredit += r.netCredit;
    }

    // Round to 2 decimals
    totalGross = Math.round(totalGross * 100) / 100;
    totalMdrFee = Math.round(totalMdrFee * 100) / 100;
    totalFeeGst = Math.round(totalFeeGst * 100) / 100;
    totalNetCredit = Math.round(totalNetCredit * 100) / 100;

    // Verify mathematical equality: Net = Gross - Fees - GST
    const calculatedNet = Math.round((totalGross - totalMdrFee - totalFeeGst) * 100) / 100;
    let batchStatus: 'SETTLED' | 'NEEDS_REVIEW' = 'SETTLED';
    if (Math.abs(calculatedNet - totalNetCredit) > 0.05) {
      logger.warn('Settlement batch net credit discrepancy detected against calculated net', {
        batchId,
        reportedNet: totalNetCredit,
        calculatedNet,
        diff: Math.abs(calculatedNet - totalNetCredit),
      });
      // Retain reported net credit from merchant statement to avoid bank ledger drift
      batchStatus = 'NEEDS_REVIEW';
    }

    // Save or update GatewaySettlementBatch entity
    await prisma.gatewaySettlementBatch.upsert({
      where: { batchId },
      create: {
        gateway,
        batchId,
        settlementDate,
        grossAmount: totalGross,
        feeAmount: totalMdrFee,
        gstAmount: totalFeeGst,
        netAmount: totalNetCredit,
        bankUtr: bankUtr || rows[0]?.bankUtr || null,
        orderCount: matchedOrderIds.length,
        details: {
          matchedOrderIds,
          rowCount: rows.length,
        },
      },
      update: {
        grossAmount: totalGross,
        feeAmount: totalMdrFee,
        gstAmount: totalFeeGst,
        netAmount: totalNetCredit,
        bankUtr: bankUtr || rows[0]?.bankUtr || null,
        orderCount: matchedOrderIds.length,
        details: {
          matchedOrderIds,
          rowCount: rows.length,
        },
      },
    });

    // Post double-entry journal voucher in General Ledger
    const journalEntry = await ledgerService.postGatewaySettlement({
      gateway,
      batchId,
      grossAmount: totalGross,
      feeAmount: totalMdrFee,
      feeGst: totalFeeGst,
      netBankCredit: totalNetCredit,
      bankUtr: bankUtr || rows[0]?.bankUtr,
      settlementDate,
      period,
      orderIds: matchedOrderIds,
      matchedGrossAmount: Math.round(matchedGrossAmount * 100) / 100,
    });

    logger.info('Gateway settlement batch posted to ledger', {
      batchId,
      gateway,
      orders: matchedOrderIds.length,
      netBankCredit: totalNetCredit,
      voucherId: journalEntry.id,
    });

    return {
      batchId,
      gateway,
      ordersProcessed: matchedOrderIds.length,
      totalGross,
      totalMdrFee,
      totalFeeGst,
      totalNetCredit,
      bankUtr: bankUtr || rows[0]?.bankUtr,
      journalEntryId: journalEntry.id,
    };
  }

  /**
   * Helper to parse Easebuzz settlement CSV/Excel records.
   */
  public parseEasebuzzRows(rows: any[], batchId: string, settlementDate: Date, bankUtr?: string): RawGatewaySettlementRow[] {
    return rows.map((r) => {
      const gross = parseFloat(r['Transaction Amount'] || r['Gross Amount'] || r['amount'] || r['Order Amount'] || '0');
      const fee = parseFloat(r['Service Charge'] || r['MDR'] || r['Fee'] || '0');
      const gst = parseFloat(r['GST'] || r['Service Tax'] || '0');
      const net = parseFloat(r['Settlement Amount'] || r['Net Amount'] || '0') || (gross - fee - gst);
      const orderRef = String(r['Merchant Trxn ID'] || r['Merchant Ref'] || r['Order ID'] || r['txnid'] || '').trim();

      return {
        orderReference: orderRef,
        gateway: 'EASEBUZZ' as const,
        transactionId: String(r['Easebuzz Trxn ID'] || r['Easebuzz ID'] || r['Transaction ID'] || r['easepayid'] || orderRef),
        paymentId: String(r['Payment ID'] || ''),
        grossAmount: gross,
        mdrFee: fee,
        gstOnFee: gst,
        netCredit: net,
        batchId,
        bankUtr: String(r['Settlement UTR'] || r['UTR'] || r['Bank UTR'] || bankUtr || '').trim() || undefined,
        settlementDate,
      };
    }).filter((r) => r.grossAmount > 0 && Boolean(r.orderReference));
  }

  /**
   * Helper to parse PhonePe settlement CSV/Excel records.
   */
  public parsePhonePeRows(rows: any[], batchId: string, settlementDate: Date, bankUtr?: string): RawGatewaySettlementRow[] {
    const pick = (norm: Record<string, any>, ...keys: string[]) => {
      for (const k of keys) {
        const v = norm[k.toLowerCase().replace(/[^a-z0-9]/g, '')];
        if (v !== undefined && v !== null && v !== '') return v;
      }
      return undefined;
    };
    const num = (v: unknown) => {
      const parsed = parseFloat(String(v ?? '').replace(/[₹,\s]/g, ''));
      return Number.isFinite(parsed) ? parsed : 0;
    };
    const r2 = (n: number) => Math.round(n * 100) / 100;

    return rows.flatMap((r) => {
      const norm: Record<string, any> = {};
      for (const [k, v] of Object.entries(r || {})) norm[k.toLowerCase().replace(/[^a-z0-9]/g, '')] = v;

      const txnType = String(pick(norm, 'TransactionType', 'Transaction Type', 'Type') ?? '').trim().toUpperCase();
      if (/(REFUND|REVERSAL|CHARGEBACK|DEBIT)/.test(txnType)) return [];

      const gross = num(pick(norm, 'Amount', 'Transaction Amount'));
      if (gross <= 0) return [];

      const rawFee = Math.abs(num(pick(norm, 'Fee', 'MDR', 'Service Charge')));
      const explicitTax = Math.abs(num(pick(norm, 'Tax', 'GST', 'GST on Fee')));
      const rawGst = explicitTax || (
        Math.abs(num(pick(norm, 'IGST'))) +
        Math.abs(num(pick(norm, 'CGST'))) +
        Math.abs(num(pick(norm, 'SGST')))
      );
      const explicitNetRaw = pick(norm, 'Net Settlement', 'Net Amount', 'Settlement Amount');
      const explicitNet = explicitNetRaw !== undefined ? num(explicitNetRaw) : undefined;
      if (explicitNet !== undefined && explicitNet < 0) return [];

      const netCredit = r2(explicitNet !== undefined ? explicitNet : (gross - rawFee - rawGst));
      const orderRef = String(pick(norm, 'MerchantReferenceId', 'Merchant Reference Id', 'Merchant Order Id', 'Order ID') ?? '').trim();
      if (!orderRef || netCredit < 0) return [];

      return [{
        orderReference: orderRef,
        gateway: 'PHONEPE' as const,
        transactionId: String(pick(norm, 'PhonePeReferenceId', 'PhonePe Reference Id', 'PhonePe Transaction Id', 'Transaction ID', 'Payment ID') ?? orderRef),
        grossAmount: r2(gross),
        mdrFee: r2(rawFee),
        gstOnFee: r2(rawGst),
        netCredit,
        batchId,
        bankUtr: String(pick(norm, 'BankReferenceNo', 'Bank Reference No', 'UTR', 'Bank Reference') ?? bankUtr ?? '').trim() || undefined,
        settlementDate,
      }];
    });
  }
}

export const gatewayExpenseService = new GatewayExpenseService();
