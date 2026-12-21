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

// ─── Delhivery ──────────────────────────────────────────

// Check pincode serviceability
const handle_get_delhivery_serviceability_pincode = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await delhiveryService.checkPincodeServiceability(req.params.pincode);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Get expected TAT between two pincodes
const handle_get_delhivery_tat = async (req: Request, res: Response): Promise<void> => {
  try {
    const { origin, destination, mot } = req.query;
    if (!origin || !destination) {
      res.status(400).json({ error: 'origin and destination query params are required' });
      return;
    }
    const result = await delhiveryService.getExpectedTAT(
      origin as string,
      destination as string,
      (mot as string) || 'S'
    );
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Generate/download shipping label for a waybill
const handle_get_delhivery_label_waybill = async (req: Request, res: Response): Promise<void> => {
  try {
    const labelUrl = await delhiveryService.generateLabel(req.params.waybill);
    res.json({ labelUrl });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Direct PDF download stream for a waybill shipping label.
// Also mirrors the PDF into Firebase Storage so the Order Detail page can render it
// even after Delhivery's signed URL expires (Delhivery URLs typically expire in 24h).
//
// If Delhivery returns no usable URL (manifest still propagating, transient API
// issue, archived label) we fall back to the printable 4R thermal HTML label
// instead of returning a bare 404 — operators want a printable label, not a JSON
// error.
const handle_get_delhivery_label_waybill_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const waybill = req.params.waybill;
    const labelUrl = await delhiveryService.generateLabel(waybill);
    if (!labelUrl || !labelUrl.startsWith('http')) {
      // Fall back to HTML printable label so operators always get something.
      const shipment = await prisma.shipment.findFirst({
        where: { waybillNumber: waybill },
        include: { order: { include: { items: true } } },
      });
      if (!shipment?.order) {
        res.status(404).json({
          error: 'Shipping label PDF not available for this waybill and no order found in our DB to render an HTML fallback.',
          waybill,
        });
        return;
      }
      logger.warn('Delhivery label PDF unavailable, falling back to HTML printable label', {
        waybill,
        orderId: shipment.order.id,
        orderName: shipment.order.shopifyOrderName,
      });
      const html = shippingLabelService.generatePrintableLabelPage(shipment.order as any, waybill);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', `inline; filename="delhivery-label-${waybill}.html"`);
      res.send(html);
      return;
    }
    let pdfBuffer: Buffer;
    try {
      pdfBuffer = await downloadLabelBytes(labelUrl);
    } catch (downloadErr: any) {
      logger.warn('Official label URL failed, falling back to printable HTML', {
        waybill,
        error: downloadErr.message,
      });
      const shipment = await prisma.shipment.findFirst({
        where: { waybillNumber: waybill },
        include: { order: { include: { items: true } } },
      });
      if (!shipment?.order) {
        res.status(404).json({
          error: 'Shipping label PDF expired and no order was found to render an HTML fallback.',
          waybill,
        });
        return;
      }
      const html = shippingLabelService.generatePrintableLabelPage(shipment.order as any, waybill);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Disposition', `inline; filename="delhivery-label-${waybill}.html"`);
      res.send(html);
      return;
    }
    const pdfResponse = { data: pdfBuffer };

    // Mirror into Firebase Storage so the URL is durable (delhivery signed URLs expire).
    // Best-effort — never block the operator download on a storage failure.
    try {
      const ship = await prisma.shipment.findFirst({
        where: { waybillNumber: waybill },
        select: { id: true, orderId: true, labelStoragePath: true },
      });
      if (ship && !ship.labelStoragePath) {
        const uploaded = await firebaseService.uploadOrderArtifact(
          ship.orderId,
          'label',
          Buffer.from(pdfResponse.data),
          'application/pdf',
          'pdf'
        );
        await prisma.shipment.update({
          where: { id: ship.id },
          data: { labelStoragePath: uploaded.path },
        });
        logger.info('Mirrored shipping label to Firebase Storage', {
          waybill,
          path: uploaded.path,
        });
      }
    } catch (mirrorErr: any) {
      logger.warn('Label Firebase mirror failed (non-fatal)', {
        waybill,
        error: mirrorErr.message,
      });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="delhivery-label-${waybill}.pdf"`);
    res.send(Buffer.from(pdfResponse.data));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// NOTE: Delhivery exposes NO wallet/ledger API (verified 2026-09-28: the
// api-bird wallet proxy hard-403s every B2C-token auth style, cl-api host is
// dead, and the portal docs list transactions as panel-only Download Ledger
// Excel). The manual CSV ledger was removed as not useful — check
// Delhivery ONE > Finances > Wallet for balance, spends, refunds & recharges.
// Per-AWB estimates still come from the live kinko rate API + local matrix.

// Update supported shipment fields
const handle_patch_delhivery_shipment_waybill_api_shipments_waybill = async (req: Request, res: Response): Promise<void> => {
  try {
    const waybill = req.params.waybill;
    const shipment = await prisma.shipment.findUnique({ where: { waybillNumber: waybill } });
    const isVel = isVelocityCourier(shipment?.courier, shipment?.labelUrl, waybill);

    let result: any;
    if (isVel) {
      result = await velocityService.updateOrder({
        awb: waybill,
        phone: Array.isArray(req.body.phone) ? req.body.phone[0] : req.body.phone,
        address: req.body.address,
        city: req.body.city,
        state: req.body.state,
        pincode: req.body.pincode,
      });
    } else {
      result = await delhiveryService.updateShipment(waybill, req.body);
    }

    if (shipment) await recordOrderAction(shipment.orderId, 'SHIPMENT_DETAILS_UPDATED', (req as AuthenticatedRequest).user, {
      note: `Delivery phone/address correction submitted to ${isVel ? 'Velocity' : 'Delhivery'}.`,
      status: result.success === false ? 'FAILED' : 'COMPLETED',
    });
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Update an e-way bill for a shipment
const handle_put_delhivery_shipment_waybill_ewaybill = async (req: Request, res: Response): Promise<void> => {
  try {
    const { invoiceNumber, ewaybillNumber } = req.body;
    if (!invoiceNumber || !ewaybillNumber) {
      res.status(400).json({ error: 'invoiceNumber and ewaybillNumber are required' });
      return;
    }
    const result = await delhiveryService.updateEwaybill(
      req.params.waybill,
      invoiceNumber,
      ewaybillNumber
    );
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Calculate approximate Delhivery shipping cost
const handle_get_delhivery_shipping_cost = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      mode,
      chargeableWeightGrams,
      originPincode,
      destinationPincode,
      shipmentStatus,
      paymentType,
      length,
      breadth,
      height,
      packageType,
    } = req.query;

    if (
      !mode ||
      !chargeableWeightGrams ||
      !originPincode ||
      !destinationPincode ||
      !shipmentStatus ||
      !paymentType
    ) {
      res.status(400).json({
        error:
          'mode, chargeableWeightGrams, originPincode, destinationPincode, shipmentStatus, and paymentType are required',
      });
      return;
    }

    const result = await delhiveryService.calculateShippingCost({
      mode: mode as 'E' | 'S',
      chargeableWeightGrams: Number(chargeableWeightGrams),
      originPincode: originPincode as string,
      destinationPincode: destinationPincode as string,
      shipmentStatus: shipmentStatus as 'Delivered' | 'RTO' | 'DTO',
      paymentType: paymentType as 'Pre-paid' | 'COD',
      length: length ? Number(length) : undefined,
      breadth: breadth ? Number(breadth) : undefined,
      height: height ? Number(height) : undefined,
      packageType: packageType as 'box' | 'flyer' | undefined,
    });
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Cancel a shipment within carrier's allowed status window
const handle_post_delhivery_shipment_waybill_cancel_api_shipments_waybill_cancel = async (req: Request, res: Response): Promise<void> => {
  try {
    const waybill = req.params.waybill;
    const shipment = await prisma.shipment.findUnique({ where: { waybillNumber: waybill } });
    if (!shipment) {
      res.status(404).json({ success: false, error: 'Shipment not found' });
      return;
    }

    if (shipment.status === 'OUT_FOR_DELIVERY' || shipment.status === 'DELIVERED') {
      res.status(409).json({
        success: false,
        error: `Cannot cancel shipment in status ${shipment.status}. Parcel is already out for delivery or delivered.`,
      });
      return;
    }

    const isVel = isVelocityCourier(shipment.courier, shipment.labelUrl, waybill);

    let success = false;
    if (isVel) {
      const velRes = await velocityService.cancelShipment(waybill);
      success = Boolean(velRes.success || velRes.cancelled);
    } else {
      success = await delhiveryService.cancelShipment(waybill);
    }

    if (success) {
      await prisma.$transaction([
        prisma.shipment.update({
          where: { id: shipment.id },
          data: { status: 'CANCELLED' },
        }),
        prisma.order.update({
          where: { id: shipment.orderId },
          data: {
            status: 'DISPATCH_PENDING',
            supportFlag: null,
            hasUrgentSupport: false,
          },
        }),
      ]);
      const resetOrder = await Promise.resolve(
        prisma.order.findUnique({
          where: { id: shipment.orderId },
          include: { shipment: true, returns: true },
        })
      ).catch(() => null);
      if (resetOrder) {
        await orderService.ensureDispatchThisTag(resetOrder).catch(() => undefined);
      }
    }

    await recordOrderAction(shipment.orderId, 'SHIPMENT_CANCEL_REQUESTED', (req as AuthenticatedRequest).user, {
      note: success
        ? `${isVel ? 'Velocity' : 'Delhivery'} accepted shipment cancellation. Order reset to DISPATCH_PENDING for re-routing.`
        : `${isVel ? 'Velocity' : 'Delhivery'} did not accept cancellation; parcel remains tracked.`,
      status: success ? 'COMPLETED' : 'REVIEW',
    });

    res.status(success ? 200 : 409).json(
      success
        ? { success: true, message: 'Shipment cancelled and order reset for re-routing.' }
        : { success: false, error: `${isVel ? 'Velocity' : 'Delhivery'} did not accept cancellation; keep tracking this parcel.` }
    );
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Download document (EPOD, signature, QC image, return image)
const handle_get_delhivery_document_waybill = async (req: Request, res: Response): Promise<void> => {
  try {
    const docType = (req.query.type as string) || 'EPOD';
    const result = await delhiveryService.downloadDocument(
      req.params.waybill,
      docType as any
    );
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Get EPOD details and viewing URL for an order
const handle_get_orders_id_epod = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });

    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    const shipment = order.shipment;
    if (!shipment || !shipment.waybillNumber) {
      res.status(400).json({ error: 'Order has no active shipment or waybill' });
      return;
    }
    const waybill = shipment.waybillNumber;

    // 1. If already uploaded to Firebase Cloud Storage, return the artifact URL directly
    if (shipment.epodStoragePath) {
      const bucketName = config.firebase.storageBucket || 'shopify-134b9.firebasestorage.app';
      const cleanPath = shipment.epodStoragePath.replace(/^gs:\/\/[^/]+\//, '');
      const epodUrl = `https://storage.googleapis.com/${bucketName}/${cleanPath}`;
      res.json({
        success: true,
        waybill,
        epodUrl,
        storagePath: shipment.epodStoragePath,
        receivedBy: shipment.epodReceivedBy,
        receivedAt: shipment.epodReceivedAt,
        status: shipment.status,
        source: 'firebase_storage',
      });
      return;
    }

    // 2. If not stored yet, attempt live fetch via Delhivery Document API
    try {
      const docFetcher = (await import('../modules/delhivery/delhivery-document-fetcher.service')).default;
      const fetchResult = await docFetcher.tryFetchArtifact(order.id, waybill, 'epod');
      if (fetchResult.uploaded && fetchResult.path) {
        const bucketName = config.firebase.storageBucket || 'shopify-134b9.firebasestorage.app';
        const cleanPath = fetchResult.path.replace(/^gs:\/\/[^/]+\//, '');
        const epodUrl = `https://storage.googleapis.com/${bucketName}/${cleanPath}`;
        res.json({
          success: true,
          waybill,
          epodUrl,
          storagePath: fetchResult.path,
          receivedBy: shipment.epodReceivedBy,
          receivedAt: shipment.epodReceivedAt || new Date(),
          status: shipment.status,
          source: 'delhivery_api_live',
        });
        return;
      }
    } catch (fetchErr: any) {
      logger.warn('Live EPOD fetch failed', { waybill, error: fetchErr.message });
    }

    // 3. Fallback: query Delhivery raw document endpoint directly
    try {
      const doc = await delhiveryService.downloadDocument(waybill, 'EPOD');
      res.json({
        success: Boolean(doc),
        waybill,
        document: doc,
        source: 'delhivery_raw',
        message: 'EPOD retrieved from Delhivery (not yet archived to Firebase)',
      });
    } catch (docErr: any) {
      res.status(404).json({
        success: false,
        error: 'EPOD document not yet generated or available from Delhivery',
      });
    }
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Take NDR action: RE-ATTEMPT | PICKUP_RESCHEDULE | DEFER_DLV (+deferredDate YYYY-MM-DD, ≤6d) | EDIT_DETAILS (+name/phone/address).
// Async — returns UPL id; check via GET /api/delhivery/ndr/:uplId. StatusCode gating (EOD-*/ST-108) readable from tracking.
const handle_post_delhivery_ndr = async (req: Request, res: Response): Promise<void> => {
  try {
    const { waybill, action, deferredDate, name, phone, address } = req.body;
    if (!waybill || !action) {
      res.status(400).json({ error: 'waybill and action are required' });
      return;
    }
    if (!['RE-ATTEMPT', 'PICKUP_RESCHEDULE', 'DEFER_DLV', 'EDIT_DETAILS'].includes(action)) {
      res.status(400).json({ error: 'action must be RE-ATTEMPT, PICKUP_RESCHEDULE, DEFER_DLV, or EDIT_DETAILS' });
      return;
    }
    const result = await delhiveryService.ndrAction(waybill, action, {
      deferredDate,
      name,
      phone,
      address,
    });
    if (!result.success && result.message) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Check NDR action (UPL) status
const handle_get_delhivery_ndr_uplId = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await delhiveryService.getNDRStatus(req.params.uplId);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Register a pickup warehouse (one-time; avoids "ClientWarehouse matching query doesn't exist" on manifest)
const handle_post_delhivery_warehouse = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, phone, city, pin, address, email } = req.body;
    if (!name || !phone || !city || !pin || !address || !email) {
      res.status(400).json({ error: 'name, phone, city, pin, address, and email are required' });
      return;
    }
    const result = await delhiveryService.createWarehouse(req.body);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.response?.data || error.message });
  }
};

// Update a registered pickup warehouse
const handle_put_delhivery_warehouse = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, ...updates } = req.body;
    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const result = await delhiveryService.updateWarehouse(name, updates);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.response?.data || error.message });
  }
};

// Fetch waybills in bulk (pre-fetch for later use)
const handle_post_delhivery_waybills_fetch = async (req: Request, res: Response): Promise<void> => {
  try {
    const { count } = req.body;
    if (!count || count > 10000) {
      res.status(400).json({ error: 'count is required and must be <= 10000' });
      return;
    }
    const waybills = await delhiveryService.fetchBulkWaybills(count);
    res.json({ waybills, count: waybills.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── Setup ───────────────────────────────────────────────

// Register Shopify webhooks (call once after deployment)
// Returns per-topic results so the Settings UI can show created/exists/failed.
const handle_post_setup_webhooks = async (_req: Request, res: Response): Promise<void> => {
  try {
    const results = await shopifyService.registerWebhooks();
    const failed = results.filter((r) => r.status === 'failed');
    res.json({
      success: failed.length === 0,
      results,
      appBaseUrl: config.appBaseUrl,
      https: /^https:\/\//i.test(config.appBaseUrl || ''),
      hint:
        'Shopify webhooks → ${config.appBaseUrl}/webhooks/shopify. ' +
        'Delhivery scan-push is manual: email lastmile-integration@delhivery.com with ${config.appBaseUrl}/webhooks/delhivery' +
        (config.delhivery.webhookSecret ? ' + your DELHIVERY_WEBHOOK_SECRET.' : '.'),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Webhook + Delhivery access status (no secrets leaked — booleans + counts only).
// Used by Settings UI and scripts/check-delhivery-access.ts.
const handle_get_setup_webhooks_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const base = (config.appBaseUrl || '').replace(/\/$/, '');
    const shopifyWebhooks = await shopifyService.listWebhooks();
    res.json({
      success: true,
      appBaseUrl: base,
      https: /^https:\/\//i.test(base),
      shopify: {
        expectedAddress: `${base}/webhooks/shopify`,
        topics: ['orders/create', 'orders/paid', 'orders/updated', 'orders/cancelled', 'refunds/create'],
        registered: shopifyWebhooks.map((w: any) => ({ topic: w.topic, address: w.address })),
        webhookSecretConfigured: Boolean(config.shopify.webhookSecret),
      },
      delhivery: {
        expectedAddress: `${base}/webhooks/delhivery`,
        // Manual registration via Delhivery integration team — no self-register API.
        setup: 'manual — email lastmile-integration@delhivery.com with the address above',
        apiTokenConfigured: Boolean(config.delhivery.apiToken),
        baseUrl: config.delhivery.baseUrl,
        pickupLocation: config.delhivery.pickupLocation,
        webhookSecretConfigured: Boolean(config.delhivery.webhookSecret),
        limits: {
          trackSingle: 'GET /api/v1/packages/json/?waybill= (retry 3x, 30s timeout)',
          trackBulk: 'max 50 waybills/request',
          trackingCronBatch: `${config.tracking.batchLimit} shipments/cycle, skip-fresh ${config.tracking.minIntervalMinutes}min`,
          webhookBatch: 'max 500 scans/request',
        },
      },
      whatsapp: {
        expectedAddress: `${base}/api/webhooks/whatsapp`,
        public: true,
        note: 'Exempted from Firebase auth; GET verifies hub.challenge, POST ingests inbound.',
      },
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export function registerDelhiveryRoutes(router: Router): void {
  router.get('/delhivery/serviceability/:pincode', handle_get_delhivery_serviceability_pincode);
  router.get('/delhivery/tat', handle_get_delhivery_tat);
  router.get('/delhivery/label/:waybill', handle_get_delhivery_label_waybill);
  router.get('/delhivery/label/:waybill/download', handle_get_delhivery_label_waybill_download);
  router.patch(['/delhivery/shipment/:waybill', '/api/shipments/:waybill'], handle_patch_delhivery_shipment_waybill_api_shipments_waybill);
  router.put('/delhivery/shipment/:waybill/ewaybill', handle_put_delhivery_shipment_waybill_ewaybill);
  router.get('/delhivery/shipping-cost', handle_get_delhivery_shipping_cost);
  router.post(['/delhivery/shipment/:waybill/cancel', '/api/shipments/:waybill/cancel'], handle_post_delhivery_shipment_waybill_cancel_api_shipments_waybill_cancel);
  router.get('/delhivery/document/:waybill', handle_get_delhivery_document_waybill);
  router.get('/orders/:id/epod', handle_get_orders_id_epod);
  router.post('/delhivery/ndr', handle_post_delhivery_ndr);
  router.get('/delhivery/ndr/:uplId', handle_get_delhivery_ndr_uplId);
  router.post('/delhivery/warehouse', handle_post_delhivery_warehouse);
  router.put('/delhivery/warehouse', handle_put_delhivery_warehouse);
  router.post('/delhivery/waybills/fetch', handle_post_delhivery_waybills_fetch);
  router.post('/setup/webhooks', handle_post_setup_webhooks);
  router.get('/setup/webhooks/status', handle_get_setup_webhooks_status);
}
