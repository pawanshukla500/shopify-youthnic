import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import axios from 'axios';
import orderService from '../modules/orders/order.service';
import { DISPATCH_THIS_TAG, classifyOrderTab, isApprovedForDispatch, isCodConfirmed, isHighRtoCancel, isOrderConfirmed, isPrepaidConfirmed, isPrepaidOrder, prioritizeOrdersForDispatch } from '../modules/orders/order-tabs';
import returnService from '../modules/returns/return.service';
import { PortalError, revealRefundDetails } from '../modules/returns/return-portal';
import trackingService from '../modules/tracking/tracking.service';
import shopifyService from '../modules/shopify/shopify.service';
import paymentService from '../modules/payments/payment.service';
import delhiveryService from '../modules/delhivery/delhivery.service';
import { readSpreadsheet } from '../modules/accounts/spreadsheet';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { importDelhiveryRemittance, recordPaymentReceived, syncVelocityRemittance } from '../modules/accounts/reconciliation.service';
import { getOrderAccountTrail, presentAccountTrailEvent, recordAccountTrailEvent, type RefundMode } from '../modules/accounts/account-trail.service';
import { recordManualRefund } from '../modules/accounts/manual-refund.service';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import kwikengageService, { KwikEngageTriggerType } from '../modules/whatsapp/kwikengage.service';
import whatsappGatewayService from '../modules/whatsapp/whatsapp-gateway.service';
import gokwikService from '../modules/payments/gokwik.service';
import productService from '../modules/products/product.service';
import resendService, { EmailTemplateType } from '../modules/email/resend.service';
import emailLogService from '../modules/email/email-log.service';
import firebaseService from '../modules/firebase/firebase.service';
import emailAnalyzerService from '../modules/ai/email-analyzer.service';
import knowledgeLearnerService from '../modules/ai/knowledge-learner.service';
import metaLlmService from '../modules/ai/meta-llm.service';
import agentMemoryService from '../modules/ai/agent-memory.service';
import conversationAgentService from '../modules/ai/conversation-agent.service';
import shippingLabelService from '../modules/delhivery/shipping-label.service';
import invoiceService from '../modules/invoice/invoice.service';
import picklistService from '../modules/picklist/picklist.service';
import bulkPackService from '../modules/bulk-pack/bulk-pack.service';
import { isExpiredSignedUrl, isUsableHttpUrl } from '../utils/signed-url';
import { queueManifestForPickup, scheduleWaitingParcels, submitPickupBatch } from '../modules/delhivery/pickup-batch.service';
import { addStaffNote, getOrderActivity, recordOrderAction } from '../modules/orders/order-activity.service';
import returnScanService from '../modules/returns/return-scan.service';
import notificationEngine from '../modules/notifications/notification.service';
import {
  backfillStoredRefundDetails,
  extractPaymentInstrument,
  formatRefundSource,
  pickHigherRefundStage,
  resolveOrderRefundSummary,
  syncOrderRefundDetails,
  syncPendingRefundDetails,
} from '../modules/returns/refund-details';
import shippingRouterService, { CarrierPriority, CourierChoice } from '../modules/shipping/shipping-router.service';
import velocityService from '../modules/velocity/velocity.service';
import omsGuruSyncService from '../modules/omsguru/omsguru-sync.service';
import { isVelocityCourier, getTrackingUrl } from '../utils/courier';
import { mergePdfBuffers, create4x6FallbackPdf, create4x6InvoicePdf } from '../modules/shipping/pdf-merger';
import { analyticsService } from '../modules/analytics/analytics.service';
import { WORKFLOW_DESIGN_KEY, workflowDesignError } from '../modules/workflows/workflow-design';
import { downloadLabelBytes, loadFreshLabelPdf, parsePositiveInt } from './api-helpers';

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
        senderDefault: 'delivery@youthnic.com',
      },
      metaLlm: {
        ...metaLlmStatus,
        config: metaLlmService.getConfig(),
      },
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
    const { urgency, category, status, search, limit = '50', page = '1' } = req.query;
    const take = parseInt(limit as string, 10) || 50;
    const skip = (Math.max(1, parseInt(page as string, 10)) - 1) * take;

    const where: any = {};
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
      ];
    }

    const [total, emails, urgentCount, openCount, returnCount] = await Promise.all([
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
              shipment: {
                select: {
                  waybillNumber: true,
                  status: true,
                  courier: true,
                  trackingLocation: true,
                  trackingStatus: true,
                },
              },
            },
          },
        },
      }),
      prisma.inboundEmail.count({ where: { urgency: 'URGENT', status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { category: 'RETURN_REQUEST', status: 'OPEN' } }),
    ]);

    res.json({
      success: true,
      total,
      urgentCount,
      openCount,
      returnCount,
      emails,
    });
  } catch (error: any) {
    logger.error('Failed to list support emails', { error: error.message });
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

    // 1. Analyze with Lightweight AI Model / Muse Spark 1.3 Contributor
    const analysis = await emailAnalyzerService.analyzeInboundEmail({
      fromEmail,
      fromName,
      subject: orderNumber ? `[${orderNumber}] ${subject}` : subject,
      bodyText,
      toEmail,
    });

    // 2. Persist to PostgreSQL
    const emailRecord = await prisma.inboundEmail.create({
      data: {
        orderId: analysis.matchedOrderId || undefined,
        shopifyOrderId: analysis.matchedOrderId ? String(analysis.matchedOrderId) : undefined,
        shopifyOrderName: analysis.extractedOrderNumber ? `#${analysis.extractedOrderNumber}` : undefined,
        fromEmail,
        fromName: fromName || fromEmail.split('@')[0],
        toEmail,
        subject,
        bodyText,
        category: analysis.category,
        urgency: analysis.urgency,
        sentiment: analysis.sentiment,
        flagReason: analysis.flagReason,
        aiAnalysis: {
          confidence: analysis.confidence,
          isLearnedMatch: analysis.isLearnedMatch,
          suggestedAction: analysis.suggestedAction,
          reasoning: analysis.flagReason,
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

    // 3. Sync to Firebase Realtime Database (/inbound_emails/:id)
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

    // 4. Record to Customer History Timeline in Firebase RTDB
    await firebaseService.syncCustomerHistory(fromEmail, {
      type: 'INBOUND_EMAIL',
      channel: 'EMAIL',
      title: subject,
      description: bodyText.substring(0, 200),
      timestamp: emailRecord.createdAt.toISOString(),
      sender: fromEmail,
      recipient: toEmail,
      orderId: emailRecord.orderId || undefined,
      shopifyOrderName: emailRecord.shopifyOrderName || undefined,
      urgency: emailRecord.urgency,
      status: emailRecord.status,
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
            shipment: true,
            items: true,
            returns: true,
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

    // Also fetch customer history from Firebase RTDB
    const history = await firebaseService.getCustomerHistory(email.fromEmail);

    res.json({
      success: true,
      email,
      customerHistory: history,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/support/emails/:id/reply — Send response from Youthnic Support <support@youthnic.com> (or returns@youthnic.com)
const handle_post_support_emails_id_reply = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = parseInt(req.params.id, 10);
    const { replyText, customSubject, fromEmail, resolved = false, learnPattern = false, patternKey } = req.body;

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

    // Determine sender address: default to Youthnic Support <support@youthnic.com>,
    // or Youthnic Returns <returns@youthnic.com> if return category or requested
    const isReturnTicket = ticket.category === 'RETURN' || ticket.subject?.toLowerCase().includes('return') || fromEmail?.includes('returns@youthnic.com');
    const effectiveSender = fromEmail
      ? fromEmail
      : isReturnTicket
      ? 'Youthnic Returns <returns@youthnic.com>'
      : 'Youthnic Support <support@youthnic.com>';
    const effectiveReplyTo = isReturnTicket ? 'returns@youthnic.com' : 'support@youthnic.com';

    // 1. Dispatch email via Resend
    const subject = customSubject || `Re: ${ticket.subject}`;
    const resendResult = await resendService.sendEmail({
      to: ticket.fromEmail,
      templateType: 'SUPPORT_REPLY',
      fromEmail: effectiveSender,
      replyTo: effectiveReplyTo,
      orderId: ticket.orderId,
      subject,
      data: {
        orderName: ticket.shopifyOrderName || ticket.order?.shopifyOrderName || 'Youthnic Order',
        customerName: ticket.fromName || ticket.order?.customerName || 'Valued Customer',
        customMessage: replyText,
        waybillNumber: ticket.order?.shipment?.waybillNumber || undefined,
        ticketId: ticket.id,
        ticketCategory: ticket.category,
        ticketUrgency: ticket.urgency,
      },
    });

    // 2. Update InboundEmail status in PostgreSQL
    const updatedTicket = await prisma.inboundEmail.update({
      where: { id },
      data: {
        status: resolved ? 'RESOLVED' : 'REPLIED',
        replyText,
        repliedAt: new Date(),
        resolvedBy: 'Operator',
      },
    });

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

    // 6. If requested, save to Self-Learning Knowledge Base
    let learnedPatternResult: any = null;
    if (learnPattern) {
      const generatedKey = patternKey || `learned_${ticket.category.toLowerCase()}_${Date.now()}`;
      learnedPatternResult = await knowledgeLearnerService.learnPattern({
        patternKey: generatedKey,
        intent: `Auto-learned from Ticket #${ticket.id}: ${ticket.subject.substring(0, 60)}`,
        keywords: ticket.subject.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(' ').slice(0, 5).join(', '),
        recommendedUrgency: ticket.urgency,
        suggestedAction: `Standard resolution for ${ticket.category}`,
        approvedReply: replyText,
      });
    }

    res.json({
      success: true,
      ticket: updatedTicket,
      resendResult,
      learnedPattern: learnedPatternResult,
      message: `Reply sent from ${effectiveSender} and synced to Firebase Realtime Database.`,
    });
  } catch (error: any) {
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

export function registerSupportWebhooksRoutes(router: Router): void {
  router.get('/support/diagnostics', handle_get_support_diagnostics);
  router.get('/support/emails', handle_get_support_emails);
  router.post('/support/inbound', handle_post_support_inbound);
  router.get('/support/emails/:id', handle_get_support_emails_id);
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
