/**
 * Ticket-as-Master helpers (Frappe Helpdesk semantics without Prisma migration).
 *
 * All inbound emails received from today onward are stored as canonical master tickets
 * (`InboundEmail`). Replies in the same `gmailThreadId` append to `aiAnalysis.threadMessages[]`
 * instead of spawning duplicate tickets. Pre-cutover emails remain accessible in the archive.
 */

import prisma from '../../database/prisma';
import { cleanTicketSubject, computeTicketSla, mapCategoryToTicketType, type HelpdeskTicketType } from '../ai/support-agent-pipeline';
import { ticketNumber } from './support-assistant';
import { splitEmailQuotes } from './support-shopify-filter';

export const SUPPORT_TICKET_CUTOVER_KEY = 'support_ticket_cutover_at';
export const DEFAULT_TICKET_CUTOVER_ISO = '2026-12-28T00:00:00.000Z';

export interface TicketThreadMessage {
  id: string;
  direction: 'INBOUND' | 'OUTBOUND';
  authorName: string;
  authorEmail: string;
  subject: string;
  body: string;
  quoted?: string | null;
  createdAt: string;
  gmailMessageId?: string;
  via?: 'GMAIL' | 'RESEND' | 'AUTO_REPLY' | 'SIMULATED' | 'WHATSAPP';
}

export interface TicketInternalComment {
  id: string;
  authorName: string;
  authorEmail?: string;
  body: string;
  createdAt: string;
}

export async function getSupportCutoverIso(): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key: SUPPORT_TICKET_CUTOVER_KEY } }).catch(() => null);
  const val = String(row?.value || '').trim();
  if (val && !Number.isNaN(Date.parse(val))) return new Date(val).toISOString();
  return DEFAULT_TICKET_CUTOVER_ISO;
}

export async function setSupportCutoverIso(iso?: string): Promise<string> {
  const next = iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toISOString() : new Date().toISOString();
  await prisma.setting.upsert({
    where: { key: SUPPORT_TICKET_CUTOVER_KEY },
    create: { key: SUPPORT_TICKET_CUTOVER_KEY, value: next },
    update: { value: next },
  });
  return next;
}

/** Build a normalized chronological message list for both new master tickets and legacy rows. */
export function buildThreadMessages(ticket: any): TicketThreadMessage[] {
  const ai = (ticket?.aiAnalysis && typeof ticket.aiAnalysis === 'object' ? ticket.aiAnalysis : {}) as Record<string, any>;
  if (Array.isArray(ai.threadMessages) && ai.threadMessages.length > 0) {
    return ai.threadMessages;
  }
  const split = splitEmailQuotes(ticket?.bodyText);
  const msgs: TicketThreadMessage[] = [
    {
      id: `in-${ticket?.id || '0'}-0`,
      direction: 'INBOUND',
      authorName: ticket?.fromName || ticket?.fromEmail || 'Customer',
      authorEmail: ticket?.fromEmail || '',
      subject: ticket?.subject || '',
      body: split.latest || ticket?.bodyText || '',
      quoted: split.quoted || null,
      createdAt: new Date(ticket?.createdAt || Date.now()).toISOString(),
      gmailMessageId: ai.gmailMessageId || undefined,
      via: ai.gmailMessageId ? 'GMAIL' : 'SIMULATED',
    },
  ];
  if (ticket?.replyText && ticket?.repliedAt) {
    msgs.push({
      id: `out-${ticket.id}-0`,
      direction: 'OUTBOUND',
      authorName: ticket.resolvedBy || 'Youthnic Care',
      authorEmail: 'contact@youthnic.com',
      subject: `Re: ${ticket.subject || ''}`,
      body: String(ticket.replyText),
      createdAt: new Date(ticket.repliedAt).toISOString(),
      via: /auto-reply/i.test(String(ticket.resolvedBy || '')) ? 'AUTO_REPLY' : 'RESEND',
    });
  }
  return msgs;
}

/**
 * Where the next outbound message of a ticket goes. Gmail only keeps it in the
 * customer's thread when the thread id, reply headers and subject all match.
 */
export function threadReplyHeaders(ticket: any): {
  subject: string;
  threadId?: string;
  inReplyTo?: string;
  references?: string;
} {
  const ai = (ticket?.aiAnalysis && typeof ticket.aiAnalysis === 'object' ? ticket.aiAnalysis : {}) as Record<string, any>;
  const inReplyTo = String(ai.rfcMessageId || '').trim() || undefined;
  return {
    subject: `Re: ${String(ai.threadSubject || ticket?.subject || '').replace(/^(?:\s*re\s*:\s*)+/i, '')}`,
    threadId: String(ai.gmailThreadId || '').trim() || undefined,
    inReplyTo,
    references: String(ai.references || '').trim() || inReplyTo,
  };
}

export function getTicketComments(ticket: any): TicketInternalComment[] {
  const ai = (ticket?.aiAnalysis && typeof ticket.aiAnalysis === 'object' ? ticket.aiAnalysis : {}) as Record<string, any>;
  return Array.isArray(ai.comments) ? ai.comments : [];
}

/** Add computed Helpdesk fields (cleaned subject, summary, SLA, tags, type, assignee, thread/comments). */
export function decorateTicketForHelpdesk(ticket: any): any {
  const ai = (ticket?.aiAnalysis && typeof ticket.aiAnalysis === 'object' ? ticket.aiAnalysis : {}) as Record<string, any>;
  const split = splitEmailQuotes(ticket?.bodyText);
  const orderName = ticket?.shopifyOrderName || ticket?.order?.shopifyOrderName || null;
  const ticketType: HelpdeskTicketType = ai.ticketType || mapCategoryToTicketType(ticket?.category);
  const issueSummary =
    ai.issueSummary ||
    (ai.exchangeAlert?.isCritical ? ai.exchangeAlert.reason : null) ||
    ticket?.flagReason ||
    cleanTicketSubject(ticket?.subject, orderName);
  return {
    ...ticket,
    ticketNumber: ticketNumber(ticket?.id || 0),
    displaySubject: cleanTicketSubject(ticket?.subject, orderName),
    issueSummary,
    ticketType,
    assignee: ai.assignee || null,
    tags: Array.isArray(ai.tags) ? ai.tags : [ticketType],
    sla: computeTicketSla({
      urgency: ticket?.urgency,
      status: ticket?.status,
      createdAt: ticket?.createdAt || new Date(),
      repliedAt: ticket?.repliedAt || null,
      updatedAt: ticket?.updatedAt || null,
    }),
    threadMessages: buildThreadMessages(ticket),
    comments: getTicketComments(ticket),
    agentTrace: ai.agentTrace || null,
    cleanLatestText: ai.cleanLatestText || split.latest,
    hasQuotedHistory: Boolean(split.quoted),
    lastYouthnicNote: ai.lastYouthnicNote || split.lastYouthnicNote || null,
  };
}
