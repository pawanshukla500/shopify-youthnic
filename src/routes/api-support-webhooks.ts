import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import axios from 'axios';
import delhiveryService from '../modules/delhivery/delhivery.service';
import { readSpreadsheet } from '../modules/accounts/spreadsheet';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { recordManualRefund } from '../modules/accounts/manual-refund.service';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import kwikengageService from '../modules/whatsapp/kwikengage.service';
import gokwikService from '../modules/payments/gokwik.service';
import resendService from '../modules/email/resend.service';
import firebaseService from '../modules/firebase/firebase.service';
import firebaseLearningStore, { sanitizeFirebaseKey } from '../modules/ai/firebase-learning-store.service';
import {
  buildThreadMessages,
  decorateTicketForHelpdesk,
  getSupportCutoverIso,
  getTicketComments,
  setSupportCutoverIso,
  threadReplyHeaders,
} from '../modules/support/support-ticket-master';
import { composeAutoReply, findTicketId, verifyIntent } from '../modules/support/support-assistant';
import { buildCaseFacts, RESHIP_CONFIRM_LINE } from '../modules/support/support-case';
import {
  findRelatedOrders,
  pendingSupportAction,
  refreshCourierStatus,
  reshipBlocker,
  returnBlocker,
  runSupportAction,
  SupportActionBlocked,
  type SupportActionType,
} from '../modules/support/support-actions';
import {
  buildSupportExample,
  evaluateExamples,
  recentSupportExamples,
  saveSupportExample,
} from '../modules/ai/support-examples';
import { mapCategoryToTicketType } from '../modules/ai/support-agent-pipeline';
import supportGmailSyncService, {
  SupportGmailSendError,
  ingestSupportEmail,
} from '../modules/support/support-gmail-sync.service';
import {
  buildOrderGroundedReply,
  classifyNeedsHuman,
  detectExchangeDispatchIssue,
  extractLearningKeywords,
  findCodReturnNeedingDetails,
  getAutomationConfig,
  isRefundQueryText,
  splitEmailQuotes,
  summarizeRelatedOrders,
  updateAutomationConfig,
} from '../modules/support/support-shopify-filter';
import { codPortalLinkFor, isOrderContact } from '../modules/returns/portal-link';
import { sendCodRefundDetailsLink } from '../modules/returns/return-portal';
import emailAnalyzerService from '../modules/ai/email-analyzer.service';
import knowledgeLearnerService from '../modules/ai/knowledge-learner.service';
import metaLlmService from '../modules/ai/meta-llm.service';
import agentMemoryService from '../modules/ai/agent-memory.service';
import conversationAgentService from '../modules/ai/conversation-agent.service';
import notificationEngine from '../modules/notifications/notification.service';
import {
  extractPaymentInstrument,
  formatRefundSource,
  pickHigherRefundStage,
  resolveOrderRefundSummary,
} from '../modules/returns/refund-details';
import { analyticsService } from '../modules/analytics/analytics.service';
import { parsePositiveInt } from './api-helpers';

// ─── Support & Inbound Customer Communications Desk ──────────────

// GET /api/support/diagnostics — Real-time connectivity probe for Delhivery, KwikEngage, Firebase RTDB, Resend
const handle_get_support_diagnostics = async (_req: Request, res: Response): Promise<void> => {
  try {
    // 1. Delhivery Live Probe
    let delhiveryStatus = 'error';
    let delhiveryLatencyMs = 0;
    let delhiveryMessage = 'No API Token configured';
    const dStart = Date.now();
    const token = config.delhivery.apiToken || process.env.DELHIVERY_API_TOKEN;

    if (token) {
      try {
        const dRes = await axios.get(
          'https://track.delhivery.com/c/api/pin-codes/json/?filter_codes=395002',
          {
            headers: { Authorization: `Token ${token}` },
            timeout: 5000,
          }
        );
        delhiveryLatencyMs = Date.now() - dStart;
        if (dRes.status === 200) {
          delhiveryStatus = 'ok';
          delhiveryMessage = `Delhivery Express Production API Live (${delhiveryLatencyMs}ms)`;
        }
      } catch (err: any) {
        delhiveryLatencyMs = Date.now() - dStart;
        delhiveryMessage = err.response?.data?.message || err.message;
      }
    }

    // 2. KwikEngage WhatsApp Probe
    const kwikengageStatus = await kwikengageService.ping();

    // 3. Firebase RTDB Probe
    const firebaseStatus = await firebaseService.ping();

    // 4. Resend Mail Probe
    const resendStatus = await resendService.ping();

    // 5. Meta Model API Probe (muse-spark-1.3-contributor)
    const metaLlmStatus = await metaLlmService.ping();

    const diagnostics = {
      timestamp: new Date().toISOString(),
      delhivery: {
        status: delhiveryStatus,
        latencyMs: delhiveryLatencyMs,
        tokenConfigured: Boolean(token),
        message: delhiveryMessage,
      },
      kwikengage: kwikengageStatus,
      whatsapp: kwikengageStatus,
      firebase: {
        ...firebaseStatus,
        project: 'shopify-134b9',
        databaseUrl: 'https://shopify-134b9-default-rtdb.firebaseio.com',
      },
      resend: {
        ...resendStatus,
        senderDefault: 'contact@youthnic.com',
      },
      supportGmail: await supportGmailSyncService.getStatus(),
      metaLlm: {
        ...metaLlmStatus,
        config: metaLlmService.getConfig(),
      },
      learningStore: firebaseLearningStore.getStoreStatus(),
      cutoverAt: await getSupportCutoverIso(),
    };

    // Update Firebase RTDB diagnostic node asynchronously
    firebaseService.updateSystemDiagnostics(diagnostics).catch(() => {});

    res.json(diagnostics);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/emails — List inbound emails with filtering & stats
const handle_get_support_emails = async (req: Request, res: Response): Promise<void> => {
  try {
    const { urgency, category, status, search, scope = 'all', limit = '50', page = '1' } = req.query;
    const take = Math.min(parsePositiveInt(limit) ?? 50, 200);
    const skip = ((parsePositiveInt(page) ?? 1) - 1) * take;
    const cutoverIso = await getSupportCutoverIso();
    const cutoverDate = new Date(cutoverIso);

    const where: any = {};
    if (scope === 'master') {
      where.createdAt = { gte: cutoverDate };
    } else if (scope === 'archive') {
      where.createdAt = { lt: cutoverDate };
    }
    if (urgency && urgency !== 'ALL') {
      where.urgency = urgency;
    }
    if (category && category !== 'ALL') {
      where.category = category;
    }
    if (status && status !== 'ALL') {
      where.status = status;
    }
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { fromEmail: { contains: q, mode: 'insensitive' } },
        { fromName: { contains: q, mode: 'insensitive' } },
        { subject: { contains: q, mode: 'insensitive' } },
        { shopifyOrderName: { contains: q, mode: 'insensitive' } },
        { bodyText: { contains: q, mode: 'insensitive' } },
        ...(findTicketId(q) ? [{ id: findTicketId(q) }] : []),
      ];
    }

    const [total, emails, urgentCount, openCount, returnCount, resolvedCount, llmHandledCount, automationConfig, allOpenForHumanCount] = await Promise.all([
      prisma.inboundEmail.count({ where }),
      prisma.inboundEmail.findMany({
        where,
        take,
        skip,
        orderBy: [{ urgency: 'asc' }, { createdAt: 'desc' }],
        include: {
          order: {
            select: {
              id: true,
              shopifyOrderName: true,
              status: true,
              totalAmount: true,
              customerPhone: true,
              customerEmail: true,
              hasUrgentSupport: true,
              supportFlag: true,
              paymentMethod: true,
              refundRrn: true,
              refundArn: true,
              refundSource: true,
              refundGatewayStatus: true,
              shipment: {
                select: {
                  waybillNumber: true,
                  status: true,
                  courier: true,
                  trackingLocation: true,
                  trackingStatus: true,
                },
              },
              items: {
                select: {
                  id: true,
                  title: true,
                  variantTitle: true,
                  sku: true,
                  imageUrl: true,
                  price: true,
                  quantity: true,
                },
                take: 8,
              },
              returns: {
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: {
                  id: true,
                  returnStatus: true,
                  refundStatus: true,
                  returnWaybillNumber: true,
                  carrier: true,
                  isExchange: true,
                  refundRrn: true,
                  refundArn: true,
                  refundAmount: true,
                  exchangeForwardAwb: true,
                  exchangeForwardStatus: true,
                  refundDetails: {
                    select: {
                      id: true,
                      method: true,
                      masked: true,
                      updatedAt: true,
                      purgedAt: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),
      prisma.inboundEmail.count({ where: { urgency: 'URGENT', status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { category: 'RETURN_REQUEST', status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { status: { in: ['REPLIED', 'RESOLVED', 'CLOSED'] } } }),
      prisma.inboundEmail.count({ where: { resolvedBy: { contains: 'Auto-Reply' } } }),
      getAutomationConfig(),
      prisma.inboundEmail.findMany({
        where: { status: { in: ['OPEN', 'IN_REVIEW'] } },
        select: { status: true, urgency: true, sentiment: true, category: true, orderId: true, aiAnalysis: true },
      }),
    ]);

    const enriched = emails.map((t: any) => {
      const codRet = t.order?.returns?.find((r: any) => !r.isExchange && r.returnStatus !== 'CANCELLED') || null;
      const isCod = /cod|cash/i.test(String(t.order?.paymentMethod || ''));
      const codPortalLink = isCod ? codPortalLinkFor(t.order, codRet?.id, t.fromEmail) : null;
      const humanCheck = classifyNeedsHuman(t, automationConfig.minConfidence);
      const decorated = decorateTicketForHelpdesk(t);
      return {
        ...decorated,
        codPortalLink,
        needsHuman: humanCheck.needsHuman,
        needsHumanReason: humanCheck.reason,
        llmHandled: /auto-reply/i.test(String(t.resolvedBy || '')),
      };
    });

    // Global queue count independent of current page/filter
    const humanQueueCount = allOpenForHumanCount.filter(
      (t) => classifyNeedsHuman(t, automationConfig.minConfidence).needsHuman
    ).length;

    res.json({
      success: true,
      total,
      cutoverAt: cutoverIso,
      urgentCount,
      openCount,
      returnCount,
      resolvedCount,
      llmHandledCount,
      humanQueueCount,
      emails: enriched,
    });
  } catch (error: any) {
    logger.error('Failed to list support emails', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/needs-attention — Daily human-intervention queue for the CRM pop-up
const handle_get_support_needs_attention = async (_req: Request, res: Response): Promise<void> => {
  try {
    const istDateKey = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
    const [automationConfig, openTickets] = await Promise.all([
      getAutomationConfig(),
      prisma.inboundEmail.findMany({
        where: { status: { in: ['OPEN', 'IN_REVIEW'] } },
        orderBy: [{ urgency: 'asc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          orderId: true,
          shopifyOrderName: true,
          fromName: true,
          fromEmail: true,
          subject: true,
          bodyText: true,
          category: true,
          urgency: true,
          sentiment: true,
          status: true,
          aiAnalysis: true,
          createdAt: true,
        },
      }),
    ]);

    // Compute exact totals BEFORE capping preview items at 25 for the modal UI
    const allMatched = openTickets
      .map((t) => {
        const check = classifyNeedsHuman(t, automationConfig.minConfidence);
        if (!check.needsHuman) return null;
        return {
          id: t.id,
          orderId: t.orderId,
          shopifyOrderName: t.shopifyOrderName,
          fromName: t.fromName || t.fromEmail,
          fromEmail: t.fromEmail,
          subject: t.subject,
          preview: splitEmailQuotes(t.bodyText).latest?.slice(0, 140) || '',
          category: t.category,
          urgency: t.urgency,
          reason: check.reason,
          createdAt: t.createdAt,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    const urgentCount = allMatched.filter((i) => i.urgency === 'URGENT').length;
    res.json({
      success: true,
      dateKey: istDateKey,
      total: allMatched.length,
      urgentCount,
      humanCount: allMatched.length,
      items: allMatched.slice(0, 25),
    });
  } catch (error: any) {
    logger.error('Failed to compute support needs-attention queue', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/inbound — Ingest customer email, analyze with Muse Spark 1.3, flag order, sync to Firebase RTDB
const handle_post_support_inbound = async (req: Request, res: Response): Promise<void> => {
  try {
    const { fromEmail, fromName, subject, bodyText, toEmail = 'contact@youthnic.com', orderNumber } = req.body;
    if (!fromEmail || !subject || !bodyText) {
      res.status(400).json({ success: false, error: 'fromEmail, subject, and bodyText are required.' });
      return;
    }

    const { ticket: emailRecord, analysis } = await ingestSupportEmail({
      fromEmail,
      fromName,
      toEmail,
      subject,
      bodyText,
      orderNumber,
    });

    res.json({
      success: true,
      ticket: emailRecord,
      analysis,
      message: 'Email ingested, analyzed by AI model, and synced to Firebase Realtime Database.',
    });
  } catch (error: any) {
    logger.error('Failed to ingest inbound email', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/emails/:id — Get details of single ticket
const handle_get_support_emails_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const email = await prisma.inboundEmail.findUnique({
      where: { id },
      include: {
        order: {
          include: {
            shipment: { include: { trackingLogs: { orderBy: { scannedAt: 'desc' }, take: 15 } } },
            items: true,
            returns: { orderBy: { createdAt: 'desc' }, include: { refundDetails: true } },
            emailLogs: {
              orderBy: { createdAt: 'desc' },
              take: 5,
            },
          },
        },
      },
    });

    if (!email) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }

    // Fetch customer history, 30-day learning memory & recent tickets for Helpdesk sidebar
    const [history, customerMemory30d, ticketMemory30d, recentCustomerTickets, automationConfig] = await Promise.all([
      firebaseService.getCustomerHistory(email.fromEmail),
      firebaseLearningStore.getCustomerMemory30d(email.fromEmail),
      firebaseLearningStore.getTicketMemory30d(email.id),
      prisma.inboundEmail.findMany({
        where: {
          fromEmail: { equals: email.fromEmail, mode: 'insensitive' },
          id: { not: email.id },
        },
        orderBy: { createdAt: 'desc' },
        take: 6,
        select: {
          id: true,
          subject: true,
          shopifyOrderName: true,
          status: true,
          urgency: true,
          category: true,
          createdAt: true,
        },
      }),
      getAutomationConfig(),
    ]);
    const codRet = (email as any).order?.returns?.find((r: any) => !r.isExchange && r.returnStatus !== 'CANCELLED') || null;
    const isCod = /cod|cash/i.test(String((email as any).order?.paymentMethod || ''));
    const codPortalLink = isCod ? codPortalLinkFor((email as any).order, codRet?.id, email.fromEmail) : null;
    const humanCheck = classifyNeedsHuman(email, automationConfig.minConfidence);
    const decorated = decorateTicketForHelpdesk(email);

    let caseFile = null;
    const caseOrder = (email as any).order;
    if (caseOrder) {
      const ai = (email.aiAnalysis as Record<string, any>) || {};
      const related = await findRelatedOrders(caseOrder).catch(() => []);
      const facts = buildCaseFacts(caseOrder, {
        relatedOrders: related,
        senderEmail: email.fromEmail,
        customerText: ai.cleanLatestText,
      });
      caseFile = {
        facts,
        pendingAction: pendingSupportAction(ai),
        reshipStage: ai.reshipFlow?.stage || null,
        blockers: {
          RESHIP: reshipBlocker(caseOrder, facts, related),
          RETURN: returnBlocker(caseOrder),
          EXCHANGE: returnBlocker(caseOrder),
        },
        actions: ai.actions || [],
        actionBlocked: ai.actionBlocked || null,
      };
    }

    res.json({
      success: true,
      email: {
        ...decorated,
        caseFile,
        codPortalLink,
        needsHuman: humanCheck.needsHuman,
        needsHumanReason: humanCheck.reason,
        llmHandled: /auto-reply/i.test(String(email.resolvedBy || '')),
      },
      customerHistory: history,
      customerMemory30d,
      ticketMemory30d,
      recentCustomerTickets: recentCustomerTickets.map((rt) => ({
        ...rt,
        displaySubject: decorateTicketForHelpdesk(rt).displaySubject,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/emails/:id/reply — Send response directly inside the connected Gmail thread (never Resend)
const handle_post_support_emails_id_reply = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const { replyText, customSubject, resolved = false, learnPattern = false, patternKey } = req.body;

    if (!replyText) {
      res.status(400).json({ success: false, error: 'Reply text is required.' });
      return;
    }

    const ticket = await prisma.inboundEmail.findUnique({
      where: { id },
      include: { order: { include: { shipment: true } } },
    });

    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }

    const prevAi = (ticket.aiAnalysis as Record<string, any>) || {};
    const thread = threadReplyHeaders(ticket);
    // Changing the subject of a threaded reply would start a new conversation for the customer.
    const subject = thread.threadId || thread.inReplyTo ? thread.subject : customSubject || thread.subject;

    // 1. Dispatch reply directly inside the customer's Gmail thread (never Resend).
    const gmailResult = await supportGmailSyncService.sendThreadEmail({
      to: ticket.fromEmail,
      subject,
      text: String(replyText),
      threadId: thread.threadId,
      inReplyTo: thread.inReplyTo,
      references: thread.references,
      fromName: 'Youthnic',
    });
    const effectiveSender = `Youthnic <${gmailResult.fromEmail}>`;

    // 2. Append outbound message into master ticket thread & update PostgreSQL
    const prevMessages = buildThreadMessages(ticket);
    const nowIso = new Date().toISOString();
    const operatorEdited = Boolean(ticket.suggestedReply && ticket.suggestedReply.trim() !== String(replyText).trim());
    const nextMessages = [
      ...prevMessages,
      {
        id: gmailResult.gmailMessageId || `out-${ticket.id}-${Date.now()}`,
        direction: 'OUTBOUND' as const,
        authorName: (req as AuthenticatedRequest).user?.name || 'Youthnic Operator',
        authorEmail: gmailResult.fromEmail,
        subject,
        body: String(replyText),
        createdAt: nowIso,
        gmailMessageId: gmailResult.gmailMessageId || undefined,
        via: 'GMAIL' as const,
      },
    ];

    const updatedTicket = await prisma.inboundEmail.update({
      where: { id },
      data: {
        status: resolved ? 'RESOLVED' : 'REPLIED',
        replyText: String(replyText),
        repliedAt: new Date(nowIso),
        resolvedBy: (req as AuthenticatedRequest).user?.name || 'Operator',
        aiAnalysis: {
          ...prevAi,
          ...(gmailResult.gmailThreadId ? { gmailThreadId: gmailResult.gmailThreadId } : {}),
          ...(String(replyText).includes(RESHIP_CONFIRM_LINE) ? { reshipFlow: { stage: 'OFFERED', at: nowIso } } : {}),
          threadMessages: nextMessages as any,
          comments: getTicketComments(ticket) as any,
        },
      },
    });

    // A person sent this, so it is a reviewed example (personal data removed).
    await saveSupportExample(
      buildSupportExample({ ticket, order: ticket.order, finalReply: String(replyText), replyIndex: nextMessages.length })
    ).catch((error) => logger.warn('Could not save the support example', { error: error?.message }));

    // 2b. Save 30-day learning lesson to Firestore + RTDB for this ticket & customer
    const issueSummary = prevAi.issueSummary || ticket.flagReason || ticket.subject;
    await Promise.all([
      firebaseLearningStore.saveTicketMemory30d({
        ticketId: ticket.id,
        customerKey: sanitizeFirebaseKey(ticket.fromEmail),
        customerIdentifier: ticket.fromEmail,
        shopifyOrderName: ticket.shopifyOrderName || null,
        issueSummary,
        category: ticket.category,
        ticketType: prevAi.ticketType || mapCategoryToTicketType(ticket.category),
        urgency: ticket.urgency,
        sentiment: ticket.sentiment,
        modelUsed: prevAi.agentTrace?.modelUsed || 'operator',
        traceId: prevAi.agentTrace?.traceId,
        operatorEdited,
        approvedReplyPreview: String(replyText).slice(0, 320),
        resolutionOutcome: resolved ? 'RESOLVED' : 'REPLIED',
        learnedLessons: [
          operatorEdited ? 'Operator refined draft before sending' : 'Draft approved as-is',
          `Outcome: ${resolved ? 'Resolved' : 'Replied'} (${ticket.category})`,
        ],
      }),
      firebaseLearningStore.saveCustomerMemory30d({
        customerIdentifier: ticket.fromEmail,
        lesson: {
          ticketId: ticket.id,
          issueSummary: String(issueSummary).slice(0, 180),
          resolutionSummary: String(replyText).slice(0, 220),
          category: ticket.category,
          operatorEdited,
        },
        ...(learnPattern
          ? {
              newFacts: [
                {
                  fact: `Resolved ${ticket.category.toLowerCase().replace(/_/g, ' ')} on ${ticket.shopifyOrderName || `ticket #${ticket.id}`}`,
                  source: 'operator' as const,
                  ticketId: ticket.id,
                },
              ],
            }
          : {}),
      }),
    ]).catch(() => {});

    // 3. Clear urgent flag on order if resolved
    if (resolved && ticket.orderId) {
      await prisma.order.update({
        where: { id: ticket.orderId },
        data: {
          hasUrgentSupport: false,
          supportFlag: null,
        },
      });
    }

    // 4. Record to Firebase RTDB Customer History
    await firebaseService.syncCustomerHistory(ticket.fromEmail, {
      type: 'OUTBOUND_EMAIL',
      channel: 'EMAIL',
      title: subject,
      description: replyText.substring(0, 200),
      timestamp: new Date().toISOString(),
      sender: effectiveSender,
      recipient: ticket.fromEmail,
      orderId: ticket.orderId || undefined,
      shopifyOrderName: ticket.shopifyOrderName || undefined,
      status: resolved ? 'RESOLVED' : 'REPLIED',
    });

    // 5. Update Firebase RTDB Inbound Email node
    await firebaseService.syncInboundEmail({
      ...updatedTicket,
      createdAt: updatedTicket.createdAt,
    });

    // 6. If requested, save to Self-Learning Knowledge Base using clean quote-stripped keywords
    let learnedPatternResult: any = null;
    if (learnPattern) {
      const q = splitEmailQuotes(ticket.bodyText);
      const cleanKeywords = extractLearningKeywords(ticket.subject, q.latest);
      const generatedKey = patternKey || `learned_${ticket.category.toLowerCase()}_${Date.now()}`;
      learnedPatternResult = await knowledgeLearnerService.learnPattern({
        patternKey: generatedKey,
        intent: `Learned from Ticket #${ticket.id} (${ticket.category})`,
        keywords: cleanKeywords || ticket.category.toLowerCase().replace(/_/g, ' '),
        recommendedUrgency: ticket.urgency,
        suggestedAction: `Standard resolution for ${ticket.category}`,
        approvedReply: replyText,
      });
    }

    res.json({
      success: true,
      ticket: updatedTicket,
      gmailResult,
      learnedPattern: learnedPatternResult,
      message: `Reply sent in Gmail thread from ${effectiveSender} and synced to Firebase Realtime Database.`,
    });
  } catch (error: any) {
    if (error instanceof SupportGmailSendError) {
      res.status(error.status).json({ success: false, code: error.code, error: error.message });
      return;
    }
    logger.error('Failed to send support reply', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/emails/:id/learn — Learn resolution pattern into Self-Learning store & RTDB
const handle_post_support_emails_id_learn = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const { patternKey, intent, keywords, approvedReply, recommendedUrgency = 'NORMAL', suggestedAction = 'Standard Resolution' } = req.body;

    const ticket = await prisma.inboundEmail.findUnique({ where: { id } });
    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }

    const key = patternKey || `pattern_${ticket.category.toLowerCase()}_${Date.now()}`;
    const pattern = await knowledgeLearnerService.learnPattern({
      patternKey: key,
      intent: intent || `Learned pattern from ticket #${ticket.id}`,
      keywords: keywords || ticket.subject,
      recommendedUrgency,
      suggestedAction,
      approvedReply: approvedReply || ticket.suggestedReply || '',
    });

    res.json({
      success: true,
      pattern,
      message: 'Pattern successfully learned and synced to Firebase RTDB.',
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/customer-history/:key — Unified timeline of emails, WhatsApp, and order events
const handle_get_support_customer_history_key = async (req: Request, res: Response): Promise<void> => {
  try {
    const key = req.params.key;
    const history = await firebaseService.getCustomerHistory(key);

    // Also pull local PostgreSQL records (emails, orders)
    const [localEmails, localOrders] = await Promise.all([
      prisma.inboundEmail.findMany({
        where: { fromEmail: { equals: key, mode: 'insensitive' } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.order.findMany({
        where: {
          OR: [
            { customerEmail: { equals: key, mode: 'insensitive' } },
            { customerPhone: { contains: key } },
          ],
        },
        include: { shipment: true },
        orderBy: { shopifyCreatedAt: 'desc' },
      }),
    ]);

    res.json({
      success: true,
      key,
      firebaseEvents: history,
      localInboundEmails: localEmails,
      localOrders,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/knowledge-patterns — List learned patterns and cached rules
const handle_get_support_knowledge_patterns = async (_req: Request, res: Response): Promise<void> => {
  try {
    const patterns = await knowledgeLearnerService.getAllPatterns();
    res.json({
      success: true,
      patterns,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/conversation/analyze — Autonomous Meta LLM Conversation Analysis & Action Engine
const handle_post_support_conversation_analyze = async (req: Request, res: Response): Promise<void> => {
  try {
    const { customerIdentifier, text, channel = 'EMAIL', subject = '', orderNumberHint, autoExecuteActions = true } = req.body;
    if (!customerIdentifier || !text) {
      res.status(400).json({ success: false, error: 'customerIdentifier and text are required.' });
      return;
    }

    const result = await conversationAgentService.processConversation({
      customerIdentifier,
      text,
      channel,
      subject,
      orderNumberHint,
      autoExecuteActions,
    });

    res.json({
      success: true,
      analysis: result.analysis,
      triggeredActions: result.triggeredActions,
      customerMemory: result.customerMemory,
      matchedOrder: result.matchedOrder,
      message: 'Conversation analyzed by Meta LLM agent harness and actions processed.',
    });
  } catch (error: any) {
    logger.error('Failed to analyze conversation with Meta LLM agent', { error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/agent/memory/:customerKey — Retrieve customer memory from Firebase RTDB
const handle_get_support_agent_memory_customerKey = async (req: Request, res: Response): Promise<void> => {
  try {
    const memory = await agentMemoryService.getMemory(req.params.customerKey);
    res.json({ success: true, memory });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/agent/memories — List all customer memories in Firebase RTDB
const handle_get_support_agent_memories = async (_req: Request, res: Response): Promise<void> => {
  try {
    const memories = await agentMemoryService.listAllCustomerMemories();
    res.json({ success: true, count: Object.keys(memories).length, memories });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/agent/config — Get current Meta Model API configuration
const handle_get_support_agent_config = (_req: Request, res: Response): void => {
  res.json({ success: true, config: metaLlmService.getConfig() });
};

// POST /api/support/agent/config — Update Meta Model API configuration at runtime
const handle_post_support_agent_config = (req: Request, res: Response): void => {
  try {
    const { apiKey, model, baseUrl } = req.body;
    metaLlmService.updateCredentials(apiKey, model, baseUrl);
    res.json({ success: true, message: 'Meta Model API configuration updated.', config: metaLlmService.getConfig() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/agent/actions/execute — Manually execute or confirm an agent action
const handle_post_support_agent_actions_execute = async (req: Request, res: Response): Promise<void> => {
  try {
    const { customerIdentifier, actionType, orderId, params } = req.body;
    if (!customerIdentifier || !actionType) {
      res.status(400).json({ success: false, error: 'customerIdentifier and actionType are required.' });
      return;
    }

    let actionResult: any = { executed: true };

    if (actionType === 'FLAG_ORDER_URGENT' && orderId) {
      await prisma.order.update({
        where: { id: Number(orderId) },
        data: { hasUrgentSupport: true, supportFlag: params?.flag || 'URGENT_OPERATOR_FLAGGED' },
      });
      actionResult.details = `Order #${orderId} flagged as urgent`;
    } else if (actionType === 'FETCH_DELHIVERY_TRACKING' && params?.waybill) {
      const tracking = await delhiveryService.trackShipment(params.waybill);
      actionResult.details = tracking;
    }

    await agentMemoryService.recordTriggeredAction(customerIdentifier, {
      actionType,
      reason: params?.reason || 'Operator confirmed execution',
      success: true,
      metadata: actionResult,
    });

    res.json({ success: true, actionType, result: actionResult });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/webhooks/whatsapp — Meta Cloud API verification challenge (must be public, no auth).
// Meta sends GET during webhook setup; POST-only handlers never complete verification.
const handle_get_webhooks_whatsapp = (req: Request, res: Response): void => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.challenge']) {
    res.status(200).send(req.query['hub.challenge']);
    return;
  }
  res.status(200).json({ received: true });
};

// POST /api/webhooks/whatsapp — Inbound WhatsApp messages webhook from KwikEngage / Meta
// Public (exempted in requireAuth). Always 200 fast so providers don't retry-storm.
const handle_post_webhooks_whatsapp = async (req: Request, res: Response): Promise<void> => {
  try {
    const payload = req.body;
    // Don't log raw payload — may contain customer PII / message text.
    logger.info('Received WhatsApp inbound webhook', {
      hasSender: Boolean(payload?.sender || payload?.from || payload?.entry),
    });

    // Handle verification challenge if sent by WhatsApp Cloud API via POST
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.challenge']) {
      res.status(200).send(req.query['hub.challenge']);
      return;
    }

    // Guard against oversized/batch-abuse payloads
    if (Array.isArray(payload) && payload.length > 100) {
      logger.warn('WhatsApp webhook batch too large, truncating', { size: payload.length });
      res.status(200).json({ received: true, ignored: true, reason: 'batch_too_large' });
      return;
    }

    // Extract sender phone and message text (supporting KwikEngage or WhatsApp Cloud webhook payload)
    const senderPhone =
      payload.sender ||
      payload.from ||
      payload.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.from ||
      payload.phone;
    const messageText =
      payload.text ||
      payload.message ||
      payload.entry?.[0]?.changes?.[0]?.value?.messages?.[0]?.text?.body;

    if (senderPhone && messageText) {
      // Process through Meta LLM conversation agent harness asynchronously
      conversationAgentService
        .processConversation({
          customerIdentifier: senderPhone,
          text: messageText,
          channel: 'WHATSAPP',
          subject: 'WhatsApp Customer Message',
          autoExecuteActions: true,
        })
        .then((result) => {
          logger.info('Processed inbound WhatsApp with Meta LLM agent harness', {
            senderPhone,
            intent: result.analysis.intent,
            urgency: result.analysis.urgency,
          });
        })
        .catch((err) => {
          logger.error('WhatsApp agent processing error', { error: err.message });
        });
    }

    res.status(200).json({ received: true });
  } catch (error: any) {
    logger.error('WhatsApp webhook processing error', { error: error.message });
    // Still 200 — provider retries would duplicate CRM agent work; cron/backfill catches up.
    res.status(200).json({ received: true, error: 'processing_error' });
  }
};

// POST /api/webhooks/gokwik — Inbound GoKwik payment & refund webhooks
// Public (exempted in requireAuth). Synchronously returns 200 to acknowledge webhook.
const handle_post_webhooks_gokwik = async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = gokwikService.processWebhook(req.body);
    logger.info('Received GoKwik webhook', {
      event: parsed.event,
      entity: parsed.entity,
      merchantOrderId: parsed.merchantOrderId,
      paymentId: parsed.paymentId,
      refundId: parsed.refundId,
      amount: parsed.amount,
      isPayment: parsed.isPayment,
      isRefund: parsed.isRefund,
    });

    if (parsed.isPayment && parsed.merchantOrderId) {
      const order = await prisma.order.findFirst({
        where: {
          OR: [
            { shopifyOrderName: parsed.merchantOrderId },
            { gokwikPaymentId: parsed.paymentId || undefined },
            { paymentProviderPaymentId: parsed.paymentId || undefined },
          ],
        },
      });

      if (order) {
        await prisma.order.update({
          where: { id: order.id },
          data: {
            paymentVerified: true,
            paymentProviderPaymentId: parsed.paymentId || order.paymentProviderPaymentId,
            gokwikPaymentId: parsed.paymentId || order.gokwikPaymentId,
          },
        });
        logger.info('GoKwik payment verified via webhook', {
          orderId: order.id,
          orderName: order.shopifyOrderName,
          paymentId: parsed.paymentId,
        });
      }
    }

    if (parsed.isRefund && (parsed.merchantOrderId || parsed.paymentId)) {
      const order = await prisma.order.findFirst({
        where: {
          OR: [
            ...(parsed.merchantOrderId ? [{ shopifyOrderName: parsed.merchantOrderId }] : []),
            ...(parsed.paymentId ? [{ gokwikPaymentId: parsed.paymentId }, { paymentProviderPaymentId: parsed.paymentId }] : []),
          ],
        },
        include: {
          items: true,
          returns: { include: { items: { include: { orderItem: true } } }, orderBy: { createdAt: 'desc' } },
        },
      });

      if (order) {
        const now = new Date();
        const instrument =
          extractPaymentInstrument({
            receipt: {
              payment_method: parsed.paymentMethod,
              payment_sub_method: parsed.paymentSubMethod,
            },
            paymentGateway: order.paymentGateway,
            paymentMethod: order.paymentMethod,
          }) || order.paymentInstrument;
        const resolvedSource =
          formatRefundSource({
            paymentInstrument: instrument,
            paymentProvider: parsed.provider !== 'gokwik' ? parsed.provider : order.paymentProvider,
            paymentGateway: order.paymentGateway,
          }) || order.refundSource;
        const nextStage =
          parsed.event === 'refund.successful'
            ? pickHigherRefundStage(order.refundGatewayStatus, 'CREDITED')
            : parsed.event === 'refund.failure'
              ? 'FAILED'
              : pickHigherRefundStage(order.refundGatewayStatus, 'INITIATED');
        const newRefArrived = Boolean(
          (parsed.rrn && parsed.rrn !== order.refundRrn) ||
          (parsed.arn && parsed.arn !== order.refundArn)
        );

        await prisma.order.update({
          where: { id: order.id },
          data: {
            ...(instrument ? { paymentInstrument: instrument } : {}),
            ...(parsed.rrn ? { refundRrn: parsed.rrn } : {}),
            ...(parsed.arn ? { refundArn: parsed.arn } : {}),
            ...(resolvedSource ? { refundSource: resolvedSource } : {}),
            ...(nextStage ? { refundGatewayStatus: nextStage } : {}),
            ...(parsed.rrn || parsed.arn || parsed.event === 'refund.successful' ? { refundReferenceUpdatedAt: now } : {}),
          },
        });

        const returnRecord = order.returns.find((r) => !r.isExchange && r.returnStatus !== 'CANCELLED') || null;
        if (returnRecord) {
          if (parsed.event === 'refund.successful') {
            await prisma.return.update({
              where: { id: returnRecord.id },
              data: {
                refundStatus: 'PROCESSED',
                returnStatus: 'REFUNDED',
                refundAmount: parsed.amount ?? returnRecord.refundAmount,
                ...(parsed.rrn ? { refundRrn: parsed.rrn } : {}),
                ...(parsed.arn ? { refundArn: parsed.arn } : {}),
                ...(resolvedSource ? { refundSource: resolvedSource } : {}),
                refundGatewayStatus: nextStage || 'CREDITED',
                refundProcessedAt: returnRecord.refundProcessedAt || now,
                refundCreditedAt: now,
              },
            });
          } else if (parsed.event === 'refund.failure') {
            await prisma.return.update({
              where: { id: returnRecord.id },
              data: {
                refundStatus: 'FAILED',
                refundGatewayStatus: 'FAILED',
                errorMessage: `GoKwik refund failed: ${parsed.event}`,
              },
            });
          } else if (parsed.rrn || parsed.arn || resolvedSource) {
            await prisma.return.update({
              where: { id: returnRecord.id },
              data: {
                ...(parsed.rrn ? { refundRrn: parsed.rrn } : {}),
                ...(parsed.arn ? { refundArn: parsed.arn } : {}),
                ...(resolvedSource ? { refundSource: resolvedSource } : {}),
                ...(nextStage ? { refundGatewayStatus: nextStage } : {}),
              },
            });
          }
        }

        if (newRefArrived && order.customerEmail && parsed.event !== 'refund.failure') {
          const summary = resolveOrderRefundSummary({
            order: {
              ...order,
              paymentInstrument: instrument,
              refundRrn: parsed.rrn || order.refundRrn,
              refundArn: parsed.arn || order.refundArn,
              refundSource: resolvedSource,
              refundGatewayStatus: nextStage,
            },
            returns: order.returns,
          });
          notificationEngine.notifyRefundRrnUpdated(order, summary, returnRecord).catch((err) =>
            logger.warn('Failed to send RRN email from GoKwik webhook', { orderId: order.id, error: err?.message })
          );
        }
      }
    }

    res.status(200).json({ success: true, event: parsed.event });
  } catch (error: any) {
    logger.error('GoKwik webhook processing error', { error: error.message });
    res.status(200).json({ success: false, error: error.message });
  }
};

const handle_get_support_gmail_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json(await supportGmailSyncService.getStatus());
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_get_support_gmail_oauth_url = async (req: Request, res: Response): Promise<void> => {
  try {
    const loginHint = typeof req.query.loginHint === 'string' ? req.query.loginHint : undefined;
    const authUrl = await supportGmailSyncService.createOAuthUrl(loginHint);
    res.json({ success: true, authUrl, redirectUri: supportGmailSyncService.getRedirectUri() });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

const handle_get_support_gmail_oauth_callback = async (req: Request, res: Response): Promise<void> => {
  const base = config.appBaseUrl.replace(/\/+$/, '');
  const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
  if (oauthError) {
    res.redirect(302, `${base}/support?tab=gmail&gmail=error&reason=${encodeURIComponent(oauthError)}`);
    return;
  }
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  try {
    const { userEmail } = await supportGmailSyncService.handleOAuthCallback(code, state);
    res.redirect(302, `${base}/support?tab=gmail&gmail=connected&email=${encodeURIComponent(userEmail)}`);
  } catch (error: any) {
    logger.warn('[SupportGmail] OAuth callback failed', { error: error.message });
    res.redirect(302, `${base}/support?tab=gmail&gmail=error&reason=${encodeURIComponent(error.message || 'OAuth failed')}`);
  }
};

const handle_post_support_gmail_disconnect = async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json(await supportGmailSyncService.disconnect());
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_post_support_gmail_sync = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawDays = Number(req.body?.lookbackDays ?? req.query?.lookbackDays ?? 0);
    const lookbackDays = Number.isFinite(rawDays) && rawDays > 0 ? Math.min(90, Math.floor(rawDays)) : undefined;
    const result = await supportGmailSyncService.syncSupportEmails(lookbackDays ? { lookbackDays } : {});
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_get_support_automation = async (_req: Request, res: Response): Promise<void> => {
  try {
    res.json({ success: true, config: await getAutomationConfig() });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_post_support_automation = async (req: Request, res: Response): Promise<void> => {
  try {
    const configNext = await updateAutomationConfig(req.body || {});
    res.json({ success: true, config: configNext });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_post_support_emails_id_draft = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const loadTicket = () =>
      prisma.inboundEmail.findUnique({
        where: { id },
        include: {
          order: {
            include: {
              shipment: { include: { trackingLogs: { orderBy: { scannedAt: 'desc' }, take: 15 } } },
              items: true,
              returns: { orderBy: { createdAt: 'desc' }, take: 3, include: { refundDetails: true } },
            },
          },
        },
      });
    let ticket = await loadTicket();
    if (ticket && (await refreshCourierStatus(ticket.order))) ticket = (await loadTicket()) || ticket;
    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }

    let relatedOrders: any[] = ticket.order ? [ticket.order] : [];
    if (ticket.order?.shopifyOrderName) {
      const baseName = String(ticket.order.shopifyOrderName).replace(/-(?:EX-FWD|EX|FWD|RS)$/i, '');
      const siblings = await prisma.order
        .findMany({
          where: {
            OR: [
              { shopifyOrderName: { equals: baseName, mode: 'insensitive' } },
              { shopifyOrderName: { startsWith: `${baseName}-`, mode: 'insensitive' } },
            ],
          },
          include: {
            shipment: true,
            items: true,
            returns: { orderBy: { createdAt: 'desc' }, take: 3, include: { refundDetails: true } },
          },
        })
        .catch(() => []);
      const byId = new Map<number, any>();
      for (const o of [...relatedOrders, ...siblings]) {
        if (o?.id) byId.set(o.id, o);
      }
      relatedOrders = [...byId.values()];
    }

    const exchangeAlert = detectExchangeDispatchIssue(relatedOrders);
    const codPendingReturn = findCodReturnNeedingDetails(ticket.order);
    const codPortalLink = codPortalLinkFor(ticket.order, codPendingReturn?.id, ticket.fromEmail);
    const q = splitEmailQuotes(ticket.bodyText);
    const ai = (ticket.aiAnalysis as Record<string, any>) || {};
    // A person's choice stands; otherwise check the stored intent against the customer's words again.
    const category = ai.categorySetByAgent || ai.returnFlow ? ticket.category : verifyIntent(ticket.category, q.latest);
    const caseFacts = ticket.order
      ? buildCaseFacts(ticket.order, { relatedOrders, senderEmail: ticket.fromEmail, customerText: q.latest })
      : null;
    const offerReship = Boolean(
      caseFacts &&
        isOrderContact(ticket.order, ticket.fromEmail) &&
        !ai.reshipFlow &&
        !reshipBlocker(ticket.order, caseFacts, relatedOrders)
    );

    const draft = buildOrderGroundedReply({
      customerName: ticket.fromName,
      category,
      order: ticket.order,
      exchangeAlert,
      codPortalLink,
      lastYouthnicNote: ai.lastYouthnicNote || q.lastYouthnicNote,
      latestCustomerText: q.latest,
      caseFacts,
      offerReship,
    });
    await prisma.inboundEmail.update({
      where: { id },
      data: {
        suggestedReply: draft,
        category,
        aiAnalysis: {
          ...ai,
          caseFacts: caseFacts as any,
          discrepancies: caseFacts?.discrepancies || [],
          cleanLatestText: q.latest,
          ...(category !== ticket.category
            ? {
                aiIntent: ai.aiIntent || ticket.category,
                ticketType: mapCategoryToTicketType(category),
                issueSummary: `Customer is asking where ${ticket.order?.shopifyOrderName || 'the order'} is.`,
              }
            : {}),
        },
      },
    });
    res.json({ success: true, draft, exchangeAlert, codReturnId: codPendingReturn?.id || null, codPortalLink });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_post_support_emails_id_cod_refund_link = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const ticket = await prisma.inboundEmail.findUnique({
      where: { id },
      include: {
        order: {
          include: {
            returns: { orderBy: { createdAt: 'desc' }, include: { refundDetails: true } },
          },
        },
      },
    });
    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }
    const returnIdInput = Number(req.body?.returnId || 0);
    const codRet = returnIdInput
      ? ticket.order?.returns?.find((r) => r.id === returnIdInput) || null
      : findCodReturnNeedingDetails(ticket.order) || ticket.order?.returns?.find((r) => !r.isExchange) || null;
    if (!codRet) {
      res.status(400).json({ success: false, error: 'No eligible COD return found for this ticket.' });
      return;
    }
    const closeTicket = req.body?.closeTicket !== false;
    let gmailResult: Awaited<ReturnType<typeof supportGmailSyncService.sendThreadEmail>> | null = null;
    const prevAi = (ticket.aiAnalysis as Record<string, any>) || {};
    const thread = threadReplyHeaders(ticket);
    const replySubject = thread.subject;
    const nextStatus = closeTicket ? 'RESOLVED' : 'REPLIED';

    // Someone else writing about this order must not receive its refund form:
    // it goes to the order's own phone and email, and the ticket stays open.
    const sentToOrderContact = !isOrderContact(ticket.order, ticket.fromEmail);
    const result = await sendCodRefundDetailsLink(codRet.id, sentToOrderContact ? {} : {
      sendEmail: async ({ text }) => {
        gmailResult = await supportGmailSyncService.sendThreadEmail({
          to: ticket.fromEmail,
          ...thread,
          text,
          fromName: 'Youthnic',
        });
        const nowIso = new Date().toISOString();
        const nextMessages = [
          ...buildThreadMessages(ticket),
          {
            id: gmailResult.gmailMessageId || `cod-${ticket.id}-${Date.now()}`,
            direction: 'OUTBOUND' as const,
            authorName: (req as AuthenticatedRequest).user?.name || 'Youthnic Operator',
            authorEmail: gmailResult.fromEmail,
            subject: replySubject,
            body: text,
            createdAt: nowIso,
            gmailMessageId: gmailResult.gmailMessageId || undefined,
            via: 'GMAIL' as const,
          },
        ];
        await prisma.inboundEmail.update({
          where: { id },
          data: {
            status: nextStatus,
            category: 'REFUND_STATUS',
            replyText: text,
            repliedAt: new Date(nowIso),
            resolvedBy: (req as AuthenticatedRequest).user?.name || 'Operator',
            aiAnalysis: {
              ...prevAi,
              ticketType: 'Refund',
              ...(gmailResult.gmailThreadId ? { gmailThreadId: gmailResult.gmailThreadId } : {}),
              threadMessages: nextMessages as any,
              comments: getTicketComments(ticket) as any,
            },
          },
        });
        if (closeTicket && ticket.orderId) {
          await prisma.order
            .update({
              where: { id: ticket.orderId },
              data: { hasUrgentSupport: false, supportFlag: null },
            })
            .catch(() => {});
        }
        await firebaseService
          .syncCustomerHistory(ticket.fromEmail, {
            type: 'OUTBOUND_EMAIL',
            channel: 'EMAIL',
            title: replySubject,
            description: text.substring(0, 200),
            timestamp: nowIso,
            sender: `Youthnic <${gmailResult.fromEmail}>`,
            recipient: ticket.fromEmail,
            orderId: ticket.orderId || undefined,
            shopifyOrderName: ticket.shopifyOrderName || undefined,
            status: nextStatus,
          })
          .catch(() => {});
        await firebaseLearningStore
          .saveTicketMemory30d({
            ticketId: ticket.id,
            customerKey: sanitizeFirebaseKey(ticket.fromEmail),
            customerIdentifier: ticket.fromEmail,
            shopifyOrderName: ticket.shopifyOrderName || null,
            issueSummary: prevAi.issueSummary || ticket.flagReason || ticket.subject,
            category: 'REFUND_STATUS',
            ticketType: 'Refund',
            urgency: ticket.urgency,
            sentiment: ticket.sentiment,
            modelUsed: prevAi.agentTrace?.modelUsed || 'operator',
            resolutionOutcome: nextStatus,
            learnedLessons: ['COD refund form sent via Gmail thread and WhatsApp; closed from Support Desk'],
          })
          .catch(() => {});
      },
    });
    if (!result.sent && !result.alreadyShared) {
      res.status(result.reason?.includes('not configured') ? 503 : 400).json({ success: false, error: result.reason || 'Could not send COD refund form link.', ...result });
      return;
    }
    res.json({ success: true, returnId: codRet.id, closed: Boolean(result.sent && closeTicket && !sentToOrderContact), sentToOrderContact, gmailResult, ...result });
  } catch (error: any) {
    if (error instanceof SupportGmailSendError) {
      res.status(error.status).json({ success: false, code: error.code, error: error.message });
      return;
    }
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_post_support_emails_retriage = async (_req: Request, res: Response): Promise<void> => {
  try {
    const orderInclude = {
      shipment: { include: { trackingLogs: { orderBy: { scannedAt: 'desc' as const }, take: 15 } } },
      items: true,
      returns: { orderBy: { createdAt: 'desc' as const }, take: 3, include: { refundDetails: true } },
    };
    const openTickets = await prisma.inboundEmail.findMany({
      where: { status: { in: ['OPEN', 'IN_REVIEW'] } },
      orderBy: { createdAt: 'desc' },
      take: 50,
      include: { order: { include: orderInclude } },
    });

    let updated = 0;
    let refundDetected = 0;
    let exchangeCritical = 0;
    let flagged = 0;

    for (const t of openTickets) {
      const q = splitEmailQuotes(t.bodyText);
      const customerLower = `${t.subject} ${q.latest}`.toLowerCase();
      const priorAskedRefundOrPayout = Boolean(q.lastYouthnicNote && /\b(upi|bank\s+details|refund|account\s+number|ifsc)\b/i.test(q.lastYouthnicNote));
      const claimedSentReply = /\b(already\s+sent|sent\s+it|shared\s+it|bhej\s+diya|bheja\s+hai|de\s+diya)\b/i.test(q.latest);

      let relatedOrders: any[] = t.order ? [t.order] : [];
      if (t.order?.shopifyOrderName) {
        const baseName = String(t.order.shopifyOrderName).replace(/-(?:EX-FWD|EX|FWD|RS)$/i, '');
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

      const exchangeAlert = detectExchangeDispatchIssue(relatedOrders);
      let nextCategory = t.category;
      let nextUrgency = t.urgency;
      if (exchangeAlert?.isCritical) {
        nextCategory = 'EXCHANGE_REQUEST';
        nextUrgency = 'URGENT';
        exchangeCritical++;
      } else if (
        isRefundQueryText(customerLower) ||
        (priorAskedRefundOrPayout && claimedSentReply)
      ) {
        nextCategory = 'REFUND_STATUS';
        nextUrgency = t.urgency === 'URGENT' ? 'URGENT' : 'HIGH';
        refundDetected++;
      }

      const codPendingReturn = findCodReturnNeedingDetails(t.order);
      const codPortalLink = codPortalLinkFor(t.order, codPendingReturn?.id, t.fromEmail);
      const prevAi = (t.aiAnalysis as Record<string, any>) || {};
      if (!exchangeAlert?.isCritical) {
        nextCategory = prevAi.categorySetByAgent || prevAi.returnFlow ? t.category : verifyIntent(nextCategory, q.latest);
      }
      const caseFacts = t.order
        ? buildCaseFacts(t.order, { relatedOrders, senderEmail: t.fromEmail, customerText: q.latest })
        : null;
      if (caseFacts?.discrepancies.length) flagged++;
      const draft = buildOrderGroundedReply({
        customerName: t.fromName,
        category: nextCategory,
        order: t.order,
        exchangeAlert,
        codPortalLink,
        lastYouthnicNote: q.lastYouthnicNote,
        latestCustomerText: q.latest,
        caseFacts,
        offerReship: Boolean(
          caseFacts &&
            isOrderContact(t.order, t.fromEmail) &&
            !prevAi.reshipFlow &&
            !reshipBlocker(t.order, caseFacts, relatedOrders)
        ),
      });

      const { exchangeAlert: _staleExchangeAlert, ...restPrevAi } = (t.aiAnalysis as Record<string, any>) || {};
      const nextSummary = exchangeAlert?.isCritical
        ? exchangeAlert.reason
        : codPendingReturn && nextCategory === 'REFUND_STATUS'
          ? `COD refund payout pending for ${t.order?.shopifyOrderName || t.shopifyOrderName || 'order'} — send UPI/bank form link so refund issues after QC.`
          : restPrevAi.issueSummary;
      await prisma.inboundEmail.update({
        where: { id: t.id },
        data: {
          category: nextCategory,
          urgency: nextUrgency,
          flagReason: exchangeAlert?.isCritical
            ? exchangeAlert.reason
            : codPendingReturn && nextCategory === 'REFUND_STATUS'
              ? `COD refund payout pending — share secure UPI/bank form`
              : t.flagReason,
          suggestedReply: draft,
          aiAnalysis: {
            ...restPrevAi,
            issueSummary: nextSummary,
            ticketType: mapCategoryToTicketType(nextCategory),
            relatedOrders: summarizeRelatedOrders(relatedOrders) as any,
            ...(exchangeAlert?.isCritical ? { exchangeAlert: exchangeAlert as any } : {}),
            caseFacts: caseFacts as any,
            discrepancies: caseFacts?.discrepancies || [],
            ...(nextCategory !== t.category ? { aiIntent: restPrevAi.aiIntent || t.category } : {}),
            codRefundNeeded: Boolean(codPendingReturn),
            codReturnId: codPendingReturn?.id || null,
            cleanLatestText: q.latest,
            hasQuotedHistory: Boolean(q.quoted),
            ...(q.lastYouthnicNote ? { lastYouthnicNote: q.lastYouthnicNote } : {}),
          },
        },
      });
      updated++;
    }

    res.json({ success: true, updated, refundDetected, exchangeCritical, flagged });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const SUPPORT_CATEGORIES = new Set([
  'ORDER_STATUS',
  'TRANSIT_DELAY',
  'RETURN_REQUEST',
  'EXCHANGE_REQUEST',
  'DAMAGED_ITEM',
  'REFUND_STATUS',
  'CANCELLATION',
  'GENERAL_INQUIRY',
]);

// PATCH /api/support/emails/:id — Helpdesk metadata update (status, urgency, assignee, ticketType, tags, order link)
const handle_patch_support_emails_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const ticket = await prisma.inboundEmail.findUnique({ where: { id } });
    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }
    const { status, urgency, assignee, ticketType, tags, orderNumber, orderId, category } = req.body || {};
    const allowedStatuses = new Set(['OPEN', 'IN_REVIEW', 'REPLIED', 'RESOLVED', 'CLOSED']);
    const allowedUrgencies = new Set(['URGENT', 'HIGH', 'NORMAL', 'LOW']);
    const prevAi = (ticket.aiAnalysis as Record<string, any>) || {};
    const data: any = {};
    if (status && allowedStatuses.has(String(status).toUpperCase())) {
      data.status = String(status).toUpperCase();
    }
    if (urgency && allowedUrgencies.has(String(urgency).toUpperCase())) {
      data.urgency = String(urgency).toUpperCase();
    }
    if (category && SUPPORT_CATEGORIES.has(String(category).toUpperCase())) {
      data.category = String(category).toUpperCase();
    }
    let linkedOrder: any = null;
    if (orderId) {
      linkedOrder = await prisma.order.findUnique({ where: { id: Number(orderId) } });
    } else if (typeof orderNumber === 'string' && orderNumber.trim()) {
      const clean = orderNumber.trim().replace(/^#/, '');
      linkedOrder = await prisma.order.findFirst({
        where: {
          OR: [
            { shopifyOrderName: { equals: clean, mode: 'insensitive' } },
            { shopifyOrderName: { equals: `#${clean}`, mode: 'insensitive' } },
          ],
        },
      });
    }
    if (linkedOrder) {
      data.orderId = linkedOrder.id;
      data.shopifyOrderId = String(linkedOrder.id);
      data.shopifyOrderName = linkedOrder.shopifyOrderName;
    }
    data.aiAnalysis = {
      ...prevAi,
      ...(assignee !== undefined ? { assignee: assignee ? String(assignee).trim().slice(0, 80) : null } : {}),
      // A person's correction: keep what the AI said so the two can be compared.
      ...(data.category
        ? { categorySetByAgent: true, aiIntent: prevAi.aiIntent || ticket.category, ticketType: mapCategoryToTicketType(data.category) }
        : {}),
      ...(ticketType !== undefined ? { ticketType: String(ticketType).trim().slice(0, 40) } : {}),
      ...(Array.isArray(tags) ? { tags: [...new Set(tags.map((t: any) => String(t).trim().slice(0, 32)).filter(Boolean))].slice(0, 12) } : {}),
    };
    const updated = await prisma.inboundEmail.update({
      where: { id },
      data,
      include: {
        order: { include: { shipment: true, items: true, returns: { orderBy: { createdAt: 'desc' }, take: 3, include: { refundDetails: true } } } },
      },
    });
    if (data.status === 'RESOLVED' || data.status === 'CLOSED') {
      await firebaseLearningStore
        .saveTicketMemory30d({
          ticketId: updated.id,
          customerKey: sanitizeFirebaseKey(updated.fromEmail),
          customerIdentifier: updated.fromEmail,
          shopifyOrderName: updated.shopifyOrderName || null,
          issueSummary: prevAi.issueSummary || updated.flagReason || updated.subject,
          category: updated.category,
          ticketType: (updated.aiAnalysis as any)?.ticketType || mapCategoryToTicketType(updated.category),
          urgency: updated.urgency,
          sentiment: updated.sentiment,
          modelUsed: prevAi.agentTrace?.modelUsed || 'operator',
          resolutionOutcome: data.status,
          learnedLessons: [`Ticket marked ${data.status} by ${(req as AuthenticatedRequest).user?.name || 'Operator'}`],
        })
        .catch(() => {});
    }
    res.json({ success: true, email: decorateTicketForHelpdesk(updated) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/emails/:id/actions — a person creates the reshipment, return or exchange
const handle_post_support_emails_id_action = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const type = String(req.body?.type || '').toUpperCase() as SupportActionType;
    if (!['RESHIP', 'RETURN', 'EXCHANGE'].includes(type)) {
      res.status(400).json({ success: false, error: 'Unknown action.' });
      return;
    }
    if (type === 'RESHIP' && req.body?.confirmed !== true) {
      res.status(400).json({ success: false, error: 'Confirm that the customer agreed to the address first.' });
      return;
    }
    const result = await runSupportAction({
      ticketId: id,
      type,
      actor: (req as AuthenticatedRequest).user?.name || 'Operator',
      manual: true,
    });
    // The confirmation waits as the draft; a person still presses send.
    const ticket = await prisma.inboundEmail.findUnique({ where: { id } });
    const draft = composeAutoReply({ name: ticket?.fromName, body: result.message });
    await prisma.inboundEmail.update({ where: { id }, data: { suggestedReply: draft } });
    res.json({ success: true, result, draft });
  } catch (error: any) {
    res.status(error instanceof SupportActionBlocked ? 409 : 500).json({ success: false, error: error.message });
  }
};

// GET /api/support/evaluation — replay reviewed examples through the current model or rules
const handle_get_support_evaluation = async (req: Request, res: Response): Promise<void> => {
  try {
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 25));
    const report = await evaluateExamples(await recentSupportExamples(limit), async (message, others) => {
      const analysis = await metaLlmService.analyzeConversation({
        customerIdentifier: 'evaluation',
        inboundText: message,
        channel: 'EMAIL',
        examples: others,
      });
      const intent = verifyIntent(analysis.intent, message);
      return intent === 'SIZE_EXCHANGE' ? 'EXCHANGE_REQUEST' : intent;
    });
    const llm = metaLlmService.getConfig();
    res.json({ success: true, model: llm.apiKeySet ? llm.model : 'keyword rules', ...report });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/emails/:id/comment — Private internal operator comment (never emailed)
const handle_post_support_emails_id_comment = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const body = String(req.body?.body || '').trim();
    if (!body) {
      res.status(400).json({ success: false, error: 'Comment text is required.' });
      return;
    }
    const ticket = await prisma.inboundEmail.findUnique({ where: { id } });
    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }
    const prevAi = (ticket.aiAnalysis as Record<string, any>) || {};
    const user = (req as AuthenticatedRequest).user;
    const comment = {
      id: `cmt-${id}-${Date.now()}`,
      authorName: user?.name || 'Operator',
      authorEmail: user?.email || undefined,
      body: body.slice(0, 2000),
      createdAt: new Date().toISOString(),
    };
    const nextComments = [...getTicketComments(ticket), comment];
    const updated = await prisma.inboundEmail.update({
      where: { id },
      data: {
        aiAnalysis: {
          ...prevAi,
          threadMessages: buildThreadMessages(ticket) as any,
          comments: nextComments as any,
        },
      },
    });
    res.json({ success: true, comment, comments: nextComments, email: decorateTicketForHelpdesk(updated) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/emails/:id/reanalyze — Run Muse LLM 3-agent pipeline on existing ticket
const handle_post_support_emails_id_reanalyze = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const ticket = await prisma.inboundEmail.findUnique({ where: { id } });
    if (!ticket) {
      res.status(404).json({ success: false, error: 'Support ticket not found.' });
      return;
    }
    const q = splitEmailQuotes(ticket.bodyText);
    const analysis = await emailAnalyzerService.analyzeInboundEmail({
      fromEmail: ticket.fromEmail,
      fromName: ticket.fromName || undefined,
      subject: ticket.subject,
      bodyText: q.latest || ticket.bodyText || '',
      toEmail: ticket.toEmail,
    });
    const prevAi = (ticket.aiAnalysis as Record<string, any>) || {};
    const pipeline = analysis.pipeline;
    const issueSummary = pipeline?.issueSummary || analysis.flagReason;
    const updated = await prisma.inboundEmail.update({
      where: { id },
      data: {
        category: analysis.category,
        urgency: analysis.urgency,
        sentiment: analysis.sentiment,
        flagReason: analysis.flagReason,
        suggestedReply: analysis.suggestedReply,
        aiAnalysis: {
          ...prevAi,
          confidence: pipeline?.confidence ?? analysis.confidence,
          issueSummary,
          ticketType: pipeline?.ticketType || mapCategoryToTicketType(analysis.category),
          tags: pipeline?.tags || prevAi.tags || [mapCategoryToTicketType(analysis.category)],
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
        },
      },
      include: {
        order: { include: { shipment: true, items: true, returns: { orderBy: { createdAt: 'desc' }, take: 3, include: { refundDetails: true } } } },
      },
    });
    await firebaseLearningStore
      .saveTicketMemory30d({
        ticketId: updated.id,
        customerKey: sanitizeFirebaseKey(updated.fromEmail),
        customerIdentifier: updated.fromEmail,
        shopifyOrderName: updated.shopifyOrderName || null,
        issueSummary,
        category: updated.category,
        ticketType: (updated.aiAnalysis as any)?.ticketType || mapCategoryToTicketType(updated.category),
        urgency: updated.urgency,
        sentiment: updated.sentiment,
        modelUsed: pipeline?.modelUsed || analysis.modelUsed || 'muse-spark-1.3-contributor',
        traceId: pipeline?.traceId,
        learnedLessons: pipeline?.learnedFacts || [],
      })
      .catch(() => {});
    res.json({ success: true, email: decorateTicketForHelpdesk(updated), pipeline });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/cutover — Set ticket-master start date ("from today onward")
const handle_post_support_cutover = async (req: Request, res: Response): Promise<void> => {
  try {
    const cutoverAt = await setSupportCutoverIso(req.body?.cutoverAt);
    res.json({ success: true, cutoverAt });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/support/memory/:customerKey — Read 30-day Firestore + RTDB customer learning record
const handle_get_support_memory_30d = async (req: Request, res: Response): Promise<void> => {
  try {
    const memory = await firebaseLearningStore.getCustomerMemory30d(req.params.customerKey);
    res.json({ success: true, store: firebaseLearningStore.getStoreStatus(), memory });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/memory/prune — Prune expired >30-day learning docs
const handle_post_support_memory_prune = async (_req: Request, res: Response): Promise<void> => {
  try {
    const result = await firebaseLearningStore.pruneExpiredMemories();
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export function registerSupportWebhooksRoutes(router: Router): void {
  router.get('/support/diagnostics', handle_get_support_diagnostics);
  router.get('/support/emails', handle_get_support_emails);
  router.get('/support/needs-attention', handle_get_support_needs_attention);
  router.post('/support/emails/retriage', handle_post_support_emails_retriage);
  router.post('/support/cutover', handle_post_support_cutover);
  router.get('/support/memory/:customerKey', handle_get_support_memory_30d);
  router.post('/support/memory/prune', handle_post_support_memory_prune);
  router.post('/support/inbound', handle_post_support_inbound);
  router.get('/support/automation', handle_get_support_automation);
  router.post('/support/automation', handle_post_support_automation);
  router.get('/support/gmail/status', handle_get_support_gmail_status);
  router.get('/support/gmail/oauth/url', handle_get_support_gmail_oauth_url);
  router.get('/support/gmail/oauth/callback', handle_get_support_gmail_oauth_callback);
  router.post('/support/gmail/disconnect', handle_post_support_gmail_disconnect);
  router.post('/support/gmail/sync', handle_post_support_gmail_sync);
  router.get('/support/emails/:id', handle_get_support_emails_id);
  router.patch('/support/emails/:id', handle_patch_support_emails_id);
  router.post('/support/emails/:id/comment', handle_post_support_emails_id_comment);
  router.post('/support/emails/:id/actions', handle_post_support_emails_id_action);
  router.get('/support/evaluation', handle_get_support_evaluation);
  router.post('/support/emails/:id/reanalyze', handle_post_support_emails_id_reanalyze);
  router.post('/support/emails/:id/draft', handle_post_support_emails_id_draft);
  router.post('/support/emails/:id/send-cod-refund-link', handle_post_support_emails_id_cod_refund_link);
  router.post('/support/emails/:id/reply', handle_post_support_emails_id_reply);
  router.post('/support/emails/:id/learn', handle_post_support_emails_id_learn);
  router.get('/support/customer-history/:key', handle_get_support_customer_history_key);
  router.get('/support/knowledge-patterns', handle_get_support_knowledge_patterns);
  router.post('/support/conversation/analyze', handle_post_support_conversation_analyze);
  router.get('/support/agent/memory/:customerKey', handle_get_support_agent_memory_customerKey);
  router.get('/support/agent/memories', handle_get_support_agent_memories);
  router.get('/support/agent/config', handle_get_support_agent_config);
  router.post('/support/agent/config', handle_post_support_agent_config);
  router.post('/support/agent/actions/execute', handle_post_support_agent_actions_execute);
  router.get('/webhooks/whatsapp', handle_get_webhooks_whatsapp);
  router.post('/webhooks/whatsapp', handle_post_webhooks_whatsapp);
  router.post('/webhooks/gokwik', handle_post_webhooks_gokwik);
}
