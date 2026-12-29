/**
 * Gmail Settlement Sync Service
 *
 * Automatically monitors, fetches, and reconciles payment gateway payout emails
 * (e.g. daily Easebuzz / GoKwik Settlement Reports with attached CSV / Excel / ZIP exports).
 *
 * Leakproof design guarantees:
 * 1. Full backlog pagination (default 500 messages, scoped by startDate) instead of a 50-email cutoff.
 * 2. Multi-message thread expansion (`threads.get`) so multiple payout emails sharing a single
 *    Gmail thread on the same day (same subject, distinct Payout IDs) are NEVER missed even if
 *    already opened/read or skipped by a search nuance.
 * 3. Recursive MIME + forwarded `message/rfc822` + inline `body.data` + Content-Disposition parsing.
 * 4. Strict case-sensitive Easebuzz Payout ID extraction + IST (`Asia/Kolkata`) startDate boundary.
 * 5. Atomic per-message marking: partial attachment failures keep the email unmarked & UNREAD so
 *    failed attachments retry cleanly without duplicating already-imported batches.
 * 6. Inbuilt coverage audit (`auditSettlementCoverage`) & self-healing (`auditMissed: true`) comparing
 *    Gmail messages/threads, `GatewaySettlementBatch`, and unsettled Easebuzz prepaid orders.
 */

import axios, { AxiosInstance } from 'axios';
import { config } from '../../config';
import logger from '../../utils/logger';
import prisma from '../../database/prisma';
import { readSpreadsheet } from './spreadsheet';
import { isExchangeReplacement } from './accounts-helpers';
import {
  CORRUPT_METADATA_TRXN_RE,
  importGatewaySettlement,
  linkDuplicateDraftOrders,
  reconcileUnmatchedSettlementOrders,
  resolveCanonicalPayoutBatchId,
} from './reconciliation.service';

export const LAST_GMAIL_SYNC_KEY = 'gmail_settlement_last_sync';

export interface GmailSettlementSyncResult {
  success: boolean;
  configured: boolean;
  emailsScanned: number;
  emailsProcessed: number;
  settlementsImported: number;
  matchedOrdersCount: number;
  refundsDebitedCount: number;
  totalAmountSettled: number;
  threadsExpanded?: number;
  siblingMessagesFound?: number;
  skippedAlreadyImported?: number;
  results: Array<{
    messageId: string;
    threadId?: string;
    subject: string;
    fileName: string;
    batchId?: string | null;
    utr?: string | null;
    matchedCount: number;
    rowCount: number;
  }>;
  failedMessages?: Array<{
    messageId: string;
    threadId?: string;
    subject: string;
    fileName?: string;
    reason: string;
  }>;
  errors: string[];
}

export interface GmailSettlementAuditReport {
  generatedAt: string;
  configured: boolean;
  startDate: string;
  query: string;
  gmail: {
    messagesChecked: number;
    threadsChecked: number;
    multiMessageThreads: number;
    totalAttachments: number;
    importedCount: number;
    missingCount: number;
    missingFromDb: Array<{
      messageId: string;
      threadId: string;
      subject: string;
      emailDate: string;
      payoutIds: string[];
      fileNames: string[];
      reason: 'NOT_PROCESSED' | 'MARKED_PROCESSED_WITHOUT_BATCH' | 'NO_READABLE_ATTACHMENT';
    }>;
    errors: string[];
  };
  oms: {
    unsettledPrepaidOrdersCount: number;
    unsettledPrepaidOrders: Array<{
      orderId: number;
      shopifyOrderName: string;
      customerName: string;
      totalAmount: number;
      status: string;
      paymentGateway: string | null;
      shopifyCreatedAt: string | null;
      deliveredAt: string | null;
    }>;
    batchesMissingUtrCount: number;
    unmatchedSettlementRowsCount?: number;
    duplicateDraftOrders?: Array<{
      orderId: number;
      shopifyOrderName: string;
      parentOrderName: string;
      totalAmount: number;
    }>;
  };
  lastSync: Record<string, any> | null;
  healthy: boolean;
}

interface ExtractedAttachment {
  partId: string;
  filename: string;
  attachmentId?: string;
  inlineData?: string;
  mimeType: string;
}

export function toIstYmd(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Extracts a genuine uppercase Easebuzz Payout ID (e.g. `PTV179J56Z`, `PTGN2GD6CO`).
 * Avoids case-insensitive false matches against words like `receipt2` or `attempt1`.
 */
export function extractEasebuzzPayoutId(text?: string | null): string | null {
  if (!text) return null;
  const labeled = text.match(/(?:payout|settlement)\s*(?:id|ref|reference)?\s*[:\-]\s*([A-Za-z0-9]{6,})/i);
  if (labeled?.[1] && !/[a-z]/.test(labeled[1]) && /[0-9]/.test(labeled[1])) {
    const val = labeled[1].trim();
    if (/^PT[A-Z0-9]{5,}$/.test(val) || /^[A-Z0-9]{8,}$/.test(val)) {
      return val;
    }
  }
  const strictPt = text.match(/(?:^|[^A-Za-z0-9])(PT[A-Z0-9]{5,})(?:[^A-Za-z0-9]|$)/);
  return strictPt?.[1] || null;
}

function decodeBase64Url(raw?: string | null): string {
  if (!raw) return '';
  return Buffer.from(String(raw).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

export function extractEmailBodyText(part: any): string {
  if (!part) return '';
  const pieces: string[] = [];
  const mime = String(part.mimeType || '').toLowerCase();
  if (part.body?.data && (!mime || mime.startsWith('text/'))) {
    const decoded = decodeBase64Url(part.body.data);
    pieces.push(mime === 'text/html' ? decoded.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') : decoded);
  }
  if (Array.isArray(part.parts)) {
    for (const sub of part.parts) {
      const subText = extractEmailBodyText(sub);
      if (subText) pieces.push(subText);
    }
  }
  return pieces.join(' ').trim();
}

function decodeAttachmentFilename(part: any): string {
  if (part?.filename && String(part.filename).trim()) {
    return String(part.filename).trim();
  }
  const headers: Array<{ name: string; value: string }> = part?.headers || [];
  for (const h of headers) {
    const key = String(h.name || '').toLowerCase();
    if (key === 'content-disposition' || key === 'content-type') {
      const val = String(h.value || '');
      const utf8Match = val.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
      if (utf8Match?.[1]) {
        try {
          return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
        } catch {
          return utf8Match[1].trim().replace(/^["']|["']$/g, '');
        }
      }
      const basicMatch = val.match(/(?:filename|name)\s*=\s*"?([^";\r\n]+)"?/i);
      if (basicMatch?.[1]) return basicMatch[1].trim();
    }
  }
  return '';
}

function isSupportedSpreadsheetAttachment(filename: string, mimeType: string): boolean {
  const lower = filename.toLowerCase();
  if (/\.(csv|xlsx|tsv|zip)$/i.test(lower)) return true;
  if (!filename || /\.[a-z0-9]+$/i.test(lower)) return false;
  return /^(text\/csv|text\/tab-separated-values|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|application\/zip|application\/x-zip-compressed)$/i.test(
    mimeType.trim()
  );
}

function parseStartIstYmd(): string {
  const raw = config.gmail.startDate || '2026-09-24';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? '2026-09-24' : toIstYmd(d);
}

function resolveEmailIstDate(subject: string, bodyText: string, emailDateHeader: string): { ymd: string; iso: string } | null {
  const subjMatch = subject.match(/(\d{4}-\d{2}-\d{2})/);
  if (subjMatch) {
    return { ymd: subjMatch[1], iso: `${subjMatch[1]}T00:00:00.000Z` };
  }
  const bodyDateMatch = bodyText.match(/Payout\s*Date\s*[:\-]\s*(\d{4}-\d{2}-\d{2})/i);
  if (bodyDateMatch) {
    return { ymd: bodyDateMatch[1], iso: `${bodyDateMatch[1]}T00:00:00.000Z` };
  }
  if (emailDateHeader) {
    const d = new Date(emailDateHeader);
    if (!Number.isNaN(d.getTime())) {
      return { ymd: toIstYmd(d), iso: d.toISOString() };
    }
  }
  return null;
}

export class GmailSettlementService {
  private cachedToken: { value: string; expiresAt: number } | null = null;

  /**
   * Check whether Gmail API credentials are fully configured in environment.
   */
  isConfigured(): boolean {
    return Boolean(
      config.gmail.clientId &&
      config.gmail.clientSecret &&
      config.gmail.refreshToken
    );
  }

  /**
   * Obtain a fresh Google OAuth2 access token using the stored refresh token.
   */
  async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt - 60_000 > Date.now()) {
      return this.cachedToken.value;
    }

    if (!this.isConfigured()) {
      throw new Error(
        'Gmail credentials not configured. Set GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, and GMAIL_REFRESH_TOKEN.'
      );
    }

    try {
      const response = await axios.post(
        'https://oauth2.googleapis.com/token',
        new URLSearchParams({
          client_id: config.gmail.clientId,
          client_secret: config.gmail.clientSecret,
          refresh_token: config.gmail.refreshToken,
          grant_type: 'refresh_token',
        }),
        {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000,
        }
      );

      const token = response.data?.access_token;
      if (!token) {
        throw new Error('Google OAuth token endpoint returned no access_token');
      }

      const expiresIn = Number(response.data?.expires_in) || 3600;
      this.cachedToken = {
        value: token,
        expiresAt: Date.now() + expiresIn * 1000,
      };

      return token;
    } catch (error: any) {
      const errMsg = error.response?.data?.error_description || error.response?.data?.error || error.message;
      logger.error('Failed to obtain Google OAuth2 access token for Gmail', { error: errMsg });
      throw new Error(`Google OAuth2 authentication failed: ${errMsg}`);
    }
  }

  /**
   * Create an authenticated Axios client for the Gmail API.
   */
  private async getClient(): Promise<AxiosInstance> {
    const token = await this.getAccessToken();
    return axios.create({
      baseURL: 'https://gmail.googleapis.com/gmail/v1/users',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });
  }

  /**
   * Check if a specific Gmail message ID was already reconciled.
   * When `verifyBatches` is enabled (audit/backfill mode), validates that any recorded
   * `GatewaySettlementBatch` or `ReconciliationImport` actually exists in DB so previous
   * partial/failed skips self-heal automatically.
   */
  async isMessageProcessed(messageId: string, options: { verifyBatches?: boolean } = {}): Promise<boolean> {
    const key = `gmail_processed_${messageId}`;
    const setting = await prisma.setting.findUnique({ where: { key } });

    if (setting) {
      if (!options.verifyBatches) return true;

      let meta: Record<string, any> = {};
      try {
        meta = JSON.parse(String(setting.value || '{}')) || {};
      } catch {
        meta = {};
      }

      if (meta.skippedReason === 'PRIOR_TO_START_DATE') {
        const startYmd = parseStartIstYmd();
        const storedYmd = meta.emailIstDate || (typeof meta.subject === 'string' && meta.subject.match(/(\d{4}-\d{2}-\d{2})/)?.[1]);
        if (storedYmd && storedYmd < startYmd) return true;
        return false;
      }

      if (Array.isArray(meta.batchIds) && meta.batchIds.length > 0 && (prisma as any).gatewaySettlementBatch?.count) {
        const count = await (prisma as any).gatewaySettlementBatch.count({
          where: { batchId: { in: meta.batchIds } },
        });
        return count >= meta.batchIds.length;
      }

      // Legacy setting entry without `batchIds`: verify an import record actually exists
      const existingImport = await prisma.reconciliationImport.findFirst({
        where: { fileName: { contains: messageId } },
        select: { id: true },
      });
      return Boolean(existingImport);
    }

    const existingImport = await prisma.reconciliationImport.findFirst({
      where: { fileName: { contains: messageId } },
      select: { id: true },
    });
    return Boolean(existingImport);
  }

  /**
   * Mark a message as processed in the database to prevent duplicate reconciliation.
   */
  async markMessageProcessed(messageId: string, metadata: Record<string, any> = {}): Promise<void> {
    const key = `gmail_processed_${messageId}`;
    await prisma.setting.upsert({
      where: { key },
      create: {
        key,
        value: JSON.stringify({ processedAt: new Date().toISOString(), ...metadata }),
      },
      update: {
        value: JSON.stringify({ processedAt: new Date().toISOString(), ...metadata }),
      },
    });
  }

  /**
   * Find all spreadsheet attachment parts inside a recursive MIME message structure,
   * including forwarded `message/rfc822` envelopes and inline `body.data` payloads.
   */
  private extractAttachmentParts(part: any): ExtractedAttachment[] {
    const attachments: ExtractedAttachment[] = [];
    const seenKeys = new Set<string>();

    const walk = (node: any) => {
      if (!node) return;
      const filename = decodeAttachmentFilename(node);
      const mimeType = String(node.mimeType || '');
      const attachmentId = node?.body?.attachmentId ? String(node.body.attachmentId) : undefined;
      const inlineData = !attachmentId && node?.body?.data ? String(node.body.data) : undefined;

      if (filename && (attachmentId || inlineData) && isSupportedSpreadsheetAttachment(filename, mimeType)) {
        const key = `${attachmentId || 'inline'}:${filename}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          attachments.push({
            partId: String(node.partId || ''),
            filename,
            attachmentId,
            inlineData,
            mimeType,
          });
        }
      }

      if (Array.isArray(node?.parts)) {
        for (const subPart of node.parts) {
          walk(subPart);
        }
      }
    };

    walk(part);
    return attachments;
  }

  private buildEffectiveQuery(options: { query?: string; unreadOnly?: boolean }): string {
    let query =
      options.query ||
      config.gmail.settlementQuery ||
      'from:(info@easebuzz.com OR info@easebuzz.in OR easebuzz.com OR easebuzz.in) ("Settlement Report" OR "Payout") has:attachment';

    if (!options.query && !/\b(after|before):/i.test(query) && !options.unreadOnly) {
      const startYmd = parseStartIstYmd();
      const d = new Date(`${startYmd}T00:00:00Z`);
      if (!Number.isNaN(d.getTime())) {
        d.setUTCDate(d.getUTCDate() - 1);
        query += ` after:${d.toISOString().slice(0, 10).replace(/-/g, '/')}`;
      }
    }
    if (options.unreadOnly && !/\bis:unread\b/i.test(query)) {
      query += ' is:unread';
    }
    return query;
  }

  private async listMatchingMessages(
    client: AxiosInstance,
    userEmail: string,
    query: string,
    targetLimit: number
  ): Promise<Array<{ id: string; threadId?: string }>> {
    let pageToken: string | undefined = undefined;
    const messages: Array<{ id: string; threadId?: string }> = [];
    const seen = new Set<string>();

    do {
      const pageSize = Math.min(100, targetLimit - messages.length);
      const listResponse: any = await client.get(`/${userEmail}/messages`, {
        params: { q: query, maxResults: pageSize, pageToken },
      });

      const batch: Array<{ id: string; threadId?: string }> = listResponse?.data?.messages || [];
      for (const m of batch) {
        if (m?.id && !seen.has(m.id)) {
          seen.add(m.id);
          messages.push(m);
        }
      }
      pageToken = listResponse?.data?.nextPageToken;
    } while (pageToken && messages.length < targetLimit);

    return messages;
  }

  private async saveLastSyncSummary(result: GmailSettlementSyncResult): Promise<void> {
    try {
      await prisma.setting.upsert({
        where: { key: LAST_GMAIL_SYNC_KEY },
        create: {
          key: LAST_GMAIL_SYNC_KEY,
          value: JSON.stringify({
            syncedAt: new Date().toISOString(),
            success: result.success,
            emailsScanned: result.emailsScanned,
            emailsProcessed: result.emailsProcessed,
            settlementsImported: result.settlementsImported,
            matchedOrdersCount: result.matchedOrdersCount,
            threadsExpanded: result.threadsExpanded || 0,
            siblingMessagesFound: result.siblingMessagesFound || 0,
            errorsCount: result.errors.length,
            errors: result.errors.slice(0, 10),
          }),
        },
        update: {
          value: JSON.stringify({
            syncedAt: new Date().toISOString(),
            success: result.success,
            emailsScanned: result.emailsScanned,
            emailsProcessed: result.emailsProcessed,
            settlementsImported: result.settlementsImported,
            matchedOrdersCount: result.matchedOrdersCount,
            threadsExpanded: result.threadsExpanded || 0,
            siblingMessagesFound: result.siblingMessagesFound || 0,
            errorsCount: result.errors.length,
            errors: result.errors.slice(0, 10),
          }),
        },
      });
    } catch {
      // Non-fatal metadata update
    }
  }

  /**
   * Scan Gmail for settlement reports, expand any multi-message threads so sibling payouts on the
   * same day/thread are never missed, download attachments, and reconcile cleanly.
   */
  async syncSettlementEmails(options: {
    query?: string;
    maxMessages?: number;
    unreadOnly?: boolean;
    markAsRead?: boolean;
    forceReimport?: boolean;
    expandThreads?: boolean;
    auditMissed?: boolean;
  } = {}): Promise<GmailSettlementSyncResult> {
    if (!this.isConfigured()) {
      return {
        success: false,
        configured: false,
        emailsScanned: 0,
        emailsProcessed: 0,
        settlementsImported: 0,
        matchedOrdersCount: 0,
        refundsDebitedCount: 0,
        totalAmountSettled: 0,
        threadsExpanded: 0,
        siblingMessagesFound: 0,
        skippedAlreadyImported: 0,
        results: [],
        failedMessages: [],
        errors: ['Gmail credentials not configured in environment (GMAIL_CLIENT_ID / GMAIL_REFRESH_TOKEN)'],
      };
    }

    const userEmail = config.gmail.userEmail || 'me';
    const query = this.buildEffectiveQuery(options);
    const targetLimit = options.maxMessages || 500;
    const expandThreads = options.expandThreads !== false;
    const startYmd = parseStartIstYmd();

    const result: GmailSettlementSyncResult = {
      success: true,
      configured: true,
      emailsScanned: 0,
      emailsProcessed: 0,
      settlementsImported: 0,
      matchedOrdersCount: 0,
      refundsDebitedCount: 0,
      totalAmountSettled: 0,
      threadsExpanded: 0,
      siblingMessagesFound: 0,
      skippedAlreadyImported: 0,
      results: [],
      failedMessages: [],
      errors: [],
    };

    try {
      const client = await this.getClient();
      logger.info('Scanning Gmail for settlement reports', {
        query,
        userEmail,
        targetLimit,
        expandThreads,
        auditMissed: Boolean(options.auditMissed),
      });

      const listed = await this.listMatchingMessages(client, userEmail, query, targetLimit);
      result.emailsScanned = listed.length;

      if (listed.length === 0) {
        logger.info('No new settlement messages found in Gmail matching query', { query });
        await this.saveLastSyncSummary(result);
        return result;
      }

      const seenMessageIds = new Set<string>(listed.map((m) => m.id));
      const seenThreadIds = new Set<string>();
      for (const m of listed) {
        if (m.threadId) seenThreadIds.add(m.threadId);
      }

      const queue: Array<{ id: string; threadId?: string; preloaded?: any }> = listed.map((m) => ({
        id: m.id,
        threadId: m.threadId,
      }));
      let expandedThreadsDone = false;

      const processQueueItem = async (item: { id: string; threadId?: string; preloaded?: any }) => {
        const messageId = item.id;

        if (!options.forceReimport && (await this.isMessageProcessed(messageId, { verifyBatches: options.auditMissed }))) {
          logger.debug('Skipping already processed Gmail message', { messageId });
          result.skippedAlreadyImported = (result.skippedAlreadyImported || 0) + 1;
          return;
        }

        try {
          const msgData =
            item.preloaded ||
            (await client.get(`/${userEmail}/messages/${messageId}`, { params: { format: 'full' } })).data;

          if (msgData?.threadId) {
            seenThreadIds.add(String(msgData.threadId));
          }

          const headers: Array<{ name: string; value: string }> = msgData?.payload?.headers || [];
          const getHeader = (name: string) =>
            headers.find((h) => String(h.name || '').toLowerCase() === name.toLowerCase())?.value || '';

          const subject = getHeader('Subject');
          const emailDate = getHeader('Date');
          const snippet = String(msgData?.snippet || '');
          const bodyText = extractEmailBodyText(msgData?.payload);

          logger.info('Inspecting settlement email in Gmail', {
            messageId,
            threadId: item.threadId || msgData?.threadId,
            subject,
            date: emailDate,
          });

          // IST calendar day check against startDate so late-night/midnight IST emails are never skipped
          const resolvedDate = resolveEmailIstDate(subject, bodyText, emailDate);
          if (resolvedDate && resolvedDate.ymd < startYmd) {
            logger.info('Settlement email is prior to start date; marking read and skipping extraction', {
              messageId,
              subject,
              emailIstDate: resolvedDate.ymd,
              startIstDate: startYmd,
            });
            await this.markMessageProcessed(messageId, {
              skippedReason: 'PRIOR_TO_START_DATE',
              emailIstDate: resolvedDate.ymd,
              subject,
              threadId: item.threadId || msgData?.threadId,
            });
            if (options.markAsRead !== false) {
              await client.post(`/${userEmail}/messages/${messageId}/modify`, {
                removeLabelIds: ['UNREAD'],
              }).catch(() => null);
            }
            return;
          }

          const payoutIdHint =
            extractEasebuzzPayoutId(subject) ||
            extractEasebuzzPayoutId(bodyText) ||
            extractEasebuzzPayoutId(snippet) ||
            undefined;

          const attachments = this.extractAttachmentParts(msgData?.payload);
          if (attachments.length === 0) {
            logger.warn('Settlement email contains no readable spreadsheet attachments', { messageId, subject });
            return;
          }

          let emailHadError = false;
          let emailHadNewImport = false;
          let alreadyImportedCount = 0;
          const importedBatchIds: string[] = [];

          for (const att of attachments) {
            try {
              const attPayoutId = extractEasebuzzPayoutId(att.filename) || payoutIdHint || undefined;

              if (!options.forceReimport && attPayoutId && (prisma as any).gatewaySettlementBatch?.findUnique) {
                const existingBatch = await prisma.gatewaySettlementBatch.findUnique({
                  where: { batchId: attPayoutId },
                  select: { id: true, batchId: true },
                });
                if (existingBatch) {
                  logger.debug('Skipping already imported settlement batch', { batchId: attPayoutId, messageId });
                  alreadyImportedCount++;
                  importedBatchIds.push(attPayoutId);
                  result.skippedAlreadyImported = (result.skippedAlreadyImported || 0) + 1;
                  continue;
                }
              }

              if (!options.forceReimport && !attPayoutId) {
                const existingExact = await prisma.reconciliationImport.findFirst({
                  where: { fileName: { startsWith: `${att.filename}#${messageId}` } },
                  select: { id: true },
                });
                if (existingExact) {
                  alreadyImportedCount++;
                  result.skippedAlreadyImported = (result.skippedAlreadyImported || 0) + 1;
                  continue;
                }
              }

              let rawData = att.inlineData;
              if (!rawData && att.attachmentId) {
                const attResponse = await client.get(
                  `/${userEmail}/messages/${messageId}/attachments/${att.attachmentId}`
                );
                rawData = attResponse?.data?.data;
              }
              if (!rawData) {
                throw new Error('Gmail returned empty attachment payload');
              }

              const buffer = Buffer.from(rawData.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
              const sheets = await readSpreadsheet(att.filename, buffer);

              if (!sheets.length) {
                const msg = `Spreadsheet attachment ${att.filename} contained no readable rows`;
                logger.warn(msg, { messageId });
                emailHadError = true;
                result.errors.push(msg);
                result.failedMessages?.push({
                  messageId,
                  threadId: item.threadId || msgData?.threadId,
                  subject,
                  fileName: att.filename,
                  reason: msg,
                });
                continue;
              }

              const sheetBatchRef = (
                sheets.find((s) => s.metadata?.payoutRef && String(s.metadata.bankLabel || '').toUpperCase() !== 'GOKWIK') ||
                sheets.find((s) => s.metadata?.payoutRef)
              )?.metadata?.payoutRef;
              const resolvedBatchId = resolveCanonicalPayoutBatchId(att.filename, sheetBatchRef, attPayoutId) || undefined;
              const altBatchIds = [...new Set([resolvedBatchId, sheetBatchRef, attPayoutId].filter((x): x is string => Boolean(x)))];

              if (
                !options.forceReimport &&
                altBatchIds.length > 0 &&
                (prisma as any).gatewaySettlementBatch?.findUnique
              ) {
                let existingAlt: { id: number; batchId: string } | null = null;
                for (const candidateId of altBatchIds) {
                  if (candidateId === attPayoutId) continue;
                  existingAlt = await prisma.gatewaySettlementBatch.findUnique({
                    where: { batchId: candidateId },
                    select: { id: true, batchId: true },
                  });
                  if (existingAlt) break;
                }
                if (existingAlt) {
                  alreadyImportedCount++;
                  importedBatchIds.push(existingAlt.batchId);
                  result.skippedAlreadyImported = (result.skippedAlreadyImported || 0) + 1;
                  continue;
                }
              }

              const importRecord = await importGatewaySettlement(
                `${att.filename}#${messageId}`,
                sheets,
                'gmail-settlement-automation',
                'GOKWIK_SETTLEMENT',
                { name: 'Gmail Settlement Automation', role: 'SYSTEM' },
                { remittanceRef: resolvedBatchId }
              );

              if (resolvedBatchId) {
                importedBatchIds.push(resolvedBatchId);
              }
              result.settlementsImported++;
              result.matchedOrdersCount += importRecord.matchedCount;
              result.totalAmountSettled =
                Math.round((result.totalAmountSettled + (importRecord.totalRemittance || 0)) * 100) / 100;

              const refundCount = (importRecord.matchedOrders || []).filter((o) => (o.amount || 0) < 0).length;
              result.refundsDebitedCount += refundCount;

              result.results.push({
                messageId,
                threadId: item.threadId || msgData?.threadId,
                subject,
                fileName: att.filename,
                batchId: resolvedBatchId || null,
                utr: importRecord.bankTransactionId || ((importRecord as any).bankTransactionIds?.[0] ?? null),
                matchedCount: importRecord.matchedCount,
                rowCount: importRecord.rowCount,
              });

              emailHadNewImport = true;
            } catch (attError: any) {
              emailHadError = true;
              const msg = `Error importing attachment ${att.filename}: ${attError.message}`;
              logger.error(msg, { messageId, error: attError.message });
              result.errors.push(msg);
              result.failedMessages?.push({
                messageId,
                threadId: item.threadId || msgData?.threadId,
                subject,
                fileName: att.filename,
                reason: attError.message,
              });
            }
          }

          // Strict atomicity: never mark message processed or read if ANY attachment failed
          if (!emailHadError && (emailHadNewImport || alreadyImportedCount === attachments.length)) {
            if (emailHadNewImport) result.emailsProcessed++;
            await this.markMessageProcessed(messageId, {
              subject,
              threadId: item.threadId || msgData?.threadId,
              emailIstDate: resolvedDate?.ymd || null,
              attachmentsCount: attachments.length,
              batchIds: [...new Set(importedBatchIds)],
              fileNames: attachments.map((a) => a.filename),
            });

            if (options.markAsRead !== false) {
              await client.post(`/${userEmail}/messages/${messageId}/modify`, {
                removeLabelIds: ['UNREAD'],
              }).catch((lblErr) => {
                logger.warn('Could not remove UNREAD label from message', { messageId, error: lblErr.message });
              });
            }
          } else if (emailHadError) {
            logger.warn('Keeping Gmail message retryable due to partial/failed attachment import', {
              messageId,
              subject,
            });
          }
        } catch (msgError: any) {
          const msg = `Error processing message ${messageId}: ${msgError.message}`;
          logger.error(msg, { error: msgError.message });
          result.errors.push(msg);
          result.failedMessages?.push({
            messageId,
            threadId: item.threadId,
            subject: '',
            reason: msgError.message,
          });
        }
      };

      for (let i = 0; i < queue.length; i++) {
        await processQueueItem(queue[i]);

        // After direct listed messages finish, expand every seen thread to catch sibling messages
        // sharing the same Gmail thread that may have been missed by list filters or read state.
        if (i === queue.length - 1 && expandThreads && !expandedThreadsDone) {
          expandedThreadsDone = true;
          for (const threadId of seenThreadIds) {
            try {
              const threadRes: any = await client.get(`/${userEmail}/threads/${threadId}`, {
                params: { format: 'full' },
              });
              const threadMessages: any[] = Array.isArray(threadRes?.data?.messages) ? threadRes.data.messages : [];
              if (threadMessages.length > 0) {
                result.threadsExpanded = (result.threadsExpanded || 0) + 1;
              }
              for (const subMsg of threadMessages) {
                if (subMsg?.id && !seenMessageIds.has(subMsg.id)) {
                  seenMessageIds.add(subMsg.id);
                  result.siblingMessagesFound = (result.siblingMessagesFound || 0) + 1;
                  result.emailsScanned++;
                  queue.push({ id: subMsg.id, threadId, preloaded: subMsg });
                }
              }
            } catch (threadErr: any) {
              if (threadErr?.response) {
                logger.warn('Could not expand Gmail thread for sibling check', {
                  threadId,
                  error: threadErr.response?.data?.error?.message || threadErr.message,
                });
              }
            }
          }
        }
      }

      if (options.auditMissed) {
        try {
          const linkedDrafts = await linkDuplicateDraftOrders();
          const rematched = await reconcileUnmatchedSettlementOrders();
          if (linkedDrafts.linked > 0 || rematched.matched > 0) {
            result.matchedOrdersCount += rematched.matched;
            logger.info('Gmail settlement post-sync self-healing completed', {
              duplicateDraftsLinked: linkedDrafts.linked,
              lateOrdersRematched: rematched.matched,
            });
          }
        } catch (healErr: any) {
          logger.warn('Gmail settlement post-sync self-healing skipped', { error: healErr.message });
        }
      }

      logger.info('Completed Gmail settlement sync', {
        scanned: result.emailsScanned,
        processed: result.emailsProcessed,
        imported: result.settlementsImported,
        threadsExpanded: result.threadsExpanded,
        siblingsFound: result.siblingMessagesFound,
        matched: result.matchedOrdersCount,
        refunds: result.refundsDebitedCount,
        errorsCount: result.errors.length,
      });

      await this.saveLastSyncSummary(result);
      return result;
    } catch (error: any) {
      const errMsg = error.response?.data?.error?.message || error.message;
      logger.error('Gmail settlement sync failed', { error: errMsg });
      result.success = false;
      result.errors.push(`Gmail sync error: ${errMsg}`);
      await this.saveLastSyncSummary(result);
      return result;
    }
  }

  /**
   * Read-only audit across Gmail inbox/threads, imported `GatewaySettlementBatch` records,
   * and delivered/shipped Easebuzz/GoKwik prepaid orders to detect any missed payouts or UTR gaps.
   */
  async auditSettlementCoverage(options: {
    query?: string;
    maxMessages?: number;
  } = {}): Promise<GmailSettlementAuditReport> {
    const startYmd = parseStartIstYmd();
    const query = this.buildEffectiveQuery(options);
    const configured = this.isConfigured();
    const userEmail = config.gmail.userEmail || 'me';

    const report: GmailSettlementAuditReport = {
      generatedAt: new Date().toISOString(),
      configured,
      startDate: startYmd,
      query,
      gmail: {
        messagesChecked: 0,
        threadsChecked: 0,
        multiMessageThreads: 0,
        totalAttachments: 0,
        importedCount: 0,
        missingCount: 0,
        missingFromDb: [],
        errors: [],
      },
      oms: {
        unsettledPrepaidOrdersCount: 0,
        unsettledPrepaidOrders: [],
        batchesMissingUtrCount: 0,
      },
      lastSync: null,
      healthy: true,
    };

    try {
      const lastSyncSetting = await prisma.setting.findUnique({ where: { key: LAST_GMAIL_SYNC_KEY } });
      if (lastSyncSetting?.value) {
        report.lastSync = JSON.parse(String(lastSyncSetting.value));
      }
    } catch {
      report.lastSync = null;
    }

    if (configured) {
      try {
        const client = await this.getClient();
        const listed = await this.listMatchingMessages(client, userEmail, query, options.maxMessages || 500);
        const threadIds = new Set<string>(listed.map((m) => m.threadId).filter((t): t is string => Boolean(t)));
        const messageMap = new Map<string, { id: string; threadId: string; payload?: any; snippet?: string }>();

        for (const threadId of threadIds) {
          try {
            const tRes: any = await client.get(`/${userEmail}/threads/${threadId}`, { params: { format: 'full' } });
            const tMsgs: any[] = Array.isArray(tRes?.data?.messages) ? tRes.data.messages : [];
            if (tMsgs.length > 0) {
              report.gmail.threadsChecked++;
              if (tMsgs.length > 1) report.gmail.multiMessageThreads++;
              for (const m of tMsgs) {
                if (m?.id) {
                  messageMap.set(m.id, {
                    id: m.id,
                    threadId,
                    payload: m.payload,
                    snippet: m.snippet,
                  });
                }
              }
            }
          } catch (tErr: any) {
            if (tErr?.response) {
              report.gmail.errors.push(`Thread ${threadId}: ${tErr.message}`);
            }
          }
        }

        for (const m of listed) {
          if (!messageMap.has(m.id)) {
            const detailRes = await client.get(`/${userEmail}/messages/${m.id}`, { params: { format: 'full' } });
            const d = detailRes.data;
            messageMap.set(m.id, {
              id: m.id,
              threadId: m.threadId || d?.threadId || '',
              payload: d?.payload,
              snippet: d?.snippet,
            });
          }
        }

        const inspected = Array.from(messageMap.values());
        report.gmail.messagesChecked = inspected.length;

        const allBatchIds: string[] = [];
        const candidates: Array<{
          messageId: string;
          threadId: string;
          subject: string;
          emailDate: string;
          payoutIds: string[];
          fileNames: string[];
          noAttachments: boolean;
        }> = [];

        for (const msg of inspected) {
          const headers: Array<{ name: string; value: string }> = msg.payload?.headers || [];
          const getH = (n: string) => headers.find((h) => String(h.name || '').toLowerCase() === n.toLowerCase())?.value || '';
          const subject = getH('Subject');
          const emailDateHeader = getH('Date');
          const bodyText = extractEmailBodyText(msg.payload);
          const resolvedDate = resolveEmailIstDate(subject, bodyText, emailDateHeader);
          if (resolvedDate && resolvedDate.ymd < startYmd) continue;

          const attachments = this.extractAttachmentParts(msg.payload);
          const payoutHint =
            extractEasebuzzPayoutId(subject) ||
            extractEasebuzzPayoutId(bodyText) ||
            extractEasebuzzPayoutId(msg.snippet || '');

          const payoutIds = [
            ...new Set(
              attachments
                .map((a) => extractEasebuzzPayoutId(a.filename) || payoutHint)
                .filter((x): x is string => Boolean(x))
            ),
          ];
          payoutIds.forEach((id) => allBatchIds.push(id));
          report.gmail.totalAttachments += attachments.length;

          candidates.push({
            messageId: msg.id,
            threadId: msg.threadId,
            subject,
            emailDate: resolvedDate?.ymd || emailDateHeader,
            payoutIds,
            fileNames: attachments.map((a) => a.filename),
            noAttachments: attachments.length === 0,
          });
        }

        const existingBatches =
          allBatchIds.length > 0 && (prisma as any).gatewaySettlementBatch?.findMany
            ? await prisma.gatewaySettlementBatch.findMany({
                where: { batchId: { in: [...new Set(allBatchIds)] } },
                select: { batchId: true },
              })
            : [];
        const existingBatchSet = new Set(existingBatches.map((b: any) => b.batchId));

        for (const cand of candidates) {
          if (cand.noAttachments) {
            report.gmail.missingFromDb.push({
              messageId: cand.messageId,
              threadId: cand.threadId,
              subject: cand.subject,
              emailDate: cand.emailDate,
              payoutIds: [],
              fileNames: [],
              reason: 'NO_READABLE_ATTACHMENT',
            });
            continue;
          }

          const hasAllBatches =
            cand.payoutIds.length > 0
              ? cand.payoutIds.every((id) => existingBatchSet.has(id))
              : Boolean(
                  await prisma.reconciliationImport.findFirst({
                    where: { fileName: { contains: cand.messageId } },
                    select: { id: true },
                  })
                );

          if (hasAllBatches) {
            report.gmail.importedCount++;
          } else {
            const settingRow = await prisma.setting.findUnique({ where: { key: `gmail_processed_${cand.messageId}` } });
            report.gmail.missingFromDb.push({
              messageId: cand.messageId,
              threadId: cand.threadId,
              subject: cand.subject,
              emailDate: cand.emailDate,
              payoutIds: cand.payoutIds,
              fileNames: cand.fileNames,
              reason: settingRow ? 'MARKED_PROCESSED_WITHOUT_BATCH' : 'NOT_PROCESSED',
            });
          }
        }
        report.gmail.missingCount = report.gmail.missingFromDb.length;
      } catch (err: any) {
        report.gmail.errors.push(err.response?.data?.error?.message || err.message);
      }
    }

    try {
      const startBoundary = new Date(`${startYmd}T00:00:00+05:30`);
      const cutoffDate = new Date(Date.now() - 3 * 24 * 3600 * 1000);
      const unsettled = await prisma.order.findMany({
        where: {
          shopifyCreatedAt: { gte: startBoundary },
          paymentMethod: { not: 'COD' },
          status: { notIn: ['CANCELLED', 'REFUNDED', 'RTO_INITIATED', 'RTO_DELIVERED'] },
          paymentReceivedUtr: null,
          OR: [{ deliveredAt: { not: null } }, { shopifyCreatedAt: { lte: cutoffDate } }],
        },
        select: {
          id: true,
          shopifyOrderId: true,
          shopifyOrderName: true,
          tags: true,
          paymentMethod: true,
          customerName: true,
          totalAmount: true,
          status: true,
          paymentGateway: true,
          paymentVerificationSource: true,
          shopifyCreatedAt: true,
          deliveredAt: true,
        },
        orderBy: { shopifyCreatedAt: 'desc' },
        take: 100,
      });

      const easebuzzOrders = unsettled.filter(
        (o: any) =>
          !isExchangeReplacement(o) &&
          Number(o.totalAmount || 0) > 0 &&
          (!o.paymentGateway || !/phonepe/i.test(String(o.paymentGateway))) &&
          !String(o.paymentVerificationSource || '').startsWith('duplicate_draft_of:')
      );
      report.oms.unsettledPrepaidOrdersCount = easebuzzOrders.length;
      report.oms.unsettledPrepaidOrders = easebuzzOrders.slice(0, 30).map((o: any) => ({
        orderId: o.id,
        shopifyOrderName: o.shopifyOrderName,
        customerName: o.customerName,
        totalAmount: Number(o.totalAmount || 0),
        status: o.status,
        paymentGateway: o.paymentGateway || null,
        shopifyCreatedAt: o.shopifyCreatedAt?.toISOString?.() || null,
        deliveredAt: o.deliveredAt?.toISOString?.() || null,
      }));

      if ((prisma as any).gatewaySettlementBatch?.count) {
        report.oms.batchesMissingUtrCount = await prisma.gatewaySettlementBatch.count({
          where: {
            gateway: { in: ['EASEBUZZ', 'GOKWIK'] },
            bankUtr: null,
          },
        });
      }
      if ((prisma as any).gatewaySettlementOrder?.findMany) {
        const unmatchedRows = await prisma.gatewaySettlementOrder.findMany({
          where: { status: 'UNMATCHED', orderId: null },
          select: { merchantTrxnId: true, easebuzzTrxnId: true },
          take: 250,
        });
        report.oms.unmatchedSettlementRowsCount = unmatchedRows.filter((r: any) => {
          const mt = String(r.merchantTrxnId || '').trim();
          const et = String(r.easebuzzTrxnId || '').trim();
          const validMt = Boolean(mt && !CORRUPT_METADATA_TRXN_RE.test(mt));
          const validEt = Boolean(et && !CORRUPT_METADATA_TRXN_RE.test(et));
          return validMt || validEt;
        }).length;
      }
    } catch (omsErr: any) {
      report.gmail.errors.push(`OMS settlement gap check warning: ${omsErr.message}`);
    }

    report.healthy =
      report.gmail.missingCount === 0 &&
      report.gmail.errors.length === 0 &&
      report.oms.batchesMissingUtrCount === 0 &&
      report.oms.unsettledPrepaidOrdersCount === 0 &&
      (report.oms.unmatchedSettlementRowsCount || 0) === 0;

    return report;
  }
}

export const gmailSettlementService = new GmailSettlementService();
export default gmailSettlementService;
