/**
 * 30-Day Support Learning Store (Cloud Firestore primary + Firebase RTDB Admin mirror).
 *
 * Uses Firebase Admin SDK when initialized (bypasses public RTDB/Firestore rules securely).
 * Falls back to RTDB REST only when running locally without a service account.
 * Every memory document/record carries a 30-day `expiresAt` Timestamp/ISO for Firestore TTL
 * and read-time expiration filtering.
 */

import axios from 'axios';
import { getFirestore, Timestamp, type Firestore } from 'firebase-admin/firestore';
import { getDatabase, type Database } from 'firebase-admin/database';
import { config } from '../../config';
import logger from '../../utils/logger';
import { getFirebaseAdminApp } from '../firebase/firebase.service';

export const LEARNING_TTL_DAYS = 30;
export const LEARNING_TTL_MS = LEARNING_TTL_DAYS * 24 * 60 * 60 * 1000;

export const FS_CUSTOMER_MEMORY = 'support_customer_memory';
export const FS_TICKET_MEMORY = 'support_ticket_memory';
export const FS_AGENT_TRACES = 'support_agent_traces';
export const FS_KNOWLEDGE_PATTERNS = 'support_knowledge_patterns';
export const FS_SUPPORT_EXAMPLES = 'support_examples';

export interface TimedFact {
  fact: string;
  source: 'muse_llm' | 'operator' | 'system';
  ticketId?: number;
  createdAt: string;
  expiresAt: string;
}

export interface CustomerMemory30d {
  customerKey: string;
  customerIdentifier: string;
  profile: {
    name?: string;
    email?: string;
    phone?: string;
    trustScore: number;
    totalOrders: number;
    returnCount: number;
    lastActive: string;
  };
  learnedFacts: TimedFact[];
  recentLessons: Array<{
    ticketId: number;
    issueSummary: string;
    resolutionSummary: string;
    category: string;
    operatorEdited: boolean;
    createdAt: string;
    expiresAt: string;
  }>;
  updatedAt: string;
  expiresAt: string;
}

export interface TicketMemory30d {
  ticketId: number;
  customerKey: string;
  customerIdentifier: string;
  shopifyOrderName?: string | null;
  issueSummary: string;
  category: string;
  ticketType: string;
  urgency: string;
  sentiment: string;
  modelUsed: string;
  traceId?: string;
  operatorEdited?: boolean;
  approvedReplyPreview?: string;
  resolutionOutcome?: string;
  learnedLessons: string[];
  updatedAt: string;
  expiresAt: string;
}

export interface AgentTraceRecord {
  traceId: string;
  ticketId?: number | null;
  customerKey: string;
  modelUsed: string;
  fallbackUsed: boolean;
  circuitState: string;
  totalLatencyMs: number;
  hitlGate: { required: boolean; reason: string | null };
  spans: Array<{
    agent: string;
    status: 'ok' | 'degraded' | 'blocked' | 'error';
    latencyMs: number;
    note?: string;
  }>;
  createdAt: string;
  expiresAt: string;
}

export function sanitizeFirebaseKey(input: string): string {
  return (input || 'unknown').replace(/[.#$\[\]/]/g, '_').toLowerCase().trim().slice(0, 120) || 'unknown';
}

export function computeExpiryIso(nowMs = Date.now(), ttlDays = LEARNING_TTL_DAYS): string {
  return new Date(nowMs + ttlDays * 24 * 60 * 60 * 1000).toISOString();
}

export function isExpiredIso(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  if (Number.isNaN(ts)) return false;
  return ts <= nowMs;
}

export function filterFreshItems<T extends { expiresAt?: string | null }>(items: T[] | undefined, nowMs = Date.now()): T[] {
  if (!Array.isArray(items)) return [];
  return items.filter((item) => !isExpiredIso(item?.expiresAt, nowMs));
}

export function mergeTimedFacts(
  existing: TimedFact[] | undefined,
  incoming: Array<Pick<TimedFact, 'fact' | 'source' | 'ticketId'>>,
  nowMs = Date.now()
): TimedFact[] {
  const byText = new Map<string, TimedFact>();
  for (const item of filterFreshItems(existing, nowMs)) {
    const k = item.fact.trim().toLowerCase();
    if (k) byText.set(k, item);
  }
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = computeExpiryIso(nowMs);
  for (const inc of incoming) {
    const text = String(inc.fact || '').trim().slice(0, 260);
    const k = text.toLowerCase();
    if (!k) continue;
    byText.set(k, {
      fact: text,
      source: inc.source,
      ticketId: inc.ticketId,
      createdAt: byText.get(k)?.createdAt || nowIso,
      expiresAt,
    });
  }
  return [...byText.values()].slice(-40);
}

export class FirebaseLearningStoreService {
  private rtdbBaseUrl: string;

  constructor() {
    this.rtdbBaseUrl = (config.firebase?.rtdbUrl || 'https://shopify-134b9-default-rtdb.firebaseio.com').replace(/\/$/, '');
  }

  private getFirestore(): Firestore | null {
    const app = getFirebaseAdminApp();
    if (!app) return null;
    try {
      return getFirestore(app);
    } catch {
      return null;
    }
  }

  private getRtdb(): Database | null {
    const app = getFirebaseAdminApp();
    if (!app) return null;
    try {
      return getDatabase(app);
    } catch {
      return null;
    }
  }

  public getStoreStatus(): {
    firestoreReady: boolean;
    rtdbMode: 'admin' | 'rest';
    ttlDays: number;
    project: string;
    collections: string[];
  } {
    const hasAdmin = Boolean(getFirebaseAdminApp());
    return {
      firestoreReady: Boolean(this.getFirestore()),
      rtdbMode: hasAdmin ? 'admin' : 'rest',
      ttlDays: LEARNING_TTL_DAYS,
      project: 'shopify-134b9',
      collections: [FS_CUSTOMER_MEMORY, FS_TICKET_MEMORY, FS_AGENT_TRACES, FS_KNOWLEDGE_PATTERNS, FS_SUPPORT_EXAMPLES],
    };
  }

  private async writeRtdb(path: string, data: unknown): Promise<void> {
    const db = this.getRtdb();
    if (db) {
      await db.ref(path).set(data);
      return;
    }
    await axios.put(`${this.rtdbBaseUrl}/${path}.json`, data, { timeout: 6000 });
  }

  private async readRtdb(path: string): Promise<any> {
    const db = this.getRtdb();
    if (db) {
      const snap = await db.ref(path).get();
      return snap.exists() ? snap.val() : null;
    }
    const res = await axios.get(`${this.rtdbBaseUrl}/${path}.json`, { timeout: 6000 });
    return res.data ?? null;
  }

  private defaultCustomerMemory(customerIdentifier: string, nowMs = Date.now()): CustomerMemory30d {
    const nowIso = new Date(nowMs).toISOString();
    return {
      customerKey: sanitizeFirebaseKey(customerIdentifier),
      customerIdentifier,
      profile: {
        email: customerIdentifier.includes('@') ? customerIdentifier : undefined,
        trustScore: 85,
        totalOrders: 0,
        returnCount: 0,
        lastActive: nowIso,
      },
      learnedFacts: [],
      recentLessons: [],
      updatedAt: nowIso,
      expiresAt: computeExpiryIso(nowMs),
    };
  }

  public async getCustomerMemory30d(customerIdentifier: string): Promise<CustomerMemory30d> {
    const key = sanitizeFirebaseKey(customerIdentifier);
    const nowMs = Date.now();
    let raw: any = null;

    const fs = this.getFirestore();
    if (fs) {
      try {
        const doc = await fs.collection(FS_CUSTOMER_MEMORY).doc(key).get();
        if (doc.exists) raw = doc.data();
      } catch (err: any) {
        logger.warn('[LearningStore] Firestore customer memory read failed', { key, error: err.message });
      }
    }
    if (!raw) {
      try {
        raw = await this.readRtdb(`agent_memory/customers_30d/${key}`);
      } catch (err: any) {
        logger.warn('[LearningStore] RTDB customer memory read failed', { key, error: err.message });
      }
    }
    if (!raw) return this.defaultCustomerMemory(customerIdentifier, nowMs);

    const expiryIso =
      typeof raw.expiresAt === 'string'
        ? raw.expiresAt
        : raw.expiresAt?.toDate?.()?.toISOString?.() || computeExpiryIso(nowMs);
    if (isExpiredIso(expiryIso, nowMs)) {
      return this.defaultCustomerMemory(customerIdentifier, nowMs);
    }

    return {
      customerKey: key,
      customerIdentifier: raw.customerIdentifier || customerIdentifier,
      profile: {
        ...this.defaultCustomerMemory(customerIdentifier, nowMs).profile,
        ...(raw.profile || {}),
      },
      learnedFacts: filterFreshItems<TimedFact>(raw.learnedFacts, nowMs),
      recentLessons: filterFreshItems(raw.recentLessons, nowMs),
      updatedAt: raw.updatedAt || new Date(nowMs).toISOString(),
      expiresAt: expiryIso,
    };
  }

  public async saveCustomerMemory30d(params: {
    customerIdentifier: string;
    profilePatch?: Partial<CustomerMemory30d['profile']>;
    newFacts?: Array<Pick<TimedFact, 'fact' | 'source' | 'ticketId'>>;
    lesson?: {
      ticketId: number;
      issueSummary: string;
      resolutionSummary: string;
      category: string;
      operatorEdited: boolean;
    };
  }): Promise<CustomerMemory30d> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = computeExpiryIso(nowMs);
    const current = await this.getCustomerMemory30d(params.customerIdentifier);
    const key = sanitizeFirebaseKey(params.customerIdentifier);

    const recentLessons = [...current.recentLessons];
    if (params.lesson) {
      const idx = recentLessons.findIndex((l) => l.ticketId === params.lesson!.ticketId);
      const entry = {
        ...params.lesson,
        createdAt: nowIso,
        expiresAt: expiresAtIso,
      };
      if (idx >= 0) recentLessons[idx] = entry;
      else recentLessons.push(entry);
    }

    const updated: CustomerMemory30d = {
      customerKey: key,
      customerIdentifier: params.customerIdentifier,
      profile: {
        ...current.profile,
        ...(params.profilePatch || {}),
        lastActive: nowIso,
      },
      learnedFacts: mergeTimedFacts(current.learnedFacts, params.newFacts || [], nowMs),
      recentLessons: recentLessons.slice(-20),
      updatedAt: nowIso,
      expiresAt: expiresAtIso,
    };

    const fs = this.getFirestore();
    if (fs) {
      await fs
        .collection(FS_CUSTOMER_MEMORY)
        .doc(key)
        .set({ ...updated, expiresAtTs: Timestamp.fromMillis(nowMs + LEARNING_TTL_MS) }, { merge: true })
        .catch((err) => logger.warn('[LearningStore] Firestore customer memory write failed', { key, error: err.message }));
    }
    await this.writeRtdb(`agent_memory/customers_30d/${key}`, updated).catch((err) =>
      logger.warn('[LearningStore] RTDB customer memory mirror failed', { key, error: err.message })
    );

    return updated;
  }

  public async getTicketMemory30d(ticketId: number): Promise<TicketMemory30d | null> {
    const id = String(ticketId);
    const nowMs = Date.now();
    let raw: any = null;
    const fs = this.getFirestore();
    if (fs) {
      try {
        const doc = await fs.collection(FS_TICKET_MEMORY).doc(id).get();
        if (doc.exists) raw = doc.data();
      } catch (err: any) {
        logger.warn('[LearningStore] Firestore ticket memory read failed', { ticketId, error: err.message });
      }
    }
    if (!raw) {
      try {
        raw = await this.readRtdb(`agent_memory/tickets/${id}`);
      } catch {
        return null;
      }
    }
    if (!raw) return null;
    const expiryIso =
      typeof raw.expiresAt === 'string'
        ? raw.expiresAt
        : raw.expiresAt?.toDate?.()?.toISOString?.() || null;
    if (isExpiredIso(expiryIso, nowMs)) return null;
    return raw as TicketMemory30d;
  }

  public async saveTicketMemory30d(record: Omit<TicketMemory30d, 'updatedAt' | 'expiresAt'>): Promise<TicketMemory30d> {
    const nowMs = Date.now();
    const doc: TicketMemory30d = {
      ...record,
      learnedLessons: [...new Set((record.learnedLessons || []).map((x) => String(x).trim()).filter(Boolean))].slice(0, 16),
      updatedAt: new Date(nowMs).toISOString(),
      expiresAt: computeExpiryIso(nowMs),
    };
    const id = String(record.ticketId);
    const fs = this.getFirestore();
    if (fs) {
      await fs
        .collection(FS_TICKET_MEMORY)
        .doc(id)
        .set({ ...doc, expiresAtTs: Timestamp.fromMillis(nowMs + LEARNING_TTL_MS) }, { merge: true })
        .catch((err) => logger.warn('[LearningStore] Firestore ticket memory write failed', { ticketId: record.ticketId, error: err.message }));
    }
    await this.writeRtdb(`agent_memory/tickets/${id}`, doc).catch((err) =>
      logger.warn('[LearningStore] RTDB ticket memory mirror failed', { ticketId: record.ticketId, error: err.message })
    );
    return doc;
  }

  public async saveAgentTrace(trace: Omit<AgentTraceRecord, 'createdAt' | 'expiresAt'>): Promise<AgentTraceRecord> {
    const nowMs = Date.now();
    const doc: AgentTraceRecord = {
      ...trace,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: computeExpiryIso(nowMs),
    };
    const key = sanitizeFirebaseKey(trace.traceId);
    const fs = this.getFirestore();
    if (fs) {
      await fs
        .collection(FS_AGENT_TRACES)
        .doc(key)
        .set({ ...doc, expiresAtTs: Timestamp.fromMillis(nowMs + LEARNING_TTL_MS) })
        .catch((err) => logger.warn('[LearningStore] Firestore trace write failed', { traceId: trace.traceId, error: err.message }));
    }
    await this.writeRtdb(`agent_memory/traces/${key}`, doc).catch(() => {});
    return doc;
  }

  public async syncPattern(pattern: {
    patternKey: string;
    intent: string;
    keywords: string;
    recommendedUrgency: string;
    suggestedAction: string;
    autoReplyTemplate: string;
    confidence: number;
    usageCount: number;
    isLearned: boolean;
  }): Promise<void> {
    const key = sanitizeFirebaseKey(pattern.patternKey);
    const nowIso = new Date().toISOString();
    const fs = this.getFirestore();
    if (fs) {
      await fs
        .collection(FS_KNOWLEDGE_PATTERNS)
        .doc(key)
        .set({ ...pattern, updatedAt: nowIso }, { merge: true })
        .catch((err) => logger.warn('[LearningStore] Firestore pattern sync failed', { key, error: err.message }));
    }
    await this.writeRtdb(`knowledge_base/patterns/${key}`, { ...pattern, updatedAt: nowIso }).catch(() => {});
  }

  /**
   * Reviewed, redacted support examples. Firestore only, with no Realtime Database
   * mirror: these go into the model's prompt, so only the server may write them.
   * They hold no personal data, so they do not expire.
   */
  public async saveSupportExample(example: { id: string; createdAt: string }): Promise<void> {
    const fs = this.getFirestore();
    if (!fs) {
      logger.warn('[LearningStore] No Firebase service account: support example not stored', { id: example.id });
      return;
    }
    await fs.collection(FS_SUPPORT_EXAMPLES).doc(sanitizeFirebaseKey(example.id)).set(example);
  }

  /** Newest first. */
  public async listSupportExamples<T extends { createdAt: string }>(limit = 100): Promise<T[]> {
    const fs = this.getFirestore();
    if (!fs) return [];
    const snap = await fs.collection(FS_SUPPORT_EXAMPLES).orderBy('createdAt', 'desc').limit(limit).get();
    return snap.docs.map((doc) => doc.data() as T);
  }

  public async pruneExpiredMemories(nowMs = Date.now()): Promise<{ deletedFirestore: number; deletedRtdb: number }> {
    let deletedFirestore = 0;
    let deletedRtdb = 0;
    const fs = this.getFirestore();
    if (fs) {
      const cutoffTs = Timestamp.fromMillis(nowMs);
      for (const col of [FS_CUSTOMER_MEMORY, FS_TICKET_MEMORY, FS_AGENT_TRACES]) {
        const snap = await fs.collection(col).where('expiresAtTs', '<=', cutoffTs).limit(200).get().catch(() => null);
        if (!snap || snap.empty) continue;
        const batch = fs.batch();
        for (const d of snap.docs) {
          batch.delete(d.ref);
          deletedFirestore++;
        }
        await batch.commit().catch(() => {});
      }
    }
    const db = this.getRtdb();
    for (const prefix of ['agent_memory/customers_30d', 'agent_memory/tickets', 'agent_memory/traces']) {
      const data = await this.readRtdb(prefix).catch(() => null);
      if (!data || typeof data !== 'object') continue;
      for (const [k, v] of Object.entries<any>(data)) {
        if (isExpiredIso(v?.expiresAt, nowMs)) {
          if (db) await db.ref(`${prefix}/${k}`).remove().catch(() => {});
          else await axios.delete(`${this.rtdbBaseUrl}/${prefix}/${k}.json`, { timeout: 5000 }).catch(() => {});
          deletedRtdb++;
        }
      }
    }
    return { deletedFirestore, deletedRtdb };
  }
}

export const firebaseLearningStore = new FirebaseLearningStoreService();
export default firebaseLearningStore;
