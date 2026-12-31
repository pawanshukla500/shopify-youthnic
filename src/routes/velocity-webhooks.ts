import shopifyService from '../modules/shopify/shopify.service';
import { Router, Request, Response } from 'express';
import prisma from '../database/prisma';
import config from '../config';
import velocityService from '../modules/velocity/velocity.service';
import trackingService from '../modules/tracking/tracking.service';
import notificationEngine from '../modules/notifications/notification.service';
import { betterReason, velocityFailureReason } from '../modules/tracking/delivery-failure';
import logger from '../utils/logger';
import { recordAccountTrailEvent } from '../modules/accounts/account-trail.service';
import { notifyReturnProgress, orderStatusForReturn, shouldAdvanceReturnStatus, CarrierReturnStatus } from '../modules/returns/return-tracking';
import { invalidateDashboardStatsCache } from './api-dashboard';

const router = Router();

/**
 * POST /api/webhooks/velocity or /webhooks/velocity
 *
 * Receives real-time shipment status change webhooks from Velocity Shipping.
 * Payload structure per Velocity documentation:
 * {
 *   event: "status_change",
 *   event_id: string,
 *   event_timestamp: string,
 *   data: {
 *     shipment_id: string,
 *     tracking_number: string,
 *     order_id: string,
 *     order_external_id: string,
 *     order_display_id: string,
 *     status: string,
 *     sub_status: string,
 *     carrier_name: string,
 *     estimated_delivery_date: string,
 *     delivered_at?: string,
 *     tracking_url?: string
 *   }
 * }
 */
export async function handleVelocityWebhook(req: Request, res: Response): Promise<void> {
  const eventId = req.body?.event_id;
  const eventType = req.body?.event || 'status_change';
  const data = req.body?.data;

  logger.info('Received Velocity webhook', {
    eventId,
    eventType,
    trackingNumber: data?.tracking_number,
    status: data?.status,
    subStatus: data?.sub_status,
  });

  // Check auth header: supports HMAC (x-velocity-signature) and API Key (x-api-key, Bearer token)
  const signature = (req.headers['x-velocity-signature'] ||
    req.headers['x-hmac-signature'] ||
    req.headers['x-signature']) as string | undefined;

  const apiKeyHeader = (req.headers['x-api-key'] ||
    req.headers['api-key'] ||
    req.headers['x-velocity-token']) as string | undefined;

  const authHeader = req.headers['authorization'] as string | undefined;
  const bearerToken = authHeader?.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : undefined;

  const queryKey = (req.query?.secret || req.query?.api_key) as string | undefined;
  const clientKey = apiKeyHeader || bearerToken || queryKey;

  const expectedSecret = config.velocity.webhookSecret;
  const expectedToken = config.velocity.apiToken;

  if (signature) {
    if (!velocityService.verifyWebhookSignature(req.body, signature)) {
      logger.warn('Velocity webhook HMAC signature verification failed', { eventId });
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }
  } else if (clientKey) {
    const matchSecret = expectedSecret && clientKey === expectedSecret;
    const matchToken = expectedToken && clientKey === expectedToken;
    if ((expectedSecret || expectedToken) && !matchSecret && !matchToken) {
      logger.warn('Velocity webhook API Key verification failed', { eventId });
      res.status(401).json({ error: 'Invalid webhook API Key' });
      return;
    }
  } else if (expectedSecret) {
    logger.warn('Velocity webhook missing required authentication header/secret', { eventId });
    res.status(401).json({ error: 'Missing webhook authentication' });
    return;
  }

  // Velocity expects a quick 200 OK within 5 seconds
  if (!data?.tracking_number) {
    res.status(200).json({ success: true, message: 'Ignored webhook without tracking_number' });
    return;
  }

  const trackingNumber = String(data.tracking_number).trim();
  const rawStatus = data.status || data.sub_status || 'in_transit';

  try {
    // 1. Locate the shipment
    let shipment = await prisma.shipment.findFirst({
      where: { waybillNumber: trackingNumber },
      include: { order: { include: { items: true } } },
    });

    // Fallback: match by external order ID or display ID if waybill not yet bound
    if (!shipment && (data.order_external_id || data.order_display_id)) {
      const orderRef = (data.order_external_id || data.order_display_id).trim();
      const order = await prisma.order.findFirst({
        where: {
          OR: [
            { shopifyOrderName: orderRef },
            { shopifyOrderName: `#${orderRef.replace('#', '')}` },
            { shopifyOrderId: orderRef },
          ],
        },
        include: { shipment: true, items: true },
      });

      if (order) {
        if (order.shipment) {
          if (order.shipment.waybillNumber && order.shipment.waybillNumber !== trackingNumber) {
            logger.warn('Velocity webhook ignored: matches superseded waybill on order with active shipment', {
              trackingNumber,
              activeWaybill: order.shipment.waybillNumber,
              orderName: order.shopifyOrderName,
              status: rawStatus,
            });
            res.status(200).json({
              success: true,
              message: 'Webhook received for superseded waybill, ignored to protect active shipment',
            });
            return;
          }
          // If the existing shipment record has no waybill assigned, bind the incoming tracking number
          if (!order.shipment.waybillNumber) {
            const incomingLabelUrl = typeof velocityService.extractLabelUrl === 'function'
              ? velocityService.extractLabelUrl(data)
              : data.label_url;
            const updatedShipment = await prisma.shipment.update({
              where: { id: order.shipment.id },
              data: {
                waybillNumber: trackingNumber,
                courier: 'Velocity',
                labelUrl: incomingLabelUrl || order.shipment.labelUrl || undefined,
                labelStoragePath: null,
              },
            });
            shipment = { ...updatedShipment, order } as any;
          } else {
            shipment = { ...order.shipment, order } as any;
          }
        } else {
          // Guard: if the order is already CANCELLED or REFUNDED, do not reopen it to DISPATCHED
          const isTerminated = ['CANCELLED', 'REFUNDED'].includes(order.status);

          const createdShipment = await prisma.shipment.create({
            data: {
              orderId: order.id,
              waybillNumber: trackingNumber,
              courier: 'Velocity',
              paymentMode: order.paymentMethod === 'COD' ? 'COD' : 'Pre-paid',
              codAmount: order.paymentMethod === 'COD' ? order.totalAmount || 0 : 0,
              status: isTerminated ? 'CANCELLED' : 'CREATED',
              trackingStatus: 'Label generated',
              labelUrl: data.label_url || undefined,
            },
          });
          if (!isTerminated) {
            await prisma.order.update({
              where: { id: order.id },
              data: { status: 'DISPATCHED', dispatchedAt: order.dispatchedAt || new Date() },
            });
          }
          shipment = { ...createdShipment, order } as any;
        }
      }
    }

    if (!shipment) {
      // Check if trackingNumber is a Return / Reverse AWB or Exchange Replacement AWB
      const returnRecord = await prisma.return.findFirst({
        where: {
          OR: [
            { returnWaybillNumber: trackingNumber },
            { exchangeForwardAwb: trackingNumber },
          ],
        },
        include: { order: { include: { items: true } } },
      });

      if (returnRecord) {
        const isForwardAwb = returnRecord.exchangeForwardAwb === trackingNumber;
        const mapped = velocityService.mapTrackingToShipmentStatus(rawStatus);

        if (isForwardAwb) {
          await prisma.return.update({
            where: { id: returnRecord.id },
            data: {
              exchangeForwardStatus: mapped.shipmentStatus === 'DELIVERED' ? 'DELIVERED' : 'IN_TRANSIT',
            },
          });
        } else {
          // Reverse shipment status update
          let carrierStatusForOrder: CarrierReturnStatus | null = null;
          if (mapped.shipmentStatus === 'CANCELLED') {
            carrierStatusForOrder = 'CANCELLED';
          } else if (mapped.shipmentStatus === 'PICKED_UP' || mapped.shipmentStatus === 'IN_TRANSIT') {
            carrierStatusForOrder = 'IN_TRANSIT';
          } else if (mapped.shipmentStatus === 'DELIVERED') {
            carrierStatusForOrder = 'QC_PENDING';
          }

          const canAdvance = carrierStatusForOrder
            ? shouldAdvanceReturnStatus(returnRecord.returnStatus, carrierStatusForOrder)
            : false;
          const newReturnStatus = canAdvance
            ? (carrierStatusForOrder === 'QC_PENDING' ? 'RECEIVED' : carrierStatusForOrder)
            : returnRecord.returnStatus;

          const hasActiveReplacement = Boolean(
            returnRecord.isExchange && (returnRecord.exchangeForwardAwb || returnRecord.exchangeForwardShipmentId)
          );
          const nextOrderStatus = canAdvance && carrierStatusForOrder
            ? orderStatusForReturn(carrierStatusForOrder, returnRecord.order.status, hasActiveReplacement)
            : null;

          await prisma.return.update({
            where: { id: returnRecord.id },
            data: {
              returnStatus: newReturnStatus as any,
              trackingStatus: mapped.description,
              trackingLocation: data.location || data.city || 'Velocity Hub',
              trackingUpdatedAt: new Date(),
              pickedUpAt: (mapped.shipmentStatus === 'PICKED_UP' || mapped.shipmentStatus === 'IN_TRANSIT') && !returnRecord.pickedUpAt ? new Date() : undefined,
              receivedAt: mapped.shipmentStatus === 'DELIVERED' && !returnRecord.receivedAt ? new Date() : undefined,
              ...(nextOrderStatus ? { order: { update: { status: nextOrderStatus as any } } } : {}),
            },
          });

          if (canAdvance && carrierStatusForOrder) {
            await notifyReturnProgress(returnRecord, carrierStatusForOrder, trackingNumber);
          }

          // Once reverse pickup is done (PICKED_UP / IN_TRANSIT / DELIVERED), provision the
          // ₹0 <OrderID>-EX-FWD order in Shopify and put it in the Ready to Dispatch tab.
          if (
            returnRecord.isExchange &&
            returnRecord.exchangeForwardStatus === 'PENDING' &&
            ['PICKED_UP', 'IN_TRANSIT', 'DELIVERED'].includes(mapped.shipmentStatus)
          ) {
            try {
              const { default: returnService } = await import('../modules/returns/return.service');
              const provisioned = await returnService.provisionExchangeForwardOrder(returnRecord.id, {
                requirePickupDone: true,
              });
              if (provisioned.created) {
                logger.info('Provisioned ₹0 Shopify exchange forward order into Dispatch tab after reverse pickup', {
                  orderId: returnRecord.orderId,
                  returnId: returnRecord.id,
                  exchangeOrderName: provisioned.exchangeOrderName,
                  shopifyOrderId: provisioned.shopifyOrderId,
                });
              }
            } catch (autoErr: any) {
              logger.error('Failed to provision exchange forward order after reverse pickup webhook', {
                returnId: returnRecord.id,
                error: autoErr.message,
              });
            }
          }
        }

        invalidateDashboardStatsCache();
        res.status(200).json({
          success: true,
          message: 'Velocity return/exchange tracking updated',
          returnId: returnRecord.id,
        });
        return;
      }

      logger.info('Velocity webhook: Shipment not found for tracking number', { trackingNumber });
      res.status(200).json({ success: true, message: 'Shipment not found in OMS, recorded' });
      return;
    }

    // 2. Map Velocity status to internal status
    const mapped = velocityService.mapTrackingToShipmentStatus(rawStatus);
    const oldShipmentStatus = shipment.status;
    const newShipmentStatus = mapped.shipmentStatus;

    // 3. Process status transition if status changed
    if (newShipmentStatus !== oldShipmentStatus) {
      // Use trackingService's transition handler to update order, send WhatsApp alerts, etc.
      const scanLocation = data.location || data.city || data.destination || data.origin || undefined;
      await (trackingService as any).handleStatusChange(
        shipment,
        oldShipmentStatus,
        newShipmentStatus,
        mapped.description,
        scanLocation
      );
    }

    // Velocity's not_picked leaves the stage unchanged, so it has its own message.
    if (mapped.description === 'Pickup Delayed' && shipment.order) {
      await notificationEngine.notifyForwardPickupDelayed(shipment.order, shipment);
    }

    // 4. Update shipment details (location, EDD, tracking history)
    const statedReason = velocityFailureReason(data);
    const failureReason = ['FAILED', 'RTO', 'RTO_DELIVERED'].includes(newShipmentStatus)
      ? betterReason(shipment.failureReason, statedReason)
      : null;
    await prisma.shipment.update({
      where: { id: shipment.id },
      data: {
        ...(failureReason ? { failureReason } : {}),
        courier: 'Velocity',
        trackingStatus: mapped.description,
        trackingUpdatedAt: new Date(),
        expectedDeliveryDate: data.estimated_delivery_date
          ? new Date(data.estimated_delivery_date)
          : undefined,
        labelUrl:
          (typeof velocityService.extractLabelUrl === 'function'
            ? velocityService.extractLabelUrl(data)
            : data.label_url) ||
          shipment.labelUrl ||
          undefined,
      },
    });

    // Archive official PDF label into Firebase Storage whenever missing or freshly pushed by webhook
    const incomingLabel = typeof velocityService.extractLabelUrl === 'function'
      ? velocityService.extractLabelUrl(data)
      : data.label_url;
    if (shipment.orderId && (!(shipment as any).labelStoragePath || incomingLabel)) {
      import('./api-helpers')
        .then(({ cacheOrderLabelPdf }) =>
          cacheOrderLabelPdf({
            orderId: shipment!.orderId,
            shipmentId: shipment!.id,
            waybill: trackingNumber,
            labelUrl: incomingLabel || shipment!.labelUrl,
            storagePath: (shipment as any).labelStoragePath,
            courier: 'Velocity',
            orderName: (shipment as any).order?.shopifyOrderName,
          })
        )
        .catch(() => undefined);
    }

    // 5. Add tracking log
    await prisma.trackingLog.create({
      data: {
        shipmentId: shipment.id,
        status: mapped.description,
        location: data.location || data.city || data.destination || data.origin || 'Velocity Hub',
        remark: statedReason || data.sub_status || data.status,
        scannedAt: data.delivered_at
          ? new Date(data.delivered_at)
          : req.body.event_timestamp
          ? new Date(req.body.event_timestamp)
          : new Date(),
      },
    }).catch(() => undefined);

    // 6. Record audit trail
    if (shipment.orderId) {
      await recordAccountTrailEvent({
        orderId: shipment.orderId,
        eventType: 'WEBHOOK_RECEIVED',
        actorType: 'SYSTEM',
        source: 'VELOCITY_WEBHOOK',
        status: 'COMPLETED',
        externalReference: trackingNumber,
        note: `Velocity webhook status: ${rawStatus} → ${mapped.description}`,
      }).catch((e) => logger.warn('Audit trail failed for Velocity webhook', { error: e.message }));
    }

    invalidateDashboardStatsCache();
    res.status(200).json({
      success: true,
      message: 'Status processed successfully',
      shipmentStatus: newShipmentStatus,
    });
  } catch (err: any) {
    logger.error('Error processing Velocity webhook', { error: err.message, trackingNumber });
    // Always return 200 so Velocity does not disable webhook due to consecutive 500 errors
    res.status(200).json({ success: false, error: err.message });
  }
}

router.post('/webhooks/velocity', handleVelocityWebhook);
router.post('/api/webhooks/velocity', handleVelocityWebhook);

export default router;
