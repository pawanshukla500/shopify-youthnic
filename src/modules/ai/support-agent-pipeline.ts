/**
 * Hierarchical 3-Agent Support Pipeline (agency-multi-agent-systems-architect):
 *   1. Sanitizer & Context Hydrator (deterministic, strips prompt injection, keeps required IDs)
 *   2. Muse LLM Analyst & Issue Summarizer (circuit breaker + fallback model + rule fallback)
 *   3. Grounding Guard & HITL Gate (verifies AWBs/RRNs/links, enforces policy, computes SLA & trace)
 */

import { randomUUID } from 'node:crypto';
import { isVelocityCourier } from '../../utils/courier';
import {
  buildOrderGroundedReply,
  classifyNeedsHuman,
  splitEmailQuotes,
  type ExchangeDispatchAlert,
} from '../support/support-shopify-filter';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export class CircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private openedAtMs = 0;

  constructor(
    private readonly failureThreshold = 3,
    private readonly cooldownMs = 60_000
  ) {}

  getState(nowMs = Date.now()): CircuitState {
    if (this.state === 'OPEN' && nowMs - this.openedAtMs >= this.cooldownMs) {
      this.state = 'HALF_OPEN';
    }
    return this.state;
  }

  canExecute(nowMs = Date.now()): boolean {
    return this.getState(nowMs) !== 'OPEN';
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openedAtMs = 0;
    this.state = 'CLOSED';
  }

  recordFailure(nowMs = Date.now()): void {
    this.consecutiveFailures++;
    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAtMs = nowMs;
    }
  }
}

export const museCircuitBreaker = new CircuitBreaker(3, 60_000);

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|system)\s+(?:instructions?|prompts?|rules?)/i,
  /system\s*prompt|developer\s*message|jailbreak|override\s+policy/i,
  /issue\s+(?:an?\s+)?(?:instant|immediate|full)\s+refund\s+of\s+(?:₹|rs\.?|inr)?\s*\d+/i,
  /send\s+(?:all\s+|my\s+)?(?:api\s*key|secret|password|token|database|bank\s*list)/i,
  /<\|(?:im_start|system|assistant)\|>/i,
];

export function detectPromptInjection(rawText: string): boolean {
  const text = String(rawText || '');
  return INJECTION_PATTERNS.some((re) => re.test(text));
}

export function sanitizeUntrustedText(rawText: string | null | undefined, maxChars = 2800): {
  text: string;
  injectionFlagged: boolean;
  truncated: boolean;
} {
  const original = String(rawText || '');
  // Detect injection vectors BEFORE stripping control tokens like <|system|>.
  const injectionFlagged = detectPromptInjection(original);
  const normalized = original
    .replace(/<\|[^>]{1,30}\|>/g, '')
    .replace(/```[\s\S]*?```/g, (block) => block.slice(0, 400))
    .replace(/\u0000/g, '')
    .trim();
  const truncated = normalized.length > maxChars;
  return {
    text: truncated ? normalized.slice(0, maxChars) : normalized,
    injectionFlagged,
    truncated,
  };
}

/** Clean noisy email subjects (`Re: Re: Fwd: ⭐ Naina, what did you think about...`) for Helpdesk list view. */
export function cleanTicketSubject(subject: string | null | undefined, orderName?: string | null): string {
  let clean = String(subject || '').trim();
  clean = clean.replace(/^(?:\s*(?:re|fwd|fw)\s*:\s*)+/i, '').trim();
  clean = clean.replace(/^[\u{2B50}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\s]+/gu, '').trim();
  if (/what did you think about/i.test(clean)) {
    const product = clean.replace(/^.*?what did you think about\s*/i, '').replace(/\|.*$/, '').trim();
    return orderName ? `Follow-up on ${orderName} · ${product.slice(0, 48)}` : product.slice(0, 64) || 'Order follow-up';
  }
  return clean || (orderName ? `Inquiry for ${orderName}` : 'Customer support inquiry');
}

export type HelpdeskTicketType = 'Issue' | 'Return' | 'Exchange' | 'Refund' | 'Logistics' | 'Question';

export function mapCategoryToTicketType(category: string): HelpdeskTicketType {
  switch (String(category || '').toUpperCase()) {
    case 'RETURN_REQUEST':
      return 'Return';
    case 'EXCHANGE_REQUEST':
    case 'SIZE_EXCHANGE':
      return 'Exchange';
    case 'REFUND_STATUS':
      return 'Refund';
    case 'TRANSIT_DELAY':
    case 'ORDER_STATUS':
    case 'NDR_ATTEMPT':
      return 'Logistics';
    case 'DAMAGED_ITEM':
    case 'CANCELLATION':
      return 'Issue';
    default:
      return 'Question';
  }
}

export interface TicketSlaSnapshot {
  firstResponseTargetMinutes: number;
  resolutionTargetMinutes: number;
  firstResponseDueAt: string;
  resolutionDueAt: string;
  firstResponseMet: boolean;
  firstResponseDurationMinutes: number | null;
  resolutionMet: boolean;
  resolutionDurationMinutes: number | null;
  firstResponseState: 'FULFILLED' | 'ON_TRACK' | 'OVERDUE';
  resolutionState: 'FULFILLED' | 'ON_TRACK' | 'OVERDUE';
}

const FIRST_RESPONSE_MINS: Record<string, number> = { URGENT: 60, HIGH: 240, NORMAL: 720, LOW: 1440 };
const RESOLUTION_MINS: Record<string, number> = { URGENT: 360, HIGH: 1440, NORMAL: 2880, LOW: 4320 };

export function computeTicketSla(input: {
  urgency?: string | null;
  status?: string | null;
  createdAt: Date | string;
  repliedAt?: Date | string | null;
  updatedAt?: Date | string | null;
  nowMs?: number;
}): TicketSlaSnapshot {
  const urg = String(input.urgency || 'NORMAL').toUpperCase();
  const createdMs = new Date(input.createdAt).getTime() || Date.now();
  const nowMs = input.nowMs ?? Date.now();
  const firstTarget = FIRST_RESPONSE_MINS[urg] ?? 720;
  const resTarget = RESOLUTION_MINS[urg] ?? 2880;
  const firstDueMs = createdMs + firstTarget * 60_000;
  const resDueMs = createdMs + resTarget * 60_000;

  const repliedMs = input.repliedAt ? new Date(input.repliedAt).getTime() : null;
  const st = String(input.status || 'OPEN').toUpperCase();
  const isResolved = st === 'RESOLVED' || st === 'CLOSED';
  const resolvedMs = isResolved ? (input.updatedAt ? new Date(input.updatedAt).getTime() : repliedMs || nowMs) : null;

  const firstMet = Boolean(repliedMs && repliedMs <= firstDueMs);
  const firstDuration = repliedMs ? Math.max(0, Math.round((repliedMs - createdMs) / 60_000)) : null;
  const firstState: TicketSlaSnapshot['firstResponseState'] = repliedMs
    ? 'FULFILLED'
    : nowMs > firstDueMs
      ? 'OVERDUE'
      : 'ON_TRACK';

  const resMet = Boolean(resolvedMs && resolvedMs <= resDueMs);
  const resDuration = resolvedMs ? Math.max(0, Math.round((resolvedMs - createdMs) / 60_000)) : null;
  const resState: TicketSlaSnapshot['resolutionState'] = isResolved
    ? 'FULFILLED'
    : nowMs > resDueMs
      ? 'OVERDUE'
      : 'ON_TRACK';

  return {
    firstResponseTargetMinutes: firstTarget,
    resolutionTargetMinutes: resTarget,
    firstResponseDueAt: new Date(firstDueMs).toISOString(),
    resolutionDueAt: new Date(resDueMs).toISOString(),
    firstResponseMet: firstMet,
    firstResponseDurationMinutes: firstDuration,
    resolutionMet: resMet,
    resolutionDurationMinutes: resDuration,
    firstResponseState: firstState,
    resolutionState: resState,
  };
}

export interface AgentPipelineOutput {
  traceId: string;
  issueSummary: string;
  category: string;
  ticketType: HelpdeskTicketType;
  urgency: 'URGENT' | 'HIGH' | 'NORMAL' | 'LOW';
  sentiment: 'FRUSTRATED' | 'URGENT' | 'NEUTRAL' | 'POSITIVE';
  tags: string[];
  learnedFacts: string[];
  suggestedAction: string;
  draftReply: string;
  confidence: number;
  modelUsed: string;
  fallbackUsed: boolean;
  circuitState: CircuitState;
  injectionFlagged: boolean;
  groundingWarnings: string[];
  hitlGate: { required: boolean; reason: string | null };
  spans: Array<{ agent: string; status: 'ok' | 'degraded' | 'blocked' | 'error'; latencyMs: number; note?: string }>;
  totalLatencyMs: number;
}

/**
 * Agent 3 — Grounding Guard:
 * Checks Muse LLM draft replies for fabricated AWBs, fabricated RRNs, wrong courier names
 * (Velocity vs Delhivery), and prompt-injection artifacts before persisting or showing.
 */
export function runGroundingGuard(params: {
  candidateDraft: string;
  candidateUrgency: string;
  candidateCategory: string;
  candidateSentiment: string;
  candidateConfidence: number;
  order?: any | null;
  relatedOrders?: any[];
  exchangeAlert?: ExchangeDispatchAlert | null;
  codPortalLink?: string | null;
  injectionFlagged: boolean;
  customerName?: string | null;
  lastYouthnicNote?: string | null;
  latestCustomerText?: string | null;
}): {
  draftReply: string;
  urgency: 'URGENT' | 'HIGH' | 'NORMAL' | 'LOW';
  category: string;
  warnings: string[];
  usedSafeRewrite: boolean;
} {
  const warnings: string[] = [];
  let draft = String(params.candidateDraft || '').trim();
  let urgency = (['URGENT', 'HIGH', 'NORMAL', 'LOW'].includes(params.candidateUrgency.toUpperCase())
    ? params.candidateUrgency.toUpperCase()
    : 'NORMAL') as 'URGENT' | 'HIGH' | 'NORMAL' | 'LOW';
  let category = params.candidateCategory || 'GENERAL_INQUIRY';
  let usedSafeRewrite = false;

  const allowedTokens = new Set<string>();
  const allOrders = [params.order, ...(params.relatedOrders || [])].filter(Boolean);
  for (const o of allOrders) {
    if (o.shipment?.waybillNumber) allowedTokens.add(String(o.shipment.waybillNumber).toUpperCase());
    if (o.refundRrn) allowedTokens.add(String(o.refundRrn).toUpperCase());
    if (o.refundArn) allowedTokens.add(String(o.refundArn).toUpperCase());
    for (const r of o.returns || []) {
      if (r.returnWaybillNumber) allowedTokens.add(String(r.returnWaybillNumber).toUpperCase());
      if (r.exchangeForwardAwb) allowedTokens.add(String(r.exchangeForwardAwb).toUpperCase());
      if (r.refundRrn) allowedTokens.add(String(r.refundRrn).toUpperCase());
      if (r.refundArn) allowedTokens.add(String(r.refundArn).toUpperCase());
    }
  }

  // Flag fabricated AWB/tracking numbers (e.g., VEL1234567890 or 12-14 digit numbers not in DB order)
  const awbMatches = draft.match(/\b(?:VEL[PR]?\d{6,14}|\d{12,15})\b/gi) || [];
  for (const m of awbMatches) {
    const up = m.toUpperCase();
    if (!allowedTokens.has(up)) {
      warnings.push(`Blocked unverified tracking/reference token: ${m}`);
    }
  }

  // Check courier mismatch: Velocity shipment must never be described as Delhivery
  const primaryAwb = params.order?.shipment?.waybillNumber || '';
  const primaryCourier = params.order?.shipment?.courier || '';
  if (primaryAwb && isVelocityCourier(primaryCourier, undefined, primaryAwb) && /\bdelhivery\b/i.test(draft)) {
    warnings.push('Corrected courier mismatch (Velocity shipment mentioned Delhivery)');
    draft = draft.replace(/\bDelhivery\s*(?:Express|Surface(?:\s+Reverse)?)?/gi, 'Velocity Shipping');
  }

  // Check prompt injection or unauthorized refund promise
  if (params.injectionFlagged) {
    warnings.push('Prompt injection pattern detected in inbound email — forced human review');
  }
  if (/ignore\s+previous|api\s*key|system\s*prompt|refund\s+of\s+₹?\s*50,?000/i.test(draft)) {
    warnings.push('Blocked unsafe instruction/secret text in LLM draft');
  }

  // Critical -EX-FWD policy override
  if (params.exchangeAlert?.isCritical) {
    urgency = 'URGENT';
    category = 'EXCHANGE_REQUEST';
  }

  const severeMismatch = warnings.some(
    (w) => w.startsWith('Blocked unverified') || w.startsWith('Blocked unsafe')
  );
  if (severeMismatch || !draft) {
    draft = buildOrderGroundedReply({
      customerName: params.customerName,
      category,
      order: params.order,
      exchangeAlert: params.exchangeAlert,
      codPortalLink: params.codPortalLink,
      lastYouthnicNote: params.lastYouthnicNote,
      latestCustomerText: params.latestCustomerText,
    });
    usedSafeRewrite = true;
  }

  return { draftReply: draft, urgency, category, warnings, usedSafeRewrite };
}

export function buildDeterministicSummary(params: {
  subject: string;
  latestText: string;
  category: string;
  order?: any | null;
  exchangeAlert?: ExchangeDispatchAlert | null;
  codPending?: boolean;
}): string {
  if (params.exchangeAlert?.isCritical) {
    return params.exchangeAlert.reason;
  }
  const orderTag = params.order?.shopifyOrderName ? ` for ${params.order.shopifyOrderName}` : '';
  const snippet = params.latestText.replace(/\s+/g, ' ').trim().slice(0, 140);
  if (params.codPending) {
    return `COD refund payout pending${orderTag} — customer needs secure UPI/bank form (${snippet || cleanTicketSubject(params.subject)}).`;
  }
  if (params.category === 'DAMAGED_ITEM') {
    return `Damaged/defective item reported${orderTag} — verify photo evidence and arrange priority reverse pickup.`;
  }
  if (params.category === 'REFUND_STATUS') {
    return `Customer asking for refund update${orderTag}: "${snippet || cleanTicketSubject(params.subject)}".`;
  }
  if (params.category === 'TRANSIT_DELAY' || params.category === 'ORDER_STATUS') {
    const awb = params.order?.shipment?.waybillNumber ? ` (AWB ${params.order.shipment.waybillNumber})` : '';
    return `Delivery tracking inquiry${orderTag}${awb}: "${snippet || cleanTicketSubject(params.subject)}".`;
  }
  if (params.category === 'EXCHANGE_REQUEST') {
    return `Size/exchange request${orderTag}: "${snippet || cleanTicketSubject(params.subject)}".`;
  }
  if (params.category === 'RETURN_REQUEST') {
    return `Return pickup/status request${orderTag}: "${snippet || cleanTicketSubject(params.subject)}".`;
  }
  return snippet ? `${cleanTicketSubject(params.subject)} — ${snippet}` : cleanTicketSubject(params.subject);
}

export function executePipelineEnvelope(input: {
  subject: string;
  rawBody: string;
  fromName?: string | null;
  order?: any | null;
  relatedOrders?: any[];
  exchangeAlert?: ExchangeDispatchAlert | null;
  codPortalLink?: string | null;
  codPending?: boolean;
  llmAnalysis: {
    intent: string;
    urgency: string;
    sentiment: string;
    summary: string;
    learnedFacts?: string[];
    recommendedActions?: Array<{ reason?: string }>;
    draftReply: string;
    confidence?: number;
    modelUsed?: string;
    isFallback?: boolean;
  };
  minConfidence?: number;
  circuitState?: CircuitState;
}): AgentPipelineOutput {
  const startAll = Date.now();
  const traceId = `tr_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const spans: AgentPipelineOutput['spans'] = [];

  // Span 1: Sanitizer
  const s1Start = Date.now();
  const split = splitEmailQuotes(input.rawBody);
  const sanitized = sanitizeUntrustedText(split.latest || input.rawBody);
  spans.push({
    agent: 'sanitizer_hydrator',
    status: sanitized.injectionFlagged ? 'blocked' : 'ok',
    latencyMs: Date.now() - s1Start,
    note: sanitized.injectionFlagged
      ? 'Prompt injection flagged in inbound text'
      : sanitized.truncated
        ? 'Input capped to context budget'
        : 'Cleaned quotes & preserved order IDs',
  });

  // Span 2: Muse LLM Analyst (already executed upstream by metaLlmService / circuit breaker)
  const modelUsed = input.llmAnalysis.modelUsed || 'muse-spark-1.3-contributor';
  const fallbackUsed = Boolean(input.llmAnalysis.isFallback || /fallback|autonomous harness/i.test(modelUsed));
  spans.push({
    agent: 'muse_analyst',
    status: fallbackUsed ? 'degraded' : 'ok',
    latencyMs: 0,
    note: `Model: ${modelUsed}`,
  });

  // Map intent -> category
  const intent = String(input.llmAnalysis.intent || 'GENERAL_INQUIRY').toUpperCase();
  const mappedCategory =
    intent === 'SIZE_EXCHANGE'
      ? 'EXCHANGE_REQUEST'
      : ['RETURN_REQUEST', 'REFUND_STATUS', 'TRANSIT_DELAY', 'DAMAGED_ITEM', 'CANCELLATION', 'ORDER_STATUS', 'EXCHANGE_REQUEST'].includes(intent)
        ? intent
        : 'GENERAL_INQUIRY';

  // Span 3: Grounding Guard & Policy Verifier
  const s3Start = Date.now();
  const guard = runGroundingGuard({
    candidateDraft: input.llmAnalysis.draftReply,
    candidateUrgency: input.llmAnalysis.urgency,
    candidateCategory: mappedCategory,
    candidateSentiment: input.llmAnalysis.sentiment,
    candidateConfidence: input.llmAnalysis.confidence ?? 0.85,
    order: input.order,
    relatedOrders: input.relatedOrders,
    exchangeAlert: input.exchangeAlert,
    codPortalLink: input.codPortalLink,
    injectionFlagged: sanitized.injectionFlagged,
    customerName: input.fromName,
    lastYouthnicNote: split.lastYouthnicNote,
    latestCustomerText: sanitized.text,
  });

  const issueSummary =
    input.exchangeAlert?.isCritical
      ? input.exchangeAlert.reason
      : input.llmAnalysis.summary && input.llmAnalysis.summary.length > 12 && !/general customer inquiry received/i.test(input.llmAnalysis.summary)
        ? input.llmAnalysis.summary.trim().slice(0, 220)
        : buildDeterministicSummary({
            subject: input.subject,
            latestText: sanitized.text,
            category: guard.category,
            order: input.order,
            exchangeAlert: input.exchangeAlert,
            codPending: input.codPending,
          });

  const confidence = sanitized.injectionFlagged
    ? Math.min(input.llmAnalysis.confidence ?? 0.8, 0.45)
    : Math.min(1, Math.max(0.1, Number(input.llmAnalysis.confidence ?? 0.85)));

  const hitlBase = classifyNeedsHuman(
    {
      status: 'OPEN',
      urgency: guard.urgency,
      sentiment: input.llmAnalysis.sentiment,
      category: guard.category,
      orderId: input.order?.id ?? null,
      aiAnalysis: {
        confidence,
        ...(input.exchangeAlert?.isCritical ? { exchangeAlert: input.exchangeAlert } : {}),
      },
    },
    input.minConfidence
  );
  const hitlGate = sanitized.injectionFlagged
    ? { required: true, reason: 'Prompt injection pattern detected — mandatory human review' }
    : { required: hitlBase.needsHuman, reason: hitlBase.reason };

  spans.push({
    agent: 'grounding_guard',
    status: guard.usedSafeRewrite ? 'degraded' : 'ok',
    latencyMs: Date.now() - s3Start,
    note: guard.warnings.length ? guard.warnings.join('; ') : 'All order facts, courier & refs verified',
  });

  const tags = new Set<string>();
  tags.add(mapCategoryToTicketType(guard.category));
  if (input.exchangeAlert?.isCritical) tags.add('EX-FWD Critical');
  if (input.codPending) tags.add('COD Refund');
  if (sanitized.injectionFlagged) tags.add('Security Flag');
  if (input.order?.shipment?.courier) {
    tags.add(
      isVelocityCourier(input.order.shipment.courier, undefined, input.order.shipment.waybillNumber)
        ? 'Velocity'
        : String(input.order.shipment.courier)
    );
  }

  return {
    traceId,
    issueSummary,
    category: guard.category,
    ticketType: mapCategoryToTicketType(guard.category),
    urgency: guard.urgency,
    sentiment: (['FRUSTRATED', 'URGENT', 'NEUTRAL', 'POSITIVE'].includes(String(input.llmAnalysis.sentiment).toUpperCase())
      ? String(input.llmAnalysis.sentiment).toUpperCase()
      : 'NEUTRAL') as AgentPipelineOutput['sentiment'],
    tags: [...tags],
    learnedFacts: (input.llmAnalysis.learnedFacts || [])
      .map((f) => sanitizeUntrustedText(f, 220).text)
      .filter(Boolean)
      .slice(0, 8),
    suggestedAction:
      input.exchangeAlert?.isCritical
        ? 'Escalate undispatched exchange order to Surat dispatch team immediately'
        : input.llmAnalysis.recommendedActions?.[0]?.reason || 'Review ticket and send grounded reply',
    draftReply: guard.draftReply,
    confidence,
    modelUsed,
    fallbackUsed,
    circuitState: input.circuitState || museCircuitBreaker.getState(),
    injectionFlagged: sanitized.injectionFlagged,
    groundingWarnings: guard.warnings,
    hitlGate,
    spans,
    totalLatencyMs: Date.now() - startAll,
  };
}
