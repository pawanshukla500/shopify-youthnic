/**
 * Read-Only Support Gmail Sync Service
 *
 * Polls `contact@youthnic.com` using the existing Google OAuth client
 * (`GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET`) + `SUPPORT_GMAIL_REFRESH_TOKEN`
 * (`gmail.readonly` scope only). Reuses the Support Desk ingestion pipeline so
 * inbound tickets flow through AI triage, Postgres, and Firebase RTDB while
 * outbound replies continue sending via Resend from `Youthnic <contact@youthnic.com>`.
 */

import axios from 'axios';
import { config } from '../../config';
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import emailAnalyzerService from '../ai/email-analyzer.service';
import firebaseService from '../firebase/firebase.service';

export const SUPPORT_GMAIL_WATERMARK_KEY = 'support_gmail_watermark_epoch';
const PROCESSED_PREFIX = 'support_gmail_processed_';

export interface IngestSupportEmailInput {
  fromEmail: string;
  fromName?: string;
  toEmail?: string;
  subject: string;
  bodyText: string;
  orderNumber?: string;
  gmailMessageId?: string;
}

export interface SupportGmailSyncResult {
  success: boolean;
  configured: boolean;
  initialized?: boolean;
  scanned: number;
  ingested: number;
  skipped: number;
  errors: string[];
}

export function parseFromHeader(raw: string): { fromName: string; fromEmail: string } {
  const trimmed = String(raw || '').trim();
  const angle = trimmed.match(/^(.*?)\s*<([^>]+)>$/);
  if (angle) {
    const fromEmail = angle[2].trim().toLowerCase();
    const fromName = angle[1].trim().replace(/^["']|["']$/g, '') || fromEmail.split('@')[0];
    return { fromName, fromEmail };
  }
  const fromEmail = trimmed.toLowerCase();
  return { fromName: fromEmail.split('@')[0] || 'Customer', fromEmail };
}

function decodeBase64Url(data: string): string {
  const norm = data.replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(norm, 'base64').toString('utf8');
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractEmailBodyText(payload: any): string {
  let plain = '';
  let html = '';
  const walk = (part: any): void => {
    if (!part) return;
    const mime = String(part.mimeType || '').toLowerCase();
    if (mime === 'text/plain' && part.body?.data && !plain) {
      plain = decodeBase64Url(String(part.body.data));
    } else if (mime === 'text/html' && part.body?.data && !html) {
      html = decodeBase64Url(String(part.body.data));
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  };
  walk(payload);
  return (plain.trim() || (html ? stripHtmlToText(html) : '')).trim();
}

function getHeader(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
  const low = name.toLowerCase();
  const match = (headers || []).find((h) => String(h.name || '').toLowerCase() === low);
  return String(match?.value || '').trim();
}

/** Shared inbound ticket ingestion used by both `/api/support/inbound` and Gmail sync. */
export async function ingestSupportEmail(input: IngestSupportEmailInput) {
  const toEmail = input.toEmail || config.supportGmail.userEmail || 'contact@youthnic.com';
  const fromName = input.fromName || input.fromEmail.split('@')[0];

  const analysis = await emailAnalyzerService.analyzeInboundEmail({
    fromEmail: input.fromEmail,
    fromName,
    subject: input.orderNumber ? `[${input.orderNumber}] ${input.subject}` : input.subject,
    bodyText: input.bodyText,
    toEmail,
  });

  const emailRecord = await prisma.inboundEmail.create({
    data: {
      orderId: analysis.matchedOrderId || undefined,
      shopifyOrderId: analysis.matchedOrderId ? String(analysis.matchedOrderId) : undefined,
      shopifyOrderName: analysis.extractedOrderNumber ? `#${analysis.extractedOrderNumber}` : undefined,
      fromEmail: input.fromEmail,
      fromName,
      toEmail,
      subject: input.subject,
      bodyText: input.bodyText,
      category: analysis.category,
      urgency: analysis.urgency,
      sentiment: analysis.sentiment,
      flagReason: analysis.flagReason,
      aiAnalysis: {
        confidence: analysis.confidence,
        isLearnedMatch: analysis.isLearnedMatch,
        suggestedAction: analysis.suggestedAction,
        reasoning: analysis.flagReason,
        ...(input.gmailMessageId ? { gmailMessageId: input.gmailMessageId } : {}),
      },
      suggestedReply: analysis.suggestedReply,
      status: 'OPEN',
    },
    include: {
      order: {
        include: {
          shipment: true,
          items: true,
        },
      },
    },
  });

  await firebaseService.syncInboundEmail({
    id: emailRecord.id,
    orderId: emailRecord.orderId,
    shopifyOrderName: emailRecord.shopifyOrderName,
    fromEmail: emailRecord.fromEmail,
    fromName: emailRecord.fromName,
    toEmail: emailRecord.toEmail,
    subject: emailRecord.subject,
    bodyText: emailRecord.bodyText,
    category: emailRecord.category,
    urgency: emailRecord.urgency,
    sentiment: emailRecord.sentiment,
    flagReason: emailRecord.flagReason,
    suggestedReply: emailRecord.suggestedReply,
    status: emailRecord.status,
    createdAt: emailRecord.createdAt,
  });

  await firebaseService.syncCustomerHistory(input.fromEmail, {
    type: 'INBOUND_EMAIL',
    channel: 'EMAIL',
    title: input.subject,
    description: input.bodyText.substring(0, 200),
    timestamp: emailRecord.createdAt.toISOString(),
    sender: input.fromEmail,
    recipient: toEmail,
    orderId: emailRecord.orderId || undefined,
    shopifyOrderName: emailRecord.shopifyOrderName || undefined,
    urgency: emailRecord.urgency,
    status: emailRecord.status,
  });

  return { ticket: emailRecord, analysis };
}

export class SupportGmailSyncService {
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private syncing = false;

  isConfigured(): boolean {
    return Boolean(
      config.gmail.clientId &&
        config.gmail.clientSecret &&
        config.supportGmail.refreshToken
    );
  }

  async getAccessToken(): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt - 60_000 > Date.now()) {
      return this.cachedToken.value;
    }
    if (!this.isConfigured()) {
      throw new Error('Support Gmail credentials missing (GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, SUPPORT_GMAIL_REFRESH_TOKEN).');
    }
    const res = await axios.post(
      'https://oauth2.googleapis.com/token',
      new URLSearchParams({
        client_id: config.gmail.clientId,
        client_secret: config.gmail.clientSecret,
        refresh_token: config.supportGmail.refreshToken,
        grant_type: 'refresh_token',
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
    );
    const token = res.data?.access_token;
    if (!token) throw new Error('Google OAuth token endpoint returned no access_token');
    this.cachedToken = {
      value: token,
      expiresAt: Date.now() + (Number(res.data?.expires_in) || 3600) * 1000,
    };
    return token;
  }

  async syncSupportEmails(): Promise<SupportGmailSyncResult> {
    if (!this.isConfigured()) {
      return { success: false, configured: false, scanned: 0, ingested: 0, skipped: 0, errors: [] };
    }
    if (this.syncing) {
      return { success: true, configured: true, scanned: 0, ingested: 0, skipped: 0, errors: [] };
    }
    this.syncing = true;
    const errors: string[] = [];
    let scanned = 0;
    let ingested = 0;
    let skipped = 0;

    try {
      const watermarkRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_WATERMARK_KEY } });
      if (!watermarkRow) {
        // Start from now forward so existing historical inbox messages never flood Support Desk.
        const nowEpoch = Math.floor(Date.now() / 1000);
        await prisma.setting.upsert({
          where: { key: SUPPORT_GMAIL_WATERMARK_KEY },
          create: { key: SUPPORT_GMAIL_WATERMARK_KEY, value: String(nowEpoch) },
          update: { value: String(nowEpoch) },
        });
        logger.info('[SupportGmail] Initialized watermark; will ingest new emails only', { nowEpoch });
        return { success: true, configured: true, initialized: true, scanned: 0, ingested: 0, skipped: 0, errors: [] };
      }

      const watermarkEpoch = Math.max(0, Number(watermarkRow.value) || 0);
      // 60s overlap guards against clock skew; dedup by message ID prevents duplicates.
      const afterEpoch = Math.max(0, watermarkEpoch - 60);
      const query = `${config.supportGmail.query} after:${afterEpoch}`.trim();
      const token = await this.getAccessToken();
      const headers = { Authorization: `Bearer ${token}` };

      const messages: Array<{ id: string }> = [];
      let pageToken: string | undefined;
      let hasMorePages = false;
      const MAX_PAGES = 10;
      for (let page = 0; page < MAX_PAGES; page++) {
        const listRes = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/messages', {
          params: { q: query, maxResults: 50, ...(pageToken ? { pageToken } : {}) },
          headers,
          timeout: 20000,
        });
        messages.push(...(listRes.data?.messages || []));
        pageToken = listRes.data?.nextPageToken;
        if (!pageToken) {
          hasMorePages = false;
          break;
        }
        hasMorePages = true;
      }

      scanned = messages.length;
      const ownEmail = config.supportGmail.userEmail.toLowerCase();
      let maxSeenEpoch = watermarkEpoch;
      let hadFailure = false;

      // Process oldest first so timeline ordering stays natural.
      for (const ref of [...messages].reverse()) {
        const processedKey = `${PROCESSED_PREFIX}${ref.id}`;
        const existing = await prisma.setting.findUnique({ where: { key: processedKey } });
        if (existing) {
          try {
            const meta = JSON.parse(String(existing.value || '{}'));
            const storedEpoch = Number(meta?.msgEpoch || 0);
            if (storedEpoch > maxSeenEpoch) maxSeenEpoch = storedEpoch;
          } catch {
            // Ignore malformed legacy marker value.
          }
          skipped++;
          continue;
        }

        try {
          const msgRes = await axios.get(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${ref.id}`, {
            params: { format: 'full' },
            headers,
            timeout: 20000,
          });
          const msg = msgRes.data;
          const msgEpoch = Math.floor(Number(msg?.internalDate || 0) / 1000);
          const msgHeaders = msg?.payload?.headers || [];
          const { fromName, fromEmail } = parseFromHeader(getHeader(msgHeaders, 'From'));
          const autoSubmitted = getHeader(msgHeaders, 'Auto-Submitted').toLowerCase();

          if (!fromEmail || fromEmail === ownEmail || (autoSubmitted && autoSubmitted !== 'no')) {
            await prisma.setting.upsert({
              where: { key: processedKey },
              create: { key: processedKey, value: JSON.stringify({ skipped: true, fromEmail, autoSubmitted, msgEpoch }) },
              update: { value: JSON.stringify({ skipped: true, fromEmail, autoSubmitted, msgEpoch }) },
            });
            if (msgEpoch > maxSeenEpoch) maxSeenEpoch = msgEpoch;
            skipped++;
            continue;
          }

          // Guard against duplicate tickets if a previous run created the row before marker upsert failed.
          const alreadyIngested = await prisma.inboundEmail.findFirst({
            where: { aiAnalysis: { path: ['gmailMessageId'], equals: ref.id } },
            select: { id: true },
          });
          if (alreadyIngested) {
            await prisma.setting.upsert({
              where: { key: processedKey },
              create: { key: processedKey, value: JSON.stringify({ ticketId: alreadyIngested.id, msgEpoch, recovered: true }) },
              update: { value: JSON.stringify({ ticketId: alreadyIngested.id, msgEpoch, recovered: true }) },
            });
            if (msgEpoch > maxSeenEpoch) maxSeenEpoch = msgEpoch;
            skipped++;
            continue;
          }

          const subject = getHeader(msgHeaders, 'Subject') || '(No subject)';
          const toHeader = parseFromHeader(getHeader(msgHeaders, 'To')).fromEmail || ownEmail;
          const bodyText = extractEmailBodyText(msg?.payload) || String(msg?.snippet || '').trim() || '(Empty message)';

          const { ticket } = await ingestSupportEmail({
            fromEmail,
            fromName,
            toEmail: toHeader,
            subject,
            bodyText,
            gmailMessageId: ref.id,
          });

          await prisma.setting.upsert({
            where: { key: processedKey },
            create: { key: processedKey, value: JSON.stringify({ ticketId: ticket.id, msgEpoch, ingestedAt: new Date().toISOString() }) },
            update: { value: JSON.stringify({ ticketId: ticket.id, msgEpoch, ingestedAt: new Date().toISOString() }) },
          });
          if (msgEpoch > maxSeenEpoch) maxSeenEpoch = msgEpoch;
          ingested++;
        } catch (err: any) {
          hadFailure = true;
          const msgText = `${ref.id}: ${err.message || err}`;
          errors.push(msgText);
          logger.warn('[SupportGmail] Failed to ingest message; leaving unmarked for retry', { messageId: ref.id, error: err.message });
        }
      }

      // Only advance watermark when no messages failed and no older page remains truncated.
      if (!hadFailure && !hasMorePages && maxSeenEpoch > watermarkEpoch) {
        await prisma.setting.upsert({
          where: { key: SUPPORT_GMAIL_WATERMARK_KEY },
          create: { key: SUPPORT_GMAIL_WATERMARK_KEY, value: String(maxSeenEpoch) },
          update: { value: String(maxSeenEpoch) },
        });
      }

      return { success: errors.length === 0, configured: true, scanned, ingested, skipped, errors };
    } catch (err: any) {
      logger.error('[SupportGmail] Sync failed', { error: err.message });
      return { success: false, configured: true, scanned, ingested, skipped, errors: [err.message, ...errors] };
    } finally {
      this.syncing = false;
    }
  }
}

export default new SupportGmailSyncService();
