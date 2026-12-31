import { Router, Request, Response } from 'express';
import shopifyService from '../modules/shopify/shopify.service';
import orderService from '../modules/orders/order.service';
import notificationEngine from '../modules/notifications/notification.service';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import { invalidateDashboardStatsCache } from './api-dashboard';
import { verifyWebhookSignature } from '../modules/payouts/cashfree.client';
import { handleCashfreeEvent } from '../modules/payouts/cod-payout.service';

const router = Router();

// In-memory cache for webhook deduplication (TTL 15 minutes, max 10,000 entries)
const processedWebhooks = new Map<string, number>();
const WEBHOOK_TTL_MS = 15 * 60 * 1000;
const MAX_WEBHOOK_CACHE_SIZE = 10000;

export function isDuplicateWebhook(webhookId: string): boolean {
  if (!webhookId) return false;
  const now = Date.now();
  if (processedWebhooks.size > MAX_WEBHOOK_CACHE_SIZE) {
    for (const [id, timestamp] of processedWebhooks.entries()) {
      if (now - timestamp > WEBHOOK_TTL_MS) {
        processedWebhooks.delete(id);
      }
    }
  }

  const seenAt = processedWebhooks.get(webhookId);
  if (seenAt && now - seenAt < WEBHOOK_TTL_MS) {
    return true;
  }

  processedWebhooks.set(webhookId, now);
  return false;
}

export function resetWebhookCache(): void {
  processedWebhooks.clear();
}

/**
 * Forget a webhook id whose processing failed. isDuplicateWebhook() claims the
 * id when a delivery arrives; without this, Shopify's retry of a failed
 * delivery would be acknowledged as a duplicate and the update lost for good.
 */
export function releaseWebhook(webhookId: string): void {
  if (webhookId) processedWebhooks.delete(webhookId);
}

/**
 * Shopify Webhook Handler
 * Receives webhooks for: orders/create, orders/paid, orders/updated,
 * orders/cancelled, refunds/create
 *
 * The raw body must be captured for HMAC verification.
 * In app.ts, we set up express.json with verify for the /webhooks/shopify path.
 */
router.post('/shopify', async (req: Request, res: Response): Promise<void> => {
  let claimedWebhookId = '';
  try {
    // Verify webhook signature
    const hmacHeader = (req.headers['x-shopify-hmac-sha256'] as string) || '';
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);

    const isValid = shopifyService.verifyWebhook(rawBody, hmacHeader);
    if (!isValid) {
      logger.warn('Invalid Shopify webhook signature — rejecting');
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

    const topic = (req.headers['x-shopify-topic'] as string) || '';
    const webhookId = (req.headers['x-shopify-webhook-id'] as string) || '';
    const payload = req.body;

    if (webhookId && isDuplicateWebhook(webhookId)) {
      logger.info('Duplicate Shopify webhook received — skipping processing', {
        webhookId,
        topic,
      });
      res.status(200).json({ received: true, deduplicated: true });
      return;
    }
    claimedWebhookId = webhookId;

    logger.info('Received Shopify webhook', { topic, orderId: payload?.id, webhookId });

    // Record webhook receipt
    await prisma.syncLog.create({
      data: {
        syncType: 'WEBHOOK_RECEIVE',
        status: 'SUCCESS',
        message: `Webhook received: ${topic}`,
      },
    });

    switch (topic) {
      case 'orders/create': {
        const shopifyOrderId = payload?.id ? payload.id.toString() : '';
        const existingOrder = shopifyOrderId
          ? await prisma.order.findUnique({ where: { shopifyOrderId } })
          : null;

        const stored = await orderService.syncOrderFromWebhook(payload);
        if (stored && !existingOrder) {
          const newOrder = await prisma.order.findUnique({
            where: { shopifyOrderId },
          });
          if (newOrder) {
            await notificationEngine.notifyOrderConfirmed(newOrder);
          }
        }
        break;
      }

      case 'orders/paid':
      case 'orders/updated':
      case 'orders/fulfilled':
        await orderService.syncOrderFromWebhook(payload);
        break;

      case 'orders/cancelled':
        await orderService.handleOrderCancelled(payload.id.toString());
        break;

      case 'fulfillments/create':
      case 'fulfillments/update': {
        // External fulfillments (Delhivery One portal / Shopify Admin) arrive as
        // fulfillment webhooks that only carry the parent order_id. Fetch the
        // full parent order so its fulfillments, tracking, and status sync in.
        const parentOrderId = payload?.order_id;
        if (!parentOrderId) {
          logger.warn('Fulfillment webhook missing order_id — skipping', { topic });
          break;
        }
        const parentOrder = await shopifyService.fetchOrder(parentOrderId.toString());
        if (!(parentOrder as any).fulfillments || (parentOrder as any).fulfillments.length === 0) {
          (parentOrder as any).fulfillments = [payload];
        }
        await shopifyService.syncOrderToDb(parentOrder);
        if (typeof orderService.clearTabCountsCache === 'function') {
          orderService.clearTabCountsCache();
        }
        break;
      }

      case 'refunds/create': {
        const parentOrderId = payload?.order_id;
        logger.info('Refund webhook received (refund processed on Shopify)', {
          orderId: parentOrderId,
          refundId: payload?.id,
        });
        if (parentOrderId) {
          const parentOrder = await shopifyService.fetchOrder(parentOrderId.toString());
          if (payload?.id) {
            const existingRefunds = Array.isArray((parentOrder as any).refunds) ? (parentOrder as any).refunds : [];
            if (!existingRefunds.some((r: any) => String(r?.id) === String(payload.id))) {
              (parentOrder as any).refunds = [...existingRefunds, payload];
            }
          }
          await shopifyService.syncOrderToDb(parentOrder);
          if (typeof orderService.clearTabCountsCache === 'function') {
            orderService.clearTabCountsCache();
          }
        }
        break;
      }

      default:
        logger.info('Unhandled webhook topic', { topic });
    }

    invalidateDashboardStatsCache();
    res.status(200).json({ received: true });
  } catch (error: any) {
    // Let Shopify's retry of this delivery be processed instead of deduplicated.
    releaseWebhook(claimedWebhookId);
    logger.error('Webhook processing error', { error: error.message });
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Cashfree Payouts events, signed with the client secret. The body only names the
// transfer to re-check, so a replayed event changes nothing.
router.post('/cashfree/payouts', async (req: Request & { rawBody?: string }, res: Response) => {
  const signed = verifyWebhookSignature(
    req.rawBody || '',
    String(req.headers['x-webhook-timestamp'] || ''),
    String(req.headers['x-webhook-signature'] || '')
  );
  if (!signed) {
    res.status(401).json({ error: 'Invalid signature' });
    return;
  }
  try {
    await handleCashfreeEvent(req.body);
  } catch (error: any) {
    // The scheduled run reads the same status, and repeated errors make Cashfree disable the webhook.
    logger.error('Cashfree webhook processing failed', { error: error.message });
  }
  res.status(200).json({ received: true });
});

export default router;
