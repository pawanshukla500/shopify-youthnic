import prisma from '../../database/prisma';
import metaLlmService, { ConversationAnalysisPayload } from './meta-llm.service';
import agentMemoryService, { CustomerAgentMemory } from './agent-memory.service';
import firebaseLearningStore, { sanitizeFirebaseKey } from './firebase-learning-store.service';
import { executePipelineEnvelope, type AgentPipelineOutput } from './support-agent-pipeline';
import firebaseService from '../firebase/firebase.service';
import delhiveryService from '../delhivery/delhivery.service';
import logger from '../../utils/logger';
import { isVelocityCourier } from '../../utils/courier';
import { codPortalLinkFor } from '../returns/portal-link';
import { verifyIntent } from '../support/support-assistant';
import {
  detectExchangeDispatchIssue,
  extractCandidateOrderNumbers,
  findCodReturnNeedingDetails,
  type ExchangeDispatchAlert,
} from '../support/support-shopify-filter';

export interface AgentExecutionResult {
  analysis: ConversationAnalysisPayload;
  triggeredActions: Array<{
    actionType: string;
    description: string;
    success: boolean;
    data?: any;
  }>;
  customerMemory: CustomerAgentMemory;
  matchedOrder?: any;
  relatedOrders?: any[];
  exchangeAlert?: ExchangeDispatchAlert | null;
  pipeline?: AgentPipelineOutput;
}

export class ConversationAgentService {
  /**
   * Extract potential order number from text (#26YOU6924-EX-FWD, #26YOU5752, #5752, etc.)
   */
  public extractOrderNumber(text: string): string | null {
    if (!text) return null;
    const candidates = extractCandidateOrderNumbers(text);
    return candidates[0] || null;
  }

  /**
   * Core Agent Harness: Load memory -> Meta LLM inference -> Trigger actions -> Save state
   */
  public async processConversation(params: {
    customerIdentifier: string;
    text: string;
    channel: 'EMAIL' | 'WHATSAPP' | 'CHAT';
    subject?: string;
    orderNumberHint?: string;
    fromName?: string;
    toEmail?: string;
    autoExecuteActions?: boolean;
  }): Promise<AgentExecutionResult> {
    const {
      customerIdentifier,
      text,
      channel,
      subject = '',
      orderNumberHint,
      fromName,
      autoExecuteActions = true,
    } = params;

    const fullMessage = `${subject} ${text}`.trim();

    // 1. Hydrate 30-day customer memory from Firestore/RTDB + legacy RTDB turns
    const [initialMemory, memory30d] = await Promise.all([
      agentMemoryService.getMemory(customerIdentifier),
      firebaseLearningStore.getCustomerMemory30d(customerIdentifier),
    ]);
    const combinedMemory = {
      ...initialMemory,
      longTermFacts: [
        ...new Set([
          ...(initialMemory.longTermFacts || []),
          ...memory30d.learnedFacts.map((f) => f.fact),
          ...memory30d.recentLessons.slice(-4).map((l) => `Prior ticket #${l.ticketId} (${l.category}): ${l.resolutionSummary}`),
        ]),
      ].slice(-25),
    };

    // 2. Resolve exact matching order AND all related/sibling orders (including -EX-FWD)
    const orderInclude = {
      shipment: true,
      items: true,
      returns: {
        orderBy: { createdAt: 'desc' as const },
        include: { refundDetails: true },
      },
    };
    const candidates = orderNumberHint
      ? [orderNumberHint.replace(/^#/, '').toUpperCase()]
      : extractCandidateOrderNumbers(fullMessage);
    if (candidates.length === 0 && initialMemory.shortTermContext?.activeOrderName) {
      candidates.push(initialMemory.shortTermContext.activeOrderName.replace(/^#/, '').toUpperCase());
    }

    let matchedOrder: any = null;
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
      matchedOrder = await prisma.order.findFirst({ where: { OR: orClauses }, include: orderInclude });
      if (matchedOrder) break;
    }

    // Fallback: match by customer email or phone when order # is absent.
    const isEmail = Boolean(customerIdentifier && customerIdentifier.includes('@'));
    let relatedOrders: any[] = [];
    if (customerIdentifier) {
      const digits = customerIdentifier.replace(/[^0-9]/g, '').slice(-10);
      relatedOrders = await prisma.order
        .findMany({
          where: isEmail
            ? { customerEmail: { equals: customerIdentifier, mode: 'insensitive' } }
            : digits.length >= 10
              ? { customerPhone: { contains: digits } }
              : { id: -1 },
          orderBy: { createdAt: 'desc' },
          take: 6,
          include: orderInclude,
        })
        .catch(() => []);
      if (!matchedOrder && relatedOrders.length > 0) {
        matchedOrder = relatedOrders[0];
      }
    }

    // Always pull sibling orders (e.g. #26YOU6924 <-> #26YOU6924-EX-FWD).
    if (matchedOrder?.shopifyOrderName) {
      const baseName = String(matchedOrder.shopifyOrderName).replace(/-(?:EX-FWD|EX|FWD|RS)$/i, '');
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
      for (const o of [matchedOrder, ...siblings, ...relatedOrders]) {
        if (o?.id) byId.set(o.id, o);
      }
      relatedOrders = [...byId.values()];
    }

    const exchangeAlert = detectExchangeDispatchIssue(relatedOrders);
    const codPendingReturn = findCodReturnNeedingDetails(matchedOrder);
    const codPortalLink = codPortalLinkFor(matchedOrder, codPendingReturn?.id, customerIdentifier);

    // 3. Run Muse LLM Analysis (`muse-spark-1.3-contributor`) + Grounding Guard & HITL Gate
    const rawAnalysis = await metaLlmService.analyzeConversation({
      customerIdentifier,
      inboundText: text,
      channel,
      subject,
      customerMemory: combinedMemory,
      orderDetails: matchedOrder,
      relatedOrders,
      exchangeAlert,
      codPortalLink,
    });
    // The model (or the keyword rules) proposes an intent; the customer's own words decide.
    const verified = verifyIntent(rawAnalysis.intent, text.split('\n\n[Prior Youthnic reply')[0]);
    if (verified !== rawAnalysis.intent) {
      logger.info('[ConversationAgent] Intent corrected by verification', { from: rawAnalysis.intent, to: verified });
      rawAnalysis.intent = verified as ConversationAnalysisPayload['intent'];
      rawAnalysis.summary = '';
      rawAnalysis.recommendedActions = [];
    }
    const pipeline = executePipelineEnvelope({
      subject,
      rawBody: text,
      fromName: fromName || matchedOrder?.customerName || undefined,
      order: matchedOrder,
      relatedOrders,
      exchangeAlert,
      codPortalLink,
      codPending: Boolean(codPendingReturn),
      llmAnalysis: rawAnalysis,
    });
    const analysis: ConversationAnalysisPayload = {
      ...rawAnalysis,
      urgency: pipeline.urgency,
      sentiment: pipeline.sentiment,
      summary: pipeline.issueSummary,
      learnedFacts: pipeline.learnedFacts,
      draftReply: pipeline.draftReply,
      confidence: pipeline.confidence,
      modelUsed: pipeline.modelUsed,
      isFallback: pipeline.fallbackUsed,
    };

    const triggeredActions: Array<{
      actionType: string;
      description: string;
      success: boolean;
      data?: any;
    }> = [];

    // 4. Autonomous Action Execution Engine
    if (autoExecuteActions) {
      // Action: Flag parent AND undispatched -EX-FWD orders as CRITICAL for the order processing team
      if (exchangeAlert?.isCritical) {
        const targets = relatedOrders.filter(
          (o) =>
            o.id === matchedOrder?.id ||
            o.id === exchangeAlert.exchangeOrderId ||
            String(o.shopifyOrderName || '').toUpperCase() === String(exchangeAlert.parentOrderName || '').toUpperCase()
        );
        for (const target of targets) {
          try {
            await prisma.order.update({
              where: { id: target.id },
              data: {
                hasUrgentSupport: true,
                supportFlag: 'CRITICAL_EXCHANGE_DISPATCH_PENDING',
              },
            });
            triggeredActions.push({
              actionType: 'FLAG_ORDER_URGENT',
              description: `Flagged ${target.shopifyOrderName} as CRITICAL_EXCHANGE_DISPATCH_PENDING`,
              success: true,
              data: { orderId: target.id, flag: 'CRITICAL_EXCHANGE_DISPATCH_PENDING' },
            });
          } catch (flagErr: any) {
            logger.error('Failed to flag exchange order', { orderId: target.id, error: flagErr.message });
          }
        }
      } else if (
        matchedOrder &&
        (analysis.urgency === 'URGENT' ||
          analysis.urgency === 'HIGH' ||
          analysis.intent === 'RETURN_REQUEST' ||
          analysis.sentiment === 'FRUSTRATED')
      ) {
        try {
          await prisma.order.update({
            where: { id: matchedOrder.id },
            data: {
              hasUrgentSupport: true,
              supportFlag: `${analysis.urgency}_${analysis.intent}`,
            },
          });
          triggeredActions.push({
            actionType: 'FLAG_ORDER_URGENT',
            description: `Flagged order ${matchedOrder.shopifyOrderName} with ${analysis.urgency}_${analysis.intent}`,
            success: true,
            data: { orderId: matchedOrder.id, flag: `${analysis.urgency}_${analysis.intent}` },
          });
        } catch (flagErr: any) {
          logger.error('Failed to flag order', { error: flagErr.message });
          triggeredActions.push({
            actionType: 'FLAG_ORDER_URGENT',
            description: `Failed to flag order: ${flagErr.message}`,
            success: false,
          });
        }
      }

      // Action: Live Delhivery Tracking Refresh only for Delhivery shipments (never Velocity)
      if (
        analysis.intent === 'TRANSIT_DELAY' &&
        matchedOrder?.shipment?.waybillNumber &&
        !isVelocityCourier(matchedOrder.shipment.courier, undefined, matchedOrder.shipment.waybillNumber)
      ) {
        try {
          const trackRes = await delhiveryService.trackShipment(matchedOrder.shipment.waybillNumber);
          if (trackRes?.status) {
            triggeredActions.push({
              actionType: 'FETCH_DELHIVERY_TRACKING',
              description: `Live Delhivery probe for AWB ${matchedOrder.shipment.waybillNumber}: ${trackRes.status} at ${trackRes.location || 'hub'}`,
              success: true,
              data: trackRes,
            });
          }
        } catch (trackErr: any) {
          logger.warn('Delhivery tracking probe in agent harness failed', { error: trackErr.message });
        }
      }

      // Action: Prepare return checklist for return/damaged item requests
      if (matchedOrder && (analysis.intent === 'RETURN_REQUEST' || analysis.intent === 'DAMAGED_ITEM')) {
        triggeredActions.push({
          actionType: 'PREPARE_RETURN',
          description: `Prepared reverse pickup guidelines for ${matchedOrder.shopifyOrderName}. Desk: ${analysis.senderDesk}`,
          success: true,
          data: {
            desk: analysis.senderDesk,
            recommendedCourier: 'Delhivery Surface Reverse',
            pickupWindow: '24-48 business hours',
          },
        });
      }

      // Action: Append Customer Turn to Firebase RTDB Agent Memory
      await agentMemoryService.appendTurn(
        customerIdentifier,
        {
          role: 'customer',
          text: fullMessage,
          channel,
          timestamp: new Date().toISOString(),
          metadata: {
            intent: analysis.intent,
            urgency: analysis.urgency,
            sentiment: analysis.sentiment,
          },
        },
        {
          activeOrderId: matchedOrder?.id,
          activeOrderName: matchedOrder?.shopifyOrderName,
          waybillNumber: matchedOrder?.shipment?.waybillNumber,
          currentIntent: analysis.intent,
        },
        {
          name: matchedOrder?.customerName || fromName || initialMemory.profile.name,
          email: matchedOrder?.customerEmail || (customerIdentifier.includes('@') ? customerIdentifier : undefined),
          phone: matchedOrder?.customerPhone || (!customerIdentifier.includes('@') ? customerIdentifier : undefined),
          totalOrders: (initialMemory.profile.totalOrders || 0) + (matchedOrder ? 1 : 0),
          returnCount: (initialMemory.profile.returnCount || 0) + (analysis.intent === 'RETURN_REQUEST' ? 1 : 0),
        }
      );

      // Action: Save Extracted Long-Term Facts to 30-day Firestore + RTDB learning store
      if (analysis.learnedFacts && analysis.learnedFacts.length > 0) {
        await agentMemoryService.addLongTermFacts(customerIdentifier, analysis.learnedFacts);
      }
      await firebaseLearningStore.saveCustomerMemory30d({
        customerIdentifier,
        profilePatch: {
          name: matchedOrder?.customerName || fromName || memory30d.profile.name,
          email: matchedOrder?.customerEmail || (customerIdentifier.includes('@') ? customerIdentifier : undefined),
          phone: matchedOrder?.customerPhone || (!customerIdentifier.includes('@') ? customerIdentifier : undefined),
          totalOrders: Math.max(memory30d.profile.totalOrders, relatedOrders.length || 0),
          returnCount: memory30d.profile.returnCount + (analysis.intent === 'RETURN_REQUEST' ? 1 : 0),
        },
        newFacts: (analysis.learnedFacts || []).map((fact) => ({ fact, source: 'muse_llm' as const })),
      });
      await firebaseLearningStore.saveAgentTrace({
        traceId: pipeline.traceId,
        customerKey: sanitizeFirebaseKey(customerIdentifier),
        modelUsed: pipeline.modelUsed,
        fallbackUsed: pipeline.fallbackUsed,
        circuitState: pipeline.circuitState,
        totalLatencyMs: pipeline.totalLatencyMs,
        hitlGate: pipeline.hitlGate,
        spans: pipeline.spans,
      });

      // Action: Sync Unified Event to Customer History in Firebase RTDB
      await firebaseService.syncCustomerHistory(customerIdentifier, {
        type: channel === 'WHATSAPP' ? 'WHATSAPP' : 'INBOUND_EMAIL',
        channel: channel === 'WHATSAPP' ? 'WHATSAPP' : 'EMAIL',
        title: subject || `Customer ${analysis.intent}`,
        description: text.substring(0, 250),
        timestamp: new Date().toISOString(),
        sender: customerIdentifier,
        recipient: analysis.senderDesk,
        orderId: matchedOrder?.id,
        shopifyOrderName: matchedOrder?.shopifyOrderName,
        waybillNumber: matchedOrder?.shipment?.waybillNumber,
        urgency: analysis.urgency,
        status: 'OPEN',
      });

      // Record actions audit in customer memory
      for (const act of triggeredActions) {
        await agentMemoryService.recordTriggeredAction(customerIdentifier, {
          actionType: act.actionType,
          reason: act.description,
          success: act.success,
          metadata: act.data,
        });
      }
    }

    // 5. Get fresh snapshot of customer memory
    const updatedMemory = await agentMemoryService.getMemory(customerIdentifier);

    return {
      analysis,
      triggeredActions,
      customerMemory: updatedMemory,
      matchedOrder,
      relatedOrders,
      exchangeAlert,
      pipeline,
    };
  }
}

export const conversationAgentService = new ConversationAgentService();
export default conversationAgentService;
