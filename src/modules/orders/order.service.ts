import prisma from '../../database/prisma';
import { cached, clearDataCache } from '../../database/data-cache';
import { matchesOrderFilters, orderListMetrics, orderListStates, type OrderListFilters, type OrderListRow } from './order-list';
import { config } from '../../config';
import { pickupActionState, syncExchangeForwardAwbForReplacement } from '../returns/return-tracking';
import shopifyService from '../shopify/shopify.service';
import delhiveryService from '../delhivery/delhivery.service';
import velocityService, { extractVelocityShipmentOrderIds } from '../velocity/velocity.service';
import shippingRouterService, { CourierChoice } from '../shipping/shipping-router.service';
import { isVelocityCourier, isDelhiveryCourier, getTrackingUrl, normalizeCourierName } from '../../utils/courier';
import notificationEngine from '../notifications/notification.service';
import paymentService from '../payments/payment.service';
import gokwikService from '../payments/gokwik.service';
import whatsappGatewayService from '../whatsapp/whatsapp-gateway.service';
import { recordAccountTrailEvent, presentAccountTrailEvent, type AccountTrailActor } from '../accounts/account-trail.service';
import {
  extractRefundDetailsFromShopify,
  formatRefundSource,
  pickHigherRefundStage,
  resolveOrderRefundSummary,
} from '../returns/refund-details';
import { queueManifestForPickup } from '../delhivery/pickup-batch.service';
import omsGuruSyncService from '../omsguru/omsguru-sync.service';
import logger from '../../utils/logger';
import { Order, Prisma } from '@prisma/client';
import { ShopifyOrderWebhook } from '../../types';
import {
  DISPATCH_THIS_TAG,
  appendOrderTagString,
  classifyOrderTab,
  extractOrderNdrSummary,
  hasConfirmedTag,
  hasDispatchThisTag,
  isActiveNdrOrder,
  isApprovedForDispatch,
  isClosedForNdr,
  isCodConfirmed as orderIsCodConfirmed,
  isCodRiskHold,
  isHighRtoCancel,
  isOperationalTab,
  isOrderConfirmed,
  isPrepaidConfirmed,
  isPrepaidOrder,
  prioritizeOrdersForDispatch,
  type OrderTab,
  DISPATCH_SLA_CLOSED_STATUSES,
  DISPATCH_SLA_HOURS,
  dispatchSla,
} from './order-tabs';
import { classifyDeliveryFailure } from '../tracking/delivery-failure';

export {
  DISPATCH_THIS_TAG,
  appendOrderTagString,
  classifyOrderTab,
  extractOrderNdrSummary,
  hasConfirmedTag,
  hasDispatchThisTag,
  isActiveNdrOrder,
  isApprovedForDispatch,
  isCodConfirmed,
  isCodRiskHold,
  isHighRtoCancel,
  isOperationalTab,
  isOrderConfirmed,
  isPrepaidConfirmed,
  isPrepaidOrder,
  orderStatusFromLiveTracking,
  prioritizeOrdersForDispatch,
  resolveCourierStage,
} from './order-tabs';

/**
 * Order Service
 * Orchestrates the full order lifecycle:
 *   NEW → DISPATCH_PENDING → DISPATCHED → SHIPPED → IN_TRANSIT → OUT_FOR_DELIVERY → DELIVERED
 * Each transition triggers appropriate WhatsApp notifications.
 *
 * Orders-page tabs are NOT a raw status filter. classifyOrderTab() places each
 * order using Shopify tags and the latest Delhivery tracking scan:
 *   new: received, not approved, not shipped
 *   dispatch: prepaid or COD_CONFIRMED (Low RTO), no label, nothing in Delhivery
 *   ready: label generated, still under pickup (Manifested / Not Picked)
 *   transit: picked up and moving until the customer receives it (includes NDR)
 *   delivered: delivered to the customer
 *   return: RTO and customer returns
 *   cancel: cancelled before pickup, including COD_CANCELLED / High RTO
 */
export const ORDER_TABS = {
  new: ['NEW'],
  dispatch: ['DISPATCH_PENDING'],
  ready: ['DISPATCHED'],
  transit: ['SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_DELIVERY'],
  delivered: ['DELIVERED'],
  // "Payment Received" has no status of its own: classifyOrderTab moves a
  // DELIVERED order here once it is paid into the bank and past the return
  // window, so the coarse status fallback lists nothing for it.
  closed: [],
  return: [
    'RTO_INITIATED',
    'RTO_DELIVERED',
    'RETURN_REQUESTED',
    'RETURN_DISPATCHED',
    'RETURN_RECEIVED',
    'REFUNDED',
  ],
  cancel: ['CANCELLED'],
} as const;

export type { OrderTab };

/**
 * How long a dispatch claim (Order.dispatchLockedAt) holds. Longer than one
 * manifest round trip (pincode check + waybill fetch + manifest, ~1 min worst
 * case); a claim left by a crashed process is ignored after this.
 */
export const DISPATCH_LOCK_TTL_MS = 5 * 60 * 1000;

/**
 * Order states in which an RTO auto-refund is never issued without a person.
 * CANCELLED is not one: a prepaid order cancelled after pickup comes back as
 * RTO and still needs its refund (Shopify's cancel does not refund it).
 */
const RTO_REFUND_BLOCKING_STATUSES = new Set([
  'DELIVERED',
  'RETURN_REQUESTED',
  'RETURN_DISPATCHED',
  'RETURN_RECEIVED',
]);

/** Failed RTO refund attempts before the retry cron hands the order to a person. */
export const RTO_REFUND_MAX_ATTEMPTS = 5;

/**
 * Coarse AWB hint kept for older callers. Tab membership itself is
 * classifyOrderTab(), because a waybill can still be awaiting pickup.
 */
export function resolveOrderTabWaybill(tab?: string): boolean | undefined {
  if (!tab) return undefined;
  const key = tab.toLowerCase();
  if (key === 'dispatch') return false;
  if (key === 'ready') return true;
  return undefined;
}

export function resolveOrderTabStatuses(tab?: string): string[] | undefined {
  if (!tab || tab === 'all') return undefined;
  const key = tab.toLowerCase() as keyof typeof ORDER_TABS;
  // Back-compat: old ?tab=ready links meant both queues; now they mean label-ready.
  return ORDER_TABS[key] ? [...ORDER_TABS[key]] : undefined;
}

export function resolveOrderTabFilter(tab?: string): {
  statuses?: string[];
  hasWaybill?: boolean;
} {
  if (!tab || tab === 'all') return {};
  return { statuses: resolveOrderTabStatuses(tab), hasWaybill: resolveOrderTabWaybill(tab) };
}
// The columns the list rules read; fetching no others more than halves the full-table read.
const listShipmentColumns = {
  status: true, waybillNumber: true, trackingStatus: true, trackingLocation: true, trackingUpdatedAt: true,
  courier: true, errorMessage: true, codRemitted: true, labelUrl: true, paymentMode: true,
} satisfies Prisma.ShipmentSelect;
const listColumns = {
  id: true, status: true, shopifyOrderId: true, shopifyOrderName: true, shopifyCreatedAt: true, confirmedAt: true,
  paymentMethod: true, paymentGateway: true, paymentProvider: true, paymentAggregator: true, paymentVerified: true,
  paymentVerificationSource: true, paymentReceivedAt: true, paymentReceivedUtr: true, accountsClosedAt: true, deliveredAt: true,
  financialStatus: true, fulfillmentStatus: true, salesChannel: true, tags: true, totalAmount: true,
  customerName: true, customerPhone: true, customerEmail: true, customerCity: true, customerState: true, customerPincode: true,
  items: { select: { sku: true, title: true, variantTitle: true } },
  shipment: { select: listShipmentColumns },
  returns: { select: { returnStatus: true, isExchange: true } },
} satisfies Prisma.OrderSelect;

// A field added to the rules' row types fails the build here until it is fetched above.
type Unfetched =
  | Exclude<keyof OrderListRow, keyof typeof listColumns | 'isDispatchOverdue' | 'estimatedShippingCost'>
  | Exclude<keyof NonNullable<OrderListRow['shipment']>, keyof typeof listShipmentColumns | 'trackingHistory'>;
const everyRuleFieldIsFetched: [Unfetched] extends [never] ? true : Unfetched = true;
void everyRuleFieldIsFetched;

class OrderService {
  public clearTabCountsCache(): void {
    clearDataCache();
  }

  /**
   * Sync new/updated orders from Shopify into our DB.
   * Called by the cron job and also by webhooks.
   */
  async syncOrdersFromShopify(): Promise<number> {
    const syncStartDate = config.shopify.syncStartDate;

    // Check if an initial full fetch from syncStartDate has completed.
    // If not, we must fetch from syncStartDate to backfill the full historical window.
    const backfillTag = `BACKFILL_SINCE_${syncStartDate.toISOString().slice(0, 10)}`;
    const backfillCompleted = await prisma.syncLog.findFirst({
      where: {
        syncType: 'ORDER_FETCH',
        status: 'SUCCESS',
        message: { contains: backfillTag },
      },
    });

    let sinceDate: Date;
    if (backfillCompleted) {
      // Incremental sync with a 15-minute overlap so tag/payment updates on older
      // orders are not skipped behind a newer order's shopifyUpdatedAt timestamp.
      const lastOrder = await prisma.order.findFirst({
        orderBy: { shopifyUpdatedAt: 'desc' },
      });
      const incrementalSince = lastOrder?.shopifyUpdatedAt
        ? new Date(lastOrder.shopifyUpdatedAt.getTime() - 15 * 60 * 1000)
        : null;
      sinceDate = incrementalSince && incrementalSince > syncStartDate ? incrementalSince : syncStartDate;
    } else {
      // Initial backfill from syncStartDate
      sinceDate = syncStartDate;
    }

    logger.info('Syncing orders from Shopify', {
      sinceDate: sinceDate.toISOString(),
      syncStartDate: syncStartDate.toISOString(),
      isBackfill: !backfillCompleted,
    });

    // Strictly fetch orders since sinceDate (always >= syncStartDate)
    const allOrders = await shopifyService.fetchOrdersSince(sinceDate);

    let syncedCount = 0;
    let skippedAsHistory = 0;
    for (const order of allOrders) {
      try {
        // Strict cutoff: Ignore all orders created prior to syncStartDate (25-09-2026 IST)
        if (new Date(order.created_at) < syncStartDate) {
          skippedAsHistory++;
          continue;
        }

        // Check if order already exists in our DB
        const existing = await prisma.order.findUnique({
          where: { shopifyOrderId: order.id.toString() },
          include: { shipment: true },
        });

        // Cancelled, voided, and refunded orders must not be dispatched. An
        // order already in our DB has to be marked CANCELLED rather than
        // skipped, otherwise it stays in NEW and auto-dispatch still ships it.
        const isCancelledOnShopify =
          Boolean((order as any).cancelled_at) ||
          order.financial_status === 'voided' ||
          order.financial_status === 'refunded';

        if (isCancelledOnShopify) {
          if (existing) {
            if (existing.status !== 'CANCELLED') {
              await this.handleOrderCancelled(order.id.toString());
            }
          } else {
            logger.info('Skipping cancelled order', {
              orderName: order.name,
              financialStatus: order.financial_status,
            });
          }
          continue;
        }

        if (existing) {
          const wasApproved = isApprovedForDispatch(existing as any);
          await shopifyService.syncOrderToDb(order);
          if (!wasApproved && existing.status === 'NEW') {
            const refreshed = await prisma.order.findUnique({
              where: { id: existing.id },
              select: {
                id: true,
                status: true,
                paymentMethod: true,
                paymentGateway: true,
                financialStatus: true,
                paymentVerified: true,
                tags: true,
              },
            });
            if (refreshed && isApprovedForDispatch(refreshed as any)) {
              omsGuruSyncService.enqueue(refreshed.id, 'ready_to_dispatch');
            }
          }
        } else {
          // New order — sync to DB and send confirmation notification
          await shopifyService.syncOrderToDb(order);

          const newOrder = await prisma.order.findUnique({
            where: { shopifyOrderId: order.id.toString() },
          });

if (newOrder) {
            // Send order confirmation WhatsApp message only for recent orders (under 24h old)
            // to avoid spamming customers for historical backfilled orders
            const orderAgeHours = (Date.now() - new Date(order.created_at).getTime()) / (1000 * 60 * 60);
            if (orderAgeHours < 24) {
              await notificationEngine.notifyOrderConfirmed(newOrder);
            }

            // Verify payment (detects gateway, checks if prepaid payment is captured)
            // COD orders pass automatically; prepaid orders must have captured payment
            await paymentService.verifyPayment(newOrder);

            // Match the native OMS Guru Shopify-channel import (non-blocking).
            omsGuruSyncService.enqueue(
              newOrder.id,
              isApprovedForDispatch(newOrder) ? 'ready_to_dispatch' : 'shopify_import'
            );

            // Record sync log
            await prisma.syncLog.create({
              data: {
                orderId: newOrder.id,
                syncType: 'ORDER_FETCH',
                status: 'SUCCESS',
                message: `Order ${order.name} synced from Shopify`,
              },
            });
          }
        }

        syncedCount++;
      } catch (error: any) {
        logger.error('Failed to sync individual order', {
          shopifyOrderId: order.id,
          error: error.message,
        });

        await prisma.syncLog.create({
          data: {
            syncType: 'ORDER_FETCH',
            status: 'FAILED',
            message: `Failed to sync order ${order.name}`,
            errorMessage: error.message,
          },
        });
      }
    }

    if (!backfillCompleted) {
      await prisma.syncLog.create({
        data: {
          syncType: 'ORDER_FETCH',
          status: 'SUCCESS',
          message: `${backfillTag}_COMPLETE: Synced ${syncedCount} orders from ${syncStartDate.toISOString()}`,
        },
      });
    }

    logger.info('Order sync complete', {
      syncedCount,
      totalFetched: allOrders.length,
      skippedAsHistory,
      isBackfill: !backfillCompleted,
    });

    // Reconcile any channel orders awaiting AWB with Delhivery One
    try {
      const reconciled = await this.reconcilePendingChannelOrders();
      if (reconciled > 0) {
        logger.info('Reconciled Delhivery One channel orders with AWBs', { count: reconciled });
      }
    } catch (reconcileErr: any) {
      logger.warn('Delhivery channel reconciliation encountered non-fatal error', {
        error: reconcileErr.message,
      });
    }

    // Reconcile open unfulfilled Shopify orders against local NEW rows so missed webhooks
    // or out-of-order confirmations (COD_CONFIRMED, Confirmed, paid Prepaid) move to Dispatch promptly.
    try {
      const reconciledOpen = await this.reconcileOpenNewOrdersFromShopify();
      if (reconciledOpen.updated > 0) {
        logger.info('Reconciled open unfulfilled Shopify orders', reconciledOpen);
      }
    } catch (openErr: any) {
      logger.warn('Open Shopify order reconciliation encountered non-fatal error', {
        error: openErr.message,
      });
    }

    // Ensure every open order sitting under Ready to Dispatch carries #DISPATCH_THIS onward
    // and promote any eligible DB NEW rows (paid Prepaid, Confirmed, COD_CONFIRMED) to DISPATCH_PENDING.
    try {
      const tagged = await this.backfillDispatchThisTags(100);
      if (tagged.updated > 0) {
        logger.info('Applied missing #DISPATCH_THIS tags to Ready to Dispatch orders', tagged);
      }
    } catch (tagErr: any) {
      logger.warn('Non-fatal Ready to Dispatch #DISPATCH_THIS tag backfill error', {
        error: tagErr.message,
      });
    }

    this.clearTabCountsCache();
    return syncedCount;
  }

  /**
   * Import or update a single order arriving from a Shopify webhook.
   *
   * Applies the same start-date policy as the scheduled sync, so editing an old
   * order in Shopify (which fires orders/updated) cannot pull history into the
   * system. Orders already stored are always updated, whatever their age.
   *
   * Returns true when the order was written to the database.
   */
  async syncOrderFromWebhook(order: ShopifyOrderWebhook): Promise<boolean> {
    if (new Date(order.created_at) < config.shopify.syncStartDate) {
      logger.info('Ignoring webhook for order created before the sync start date', {
        orderName: order.name,
        createdAt: order.created_at,
        syncStartDate: config.shopify.syncStartDate.toISOString(),
      });
      return false;
    }

await shopifyService.syncOrderToDb(order);
    const local = await prisma.order.findUnique({
      where: { shopifyOrderId: order.id.toString() },
      select: {
        id: true,
        paymentMethod: true,
        tags: true,
        financialStatus: true,
        paymentGateway: true,
        paymentVerified: true,
        shipment: { select: { waybillNumber: true } },
      },
    });
    if (local) {
      const trigger = local.shipment?.waybillNumber
        ? 'dispatch_awb'
        : isApprovedForDispatch(local)
          ? 'ready_to_dispatch'
          : 'shopify_import';
      omsGuruSyncService.enqueue(local.id, trigger, {
        awb: local.shipment?.waybillNumber || undefined,
      });
    }
    this.clearTabCountsCache();
    return true;
  }

  /**
   * Reconcile orders in DB that are pending AWB against Delhivery One channel shipments.
   * If an order was manifested or created in Delhivery One under the Shopify channel,
   * its ReferenceNo will match our order name (e.g. 26YOU5761), allowing us to
   * link the AWB and update tracking immediately!
   */
  async reconcilePendingChannelOrders(): Promise<number> {
    const ordersPendingAwb = await prisma.order.findMany({
      where: {
        shopifyCreatedAt: { gte: config.shopify.syncStartDate },
        status: { in: ['NEW', 'DISPATCH_PENDING', 'SHIPPED', 'IN_TRANSIT'] },
        OR: [
          { shipment: null },
          { shipment: { waybillNumber: null } },
        ],
      },
      select: {
        id: true,
        status: true,
        shopifyOrderId: true,
        shopifyOrderName: true,
        shopifyOrderNumber: true,
        totalAmount: true,
        paymentMethod: true,
        fulfillmentStatus: true,
        dispatchedAt: true,
        additionalDetails: true,
      },
      take: 100,
    });

    if (!ordersPendingAwb.length) return 0;

    const markOrderFulfilled = async (orderId: number) => {
      await prisma.order.update({
        where: { id: orderId },
        data: { fulfillmentStatus: 'fulfilled' },
      }).catch(() => undefined);
    };

    const refIds = Array.from(
      new Set(
        ordersPendingAwb.flatMap((o) => [
          o.shopifyOrderName,
          o.shopifyOrderName.replace('#', ''),
          o.shopifyOrderId,
          String(o.shopifyOrderNumber),
        ]).filter(Boolean)
      )
    );

    const packages = await delhiveryService.fetchPackagesByRefIds(refIds);

    const matchedOrderIds = new Set<number>();
    let reconciledCount = 0;
    for (const pkg of packages) {
      const shipment = pkg.Shipment;
      if (!shipment?.AWB || !shipment?.ReferenceNo) continue;

      const ref = (shipment.ReferenceNo || '').trim();
      const refClean = ref.replace('#', '').toLowerCase();
      const order = ordersPendingAwb.find((o) => {
        const nameClean = o.shopifyOrderName.replace('#', '').trim().toLowerCase();
        const rawName = o.shopifyOrderName.trim().toLowerCase();
        const orderId = (o.shopifyOrderId || '').trim().toLowerCase();
        const orderNum = String(o.shopifyOrderNumber || '').trim().toLowerCase();
        return (
          refClean === nameClean ||
          refClean === rawName ||
          refClean === orderId ||
          refClean === orderNum
        );
      });
      if (!order) continue;

      const awb = shipment.AWB;
      const isVelAWB = isVelocityCourier((order as any).courierPartner, (order as any).shipment?.labelUrl, awb);
      const courierToSave = isVelAWB ? 'Velocity' : 'Delhivery';
      const statusDesc = shipment.Status?.Status || 'Manifested';
      const statusType = shipment.Status?.StatusType || 'UD';
      const instructions = shipment.Status?.Instructions || '';
      const isSellerCancelled = instructions.toLowerCase().includes('seller cancelled');
      const isPickedUp = !!shipment.PickedUpDate || /in transit|dispatched|out for delivery/i.test(statusDesc);

      const mappedStatus = isSellerCancelled
        ? 'CANCELLED'
        : isPickedUp
        ? delhiveryService.mapTrackingToShipmentStatus(statusType, statusDesc)
        : 'CREATED';

      const awbChangedDelhivery = Boolean(
        (order as any).shipment?.waybillNumber && (order as any).shipment.waybillNumber !== awb
      );
      await prisma.shipment.upsert({
        where: { orderId: order.id },
        create: {
          orderId: order.id,
          waybillNumber: awb,
          courier: courierToSave,
          paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Prepaid',
          codAmount: order.paymentMethod === 'COD' ? order.totalAmount : 0,
          declaredValue: order.totalAmount,
          status: mappedStatus === 'DELIVERED' ? 'DELIVERED' : mappedStatus === 'CANCELLED' ? 'CANCELLED' : 'CREATED',
          trackingStatus: isSellerCancelled ? 'Not Picked (Seller cancelled)' : statusDesc,
          trackingLocation: shipment.Status?.StatusLocation || null,
          trackingUpdatedAt: new Date(),
        },
        update: {
          waybillNumber: awb,
          courier: courierToSave,
          status: mappedStatus === 'DELIVERED' ? 'DELIVERED' : mappedStatus === 'CANCELLED' ? 'CANCELLED' : 'CREATED',
          trackingStatus: isSellerCancelled ? 'Not Picked (Seller cancelled)' : statusDesc,
          trackingLocation: shipment.Status?.StatusLocation || null,
          trackingUpdatedAt: new Date(),
          ...(awbChangedDelhivery ? { labelUrl: null, labelStoragePath: null } : {}),
        },
      });

      if (isSellerCancelled) {
        logger.info('Skipping seller-cancelled Delhivery AWB during channel reconcile so replacement AWB can link', {
          orderId: order.id,
          awb,
        });
        continue;
      }

      // Orders that are Manifested or Not Picked remain DISPATCH_PENDING (with AWB recorded)
      // They are only marked IN_TRANSIT or DELIVERED once physically picked up by Delhivery
      let newOrderStatus: any = 'DISPATCH_PENDING';
      if (mappedStatus === 'DELIVERED') {
        newOrderStatus = 'DELIVERED';
      } else if (isPickedUp) {
        newOrderStatus = 'IN_TRANSIT';
      }

      await prisma.order.update({
        where: { id: order.id },
        data: {
          status: newOrderStatus,
          dispatchedAt: order.dispatchedAt || new Date(),
        },
      });

      // Push fulfillment to Shopify if Shopify does not have it yet
      if (!order.fulfillmentStatus || order.fulfillmentStatus !== 'fulfilled') {
        try {
          if (isVelAWB) {
            await shopifyService.fulfillOrderOnShopify(order.shopifyOrderId, awb, 'Velocity', `https://www.velocityshipping.in/track/${awb}`);
          } else {
            await shopifyService.fulfillOrderOnShopify(order.shopifyOrderId, awb, 'Delhivery');
          }
          await markOrderFulfilled(order.id);
          logger.info('Synced Delhivery ONE fulfillment back to Shopify', {
            orderId: order.id,
            shopifyOrderId: order.shopifyOrderId,
            awb,
          });
        } catch (shopErr: any) {
          logger.warn('Failed to push Delhivery ONE fulfillment to Shopify during channel reconcile', {
            error: shopErr.message,
          });
        }
      }

      // Trigger live tracking sync in background
      import('../tracking/tracking.service')
        .then(({ default: ts }) => ts.syncShipmentTracking(awb))
        .catch((e) => logger.warn('Background tracking sync failed after channel reconcile', { error: e.message }));

      matchedOrderIds.add(order.id);
      reconciledCount++;
    }

    // Also reconcile against Velocity Shipping Aggregator (paginating up to 5 pages)
    if (config.velocity.apiToken) {
      try {
        let page = 1;
        let hasMore = true;
        const maxPages = 5;

        while (hasMore && page <= maxPages && ordersPendingAwb.some((o) => !matchedOrderIds.has(o.id))) {
          const velRes = await velocityService.getShipmentsList({ page, per_page: 50 });
          const items = velRes.data || [];
          if (!items.length) break;

          for (const item of items) {
          const attr = item?.attributes || item || {};
          const awb = String(attr.tracking_number || attr.awb_code || attr.awb || '').trim();
          if (!awb) continue;
          const velStatusRaw = String(attr.status || attr.shipment_status || item?.status || 'ready_for_pickup').trim();
          if (['CANCELLED', 'CANCELED'].includes(velStatusRaw.toUpperCase())) continue;

          const velCandidateIds = extractVelocityShipmentOrderIds(attr).map((v) => v.replace('#', '').trim().toLowerCase());
          if (!velCandidateIds.length) continue;

          const order = ordersPendingAwb.find((o) => {
            if (matchedOrderIds.has(o.id)) return false;
            const guru = (o as any).additionalDetails?.omsGuru;
            const localIds = [
              o.shopifyOrderName,
              o.shopifyOrderName.replace('#', ''),
              o.shopifyOrderId,
              String(o.shopifyOrderNumber || ''),
              guru?.channelOrderId,
              guru?.lastId,
              ...(Array.isArray(guru?.channelSubOrderIds) ? guru.channelSubOrderIds : []),
            ]
              .map((v) => String(v || '').replace('#', '').trim().toLowerCase())
              .filter(Boolean);
            return velCandidateIds.some((t) => localIds.includes(t));
          });
          if (!order) continue;

          const carrierName = 'Velocity';
          const mapped = velocityService.mapTrackingToShipmentStatus(velStatusRaw);
          const cleanVelAwb = String(awb).trim();
          const velLabelCandidate = typeof velocityService.extractLabelUrl === 'function'
            ? velocityService.extractLabelUrl(attr)
            : attr.label_url;
          const velAwbChanged = Boolean(
            (order as any).shipment?.waybillNumber && (order as any).shipment.waybillNumber !== cleanVelAwb
          );

          await prisma.shipment.upsert({
            where: { orderId: order.id },
            create: {
              orderId: order.id,
              waybillNumber: cleanVelAwb,
              courier: carrierName,
              paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
              codAmount: order.paymentMethod === 'COD' ? order.totalAmount : 0,
              declaredValue: order.totalAmount,
              status: mapped.shipmentStatus,
              trackingStatus: mapped.description,
              labelUrl: velLabelCandidate || undefined,
              trackingUpdatedAt: new Date(),
            },
            update: {
              waybillNumber: cleanVelAwb,
              courier: carrierName,
              status: mapped.shipmentStatus,
              trackingStatus: mapped.description,
              labelUrl: velLabelCandidate || undefined,
              trackingUpdatedAt: new Date(),
              ...(velAwbChanged ? { labelStoragePath: null } : {}),
            },
          });

          await prisma.order.update({
            where: { id: order.id },
            data: {
              status: (mapped.orderStatus === 'CANCELLED' ? order.status : mapped.orderStatus) as any,
              dispatchedAt: order.dispatchedAt || new Date(),
            },
          });
          await syncExchangeForwardAwbForReplacement(order, awb).catch(() => undefined);

          if (!order.fulfillmentStatus || order.fulfillmentStatus !== 'fulfilled') {
            try {
              await shopifyService.fulfillOrderOnShopify(
                order.shopifyOrderId,
                String(awb).trim(),
                'Velocity',
                `https://www.velocityshipping.in/track/${encodeURIComponent(String(awb).trim())}`
              );
              await markOrderFulfilled(order.id);
            } catch (shopErr: any) {
              logger.debug('Shopify fulfillment sync skipped during Velocity reconciliation', {
                orderId: order.id,
                error: shopErr.message,
              });
            }
          }

          // Hydrate full Velocity tracking scan logs, delivery dates, shipping charges, and COD remittance
          await import('../velocity/velocity-financial-sync.service')
            .then(({ velocityFinancialSyncService }) =>
              velocityFinancialSyncService.syncSingleOrderVelocityDetails(order.id)
            )
            .catch((e) =>
              logger.debug('Velocity detail sync skipped after channel reconcile', {
                orderId: order.id,
                error: e.message,
              })
            );

          omsGuruSyncService.enqueue(order.id, 'dispatch_awb', {
            awb: String(awb).trim(),
            courier: 'Velocity',
          });

          matchedOrderIds.add(order.id);
          reconciledCount++;
        }

        const totalPages = (velRes as any).meta?.pagination?.total_pages || 1;
        if (page >= totalPages || items.length < 50) {
          hasMore = false;
        } else {
          page++;
        }
      }
    } catch (velErr: any) {
      logger.warn('Velocity shipment reconciliation encountered error', { error: velErr.message });
    }
  }

    // Reconcile any remaining unmatched recent pending orders across OMS Guru, Shopify live fulfillments, and Velocity order-details
    const remainingOrders = ordersPendingAwb.filter((o) => !matchedOrderIds.has(o.id)).slice(0, 25);
    for (const order of remainingOrders) {
      try {
        const res = await this.fetchAndReconcileOrderFulfillment(order.id);
        if (res.found && res.source !== 'existing') {
          reconciledCount++;
        }
      } catch (reconcileErr: any) {
        logger.debug('Remaining channel reconciliation skipped for order', {
          orderId: order.id,
          error: reconcileErr.message,
        });
      }
    }

    return reconciledCount;
  }

  /**
   * Hydrates live tracking logs, status transitions, label URL, and freight/remittance details
   * for an externally fulfilled order (whether processed via OMS Guru + Velocity API, Shopify, or Delhivery).
   */
  private async hydrateExternalShipmentDetails(params: {
    orderId: number;
    shopifyOrderName: string;
    waybill: string;
    courierHint?: string | null;
    trackingUrlHint?: string | null;
    candidateIds: string[];
  }): Promise<{ courier?: string }> {
    const wb = params.waybill.trim();
    if (!wb) return {};

    const explicitDelhivery =
      /delhivery/i.test(params.courierHint || '') || /delhivery/i.test(params.trackingUrlHint || '');

    let velocityOwned = isVelocityCourier(params.courierHint, params.trackingUrlHint, wb);
    let velocityLabelUrl: string | undefined;

    if (!velocityOwned && !explicitDelhivery && Boolean(config.velocity.apiToken)) {
      try {
        const velProbe = await velocityService.findShipmentForReconciliation({
          candidateOrderIds: params.candidateIds,
          shopifyOrderName: params.shopifyOrderName,
          knownAwb: wb,
        });
        if (velProbe && velProbe.awbCode.toLowerCase() === wb.toLowerCase()) {
          velocityOwned = true;
          velocityLabelUrl = velProbe.labelUrl || undefined;
        }
      } catch {
        // Non-fatal Velocity probe
      }
    }

    if (velocityOwned) {
      try {
        await prisma.shipment.updateMany({
          where: { orderId: params.orderId },
          data: {
            courier: 'Velocity',
            ...(velocityLabelUrl ? { labelUrl: velocityLabelUrl } : {}),
          },
        });
      } catch {
        // Non-fatal if shipment row is mocked or absent
      }
      if (config.velocity.apiToken) {
        try {
          const { velocityFinancialSyncService } = await import('../velocity/velocity-financial-sync.service');
          await velocityFinancialSyncService.syncSingleOrderVelocityDetails(params.orderId);
        } catch (err: any) {
          logger.debug('Live Velocity detail hydration skipped', {
            orderId: params.orderId,
            waybill: wb,
            error: err.message,
          });
        }
      }
      import('../../routes/api-helpers')
        .then(({ cacheOrderLabelPdf }) =>
          cacheOrderLabelPdf({
            orderId: params.orderId,
            waybill: wb,
            labelUrl: velocityLabelUrl,
            courier: 'Velocity',
            orderName: params.shopifyOrderName,
            candidateOrderIds: params.candidateIds,
          })
        )
        .catch(() => undefined);
      return { courier: 'Velocity' };
    }

    if (isDelhiveryCourier(params.courierHint, params.trackingUrlHint, wb)) {
      try {
        const { default: ts } = await import('../tracking/tracking.service');
        await ts.syncShipmentTracking(wb);
      } catch (err: any) {
        logger.debug('Live Delhivery tracking hydration skipped', {
          orderId: params.orderId,
          waybill: wb,
          error: err.message,
        });
      }
      import('../../routes/api-helpers')
        .then(({ cacheOrderLabelPdf }) =>
          cacheOrderLabelPdf({
            orderId: params.orderId,
            waybill: wb,
            courier: 'Delhivery',
            orderName: params.shopifyOrderName,
            candidateOrderIds: params.candidateIds,
          })
        )
        .catch(() => undefined);
      return { courier: normalizeCourierName(params.courierHint, params.trackingUrlHint, wb) };
    }

    return { courier: params.courierHint || undefined };
  }

  /**
   * Fetch and reconcile fulfillment details for an order from external channels:
   * 0. Checks OMS Guru order_details when enabled (shipment_tracker, shipping_company, sub-order IDs)
   * 1. Checks Shopify live API (and hydrates full Velocity / Delhivery tracking & financial details)
   * 2. Checks Delhivery ONE Packages API by reference numbers
   * 2.5. Checks Velocity Shipping Aggregator (including orders processed externally via OMS Guru using Velocity API)
   * 2.8. Links OMS Guru shipment_tracker directly if neither Shopify nor reference searches matched yet
   * 3. Refreshes live tracking & financial details if the order already has a waybill in DB.
   */
  async fetchAndReconcileOrderFulfillment(orderId: number): Promise<{
    found: boolean;
    source?: 'shopify' | 'omsguru_velocity' | 'omsguru' | 'delhivery_one' | 'velocity' | 'existing';
    waybillNumber?: string;
    courier?: string;
    order?: any;
    shipment?: any;
    omsGuru?: any;
    message?: string;
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });

    if (!order) {
      throw new Error(`Order with ID ${orderId} not found`);
    }

    // Step 0: Check OMS Guru live order_details when enabled so external OMS Guru + Velocity AWBs are discovered
    let omsGuruState: any = null;
    let omsGuruAwb: string | null = null;
    let omsGuruCarrier: string | null = null;
    const candidateIds: string[] = [
      order.shopifyOrderId,
      order.shopifyOrderName,
      order.shopifyOrderName.replace('#', ''),
      order.shopifyOrderNumber ? String(order.shopifyOrderNumber) : '',
    ].filter(Boolean);

    if (omsGuruSyncService.isEnabled()) {
      try {
        omsGuruState = await omsGuruSyncService.syncOrder(orderId, 'manual_retry', {
          awb: order.shipment?.waybillNumber || undefined,
          courier: order.shipment?.courier || undefined,
        });
        if (omsGuruState?.shipmentTracker) {
          omsGuruAwb = String(omsGuruState.shipmentTracker).trim() || null;
        }
        if (omsGuruState?.shippingCompany) {
          omsGuruCarrier = String(omsGuruState.shippingCompany).trim() || null;
        }
        if (omsGuruState?.lastId) candidateIds.push(String(omsGuruState.lastId));
        if (Array.isArray(omsGuruState?.channelSubOrderIds)) {
          for (const subId of omsGuruState.channelSubOrderIds) {
            if (subId) candidateIds.push(String(subId));
          }
        }
      } catch (err: any) {
        logger.warn('OMS Guru lookup skipped during fetchAndReconcileOrderFulfillment', {
          orderId,
          error: err.message,
        });
      }
    }

    // Step 1: Check Shopify live API for fulfillments
    try {
      const shopifyOrder = await shopifyService.fetchOrder(order.shopifyOrderId);
      const fulfillments = (shopifyOrder as any).fulfillments || [];
      const activeFulfillments = fulfillments.filter((f: any) => f.status !== 'cancelled');

      if (activeFulfillments.length > 0) {
        const primary = activeFulfillments[activeFulfillments.length - 1];
        const waybill =
          primary.tracking_number ||
          (primary.tracking_numbers && primary.tracking_numbers[0]) ||
          null;
        const trackingUrl =
          primary.tracking_url ||
          (primary.tracking_urls && primary.tracking_urls[0]) ||
          null;

        if (waybill) {
          await shopifyService.syncOrderToDb(shopifyOrder);
          if (order.supportFlag === 'MANIFEST_REVIEW') {
            await prisma.order.update({
              where: { id: orderId },
              data: { supportFlag: null, hasUrgentSupport: false },
            });
          }

          const hydrated = await this.hydrateExternalShipmentDetails({
            orderId,
            shopifyOrderName: order.shopifyOrderName,
            waybill: String(waybill),
            courierHint: primary.tracking_company || omsGuruCarrier,
            trackingUrlHint: trackingUrl,
            candidateIds,
          });

          const updated = await prisma.order.findUnique({
            where: { id: orderId },
            include: { shipment: true },
          });
          const resolvedCourier =
            hydrated.courier || updated?.shipment?.courier || primary.tracking_company || 'Delhivery';
          this.clearTabCountsCache();
          omsGuruSyncService.enqueue(orderId, 'dispatch_awb', {
            awb: String(waybill),
            courier: resolvedCourier,
          });
          return {
            found: true,
            source: 'shopify',
            waybillNumber: String(waybill),
            courier: resolvedCourier,
            order: updated,
            shipment: updated?.shipment,
            omsGuru: omsGuruState || undefined,
            message: `Fulfillment details retrieved from Shopify (${resolvedCourier}: ${waybill})`,
          };
        }
      }
    } catch (err: any) {
      logger.warn('Failed to check Shopify live fulfillments in fetchAndReconcileOrderFulfillment', {
        orderId,
        error: err.message,
      });
    }

    // Step 2: Check Delhivery ONE packages API by reference numbers
    try {
      const refVariants = Array.from(new Set(candidateIds.filter(Boolean)));

      const packages = await delhiveryService.fetchPackagesByRefIds(refVariants);
      for (const pkg of packages) {
        const shipment = pkg.Shipment;
        if (!shipment?.AWB) continue;

        const ref = (shipment.ReferenceNo || '').trim();
        const refClean = ref.replace('#', '').toLowerCase();
        const matches =
          refVariants.some((v) => v.replace('#', '').toLowerCase() === refClean) ||
          (Boolean(omsGuruAwb) && String(shipment.AWB).trim().toLowerCase() === omsGuruAwb!.toLowerCase());

        if (matches) {
          const awb = shipment.AWB;
          const statusDesc = shipment.Status?.Status || 'Manifested';
          const statusType = shipment.Status?.StatusType || 'UD';
          const instructions = shipment.Status?.Instructions || '';
          const isSellerCancelled = instructions.toLowerCase().includes('seller cancelled');
          const isPickedUp = !!shipment.PickedUpDate || /in transit|dispatched|out for delivery/i.test(statusDesc);

          const mappedStatus = isSellerCancelled
            ? 'CANCELLED'
            : isPickedUp
            ? delhiveryService.mapTrackingToShipmentStatus(statusType, statusDesc)
            : 'CREATED';

          const reconcileDelhiveryAwbChanged = Boolean(
            order.shipment?.waybillNumber && order.shipment.waybillNumber !== awb
          );
          const dbShipment = await prisma.shipment.upsert({
            where: { orderId: order.id },
            create: {
              orderId: order.id,
              waybillNumber: awb,
              courier: 'Delhivery',
              paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Prepaid',
              codAmount: order.paymentMethod === 'COD' ? order.totalAmount : 0,
              declaredValue: order.totalAmount,
              status: mappedStatus === 'DELIVERED' ? 'DELIVERED' : mappedStatus === 'CANCELLED' ? 'CANCELLED' : 'CREATED',
              trackingStatus: isSellerCancelled ? 'Not Picked (Seller cancelled)' : statusDesc,
              trackingLocation: shipment.Status?.StatusLocation || null,
              trackingUpdatedAt: new Date(),
            },
            update: {
              waybillNumber: awb,
              courier: 'Delhivery',
              status: mappedStatus === 'DELIVERED' ? 'DELIVERED' : mappedStatus === 'CANCELLED' ? 'CANCELLED' : 'CREATED',
              trackingStatus: isSellerCancelled ? 'Not Picked (Seller cancelled)' : statusDesc,
              trackingLocation: shipment.Status?.StatusLocation || null,
              trackingUpdatedAt: new Date(),
              ...(reconcileDelhiveryAwbChanged ? { labelUrl: null, labelStoragePath: null } : {}),
            },
          });

          let newOrderStatus: any = 'DISPATCH_PENDING';
          if (mappedStatus === 'DELIVERED') {
            newOrderStatus = 'DELIVERED';
          } else if (isPickedUp) {
            newOrderStatus = 'IN_TRANSIT';
          }

          const updatedOrder = await prisma.order.update({
            where: { id: order.id },
            data: {
              status: newOrderStatus,
              dispatchedAt: order.dispatchedAt || new Date(),
              ...(order.supportFlag === 'MANIFEST_REVIEW' ? { supportFlag: null, hasUrgentSupport: false } : {}),
            },
            include: { shipment: true },
          });

          // Sync fulfillment back to Shopify if Shopify is unfulfilled
          if (!order.fulfillmentStatus || order.fulfillmentStatus !== 'fulfilled') {
            try {
              const isVelDirect = isVelocityCourier((order as any).courierPartner, (order as any).shipment?.labelUrl, awb);
              if (isVelDirect) {
                await shopifyService.fulfillOrderOnShopify(order.shopifyOrderId, awb, 'Velocity', `https://www.velocityshipping.in/track/${awb}`);
              } else {
                await shopifyService.fulfillOrderOnShopify(order.shopifyOrderId, awb, 'Delhivery');
              }
              await prisma.order.update({
                where: { id: order.id },
                data: { fulfillmentStatus: 'fulfilled' },
              }).catch(() => undefined);
              logger.info('Synced Delhivery ONE direct fulfillment to Shopify', {
                orderId: order.id,
                shopifyOrderId: order.shopifyOrderId,
                awb,
              });
            } catch (shopErr: any) {
              logger.warn('Failed to push Delhivery ONE fulfillment to Shopify', {
                error: shopErr.message,
              });
            }
          }

          // Trigger live tracking poll
          import('../tracking/tracking.service')
            .then(({ default: ts }) => ts.syncShipmentTracking(awb))
            .catch((e) =>
              logger.warn('Background tracking sync failed after Delhivery ONE reconcile', { error: e.message })
            );

          this.clearTabCountsCache();
          return {
            found: true,
            source: 'delhivery_one',
            waybillNumber: awb,
            courier: 'Delhivery',
            order: updatedOrder,
            shipment: dbShipment,
            omsGuru: omsGuruState || undefined,
            message: `Found manifested shipment in Delhivery ONE (AWB: ${awb}). Linked and synced to Shopify!`,
          };
        }
      }
    } catch (err: any) {
      logger.warn('Failed to check Delhivery ONE packages in fetchAndReconcileOrderFulfillment', {
        orderId,
        error: err.message,
      });
    }

    const hasLiveLocalAwb =
      Boolean(order.shipment?.waybillNumber) && !['ERROR', 'CANCELLED'].includes(order.shipment?.status || '');
    const staleLocalAwb =
      !hasLiveLocalAwb && order.shipment?.waybillNumber ? String(order.shipment.waybillNumber).trim() : null;

    // Step 2.5: Check Velocity Shipping Aggregator (including orders processed externally in OMS Guru via Velocity API)
    if (config.velocity.apiToken && !hasLiveLocalAwb) {
      try {
        const velMatch = await velocityService.findShipmentForReconciliation({
          candidateOrderIds: candidateIds,
          shopifyOrderName: order.shopifyOrderName,
          knownAwb: omsGuruAwb,
        });

        if (velMatch && velMatch.awbCode && (!staleLocalAwb || velMatch.awbCode.trim() !== staleLocalAwb)) {
          const awb = String(velMatch.awbCode).trim();
          const carrierName = 'Velocity';
          const mapped = velocityService.mapTrackingToShipmentStatus(velMatch.status || 'ready_for_pickup');
          const reconcileVelAwbChanged = Boolean(
            order.shipment?.waybillNumber && order.shipment.waybillNumber !== awb
          );

          const dbShipment = await prisma.shipment.upsert({
            where: { orderId: order.id },
            update: {
              waybillNumber: awb,
              courier: carrierName,
              status: mapped.shipmentStatus,
              trackingStatus: mapped.description,
              labelUrl: velMatch.labelUrl || undefined,
              errorMessage: null,
              trackingUpdatedAt: new Date(),
              ...(reconcileVelAwbChanged ? { labelStoragePath: null } : {}),
            },
            create: {
              orderId: order.id,
              waybillNumber: awb,
              courier: carrierName,
              paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
              codAmount: order.paymentMethod === 'COD' ? order.totalAmount || 0 : 0,
              declaredValue: order.totalAmount,
              status: mapped.shipmentStatus,
              trackingStatus: mapped.description,
              labelUrl: velMatch.labelUrl || undefined,
              trackingUpdatedAt: new Date(),
            },
          });

          await prisma.order.update({
            where: { id: order.id },
            data: {
              status: (mapped.orderStatus === 'CANCELLED' ? order.status : mapped.orderStatus) as any,
              dispatchedAt: order.dispatchedAt || new Date(),
              ...(order.supportFlag === 'MANIFEST_REVIEW' ? { supportFlag: null, hasUrgentSupport: false } : {}),
            },
          });
          await syncExchangeForwardAwbForReplacement(order, awb).catch(() => undefined);

          // Fetch complete Velocity live tracking events, freight charges, and COD remittance right away
          try {
            const { velocityFinancialSyncService } = await import('../velocity/velocity-financial-sync.service');
            await velocityFinancialSyncService.syncSingleOrderVelocityDetails(order.id);
          } catch (syncErr: any) {
            logger.debug('Velocity detail sync skipped during Velocity reconciliation', {
              orderId: order.id,
              awb,
              error: syncErr.message,
            });
          }

          if (!order.fulfillmentStatus || order.fulfillmentStatus !== 'fulfilled') {
            try {
              await shopifyService.fulfillOrderOnShopify(
                order.shopifyOrderId,
                awb,
                'Velocity',
                `https://www.velocityshipping.in/track/${encodeURIComponent(awb)}`
              );
              await prisma.order.update({
                where: { id: order.id },
                data: { fulfillmentStatus: 'fulfilled' },
              }).catch(() => undefined);
            } catch (shopErr: any) {
              logger.debug('Shopify fulfillment sync skipped during Velocity reconciliation', {
                orderId: order.id,
                error: shopErr.message,
              });
            }
          }

          omsGuruSyncService.enqueue(order.id, 'dispatch_awb', { awb, courier: 'Velocity' });
          this.clearTabCountsCache();

          const updated = await prisma.order.findUnique({
            where: { id: order.id },
            include: { shipment: true },
          });

          const source = omsGuruAwb && omsGuruAwb.toLowerCase() === awb.toLowerCase() ? 'omsguru_velocity' : 'velocity';
          return {
            found: true,
            source,
            waybillNumber: awb,
            courier: carrierName,
            order: updated,
            shipment: updated?.shipment || dbShipment,
            omsGuru: omsGuruState || undefined,
            message:
              source === 'omsguru_velocity'
                ? `Fulfillment & live tracking retrieved from OMS Guru + Velocity (AWB: ${awb})`
                : `Fulfillment & live tracking retrieved from Velocity (${carrierName}: ${awb})`,
          };
        }
      } catch (err: any) {
        logger.warn('Failed to check Velocity in fetchAndReconcileOrderFulfillment', {
          orderId,
          error: err.message,
        });
      }
    }

    // Step 2.8: Direct OMS Guru shipment_tracker fallback (when OMS Guru has an AWB not yet on Shopify)
    if (omsGuruAwb && !hasLiveLocalAwb && (!staleLocalAwb || omsGuruAwb !== staleLocalAwb)) {
      const normalizedCourier = isVelocityCourier(omsGuruCarrier, null, omsGuruAwb)
        ? 'Velocity'
        : normalizeCourierName(omsGuruCarrier, null, omsGuruAwb);
      const obs = String(omsGuruState?.observedStatus || '').toLowerCase();
      const shipmentStatus = /deliver/i.test(obs)
        ? 'DELIVERED'
        : /rto/i.test(obs)
        ? 'RTO'
        : /transit|shipped|picked|dispatched/i.test(obs)
        ? 'IN_TRANSIT'
        : 'CREATED';
      const orderStatus =
        shipmentStatus === 'DELIVERED'
          ? 'DELIVERED'
          : shipmentStatus === 'RTO'
          ? 'RTO_INITIATED'
          : shipmentStatus === 'IN_TRANSIT'
          ? 'IN_TRANSIT'
          : 'DISPATCHED';

      const omsAwbChanged = Boolean(
        order.shipment?.waybillNumber && order.shipment.waybillNumber !== omsGuruAwb
      );
      const dbShipment = await prisma.shipment.upsert({
        where: { orderId: order.id },
        update: {
          waybillNumber: omsGuruAwb,
          courier: normalizedCourier,
          status: shipmentStatus as any,
          trackingStatus: omsGuruState?.observedStatus || 'Manifested in OMS Guru',
          errorMessage: null,
          trackingUpdatedAt: new Date(),
          ...(omsAwbChanged ? { labelUrl: null, labelStoragePath: null } : {}),
        },
        create: {
          orderId: order.id,
          waybillNumber: omsGuruAwb,
          courier: normalizedCourier,
          paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
          codAmount: order.paymentMethod === 'COD' ? order.totalAmount || 0 : 0,
          declaredValue: order.totalAmount,
          status: shipmentStatus as any,
          trackingStatus: omsGuruState?.observedStatus || 'Manifested in OMS Guru',
          trackingUpdatedAt: new Date(),
        },
      });

      await prisma.order.update({
        where: { id: order.id },
        data: {
          status: orderStatus as any,
          dispatchedAt: order.dispatchedAt || new Date(),
          ...(order.supportFlag === 'MANIFEST_REVIEW' ? { supportFlag: null, hasUrgentSupport: false } : {}),
        },
      });

      await this.hydrateExternalShipmentDetails({
        orderId: order.id,
        shopifyOrderName: order.shopifyOrderName,
        waybill: omsGuruAwb,
        courierHint: normalizedCourier,
        candidateIds,
      });

      if (!order.fulfillmentStatus || order.fulfillmentStatus !== 'fulfilled') {
        try {
          const trackUrl = getTrackingUrl(normalizedCourier, omsGuruAwb);
          await shopifyService.fulfillOrderOnShopify(order.shopifyOrderId, omsGuruAwb, normalizedCourier, trackUrl);
          await prisma.order.update({
            where: { id: order.id },
            data: { fulfillmentStatus: 'fulfilled' },
          }).catch(() => undefined);
        } catch (shopErr: any) {
          logger.debug('Shopify fulfillment sync skipped during OMS Guru AWB link', {
            orderId: order.id,
            error: shopErr.message,
          });
        }
      }

      this.clearTabCountsCache();
      const updated = await prisma.order.findUnique({
        where: { id: order.id },
        include: { shipment: true },
      });
      const finalCourier = updated?.shipment?.courier || normalizedCourier;
      return {
        found: true,
        source: finalCourier === 'Velocity' ? 'omsguru_velocity' : 'omsguru',
        waybillNumber: omsGuruAwb,
        courier: finalCourier,
        order: updated,
        shipment: updated?.shipment || dbShipment,
        omsGuru: omsGuruState || undefined,
        message: `Fulfillment & tracking retrieved from OMS Guru (${finalCourier}: ${omsGuruAwb})`,
      };
    }

    // Step 3: If already has a live waybill in DB, refresh live tracking / Velocity details & ensure Shopify is synced
    if (hasLiveLocalAwb && order.shipment?.waybillNumber) {
      const hydrated = await this.hydrateExternalShipmentDetails({
        orderId: order.id,
        shopifyOrderName: order.shopifyOrderName,
        waybill: order.shipment.waybillNumber,
        courierHint: order.shipment.courier || omsGuruCarrier,
        trackingUrlHint: order.shipment.labelUrl,
        candidateIds,
      });
      if (!order.fulfillmentStatus || order.fulfillmentStatus !== 'fulfilled') {
        try {
          const pushCourier = hydrated.courier || order.shipment.courier || 'Delhivery';
          const trackUrl = getTrackingUrl(pushCourier, order.shipment.waybillNumber, order.shipment.labelUrl);
          await shopifyService.fulfillOrderOnShopify(order.shopifyOrderId, order.shipment.waybillNumber, pushCourier, trackUrl);
          await prisma.order.update({
            where: { id: order.id },
            data: { fulfillmentStatus: 'fulfilled' },
          }).catch(() => undefined);
        } catch {
          // Non-fatal if Shopify already has fulfillment or API temporarily unavailable
        }
      }
      const refreshed =
        (await prisma.order.findUnique({
          where: { id: order.id },
          include: { shipment: true },
        })) || order;
      const finalCourier = hydrated.courier || refreshed.shipment?.courier || order.shipment.courier || 'Delhivery';
      return {
        found: true,
        source: 'existing',
        waybillNumber: order.shipment.waybillNumber,
        courier: finalCourier,
        order: refreshed,
        shipment: refreshed.shipment || order.shipment,
        omsGuru: omsGuruState || undefined,
        message: `Synced live tracking details for ${order.shipment.waybillNumber} (${finalCourier})`,
      };
    }

    return {
      found: false,
      omsGuru: omsGuruState || undefined,
      message: 'No external fulfillment found on Shopify, OMS Guru, Velocity, or Delhivery ONE for this order.',
      order,
    };
  }

  /**
   * Reconcile Shopify open unfulfilled orders against local rows (especially `NEW`),
   * healing missed webhooks or tag/payment updates that should move orders to `DISPATCH_PENDING`.
   */
  async reconcileOpenNewOrdersFromShopify(): Promise<{ checked: number; updated: number }> {
    if (typeof shopifyService.fetchOpenUnfulfilledOrders !== 'function') {
      return { checked: 0, updated: 0 };
    }
    const openOrders = await shopifyService.fetchOpenUnfulfilledOrders();
    if (!openOrders.length) return { checked: 0, updated: 0 };

    const cutoff = config.shopify.syncStartDate;
    const recentOpen = openOrders.filter((o) => new Date(o.created_at) >= cutoff);
    if (!recentOpen.length) return { checked: 0, updated: 0 };

    const shopifyIds = recentOpen.map((o) => o.id.toString());
    const localOrders = await prisma.order.findMany({
      where: { shopifyOrderId: { in: shopifyIds } },
      select: {
        id: true,
        shopifyOrderId: true,
        status: true,
        tags: true,
        financialStatus: true,
        fulfillmentStatus: true,
        paymentMethod: true,
        paymentVerified: true,
        shopifyUpdatedAt: true,
      },
    });
    const byShopifyId = new Map(localOrders.map((row) => [row.shopifyOrderId, row]));

    const tagKey = (raw?: string | null) =>
      Array.from(
        new Set(
          (raw || '')
            .split(',')
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean)
        )
      )
        .sort()
        .join(',');

    let updated = 0;
    for (const shopifyOrder of recentOpen) {
      const sid = shopifyOrder.id.toString();
      const local = byShopifyId.get(sid);
      const shopifySnapshot = {
        tags: shopifyOrder.tags,
        financialStatus: shopifyOrder.financial_status,
        paymentMethod:
          typeof (shopifyService as any).detectPaymentMethod === 'function'
            ? (shopifyService as any).detectPaymentMethod(shopifyOrder)
            : local?.paymentMethod,
        paymentVerified: local?.paymentVerified,
      };
      const approvedInShopify = isApprovedForDispatch(shopifySnapshot as any);
      const cancelledInShopify =
        Boolean((shopifyOrder as any).cancelled_at) ||
        ['voided', 'refunded'].includes((shopifyOrder.financial_status || '').toLowerCase()) ||
        isHighRtoCancel({ tags: shopifyOrder.tags });
      const localNeedsPromotion =
        Boolean(local) && local!.status === 'NEW' && (approvedInShopify || cancelledInShopify);
      const tagsChanged = tagKey(local?.tags) !== tagKey(shopifyOrder.tags);
      const statusChanged =
        (local?.financialStatus || '') !== (shopifyOrder.financial_status || '') ||
        (local?.fulfillmentStatus || '') !== (shopifyOrder.fulfillment_status || '');
      const updatedOnShopify = Boolean(
        shopifyOrder.updated_at &&
          (!local?.shopifyUpdatedAt || new Date(shopifyOrder.updated_at) > new Date(local.shopifyUpdatedAt))
      );

      if (local && !localNeedsPromotion && !tagsChanged && !statusChanged && !updatedOnShopify) {
        continue;
      }

      try {
        await shopifyService.syncOrderToDb(shopifyOrder);
        if (local?.status === 'NEW' && approvedInShopify) {
          omsGuruSyncService.enqueue(local.id, 'ready_to_dispatch');
        }
        updated++;
      } catch (err: any) {
        logger.warn('Failed to reconcile open Shopify order', {
          shopifyOrderId: sid,
          orderName: shopifyOrder.name,
          error: err?.message,
        });
      }
    }

    if (updated > 0) {
      this.clearTabCountsCache();
    }
    return { checked: recentOpen.length, updated };
  }

  private isEligibleForDispatchThis(order: {
    tags?: string | null;
    status?: string | null;
    paymentMethod?: string | null;
    paymentGateway?: string | null;
    financialStatus?: string | null;
    paymentVerified?: boolean | null;
    fulfillmentStatus?: string | null;
    shipment?: { waybillNumber?: string | null; status?: string | null } | null;
    returns?: Array<{ status?: string | null; returnStatus?: string | null; isExchange?: boolean | null }> | null;
  }): boolean {
    const hasLiveAwb =
      Boolean(order.shipment?.waybillNumber) &&
      !['ERROR', 'CANCELLED'].includes(order.shipment?.status || '');

    return (
      (order.status === 'DISPATCH_PENDING' || order.status === 'NEW') &&
      !hasLiveAwb &&
      order.fulfillmentStatus !== 'fulfilled' &&
      !isHighRtoCancel(order) &&
      classifyOrderTab(order as any) === 'dispatch'
    );
  }

  /**
   * Ensure a single order entering/sitting under Ready to Dispatch carries the `#DISPATCH_THIS` tag
   * in Postgres and on Shopify (idempotent; skips cancelled, already-shipped, and synthetic exchange IDs).
   */
  async ensureDispatchThisTag(order: {
    id: number;
    shopifyOrderId?: string | null;
    shopifyOrderName?: string | null;
    tags?: string | null;
    status?: string | null;
    paymentMethod?: string | null;
    paymentGateway?: string | null;
    financialStatus?: string | null;
    fulfillmentStatus?: string | null;
    shipment?: { waybillNumber?: string | null; status?: string | null } | null;
    returns?: Array<{ status?: string | null; returnStatus?: string | null; isExchange?: boolean | null }> | null;
  }): Promise<{ updated: boolean; shopifySynced: boolean; tags: string | null }> {
    if (!this.isEligibleForDispatchThis(order)) {
      return { updated: false, shopifySynced: false, tags: order.tags ?? null };
    }

    const shopifyId = String(order.shopifyOrderId || '').trim();
    const shouldPushShopify = Boolean(
      shopifyId && !/^EX[-_]/i.test(shopifyId) && typeof shopifyService.addOrderTags === 'function'
    );
    let shopifySynced = false;

    if (shouldPushShopify) {
      try {
        const res = await shopifyService.addOrderTags(shopifyId, [DISPATCH_THIS_TAG]);
        shopifySynced = Boolean(res?.success);
      } catch (err: any) {
        logger.warn('Shopify #DISPATCH_THIS push failed; leaving DB untagged for retry', {
          orderId: order.id,
          orderName: order.shopifyOrderName,
          error: err.message,
        });
        return { updated: false, shopifySynced: false, tags: order.tags ?? null };
      }

      if (!shopifySynced) {
        logger.warn('Shopify #DISPATCH_THIS push returned failure; leaving DB untagged for retry', {
          orderId: order.id,
          orderName: order.shopifyOrderName,
        });
        return { updated: false, shopifySynced: false, tags: order.tags ?? null };
      }
    }

    // Re-read current order state after the awaited Shopify call so concurrent tag edits or dispatch/cancel transitions are respected.
    let latestRow: Record<string, any> | null | undefined;
    try {
      latestRow = await Promise.resolve(
        prisma.order.findUnique({
          where: { id: order.id },
          include: { shipment: true, returns: true },
        })
      );
    } catch (readErr: any) {
      logger.warn('Failed to re-read order state after Shopify #DISPATCH_THIS push; deferring DB update', {
        orderId: order.id,
        orderName: order.shopifyOrderName,
        error: readErr?.message,
      });
      return { updated: false, shopifySynced, tags: order.tags ?? null };
    }
    if (latestRow === null) {
      return { updated: false, shopifySynced, tags: order.tags ?? null };
    }
    const freshOrder = latestRow !== undefined ? { ...order, ...latestRow } : order;
    const needsDispatchTag = !hasDispatchThisTag(freshOrder.tags);
    const needsStatusPromote = freshOrder.status === 'NEW';
    if (!this.isEligibleForDispatchThis(freshOrder) || (!needsDispatchTag && !needsStatusPromote)) {
      return { updated: false, shopifySynced, tags: freshOrder.tags ?? null };
    }
    const updatedTags = needsDispatchTag
      ? appendOrderTagString(freshOrder.tags, DISPATCH_THIS_TAG)
      : (freshOrder.tags ?? null);

    await prisma.order.update({
      where: { id: order.id },
      data: {
        ...(needsDispatchTag ? { tags: updatedTags } : {}),
        ...(needsStatusPromote ? { status: 'DISPATCH_PENDING' } : {}),
      },
    });

    if (needsStatusPromote) {
      omsGuruSyncService.enqueue(order.id, 'ready_to_dispatch');
    }

    logger.info('Added #DISPATCH_THIS tag to Ready to Dispatch order', {
      orderId: order.id,
      orderName: order.shopifyOrderName,
      shopifySynced,
      promotedFromNew: needsStatusPromote,
    });
    return { updated: true, shopifySynced, tags: updatedTags };
  }

  /**
   * Backfill `#DISPATCH_THIS` onto existing Ready to Dispatch (`DISPATCH_PENDING`) orders
   * using bounded cursor pagination so ineligible rows cannot starve newer orders or load unbounded tables.
   */
  async backfillDispatchThisTags(
    limit: number = 250,
    options?: { reconcileShopify?: boolean }
  ): Promise<{
    scanned: number;
    updated: number;
    shopifySynced: number;
  }> {
    const reconcileShopify = Boolean(options?.reconcileShopify);
    const pageSize = Math.min(Math.max(limit * 2, 100), 250);
    let lastId: number | undefined;
    let scanned = 0;
    let updated = 0;
    let shopifySynced = 0;
    let attempted = 0;
    const taggedToReconcile: any[] = [];

    const processOrder = async (order: any) => {
      attempted++;
      try {
        const res = await this.ensureDispatchThisTag(order);
        if (res.updated) updated++;
        if (res.shopifySynced) shopifySynced++;
      } catch (err: any) {
        logger.warn('Failed to apply #DISPATCH_THIS tag during backfill', {
          orderId: order.id,
          orderName: order.shopifyOrderName,
          error: err.message,
        });
      }
    };

    while (attempted < limit) {
      const batch = await prisma.order.findMany({
        where: {
          status: { in: ['DISPATCH_PENDING', 'NEW'] },
          OR: [{ fulfillmentStatus: null }, { fulfillmentStatus: { not: 'fulfilled' } }],
          AND: [
            {
              OR: [
                { shipment: null },
                { shipment: { waybillNumber: null } },
                { shipment: { status: { in: ['ERROR', 'CANCELLED'] } } },
              ],
            },
            ...(lastId ? [{ id: { gt: lastId } }] : []),
          ],
        },
        include: { shipment: true, returns: true },
        orderBy: { id: 'asc' },
        take: pageSize,
      });

      if (!batch.length) break;
      scanned += batch.length;
      lastId = batch[batch.length - 1].id;

      for (const order of batch) {
        if (attempted >= limit) break;
        if (classifyOrderTab(order as any) !== 'dispatch') continue;
        if (hasDispatchThisTag(order.tags) && order.status !== 'NEW') {
          if (reconcileShopify && taggedToReconcile.length < limit) {
            taggedToReconcile.push(order);
          }
          continue;
        }
        await processOrder(order);
      }

      if (batch.length < pageSize) break;
    }

    // Reconcile DB-tagged rows only with remaining budget so untagged orders are never starved.
    if (reconcileShopify && attempted < limit) {
      for (const order of taggedToReconcile) {
        if (attempted >= limit) break;
        await processOrder(order);
      }
    }

    if (updated > 0) {
      this.clearTabCountsCache();
    }
    return { scanned, updated, shopifySynced };
  }

  /**
   * Dispatch an order: push it to Delhivery to generate AWB.
   * Can be called manually or automatically for all DISPATCH_PENDING orders.
   */
  async dispatchOrder(
    orderId: number,
    actor?: AccountTrailActor,
    preferredCourier?: CourierChoice | 'auto',
    options?: { velocityCarrierId?: string }
  ): Promise<{ waybillNumber: string; courier?: string }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true, returns: true },
    });

    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }

    if (order.supportFlag === 'MANIFEST_REVIEW') {
      const isVel = preferredCourier === 'Velocity' || Boolean(options?.velocityCarrierId);
      if (isVel) {
        await prisma.order.update({
          where: { id: order.id },
          data: { supportFlag: null, hasUrgentSupport: false },
        });
        order.supportFlag = null;
        order.hasUrgentSupport = false;
      } else {
        throw new Error('Previous manifest requires review in Delhivery ONE before dispatching again. Review the order, or switch courier to Velocity.');
      }
    }
    if (order.status !== 'NEW' && order.status !== 'DISPATCH_PENDING') {
      throw new Error(`Order ${order.shopifyOrderName} is not in dispatchable state (current: ${order.status})`);
    }

    if (isHighRtoCancel(order)) {
      throw new Error(
        `Order ${order.shopifyOrderName} is COD_CANCELLED / High RTO and was cancelled before dispatch`
      );
    }

    // Every dispatch path (single, bulk, sync auto-dispatch) goes through here,
    // so the approval rule is enforced once on the server: prepaid manually
    // confirmed (#CONFIRMED), or COD approved (COD_CONFIRMED / Low RTO / #CONFIRMED).
    if (!isApprovedForDispatch(order)) {
      if (isPrepaidOrder(order)) {
        throw new Error(
          `Order ${order.shopifyOrderName} is unconfirmed Prepaid. Confirm the order (#CONFIRMED) before dispatching it.`
        );
      }
      throw new Error(
        `Order ${order.shopifyOrderName} is unconfirmed COD. Confirm COD before dispatching it.`
      );
    }

    if (order.shopifyCreatedAt && new Date(order.shopifyCreatedAt) < config.shopify.syncStartDate) {
      throw new Error(
        `Order ${order.shopifyOrderName} was created before the ${config.shopify.syncStartDate.toISOString().slice(0, 10)} cutoff and is never dispatched by the OMS`
      );
    }

    // Shopify already marks this order fulfilled, so a shipping manifest here
    // would ship goods that are already out (or were never meant to be). This
    // catches both historic imports and orders fulfilled through another path.
    if (order.fulfillmentStatus === 'fulfilled') {
      throw new Error(
        `Order ${order.shopifyOrderName} is already fulfilled on Shopify and cannot be dispatched again`
      );
    }

    // A live AWB means courier already has this parcel. Manifesting again
    // would create a second shipment and overwrite the first AWB. Rejected
    // manifests (ERROR) and cancelled shipments may be dispatched again.
    const existing = (order as any).shipment;
    if (existing?.waybillNumber && !['ERROR', 'CANCELLED'].includes(existing.status)) {
      const courierName = (existing.courier && isVelocityCourier(existing.courier)) ? 'Velocity' : 'Delhivery';
      throw new Error(
        `Order ${order.shopifyOrderName} already has ${courierName} AWB ${existing.waybillNumber}`
      );
    }

    // Claim the order for this dispatch. Only one caller can win the
    // conditional update; the others fail fast instead of booking a second AWB.
    const claimedAt = new Date();
    const claim = await prisma.order.updateMany({
      where: {
        id: order.id,
        status: { in: ['NEW', 'DISPATCH_PENDING'] },
        OR: [
          { dispatchLockedAt: null },
          { dispatchLockedAt: { lt: new Date(claimedAt.getTime() - DISPATCH_LOCK_TTL_MS) } },
        ],
      },
      data: { dispatchLockedAt: claimedAt },
    });
    if (claim.count === 0) {
      throw new Error(`Order ${order.shopifyOrderName} is already being dispatched`);
    }

    try {
      return await this.dispatchClaimedOrder(order, actor, preferredCourier, options);
    } catch (dispatchErr: any) {
      await recordAccountTrailEvent({
        orderId: order.id,
        eventType: 'SHIPMENT_FAILED',
        actorType: actor ? 'USER' : 'SYSTEM',
        actor,
        source: (preferredCourier === 'Velocity' || Boolean(options?.velocityCarrierId) || /velocity/i.test(dispatchErr.message)) ? 'VELOCITY_DISPATCH' : 'OMS_DISPATCH',
        status: 'FAILED',
        note: `Dispatch failed: ${dispatchErr.message}`,
      }).catch(() => {});
      throw dispatchErr;
    } finally {
      await prisma.order
        .updateMany({ where: { id: order.id, dispatchLockedAt: claimedAt }, data: { dispatchLockedAt: null } })
        .catch((releaseErr: any) =>
          logger.warn('Could not release dispatch claim', { orderId: order.id, error: releaseErr.message })
        );
    }
  }

  /** The manifest itself. Only called by dispatchOrder while it holds the claim. */
  private async dispatchClaimedOrder(
    order: Order,
    actor?: AccountTrailActor,
    preferredCourier?: CourierChoice | 'auto',
    options?: { velocityCarrierId?: string }
  ): Promise<{ waybillNumber: string; courier?: string }> {
    const orderId = order.id;

    // Verify payment before dispatch (prepaid orders must be paid, COD is always OK)
    const paymentCheck = await paymentService.isReadyForDispatch(order);
    if (!paymentCheck.ready) {
      throw new Error(
        `Cannot dispatch order ${order.shopifyOrderName}: ${paymentCheck.reason || 'Payment not verified'}`
      );
    }

    // Refresh order after payment verification may have updated it
    const verifiedOrder = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!verifiedOrder) {
      throw new Error(`Order not found after verification: ${orderId}`);
    }
    // A Shopify cancel can land while payment is being verified.
    if (verifiedOrder.status !== 'NEW' && verifiedOrder.status !== 'DISPATCH_PENDING') {
      throw new Error(
        `Order ${verifiedOrder.shopifyOrderName} changed to ${verifiedOrder.status} before dispatch; not manifested`
      );
    }

    // Resolve carrier routing (Delhivery vs Velocity based on priority and availability)
    const { courier: chosenCourier, reason: routingReason } = await shippingRouterService.resolveCarrierForOrder(
      verifiedOrder,
      preferredCourier
    );

    // Pre-dispatch guard across Shopify, OMS Guru, Velocity API, and Delhivery ONE so orders
    // already processed externally are adopted & synced rather than double-booked.
    const cancelledLocalAwb =
      ['CANCELLED', 'ERROR'].includes(verifiedOrder.shipment?.status || '') && verifiedOrder.shipment?.waybillNumber
        ? String(verifiedOrder.shipment.waybillNumber).trim()
        : null;
    const candidateRefIds = Array.from(
      new Set(
        [
          verifiedOrder.shopifyOrderId,
          verifiedOrder.shopifyOrderName,
          verifiedOrder.shopifyOrderName.replace(/^#/, ''),
          verifiedOrder.shopifyOrderNumber ? String(verifiedOrder.shopifyOrderNumber) : '',
        ].filter(Boolean)
      )
    );

    let existingShipmentResult: any = null;
    let externalFoundAwb = false;
    let externalDetectedAwb: string | null = null;
    let preDispatchGuruAwb: string | null = null;
    if (omsGuruSyncService.isEnabled()) {
      try {
        const guruPre = await omsGuruSyncService.syncOrder(verifiedOrder.id, 'manual_retry');
        const tr = guruPre?.shipmentTracker ? String(guruPre.shipmentTracker).trim() : '';
        if (tr && tr !== cancelledLocalAwb) {
          preDispatchGuruAwb = tr;
          externalDetectedAwb = tr;
          externalFoundAwb = true;
        }
        if (guruPre?.lastId) candidateRefIds.push(String(guruPre.lastId));
        if (Array.isArray(guruPre?.channelSubOrderIds)) {
          candidateRefIds.push(...guruPre.channelSubOrderIds.map((s) => String(s)).filter(Boolean));
        }
      } catch {
        // Non-fatal OMS Guru pre-dispatch probe
      }
    }

    if (!externalFoundAwb && typeof (shopifyService as any).fetchOrder === 'function') {
      try {
        const shopOrder = await shopifyService.fetchOrder(verifiedOrder.shopifyOrderId);
        const activeF = ((shopOrder as any)?.fulfillments || []).filter((f: any) => f.status !== 'cancelled');
        const latestF = activeF[activeF.length - 1];
        const fAwb = String(latestF?.tracking_number || latestF?.tracking_numbers?.[0] || '').trim();
        if (fAwb && fAwb !== cancelledLocalAwb) {
          externalDetectedAwb = fAwb;
          externalFoundAwb = true;
        }
      } catch {
        // Non-fatal Shopify live fulfillment pre-dispatch probe
      }
    }

    if (!externalFoundAwb && config.velocity.apiToken) {
      if (chosenCourier === 'Velocity') {
        try {
          const velMatch = await velocityService.findExistingShipment(
            verifiedOrder.shopifyOrderId,
            verifiedOrder.shopifyOrderName
          );
          if (velMatch?.awbCode && String(velMatch.awbCode).trim() !== cancelledLocalAwb) {
            existingShipmentResult = velMatch;
          }
        } catch (err: any) {
          if (err.message && err.message.includes('temporarily unavailable')) {
            throw err;
          }
          logger.warn('Non-fatal pre-dispatch Velocity search check failed', {
            orderId: verifiedOrder.id,
            error: err.message,
          });
        }
      }
      if (!existingShipmentResult?.awbCode && typeof velocityService.findShipmentForReconciliation === 'function') {
        try {
          const velReconcile = await velocityService.findShipmentForReconciliation({
            candidateOrderIds: candidateRefIds,
            shopifyOrderName: verifiedOrder.shopifyOrderName,
            knownAwb: preDispatchGuruAwb,
          });
          if (velReconcile?.awbCode && velReconcile.awbCode.trim() !== cancelledLocalAwb) {
            externalDetectedAwb = velReconcile.awbCode.trim();
            externalFoundAwb = true;
          }
        } catch {
          // Non-fatal Velocity pre-dispatch reconciliation probe
        }
      }
    }

    if (!externalFoundAwb && typeof (delhiveryService as any).fetchPackagesByRefIds === 'function') {
      try {
        const uniqueRefs = Array.from(new Set(candidateRefIds.map((v) => String(v || '').trim()).filter(Boolean)));
        const normalizedRefs = new Set(uniqueRefs.map((v) => v.replace(/^#/, '').toLowerCase()).filter(Boolean));
        const pkgs = await delhiveryService.fetchPackagesByRefIds(uniqueRefs);
        const activePkg = pkgs.find((pkg: any) => {
          const wb = String(pkg?.Shipment?.AWB || '').trim();
          if (!wb || wb === cancelledLocalAwb) return false;
          const instr = String(pkg?.Shipment?.Status?.Instructions || '').toLowerCase();
          if (instr.includes('seller cancelled')) return false;
          const refClean = String(pkg?.Shipment?.ReferenceNo || '').trim().replace(/^#/, '').toLowerCase();
          return (
            normalizedRefs.has(refClean) ||
            Boolean(preDispatchGuruAwb && wb.toLowerCase() === preDispatchGuruAwb.toLowerCase())
          );
        });
        if (activePkg?.Shipment?.AWB) {
          externalDetectedAwb = String(activePkg.Shipment.AWB).trim();
          externalFoundAwb = true;
        }
      } catch {
        // Non-fatal Delhivery ONE pre-dispatch probe
      }
    }

    if (externalFoundAwb) {
      const reconciled = await this.fetchAndReconcileOrderFulfillment(verifiedOrder.id);
      if (reconciled.found && reconciled.waybillNumber) {
        logger.info('Adopted existing external fulfillment before dispatch instead of double-booking', {
          orderId: verifiedOrder.id,
          source: reconciled.source,
          waybillNumber: reconciled.waybillNumber,
          courier: reconciled.courier,
        });
        return {
          waybillNumber: reconciled.waybillNumber,
          ...(reconciled.courier ? { courier: reconciled.courier } : {}),
        };
      }
      throw new Error(
        `Existing external shipment (${externalDetectedAwb || 'detected'}) exists for ${verifiedOrder.shopifyOrderName}; refusing to double-book`
      );
    }

    let waybillNumber: string;
    let labelUrl: string | null = null;
    let courierNameForShopify = chosenCourier as string;
    let courierToSave = chosenCourier as string;

    if (chosenCourier === 'Velocity') {
      if (existingShipmentResult && existingShipmentResult.awbCode) {
        waybillNumber = existingShipmentResult.awbCode;
        labelUrl = existingShipmentResult.labelUrl || null;
        courierNameForShopify = 'Velocity';
        courierToSave = 'Velocity';
        logger.info('Linked pre-existing manifested Velocity shipment under youthnic2024 before dispatch', {
          orderId: verifiedOrder.id,
          waybillNumber,
        });
      } else {
        let result: any;
        try {
          result = await velocityService.createForwardShipment(verifiedOrder, {
            carrierId: options?.velocityCarrierId,
          });
        } catch (err: any) {
          const errStr = String(err.message || '');
          if (/already exists|already taken|duplicate|external_id/i.test(errStr)) {
            const fallback = await velocityService.findExistingShipment(
              verifiedOrder.shopifyOrderId,
              verifiedOrder.shopifyOrderName
            );
            if (fallback && fallback.awbCode) {
              logger.info('Recovered Velocity shipment manifested concurrently', {
                orderId: verifiedOrder.id,
                awb: fallback.awbCode,
              });
              result = fallback;
              existingShipmentResult = fallback;
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
        waybillNumber = result.awbCode;
        labelUrl = result.labelUrl || null;
        courierNameForShopify = 'Velocity';
        courierToSave = 'Velocity';
      }
    } else {
      // Create shipment on Delhivery
      const result = await delhiveryService.createShipment(verifiedOrder, {
        itemCount: verifiedOrder.items?.length ?? 1,
      });
      waybillNumber = result.waybillNumber;

      await queueManifestForPickup(orderId, waybillNumber, actor)
        .catch((error) => logger.error('Accepted shipment could not be queued for pickup; scheduler will recover', { orderId, error: error.message }));
    }

    // Promote the order + shipment out of their pre-dispatch states so the
    // UI stops showing "Dispatch Pending". Without these updates the row
    // would stay on the yellow badge forever even though Delhivery has the
    // shipment. Pre-PR #10 round-2 finding (round-2 audit G3 was about EPOD
    // webhook gaps; this is the same class of bug for the dispatch flow).
    let initialShipmentStatus: 'CREATED' | 'IN_TRANSIT' | 'OUT_FOR_DELIVERY' | 'DELIVERED' = 'CREATED';
    let initialTrackingStatus = 'Label generated';
    if (existingShipmentResult?.status) {
      const s = String(existingShipmentResult.status).toUpperCase();
      if (s === 'DELIVERED') {
        initialShipmentStatus = 'DELIVERED';
        initialTrackingStatus = 'Delivered';
      } else if (s === 'OUT_FOR_DELIVERY' || s.includes('OUT FOR DELIVERY') || s.includes('OUT_FOR_DELIVERY')) {
        initialShipmentStatus = 'OUT_FOR_DELIVERY';
        initialTrackingStatus = 'Out for delivery';
      } else if (
        s.includes('TRANSIT') ||
        s.includes('SHIPPED') ||
        s.includes('PICKED') ||
        s.includes('NDR') ||
        s.includes('UNDELIVERED') ||
        s.includes('EXCEPTION')
      ) {
        if (s.includes('NDR') || s.includes('UNDELIVERED') || s.includes('EXCEPTION')) {
          initialShipmentStatus = 'IN_TRANSIT';
          initialTrackingStatus = 'Undelivered (NDR)';
        } else {
          initialShipmentStatus = 'IN_TRANSIT';
          initialTrackingStatus = 'In transit';
        }
      }
    }

    const shipmentData = {
      status: initialShipmentStatus,
      trackingStatus: initialTrackingStatus,
      courier: courierToSave,
      waybillNumber,
      paymentMode: verifiedOrder.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
      codAmount: verifiedOrder.paymentMethod === 'COD' ? verifiedOrder.totalAmount || 0 : 0,
      declaredValue: verifiedOrder.totalAmount || undefined,
      errorMessage: null, // Clear any prior manifest rejection error
      ...(labelUrl ? { labelUrl } : {}),
    };

    // Fetch fresh state to prevent overwriting updates from concurrent webhooks
    const currentOrder = await prisma.order.findUnique({
      where: { id: order.id },
      include: { shipment: true },
    });

    const isAdvancedShipment = ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(currentOrder?.shipment?.status || '');
    const isAdvancedOrder = ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(currentOrder?.status || '');
    const isManifestReview = currentOrder?.supportFlag === 'MANIFEST_REVIEW';
    const dispatchAwbChanged = Boolean(
      currentOrder?.shipment?.waybillNumber && currentOrder.shipment.waybillNumber !== waybillNumber
    );

    const [, promoted] = await prisma.$transaction([
      prisma.shipment.upsert({
        where: { orderId: order.id },
        update: {
          ...shipmentData,
          ...(dispatchAwbChanged ? { labelStoragePath: null } : {}),
          ...(isAdvancedShipment
            ? { status: currentOrder!.shipment!.status, trackingStatus: currentOrder!.shipment!.trackingStatus }
            : {}),
        },
        create: {
          orderId: order.id,
          ...shipmentData,
        },
      }),
      // Conditional: a Shopify cancel that landed during the manifest call
      // must not be overwritten back to DISPATCHED. Concurrently advanced states
      // (IN_TRANSIT, OUT_FOR_DELIVERY, DELIVERED) are preserved.
      prisma.order.updateMany({
        where: { id: order.id, status: { in: ['NEW', 'DISPATCH_PENDING', 'DISPATCHED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'] } },
        data: {
          status: isAdvancedOrder ? currentOrder!.status : (initialShipmentStatus !== 'CREATED' ? initialShipmentStatus : 'DISPATCHED'),
          dispatchedAt: currentOrder?.dispatchedAt || new Date(),
          ...(isManifestReview ? { supportFlag: null, hasUrgentSupport: false } : {}),
        },
      }),
    ]);

    if (promoted?.count === 0) {
      const shipment = await prisma.shipment.findUnique({ where: { orderId: order.id } });
      const outcome = await this.cancelLiveShipment({
        id: order.id,
        shopifyOrderName: order.shopifyOrderName,
        shipment: shipment
          ? { id: shipment.id, waybillNumber: shipment.waybillNumber, status: shipment.status }
          : null,
      });
      throw new Error(
        `Order ${order.shopifyOrderName} was cancelled while it was being dispatched. AWB ${waybillNumber} ${outcome === 'cancelled' ? `was cancelled at ${chosenCourier}` : `could NOT be cancelled at ${chosenCourier}; cancel it in ${chosenCourier} One`}.`
      );
    }

    await syncExchangeForwardAwbForReplacement(order, waybillNumber).catch(() => undefined);

    await recordAccountTrailEvent({
      orderId, eventType: 'SHIPMENT_MANIFESTED', actorType: actor ? 'USER' : 'SYSTEM', actor,
      source: chosenCourier === 'Velocity' ? 'VELOCITY_DISPATCH' : 'OMS_DISPATCH', status: 'COMPLETED', externalReference: waybillNumber,
      note: `${chosenCourier} accepted the manifest (${routingReason}). Label generated; parcel is Ready to Ship and awaiting pickup.`,
    }).catch((error) => logger.warn('Manifest audit failed', { orderId, error: error.message }));

    // Sync fulfillment and tracking number directly to Shopify order
    try {
      await shopifyService.fulfillOrderOnShopify(
        verifiedOrder.shopifyOrderId,
        waybillNumber,
        courierNameForShopify,
        chosenCourier === 'Velocity' || isVelocityCourier(courierNameForShopify, null, waybillNumber) ? `https://www.velocityshipping.in/track/${waybillNumber}` : undefined
      );
    } catch (shopifyErr: any) {
      logger.warn('Could not sync fulfillment to Shopify (non-critical)', { error: shopifyErr.message });
    }

    // Send "order shipped" WhatsApp notification
    await notificationEngine.notifyOrderShipped(
      verifiedOrder,
      waybillNumber,
      chosenCourier === 'Velocity' ? 'Velocity' : 'Delhivery Express'
    );

    // Record sync log
await prisma.syncLog.create({
      data: {
        orderId: order.id,
        syncType: 'SHIPMENT_CREATE',
        status: 'SUCCESS',
        message: `Shipment created with waybill ${waybillNumber} via ${chosenCourier}`,
      },
    });

    // Mirror Ready To Ship + AWB into OMS Guru (read-back / blocked-write audit).
    omsGuruSyncService.enqueue(order.id, 'dispatch_awb', {
      awb: waybillNumber,
      courier: courierToSave,
    });

    // Store official carrier PDF label against the order in Firebase Storage immediately.
    import('../../routes/api-helpers')
      .then(({ cacheOrderLabelPdf }) =>
        cacheOrderLabelPdf({
          orderId: order.id,
          waybill: waybillNumber,
          labelUrl,
          courier: courierToSave,
          orderName: verifiedOrder.shopifyOrderName,
        })
      )
      .catch(() => undefined);

    return {
      waybillNumber,
      ...(chosenCourier === 'Velocity' ? { courier: 'Velocity' } : {}),
    };
  }

  /**
   * Auto-dispatch all orders that are in NEW status.
   * Called by the scheduler.
   */
  async autoDispatchPendingOrders(): Promise<number> {
    const pendingOrders = await prisma.order.findMany({
      where: {
        status: { in: ['NEW', 'DISPATCH_PENDING'] },
        OR: [{ shipment: null }, { shipment: { waybillNumber: null } }],
      },
      include: { shipment: true },
    });

    // Prioritize: Prepaid orders ALWAYS processed first (FIFO), followed by COD orders (FIFO)
    const prioritizedPending = prioritizeOrdersForDispatch(pendingOrders);

    let dispatchedCount = 0;
    let skippedFulfilled = 0;
    for (const order of prioritizedPending) {
      if (order.supportFlag === 'MANIFEST_REVIEW') continue;
      // Skip if shipment already exists
      if (order.shipment?.waybillNumber) {
        logger.info('Order already has a shipment, skipping', { orderId: order.id });
        continue;
      }

      // New Order stays untouched until someone approves COD (COD_CONFIRMED /
      // Low RTO) or the order is prepaid. High RTO / COD_CANCELLED never ships.
      if (!isApprovedForDispatch(order)) {
        continue;
      }

      // Shopify already shows this order as fulfilled (shipped elsewhere or
      // manually). It must not get a second Delhivery shipment. The historical
      // import pulls such orders in as NEW; they stay NEW but are never
      // dispatched.
      if (order.fulfillmentStatus === 'fulfilled') {
        skippedFulfilled++;
        continue;
      }

      // Only auto-dispatch recent orders (created within the last 48 hours).
      // Older backfilled orders imported from June/July/August are kept for records,
      // reports, and manual fulfillment.
      const orderAgeHours = (Date.now() - new Date(order.shopifyCreatedAt).getTime()) / (1000 * 60 * 60);
      if (orderAgeHours > 48) {
        continue;
      }

      try {
        await this.dispatchOrder(order.id);
        dispatchedCount++;
      } catch (error: any) {
        logger.error('Auto-dispatch failed for order', {
          orderId: order.id,
          orderName: order.shopifyOrderName,
          error: error.message,
        });

        await prisma.syncLog.create({
          data: {
            orderId: order.id,
            syncType: 'SHIPMENT_CREATE',
            status: 'FAILED',
            message: `Auto-dispatch failed for ${order.shopifyOrderName}`,
            errorMessage: error.message,
          },
        });
      }
    }

    if (skippedFulfilled > 0) {
      logger.info('Auto-dispatch skipped already-fulfilled orders', {
        skippedFulfilled,
        totalPending: pendingOrders.length,
      });
    }

    logger.info('Auto-dispatch complete', { dispatchedCount, totalPending: pendingOrders.length });
    return dispatchedCount;
  }

  /**
   * Handle order cancelled webhook from Shopify.
   */
  async handleOrderCancelled(shopifyOrderId: string): Promise<void> {
    const order = await prisma.order.findUnique({
      where: { shopifyOrderId: shopifyOrderId },
      include: { shipment: true },
    });

    if (!order) {
      logger.warn('Cancelled order not found in DB', { shopifyOrderId });
      return;
    }

    const delhiveryCancel = await this.cancelLiveShipment(order);

    await prisma.order.update({
      where: { id: order.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: order.cancelledAt || new Date(),
        ...(delhiveryCancel === 'refused'
          ? {
              hasUrgentSupport: true,
              supportFlag: isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber)
                ? 'VELOCITY_CANCEL_FAILED'
                : 'DELHIVERY_CANCEL_FAILED',
            }
          : {}),
      },
    });

    logger.info('Order cancelled', {
      shopifyOrderId,
      orderName: order.shopifyOrderName,
      delhiveryCancel,
    });
  }

  /**
   * Cancel the order's Delhivery shipment if it is still live.
   *
   * Delhivery accepts a forward cancel while the parcel is Manifested, In
   * Transit or Pending (after pickup it comes back as RTO). The shipment is
   * marked CANCELLED only when Delhivery accepts; a refusal keeps it active so
   * tracking keeps polling it, and records why.
   */
  async cancelLiveShipment(order: {
    id: number;
    shopifyOrderName: string;
    shipment?: { id: number; waybillNumber: string | null; status: string } | null;
  }): Promise<'none' | 'cancelled' | 'refused'> {
    const shipment = order.shipment;
    const live =
      shipment?.waybillNumber &&
      !['CANCELLED', 'ERROR', 'DELIVERED', 'RTO', 'RTO_DELIVERED'].includes(shipment.status);
    if (!shipment || !live) return 'none';

    let shipCourier = (shipment as any)?.courier;
    let shipLabelUrl = (shipment as any)?.labelUrl;
    if (shipCourier === undefined && shipment.id) {
      const full = await prisma.shipment.findUnique({
        where: { id: shipment.id },
        select: { courier: true, labelUrl: true },
      });
      shipCourier = full?.courier;
      shipLabelUrl = full?.labelUrl;
    }
    const isVelocity = isVelocityCourier(shipCourier, shipLabelUrl, shipment.waybillNumber);
    let accepted = false;

    if (isVelocity) {
      const cancelRes = await velocityService.cancelShipment(shipment.waybillNumber!);
      accepted = cancelRes.success;
    } else {
      accepted = await delhiveryService.cancelShipment(shipment.waybillNumber!);
    }

    const carrierName = isVelocity ? 'Velocity' : 'Delhivery';
    if (accepted) {
      await prisma.shipment.update({
        where: { id: shipment.id },
        data: { status: 'CANCELLED', trackingStatus: 'Cancelled by seller' },
      });
      return 'cancelled';
    }

    const message = `${carrierName} did not accept the cancel for AWB ${shipment.waybillNumber}. The parcel may still move; cancel it in ${carrierName} portal.`;
    await prisma.shipment.update({
      where: { id: shipment.id },
      data: { errorMessage: message },
    });
    await prisma.syncLog.create({
      data: {
        orderId: order.id,
        syncType: 'SHIPMENT_CREATE',
        status: 'FAILED',
        message: `Cancel ${order.shopifyOrderName}: ${carrierName} refused`,
        errorMessage: message,
      },
    });
    logger.warn(`${carrierName} refused shipment cancel`, {
      orderId: order.id,
      waybill: shipment.waybillNumber,
    });
    return 'refused';
  }

  /**
   * Get all orders with optional filters and search.
   * Supports filtering by status, paymentGateway, paymentMethod, paymentVerified, search query, and pagination.
   */
  async getOrders(
    optionsOrStatus?: string | {
      status?: string;
      statuses?: string[];
      tab?: string;
      hasWaybill?: boolean;
      gateway?: string;
      paymentMethod?: string;
      paymentVerified?: boolean;
      search?: string;
      filter?: string;
      limit?: number;
      offset?: number;
    }
  ): Promise<Order[]> {
    let status: string | undefined;
    let statuses: string[] | undefined;
    let tab: string | undefined;
    let hasWaybill: boolean | undefined;
    let gateway: string | undefined;
    let paymentMethod: string | undefined;
    let paymentVerified: boolean | undefined;
    let search: string | undefined;
    let filter: string | undefined;
    let limit: number | undefined;
    let offset: number | undefined;

    if (typeof optionsOrStatus === 'string') {
      status = optionsOrStatus;
    } else if (optionsOrStatus && typeof optionsOrStatus === 'object') {
      status = optionsOrStatus.status;
      statuses = optionsOrStatus.statuses;
      tab = optionsOrStatus.tab;
      // Tab queues are applied after load via classifyOrderTab (tags + live
      // Delhivery scan). An explicit hasWaybill filter is still honored.
      hasWaybill = optionsOrStatus.hasWaybill;
      gateway = optionsOrStatus.gateway;
      paymentMethod = optionsOrStatus.paymentMethod;
      paymentVerified = optionsOrStatus.paymentVerified;
      search = optionsOrStatus.search?.trim();
      filter = optionsOrStatus.filter;
      limit = optionsOrStatus.limit;
      offset = optionsOrStatus.offset;
    }

    const where: any = {};
    const andConditions: any[] = [];

    if (filter === 'DELAYED_DISPATCH') {
      // Superset only: dispatchSla decides after mapping (label printed but not picked up is still late).
      andConditions.push({
        shopifyCreatedAt: { lte: new Date(Date.now() - DISPATCH_SLA_HOURS.PREPAID * 3600 * 1000) },
        status: { notIn: [...DISPATCH_SLA_CLOSED_STATUSES] },
      });
    } else if (filter === 'NDR') {
      andConditions.push({
        status: {
          notIn: [
            'DELIVERED',
            'RTO_INITIATED',
            'RTO_DELIVERED',
            'CANCELLED',
            'REFUNDED',
            'RETURN_REQUESTED',
            'EXCHANGE_REQUESTED',
            'RETURN_DISPATCHED',
            'RETURN_RECEIVED',
          ],
        },
      });
      andConditions.push({
        OR: [
          { status: 'FAILED_DELIVERY' },
          {
            shipment: {
              AND: [
                { status: { notIn: ['DELIVERED', 'RTO', 'RTO_DELIVERED', 'CANCELLED', 'ERROR'] } },
                {
                  OR: [
                    { status: 'FAILED' },
                    { trackingStatus: { contains: 'fail', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'attempt', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'undeliver', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'ndr', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'attention', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'customer', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'unavailable', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'refus', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'reject', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'reschedul', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'locked', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'reachable', mode: 'insensitive' } },
                    { trackingStatus: { contains: 'address', mode: 'insensitive' } },
                  ],
                },
              ],
            },
          },
        ],
      });
    } else if (filter === 'PREPAID_DISPATCH') {
      andConditions.push({ status: { in: ['NEW', 'DISPATCH_PENDING'] } });
      andConditions.push({ paymentMethod: { not: 'COD' } });
    }

    // A named tab is classified in memory so Delhivery tracking and Shopify
    // tags can move an order between queues without a status rewrite.
    const tabKey = tab?.toLowerCase();
    const classifyTab = isOperationalTab(tabKey) ? tabKey : undefined;
    const explicitStatuses = statuses?.length ? statuses : undefined;
    if (explicitStatuses?.length) {
      where.status = { in: explicitStatuses };
    } else if (status) {
      where.status = status;
    }

    // AWB segregation: dispatch tab = shipment missing/waybill null (needs Dispatch
    // click); ready tab = waybill assigned (label generated, awaiting pickup).
    if (hasWaybill === true) {
      andConditions.push({ shipment: { waybillNumber: { not: null } } });
    } else if (hasWaybill === false) {
      andConditions.push({
        OR: [{ shipment: null }, { shipment: { waybillNumber: null } }],
      });
    }

    if (gateway) {
      if (gateway.toLowerCase() === 'cod') {
        where.paymentMethod = 'COD';
      } else {
        where.paymentGateway = { contains: gateway, mode: 'insensitive' };
      }
    }

    if (paymentMethod) {
      where.paymentMethod = paymentMethod;
    }

    if (paymentVerified !== undefined) {
      where.paymentVerified = paymentVerified;
    }

    if (search) {
      andConditions.push({
        OR: [
          { shopifyOrderName: { contains: search, mode: 'insensitive' } },
          { customerName: { contains: search, mode: 'insensitive' } },
          { customerPhone: { contains: search } },
          { customerEmail: { contains: search, mode: 'insensitive' } },
          { customerCity: { contains: search, mode: 'insensitive' } },
          { customerState: { contains: search, mode: 'insensitive' } },
          { customerPincode: { contains: search } },
          { salesChannel: { contains: search, mode: 'insensitive' } },
          { tags: { contains: search, mode: 'insensitive' } },
          { shipment: { waybillNumber: { contains: search, mode: 'insensitive' } } },
          { returns: { some: { OR: [{ returnWaybillNumber: { contains: search, mode: 'insensitive' } }, { exchangeForwardAwb: { contains: search, mode: 'insensitive' } }] } } },
          {
            items: {
              some: {
                OR: [
                  { sku: { contains: search, mode: 'insensitive' } },
                  { title: { contains: search, mode: 'insensitive' } },
                  { variantTitle: { contains: search, mode: 'insensitive' } },
                ],
              },
            },
          },
        ],
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const deferPagination = Boolean(
      classifyTab || filter === 'PREPAID_DISPATCH' || filter === 'DELAYED_DISPATCH' || filter === 'NDR'
    );
    const include = { items: true, shipment: true, returns: true };
    const orderBy = { shopifyCreatedAt: 'desc' as const };
    if (!deferPagination) {
      const orders = await prisma.order.findMany({ where, include, orderBy, take: limit, skip: offset });
      return orders.map((o) => this.enrichOrderMetadata(o));
    }

    // Pagination comes after classification, so a limit cannot drop an order that sits later in
    // the table. A tab queue narrows nothing in the database, so decide who is in it from a slim
    // read and load only those orders in full. The named filters are already narrow queries.
    const rows: any[] = classifyTab
      ? await this.findSlimOrders(where)
      : await prisma.order.findMany({ where, include, orderBy });
    let matches = rows.filter((row) => !classifyTab || classifyOrderTab(row) === classifyTab);
    if (filter === 'DELAYED_DISPATCH') {
      matches = matches.filter((row) => dispatchSla(row).overdue);
    } else if (filter === 'PREPAID_DISPATCH') {
      matches = matches.filter((row) => classifyOrderTab(row) === 'dispatch' && isPrepaidOrder(row));
    } else if (filter === 'NDR') {
      matches = matches.filter((row) => isActiveNdrOrder(row));
    }
    const first = offset ?? 0;
    const shown = matches.slice(first, limit !== undefined ? first + limit : undefined);
    return classifyTab ? this.loadOrders(shown.map((row) => row.id)) : shown.map((row) => this.enrichOrderMetadata(row));
  }

  /** Every matching order with only what the list rules read, newest first. */
  private findSlimOrders(where: Prisma.OrderWhereInput = {}) {
    return prisma.order.findMany({
      where,
      select: listColumns,
      orderBy: [{ shopifyCreatedAt: 'desc' }, { id: 'desc' }],
    });
  }

  /** Full, enriched orders for these ids, in the order given. */
  private async loadOrders(ids: number[]): Promise<any[]> {
    if (!ids.length) return [];
    const orders = await prisma.order.findMany({
      where: { id: { in: ids } },
      include: { items: true, shipment: true, returns: true },
    });
    const byId = new Map(orders.map((o) => [o.id, o]));
    return ids.flatMap((id) => {
      const order = byId.get(id);
      return order ? [this.enrichOrderMetadata(order)] : [];
    });
  }

  /**
   * One page of the Orders screen. Filters and summary cards are worked out here over
   * every order in the tab; only the rows on screen are sent. pageSize 0 means all.
   *
   * shortcut: every order is held in memory between writes. Past roughly 30k orders,
   * move the counts and filters into SQL.
   */
  async getOrderPage(options: OrderListFilters & { tab?: string; page?: number; pageSize?: number }) {
    const { tab, page = 1, pageSize = 50, ...filters } = options;
    const rows = await cached('order-list-rows', 30_000, async () =>
      (await this.findSlimOrders()).map((order) => ({
        ...order,
        queue: classifyOrderTab(order),
        isDispatchOverdue: dispatchSla(order).overdue,
        estimatedShippingCost: this.estimateShipping(order).totalAmount,
      }))
    );
    const inTab = tab && tab !== 'all' ? rows.filter((row) => row.queue === tab) : rows;
    const matching = inTab.filter((row) => matchesOrderFilters(row, filters));
    const lastPage = pageSize ? Math.max(1, Math.ceil(matching.length / pageSize)) : 1;
    const current = Math.min(page, lastPage);
    const shown = pageSize ? matching.slice((current - 1) * pageSize, current * pageSize) : matching;
    return {
      orders: await this.loadOrders(shown.map((row) => row.id)),
      total: matching.length,
      page: current,
      metrics: orderListMetrics(inTab),
      states: orderListStates(inTab),
    };
  }

  /**
   * Counts per operational tab. Each order is placed with classifyOrderTab so
   * the badge matches the list (Shopify tags + Delhivery live tracking).
   */
  async getOrderTabCounts(forceRefresh = false): Promise<Record<OrderTab, number> & { byStatus: Record<string, number> }> {
    return cached('tab-counts', 15_000, () => this.countOrderTabs(), forceRefresh);
  }

  private async countOrderTabs(): Promise<Record<OrderTab, number> & { byStatus: Record<string, number> }> {
    const rows = await prisma.order.findMany({
      select: {
        status: true,
        shopifyOrderId: true,
        shopifyOrderName: true,
        paymentMethod: true,
        paymentGateway: true,
        financialStatus: true,
        paymentVerified: true,
        paymentVerificationSource: true,
        tags: true,
        shipment: {
          select: {
            status: true,
            waybillNumber: true,
            trackingStatus: true,
            trackingUpdatedAt: true,
            courier: true,
            codRemitted: true,
          },
        },
        returns: { select: { returnStatus: true, isExchange: true } },
        deliveredAt: true,
        paymentReceivedAt: true,
        paymentReceivedUtr: true,
        accountsClosedAt: true,
      },
    });
    const byStatus: Record<string, number> = {};
    const counts: Record<OrderTab, number> = {
      all: rows.length,
      new: 0,
      dispatch: 0,
      ready: 0,
      transit: 0,
      delivered: 0,
      closed: 0,
      return: 0,
      cancel: 0,
    };
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] || 0) + 1;
      counts[classifyOrderTab(row)] += 1;
    }
    return { ...counts, byStatus };
  }

  /**
   * Get a single order by ID with all related data and enriched operational metadata.
   */
  async getOrder(orderId: number): Promise<any> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        shipment: { include: { trackingLogs: true, pickupBatch: true } },
        returns: { include: { items: { include: { orderItem: true } } } },
        notifications: true,
      },
    });

    if (!order) return null;

    // Load linked refund audit trail, gateway settlement refund rows, and refund email logs
    // (each guarded so unit tests with partial Prisma stubs never fail).
    let refundTrails: any[] = [];
    let gwRefunds: any[] = [];
    let gatewaySettlementOrders: any[] = [];
    let refundEmails: any[] = [];
    let packingVideos: any[] = [];
    try {
      if (typeof (prisma as any)?.accountTrailEvent?.findMany === 'function') {
        const rawTrails = await prisma.accountTrailEvent.findMany({
          where: { orderId, eventType: { in: ['REFUND_AUTOMATIC', 'REFUND_MANUAL', 'REFUND_SETTLED'] } },
          orderBy: { createdAt: 'desc' },
        });
        refundTrails = await Promise.all(rawTrails.map((ev) => presentAccountTrailEvent(ev)));
      }
      if (typeof (prisma as any)?.gatewaySettlementRefund?.findMany === 'function') {
        gwRefunds = await prisma.gatewaySettlementRefund.findMany({
          where: { orderId },
          orderBy: { createdAt: 'desc' },
        });
      }
      if (typeof (prisma as any)?.gatewaySettlementOrder?.findMany === 'function') {
        gatewaySettlementOrders = await prisma.gatewaySettlementOrder.findMany({
          where: { orderId },
          orderBy: [{ transactionDate: 'desc' }, { createdAt: 'desc' }],
          select: {
            id: true,
            transactionAmount: true,
            serviceCharge: true,
            gst: true,
            netAmount: true,
            easebuzzTrxnId: true,
            merchantTrxnId: true,
            transactionDate: true,
            bankUtr: true,
            status: true,
            batch: {
              select: {
                batchId: true,
                gateway: true,
                settlementDate: true,
                bankUtr: true,
                verificationStatus: true,
              },
            },
          },
        });
      }
      if (typeof (prisma as any)?.emailLog?.findMany === 'function') {
        refundEmails = await prisma.emailLog.findMany({
          where: { orderId, templateType: { in: ['RETURN_REFUND', 'REFUND_RRN_UPDATE'] } },
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, templateType: true, status: true, subject: true, sentAt: true, createdAt: true, metadata: true },
        });
      }
      if (typeof (prisma as any)?.packingVideo?.findMany === 'function') {
        const rawVideos = await prisma.packingVideo.findMany({
          where: { orderId },
          orderBy: [{ recordedAt: 'desc' }, { createdAt: 'desc' }],
        });
        packingVideos = rawVideos.map((v: any) => ({
          ...v,
          sizeBytes: v.sizeBytes != null ? Number(v.sizeBytes) : null,
        }));
      }
    } catch (err: any) {
      logger.debug('Optional refund enrichment lookup skipped in getOrder', { orderId, error: err?.message });
    }

    const refundSummary = resolveOrderRefundSummary({
      order,
      returns: order.returns,
      accountTrailEvents: refundTrails,
      gatewaySettlementRefunds: gwRefunds,
      refundEmailLogs: refundEmails,
    });

    const enrichedOrder = this.enrichOrderMetadata({
      ...order,
      paymentInstrument: order.paymentInstrument || refundSummary.paymentInstrument,
      refundRrn: order.refundRrn || refundSummary.refundRrn,
      refundArn: order.refundArn || refundSummary.refundArn,
      refundSource: order.refundSource || refundSummary.refundSource,
      refundGatewayStatus: order.refundGatewayStatus || refundSummary.refundGatewayStatus,
      returns: (order.returns || []).map((raw: any) => {
        // Same Cancel & Re-raise / Reschedule rules and tooltips as the Returns tab.
        const ret = { ...raw, pickupAction: pickupActionState(raw, new Date(), config.tracking.returnPickupSlaHours) };
        if (ret.isExchange || ret.returnStatus === 'CANCELLED') return ret;
        const isRetRefunded = ret.refundStatus === 'PROCESSED' || ret.returnStatus === 'REFUNDED' || Boolean(ret.shopifyRefundId);
        if (!isRetRefunded) return ret;
        return {
          ...ret,
          refundRrn: ret.refundRrn || refundSummary.refundRrn,
          refundArn: ret.refundArn || refundSummary.refundArn,
          refundSource: ret.refundSource || refundSummary.refundSource,
          refundGatewayStatus: ret.refundGatewayStatus || refundSummary.refundGatewayStatus,
          refundCreditedAt: ret.refundCreditedAt || refundSummary.refundCreditedAt,
          refundEmailSentAt: ret.refundEmailSentAt || refundSummary.emailSentAt,
        };
      }),
    });

    return {
      ...enrichedOrder,
      packingVideos,
      gatewaySettlementOrders,
      refundSummary,
    };
  }

  /**
   * Helper to attach RTO risk, dispatch SLA, and NDR flags to an order.
   */
  private estimateShipping(order: { customerPincode: string; paymentMethod: string | null; totalAmount: number }) {
    return delhiveryService.calculateRateCardMatrix({
      mode: (config.delhivery.shippingMode === 'Express' ? 'E' : 'S') as 'E' | 'S',
      chargeableWeightGrams: 500,
      originPincode: config.delhivery.seller.pincode,
      destinationPincode: order.customerPincode,
      shipmentStatus: 'Delivered',
      paymentType: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
      codAmount: order.paymentMethod === 'COD' ? order.totalAmount : 0,
    });
  }

  enrichOrderMetadata(order: any): any {
    const { paymentAuthorizationKey: _authorization, ...publicOrder } = order;
    const rate = this.estimateShipping(order);

    const hasWaybill = Boolean(order.shipment?.waybillNumber);
    // If order already has an assigned AWB or is fulfilled, clear stale MANIFEST_REVIEW
    if (publicOrder.supportFlag === 'MANIFEST_REVIEW' && (hasWaybill || order.fulfillmentStatus === 'fulfilled')) {
      publicOrder.supportFlag = null;
      publicOrder.hasUrgentSupport = false;
      prisma.order
        .update({ where: { id: order.id }, data: { supportFlag: null, hasUrgentSupport: false } })
        .catch((err: any) =>
          logger.warn('Failed to clear stale MANIFEST_REVIEW in enrichOrderMetadata', { id: order.id, err: err?.message })
        );
    }
    const operationalTab = classifyOrderTab(order);
    const sla = dispatchSla(order);

    const hasNdrException = isActiveNdrOrder(order);
    const ndrSummary = hasNdrException ? extractOrderNdrSummary(order) : { reason: null, attempts: 0 };

    const isCodBlocked = isCodRiskHold(order);
    const isCodConfirmed = orderIsCodConfirmed(order);

    let rtoRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH' = (order.rtoRiskLevel as any) || 'LOW';
    let rtoRiskLabel = 'Prepaid (Zero RTO Risk)';
    let rtoRiskReason = order.rtoRiskReason || 'Payment captured upfront via Easebuzz / PhonePe';

    if (order.paymentMethod === 'COD') {
      if (isCodBlocked) {
        rtoRiskLevel = 'HIGH';
        rtoRiskLabel = 'High RTO Risk (GoKwik COD Blocked)';
        rtoRiskReason = 'GoKwik flagged COD blocked / customer cancelled';
      } else if (isCodConfirmed) {
        rtoRiskLevel = 'LOW';
        rtoRiskLabel = 'Low RTO Risk (COD Confirmed)';
        rtoRiskReason = 'Customer verified intent via WhatsApp / GoKwik confirmation';
      } else if (order.deliverOrderCount && order.deliverOrderCount >= 2) {
        rtoRiskLevel = 'LOW';
        rtoRiskLabel = `Low RTO Risk (${order.deliverOrderCount} prior deliveries)`;
        rtoRiskReason = `Repeat trustworthy buyer (${order.deliverOrderCount} prior deliveries on GoKwik network)`;
      } else {
        rtoRiskLevel = 'MEDIUM';
        rtoRiskLabel = 'Medium Risk (Unconfirmed COD)';
        rtoRiskReason = 'Awaiting customer WhatsApp confirmation before dispatch';
      }
    }

    return {
      ...publicOrder,
      estimatedShippingCost: rate.totalAmount,
      shippingZone: rate.zone,
      shippingZoneCode: rate.zoneCode,
      isDispatchOverdue: sla.overdue,
      dispatchOverdueHours: sla.overdueHours,
      expectedDispatchAt: sla.dueAt,
      dispatchSlaHours: sla.hours,
      deliveryFailure: classifyDeliveryFailure(order),
      hasNdrException: Boolean(hasNdrException),
      ndrReason: ndrSummary.reason,
      ndrAttempts: ndrSummary.attempts,
      operationalTab,
      rtoRiskLevel,
      rtoRiskReason,
      rtoRiskLabel,
      rtoRisk: {
        level: rtoRiskLevel,
        label: rtoRiskLabel,
        reason: rtoRiskReason,
        deliverCount: order.deliverOrderCount,
        isConfirmed: isPrepaidOrder(order) ? isPrepaidConfirmed(order) : isCodConfirmed,
        isBlocked: isCodBlocked,
      },
    };
  }

  /**
   * Process Auto-Refund for RTO Delivered Orders (Scenario 2).
   * When package arrives back at warehouse:
   * - If prepaid: issues refund via Shopify to Easebuzz/PhonePe, adds tags, notifies customer.
   * - If COD: marks RTO delivered and restocks without customer refund.
   */
  async processRtoRefund(orderId: number): Promise<{ success: boolean; refundId?: string; message: string }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });

    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }

    if (order.financialStatus === 'refunded' || order.status === 'REFUNDED') {
      return { success: true, message: 'Order is already marked as refunded.' };
    }
    // A voided authorization was never captured: there is nothing to refund.
    if ((order.financialStatus || '').toLowerCase() === 'voided') {
      return { success: true, message: 'Payment was voided, nothing to refund.' };
    }

    // Exchange / replacement orders must never receive money refunds on RTO
    if (
      order.paymentMethod === 'EXCHANGE' ||
      (order.tags || '').includes('EXCHANGE') ||
      /exchange/i.test(order.shopifyNote || '') ||
      order.totalAmount <= 0 ||
      (order as any).returns?.some((r: any) => (r.isExchange || /exchange/i.test(r.returnReason || '')) && r.returnStatus !== 'CANCELLED')
    ) {
      await prisma.order.update({
        where: { id: order.id },
        data: { status: 'RTO_DELIVERED' },
      });
      return { success: true, message: 'Exchange forward order marked RTO Delivered (no customer refund required).' };
    }

    const isPrepaid = order.paymentMethod !== 'COD';
    if (!isPrepaid) {
      await prisma.order.update({
        where: { id: order.id },
        data: { status: 'RTO_DELIVERED' },
      });
      try {
        await shopifyService.updateOrderTags(order.shopifyOrderId, [
          'RTO_DELIVERED',
          'COD_RTO_RESTOCKED',
        ]);
      } catch (e: any) {
        logger.warn('Could not update tags on Shopify for COD RTO', { error: e.message });
      }
      Promise.resolve(whatsappGatewayService.notifyEktaCodRtoReceived({ order })).catch((waErr) =>
        logger.warn('Failed to dispatch Ekta WhatsApp notification for COD RTO', { error: waErr.message })
      );
      return { success: true, message: 'COD Order marked RTO Delivered and restocked (no customer refund required).' };
    }

    // A parcel the customer received is never an RTO. Late or forged carrier
    // data must not turn a delivered order into an automatic refund.
    if (order.deliveredAt || RTO_REFUND_BLOCKING_STATUSES.has(order.status)) {
      return this.holdRtoRefund(
        order,
        'RTO_REFUND_REVIEW',
        `RTO auto-refund skipped: ${order.shopifyOrderName} is ${order.status}${order.deliveredAt ? ' and was delivered' : ''}. Review it before refunding.`
      );
    }
    if ((order.financialStatus || '').toLowerCase() === 'partially_refunded') {
      return this.holdRtoRefund(
        order,
        'RTO_REFUND_REVIEW',
        `RTO auto-refund skipped: ${order.shopifyOrderName} is already partially refunded. Refund the balance by hand.`
      );
    }

    // Only Delhivery's authenticated tracking API can confirm the RTO. The
    // scan webhook is open, so its claim alone never moves money.
    const waybill = order.shipment?.waybillNumber;
    if (!waybill) {
      return this.holdRtoRefund(order, 'RTO_REFUND_REVIEW', `RTO auto-refund skipped: ${order.shopifyOrderName} has no forward AWB to verify.`);
    }
    let carrierStatus: string;
    try {
      const live = await delhiveryService.trackShipment(waybill);
      carrierStatus = delhiveryService.mapTrackingToShipmentStatus(
        live.statusType,
        live.status,
        live.pickupDone,
        live.remarks
      );
    } catch (verifyErr: any) {
      await this.holdRtoRefund(
        order,
        'RTO_REFUND_FAILED',
        `Could not confirm the RTO of ${waybill} with Delhivery: ${verifyErr.message}`
      );
      throw verifyErr;
    }
    if (carrierStatus !== 'RTO_DELIVERED') {
      return this.holdRtoRefund(
        order,
        'RTO_REFUND_REVIEW',
        `Delhivery reports ${carrierStatus} for ${waybill}, not RTO delivered. No refund issued.`
      );
    }

    await prisma.order.update({ where: { id: order.id }, data: { status: 'RTO_DELIVERED' } });

    // Prepaid Order: Call Shopify Refund API (routing to Easebuzz / GoKwik).
    // The idempotency key makes a retry after a timeout adopt the refund that
    // already went through instead of refunding twice.
    let refundResult: Awaited<ReturnType<typeof shopifyService.createRefund>>;
    try {
      refundResult = await shopifyService.createRefund(
        order.shopifyOrderId,
        order.totalAmount,
        [],
        true, // full refund
        { idempotencyKey: `oms-rto-${order.id}` }
      );
    } catch (refundErr: any) {
      await this.holdRtoRefund(
        order,
        'RTO_REFUND_FAILED',
        `Shopify refund for RTO ${order.shopifyOrderName} failed: ${refundErr.message}`
      );
      throw refundErr;
    }

    // Shopify has the refund now. Bookkeeping failures below are logged and
    // must never send this order back through the refund path.
    const refundedAmount = refundResult.amount;
    const orderExtracted = extractRefundDetailsFromShopify({
      noteAttributes: Array.isArray(order.additionalDetails) ? (order.additionalDetails as any) : undefined,
      tags: order.tags,
      paymentGateway: order.paymentGateway,
      paymentProvider: order.paymentProvider,
      paymentMethod: order.paymentMethod,
    });
    const resolvedInstrument = refundResult.paymentInstrument || order.paymentInstrument || orderExtracted.paymentInstrument || null;
    const resolvedRefundRrn = refundResult.refundRrn || order.refundRrn || orderExtracted.refundRrn || null;
    const resolvedRefundArn = refundResult.refundArn || order.refundArn || orderExtracted.refundArn || null;
    const resolvedRefundSource = refundResult.moneyMoved
      ? refundResult.refundSource ||
        formatRefundSource({
          paymentInstrument: resolvedInstrument,
          paymentProvider: order.paymentProvider || orderExtracted.paymentProvider,
          paymentGateway: order.paymentGateway,
        }) ||
        order.refundSource ||
        null
      : null;
    const resolvedRefundStage = refundResult.moneyMoved
      ? pickHigherRefundStage(order.refundGatewayStatus, refundResult.refundGatewayStatus || (resolvedRefundRrn || resolvedRefundArn ? 'CREDITED' : 'INITIATED'))
      : null;
    const processedAt = new Date();

    try {
      await prisma.order.update({
        where: { id: order.id },
        data: {
          status: 'REFUNDED',
          financialStatus: 'refunded',
          ...(resolvedInstrument ? { paymentInstrument: resolvedInstrument } : {}),
          ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
          ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
          ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
          ...(resolvedRefundStage ? { refundGatewayStatus: resolvedRefundStage } : {}),
          ...(resolvedRefundRrn || resolvedRefundArn ? { refundReferenceUpdatedAt: processedAt } : {}),
          ...(order.supportFlag?.startsWith('RTO_REFUND') ? { supportFlag: null, hasUrgentSupport: false } : {}),
        },
      });
    } catch (dbErr: any) {
      logger.error('RTO refund succeeded on Shopify but the order row was not updated', {
        orderId: order.id,
        refundId: refundResult.refundId,
        error: dbErr.message,
      });
    }

    try {
      await recordAccountTrailEvent({
        orderId: order.id,
        eventType: 'REFUND_AUTOMATIC',
        actorType: 'SYSTEM',
        actor: { name: 'OMS automation', role: 'SYSTEM' },
        source: 'RTO_AUTO_REFUND',
        status: refundResult.moneyMoved ? 'COMPLETED' : 'NO_MONEY_MOVED',
        amount: refundResult.moneyMoved ? refundedAmount : 0,
        currency: order.currency || 'INR',
        refundMode: refundResult.moneyMoved ? 'ORIGINAL_PAYMENT_METHOD' : null,
        accountUsed: refundResult.moneyMoved
          ? resolvedRefundSource || order.paymentProvider || order.paymentGateway || 'Shopify original payment method'
          : null,
        externalReference: refundResult.refundId,
        note: refundResult.moneyMoved
          ? 'Automatically refunded after Delhivery confirmed RTO delivery.'
          : 'Shopify refund record created, but no captured payment moved; review for manual payout.',
        metadata: {
          moneyMoved: refundResult.moneyMoved,
          alreadyRefunded: refundResult.alreadyRefunded,
          ...(refundResult.refundTransactionId ? { refundTransactionId: refundResult.refundTransactionId } : {}),
          ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
          ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
          ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
        },
      });
    } catch (auditError: any) {
      logger.error('RTO refund succeeded but account-trail event could not be written', {
        orderId: order.id,
        refundId: refundResult.refundId,
        error: auditError.message,
      });
    }

    // Tag on Shopify
    try {
      await shopifyService.updateOrderTags(order.shopifyOrderId, [
        'RTO_DELIVERED',
        'RTO_AUTO_REFUNDED',
        'Refund_initiated',
        'Refund_credited',
      ]);
    } catch (tagErr: any) {
      logger.warn('Failed to add refund tags to Shopify', { error: tagErr.message });
    }

    // Append refund details note on Shopify and OMS
    const rtoNote = `[Prepaid RTO Refunded - ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(processedAt)}] Undelivered parcel returned to warehouse. Auto-refunded ₹${refundedAmount.toFixed(2)} (Shopify Refund ID: ${refundResult.refundId}${resolvedRefundRrn ? ` | RRN: ${resolvedRefundRrn}` : ''}${resolvedRefundArn ? ` | ARN: ${resolvedRefundArn}` : ''}${resolvedRefundSource ? ` | Source: ${resolvedRefundSource}` : ''}). AWB: ${waybill || 'N/A'}`;
    Promise.resolve(shopifyService.appendOrderNote(order.shopifyOrderId, rtoNote)).catch((e) =>
      logger.warn('Failed to append Shopify order note for RTO refund', { error: e.message })
    );
    Promise.resolve(prisma.order.update({ where: { id: order.id }, data: { shopifyNote: rtoNote } })).catch(() => undefined);

    // Notify Ekta on WhatsApp
    Promise.resolve(
      whatsappGatewayService.notifyEktaPrepaidRtoRefund({
        order,
        refundAmount: refundedAmount,
        shopifyRefundId: refundResult.refundId,
        refundRrn: resolvedRefundRrn,
        refundArn: resolvedRefundArn,
        refundSource: resolvedRefundSource,
      })
    ).catch((waErr) =>
      logger.warn('Failed to dispatch Ekta WhatsApp notification for prepaid RTO refund', { error: waErr.message })
    );

    // Tell the customer only when money actually moved back to them (WhatsApp + Refund Receipt Email).
    if (refundResult.moneyMoved) {
      try {
        await notificationEngine.sendCustomMessage(
          order,
          `Hi ${order.customerName}, your returned package for order ${order.shopifyOrderName} has been safely received at our Surat warehouse. A refund of ₹${refundedAmount} has been processed to ${resolvedRefundSource || order.paymentProvider || order.paymentGateway || 'your original payment source'}. Refund ID: ${refundResult.refundId}${resolvedRefundRrn ? ` · RRN: ${resolvedRefundRrn}` : ''}.`
        );
      } catch (notifErr: any) {
        logger.warn('Failed to send refund WhatsApp notification', { error: notifErr.message });
      }
      try {
        await notificationEngine.notifyRefundProcessed(order, refundedAmount, undefined, {
          shopifyRefundId: refundResult.refundId,
          refundRrn: resolvedRefundRrn,
          refundArn: resolvedRefundArn,
          refundSource: resolvedRefundSource,
          refundGatewayStatus: resolvedRefundStage,
          refundProcessedAt: processedAt,
          refundContext: 'RTO',
          skipWhatsApp: true,
        });
      } catch (emailErr: any) {
        logger.warn('Failed to send RTO refund receipt email', { error: emailErr.message });
      }
    }

    // Record sync log
    await prisma.syncLog
      .create({
        data: {
          orderId: order.id,
          syncType: 'REFUND_PROCESS',
          status: 'SUCCESS',
          message: refundResult.moneyMoved
            ? `Auto-refund of ₹${refundedAmount} processed for RTO delivered order ${order.shopifyOrderName} (Refund ID: ${refundResult.refundId})`
            : `RTO ${order.shopifyOrderName} recorded on Shopify (Refund ID: ${refundResult.refundId}) but no captured payment was found, so no money moved. Pay the customer by hand if they paid outside Shopify.`,
        },
      })
      .catch((logErr: any) => logger.warn('Could not write RTO refund sync log', { error: logErr.message }));

    return {
      success: true,
      refundId: refundResult.refundId,
      message: `Auto-refund of ₹${refundedAmount} processed successfully for ${order.shopifyOrderName}!`,
    };
  }

  /**
   * Leave an RTO refund for retry (RTO_REFUND_FAILED) or for a person
   * (RTO_REFUND_REVIEW): flag the order so it surfaces in the support queue.
   */
  private async holdRtoRefund(
    order: { id: number; shopifyOrderName: string },
    flag: 'RTO_REFUND_FAILED' | 'RTO_REFUND_REVIEW',
    message: string
  ): Promise<{ success: false; message: string }> {
    logger.warn('RTO refund held', { orderId: order.id, flag, message });
    await prisma.order.update({
      where: { id: order.id },
      data: { hasUrgentSupport: true, supportFlag: flag },
    });
    await prisma.syncLog.create({
      data: {
        orderId: order.id,
        syncType: 'REFUND_PROCESS',
        status: 'FAILED',
        message: `RTO refund held (${flag}) for ${order.shopifyOrderName}`,
        errorMessage: message,
      },
    });
    return { success: false, message };
  }

  /**
   * Retry RTO refunds that failed for a transient reason (Delhivery or Shopify
   * unreachable). Called by the hourly retry cron. After RTO_REFUND_MAX_ATTEMPTS
   * failures the order is left for a person.
   */
  async retryFailedRtoRefunds(): Promise<number> {
    const flagged = await prisma.order.findMany({
      where: { supportFlag: 'RTO_REFUND_FAILED', status: 'RTO_DELIVERED' },
      select: { id: true, shopifyOrderName: true },
      take: 50,
    });

    let refunded = 0;
    for (const order of flagged) {
      const failures = await prisma.syncLog.count({
        where: { orderId: order.id, syncType: 'REFUND_PROCESS', status: 'FAILED' },
      });
      if (failures >= RTO_REFUND_MAX_ATTEMPTS) {
        await prisma.order.update({
          where: { id: order.id },
          data: { supportFlag: 'RTO_REFUND_REVIEW' },
        });
        logger.warn('RTO refund gave up after repeated failures', { orderId: order.id, failures });
        continue;
      }
      try {
        const result = await this.processRtoRefund(order.id);
        if (result.success) refunded++;
      } catch (error: any) {
        logger.error('RTO refund retry failed', { orderId: order.id, error: error.message });
      }
    }
    return refunded;
  }

  /**
   * Handle NDR action across both Velocity and Delhivery shipments:
   * - RE-ATTEMPT / EDIT_DETAILS -> Velocity /custom/api/v1/reattempt OR Delhivery /api/p/update
   * - DEFER_DLV -> Delhivery /api/p/update (rejected cleanly on Velocity)
   * - RTO -> Velocity /custom/api/v1/initiate-rto + RTO_INITIATED sync, OR Delhivery RTO transition
   */
  async handleNdrAction(
    orderId: number,
    action: 'RE-ATTEMPT' | 'DEFER_DLV' | 'EDIT_DETAILS' | 'RTO',
    optionsOrNotes?:
      | string
      | {
          notes?: string;
          deferredDate?: string;
          phone?: string;
          address?: string;
          landmark?: string;
        }
  ): Promise<{ success: boolean; courier: string; uplId?: string; message: string }> {
    const opts =
      typeof optionsOrNotes === 'string'
        ? { notes: optionsOrNotes }
        : optionsOrNotes || {};

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });

    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }

    if (order.status === 'RTO_INITIATED' || order.shipment?.status === 'RTO') {
      throw new Error(`RTO is already initiated for ${order.shopifyOrderName}. Use Sync NDRs to refresh status.`);
    }

    if (isClosedForNdr(order)) {
      const shipPart = order.shipment?.status ? ` / shipment ${order.shipment.status}` : '';
      throw new Error(`Order ${order.shopifyOrderName} (${order.status}${shipPart}) is closed and cannot accept NDR actions.`);
    }

    const waybill = order.shipment?.waybillNumber?.trim() || '';
    const shipCourier = order.shipment?.courier;
    const isVelocity = isVelocityCourier(shipCourier, order.shipment?.labelUrl, waybill);
    const isDelhivery = !isVelocity && isDelhiveryCourier(shipCourier, order.shipment?.labelUrl, waybill);
    if (!isVelocity && !isDelhivery) {
      throw new Error(
        `NDR actions are only supported for Velocity and Delhivery shipments (order ${order.shopifyOrderName} has ${shipCourier || 'unassigned carrier'}).`
      );
    }
    const courierLabel = isVelocity ? 'Velocity' : 'Delhivery';

    if (action === 'DEFER_DLV') {
      if (isVelocity) {
        throw new Error('Deferred delivery date is only supported on Delhivery shipments; use Re-attempt delivery for Velocity.');
      }
      if (!waybill) {
        throw new Error(`No AWB assigned on ${order.shopifyOrderName} — cannot defer delivery.`);
      }
      if (!opts.deferredDate || !/^\d{4}-\d{2}-\d{2}$/.test(opts.deferredDate)) {
        throw new Error('Valid deferred date (YYYY-MM-DD, up to 6 days out) is required.');
      }
    }

    if (action === 'EDIT_DETAILS') {
      if (!opts.phone?.trim() && !opts.address?.trim() && !opts.landmark?.trim()) {
        throw new Error('Enter a corrected phone number and/or street address.');
      }
    }

    let uplId: string | undefined;
    const delhiveryAddress =
      action === 'EDIT_DETAILS' && !isVelocity
        ? [opts.address?.trim() || (opts.landmark?.trim() ? order.customerAddress?.trim() : undefined), opts.landmark?.trim()]
            .filter(Boolean)
            .join(', ') || undefined
        : undefined;

    if (action === 'RE-ATTEMPT' || action === 'DEFER_DLV' || action === 'EDIT_DETAILS') {
      if (isVelocity) {
        if (!waybill) {
          throw new Error(`No Velocity AWB assigned on ${order.shopifyOrderName}.`);
        }
        await velocityService.submitNdrAction({
          awb: waybill,
          action: 'reattempt',
          remarks: opts.notes?.trim() || (action === 'EDIT_DETAILS' ? 'Customer details updated; reattempt requested' : undefined),
          phone: action === 'EDIT_DETAILS' ? opts.phone?.trim() || undefined : undefined,
          address: action === 'EDIT_DETAILS' ? opts.address?.trim() || undefined : undefined,
          landmark: action === 'EDIT_DETAILS' ? opts.landmark?.trim() || undefined : undefined,
        });
      } else {
        if (!waybill) {
          throw new Error(`No Delhivery AWB assigned on ${order.shopifyOrderName}.`);
        }
        const delhiveryAct = action === 'RE-ATTEMPT' ? 'RE-ATTEMPT' : action === 'DEFER_DLV' ? 'DEFER_DLV' : 'EDIT_DETAILS';
        const delRes = await delhiveryService.ndrAction(waybill, delhiveryAct, {
          deferredDate: opts.deferredDate,
          phone: opts.phone?.trim() || undefined,
          address: delhiveryAddress,
        });
        uplId = delRes.uplId;
        if (!delRes.success && (action !== 'RE-ATTEMPT' || config.delhivery.apiToken)) {
          throw new Error(delRes.message || `Delhivery NDR ${delhiveryAct} request failed.`);
        }
      }

      if (action === 'EDIT_DETAILS') {
        const nextPhone = opts.phone?.replace(/\D/g, '').slice(-10);
        const orderPatch: Record<string, any> = {};
        if (nextPhone && nextPhone.length === 10) orderPatch.customerPhone = nextPhone;
        const savedAddress = isVelocity ? opts.address?.trim() : delhiveryAddress;
        if (savedAddress) orderPatch.customerAddress = savedAddress;
        if (Object.keys(orderPatch).length > 0) {
          await prisma.order.update({ where: { id: order.id }, data: orderPatch }).catch(() => undefined);
        }
      }

      if (order.shipment) {
        const nextTrackingLabel =
          action === 'DEFER_DLV'
            ? `Delivery Deferred to ${opts.deferredDate} (NDR)`
            : action === 'EDIT_DETAILS'
              ? 'Re-attempt Requested · Details Updated (NDR)'
              : 'Re-attempt Requested (NDR)';
        await prisma.shipment
          .update({
            where: { id: order.shipment.id },
            data: { trackingStatus: nextTrackingLabel },
          })
          .catch(() => undefined);
      }

      if (action !== 'EDIT_DETAILS' || opts.notes?.trim()) {
        const customerText =
          action === 'DEFER_DLV'
            ? `Hi ${order.customerName}, your order ${order.shopifyOrderName} delivery has been rescheduled to ${opts.deferredDate}. Please ensure availability on that date.`
            : `Hi ${order.customerName}, our courier will re-attempt delivery of your order ${order.shopifyOrderName} tomorrow. Please ensure someone is available at the address. If you need assistance, reply to this message.`;
        await notificationEngine.sendCustomMessage(order, customerText).catch((nErr: any) =>
          logger.warn('NDR customer notification failed after courier action', { orderId: order.id, error: nErr?.message })
        );
      }

      await prisma.syncLog.create({
        data: {
          orderId: order.id,
          syncType: 'TRACKING_UPDATE',
          status: 'SUCCESS',
          message: `NDR ${action} (${courierLabel}) requested for ${order.shopifyOrderName}${uplId ? ` · UPL: ${uplId}` : ''}. Notes: ${opts.notes || 'None'}`,
        },
      });

      this.clearTabCountsCache();

      return {
        success: true,
        courier: courierLabel,
        uplId,
        message:
          action === 'DEFER_DLV'
            ? `Delivery deferred to ${opts.deferredDate} on Delhivery${uplId ? ` (UPL: ${uplId})` : ''}.`
            : action === 'EDIT_DETAILS'
              ? `Updated phone/address submitted to ${courierLabel} for ${order.shopifyOrderName}${uplId ? ` (UPL: ${uplId})` : ''}.`
              : `Re-attempt scheduled via ${courierLabel} for ${order.shopifyOrderName}. Customer notified on WhatsApp.`,
      };
    }

    // action === 'RTO'
    if (isVelocity) {
      if (!waybill) {
        throw new Error(`No Velocity AWB assigned on ${order.shopifyOrderName}.`);
      }
      try {
        await velocityService.submitNdrAction({
          awb: waybill,
          action: 'rto',
          remarks: opts.notes || 'Marked RTO by merchant',
        });
      } catch (velErr: any) {
        const alreadyRto = /already.*rto|rto.*initiated/i.test(velErr?.message || '');
        if (!alreadyRto) {
          throw velErr;
        }
      }
    }

    await prisma.order.update({
      where: { id: order.id },
      data: { status: 'RTO_INITIATED' },
    });
    if (order.shipment) {
      await prisma.shipment.update({
        where: { id: order.shipment.id },
        data: { status: 'RTO', trackingStatus: 'Return to Origin Initiated' },
      });
    }

    try {
      await shopifyService.updateOrderTags(order.shopifyOrderId, ['RTO_INITIATED']);
    } catch {
      // Non-fatal Shopify tag error
    }

    await notificationEngine
      .sendCustomMessage(
        order,
        `Hi ${order.customerName}, delivery of your order ${order.shopifyOrderName} could not be completed and is being returned to our warehouse (RTO). If you have questions, please reach out to us.`
      )
      .catch((nErr: any) =>
        logger.warn('RTO customer notification failed after initiation', { orderId: order.id, error: nErr?.message })
      );

    await prisma.syncLog
      .create({
        data: {
          orderId: order.id,
          syncType: 'TRACKING_UPDATE',
          status: 'SUCCESS',
          message: `NDR RTO Initiated (${courierLabel}) for ${order.shopifyOrderName}. Notes: ${opts.notes || 'None'}`,
        },
      })
      .catch(() => undefined);

    this.clearTabCountsCache();

    return {
      success: true,
      courier: courierLabel,
      message: `Order ${order.shopifyOrderName} marked as RTO Initiated via ${courierLabel}.`,
    };
  }

  /**
   * Fetch rich per-order NDR diagnostics for the popup modal, pulling live
   * Velocity / Delhivery tracking & order details when requested.
   */
  async getOrderNdrDetails(orderId: number, refresh = false): Promise<any> {
    const loadOrder = () =>
      prisma.order.findUnique({
        where: { id: orderId },
        include: {
          shipment: {
            include: {
              trackingLogs: { orderBy: { scannedAt: 'desc' }, take: 15 },
            },
          },
          notifications: {
            where: { type: 'NDR_ALERT' },
            orderBy: { createdAt: 'desc' },
            take: 5,
          },
        },
      });

    let order = await loadOrder();
    if (!order) throw new Error(`Order ${orderId} not found`);

    const waybill = order.shipment?.waybillNumber?.trim() || '';
    const isVelocity = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, waybill);
    const courier: 'Velocity' | 'Delhivery' = isVelocity ? 'Velocity' : 'Delhivery';
    let liveSubCarrier: string | null = null;
    let liveNdrReason: string | null = null;
    let liveAttemptsCount: number | undefined;
    let liveRefreshed = false;

    if (refresh && waybill) {
      if (isVelocity && config.velocity.apiToken) {
        const [trackRes, detailRes] = await Promise.allSettled([
          velocityService.trackShipment(waybill),
          velocityService.getForwardOrderDetails({ awb: waybill }),
        ]);

        if (trackRes.status === 'fulfilled' && trackRes.value) {
          liveRefreshed = true;
          liveSubCarrier = trackRes.value.subCarrier || null;
          liveNdrReason = trackRes.value.ndrReason || null;
          liveAttemptsCount = trackRes.value.attemptsCount;

          const { default: trackingService } = await import('../tracking/tracking.service');
          if (order.shipment) {
            await trackingService.applyVelocityResult({ ...order.shipment, order }, trackRes.value).catch(() => undefined);
          }
        }
        if (detailRes.status === 'fulfilled' && detailRes.value) {
          liveRefreshed = true;
          const p = detailRes.value?.payload || detailRes.value?.data || detailRes.value || {};
          liveSubCarrier = liveSubCarrier || p.courier_name || p.carrier_name || null;
          liveNdrReason = liveNdrReason || p.ndr_reason || p.sub_status || p.reason || null;
          const detAttempts = Number(p.attempts_count ?? p.delivery_attempts);
          if (!liveAttemptsCount && Number.isFinite(detAttempts) && detAttempts > 0) {
            liveAttemptsCount = detAttempts;
          }
        }
        if (liveRefreshed) {
          order = (await loadOrder()) || order;
        }
      } else if (!isVelocity && config.delhivery.apiToken && isDelhiveryCourier(order.shipment?.courier, order.shipment?.labelUrl, waybill)) {
        try {
          const { default: trackingService } = await import('../tracking/tracking.service');
          await trackingService.syncShipmentTracking(waybill);
          liveRefreshed = true;
          order = (await loadOrder()) || order;
        } catch {
          // Non-fatal fallback to DB scans
        }
      }
    }

    let previousActions: Array<{ id: number; message: string; createdAt: string }> = [];
    try {
      if (typeof (prisma as any)?.syncLog?.findMany === 'function') {
        const logs = await prisma.syncLog.findMany({
          where: { orderId: order.id, message: { contains: 'NDR', mode: 'insensitive' } },
          orderBy: { createdAt: 'desc' },
          take: 5,
        });
        previousActions = logs.map((l) => ({
          id: l.id,
          message: l.message || '',
          createdAt: l.createdAt.toISOString(),
        }));
      }
    } catch {
      // Partial mock fallback
    }

    const storedSummary = extractOrderNdrSummary(order);
    const activeNdr = isActiveNdrOrder(order);
    const ndrReason = liveNdrReason || storedSummary.reason || order.shipment?.trackingStatus || null;
    const attemptsCount = Math.max(liveAttemptsCount || 0, storedSummary.attempts || 0, activeNdr ? 1 : 0);
    const maxReattempts = isVelocity ? 2 : 3;

    const logsFromDb = Array.isArray(order.shipment?.trackingLogs)
      ? order.shipment!.trackingLogs.map((l) => ({
          status: l.status,
          location: l.location,
          remark: l.remark || l.instructions || null,
          scannedAt: l.scannedAt instanceof Date ? l.scannedAt.toISOString() : String(l.scannedAt),
        }))
      : [];
    const logsFromJson = Array.isArray(order.shipment?.trackingHistory)
      ? (order.shipment!.trackingHistory as Array<Record<string, any>>).map((s) => ({
          status: String(s.activity || s.status || s.Scan || 'Scan'),
          location: s.location || s.ScanLocation || null,
          remark: s.remark || s.Instructions || null,
          scannedAt: String(s.date || s.dateTime || s.ScanDateTime || ''),
        }))
      : [];
    const recentScans = (logsFromDb.length > 0 ? logsFromDb : logsFromJson).slice(0, 6);

    const supportedActions: Array<'RE-ATTEMPT' | 'DEFER_DLV' | 'EDIT_DETAILS' | 'RTO'> = !activeNdr
      ? []
      : isVelocity
        ? ['RE-ATTEMPT', 'EDIT_DETAILS', 'RTO']
        : ['RE-ATTEMPT', 'DEFER_DLV', 'EDIT_DETAILS', 'RTO'];

    return {
      orderId: order.id,
      shopifyOrderName: order.shopifyOrderName,
      orderStatus: order.status,
      isActiveNdr: activeNdr,
      courier,
      subCarrier: liveSubCarrier,
      waybillNumber: waybill || null,
      shipmentStatus: order.shipment?.status || null,
      trackingStatus: order.shipment?.trackingStatus || null,
      trackingLocation: order.shipment?.trackingLocation || null,
      trackingUpdatedAt: order.shipment?.trackingUpdatedAt?.toISOString?.() || null,
      ndrReason,
      attemptsCount,
      maxReattempts,
      supportedActions,
      liveRefreshed,
      customer: {
        name: order.customerName,
        phone: order.customerPhone,
        address: order.customerAddress,
        city: order.customerCity,
        state: order.customerState,
        pincode: order.customerPincode,
      },
      payment: {
        method: order.paymentMethod || 'Pre-paid',
        amount: order.totalAmount,
        currency: order.currency || 'INR',
        gateway: order.paymentGateway || null,
      },
      recentScans,
      ndrNotificationsCount: Array.isArray(order.notifications) ? order.notifications.length : 0,
      lastNdrNotifiedAt: order.notifications?.[0]?.createdAt?.toISOString?.() || null,
      previousActions,
    };
  }

  /**
   * Reconciles active OMS NDR orders with live Velocity (`status: 'ndr_raised'`)
   * and Delhivery tracking so resolved/RTO-moved shipments drop out of the NDR count immediately.
   */
  async syncNdrStatuses(): Promise<{
    checked: number;
    updated: number;
    activeNdrs: number;
    velocityOpenNdrs: number | null;
    delhiveryChecked: number;
    byCourier: { velocity: number; delhivery: number };
    warning?: string;
  }> {
    let checked = 0;
    let updated = 0;
    let velocityOpenNdrs: number | null = null;
    let delhiveryChecked = 0;
    let warning: string | undefined;

    const { default: trackingService } = await import('../tracking/tracking.service');

    const localNdrOrders: any[] = await this.getOrders({ filter: 'NDR' });
    const localVelShipments = localNdrOrders.filter((o) =>
      o.shipment?.waybillNumber && isVelocityCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber)
    );
    const localDelShipments = localNdrOrders.filter((o) =>
      o.shipment?.waybillNumber &&
      !isVelocityCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber) &&
      isDelhiveryCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber)
    );

    if (config.velocity.apiToken) {
      try {
        const velOpenList = await velocityService.fetchOpenNdrShipments(5);
        velocityOpenNdrs = velOpenList.length;

        const velOpenMap = new Map<string, (typeof velOpenList)[number]>();
        for (const item of velOpenList) {
          velOpenMap.set(item.awb.toUpperCase(), item);
        }

        // Poll ALL local active Velocity NDR AWBs plus any live Velocity NDR AWBs to pull latest reasons & resolve stale RTO/Delivered states.
        const awbsToPoll = new Set<string>();
        for (const o of localVelShipments) {
          if (o.shipment?.waybillNumber) awbsToPoll.add(o.shipment.waybillNumber.trim());
        }
        for (const item of velOpenList) {
          awbsToPoll.add(item.awb.trim());
        }

        const awbList = Array.from(awbsToPoll).filter(Boolean);
        for (let offset = 0; offset < awbList.length; offset += 50) {
          const chunk = awbList.slice(offset, offset + 50);
          checked += chunk.length;
          let bulkMap: Record<string, any> = {};
          try {
            bulkMap = await velocityService.trackShipmentsBulk(chunk);
          } catch (err: any) {
            warning = warning || `Velocity bulk tracking warning: ${err.message}`;
          }

          const dbShipments = await prisma.shipment.findMany({
            where: { waybillNumber: { in: chunk } },
            include: { order: { include: { items: true } } },
          });

          for (const ship of dbShipments) {
            const wb = (ship.waybillNumber || '').trim();
            if (!wb) continue;
            const liveOpen = velOpenMap.get(wb.toUpperCase());
            const vTrack = bulkMap[wb];

            if (vTrack) {
              const enrichedTrack = liveOpen?.ndrReason && !vTrack.ndrReason
                ? { ...vTrack, ndrReason: liveOpen.ndrReason, attemptsCount: liveOpen.attemptsCount ?? vTrack.attemptsCount }
                : vTrack;
              const res = await trackingService.applyVelocityResult(ship, enrichedTrack).catch(() => null);
              if (res?.progressed) updated++;
            } else if (liveOpen && ship.order && !isClosedForNdr({ status: ship.order.status, shipment: ship })) {
              // Live Velocity shipments list explicitly confirms ndr_raised even if bulk track omitted it.
              const reasonText = liveOpen.ndrReason ? `Delivery Attempt Failed (NDR) · ${liveOpen.ndrReason}` : 'Delivery Attempt Failed (NDR)';
              await prisma.shipment.update({
                where: { id: ship.id },
                data: {
                  courier: 'Velocity',
                  status: 'FAILED',
                  trackingStatus: reasonText,
                  trackingLocation: liveOpen.location || ship.trackingLocation,
                  trackingUpdatedAt: new Date(),
                },
              });
              if (ship.order.status !== 'FAILED_DELIVERY') {
                await prisma.order.update({ where: { id: ship.order.id }, data: { status: 'FAILED_DELIVERY' } });
              }
              updated++;
            }
          }
        }
      } catch (velErr: any) {
        logger.warn('Velocity NDR queue sync failed', { error: velErr.message });
        warning = `Velocity NDR sync partial: ${velErr.message}`;
      }
    }

    if (config.delhivery.apiToken) {
      for (const o of localDelShipments.slice(0, 30)) {
        const wb = o.shipment?.waybillNumber?.trim();
        if (!wb) continue;
        delhiveryChecked++;
        checked++;
        try {
          const prevStatus = o.shipment?.status;
          const res = await trackingService.syncShipmentTracking(wb);
          if (res?.shipment?.status && res.shipment.status !== prevStatus) {
            updated++;
          }
        } catch {
          // Continue other AWBs
        }
      }
    }

    this.clearTabCountsCache();
    const afterNdrs: any[] = await this.getOrders({ filter: 'NDR' });
    const velAfter = afterNdrs.filter((o) =>
      isVelocityCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber)
    ).length;

    return {
      checked,
      updated,
      activeNdrs: afterNdrs.length,
      velocityOpenNdrs,
      delhiveryChecked,
      byCourier: {
        velocity: velAfter,
        delhivery: afterNdrs.length - velAfter,
      },
      ...(warning ? { warning } : {}),
    };
  }

  async clearManifestReview(orderId: number): Promise<{ success: boolean; message: string }> {
    await prisma.order.update({
      where: { id: orderId },
      data: { supportFlag: null, hasUrgentSupport: false },
    });
    return { success: true, message: 'Manifest review flag cleared successfully.' };
  }

  async updateShipmentCourier(
    orderId: number,
    courierName: string,
    waybillNumber?: string
  ): Promise<{ success: boolean; courier: string; waybillNumber?: string }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });
    if (!order) throw new Error(`Order #${orderId} not found`);

    const finalAwb = waybillNumber?.trim() || order.shipment?.waybillNumber || null;
    const isVel = isVelocityCourier(courierName, undefined, finalAwb);
    const normCourier = isVel ? 'Velocity' : normalizeCourierName(courierName, undefined, finalAwb);
    if (order.shipment) {
      await prisma.shipment.update({
        where: { id: order.shipment.id },
        data: {
          courier: normCourier,
          ...(finalAwb ? { waybillNumber: finalAwb } : {}),
          // The stored label belongs to the old courier/AWB; label routes fetch a fresh one, tracking links come from getTrackingUrl
          ...(finalAwb ? { labelUrl: null, labelStoragePath: null } : {}),
          ...(isVel
            ? {
                weightMismatch: false,
                mismatchDetails: null,
                declaredWeightGrams: null,
                billedWeightGrams: null,
                chargedZone: null,
                initialCost: 0,
                reversalAmount: 0,
                revisedCost: 0,
                hasReversal: false,
                reversalReason: null,
                totalDebited: 0,
                totalCredited: 0,
                netBilledCost: 0,
                billingStatus: null,
                lastBilledAt: null,
              }
            : {}),
        },
      });
    } else if (finalAwb) {
      await prisma.shipment.create({
        data: {
          orderId: order.id,
          courier: normCourier,
          waybillNumber: finalAwb,
          paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
          codAmount: order.paymentMethod === 'COD' ? order.totalAmount : 0,
          status: 'CREATED',
          trackingStatus: 'Label generated',
        },
      });
    }

    // Always clear manifest review flag and urgent support flag when switching courier
    await prisma.order.update({
      where: { id: order.id },
      data: {
        ...(order.supportFlag === 'MANIFEST_REVIEW' ? { supportFlag: null, hasUrgentSupport: false } : {}),
      },
    });

    // Queue background tracking sync if AWB is present
    if (finalAwb) {
      if (isVel) {
        import('../velocity/velocity-financial-sync.service')
          .then(({ velocityFinancialSyncService }) =>
            velocityFinancialSyncService.syncSingleOrderVelocityDetails(order.id)
          )
          .catch((err) => logger.warn('Background Velocity sync after courier switch failed', { err: err?.message }));
      } else {
        import('../tracking/tracking.service')
          .then(({ default: trackingService }) => trackingService.syncShipmentTracking(finalAwb))
          .catch((err) => logger.warn('Background Delhivery sync after courier switch failed', { err: err?.message }));
        import('../../routes/api-helpers')
          .then(({ cacheOrderLabelPdf }) =>
            cacheOrderLabelPdf({
              orderId: order.id,
              waybill: finalAwb,
              courier: normCourier,
              orderName: order.shopifyOrderName,
            })
          )
          .catch(() => undefined);
      }
    }

    return { success: true, courier: normCourier, waybillNumber: finalAwb || undefined };
  }

  /**
   * Refetch and durably store an order's shipping label PDF in Firebase Storage.
   * Also checks Velocity & OMS Guru for any newly regenerated AWB or label URL,
   * updates Shipment + Shopify tracking if regenerated, and refreshes `labelStoragePath`.
   */
  async refreshOrderLabel(orderId: number): Promise<{
    success: boolean;
    orderId: number;
    waybillNumber: string | null;
    regeneratedAwb: boolean;
    courier: string | null;
    pdfReady: boolean;
    stored: boolean;
    labelStoragePath: string | null;
    labelUrl: string | null;
    message: string;
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) throw new Error(`Order #${orderId} not found`);

    const strippedName = order.shopifyOrderName.replace('#', '').trim();
    const { extractOmsGuruCandidateIds, loadFreshLabelPdf, isValidPdfBuffer } = await import('../../routes/api-helpers');
    const candidateIds = extractOmsGuruCandidateIds(order);

    const currentAwb = order.shipment?.waybillNumber?.trim() || null;
    let latestAwb = currentAwb;
    let latestCourier = order.shipment?.courier || null;
    let latestLabelUrl = order.shipment?.labelUrl || null;
    let externalShipmentId = order.shipment?.orderIdDelhivery || null;

    // 1. Check OMS Guru for a newly assigned/regenerated AWB and capture `last_id`
    try {
      const { default: omsGuruClient } = await import('../omsguru/omsguru.client');
      if (omsGuruClient.isConfigured() && strippedName) {
        const guru = await omsGuruClient.orderDetails({ orderId: strippedName });
        if (guru?.last_id) candidateIds.push(String(guru.last_id).trim());
        const guruAwb = String(guru?.shipment_tracker || '').trim();
        const guruCarrier = String(guru?.shipping_company || '').trim();
        if (guruAwb && !currentAwb) {
          latestAwb = guruAwb;
          if (guruCarrier) latestCourier = guruCarrier;
        }
      }
    } catch {
      // Non-fatal OMS Guru probe
    }

    const dedupedCandidateIds = Array.from(new Set(candidateIds.filter(Boolean)));

    // 2. Check Velocity live API by AWB + order IDs so regenerated AWBs or fresh S3 URLs are discovered
    const checkVelocity =
      Boolean(config.velocity.apiToken) &&
      (!latestAwb || isVelocityCourier(latestCourier, latestLabelUrl, latestAwb));
    if (checkVelocity && typeof velocityService.findShipmentForReconciliation === 'function') {
      try {
        const velMatch = await velocityService.findShipmentForReconciliation({
          candidateOrderIds: dedupedCandidateIds,
          shopifyOrderName: order.shopifyOrderName,
          knownAwb: latestAwb || undefined,
        });
        if (velMatch && velMatch.awbCode && !['CANCELLED', 'CANCELED'].includes((velMatch.status || '').toUpperCase())) {
          if (!latestAwb || velMatch.awbCode.toLowerCase() !== latestAwb.toLowerCase()) {
            latestAwb = velMatch.awbCode.trim();
            latestCourier = 'Velocity';
          }
          if (velMatch.labelUrl) latestLabelUrl = velMatch.labelUrl;
          if (velMatch.shipmentId) externalShipmentId = String(velMatch.shipmentId);
        }
      } catch {
        // Non-fatal Velocity API probe (continues to direct PDF lookup / fallback)
      }
    }

    // 3. If still unfulfilled locally, fall back to full external reconciliation
    if (!latestAwb) {
      try {
        const reconciled = await this.fetchAndReconcileOrderFulfillment(order.id);
        if (reconciled?.found && reconciled.waybillNumber) {
          latestAwb = reconciled.waybillNumber;
          latestCourier = reconciled.courier || latestCourier;
        }
      } catch {
        // Non-fatal
      }
    }

    if (!latestAwb) {
      return {
        success: false,
        orderId: order.id,
        waybillNumber: null,
        regeneratedAwb: false,
        courier: latestCourier,
        pdfReady: false,
        stored: false,
        labelStoragePath: null,
        labelUrl: null,
        message: 'No AWB assigned to this order yet.',
      };
    }

    const isVel = isVelocityCourier(latestCourier, latestLabelUrl, latestAwb);
    const normCourier = isVel ? 'Velocity' : normalizeCourierName(latestCourier, latestLabelUrl, latestAwb);
    const awbChanged = !currentAwb || currentAwb.toLowerCase() !== latestAwb.toLowerCase();

    if (awbChanged || !order.shipment) {
      await prisma.shipment.upsert({
        where: { orderId: order.id },
        create: {
          orderId: order.id,
          waybillNumber: latestAwb,
          courier: normCourier,
          ...(externalShipmentId ? { orderIdDelhivery: externalShipmentId } : {}),
          labelUrl: latestLabelUrl || null,
          paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
          codAmount: order.paymentMethod === 'COD' ? order.totalAmount || 0 : 0,
          declaredValue: order.totalAmount || undefined,
          status: 'CREATED',
          trackingStatus: 'Label generated',
        },
        update: {
          waybillNumber: latestAwb,
          courier: normCourier,
          ...(externalShipmentId ? { orderIdDelhivery: externalShipmentId } : {}),
          labelUrl: latestLabelUrl || null,
          labelStoragePath: null,
        },
      });

      if (awbChanged && currentAwb) {
        try {
          await shopifyService.fulfillOrderOnShopify(
            order.shopifyOrderId,
            latestAwb,
            normCourier,
            getTrackingUrl(normCourier, latestAwb)
          );
        } catch {
          // Non-fatal Shopify push
        }
      }
    } else if (latestLabelUrl && latestLabelUrl !== order.shipment.labelUrl) {
      await prisma.shipment.update({
        where: { id: order.shipment.id },
        data: { labelUrl: latestLabelUrl },
      }).catch(() => undefined);
    }

    const activeShipment = await prisma.shipment.findUnique({ where: { orderId: order.id } });
    const pdf = await loadFreshLabelPdf(
      latestAwb,
      latestLabelUrl || activeShipment?.labelUrl,
      activeShipment?.id,
      normCourier,
      {
        orderId: order.id,
        storagePath: awbChanged ? null : activeShipment?.labelStoragePath,
        orderName: order.shopifyOrderName,
        externalShipmentId: externalShipmentId || activeShipment?.orderIdDelhivery,
        candidateOrderIds: dedupedCandidateIds,
        forceRefresh: true,
      }
    );

    const finalShipment = await prisma.shipment.findUnique({ where: { orderId: order.id } });
    const pdfReady = isValidPdfBuffer(pdf);
    const stored = Boolean(finalShipment?.labelStoragePath);

    return {
      success: true,
      orderId: order.id,
      waybillNumber: latestAwb,
      regeneratedAwb: awbChanged && Boolean(currentAwb),
      courier: normCourier,
      pdfReady,
      stored,
      labelStoragePath: finalShipment?.labelStoragePath || null,
      labelUrl: finalShipment?.labelUrl || latestLabelUrl || null,
      message: pdfReady
        ? stored
          ? `Fetched fresh ${normCourier} label (${latestAwb}) and stored against order.`
          : `Fetched fresh ${normCourier} label (${latestAwb}).`
        : `Carrier label PDF for ${latestAwb} is currently unavailable upstream; archived fallback remains ready.`,
    };
  }

  /**
   * Evaluate RTO risk for an order using GoKwik RTO Predict API (/v2/rto/predict).
   * Persists the evaluated riskLevel and riskReason to the database.
   * If GoKwik API is not configured or fails, falls back safely to rule-based evaluation.
   */
  async evaluateOrderRtoRisk(orderId: number): Promise<{
    orderId: number;
    rtoRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
    rtoRiskReason: string;
    source: 'GOKWIK_PREDICT_API' | 'HEURISTIC_FALLBACK';
    allowCod: boolean;
    riskScore?: number;
    deliverOrderCount?: number | null;
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });

    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }

    // Prepaid orders have zero financial RTO risk upfront
    if (order.paymentMethod === 'Prepaid') {
      const rtoRiskLevel = 'LOW';
      const rtoRiskReason = order.rtoRiskReason || 'Prepaid order (Zero RTO risk: payment captured upfront)';
      if (order.rtoRiskLevel !== rtoRiskLevel) {
        await prisma.order.update({
          where: { id: orderId },
          data: { rtoRiskLevel, rtoRiskReason },
        });
      }
      return {
        orderId,
        rtoRiskLevel,
        rtoRiskReason,
        source: 'HEURISTIC_FALLBACK',
        allowCod: false,
        deliverOrderCount: order.deliverOrderCount,
      };
    }

    const nameParts = (order.customerName || '').trim().split(/\s+/);
    const firstName = nameParts[0] || 'Customer';
    const lastName = nameParts.slice(1).join(' ') || '';

    const shippingAddress = {
      firstName,
      lastName,
      address1: order.customerAddress || 'N/A',
      city: order.customerCity || 'N/A',
      state: order.customerState || 'N/A',
      postcode: order.customerPincode || 'N/A',
      phone: order.customerPhone || '',
      email: order.customerEmail || undefined,
    };

    const predictResult = await gokwikService.predictRtoRisk({
      requestId: `ord_${order.id}_${Date.now()}`,
      merchantOrderId: order.shopifyOrderName || String(order.id),
      orderDate: order.shopifyCreatedAt || new Date(),
      platformType: 'shopify',
      totalPrice: order.totalAmount,
      paymentMethod: order.paymentMethod || 'COD',
      customer: {
        firstName,
        lastName,
        phone: order.customerPhone,
        email: order.customerEmail || undefined,
      },
      shippingAddress,
      billingAddress: shippingAddress,
      lineItems: (order.items || []).map((item) => ({
        name: item.title,
        title: item.title,
        quantity: item.quantity,
        price: item.price,
        sku: item.sku || undefined,
        productId: item.shopifyVariantId || String(item.id),
        lineItemId: String(item.id),
      })),
    });

    if (predictResult.success && predictResult.riskFlag !== 'UNKNOWN') {
      const rtoRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH' =
        predictResult.riskFlag === 'HIGH'
          ? 'HIGH'
          : predictResult.riskFlag === 'MEDIUM'
          ? 'MEDIUM'
          : 'LOW';

      const rtoRiskReason =
        predictResult.riskReason ||
        (rtoRiskLevel === 'HIGH'
          ? 'High RTO risk flagged by GoKwik Predict API'
          : rtoRiskLevel === 'MEDIUM'
          ? 'Medium RTO risk flagged by GoKwik Predict API'
          : 'Low RTO risk confirmed by GoKwik Predict API');

      await prisma.order.update({
        where: { id: orderId },
        data: {
          rtoRiskLevel,
          rtoRiskReason,
        },
      });

      return {
        orderId,
        rtoRiskLevel,
        rtoRiskReason,
        source: 'GOKWIK_PREDICT_API',
        allowCod: predictResult.allowCod ?? (rtoRiskLevel !== 'HIGH'),
        riskScore: predictResult.riskScore,
        deliverOrderCount: order.deliverOrderCount,
      };
    }

    // Fallback: rule-based evaluation using Shopify tags and historical deliverOrderCount
    const isCodBlocked = isCodRiskHold(order);
    const isCodConfirmed = orderIsCodConfirmed(order);

    let rtoRiskLevel: 'LOW' | 'MEDIUM' | 'HIGH' = 'MEDIUM';
    let rtoRiskReason = 'Unconfirmed COD (GoKwik API unreachable, awaiting verification)';

    if (isCodBlocked) {
      rtoRiskLevel = 'HIGH';
      rtoRiskReason = 'GoKwik flagged COD blocked / customer cancelled';
    } else if (isCodConfirmed) {
      rtoRiskLevel = 'LOW';
      rtoRiskReason = 'Customer verified intent via WhatsApp / GoKwik confirmation';
    } else if (order.deliverOrderCount && order.deliverOrderCount >= 2) {
      rtoRiskLevel = 'LOW';
      rtoRiskReason = `Repeat trustworthy buyer (${order.deliverOrderCount} prior deliveries on GoKwik network)`;
    }

    await prisma.order.update({
      where: { id: orderId },
      data: {
        rtoRiskLevel,
        rtoRiskReason,
      },
    });

    return {
      orderId,
      rtoRiskLevel,
      rtoRiskReason,
      source: 'HEURISTIC_FALLBACK',
      allowCod: rtoRiskLevel !== 'HIGH',
      deliverOrderCount: order.deliverOrderCount,
    };
  }
}

export default new OrderService();
