import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import type { TicketThreadMessage } from './support-ticket-master';

const RUNNING = ['OPEN', 'IN_REVIEW', 'REPLIED'];

/**
 * Send an order update inside the customer's running Support Desk email thread.
 * False when there is no such thread or the send failed: the caller then uses
 * WhatsApp. Only a ticket from the order's own email address qualifies, so
 * refund details never go to someone else who quoted the order number.
 * `reference`: already in one of our messages on the thread means already told.
 */
export async function sendToOpenTicket(
  order: { id: number; shopifyOrderName: string; customerEmail?: string | null },
  text: string,
  reference?: string | null
): Promise<boolean> {
  const email = order.customerEmail?.trim();
  if (!email) return false;
  try {
    // Lazy: these pull in most of the Support Desk, which every notification would otherwise load.
    const { buildThreadMessages, threadReplyHeaders } = await import('./support-ticket-master');
    const tickets = await prisma.inboundEmail.findMany({
      where: {
        channel: 'EMAIL',
        status: { in: RUNNING },
        fromEmail: { equals: email, mode: 'insensitive' },
        OR: [{ orderId: order.id }, { shopifyOrderName: order.shopifyOrderName }],
      },
      orderBy: { updatedAt: 'desc' },
      take: 5,
    });
    const ticket = tickets.find((t) => threadReplyHeaders(t).threadId);
    if (!ticket) return false;

    const messages = buildThreadMessages(ticket);
    if (reference && messages.some((m) => m.direction === 'OUTBOUND' && m.body.includes(reference))) return true;

    const { default: gmail } = await import('./support-gmail-sync.service');
    const thread = threadReplyHeaders(ticket);
    const sent = await gmail.sendThreadEmail({ to: ticket.fromEmail, ...thread, text, fromName: 'Youthnic', autoSubmitted: true });

    const now = new Date().toISOString();
    const message: TicketThreadMessage = {
      id: sent.gmailMessageId || `update-${ticket.id}-${now}`,
      direction: 'OUTBOUND',
      authorName: 'Youthnic Care (Auto)',
      authorEmail: sent.fromEmail,
      subject: thread.subject,
      body: text,
      createdAt: now,
      gmailMessageId: sent.gmailMessageId || undefined,
      // AUTO_REPLY, so this does not count as a person taking the ticket over.
      via: 'AUTO_REPLY',
    };
    // Read again: a reply may have been saved while Gmail was sending.
    const latest = (await prisma.inboundEmail.findUnique({ where: { id: ticket.id } }).catch(() => null)) || ticket;
    const ai = (latest.aiAnalysis as Record<string, any>) || {};
    await prisma.inboundEmail
      .update({ where: { id: ticket.id }, data: { aiAnalysis: { ...ai, threadMessages: [...buildThreadMessages(latest), message] as any } } })
      .catch((err: any) => logger.warn('Order update sent but not saved on the ticket', { ticketId: ticket.id, error: err.message }));
    return true;
  } catch (err: any) {
    logger.warn('Order update not sent in the email thread', { orderId: order.id, error: err.message });
    return false;
  }
}
