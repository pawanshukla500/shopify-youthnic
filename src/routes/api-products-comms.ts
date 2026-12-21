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

// ─── Shopify Products & Listings Management (A-to-Z) ──────
// GET /api/products — List all products with search & filters
const handle_get_products = async (req: Request, res: Response): Promise<void> => {
  try {
    const { limit, status, title, product_type, vendor, page_info, since_id } = req.query;
    const result = await productService.listProducts({
      limit: limit ? parseInt(limit as string, 10) : 50,
      status: status as any,
      title: title as string,
      product_type: product_type as string,
      vendor: vendor as string,
      page_info: page_info as string,
      since_id: since_id ? parseInt(since_id as string, 10) : undefined,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/products/summary — Catalog KPI metrics
const handle_get_products_summary = async (_req: Request, res: Response): Promise<void> => {
  try {
    const summary = await productService.getProductSummary();
    res.json({ success: true, summary });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/products/:id — Single product detail with variants and stock
const handle_get_products_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const product = await productService.getProduct(req.params.id);
    res.json({ success: true, product });
  } catch (error: any) {
    const status = error.message.includes('not found') ? 404 : 500;
    res.status(status).json({ success: false, error: error.message });
  }
};

// POST /api/products — Create new product listing on Shopify
const handle_post_products = async (req: Request, res: Response): Promise<void> => {
  try {
    const { title, price, variants } = req.body;
    if (!title || (!price && (!variants || !variants.length))) {
      res.status(400).json({ success: false, error: 'Product title and pricing are required.' });
      return;
    }
    const product = await productService.createProduct(req.body);
    res.json({
      success: true,
      product,
      message: `Product "${product.title}" created successfully on Shopify!`,
    });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// PUT /api/products/:id — Update existing product listing
const handle_put_products_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const product = await productService.updateProduct(req.params.id, req.body);
    res.json({
      success: true,
      product,
      message: `Product "${product.title}" updated successfully on Shopify!`,
    });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// DELETE /api/products/:id — Delete product listing permanently
const handle_delete_products_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await productService.deleteProduct(req.params.id);
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// POST /api/products/:id/status — 1-click status toggle (active/draft/archived)
const handle_post_products_id_status = async (req: Request, res: Response): Promise<void> => {
  try {
    const { status } = req.body;
    if (!['active', 'draft', 'archived'].includes(status)) {
      res.status(400).json({ success: false, error: 'Invalid status. Must be active, draft, or archived.' });
      return;
    }
    const product = await productService.setProductStatus(req.params.id, status);
    res.json({
      success: true,
      product,
      message: `Product "${product.title}" status changed to ${status}.`,
    });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// POST /api/products/inventory/set — Set variant inventory quantity directly
const handle_post_products_inventory_set = async (req: Request, res: Response): Promise<void> => {
  try {
    const { inventoryItemId, available, locationId } = req.body;
    if (!inventoryItemId || available === undefined) {
      res.status(400).json({ success: false, error: 'inventoryItemId and available quantity are required.' });
      return;
    }
    const result = await productService.setVariantInventory(
      Number(inventoryItemId),
      Number(available),
      locationId ? Number(locationId) : undefined
    );
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// POST /api/products/:id/images — Add image to product
const handle_post_products_id_images = async (req: Request, res: Response): Promise<void> => {
  try {
    const { src, alt } = req.body;
    if (!src) {
      res.status(400).json({ success: false, error: 'Image URL (src) is required.' });
      return;
    }
    const image = await productService.addProductImage(req.params.id, src, alt);
    res.json({ success: true, image });
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// DELETE /api/products/:id/images/:imageId — Delete image from product
const handle_delete_products_id_images_imageId = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await productService.deleteProductImage(req.params.id, req.params.imageId);
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// ─── Consumer Email Communications & Resend ─────────────

// GET /api/communications/logs — List email logs
const handle_get_communications_logs = async (req: Request, res: Response): Promise<void> => {
  try {
    const { page, limit, orderId, templateType, status, converted, search } = req.query;
    const result = await emailLogService.getLogs({
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
      orderId: orderId ? Number(orderId) : undefined,
      templateType: templateType as string,
      status: status as string,
      converted: converted === 'true' ? true : converted === 'false' ? false : undefined,
      search: search as string,
    });
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/communications/stats — Aggregate stats for communications dashboard
const handle_get_communications_stats = async (_req: Request, res: Response): Promise<void> => {
  try {
    const stats = await emailLogService.getStats();
    res.json({ success: true, stats });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/communications/logs/:id — Single log details
const handle_get_communications_logs_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const log = await emailLogService.getLogById(Number(req.params.id));
    if (!log) {
      res.status(404).json({ success: false, error: 'Email log not found' });
      return;
    }
    res.json({ success: true, log });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/communications/send — Send an email notification (Delay, Transit, etc.)
const handle_post_communications_send = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      orderId,
      recipientEmail,
      recipientName,
      templateType,
      subject,
      delayReason,
      newEstimatedDelivery,
      currentLocation,
      customMessage,
    } = req.body;

    if (!templateType) {
      res.status(400).json({ success: false, error: 'templateType is required.' });
      return;
    }

    let targetEmail = recipientEmail;
    let targetName = recipientName;
    let orderData: any = null;

    if (orderId) {
      orderData = await prisma.order.findUnique({
        where: { id: Number(orderId) },
        include: { items: true, shipment: true },
      });
      if (orderData) {
        if (!targetEmail) targetEmail = orderData.customerEmail;
        if (!targetName) targetName = orderData.customerName;
      }
    }

    if (!targetEmail) {
      res.status(400).json({
        success: false,
        error: 'Recipient email address is required (none found on order or in request body).',
      });
      return;
    }

    const templateData = {
      orderName: orderData?.shopifyOrderName || (orderId ? `#${orderId}` : 'Customer Order'),
      customerName: targetName || 'Customer',
      recipientEmail: targetEmail,
      waybillNumber: orderData?.shipment?.waybillNumber || undefined,
      courier: orderData?.shipment?.courier || 'Delhivery Express',
      currentLocation: currentLocation || orderData?.shipment?.trackingLocation || 'In Transit Regional Hub',
      delayReason: delayReason || 'High seasonal transit volume & network rescheduling',
      newEstimatedDelivery: newEstimatedDelivery || 'Expected in 2-3 Business Days',
      items: orderData?.items?.map((item: any) => ({
        title: item.title,
        variantTitle: item.variantTitle,
        quantity: item.quantity,
        price: item.price,
        imageUrl: item.imageUrl,
      })),
      totalAmount: orderData?.totalAmount,
      paymentMethod: orderData?.paymentMethod || undefined,
      customerAddress: orderData
        ? `${orderData.customerAddress}, ${orderData.customerCity}, ${orderData.customerState} - ${orderData.customerPincode}`
        : undefined,
      customMessage,
    };

    const result = await resendService.sendEmail({
      to: targetEmail,
      templateType: templateType as EmailTemplateType,
      orderId: orderId ? Number(orderId) : null,
      data: templateData,
      subject,
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/communications/delayed-in-transit — Detect shipments overdue or delayed in transit
const handle_get_communications_delayed_in_transit = async (req: Request, res: Response): Promise<void> => {
  try {
    const daysThreshold = parseInt(req.query.days as string, 10) || 4;
    const now = new Date();

    // Query active shipments from orders that are DISPATCHED or IN_TRANSIT
    const candidateOrders = await prisma.order.findMany({
      where: {
        status: { in: ['DISPATCHED', 'IN_TRANSIT'] },
        shipment: { isNot: null },
      },
      include: {
        shipment: {
          include: {
            trackingLogs: {
              orderBy: { scannedAt: 'desc' },
              take: 1,
            },
          },
        },
        items: true,
        emailLogs: {
          where: {
            templateType: 'TRANSIT_DELAY',
            status: { in: ['PENDING', 'SENT', 'DELIVERED', 'SIMULATED'] },
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const delayedList = candidateOrders
      .map((order) => {
        const shipment = order.shipment!;
        const dispatchedDate = order.dispatchedAt || shipment.createdAt || order.createdAt;
        const daysInTransit = Math.max(
          1,
          Math.floor((now.getTime() - new Date(dispatchedDate).getTime()) / (1000 * 60 * 60 * 24))
        );

        const latestTrackingLog = shipment.trackingLogs[0] || null;
        const expectedDeliveryDate: string | null = shipment.expectedDeliveryDate
          ? shipment.expectedDeliveryDate.toISOString()
          : null;
        const isPastExpectedDate = expectedDeliveryDate ? new Date(expectedDeliveryDate) < now : false;
        const isLongTransit = daysInTransit >= daysThreshold;
        const latestRemark = latestTrackingLog?.remark || shipment.trackingStatus || null;
        const isCourierReportedDelay =
          /\b(delay(?:ed)?|exception|hold|held|misrout(?:e|ed|ing)|network|weather|operational|undelivered|failed|not delivered|customer unavailable|address issue)\b/i.test(
            `${shipment.trackingStatus || ''} ${latestRemark || ''}`
          );

        if (!isPastExpectedDate && !isLongTransit && !isCourierReportedDelay) {
          return null;
        }

        const daysOverdue = expectedDeliveryDate && isPastExpectedDate
          ? Math.max(1, Math.floor((now.getTime() - new Date(expectedDeliveryDate).getTime()) / (1000 * 60 * 60 * 24)))
          : (daysInTransit >= daysThreshold ? daysInTransit - daysThreshold + 1 : 0);

        const latestDelayEmail = order.emailLogs[0] || null;
        const alreadyNotified = Boolean(latestDelayEmail);

        return {
          orderId: order.id,
          shopifyOrderId: order.shopifyOrderId,
          shopifyOrderName: order.shopifyOrderName,
          customerName: order.customerName,
          customerEmail: order.customerEmail,
          customerPhone: order.customerPhone,
          totalAmount: order.totalAmount,
          waybillNumber: shipment.waybillNumber,
          courier: shipment.courier || 'Delhivery Express',
          currentLocation: shipment.trackingLocation || 'In Transit Regional Hub',
          status: shipment.status,
          latestRemark,
          latestScanStatus: latestTrackingLog?.status || shipment.trackingStatus || null,
          latestScanAt: latestTrackingLog?.scannedAt?.toISOString() || shipment.trackingUpdatedAt?.toISOString() || null,
          flaggedReason: isPastExpectedDate
            ? 'Past expected delivery date'
            : isCourierReportedDelay
            ? 'Delhivery reported a route delay or exception'
            : `In transit for ${daysInTransit} days`,
          expectedDeliveryDate,
          dispatchedAt: dispatchedDate,
          daysInTransit,
          daysOverdue,
          isPastExpectedDate,
          alreadyNotified,
          lastNotifiedAt: latestDelayEmail?.sentAt || latestDelayEmail?.createdAt || null,
          itemCount: order.items.length,
          items: order.items.map((i) => ({ title: i.title, quantity: i.quantity, price: i.price })),
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    res.json({
      success: true,
      totalDelayed: delayedList.length,
      unnotifiedCount: delayedList.filter((d) => !d.alreadyNotified && Boolean(d.customerEmail)).length,
      thresholdDays: daysThreshold,
      shipments: delayedList,
    });
  } catch (error: any) {
    logger.error('Error fetching delayed in-transit shipments:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/communications/notify-delayed-transit — Send in-transit delay notification from delivery@youthnic.com
const handle_post_communications_notify_delayed_transit = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderId, orderIds, revisedDelivery, delayReason, customMessage } = req.body;

    const targetOrderIds: number[] = Array.isArray(orderIds)
      ? orderIds.map(Number)
      : orderId
      ? [Number(orderId)]
      : [];

    if (targetOrderIds.length === 0) {
      res.status(400).json({ success: false, error: 'orderId or orderIds[] is required.' });
      return;
    }

    const results: any[] = [];

    for (const id of targetOrderIds) {
      const order = await prisma.order.findUnique({
        where: { id },
        include: { shipment: true, items: true },
      });

      if (!order) {
        results.push({ orderId: id, success: false, error: 'Order not found' });
        continue;
      }

      if (!order.customerEmail) {
        results.push({ orderId: id, success: false, error: 'Order has no customer email' });
        continue;
      }

      const shipment = order.shipment;
      const dispatchedDate = order.dispatchedAt || shipment?.createdAt || order.createdAt;
      const daysInTransit = Math.max(
        1,
        Math.floor((Date.now() - new Date(dispatchedDate).getTime()) / (1000 * 60 * 60 * 24))
      );

      const templateData = {
        orderName: order.shopifyOrderName,
        customerName: order.customerName,
        recipientEmail: order.customerEmail,
        waybillNumber: shipment?.waybillNumber || undefined,
        courier: shipment?.courier || 'Delhivery Express',
        currentLocation: shipment?.trackingLocation || 'In Transit Regional Hub',
        daysInTransit,
        delayReason: delayReason || 'Regional sorting hub congestion & linehaul schedule realignment',
        newEstimatedDelivery: revisedDelivery || 'Expected in 2-3 Business Days',
        items: order.items.map((i) => ({
          title: i.title,
          variantTitle: i.variantTitle,
          quantity: i.quantity,
          price: i.price,
          imageUrl: i.imageUrl,
        })),
        totalAmount: order.totalAmount,
        customMessage,
        trackingUrl: shipment?.waybillNumber
          ? (getTrackingUrl(shipment?.courier || (order as any).courierPartner, shipment.waybillNumber, shipment?.labelUrl) || `https://www.delhivery.com/track/package/${shipment.waybillNumber}`)
          : undefined,
      };

      const sendResult = await resendService.sendEmail({
        to: order.customerEmail,
        templateType: 'TRANSIT_DELAY',
        // Use the configured fromEmail so a one-line .env change updates
        // every code path that sends a transit-delay email.
        fromEmail: config.resend.fromEmail,
        replyTo: 'delivery@youthnic.com',
        orderId: order.id,
        data: templateData,
      });

      // Record to Firebase RTDB Customer History
      await firebaseService.syncCustomerHistory(order.customerEmail, {
        type: 'OUTBOUND_EMAIL',
        channel: 'EMAIL',
        title: `In-Transit Delay Notice: Order ${order.shopifyOrderName}`,
        description: `Shipment delayed in transit. Revised ETA: ${templateData.newEstimatedDelivery}. Delhivery AWB: ${shipment?.waybillNumber || 'N/A'}.`,
        timestamp: new Date().toISOString(),
        sender: config.resend.fromEmail,
        recipient: order.customerEmail,
        orderId: order.id,
        shopifyOrderName: order.shopifyOrderName,
        waybillNumber: shipment?.waybillNumber || undefined,
        status: sendResult.success ? 'SENT' : 'FAILED',
      });

      results.push({
        orderId: order.id,
        shopifyOrderName: order.shopifyOrderName,
        recipient: order.customerEmail,
        from: config.resend.fromEmail,
        success: sendResult.success,
        resendResult: sendResult,
      });
    }

    res.json({
      success: true,
      totalProcessed: results.length,
      successfulCount: results.filter((r) => r.success).length,
      results,
    });
  } catch (error: any) {
    logger.error('Failed to notify delayed in-transit shipments:', error);
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/communications/:id/convert — Mark a conversion event
const handle_post_communications_id_convert = async (req: Request, res: Response): Promise<void> => {
  try {
    const { action, metadata } = req.body;
    const updated = await emailLogService.recordConversion(Number(req.params.id), {
      action: action || 'MANUAL_CONVERSION',
      metadata,
    });
    res.json({ success: true, log: updated });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// GET /api/communications/track/:id — Tracking link click redirect & conversion recorder
const handle_get_communications_track_id = async (req: Request, res: Response): Promise<void> => {
  try {
    const redirectUrl = await emailLogService.trackClick(Number(req.params.id));
    res.redirect(redirectUrl);
  } catch (error: any) {
    res.redirect('https://youthnic2024.myshopify.com');
  }
};

// ─── Resend Settings & Diagnostics ──────────────────────

// GET /api/settings/resend/status — Ping Resend API and return diagnostics
const handle_get_settings_resend_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const status = await resendService.ping();
    res.json({ success: true, ...status });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /api/settings/resend/config — Update Resend credentials and save to .env
const handle_post_settings_resend_config = async (req: Request, res: Response): Promise<void> => {
  try {
    const { apiKey, fromEmail } = req.body;
    const result = await resendService.updateCredentials({ apiKey, fromEmail });
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ success: false, error: error.message });
  }
};

// POST /api/settings/resend/test — Send test email
const handle_post_settings_resend_test = async (req: Request, res: Response): Promise<void> => {
  try {
    const { to, templateType } = req.body;
    if (!to) {
      res.status(400).json({ success: false, error: 'Recipient email address (to) is required.' });
      return;
    }

    const testType = (templateType as EmailTemplateType) || 'TRANSIT_DELAY';
    const result = await resendService.sendEmail({
      to,
      templateType: testType,
      data: {
        orderName: '#26YOU5752',
        customerName: 'Test Recipient',
        waybillNumber: '30100810010054',
        courier: 'Delhivery Express',
        currentLocation: 'Delhivery transit hub',
        delayReason: 'Logistics routing transit check and high regional volume',
        newEstimatedDelivery: 'Within 2 business days',
        items: [
          {
            title: 'Navy Blue Floral Print Kurti with Farshi Salwar Set',
            variantTitle: 'Size: M',
            quantity: 1,
            price: 1499,
          },
        ],
        totalAmount: 1499,
        paymentMethod: 'COD',
        customerAddress: 'Surat Central Hub, Gujarat - 395002',
      },
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export function registerProductsCommsRoutes(router: Router): void {
  router.get('/products', handle_get_products);
  router.get('/products/summary', handle_get_products_summary);
  router.get('/products/:id', handle_get_products_id);
  router.post('/products', handle_post_products);
  router.put('/products/:id', handle_put_products_id);
  router.delete('/products/:id', handle_delete_products_id);
  router.post('/products/:id/status', handle_post_products_id_status);
  router.post('/products/inventory/set', handle_post_products_inventory_set);
  router.post('/products/:id/images', handle_post_products_id_images);
  router.delete('/products/:id/images/:imageId', handle_delete_products_id_images_imageId);
  router.get('/communications/logs', handle_get_communications_logs);
  router.get('/communications/stats', handle_get_communications_stats);
  router.get('/communications/logs/:id', handle_get_communications_logs_id);
  router.post('/communications/send', handle_post_communications_send);
  router.get('/communications/delayed-in-transit', handle_get_communications_delayed_in_transit);
  router.post('/communications/notify-delayed-transit', handle_post_communications_notify_delayed_transit);
  router.post('/communications/:id/convert', handle_post_communications_id_convert);
  router.get('/communications/track/:id', handle_get_communications_track_id);
  router.get('/settings/resend/status', handle_get_settings_resend_status);
  router.post('/settings/resend/config', handle_post_settings_resend_config);
  router.post('/settings/resend/test', handle_post_settings_resend_test);
}
