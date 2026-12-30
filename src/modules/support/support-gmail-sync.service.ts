/**
 * Two-Way Support Gmail Sync & Threaded Send Service
 *
 * Polls the connected support Gmail inbox (default `contact@youthnic.com`)
 * using the existing Google OAuth client (`GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET`)
 * with `gmail.readonly` + `gmail.send` scopes. Credentials can be connected/disconnected
 * live from the Support Desk UI (stored encrypted in `prisma.setting`) or provided via
 * `SUPPORT_GMAIL_REFRESH_TOKEN`. All Support Desk replies, auto-replies, and portal/tracking
 * links send directly inside the customer's Gmail thread — never via Resend.
 */

import crypto from 'crypto';
import axios from 'axios';
import { config } from '../../config';
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import emailAnalyzerService from '../ai/email-analyzer.service';
import firebaseLearningStore, { computeExpiryIso, sanitizeFirebaseKey } from '../ai/firebase-learning-store.service';
import { mapCategoryToTicketType } from '../ai/support-agent-pipeline';
import firebaseService from '../firebase/firebase.service';
import { codPortalLinkFor } from '../returns/portal-link';
import {
  ACKNOWLEDGEMENT_BODY,
  addTicketNumber,
  composeAutoReply,
  findTicketId,
  planAssistantReply,
} from './support-assistant';
import { buildCaseFacts, RESHIP_CONFIRM_LINE } from './support-case';
import {
  isAddressConfirmation,
  isDecline,
  pendingSupportAction,
  refreshCourierStatus,
  reshipBlocker,
  runSupportAction,
} from './support-actions';
import {
  buildThreadMessages,
  threadReplyHeaders,
  type TicketThreadMessage,
} from './support-ticket-master';
import {
  buildOrderGroundedReply,
  classifyShopifySupportEmail,
  detectExchangeDispatchIssue,
  extractCandidateOrderNumbers,
  findCodReturnNeedingDetails,
  getAutomationConfig,
  isBlockedBulkOrVendorSender,
  isRefundQueryText,
  shouldAutoReplyTicket,
  splitEmailQuotes,
  summarizeRelatedOrders,
  type ExchangeDispatchAlert,
  type ShopifyMatchSource,
  type SupportAutomationConfig,
} from './support-shopify-filter';

export const SUPPORT_GMAIL_WATERMARK_KEY = 'support_gmail_watermark_epoch';
export const SUPPORT_GMAIL_TOKEN_KEY = 'support_gmail_refresh_token';
export const SUPPORT_GMAIL_EMAIL_KEY = 'support_gmail_user_email';
export const SUPPORT_GMAIL_SCOPES_KEY = 'support_gmail_granted_scopes';
export const SUPPORT_GMAIL_SUMMARY_KEY = 'support_gmail_last_sync_summary';
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const AUTO_REPLY_DEDUP_PREFIX = 'support_auto_replied_order_';
const AUTO_SENT_PREFIX = 'support_auto_sent_';
// Loop guards: never answer old mail, and never send one address more than this a day.
const AUTO_REPLY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const AUTO_SENDS_PER_SENDER_PER_DAY = 5;
const OAUTH_STATE_PREFIX = 'support_gmail_oauth_state_';
const PROCESSED_PREFIX = 'support_gmail_processed_';
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GMAIL_SCOPES = `https://www.googleapis.com/auth/gmail.readonly ${GMAIL_SEND_SCOPE} https://www.googleapis.com/auth/userinfo.email`;
const MAX_PAGES = 10;

export interface IngestSupportEmailInput {
  fromEmail: string;
  fromName?: string;
  toEmail?: string;
  subject: string;
  bodyText: string;
  orderNumber?: string;
  gmailMessageId?: string;
  gmailThreadId?: string;
  rfcMessageId?: string;
  references?: string;
  matchedBy?: ShopifyMatchSource;
  filterReason?: string;
  matchedOrderOverride?: any | null;
  relatedOrdersOverride?: any[];
}

export interface SupportGmailSyncSummary {
  ranAt: string;
  scanned: number;
  ingested: number;
  filteredNonShopify: number;
  skipped: number;
  autoReplied: number;
  errorsCount: number;
  lookbackDays?: number;
}

export interface SupportGmailSyncResult {
  success: boolean;
  configured: boolean;
  initialized?: boolean;
  scanned: number;
  ingested: number;
  filteredNonShopify: number;
  skipped: number;
  autoReplied: number;
  errors: string[];
}

export interface SupportGmailStatus {
  configured: boolean;
  enabled: boolean;
  oauthConfigured: boolean;
  connectedEmail: string | null;
  canSend: boolean;
  scopes: string[];
  source: 'db' | 'env' | 'none';
  lastWatermarkEpoch: number | null;
  lastSyncSummary?: SupportGmailSyncSummary | null;
  redirectUri: string;
}

export interface SendGmailThreadEmailInput {
  to: string;
  subject: string;
  text: string;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
  fromName?: string;
  replyTo?: string;
  /** Marks machine-sent mail so other auto-responders do not answer it. */
  autoSubmitted?: boolean;
}

export interface SendGmailThreadEmailResult {
  success: true;
  gmailMessageId: string;
  gmailThreadId: string | null;
  fromEmail: string;
  mode: 'GMAIL';
}

export class SupportGmailSendError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: 'NOT_CONNECTED' | 'MISSING_SEND_SCOPE' | 'GMAIL_SEND_FAILED'
  ) {
    super(message);
    this.name = 'SupportGmailSendError';
  }
}

function sanitizeHeaderValue(value: string): string {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeMimeHeader(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (!clean || /^[\x20-\x7E]+$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function linkifyPlainTextToHtml(text: string): string {
  const parts = String(text || '').split(/(https?:\/\/[^\s<>"']+)/gi);
  const rendered = parts
    .map((part) => {
      if (!/^https?:\/\//i.test(part)) return escapeHtml(part);
      const trailingMatch = part.match(/[.,;:!?)\]}]+$/);
      const trailing = trailingMatch ? trailingMatch[0] : '';
      const rawUrl = trailing ? part.slice(0, -trailing.length) : part;
      const safeUrl = escapeHtml(rawUrl);
      return `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="color:#1d4ed8;text-decoration:underline;word-break:break-all;">${safeUrl}</a>${escapeHtml(trailing)}`;
    })
    .join('');
  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;font-size:14px;line-height:1.55;color:#1f2937;white-space:pre-wrap;">${rendered}</div>`;
}

/** Build an RFC 2822 multipart/alternative MIME message for Gmail `messages/send`. */
export function buildRawGmailMime(input: {
  fromName?: string;
  fromEmail: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  inReplyTo?: string | null;
  references?: string | null;
  autoSubmitted?: boolean;
}): string {
  const boundary = `yn_${crypto.randomBytes(12).toString('hex')}`;
  const fromAddr = sanitizeHeaderValue(input.fromEmail);
  const fromHeader = input.fromName
    ? `${encodeMimeHeader(input.fromName)} <${fromAddr}>`
    : fromAddr;
  const toHeader = sanitizeHeaderValue(input.to);
  const replyToHeader = sanitizeHeaderValue(input.replyTo || fromAddr);
  const headers = [
    `From: ${fromHeader}`,
    `To: ${toHeader}`,
    ...(replyToHeader ? [`Reply-To: ${replyToHeader}`] : []),
    `Subject: ${encodeMimeHeader(input.subject)}`,
    'MIME-Version: 1.0',
    ...(input.inReplyTo ? [`In-Reply-To: ${sanitizeHeaderValue(input.inReplyTo)}`] : []),
    ...(input.references ? [`References: ${sanitizeHeaderValue(input.references)}`] : []),
    ...(input.autoSubmitted ? ['Auto-Submitted: auto-replied', 'X-Auto-Response-Suppress: All'] : []),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const plainText = String(input.text || '');
  const htmlBody = linkifyPlainTextToHtml(plainText);
  return [
    ...headers,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    plainText,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    htmlBody,
    '',
    `--${boundary}--`,
  ].join('\r\n');
}

function parseScopes(raw: unknown): string[] {
  return String(raw || '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isMissingSendScopeError(err: any): boolean {
  const status = err?.response?.status;
  const payload = JSON.stringify(err?.response?.data || err?.message || '');
  return (
    status === 403 &&
    /ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions|insufficient authentication scopes/i.test(payload)
  );
}

function getEncryptionKey(): Buffer {
  const secret = config.gmail.clientSecret || '';
  if (!secret) throw new Error('GMAIL_CLIENT_SECRET is required to protect OAuth tokens.');
  return crypto.createHash('sha256').update(`support-gmail:${secret}`).digest();
}

export function encryptToken(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${enc.toString('base64url')}`;
}

export function decryptToken(stored: string): string {
  if (!stored.startsWith('enc:v1:')) return stored;
  const parts = stored.split(':');
  if (parts.length !== 5) throw new Error('Malformed encrypted Support Gmail token.');
  const [, , ivB64, tagB64, ctB64] = parts;
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(ivB64, 'base64url')
  );
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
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

/** The ticket this mail belongs to: same Gmail thread, or its sender quoting their own ticket number. */
export async function findTicketForMessage(input: { gmailThreadId?: string; fromEmail: string; text: string }) {
  if (input.gmailThreadId) {
    const byThread = await prisma.inboundEmail
      .findFirst({
        where: { aiAnalysis: { path: ['gmailThreadId'], equals: input.gmailThreadId } },
        orderBy: { createdAt: 'asc' },
      })
      .catch(() => null);
    if (byThread) return byThread;
  }
  const id = findTicketId(input.text);
  if (!id) return null;
  return prisma.inboundEmail
    .findFirst({ where: { id, fromEmail: { equals: input.fromEmail, mode: 'insensitive' } } })
    .catch(() => null);
}

/** Shared inbound ticket ingestion used by both `/api/support/inbound` and Gmail sync. */
export async function ingestSupportEmail(input: IngestSupportEmailInput) {
  const toEmail = input.toEmail || config.supportGmail.userEmail || 'contact@youthnic.com';
  const fromName = input.fromName || input.fromEmail.split('@')[0];
  const { latest: cleanLatest, quoted: quotedText, lastYouthnicNote } = splitEmailQuotes(input.bodyText);
  const analysisBody = lastYouthnicNote
    ? `${cleanLatest}\n\n[Prior Youthnic reply in this thread: ${lastYouthnicNote}]`
    : cleanLatest || input.bodyText;

  const existingTicket = await findTicketForMessage({
    gmailThreadId: input.gmailThreadId,
    fromEmail: input.fromEmail,
    text: `${input.subject}\n${input.bodyText}`,
  });
  const prevAi = (existingTicket?.aiAnalysis as Record<string, any>) || {};
  // A reply repeats the old subject, so only a changed subject counts as the customer's own words.
  const bareSubject = (s: unknown) => String(s || '').replace(/^(?:\s*(?:re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase();
  const subjectIsNew =
    !existingTicket || bareSubject(input.subject) !== bareSubject(prevAi.threadSubject || existingTicket.subject);
  const named = extractCandidateOrderNumbers(
    `${input.orderNumber ? `#${input.orderNumber.replace(/^#/, '')}` : ''}\n${cleanLatest}\n${subjectIsNew ? input.subject : ''}`
  );
  // A follow-up stays on the ticket's order unless the customer names another one.
  const pinnedOrderId = existingTicket?.orderId && !named.length ? existingTicket.orderId : null;
  // The hint leads the analyzer's search, so on a follow-up an old reply subject cannot outrank the new number.
  const orderHint =
    input.orderNumber ||
    (existingTicket && named[0] ? `#${named[0]}` : undefined) ||
    (pinnedOrderId && existingTicket?.shopifyOrderName ? existingTicket.shopifyOrderName : undefined);

  const analysis = await emailAnalyzerService.analyzeInboundEmail({
    fromEmail: input.fromEmail,
    fromName,
    subject: orderHint ? `[${orderHint}] ${input.subject}` : input.subject,
    bodyText: analysisBody,
    toEmail,
  });

  const resolvedOrderId = pinnedOrderId || analysis.matchedOrderId || input.matchedOrderOverride?.id || undefined;
  const resolvedOrderName =
    (pinnedOrderId ? existingTicket?.shopifyOrderName : undefined) ||
    (analysis.extractedOrderNumber ? `#${analysis.extractedOrderNumber}` : undefined) ||
    input.matchedOrderOverride?.shopifyOrderName ||
    undefined;

  const orderInclude = {
    shipment: { include: { trackingLogs: { orderBy: { scannedAt: 'desc' as const }, take: 15 } } },
    items: true,
    returns: {
      orderBy: { createdAt: 'desc' as const },
      take: 3,
      include: { refundDetails: true },
    },
  };

  const loadOrder = async () =>
    resolvedOrderId
      ? await prisma.order
          .findUnique({ where: { id: resolvedOrderId }, include: orderInclude })
          .catch(() => (input.matchedOrderOverride?.id === resolvedOrderId ? input.matchedOrderOverride : null))
      : null;
  let fullOrder: any = await loadOrder();
  // The reply quotes the courier, so read its latest scan first.
  if (await refreshCourierStatus(fullOrder)) fullOrder = (await loadOrder()) || fullOrder;

  let relatedOrders: any[] = Array.isArray(input.relatedOrdersOverride) ? [...input.relatedOrdersOverride] : [];
  if (fullOrder && !relatedOrders.some((o) => o?.id === fullOrder.id)) {
    relatedOrders.unshift(fullOrder);
  }
  if (fullOrder?.shopifyOrderName) {
    const baseName = String(fullOrder.shopifyOrderName).replace(/-(?:EX-FWD|EX|FWD|RS)$/i, '');
    const siblings = await prisma.order
      .findMany({
        where: {
          OR: [
            { shopifyOrderName: { equals: baseName, mode: 'insensitive' } },
            { shopifyOrderName: { startsWith: `${baseName}-`, mode: 'insensitive' } },
          ],
        },
        include: orderInclude,
      })
      .catch(() => []);
    const byId = new Map<number, any>();
    for (const o of [...relatedOrders, ...siblings]) {
      if (o?.id) byId.set(o.id, o);
    }
    relatedOrders = [...byId.values()];
  }

  const exchangeAlert: ExchangeDispatchAlert | null = detectExchangeDispatchIssue(relatedOrders);
  const codPendingReturn = findCodReturnNeedingDetails(fullOrder);
  const codPortalLink = codPortalLinkFor(fullOrder, codPendingReturn?.id, input.fromEmail);
  const relatedSummary = summarizeRelatedOrders(relatedOrders);

  // The return conversation may only rely on an order this sender owns and clearly means:
  // the one they named, the one already agreed on this ticket, or their only delivered order.
  const sender = input.fromEmail.trim().toLowerCase();
  const isSenders = (o: any) => String(o?.customerEmail || '').trim().toLowerCase() === sender;
  const ownsOrder = isSenders(fullOrder);
  const fullName = String(fullOrder?.shopifyOrderName || '').replace(/^#/, '').toUpperCase();
  const namesThisOrder = Boolean(fullName) && (named.includes(fullName) || named.includes(fullName.replace(/^26YOU/, '')));
  const meansThisOrder = named.length
    ? namesThisOrder
    : Boolean(
        (pinnedOrderId && prevAi.orderMeant) ||
          (fullOrder?.status === 'DELIVERED' && relatedOrders.filter(isSenders).length <= 1)
      );
  const assistantOrder = fullOrder && ownsOrder && meansThisOrder ? fullOrder : null;

  // Verified facts: what the courier, the return, the money and any replacement records say.
  const caseFacts = fullOrder
    ? buildCaseFacts(fullOrder, { relatedOrders, senderEmail: input.fromEmail, customerText: cleanLatest })
    : null;
  // An answer to our "send it again to the same address?" question.
  const reshipAnswer =
    prevAi.reshipFlow?.stage === 'OFFERED' && ownsOrder
      ? isAddressConfirmation(cleanLatest)
        ? 'CONFIRMED'
        : isDecline(cleanLatest)
          ? 'DECLINED'
          : 'NEEDS_AGENT'
      : null;
  const onlyOrderOfSender = relatedOrders.filter(isSenders).length <= 1;
  const offerReship = Boolean(
    caseFacts &&
      ownsOrder &&
      (meansThisOrder || (!named.length && onlyOrderOfSender)) &&
      !prevAi.reshipFlow &&
      !reshipBlocker(fullOrder, caseFacts, relatedOrders)
  );
  const plan = exchangeAlert?.isCritical || reshipAnswer
    ? null
    : await planAssistantReply({
        stage: prevAi.returnFlow?.stage,
        text: cleanLatest,
        category: analysis.category,
        order: assistantOrder,
        hasPriorReturn: Boolean(assistantOrder?.returns?.some((r: any) => r.returnStatus !== 'CANCELLED')),
      });

  const refundIntentDetected = isRefundQueryText(cleanLatest);
  const effectiveCategory = exchangeAlert?.isCritical
    ? 'EXCHANGE_REQUEST'
    : plan
      ? plan.category
      : (prevAi.returnFlow || reshipAnswer) && existingTicket
        ? existingTicket.category
        : refundIntentDetected && (codPendingReturn || analysis.category === 'RETURN_REQUEST' || analysis.category === 'GENERAL_INQUIRY')
      ? 'REFUND_STATUS'
      : analysis.category;

  const reshipBody =
    reshipAnswer === 'CONFIRMED'
      ? 'Thank you for confirming. We are arranging your new order and will write here with the details.'
      : reshipAnswer === 'DECLINED'
        ? 'Understood, we will not send a new order. Reply here if you change your mind.'
        : null;
  const groundedDraft = reshipBody
    ? composeAutoReply({ name: fromName, body: reshipBody })
    : plan
    ? composeAutoReply({ name: fromName, body: plan.body })
    : fullOrder || exchangeAlert?.isCritical
    ? buildOrderGroundedReply({
        customerName: fromName,
        category: effectiveCategory,
        order: fullOrder,
        exchangeAlert,
        codPortalLink,
        lastYouthnicNote,
        latestCustomerText: cleanLatest,
        caseFacts,
        offerReship,
      })
    : analysis.suggestedReply;

  const finalUrgency = exchangeAlert?.isCritical ? 'URGENT' : analysis.urgency;
  const finalFlagReason = exchangeAlert?.isCritical
    ? exchangeAlert.reason
    : codPendingReturn && refundIntentDetected
      ? `COD refund payout pending for ${fullOrder?.shopifyOrderName || resolvedOrderName || 'order'} — share UPI/bank form`
      : analysis.flagReason;
  const pipeline = analysis.pipeline;
  const finalCategory = effectiveCategory;
  const issueSummary = exchangeAlert?.isCritical
    ? exchangeAlert.reason
    : codPendingReturn && refundIntentDetected
      ? `COD refund payout pending for ${fullOrder?.shopifyOrderName || resolvedOrderName || 'order'} — send UPI/bank form link so refund issues after QC.`
      : pipeline?.issueSummary || finalFlagReason;
  const ticketType = mapCategoryToTicketType(finalCategory);
  const tags = [...new Set([...(pipeline?.tags || []), ticketType, ...(codPendingReturn ? ['COD Refund'] : [])])];
  const nowIso = new Date().toISOString();
  const memoryExpiresAt = computeExpiryIso();

  const newInboundMessage: TicketThreadMessage = {
    id: input.gmailMessageId || `in-${Date.now()}`,
    direction: 'INBOUND',
    authorName: fromName,
    authorEmail: input.fromEmail,
    subject: input.subject,
    body: cleanLatest || input.bodyText,
    quoted: quotedText || null,
    createdAt: nowIso,
    gmailMessageId: input.gmailMessageId || undefined,
    via: input.gmailMessageId ? 'GMAIL' : 'SIMULATED',
  };

  const baseAiFields = {
    confidence: pipeline?.confidence ?? analysis.confidence,
    isLearnedMatch: analysis.isLearnedMatch,
    suggestedAction: exchangeAlert?.isCritical
      ? 'Escalate undispatched exchange order to Surat dispatch team immediately'
      : pipeline?.suggestedAction || analysis.suggestedAction,
    reasoning: finalFlagReason,
    issueSummary,
    ticketType,
    tags,
    orderGrounded: Boolean(fullOrder),
    relatedOrders: relatedSummary as any,
    ...(exchangeAlert?.isCritical ? { exchangeAlert: exchangeAlert as any } : {}),
    codRefundNeeded: Boolean(codPendingReturn),
    codReturnId: codPendingReturn?.id || null,
    cleanLatestText: cleanLatest,
    hasQuotedHistory: Boolean(quotedText),
    ...(lastYouthnicNote ? { lastYouthnicNote } : {}),
    ...(input.gmailMessageId ? { gmailMessageId: input.gmailMessageId } : {}),
    ...(input.gmailThreadId ? { gmailThreadId: input.gmailThreadId, threadSubject: input.subject } : {}),
    ...(input.rfcMessageId
      ? {
          rfcMessageId: input.rfcMessageId,
          references: `${input.references || ''} ${input.rfcMessageId}`.trim().split(/\s+/).slice(-20).join(' '),
        }
      : {}),
    orderMeant: meansThisOrder,
    caseFacts: caseFacts as any,
    discrepancies: caseFacts?.discrepancies || [],
    // What the AI said the customer wants, to compare with a person's correction.
    aiIntent: finalCategory,
    categorySetByAgent: false,
    actionBlocked: null,
    ...(reshipAnswer ? { reshipFlow: { stage: reshipAnswer, at: nowIso } } : {}),
    ...(plan?.reason ? { returnReason: plan.reason } : {}),
    ...(plan?.stage === 'CONFIRMED_EXCHANGE' ? { exchangeChoiceText: cleanLatest } : {}),
    // What the AI would say to this message; sending it is decided by the Gmail sync.
    assistant: plan ? { stage: plan.stage, needsHuman: plan.needsHuman, body: plan.body } : null,
    ...(input.matchedBy ? { matchedBy: input.matchedBy } : {}),
    ...(input.filterReason ? { filterReason: input.filterReason } : {}),
    memoryExpiresAt,
    ...(pipeline
      ? {
          agentTrace: {
            traceId: pipeline.traceId,
            modelUsed: pipeline.modelUsed,
            fallbackUsed: pipeline.fallbackUsed,
            circuitState: pipeline.circuitState,
            injectionFlagged: pipeline.injectionFlagged,
            groundingWarnings: pipeline.groundingWarnings,
            hitlGate: pipeline.hitlGate,
            spans: pipeline.spans,
            totalLatencyMs: pipeline.totalLatencyMs,
          },
        }
      : {}),
  };

  // Ticket-as-Master: follow-ups append to the existing ticket instead of opening another.
  let emailRecord: any;
  if (existingTicket?.id) {
    const prevMessages = buildThreadMessages(existingTicket);
    const alreadyHasMsg =
      Boolean(input.gmailMessageId) && prevMessages.some((m) => m.gmailMessageId === input.gmailMessageId);
    const mergedMessages = alreadyHasMsg ? prevMessages : [...prevMessages, newInboundMessage];

    emailRecord = await prisma.inboundEmail.update({
      where: { id: existingTicket.id },
      data: {
        // Link the order, or move to the one of their own that the customer now names.
        ...(resolvedOrderId && (!existingTicket.orderId || (namesThisOrder && ownsOrder))
          ? {
              orderId: resolvedOrderId,
              shopifyOrderId: String(resolvedOrderId),
              shopifyOrderName: (namesThisOrder && fullOrder?.shopifyOrderName) || resolvedOrderName,
            }
          : {}),
        bodyText: input.bodyText,
        category: finalCategory,
        urgency: finalUrgency,
        sentiment: analysis.sentiment,
        flagReason: finalFlagReason,
        suggestedReply: groundedDraft,
        status: 'OPEN',
        aiAnalysis: {
          ...prevAi,
          ...baseAiFields,
          threadMessages: mergedMessages as any,
          comments: Array.isArray(prevAi.comments) ? prevAi.comments : [],
          reopenedAt: nowIso,
        },
      },
      include: { order: { include: orderInclude } },
    });
  } else {
    emailRecord = await prisma.inboundEmail.create({
      data: {
        orderId: resolvedOrderId,
        shopifyOrderId: resolvedOrderId ? String(resolvedOrderId) : undefined,
        shopifyOrderName: resolvedOrderName,
        fromEmail: input.fromEmail,
        fromName,
        toEmail,
        subject: input.subject,
        bodyText: input.bodyText,
        category: finalCategory,
        urgency: finalUrgency,
        sentiment: analysis.sentiment,
        flagReason: finalFlagReason,
        aiAnalysis: {
          ...baseAiFields,
          threadMessages: [newInboundMessage] as any,
          comments: [],
        },
        suggestedReply: groundedDraft,
        status: 'OPEN',
      },
      include: {
        order: {
          include: orderInclude,
        },
      },
    });
  }

  await firebaseLearningStore
    .saveTicketMemory30d({
      ticketId: emailRecord.id,
      customerKey: sanitizeFirebaseKey(input.fromEmail),
      customerIdentifier: input.fromEmail,
      shopifyOrderName: emailRecord.shopifyOrderName || null,
      issueSummary,
      category: emailRecord.category,
      ticketType,
      urgency: emailRecord.urgency,
      sentiment: emailRecord.sentiment,
      modelUsed: pipeline?.modelUsed || analysis.modelUsed || 'muse-spark-1.3-contributor',
      traceId: pipeline?.traceId,
      learnedLessons: pipeline?.learnedFacts || [],
    })
    .catch(() => {});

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

  return { ticket: emailRecord, analysis, isNewTicket: !existingTicket?.id };
}

export class SupportGmailSyncService {
  private cachedToken: { value: string; expiresAt: number; sourceKey: string } | null = null;
  private syncing = false;

  getRedirectUri(): string {
    const base = (config.appBaseUrl || 'http://localhost:3000').replace(/\/+$/, '');
    return `${base}/api/support/gmail/oauth/callback`;
  }

  hasOAuthClient(): boolean {
    return Boolean(config.gmail.clientId && config.gmail.clientSecret);
  }

  isConfigured(): boolean {
    return Boolean(this.hasOAuthClient() && config.supportGmail.refreshToken);
  }

  async getCredentials(): Promise<{ refreshToken: string; userEmail: string; source: 'db' | 'env' | 'none' }> {
    if (!this.hasOAuthClient()) {
      return { refreshToken: '', userEmail: '', source: 'none' };
    }
    const dbTokenRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_TOKEN_KEY } });
    if (dbTokenRow?.value) {
      const dbEmailRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_EMAIL_KEY } });
      return {
        refreshToken: decryptToken(String(dbTokenRow.value)),
        userEmail: String(dbEmailRow?.value || config.supportGmail.userEmail || 'contact@youthnic.com'),
        source: 'db',
      };
    }
    if (config.supportGmail.refreshToken) {
      return {
        refreshToken: config.supportGmail.refreshToken,
        userEmail: config.supportGmail.userEmail || 'contact@youthnic.com',
        source: 'env',
      };
    }
    return { refreshToken: '', userEmail: '', source: 'none' };
  }

  async hasCredentials(): Promise<boolean> {
    const creds = await this.getCredentials();
    return Boolean(creds.refreshToken);
  }

  async getStatus(): Promise<SupportGmailStatus> {
    const creds = await this.getCredentials();
    const watermarkRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_WATERMARK_KEY } });
    const summaryRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_SUMMARY_KEY } });
    const scopeRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_SCOPES_KEY } });
    const scopes = parseScopes(scopeRow?.value);
    const parsedEpoch = watermarkRow?.value ? Number(watermarkRow.value) : NaN;
    let lastSyncSummary: SupportGmailSyncSummary | null = null;
    if (summaryRow?.value) {
      try {
        lastSyncSummary = JSON.parse(String(summaryRow.value));
      } catch {
        lastSyncSummary = null;
      }
    }
    return {
      configured: Boolean(creds.refreshToken),
      enabled: config.supportGmail.enabled,
      oauthConfigured: this.hasOAuthClient(),
      connectedEmail: creds.refreshToken ? creds.userEmail : null,
      canSend: Boolean(creds.refreshToken && scopes.includes(GMAIL_SEND_SCOPE)),
      scopes,
      source: creds.source,
      lastWatermarkEpoch: Number.isFinite(parsedEpoch) && parsedEpoch > 0 ? parsedEpoch : null,
      lastSyncSummary,
      redirectUri: this.getRedirectUri(),
    };
  }

  async createOAuthUrl(loginHint?: string): Promise<string> {
    if (!this.hasOAuthClient()) {
      throw new Error('Google OAuth client is not configured on the server (GMAIL_CLIENT_ID / GMAIL_CLIENT_SECRET).');
    }
    const state = crypto.randomBytes(24).toString('base64url');
    await prisma.setting.upsert({
      where: { key: `${OAUTH_STATE_PREFIX}${state}` },
      create: {
        key: `${OAUTH_STATE_PREFIX}${state}`,
        value: JSON.stringify({ createdAt: Date.now() }),
      },
      update: { value: JSON.stringify({ createdAt: Date.now() }) },
    });

    const params = new URLSearchParams({
      client_id: config.gmail.clientId,
      redirect_uri: this.getRedirectUri(),
      response_type: 'code',
      scope: GMAIL_SCOPES,
      access_type: 'offline',
      prompt: 'consent',
      state,
    });
    const cleanHint = String(loginHint || '').trim();
    if (cleanHint && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanHint)) {
      params.set('login_hint', cleanHint);
    }
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async handleOAuthCallback(code: string, state: string): Promise<{ userEmail: string }> {
    if (!this.hasOAuthClient()) {
      throw new Error('Google OAuth client is not configured on the server.');
    }
    if (!code || !state) {
      throw new Error('Missing OAuth code or state.');
    }
    const stateKey = `${OAUTH_STATE_PREFIX}${state}`;
    const stateRow = await prisma.setting.findUnique({ where: { key: stateKey } });
    if (!stateRow?.value) {
      throw new Error('Invalid or expired OAuth state. Please click Connect Gmail again.');
    }
    await prisma.setting.delete({ where: { key: stateKey } }).catch(() => {});

    let createdAt = 0;
    try {
      createdAt = Number(JSON.parse(String(stateRow.value))?.createdAt || 0);
    } catch {
      createdAt = 0;
    }
    if (!createdAt || Date.now() - createdAt > OAUTH_STATE_TTL_MS) {
      throw new Error('OAuth session expired. Please click Connect Gmail again.');
    }

    const tokenRes = await axios.post(
      'https://oauth2.googleapis.com/token',
      new URLSearchParams({
        code,
        client_id: config.gmail.clientId,
        client_secret: config.gmail.clientSecret,
        redirect_uri: this.getRedirectUri(),
        grant_type: 'authorization_code',
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
    );

    const accessToken = tokenRes.data?.access_token;
    const refreshToken = tokenRes.data?.refresh_token;
    if (!accessToken || !refreshToken) {
      throw new Error('Google did not return a refresh token. Please try connecting again.');
    }

    const profileRes = await axios.get('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 15000,
    });
    const userEmail = String(profileRes.data?.emailAddress || '').trim().toLowerCase();
    if (!userEmail) {
      throw new Error('Could not verify connected Gmail address.');
    }

    const grantedScopeStr = String(tokenRes.data?.scope || '').trim();
    const encrypted = encryptToken(refreshToken);
    await prisma.setting.upsert({
      where: { key: SUPPORT_GMAIL_TOKEN_KEY },
      create: { key: SUPPORT_GMAIL_TOKEN_KEY, value: encrypted },
      update: { value: encrypted },
    });
    await prisma.setting.upsert({
      where: { key: SUPPORT_GMAIL_EMAIL_KEY },
      create: { key: SUPPORT_GMAIL_EMAIL_KEY, value: userEmail },
      update: { value: userEmail },
    });
    await prisma.setting.upsert({
      where: { key: SUPPORT_GMAIL_SCOPES_KEY },
      create: { key: SUPPORT_GMAIL_SCOPES_KEY, value: grantedScopeStr },
      update: { value: grantedScopeStr },
    });

    const existingWatermark = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_WATERMARK_KEY } });
    if (!existingWatermark) {
      const nowEpoch = Math.floor(Date.now() / 1000);
      await prisma.setting.upsert({
        where: { key: SUPPORT_GMAIL_WATERMARK_KEY },
        create: { key: SUPPORT_GMAIL_WATERMARK_KEY, value: String(nowEpoch) },
        update: { value: String(nowEpoch) },
      });
    }

    this.cachedToken = null;
    logger.info('[SupportGmail] Connected support Gmail via OAuth', { userEmail });
    return { userEmail };
  }

  async disconnect(): Promise<{ disconnected: boolean; source: 'db' | 'env' | 'none'; note?: string }> {
    const dbTokenRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_TOKEN_KEY } });
    const hadDbToken = Boolean(dbTokenRow?.value);

    if (hadDbToken) {
      if (this.hasOAuthClient()) {
        try {
          const token = decryptToken(String(dbTokenRow!.value));
          await axios
            .post(
              'https://oauth2.googleapis.com/revoke',
              new URLSearchParams({ token }).toString(),
              { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 }
            )
            .catch((err) => logger.warn('[SupportGmail] Best-effort revoke failed', { error: err?.message }));
        } catch (err: any) {
          logger.warn('[SupportGmail] Could not decrypt token during disconnect; removing DB keys', { error: err?.message });
        }
      }
      await prisma.setting.delete({ where: { key: SUPPORT_GMAIL_TOKEN_KEY } }).catch(() => {});
      await prisma.setting.delete({ where: { key: SUPPORT_GMAIL_EMAIL_KEY } }).catch(() => {});
      await prisma.setting.delete({ where: { key: SUPPORT_GMAIL_SCOPES_KEY } }).catch(() => {});
    }

    this.cachedToken = null;
    if (config.supportGmail.refreshToken) {
      return {
        disconnected: false,
        source: 'env',
        note: hadDbToken
          ? 'Removed DB token, but SUPPORT_GMAIL_REFRESH_TOKEN is still set in server env/secrets — remove it there to stop syncing.'
          : 'SUPPORT_GMAIL_REFRESH_TOKEN is configured via server environment variable; remove it from env/secrets to disconnect.',
      };
    }
    return { disconnected: true, source: hadDbToken ? 'db' : 'none' };
  }

  async getAccessToken(): Promise<string> {
    const creds = await this.getCredentials();
    if (!creds.refreshToken) {
      throw new Error('Support Gmail is not connected. Connect Gmail from Support & Returns Desk.');
    }
    const sourceKey = `${creds.source}:${creds.userEmail}`;
    if (
      this.cachedToken &&
      this.cachedToken.sourceKey === sourceKey &&
      this.cachedToken.expiresAt - 60_000 > Date.now()
    ) {
      return this.cachedToken.value;
    }
    const res = await axios.post(
      'https://oauth2.googleapis.com/token',
      new URLSearchParams({
        client_id: config.gmail.clientId,
        client_secret: config.gmail.clientSecret,
        refresh_token: creds.refreshToken,
        grant_type: 'refresh_token',
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
    );
    const token = res.data?.access_token;
    if (!token) throw new Error('Google OAuth token endpoint returned no access_token');
    const refreshedScopeStr = String(res.data?.scope || '').trim();
    if (refreshedScopeStr) {
      await prisma.setting.upsert({
        where: { key: SUPPORT_GMAIL_SCOPES_KEY },
        create: { key: SUPPORT_GMAIL_SCOPES_KEY, value: refreshedScopeStr },
        update: { value: refreshedScopeStr },
      }).catch(() => {});
    }
    this.cachedToken = {
      value: token,
      expiresAt: Date.now() + (Number(res.data?.expires_in) || 3600) * 1000,
      sourceKey,
    };
    return token;
  }

  /** Send a reply or link directly inside the connected Gmail mailbox/thread (never Resend). */
  async sendThreadEmail(input: SendGmailThreadEmailInput): Promise<SendGmailThreadEmailResult> {
    const creds = await this.getCredentials();
    if (!creds.refreshToken) {
      throw new SupportGmailSendError(
        'Support Gmail is not connected. Open the Gmail tab and click Connect Gmail to reply in the thread.',
        503,
        'NOT_CONNECTED'
      );
    }

    const to = sanitizeHeaderValue(input.to);
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      throw new SupportGmailSendError('A valid recipient email address is required.', 400, 'GMAIL_SEND_FAILED');
    }

    const accessToken = await this.getAccessToken();
    const rawMime = buildRawGmailMime({
      fromName: input.fromName || 'Youthnic',
      fromEmail: creds.userEmail,
      to,
      replyTo: input.replyTo || creds.userEmail,
      subject: input.subject || 'Youthnic Support Update',
      text: input.text,
      inReplyTo: input.inReplyTo,
      references: input.references || input.inReplyTo,
      autoSubmitted: input.autoSubmitted,
    });
    const payload: Record<string, string> = {
      raw: Buffer.from(rawMime, 'utf8').toString('base64url'),
    };
    if (input.threadId) payload.threadId = String(input.threadId).trim();

    try {
      const res = await axios.post(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        payload,
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 20000,
        }
      );
      return {
        success: true,
        gmailMessageId: String(res.data?.id || ''),
        gmailThreadId: res.data?.threadId ? String(res.data.threadId) : input.threadId || null,
        fromEmail: creds.userEmail,
        mode: 'GMAIL',
      };
    } catch (err: any) {
      if (isMissingSendScopeError(err)) {
        throw new SupportGmailSendError(
          'Gmail send permission (gmail.send) is not granted on this connection yet. Open the Gmail tab and click Reconnect Gmail to send replies and links inside the thread.',
          403,
          'MISSING_SEND_SCOPE'
        );
      }
      const apiErr = err?.response?.data?.error?.message || err?.message || 'Gmail API send failed';
      throw new SupportGmailSendError(`Gmail send failed: ${apiErr}`, 502, 'GMAIL_SEND_FAILED');
    }
  }

  private async findMatchingOrder(
    fromEmail: string,
    text: string
  ): Promise<{ order: any | null; relatedOrders: any[]; by: 'ORDER_NUMBER' | 'CUSTOMER_EMAIL' | null }> {
    const orderInclude = {
      shipment: true,
      items: true,
      returns: {
        orderBy: { createdAt: 'desc' as const },
        take: 3,
        include: { refundDetails: true },
      },
    };
    const candidates = extractCandidateOrderNumbers(text);
    let hit: any = null;
    let by: 'ORDER_NUMBER' | 'CUSTOMER_EMAIL' | null = null;

    for (const rawNum of candidates) {
      const clean = rawNum.replace(/^#/, '').trim();
      if (!clean) continue;
      const orClauses: any[] = [
        { shopifyOrderName: { equals: clean, mode: 'insensitive' } },
        { shopifyOrderName: { equals: `#${clean}`, mode: 'insensitive' } },
        { shopifyOrderId: { equals: clean } },
      ];
      if (/^\d+$/.test(clean)) {
        orClauses.push({ shopifyOrderNumber: Number(clean) });
      }
      hit = await prisma.order.findFirst({ where: { OR: orClauses }, include: orderInclude }).catch(() => null);
      if (hit) {
        by = 'ORDER_NUMBER';
        break;
      }
    }

    let relatedOrders: any[] = [];
    if (fromEmail && fromEmail.includes('@')) {
      const byEmailAll =
        (await prisma.order
          .findMany({
            where: { customerEmail: { equals: fromEmail, mode: 'insensitive' } },
            orderBy: { createdAt: 'desc' },
            take: 6,
            include: orderInclude,
          })
          .catch(() => [])) || [];
      relatedOrders = Array.isArray(byEmailAll) ? byEmailAll : [];
      if (!hit && relatedOrders.length > 0) {
        hit = relatedOrders[0];
        by = 'CUSTOMER_EMAIL';
      } else if (!hit) {
        const single = await prisma.order
          .findFirst({
            where: { customerEmail: { equals: fromEmail, mode: 'insensitive' } },
            orderBy: { createdAt: 'desc' },
            include: orderInclude,
          })
          .catch(() => null);
        if (single) {
          hit = single;
          by = 'CUSTOMER_EMAIL';
          relatedOrders = [single];
        }
      }
    }

    if (hit?.shopifyOrderName) {
      const baseName = String(hit.shopifyOrderName).replace(/-(?:EX-FWD|EX|FWD|RS)$/i, '');
      const siblings =
        (await prisma.order
          .findMany({
            where: {
              OR: [
                { shopifyOrderName: { equals: baseName, mode: 'insensitive' } },
                { shopifyOrderName: { startsWith: `${baseName}-`, mode: 'insensitive' } },
              ],
            },
            include: orderInclude,
          })
          .catch(() => [])) || [];
      const byId = new Map<number, any>();
      for (const o of [hit, ...siblings, ...relatedOrders]) {
        if (o?.id) byId.set(o.id, o);
      }
      relatedOrders = [...byId.values()];
    }

    return { order: hit, relatedOrders, by };
  }

  /** True once a person owns the thread, including replies typed straight into Gmail. */
  private async humanIsHandling(ticket: any): Promise<boolean> {
    const ai = (ticket.aiAnalysis as Record<string, any>) || {};
    if (ai.assignee) return true;
    const messages = buildThreadMessages(ticket);
    if (messages.some((m) => m.direction === 'OUTBOUND' && m.via !== 'AUTO_REPLY')) return true;
    if (!ai.gmailThreadId) return false;
    try {
      const res = await axios.get(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${ai.gmailThreadId}`, {
        params: { format: 'minimal' },
        headers: { Authorization: `Bearer ${await this.getAccessToken()}` },
        timeout: 20000,
      });
      const known = new Set(messages.map((m) => m.gmailMessageId));
      return (res.data?.messages || []).some((m: any) => m.labelIds?.includes('SENT') && !known.has(m.id));
    } catch {
      return true;
    }
  }

  /**
   * At most one email per inbound message: the result of an order action (opt-in),
   * else the AI return conversation, else a verified order-status answer (opt-in),
   * else the ticket-number acknowledgement.
   */
  private async sendAutoReply(input: {
    ticket: any;
    isNewTicket: boolean;
    confidence: number;
    automationConfig: SupportAutomationConfig;
    matchedBy?: ShopifyMatchSource;
    matchedOrderId?: number;
    fromEmail: string;
    ownEmail: string;
    headers: Parameters<typeof isBlockedBulkOrVendorSender>[1];
    msgEpoch: number;
  }): Promise<boolean> {
    const { ticket, isNewTicket, automationConfig, fromEmail } = input;
    const now = Date.now();
    if (now - input.msgEpoch * 1000 > AUTO_REPLY_MAX_AGE_MS) return false;
    if (fromEmail.split('@')[1] === input.ownEmail.split('@')[1]) return false;
    if (isBlockedBulkOrVendorSender(fromEmail, input.headers, true)) return false;
    // Someone else replying on the thread must not receive the customer's answers.
    if (ticket.fromEmail.trim().toLowerCase() !== fromEmail) return false;

    const sentKey = `${AUTO_SENT_PREFIX}${fromEmail}`;
    const sentRow = await prisma.setting.findUnique({ where: { key: sentKey } });
    let recentSends: number[] = [];
    try {
      recentSends = (JSON.parse(String(sentRow?.value || '[]')) as number[]).filter((t) => now - t < AUTO_REPLY_MAX_AGE_MS);
    } catch {
      recentSends = [];
    }
    if (recentSends.length >= AUTO_SENDS_PER_SENDER_PER_DAY) return false;

    let ai = (ticket.aiAnalysis as Record<string, any>) || {};
    const assistant = ai.assistant;
    const order = ticket.order || null;
    const orderKey = `${AUTO_REPLY_DEDUP_PREFIX}${order?.id}`;

    // A confirmed reshipment, return or exchange: create it first, then say what was done.
    let actionMessage: string | null = null;
    let actionError = '';
    const action = automationConfig.autoCreateOrders ? pendingSupportAction(ai) : null;
    if (
      action &&
      !ai.agentTrace?.injectionFlagged &&
      !ai.exchangeAlert?.isCritical &&
      !(ai.discrepancies || []).length &&
      ticket.sentiment !== 'FRUSTRATED' &&
      !(await this.humanIsHandling(ticket))
    ) {
      try {
        actionMessage = (await runSupportAction({ ticketId: ticket.id, type: action, actor: 'Auto' })).message;
      } catch (error: any) {
        actionError = String(error?.message || 'unknown error').slice(0, 200);
        logger.warn('[SupportGmail] Order action left for a person', { ticketId: ticket.id, action, error: error?.message });
      }
      // The action writes to the ticket, so read it again before adding to it.
      const fresh = await prisma.inboundEmail.findUnique({ where: { id: ticket.id } }).catch(() => null);
      ai = (fresh?.aiAnalysis as Record<string, any>) || ai;
      if (!actionMessage) {
        ai = { ...ai, actionBlocked: `Not done automatically: ${actionError}` };
        await prisma.inboundEmail.update({ where: { id: ticket.id }, data: { aiAnalysis: ai } });
      }
    }

    let kind: 'ACTION' | 'ASSISTANT' | 'STATUS' | 'ACK';
    let text: string;
    if (actionMessage) {
      kind = 'ACTION';
      text = composeAutoReply({ name: ticket.fromName, body: actionMessage, ticketId: ticket.id, isNewTicket });
    } else if (ai.actionBlocked && action && !isNewTicket) {
      // Do not tell the customer anything is booked or passed on; a person takes it from here.
      return false;
    } else if (
      automationConfig.aiReturnAssistant &&
      assistant?.body &&
      !(ai.discrepancies || []).length &&
      !ai.agentTrace?.injectionFlagged &&
      !ai.exchangeAlert?.isCritical &&
      ticket.sentiment !== 'FRUSTRATED'
    ) {
      kind = 'ASSISTANT';
      text = composeAutoReply({ name: ticket.fromName, body: assistant.body, ticketId: ticket.id, isNewTicket });
    } else if (
      !assistant &&
      !ai.reshipFlow &&
      !(ai.discrepancies || []).length &&
      order?.id &&
      (!input.matchedOrderId || order.id === input.matchedOrderId) &&
      String(order.customerEmail || '').trim().toLowerCase() === fromEmail &&
      ticket.suggestedReply &&
      shouldAutoReplyTicket({
        config: automationConfig,
        category: ticket.category,
        sentiment: ticket.sentiment,
        urgency: ticket.urgency,
        confidence: input.confidence,
        hasMatchedOrder: true,
        matchedBy: input.matchedBy,
      }) &&
      now - Number((await prisma.setting.findUnique({ where: { key: orderKey } }))?.value || 0) > AUTO_REPLY_MAX_AGE_MS
    ) {
      kind = 'STATUS';
      text = isNewTicket ? addTicketNumber(ticket.suggestedReply, ticket.id) : ticket.suggestedReply;
    } else if (isNewTicket && automationConfig.autoAcknowledge) {
      kind = 'ACK';
      text = composeAutoReply({ name: ticket.fromName, body: ACKNOWLEDGEMENT_BODY, ticketId: ticket.id, isNewTicket });
    } else {
      return false;
    }

    // No automatic mail of any kind into a conversation a person has taken up.
    if (await this.humanIsHandling(ticket)) return false;

    const thread = threadReplyHeaders(ticket);
    const sendRes = await this.sendThreadEmail({
      to: ticket.fromEmail,
      ...thread,
      text,
      fromName: 'Youthnic',
      autoSubmitted: true,
    });

    const remember = (key: string, value: string) =>
      prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    await remember(sentKey, JSON.stringify([...recentSends, now]));
    if (kind === 'STATUS') await remember(orderKey, String(now));

    const nowIso = new Date(now).toISOString();
    // An acknowledgement or a hand-off still needs a person, so the ticket stays open.
    const answered = kind === 'ACTION' || kind === 'STATUS' || (kind === 'ASSISTANT' && !assistant.needsHuman);
    const nextMessages: TicketThreadMessage[] = [
      ...buildThreadMessages(ticket),
      {
        id: sendRes.gmailMessageId || `auto-${ticket.id}-${now}`,
        direction: 'OUTBOUND',
        authorName: kind === 'ASSISTANT' || kind === 'ACTION' ? 'Youthnic Assistant (AI)' : 'Youthnic Care (Auto)',
        authorEmail: sendRes.fromEmail,
        subject: thread.subject,
        body: text,
        createdAt: nowIso,
        gmailMessageId: sendRes.gmailMessageId || undefined,
        via: 'AUTO_REPLY',
      },
    ];
    const updated = await prisma.inboundEmail.update({
      where: { id: ticket.id },
      data: {
        ...(answered ? { status: 'REPLIED', resolvedBy: 'Auto-Reply', replyText: text } : {}),
        ...(kind !== 'ACK' ? { repliedAt: new Date(nowIso) } : {}),
        // The draft just went out; after an acknowledgement it is still waiting for the team.
        ...(kind === 'ASSISTANT' || kind === 'ACTION' ? { suggestedReply: null } : {}),
        aiAnalysis: {
          ...ai,
          ...(sendRes.gmailThreadId ? { gmailThreadId: sendRes.gmailThreadId } : {}),
          ...(assistant && (kind === 'ASSISTANT' || kind === 'ACTION')
            ? { returnFlow: { stage: assistant.stage, at: nowIso }, assistant: null }
            : {}),
          // The question is only open once it has actually been sent.
          ...(text.includes(RESHIP_CONFIRM_LINE) ? { reshipFlow: { stage: 'OFFERED', at: nowIso } } : {}),
          threadMessages: nextMessages as any,
        },
      },
    });
    try {
      await firebaseService.syncInboundEmail({ ...updated, createdAt: ticket.createdAt });
    } catch {
      // Non-fatal Firebase mirror failure after email dispatch.
    }
    return true;
  }

  async syncSupportEmails(options: { lookbackDays?: number } = {}): Promise<SupportGmailSyncResult> {
    const creds = await this.getCredentials();
    if (!creds.refreshToken) {
      return { success: false, configured: false, scanned: 0, ingested: 0, filteredNonShopify: 0, skipped: 0, autoReplied: 0, errors: [] };
    }
    if (this.syncing) {
      return { success: true, configured: true, scanned: 0, ingested: 0, filteredNonShopify: 0, skipped: 0, autoReplied: 0, errors: [] };
    }
    this.syncing = true;
    const errors: string[] = [];
    let scanned = 0;
    let ingested = 0;
    let filteredNonShopify = 0;
    let skipped = 0;
    let autoReplied = 0;
    const lookbackDays = options.lookbackDays && options.lookbackDays > 0 ? Math.min(90, Math.floor(options.lookbackDays)) : undefined;

    try {
      const watermarkRow = await prisma.setting.findUnique({ where: { key: SUPPORT_GMAIL_WATERMARK_KEY } });
      if (!watermarkRow && !lookbackDays) {
        // Start from now forward so existing historical inbox messages never flood Support Desk.
        const nowEpoch = Math.floor(Date.now() / 1000);
        await prisma.setting.upsert({
          where: { key: SUPPORT_GMAIL_WATERMARK_KEY },
          create: { key: SUPPORT_GMAIL_WATERMARK_KEY, value: String(nowEpoch) },
          update: { value: String(nowEpoch) },
        });
        logger.info('[SupportGmail] Initialized watermark; will ingest new emails only', { nowEpoch });
        return { success: true, configured: true, initialized: true, scanned: 0, ingested: 0, filteredNonShopify: 0, skipped: 0, autoReplied: 0, errors: [] };
      }

      const runStartEpoch = Math.floor(Date.now() / 1000);
      const watermarkEpoch = Math.max(0, Number(watermarkRow?.value) || runStartEpoch);
      // Explicit backfill uses lookbackDays without moving an existing live watermark backwards.
      const afterEpoch = lookbackDays
        ? Math.max(0, runStartEpoch - lookbackDays * 86400)
        : Math.max(0, watermarkEpoch - 60);
      const query = `${config.supportGmail.query} after:${afterEpoch}`.trim();
      const automationConfig = await getAutomationConfig();
      const token = await this.getAccessToken();
      const headers = { Authorization: `Bearer ${token}` };

      // shortcut: caps at 500 messages/run (10 pages); raise MAX_PAGES or use History API if support volume exceeds 100/min.
      const messages: Array<{ id: string }> = [];
      let pageToken: string | undefined;
      let hasMorePages = false;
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
      const ownEmail = creds.userEmail.toLowerCase();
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
          const subject = getHeader(msgHeaders, 'Subject') || '(No subject)';
          const toHeader = parseFromHeader(getHeader(msgHeaders, 'To')).fromEmail || ownEmail;
          const bodyText = extractEmailBodyText(msg?.payload) || String(msg?.snippet || '').trim() || '(Empty message)';
          const rfcMessageId = getHeader(msgHeaders, 'Message-ID') || undefined;

          const headerSignals = {
            autoSubmitted: getHeader(msgHeaders, 'Auto-Submitted'),
            precedence: getHeader(msgHeaders, 'Precedence'),
            listUnsubscribe: getHeader(msgHeaders, 'List-Unsubscribe'),
            autoSuppress: getHeader(msgHeaders, 'X-Auto-Response-Suppress'),
          };

          const threadId = msg?.threadId || undefined;
          const priorThreadTicket = await findTicketForMessage({
            gmailThreadId: threadId,
            fromEmail,
            text: `${subject}\n${bodyText}`,
          });

          const { order: matchedOrderRaw, relatedOrders, by: matchSource } = await this.findMatchingOrder(
            fromEmail,
            `${subject}\n${bodyText}`
          );
          const matchedOrder =
            matchedOrderRaw ||
            (priorThreadTicket?.orderId
              ? await prisma.order
                  .findUnique({
                    where: { id: priorThreadTicket.orderId },
                    include: {
                      shipment: true,
                      items: true,
                      returns: { orderBy: { createdAt: 'desc' }, take: 3, include: { refundDetails: true } },
                    },
                  })
                  .catch(() => null)
              : null);

          const filter = classifyShopifySupportEmail({
            fromEmail,
            ownEmail,
            subject,
            bodyText,
            headers: headerSignals,
            matchedOrderByNumber: matchSource === 'ORDER_NUMBER',
            matchedOrderByEmail: matchSource === 'CUSTOMER_EMAIL',
            matchedByExistingThread: Boolean(priorThreadTicket),
            config: automationConfig,
          });

          if (!filter.accepted) {
            await prisma.setting.upsert({
              where: { key: processedKey },
              create: { key: processedKey, value: JSON.stringify({ skipped: true, filterReason: filter.reason, fromEmail, msgEpoch }) },
              update: { value: JSON.stringify({ skipped: true, filterReason: filter.reason, fromEmail, msgEpoch }) },
            });
            if (msgEpoch > maxSeenEpoch) maxSeenEpoch = msgEpoch;
            filteredNonShopify++;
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

          const { ticket, analysis, isNewTicket } = await ingestSupportEmail({
            fromEmail,
            fromName,
            toEmail: toHeader,
            subject,
            bodyText,
            gmailMessageId: ref.id,
            gmailThreadId: threadId,
            rfcMessageId,
            references: getHeader(msgHeaders, 'References') || undefined,
            matchedBy: filter.matchedBy,
            filterReason: filter.reason,
            matchedOrderOverride: matchedOrder,
            relatedOrdersOverride: relatedOrders,
          });

          // Backfills never email anyone. A failed send leaves the ticket open for a person.
          if (!lookbackDays) {
            try {
              const sent = await this.sendAutoReply({
                ticket,
                isNewTicket,
                confidence: analysis.confidence || 0,
                automationConfig,
                matchedBy: filter.matchedBy,
                matchedOrderId: matchedOrder?.id,
                fromEmail,
                ownEmail,
                headers: headerSignals,
                msgEpoch,
              });
              if (sent) autoReplied++;
            } catch (autoErr: any) {
              logger.warn('[SupportGmail] Auto-reply failed; ticket left open for manual review', {
                ticketId: ticket.id,
                error: autoErr?.message,
              });
            }
          }

          await prisma.setting.upsert({
            where: { key: processedKey },
            create: { key: processedKey, value: JSON.stringify({ ticketId: ticket.id, msgEpoch, matchedBy: filter.matchedBy, ingestedAt: new Date().toISOString() }) },
            update: { value: JSON.stringify({ ticketId: ticket.id, msgEpoch, matchedBy: filter.matchedBy, ingestedAt: new Date().toISOString() }) },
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

      // Advance live watermark on clean completion; on first-ever backfill, initialize it to runStartEpoch/maxSeenEpoch to prevent gaps.
      if (!hadFailure && !hasMorePages) {
        if (!watermarkRow && lookbackDays) {
          const initialEpoch = Math.max(runStartEpoch, maxSeenEpoch);
          await prisma.setting.upsert({
            where: { key: SUPPORT_GMAIL_WATERMARK_KEY },
            create: { key: SUPPORT_GMAIL_WATERMARK_KEY, value: String(initialEpoch) },
            update: { value: String(initialEpoch) },
          });
        } else if (!lookbackDays && maxSeenEpoch > watermarkEpoch) {
          await prisma.setting.upsert({
            where: { key: SUPPORT_GMAIL_WATERMARK_KEY },
            create: { key: SUPPORT_GMAIL_WATERMARK_KEY, value: String(maxSeenEpoch) },
            update: { value: String(maxSeenEpoch) },
          });
        }
      }

      // Keep previous non-zero scan counters when a quiet cron poll finds 0 messages.
      if (scanned > 0 || lookbackDays || errors.length > 0) {
        const summary: SupportGmailSyncSummary = {
          ranAt: new Date().toISOString(),
          scanned,
          ingested,
          filteredNonShopify,
          skipped,
          autoReplied,
          errorsCount: errors.length,
          ...(lookbackDays ? { lookbackDays } : {}),
        };
        await prisma.setting.upsert({
          where: { key: SUPPORT_GMAIL_SUMMARY_KEY },
          create: { key: SUPPORT_GMAIL_SUMMARY_KEY, value: JSON.stringify(summary) },
          update: { value: JSON.stringify(summary) },
        }).catch(() => {});
      }

      return { success: errors.length === 0, configured: true, scanned, ingested, filteredNonShopify, skipped, autoReplied, errors };
    } catch (err: any) {
      logger.error('[SupportGmail] Sync failed', { error: err.message });
      return { success: false, configured: true, scanned, ingested, filteredNonShopify, skipped, autoReplied, errors: [err.message, ...errors] };
    } finally {
      this.syncing = false;
    }
  }
}

export default new SupportGmailSyncService();
