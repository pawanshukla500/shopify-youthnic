import { Prisma } from '@prisma/client';
import prisma from '../../database/prisma';
import { config } from '../../config';
import logger from '../../utils/logger';
import { recordAccountTrailEvent } from '../accounts/account-trail.service';
import { isApprovedForDispatch } from '../orders/order-tabs';
import type { OrderTabSnapshot } from '../orders/order-tabs';
import omsGuruClient from './omsguru.client';
import {
  forwardStageRank,
  isLaterOrEqualStage,
  maskAwb,
  normalizeOrderName,
  OMSGURU_STATUS,
  parseStatusCode,
  statusLabel,
  type OmsGuruLinkState,
  type OmsGuruOrderDetails,
  type OmsGuruSyncOutcome,
  type OmsGuruTransition,
  type OmsGuruOrderView,
} from './omsguru.types';

/**
 * Capabilities the public OMS Guru API v1.0.1 does not expose for an existing
 * native Shopify-channel order. Verified against live client.omsguru.com:
 * pack / ready-to-ship / external-AWB write routes return "Invalid API Details".
 * create_order is offline/custom only and must not be used for Shopify orders.
 */
export const BLOCKED_WRITE_CAPABILITIES = [
  'pack_existing_shopify_order_to_status_9',
  'ready_to_ship_existing_shopify_order_to_status_1_with_external_awb',
  'attach_external_delhivery_awb_to_shopify_channel_order',
] as const;

export type YouthnicOmsGuruTrigger =
  | 'shopify_import'
  | 'ready_to_dispatch'
  | 'dispatch_awb'
  | 'tracking_in_transit'
  | 'manual_retry'
  | 'cron_retry';

function readLink(additionalDetails: unknown): OmsGuruLinkState | null {
  if (!additionalDetails || typeof additionalDetails !== 'object') return null;
  const link = (additionalDetails as any).omsGuru;
  return link && typeof link === 'object' ? (link as OmsGuruLinkState) : null;
}

function observedFromDetails(details: OmsGuruOrderDetails): {
  statusText: string | null;
  statusCode: number | null;
  subOrderIds: string[];
  channelOrderId: string | null;
} {
  const items = Array.isArray(details.order_items) ? details.order_items : [];
  const subOrderIds = items
    .map((i) => String(i.channel_sub_order_id || '').trim())
    .filter(Boolean);
  const channelOrderId = items.find((i) => i.channel_order_id)?.channel_order_id
    ? normalizeOrderName(String(items.find((i) => i.channel_order_id)!.channel_order_id))
    : null;
  const statuses = items.map((i) => ({
    text: i.status ? String(i.status) : null,
    code: parseStatusCode(i.status_id ?? i.status),
  }));
  // Prefer the least-advanced line so partial packs stay visible.
  statuses.sort((a, b) => forwardStageRank(a.code) - forwardStageRank(b.code));
  const top = statuses[0];
  return {
    statusText: top?.text || null,
    statusCode: top?.code ?? null,
    subOrderIds,
    channelOrderId,
  };
}

function warehouseOk(details: OmsGuruOrderDetails): boolean {
  const expected = (config.omsguru.warehouseName || '').trim().toLowerCase();
  if (!expected) return true;
  const got = String(details.warehouse || '').trim().toLowerCase();
  return got === expected;
}

function channelOk(details: OmsGuruOrderDetails): boolean {
  const ch = String(details.channel || '').toLowerCase();
  const co = String(details.company || '').toLowerCase();
  return /shopify/.test(ch) && /vb\s*export/.test(co || ch);
}

function awbConflict(details: OmsGuruOrderDetails, awb?: string | null): string | null {
  const remote = String(details.shipment_tracker || '').trim();
  const local = String(awb || '').trim();
  if (!remote || !local) return null;
  if (remote.toLowerCase() === local.toLowerCase()) return null;
  return `OMS Guru already has AWB ${maskAwb(remote)} which differs from ${maskAwb(local)}`;
}

function awbMatches(details: OmsGuruOrderDetails, awb?: string | null): boolean {
  const remote = String(details.shipment_tracker || '').trim().toLowerCase();
  const local = String(awb || '').trim().toLowerCase();
  return Boolean(remote && local && remote === local);
}

class OmsGuruSyncService {
  isEnabled(): boolean {
    return config.omsguru.enabled && omsGuruClient.isConfigured();
  }

  getLinkFromOrder(order: { additionalDetails?: unknown }): OmsGuruLinkState | null {
    return this.presentLink(readLink(order.additionalDetails));
  }

  private presentLink(link: OmsGuruLinkState | null, localAwb?: string | null): OmsGuruLinkState | null {
    if (!link) return null;
    const references = [localAwb, link.shipmentTracker].filter((value): value is string => Boolean(value));
    const redact = (value?: string | null) => {
      if (!value) return value;
      for (const ref of references) value = value.split(ref).join(maskAwb(ref)!);
      return value;
    };
    return {
      ...link,
      shipmentTracker: maskAwb(link.shipmentTracker),
      pendingReason: redact(link.pendingReason),
      lastError: redact(link.lastError),
      history: link.history?.map((entry) => ({
        ...entry,
        expected: entry.outcome === 'CONFLICT' && /AWB/i.test(entry.note || '') ? maskAwb(entry.expected) : redact(entry.expected),
        observed: entry.outcome === 'CONFLICT' && /AWB/i.test(entry.note || '') ? maskAwb(entry.observed) : redact(entry.observed),
        shipmentRef: maskAwb(entry.shipmentRef), note: redact(entry.note),
      })),
    };
  }

  presentOrder(order: OrderTabSnapshot & { additionalDetails?: unknown }): OmsGuruOrderView {
    const link = readLink(order.additionalDetails);
    const trigger = this.getTriggerForOrder(order);
    const expectedStatusCode = this.expectedStatusCode(order);
    const local = order.shipment?.waybillNumber;
    const remote = link?.shipmentTracker;
    const awbMatch = !link ? 'NOT_CHECKED' : !local && !remote ? 'NOT_APPLICABLE' : !local ? 'MISSING_LOCAL' :
      !remote ? 'MISSING_REMOTE' : awbMatches({ shipment_tracker: remote }, local) ? 'MATCH' : 'CONFLICT';
    return {
      enabled: this.isEnabled(),
      expectedStatus: expectedStatusCode ? statusLabel(expectedStatusCode) : 'Not applicable for this order state',
      expectedStatusCode,
      verified: this.isEnabled() && Boolean(link?.matched) &&
        (link?.lastOutcome === 'MATCHED' || link?.lastOutcome === 'VERIFIED') &&
        link.lastTransition === this.transitionFor(trigger) &&
        isLaterOrEqualStage(link.observedStatusCode ?? null, expectedStatusCode) &&
        (expectedStatusCode === OMSGURU_STATUS.NEW || expectedStatusCode === OMSGURU_STATUS.PACKED || awbMatch === 'MATCH'),
      awbMatch,
      omsGuru: this.presentLink(link, local),
    };
  }

  private expectedStatusCode(order: OrderTabSnapshot): number {
    if (order.status && !['NEW', 'DISPATCH_PENDING', 'DISPATCHED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.status)) return 0;
    if (order.status === 'DELIVERED' || order.shipment?.status === 'DELIVERED') return OMSGURU_STATUS.DELIVERED;
    const trigger = this.getTriggerForOrder(order);
    return trigger === 'tracking_in_transit' ? OMSGURU_STATUS.IN_TRANSIT :
      trigger === 'dispatch_awb' ? OMSGURU_STATUS.READY_TO_SHIP :
      trigger === 'ready_to_dispatch' ? OMSGURU_STATUS.PACKED : OMSGURU_STATUS.NEW;
  }

  /** Fire-and-forget wrapper so dispatch/import paths never fail on OMS Guru. */
  enqueue(orderId: number, trigger: YouthnicOmsGuruTrigger, extras?: { awb?: string; courier?: string }): void {
    if (!this.isEnabled()) return;
    this.syncOrder(orderId, trigger, extras).catch((error: any) =>
      logger.warn('OMS Guru sync failed (non-blocking)', {
        orderId,
        trigger,
        error: error?.message || String(error),
      })
    );
  }

  async syncOrder(
    orderId: number,
    trigger: YouthnicOmsGuruTrigger,
    extras?: { awb?: string; courier?: string }
  ): Promise<OmsGuruLinkState> {
    if (!this.isEnabled()) {
      return {
        matched: false,
        pendingReason: 'OMS Guru sync disabled or not configured',
        lastOutcome: 'SKIPPED',
        lastTransition: 'RECONCILE',
        updatedAt: new Date().toISOString(),
      };
    }

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) throw new Error(`Order not found: ${orderId}`);
    if (trigger === 'manual_retry' || trigger === 'cron_retry') {
      trigger = this.getTriggerForOrder(order);
    }

    const previous = readLink(order.additionalDetails) || { matched: false, history: [] };
    const channelOrderId = normalizeOrderName(order.shopifyOrderName);

    let details: OmsGuruOrderDetails | null = null;
    try {
      details = await omsGuruClient.orderDetails({ orderId: channelOrderId });
    } catch (error: any) {
      return this.persist(order.id, previous, {
        matched: false,
        pendingReason: error.message || 'OMS Guru lookup failed',
        lastOutcome: 'ERROR',
        lastError: error.message,
        lastTransition: 'IMPORT_MATCH',
      }, trigger, null, null, extras?.awb);
    }

    if (!details) {
      return this.persist(order.id, previous, {
        matched: false,
        pendingReason: 'OMS Guru has not imported this Shopify order yet',
        lastOutcome: 'PENDING_MATCH',
        lastError: null,
        lastTransition: 'IMPORT_MATCH',
        channelOrderId,
      }, trigger, 'New (16)', null, extras?.awb);
    }

    const items = Array.isArray(details.order_items) ? details.order_items : [];
    if (!items.length || items.some((item) => normalizeOrderName(item.channel_order_id) !== channelOrderId)) {
      return this.persist(order.id, previous, {
        matched: false,
        pendingReason: 'OMS Guru response does not identify the requested Shopify order on every line',
        lastOutcome: 'CONFLICT',
        lastError: null,
        lastTransition: 'IMPORT_MATCH',
        channelOrderId,
      }, trigger, channelOrderId, null, extras?.awb);
    }

    if (!channelOk(details)) {
      return this.persist(order.id, previous, {
        matched: false,
        pendingReason: `Channel/company mismatch: ${details.channel || '?'} / ${details.company || '?'}`,
        lastOutcome: 'CONFLICT',
        lastTransition: 'IMPORT_MATCH',
        channel: details.channel ? String(details.channel) : null,
        company: details.company ? String(details.company) : null,
      }, trigger, 'Shopify channel', `${details.channel || ''} ${details.company || ''}`.trim(), extras?.awb);
    }

    if (!warehouseOk(details)) {
      return this.persist(order.id, previous, {
        matched: false,
        pendingReason: `Warehouse mismatch: expected ${config.omsguru.warehouseName}, got ${details.warehouse || '?'}`,
        lastOutcome: 'CONFLICT',
        lastTransition: 'IMPORT_MATCH',
        warehouse: details.warehouse ? String(details.warehouse) : null,
      }, trigger, config.omsguru.warehouseName, String(details.warehouse || ''), extras?.awb);
    }

    const observed = observedFromDetails(details);
    const conflict = awbConflict(details, extras?.awb || order.shipment?.waybillNumber);
    const baseMatch: OmsGuruLinkState = {
      matched: true,
      pendingReason: null,
      lastId: details.last_id != null ? String(details.last_id) : previous.lastId || null,
      channelOrderId: observed.channelOrderId || channelOrderId,
      channelSubOrderIds: observed.subOrderIds.length ? observed.subOrderIds : previous.channelSubOrderIds || [],
      warehouse: details.warehouse ? String(details.warehouse) : null,
      channel: details.channel ? String(details.channel) : null,
      company: details.company ? String(details.company) : null,
      observedStatus: observed.statusText,
      observedStatusCode: observed.statusCode,
      shippingCompany: details.shipping_company ? String(details.shipping_company) : null,
      shipmentTracker: details.shipment_tracker ? String(details.shipment_tracker) : null,
      blockedCapabilities: [...BLOCKED_WRITE_CAPABILITIES],
    };

    if (conflict) {
      return this.persist(order.id, previous, {
        ...baseMatch,
        lastOutcome: 'CONFLICT',
        lastError: conflict,
        lastTransition: this.transitionFor(trigger),
      }, trigger, maskAwb(extras?.awb || order.shipment?.waybillNumber), maskAwb(details.shipment_tracker), extras?.awb || order.shipment?.waybillNumber);
    }

    // Import match: stay New (16).
    if (trigger === 'shopify_import') {
      const ok = isLaterOrEqualStage(observed.statusCode, OMSGURU_STATUS.NEW);
      return this.persist(order.id, previous, {
        ...baseMatch,
        lastOutcome: ok ? 'MATCHED' : 'CONFLICT',
        lastError: ok ? null : `Unexpected status ${statusLabel(observed.statusCode, observed.statusText)}`,
        lastTransition: 'IMPORT_MATCH',
      }, trigger, 'New (16)', statusLabel(observed.statusCode, observed.statusText), extras?.awb);
    }

    if (trigger === 'ready_to_dispatch') {
      return this.handleWriteOrVerify({
        order,
        previous,
        baseMatch,
        trigger,
        expectedCode: OMSGURU_STATUS.PACKED,
        expectedLabel: 'Packed (9)',
        observed,
        details,
        capability: BLOCKED_WRITE_CAPABILITIES[0],
        awb: extras?.awb || order.shipment?.waybillNumber,
      });
    }

    if (trigger === 'dispatch_awb') {
      return this.handleWriteOrVerify({
        order,
        previous,
        baseMatch,
        trigger,
        expectedCode: OMSGURU_STATUS.READY_TO_SHIP,
        expectedLabel: 'Ready To Ship (1)',
        observed,
        details,
        capability: BLOCKED_WRITE_CAPABILITIES[1],
        awb: extras?.awb || order.shipment?.waybillNumber,
        requireAwbMatch: true,
      });
    }

    if (trigger === 'tracking_in_transit') {
      // InTransit is expected via carrier tracking import, not a Youthnic write.
      const expectedCode = order.status === 'DELIVERED' || order.shipment?.status === 'DELIVERED'
        ? OMSGURU_STATUS.DELIVERED : OMSGURU_STATUS.IN_TRANSIT;
      const expectedLabel = statusLabel(expectedCode);
      const ok = isLaterOrEqualStage(observed.statusCode, expectedCode) &&
        awbMatches(details, extras?.awb || order.shipment?.waybillNumber);
      return this.persist(order.id, previous, {
        ...baseMatch,
        lastOutcome: ok ? 'VERIFIED' : 'PENDING_MATCH',
        lastError: ok
          ? null
          : `Waiting for OMS Guru tracking import to reach ${expectedLabel} with matching AWB; observed ${statusLabel(observed.statusCode, observed.statusText)}`,
        lastTransition: 'IN_TRANSIT',
        pendingReason: ok ? null : 'Awaiting carrier tracking import in OMS Guru',
      }, trigger, expectedLabel, statusLabel(observed.statusCode, observed.statusText), extras?.awb || order.shipment?.waybillNumber);
    }

    return this.persist(order.id, previous, {
      ...baseMatch,
      lastOutcome: 'VERIFIED',
      lastTransition: 'RECONCILE',
    }, trigger, null, statusLabel(observed.statusCode, observed.statusText), extras?.awb);
  }

  getTriggerForOrder(order: OrderTabSnapshot): YouthnicOmsGuruTrigger {
    if (order.shipment?.waybillNumber) {
      return ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'SHIPPED', 'DELIVERED'].includes(order.status || '') ||
        ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.shipment.status || '')
        ? 'tracking_in_transit'
        : 'dispatch_awb';
    }
    return isApprovedForDispatch(order) ? 'ready_to_dispatch' : 'shopify_import';
  }

  private transitionFor(trigger: YouthnicOmsGuruTrigger): OmsGuruTransition {
    switch (trigger) {
      case 'ready_to_dispatch':
        return 'PACKED';
      case 'dispatch_awb':
        return 'READY_TO_SHIP';
      case 'tracking_in_transit':
        return 'IN_TRANSIT';
      case 'shopify_import':
        return 'IMPORT_MATCH';
      default:
        return 'RECONCILE';
    }
  }

  private async handleWriteOrVerify(args: {
    order: { id: number; shipment?: { waybillNumber?: string | null } | null };
    previous: OmsGuruLinkState;
    baseMatch: OmsGuruLinkState;
    trigger: YouthnicOmsGuruTrigger;
    expectedCode: number;
    expectedLabel: string;
    observed: { statusText: string | null; statusCode: number | null };
    details: OmsGuruOrderDetails;
    capability: string;
    awb?: string | null;
    requireAwbMatch?: boolean;
  }): Promise<OmsGuruLinkState> {
    const { observed, expectedCode, expectedLabel, baseMatch, previous, trigger, capability, awb, details } = args;

    // Already at or past the stage (e.g. channel imported Shopify fulfillment).
    if (isLaterOrEqualStage(observed.statusCode, expectedCode)) {
      const awbOk = !args.requireAwbMatch || awbMatches(details, awb);
      if (awbOk) {
        return this.persist(args.order.id, previous, {
          ...baseMatch,
          lastOutcome: 'VERIFIED',
          lastError: null,
          lastTransition: this.transitionFor(trigger),
          pendingReason: null,
        }, trigger, expectedLabel, statusLabel(observed.statusCode, observed.statusText), awb);
      }
    }

    // No public write path — record blocked capability and keep retrying reads.
    return this.persist(args.order.id, previous, {
      ...baseMatch,
      lastOutcome: 'BLOCKED_WRITE',
      lastError: `OMS Guru public API has no write for ${capability}`,
      lastTransition: this.transitionFor(trigger),
      pendingReason: `Blocked write: need vendor support for ${capability}`,
      blockedCapabilities: Array.from(new Set([...(baseMatch.blockedCapabilities || []), capability])),
    }, trigger, expectedLabel, statusLabel(observed.statusCode, observed.statusText), awb);
  }

  private async persist(
    orderId: number,
    previous: OmsGuruLinkState,
    next: OmsGuruLinkState,
    trigger: YouthnicOmsGuruTrigger,
    expected: string | null,
    observed: string | null,
    shipmentRef?: string | null
  ): Promise<OmsGuruLinkState> {
    const at = new Date().toISOString();
    const historyEntry = {
      at,
      trigger,
      expected,
      observed,
      outcome: (next.lastOutcome || 'ERROR') as OmsGuruSyncOutcome,
      shipmentRef: maskAwb(shipmentRef),
      note: next.lastError || next.pendingReason || null,
    };
    const history = [...(previous.history || []), historyEntry].slice(-40);
    const link: OmsGuruLinkState = {
      ...previous,
      ...next,
      history,
      updatedAt: at,
    };

    const order = await prisma.order.findUnique({ where: { id: orderId }, select: { additionalDetails: true } });
    const details =
      order?.additionalDetails && typeof order.additionalDetails === 'object'
        ? { ...(order.additionalDetails as Record<string, unknown>) }
        : {};
    details.omsGuru = link;

    await prisma.order.update({
      where: { id: orderId },
      data: { additionalDetails: details as Prisma.InputJsonValue },
    });

    // Deduped trail row per transition+outcome+AWB so retries stay idempotent.
    const ref = [
      next.lastTransition || 'RECONCILE',
      next.lastOutcome || 'ERROR',
      maskAwb(shipmentRef) || next.lastId || normalizeOrderName(next.channelOrderId) || 'none',
    ].join(':');

    await recordAccountTrailEvent({
      orderId,
      eventType: 'OMSGURU_SYNC',
      actorType: 'SYSTEM',
      source: 'OMSGURU_SYNC',
      status: next.lastOutcome || 'ERROR',
      externalReference: ref.slice(0, 190),
      note: [
        `trigger=${trigger}`,
        expected ? `expected=${expected}` : null,
        observed ? `observed=${observed}` : null,
        next.pendingReason || next.lastError || null,
      ]
        .filter(Boolean)
        .join(' · '),
      metadata: {
        trigger,
        expected,
        observed,
        outcome: next.lastOutcome,
        matched: next.matched,
        channelOrderId: next.channelOrderId || null,
        // Never store raw AWB in metadata.
        shipmentRefMasked: maskAwb(shipmentRef),
        blocked: next.lastOutcome === 'BLOCKED_WRITE',
      },
    }).catch(() => undefined);

    return link;
  }

  /** Retry pending matches and blocked writes for recent open orders. */
  async retryPending(limit = 40): Promise<{ attempted: number; matched: number; stillPending: number }> {
    if (!this.isEnabled()) return { attempted: 0, matched: 0, stillPending: 0 };

    const since = new Date(Date.now() - 14 * 24 * 3600_000);
    const orders = await prisma.order.findMany({
      where: {
        shopifyCreatedAt: { gte: since },
        status: { in: ['NEW', 'DISPATCH_PENDING', 'DISPATCHED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'] },
      },
      select: {
        id: true,
        status: true,
        paymentMethod: true,
        tags: true,
        financialStatus: true,
        paymentGateway: true,
        additionalDetails: true,
        shipment: { select: { waybillNumber: true, courier: true, status: true } },
      },
      orderBy: { shopifyCreatedAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });

    let attempted = 0;
    let matched = 0;
    let stillPending = 0;

    for (const order of orders) {
      const link = readLink(order.additionalDetails);
      const trigger = this.getTriggerForOrder(order);
      const needs =
        !link ||
        !link.matched ||
        link.lastTransition !== this.transitionFor(trigger) ||
        (Boolean(order.shipment?.waybillNumber) && !awbMatches({ shipment_tracker: link.shipmentTracker }, order.shipment?.waybillNumber)) ||
        link.lastOutcome === 'PENDING_MATCH' ||
        link.lastOutcome === 'BLOCKED_WRITE' ||
        link.lastOutcome === 'CONFLICT' ||
        link.lastOutcome === 'ERROR';
      if (!needs) continue;

      attempted++;
      try {
        const result = await this.syncOrder(order.id, trigger, {
          awb: order.shipment?.waybillNumber || undefined,
          courier: order.shipment?.courier || undefined,
        });
        if (result.matched && (result.lastOutcome === 'MATCHED' || result.lastOutcome === 'VERIFIED')) matched++;
        else stillPending++;
      } catch {
        stillPending++;
      }
    }

    return { attempted, matched, stillPending };
  }
}

export const omsGuruSyncService = new OmsGuruSyncService();
export default omsGuruSyncService;
