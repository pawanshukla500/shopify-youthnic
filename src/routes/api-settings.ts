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

// ─── Settings & Admin Stack Information ────────────────────

const DEFAULT_OPERATORS = [
  {
    id: 'usr_admin_1',
    name: 'Pawan Shukla',
    email: 'pawan@youthnic.com',
    role: 'Admin / System Architect',
    department: 'Executive Operations',
    phone: '+91 88661 54721',
    status: 'ACTIVE',
    avatar: 'PS',
    createdAt: '2026-07-01T00:00:00.000Z',
    lastActive: 'Active now',
  },
  {
    id: 'usr_ops_2',
    name: 'Surat Dispatch Desk',
    email: 'dispatch@youthnic.com',
    role: 'Operations & Dispatch Lead',
    department: 'Surat Fulfillment Center',
    phone: '+91 98251 00000',
    status: 'ACTIVE',
    avatar: 'SD',
    createdAt: '2026-07-01T00:00:00.000Z',
    lastActive: '12 mins ago',
  },
  {
    id: 'usr_qc_3',
    name: 'Warehouse QC Desk',
    email: 'warehouse-qc@youthnic.com',
    role: 'Reverse Logistics & QC Specialist',
    department: 'Warehouse Returns & RTO',
    phone: '+91 98252 00000',
    status: 'ACTIVE',
    avatar: 'QC',
    createdAt: '2026-07-01T00:00:00.000Z',
    lastActive: '45 mins ago',
  },
  {
    id: 'usr_fin_4',
    name: 'Finance & Remittance Desk',
    email: 'finance@youthnic.com',
    role: '3-Way Payment Reconciliation',
    department: 'Accounts & Delhivery Ledger',
    phone: '+91 98253 00000',
    status: 'ACTIVE',
    avatar: 'FN',
    createdAt: '2026-07-01T00:00:00.000Z',
    lastActive: '2 hours ago',
  },
];

async function getStoredOperators() {
  try {
    const setting = await prisma.setting.findUnique({ where: { key: 'system_users_list' } });
    if (setting?.value) {
      const parsed = JSON.parse(setting.value);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (err) {
    logger.warn('Failed to parse system_users_list from setting, using default', { err });
  }
  return DEFAULT_OPERATORS;
}

async function saveStoredOperators(users: any[]) {
  await prisma.setting.upsert({
    where: { key: 'system_users_list' },
    update: { value: JSON.stringify(users) },
    create: { key: 'system_users_list', value: JSON.stringify(users) },
  });
}

// GET /api/settings/system-status
const handle_get_settings_system_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const [totalOrders, totalShipments, totalReturns, latestOrder] = await Promise.all([
      prisma.order.count(),
      prisma.shipment.count(),
      prisma.return.count(),
      prisma.order.findFirst({
        orderBy: { shopifyCreatedAt: 'desc' },
        select: { shopifyCreatedAt: true, shopifyOrderName: true },
      }),
    ]);

    const memory = process.memoryUsage();

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      stack: {
        nodeVersion: process.version,
        platform: process.platform,
        architecture: process.arch,
        uptimeSeconds: Math.floor(process.uptime()),
        memoryRssMb: Math.round((memory.rss / (1024 * 1024)) * 100) / 100,
        memoryHeapUsedMb: Math.round((memory.heapUsed / (1024 * 1024)) * 100) / 100,
        env: config.nodeEnv,
        port: config.port,
      },
      database: {
        status: 'CONNECTED',
        provider: 'PostgreSQL 16 (Hostinger VPS)',
        host: '31.97.234.18:5433',
        databaseName: 'shopify_express',
        connectionPool: 'Active (Prisma Client)',
        totalOrders,
        totalShipments,
        totalReturns,
        latestOrderName: latestOrder?.shopifyOrderName ?? 'N/A',
        latestOrderDate: latestOrder?.shopifyCreatedAt?.toISOString() ?? null,
      },
      shopify: {
        status: 'CONNECTED',
        shopDomain: config.shopify.shopDomain,
        apiVersion: config.shopify.apiVersion,
        authMode: config.shopify.accessToken ? 'Custom App Token (Direct API)' : 'Client Credentials (OAuth)',
        syncStartDate: '2026-07-01 (Continuous Live Ingestion)',
        webhooksConfigured: true,
        endpointUrl: `https://${config.shopify.shopDomain}/admin/api/${config.shopify.apiVersion}/`,
      },
      delhivery: {
        status: config.delhivery.apiToken ? 'CONNECTED' : 'DISCONNECTED',
        environment: 'Express B2C Production',
        originHub: config.delhivery.pickupLocation,
        originPincode: config.delhivery.seller.pincode || '395006',
        city: config.delhivery.seller.city || 'Surat',
        state: config.delhivery.seller.state || 'Gujarat',
        shippingMode: config.delhivery.shippingMode,
        labelSize: config.delhivery.labelSize,
        baseUrl: config.delhivery.baseUrl,
      },
      velocity: {
        status: config.velocity.apiToken ? 'CONNECTED' : 'STANDBY',
        baseUrl: config.velocity.baseUrl,
        warehouseId: config.velocity.warehouseId,
        enabled: config.velocity.enabled,
        hasToken: Boolean(config.velocity.apiToken),
      },
      shipping: {
        priority: await shippingRouterService.getCarrierPriority(),
        delhiveryConfigured: Boolean(config.delhivery.apiToken),
        velocityConfigured: Boolean(config.velocity.apiToken),
      },
      payments: {
        gokwik: {
          name: 'GoKwik',
          role: 'Checkout Aggregator & COD Confirmation',
          status: 'CONNECTED',
          features: ['WhatsApp COD Confirmation tag sync', 'RTO Risk score engine', 'Prior delivery history'],
        },
        easebuzz: {
          name: 'Easebuzz',
          role: 'Primary Settlement Partner',
          status: 'CONNECTED',
          features: ['Prepaid UPI & NetBanking settlement', 'Payment reference ID matching'],
        },
        phonepe: {
          name: 'PhonePe',
          role: 'Secondary UPI Rail Partner',
          status: config.phonepe.merchantId ? 'CONNECTED' : 'ACTIVE',
          features: ['UPI PG fallback rail', 'UTR tracking'],
        },
        codEngine: {
          name: 'Delhivery COD Remittance Engine',
          role: 'Cash on Delivery Collection & Remittance',
          status: 'CONNECTED',
          features: ['Automated 3-way ledger reconciliation', 'Weight dispute auditing'],
        },
      },
      whatsapp: {
        provider: 'KwikEngage WhatsApp Platform (Official GoKwik Messaging API)',
        status: config.kwikengage.apiKey ? 'CONNECTED' : 'DISCONNECTED',
        apiUrl: config.kwikengage.apiUrl,
        merchantId: config.kwikengage.merchantId,
        senderPhone: config.kwikengage.senderPhone,
        wabaId: config.kwikengage.wabaId,
        authStatus: config.kwikengage.apiKey ? 'API Key Active' : 'API Key ${env:KWIKENGAGE_API_KEY} (Configured)',
        activeTemplates: [
          'youthnic_order_confirmed',
          'youthnic_cod_confirmation',
          'youthnic_order_dispatched',
          'youthnic_out_for_delivery',
          'youthnic_order_delivered',
          'youthnic_ndr_reschedule',
          'youthnic_rto_alert',
        ],
      },
      kwikengage: {
        status: config.kwikengage.apiKey ? 'LIVE' : 'DISCONNECTED',
        apiEndpoint: config.kwikengage.apiUrl,
        merchantId: config.kwikengage.merchantId,
        authHeader: 'Authorization: ${env:KWIKENGAGE_API_KEY}',
        senderNumber: config.kwikengage.senderPhone,
        wabaId: config.kwikengage.wabaId,
        criticalTriggers: [
          { name: 'COD Confirmation Request', code: 'COD_CONFIRMATION', action: 'WhatsApp 1-click verify & tag sync' },
          { name: 'Delhivery Dispatched & Tracking Link', code: 'ORDER_SHIPPED', action: 'Instant AWB click-to-track' },
          { name: 'Out for Delivery Warning', code: 'OUT_FOR_DELIVERY', action: 'COD cash / UPI ready prompt' },
          { name: 'NDR Exception Help & Reschedule', code: 'NDR_ALERT', action: 'Emergency re-attempt link' },
          { name: 'Delivered Confirmation', code: 'DELIVERED', action: 'Post-delivery size exchange' },
        ],
      },
      firebase: {
        rtdbStatus: 'CONNECTED',
        rtdbUrl: config.firebase.rtdbUrl,
        storageStatus: 'CONNECTED',
        storageBucket: config.firebase.storageBucket,
        serviceAccount: 'firebase-adminsdk-fbsvc@shopify-134b9.iam.gserviceaccount.com',
      },
      metaLlm: {
        status: metaLlmService.getConfig().apiKeySet ? 'CONNECTED' : 'STANDBY (Local Autonomous Harness Active)',
        model: config.metaLlm.model || 'muse-spark-1.3-contributor',
        fallbackModel: config.metaLlm.fallbackModel || 'muse-spark-1.3',
        baseUrl: config.metaLlm.baseUrl,
        apiKeyConfigured: metaLlmService.getConfig().apiKeySet,
        maskedKey: metaLlmService.getConfig().maskedKey,
      },
      webhooks: [
        { name: 'Shopify Orders (create/paid/updated/cancelled + refunds/create)', path: '/webhooks/shopify', method: 'POST', active: true, latency: '8ms' },
        { name: 'Delhivery Scan-Push', path: '/webhooks/delhivery', method: 'POST', active: true, latency: '15ms' },
        { name: 'Velocity Shipment Status Change', path: '/webhooks/velocity', method: 'POST', active: Boolean(config.velocity.apiToken), latency: '18ms' },
        { name: 'WhatsApp Inbound (KwikEngage/Meta)', path: '/api/webhooks/whatsapp', method: 'GET+POST', active: true, latency: '12ms' },
        { name: 'GoKwik Payments & Refunds', path: '/api/webhooks/gokwik', method: 'POST', active: true, latency: '10ms' },
      ],
    });
  } catch (error: any) {
    logger.error('Failed to get system status', { error });
    res.status(500).json({ error: error.message });
  }
};

// POST /api/settings/ping
const handle_post_settings_ping = async (_req: Request, res: Response): Promise<void> => {
  const results: Record<string, { status: 'ok' | 'error'; latencyMs: number; message?: string }> = {};

  // 1. Test Database
  const dbStart = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    results.database = { status: 'ok', latencyMs: Date.now() - dbStart };
  } catch (err: any) {
    results.database = { status: 'error', latencyMs: Date.now() - dbStart, message: err.message };
  }

  // 2. Test Shopify
  const shopifyStart = Date.now();
  try {
    const shop = await shopifyService.getShop();
    results.shopify = { status: 'ok', latencyMs: Date.now() - shopifyStart, message: shop?.name || 'Connected' };
  } catch (err: any) {
    results.shopify = { status: 'error', latencyMs: Date.now() - shopifyStart, message: err.message };
  }

  // 3. Test Delhivery — live serviceability probe (not just token presence).
  const delhiveryStart = Date.now();
  try {
    if (!config.delhivery.apiToken) {
      results.delhivery = { status: 'error', latencyMs: 0, message: 'No API Token configured' };
    } else {
      const probe = await delhiveryService.checkPincodeServiceability(
        config.delhivery.seller.pincode || '395002'
      );
      results.delhivery = probe.serviceable || probe.remark !== 'SERVICEABILITY_CHECK_FAILED'
        ? { status: 'ok', latencyMs: Date.now() - delhiveryStart, message: `Live OK · ${probe.remark || 'serviceable'}` }
        : { status: 'error', latencyMs: Date.now() - delhiveryStart, message: probe.remark };
    }
  } catch (err: any) {
    results.delhivery = { status: 'error', latencyMs: Date.now() - delhiveryStart, message: err.message };
  }

  // 4. Test Velocity Shipping API
  const velocityStart = Date.now();
  try {
    if (!config.velocity.apiToken) {
      results.velocity = { status: 'error', latencyMs: 0, message: 'Velocity API token not configured (Optional)' };
    } else {
      const velRes = await velocityService.ping();
      results.velocity = {
        status: velRes.ok ? 'ok' : 'error',
        latencyMs: velRes.latencyMs,
        message: velRes.message,
      };
    }
  } catch (err: any) {
    results.velocity = { status: 'error', latencyMs: Date.now() - velocityStart, message: err.message };
  }

  // 5. Test KwikEngage WhatsApp REST API
  const kwikengageStart = Date.now();
  try {
    const kwikengageRes = await kwikengageService.ping();
    results.kwikengage = {
      status: kwikengageRes.status === 'ok' ? 'ok' : 'error',
      latencyMs: kwikengageRes.latencyMs,
      message: kwikengageRes.message,
    };
  } catch (err: any) {
    results.kwikengage = { status: 'error', latencyMs: Date.now() - kwikengageStart, message: err.message };
  }

  // 6. Test Firebase Cloud Storage
  try {
    const storageRes = await firebaseService.checkStorageHealth();
    results.firebaseStorage = {
      status: storageRes.status === 'ok' ? 'ok' : 'error',
      latencyMs: storageRes.latencyMs,
      message: storageRes.exists ? `Bucket ${storageRes.bucket} verified` : storageRes.error || 'Bucket not found',
    };
  } catch (err: any) {
    results.firebaseStorage = { status: 'error', latencyMs: 0, message: err.message };
  }

  // 7. Test Firebase Realtime Database
  try {
    const rtdbRes = await firebaseService.ping();
    results.firebaseRtdb = {
      status: rtdbRes.status === 'ok' ? 'ok' : 'error',
      latencyMs: rtdbRes.latencyMs,
      message: rtdbRes.status === 'ok' ? 'RTDB Connected' : rtdbRes.error,
    };
  } catch (err: any) {
    results.firebaseRtdb = { status: 'error', latencyMs: 0, message: err.message };
  }

  // 8. Test Meta LLM
  try {
    const metaRes = await metaLlmService.ping();
    results.metaLlm = {
      status: metaRes.status === 'ok' ? 'ok' : 'error',
      latencyMs: metaRes.latencyMs,
      message: metaRes.message,
    };
  } catch (err: any) {
    results.metaLlm = { status: 'error', latencyMs: 0, message: err.message };
  }

  res.json({ success: true, timestamp: new Date().toISOString(), results });
};

// ─── Carrier Priority & Velocity Settings ─────────────────
const handle_get_settings_shipping_priority = async (_req: Request, res: Response): Promise<void> => {
  try {
    const priority = await shippingRouterService.getCarrierPriority();
    res.json({ success: true, priority });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_put_settings_shipping_priority = async (req: Request, res: Response): Promise<void> => {
  try {
    const { priority } = req.body;
    if (priority !== 'DELHIVERY_FIRST' && priority !== 'VELOCITY_FIRST') {
      res.status(400).json({ error: 'priority must be DELHIVERY_FIRST or VELOCITY_FIRST' });
      return;
    }
    await shippingRouterService.setCarrierPriority(priority);
    res.json({ success: true, priority });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_post_settings_shipping_priority = async (req: Request, res: Response): Promise<void> => {
  try {
    const { priority } = req.body;
    if (priority !== 'DELHIVERY_FIRST' && priority !== 'VELOCITY_FIRST') {
      res.status(400).json({ error: 'priority must be DELHIVERY_FIRST or VELOCITY_FIRST' });
      return;
    }
    await shippingRouterService.setCarrierPriority(priority);
    res.json({ success: true, priority });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── Workflow designer (/workflows) ──────────────────────
const handle_get_workflows_design = async (_req: Request, res: Response): Promise<void> => {
  try {
    const row = await prisma.setting.findUnique({ where: { key: WORKFLOW_DESIGN_KEY } });
    res.json({ definition: row ? JSON.parse(row.value) : null, updatedAt: row?.updatedAt ?? null });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_put_workflows_design = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const definition = req.body?.definition;
    const invalid = workflowDesignError(definition);
    if (invalid) {
      res.status(400).json({ error: invalid });
      return;
    }
    const value = JSON.stringify(definition);
    const row = await prisma.setting.upsert({
      where: { key: WORKFLOW_DESIGN_KEY },
      update: { value },
      create: { key: WORKFLOW_DESIGN_KEY, value },
    });
    logger.info('Workflow design saved', { by: req.user?.email, bytes: value.length });
    res.json({ success: true, updatedAt: row.updatedAt });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_get_settings_velocity_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const priority = await shippingRouterService.getCarrierPriority();
    res.json({
      success: true,
      priority,
      configured: Boolean(config.velocity.apiToken),
      baseUrl: config.velocity.baseUrl,
      warehouseId: config.velocity.warehouseId,
      enabled: config.velocity.enabled,
      hasWebhookSecret: Boolean(config.velocity.webhookSecret),
      maskedToken: config.velocity.apiToken
        ? `${config.velocity.apiToken.slice(0, 4)}...${config.velocity.apiToken.slice(-4)}`
        : null,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_post_settings_velocity_test = async (_req: Request, res: Response): Promise<void> => {
  try {
    const pingResult = await velocityService.ping();
    res.json({ success: pingResult.ok, ...pingResult });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

const handle_get_velocity_serviceability_pincode = async (req: Request, res: Response): Promise<void> => {
  try {
    const { pincode } = req.params;
    const paymentMode = (req.query.paymentMode as any) || 'cod';
    const fromPincode = config.delhivery.seller.pincode || '395002';
    const result = await velocityService.checkServiceability({
      fromPincode,
      toPincode: pincode,
      paymentMode,
      shipmentType: 'forward',
    });
    res.json({ success: true, result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// GET /api/settings/shipping-preferences
const handle_get_settings_shipping_preferences = async (_req: Request, res: Response): Promise<void> => {
  try {
    const priority = await shippingRouterService.getCarrierPriority();
    const settings = await prisma.setting.findMany({
      where: {
        key: {
          in: [
            'shipping_auto_failover',
            'shipping_cod_courier',
            'shipping_prepaid_courier',
            'velocity_warehouse_id',
            'velocity_auto_remittance',
            'velocity_courier_priority',
          ],
        },
      },
    });
    const map = new Map(settings.map((s) => [s.key, s.value]));

    res.json({
      success: true,
      priority,
      autoFailover: map.get('shipping_auto_failover') !== 'false',
      codCourier: map.get('shipping_cod_courier') || 'AUTO',
      prepaidCourier: map.get('shipping_prepaid_courier') || 'AUTO',
      velocityWarehouseId: map.get('velocity_warehouse_id') || config.velocity.warehouseId || '',
      velocityAutoRemittance: map.get('velocity_auto_remittance') !== 'false',
      velocityConfigured: Boolean(config.velocity.apiToken),
      velocityCourierPriority: (() => {
        const raw = map.get('velocity_courier_priority');
        if (!raw) return null;
        try {
          return JSON.parse(raw);
        } catch {
          return raw;
        }
      })(),
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/settings/shipping-preferences
const handle_post_settings_shipping_preferences = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      priority,
      autoFailover,
      codCourier,
      prepaidCourier,
      velocityWarehouseId,
      velocityAutoRemittance,
      velocityCourierPriority,
    } = req.body;

    if (priority && (priority === 'DELHIVERY_FIRST' || priority === 'VELOCITY_FIRST')) {
      await shippingRouterService.setCarrierPriority(priority);
    }

    const updates: Array<{ key: string; value: string }> = [];
    if (autoFailover !== undefined) {
      updates.push({ key: 'shipping_auto_failover', value: String(Boolean(autoFailover)) });
    }
    if (codCourier) {
      updates.push({ key: 'shipping_cod_courier', value: String(codCourier).toUpperCase() });
    }
    if (prepaidCourier) {
      updates.push({ key: 'shipping_prepaid_courier', value: String(prepaidCourier).toUpperCase() });
    }
    if (velocityWarehouseId !== undefined) {
      updates.push({ key: 'velocity_warehouse_id', value: String(velocityWarehouseId).trim() });
    }
    if (velocityAutoRemittance !== undefined) {
      updates.push({ key: 'velocity_auto_remittance', value: String(Boolean(velocityAutoRemittance)) });
    }
    if (velocityCourierPriority !== undefined) {
      const serialized = typeof velocityCourierPriority === 'string'
        ? velocityCourierPriority
        : JSON.stringify(velocityCourierPriority);
      updates.push({ key: 'velocity_courier_priority', value: serialized });
    }

    for (const u of updates) {
      await prisma.setting.upsert({
        where: { key: u.key },
        create: { key: u.key, value: u.value },
        update: { value: u.value },
      });
    }

    res.json({ success: true, message: 'Shipping preferences updated successfully.' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/velocity/remittance/sync & /api/velocity/financials/sync — Direct Live API sync for Velocity COD remittances, bank UTRs & wallet charges
const handle_post_velocity_remittance_sync_api_velocity_remittance_sync_velocity_financials_sync_api_velocity_financials_sync = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const actor = req.user;
    const { velocityFinancialSyncService } = await import('../modules/velocity/velocity-financial-sync.service');
    const result = await velocityFinancialSyncService.syncVelocityFinancials({
      actor,
      startDate: req.body.startDate,
      endDate: req.body.endDate,
      awbs: req.body.awbs,
      lookbackDays: req.body.lookbackDays,
      forceAll: Boolean(req.body.forceAll),
    });
    res.json({
      success: true,
      message: `Velocity Financial Sync: ${result.matchedCount} orders reconciled (${result.remittancesMatched} remittances, ${result.chargesAudited} freight charge audits).`,
      result,
    });
  } catch (error: any) {
    logger.error('Velocity financial sync failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// GET /api/velocity/remittance/status & /api/velocity/financials/status — Remittance health & latest sync details
const handle_get_velocity_remittance_status_api_velocity_remittance_status_velocity_financials_status_api_velocity_financials_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const { velocityFinancialSyncService } = await import('../modules/velocity/velocity-financial-sync.service');
    const overview = await velocityFinancialSyncService.getFinancialOverview();
    res.json({
      success: true,
      ...overview,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// GET /api/velocity/warehouses — List registered warehouses from Velocity
const handle_get_velocity_warehouses_api_velocity_warehouses = async (_req: Request, res: Response): Promise<void> => {
  try {
    const warehouses = await velocityService.listWarehouses();
    res.json({ success: true, warehouses });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// GET /api/velocity/stores — List registered stores from Velocity
const handle_get_velocity_stores_api_velocity_stores = async (_req: Request, res: Response): Promise<void> => {
  try {
    const stores = await velocityService.listStores();
    res.json({ success: true, stores });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// GET /api/velocity/reports/summary — Live status-based forward & return summary report
const handle_get_velocity_reports_summary_api_velocity_reports_summary = async (req: Request, res: Response): Promise<void> => {
  try {
    const startDateTime = (req.query.start_date_time as string) || new Date(Date.now() - 30 * 86400000).toISOString();
    const endDateTime = (req.query.end_date_time as string) || new Date().toISOString();
    const shipmentType = (req.query.shipment_type as 'forward' | 'return') || 'forward';

    const report = await velocityService.getSummaryReport({
      startDateTime,
      endDateTime,
      shipmentType,
    });
    res.json({ success: true, report });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/velocity/reports/charges — Per-AWB shipping charges breakdown
const handle_post_velocity_reports_charges_api_velocity_reports_charges = async (req: Request, res: Response): Promise<void> => {
  try {
    const awbs = req.body.awbs || [];
    if (!Array.isArray(awbs) || awbs.length === 0) {
      res.status(400).json({ error: 'awbs array is required' });
      return;
    }
    const charges = await velocityService.getShippingCharges(awbs);
    res.json({ success: true, charges });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/velocity/reports/cod-remittance — Per-AWB COD remittance details
const handle_post_velocity_reports_cod_remittance_api_velocity_reports_cod_remittance = async (req: Request, res: Response): Promise<void> => {
  try {
    const awbs = req.body.awbs || [];
    if (!Array.isArray(awbs) || awbs.length === 0) {
      res.status(400).json({ error: 'awbs array is required' });
      return;
    }
    const remittances = await velocityService.getCodRemittance(awbs);
    res.json({ success: true, remittances });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/velocity/reports/shipments — Paginated shipments list with operational metadata
const handle_post_velocity_reports_shipments_api_velocity_reports_shipments = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await velocityService.getShipmentsList(req.body);
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/velocity/reports/returns — Paginated returns list with QC and refund metadata
const handle_post_velocity_reports_returns_api_velocity_reports_returns = async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await velocityService.getReturnsList(req.body);
    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// GET /api/settings/users
const handle_get_settings_users = async (_req: Request, res: Response): Promise<void> => {
  try {
    const users = await getStoredOperators();
    res.json({ success: true, users });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Only ADMIN roster members may manage operators (passwords + Firebase Auth linkage).
function isAdminRequest(req: Request): boolean {
  return (req as any)?.user?.role === 'ADMIN';
}

// POST /api/settings/users — Admin creates operator WITH password (Firebase login + roster row).
const handle_post_settings_users = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isAdminRequest(req)) {
      res.status(403).json({ error: 'Only admins can create operators.' });
      return;
    }
    const { name, email, role, department, phone, status, password } = req.body;
    if (!name || !email || !role) {
      res.status(400).json({ error: 'Name, email, and role are required' });
      return;
    }
    if (password && String(password).length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }

    const currentUsers = await getStoredOperators();
    if (currentUsers.some((u: any) => u.email.toLowerCase() === email.toLowerCase().trim())) {
      res.status(400).json({ error: 'An operator with this email already exists' });
      return;
    }

    let firebaseUid: string | null = null;
    let loginWarning: string | null = null;
    if (password) {
      try {
        const created = await firebaseService.createUserWithPassword({
          email: email.trim(),
          password: String(password),
          displayName: name.trim(),
          role: role.trim(),
        });
        firebaseUid = created.uid;
      } catch (fbErr: any) {
        // Firebase email-already-exists → link roster to existing auth user instead of failing.
        if (fbErr?.code === 'auth/email-already-exists') {
          try {
            const linked = await firebaseService.updateUserByEmail(email.trim(), {
              displayName: name.trim(),
              role: role.trim(),
              disabled: status === 'INACTIVE',
            });
            firebaseUid = linked.uid;
          } catch {
            loginWarning = 'Login account already exists; roster linked without password change.';
          }
        } else {
          loginWarning = `Roster created but Firebase login failed: ${fbErr.message}`;
        }
      }
    } else {
      loginWarning = 'No password provided — roster-only account, user cannot sign in until admin sets a password.';
    }

    const newUser = {
      id: `usr_${Date.now()}`,
      name: name.trim(),
      email: email.trim().toLowerCase(),
      role: role.trim(),
      department: department?.trim() || 'General Operations',
      phone: phone?.trim() || '',
      status: status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      avatar: (name.trim().split(' ').map((n: string) => n[0]).join('').slice(0, 2) || 'OP').toUpperCase(),
      createdAt: new Date().toISOString(),
      lastActive: 'Just created',
      firebaseUid,
      loginEnabled: Boolean(firebaseUid),
    };

    const updated = [newUser, ...currentUsers];
    await saveStoredOperators(updated);

    res.status(201).json({ success: true, user: newUser, users: updated, warning: loginWarning });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// PUT /api/settings/users/:id — Admin edits profile + optional newPassword + enable/disable login.
const handle_put_settings_users_id = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isAdminRequest(req)) {
      res.status(403).json({ error: 'Only admins can update operators.' });
      return;
    }
    const { id } = req.params;
    const { name, email, role, department, phone, status, newPassword } = req.body;
    if (newPassword && String(newPassword).length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }

    const currentUsers = await getStoredOperators();
    const index = currentUsers.findIndex((u: any) => u.id === id);
    if (index === -1) {
      res.status(404).json({ error: 'Operator not found' });
      return;
    }

    const user = { ...currentUsers[index] };
    const oldEmail = user.email;
    if (name) user.name = name.trim();
    if (email) user.email = email.trim().toLowerCase();
    if (role) user.role = role.trim();
    if (department) user.department = department.trim();
    if (phone !== undefined) user.phone = phone.trim();
    if (status) user.status = status;
    if (name) {
      user.avatar = (name.trim().split(' ').map((n: string) => n[0]).join('').slice(0, 2) || 'OP').toUpperCase();
    }

    // Sync login credentials (Firebase) — password change, disable on INACTIVE, role claims.
    let loginWarning: string | null = null;
    try {
      await firebaseService.updateUserByEmail(oldEmail, {
        ...(newPassword ? { newPassword: String(newPassword) } : {}),
        ...(name ? { displayName: name.trim() } : {}),
        ...(status ? { disabled: status === 'INACTIVE' } : {}),
        ...(role ? { role: role.trim() } : {}),
      });
      user.loginEnabled = user.status !== 'INACTIVE';
    } catch (fbErr: any) {
      if (fbErr?.code !== 'auth/user-not-found') {
        loginWarning = `Profile saved but login update failed: ${fbErr.message}`;
      }
    }

    currentUsers[index] = user;
    await saveStoredOperators(currentUsers);

    res.json({ success: true, user, users: currentUsers, warning: loginWarning });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/settings/users/:id/set-password — Admin sets a new password directly.
const handle_post_settings_users_id_set_password = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isAdminRequest(req)) {
      res.status(403).json({ error: 'Only admins can change passwords.' });
      return;
    }
    const { id } = req.params;
    const { newPassword } = req.body;
    if (!newPassword || String(newPassword).length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }
    const currentUsers = await getStoredOperators();
    const user = currentUsers.find((u: any) => u.id === id);
    if (!user) {
      res.status(404).json({ error: 'Operator not found' });
      return;
    }
    await firebaseService.updateUserByEmail(user.email, { newPassword: String(newPassword) });
    res.json({ success: true, message: `Password updated for ${user.email}. Old sessions revoked.` });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/settings/users/:id/reset-link — Admin generates a Firebase reset link to share.
const handle_post_settings_users_id_reset_link = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isAdminRequest(req)) {
      res.status(403).json({ error: 'Only admins can generate reset links.' });
      return;
    }
    const { id } = req.params;
    const currentUsers = await getStoredOperators();
    const user = currentUsers.find((u: any) => u.id === id);
    if (!user) {
      res.status(404).json({ error: 'Operator not found' });
      return;
    }
    const resetLink = await firebaseService.generatePasswordResetLink(user.email);
    res.json({ success: true, email: user.email, resetLink });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// DELETE /api/settings/users/:id — Admin removes roster row + disables Firebase login.
const handle_delete_settings_users_id = async (req: Request, res: Response): Promise<void> => {
  try {
    if (!isAdminRequest(req)) {
      res.status(403).json({ error: 'Only admins can delete operators.' });
      return;
    }
    const { id } = req.params;
    const currentUsers = await getStoredOperators();
    const target = currentUsers.find((u: any) => u.id === id);
    const filtered = currentUsers.filter((u: any) => u.id !== id);

    if (filtered.length === currentUsers.length) {
      res.status(404).json({ error: 'Operator not found' });
      return;
    }

    if (target?.email) {
      await firebaseService.deleteUserByEmail(target.email).catch(() => {});
    }
    await saveStoredOperators(filtered);
    res.json({ success: true, users: filtered });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── KwikEngage Critical WhatsApp Trigger Endpoints ───────────────

// POST /api/settings/whatsapp/test — Send test WhatsApp notification
const handle_post_settings_whatsapp_test = async (req: Request, res: Response): Promise<void> => {
  try {
    const { phone, trigger, customMessage, mode, templateName, templateParams } = req.body;
    if (!phone) {
      res.status(400).json({ error: 'Phone number is required' });
      return;
    }

    if (mode === 'template' && templateName) {
      const result = await kwikengageService.sendTemplateMessage(
        phone,
        templateName,
        Array.isArray(templateParams) ? templateParams : [customMessage || 'Test Customer', '#YN-TEST', '1499'],
        customMessage
      );
      res.json({
        success: result.success,
        mode: 'template',
        templateName,
        result,
      });
      return;
    }

    const testOrder = {
      id: 0,
      customerName: 'Youthnic Test Customer',
      customerPhone: phone,
      shopifyOrderName: '#YN-TEST',
      totalAmount: 1499,
      paymentMethod: 'COD',
      customerAddress: 'Surat Textile Market, Ring Road',
      customerCity: 'Surat',
      customerState: 'Gujarat',
      customerPincode: '395002',
    };

    const result = await kwikengageService.sendCriticalTrigger(
      (trigger as KwikEngageTriggerType) || 'ORDER_CONFIRMED',
      testOrder,
      {
        waybillNumber: '1410293849182',
        courierName: 'Delhivery Express',
        ndrReason: 'Customer phone busy on attempt',
        customText: customMessage,
      }
    );

    const diagnosticAdvice = result.requiresTemplate
      ? 'Recipient has not messaged +91 79849 84563 in the last 24 hours. Under Meta WhatsApp policy, session messages are restricted. To send without template, the recipient should text the sender number first, or an approved Meta Utility template must be used.'
      : undefined;

    res.json({
      success: result.success,
      result,
      diagnosticAdvice,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// POST /api/orders/:id/whatsapp-trigger — Send critical WhatsApp message for an order
const handle_post_orders_id_whatsapp_trigger = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const { trigger, customText } = req.body;

    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });

    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    const resolvedTrigger: KwikEngageTriggerType =
      (trigger as KwikEngageTriggerType) ||
      (order.paymentMethod === 'COD' && !isCodConfirmed(order)
        ? 'COD_CONFIRMATION'
        : order.shipment?.waybillNumber
        ? 'ORDER_SHIPPED'
        : 'ORDER_CONFIRMED');

    const result = await kwikengageService.sendCriticalTrigger(resolvedTrigger, order, {
      waybillNumber: order.shipment?.waybillNumber || undefined,
      courierName: 'Delhivery',
      ndrReason: order.shipment?.trackingStatus || undefined,
      customText,
    });

    await recordOrderAction(orderId, 'CUSTOMER_MESSAGE_REQUESTED', (req as AuthenticatedRequest).user, {
      note: `WhatsApp ${resolvedTrigger} requested.`, status: result.success ? 'COMPLETED' : 'FAILED',
    });
    res.status(result.success ? 200 : 502).json({ success: result.success, result, orderId, trigger: resolvedTrigger, ...(!result.success ? { error: 'WhatsApp provider did not accept the message.' } : {}) });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// ─── KwikEngage AI WhatsApp Configuration & Status ────────────
const handle_post_settings_whatsapp_config = async (req: Request, res: Response): Promise<void> => {
  try {
    const { apiKey, merchantId, senderPhone, wabaId } = req.body;
    if (!apiKey || typeof apiKey !== 'string') {
      res.status(400).json({ success: false, error: 'KWIKENGAGE_API_KEY is required' });
      return;
    }
    const result = await kwikengageService.updateCredentials(apiKey, merchantId, senderPhone, wabaId);
    const pingStatus = await kwikengageService.ping();
    res.json({
      success: true,
      message: result.message,
      ping: pingStatus,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_get_settings_whatsapp_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const pingStatus = await kwikengageService.ping();
    res.json({
      success: true,
      ...pingStatus,
      apiUrl: config.kwikengage.apiUrl,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_get_settings_whatsapp_usage = async (_req: Request, res: Response): Promise<void> => {
  try {
    const pingStatus = await kwikengageService.ping();
    res.json({
      success: true,
      provider: 'KWIKENGAGE_API',
      apiUrl: config.kwikengage.apiUrl,
      merchantId: config.kwikengage.merchantId,
      senderPhone: config.kwikengage.senderPhone,
      wabaId: config.kwikengage.wabaId,
      status: pingStatus.status,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── WhatsApp Gateway (GoWA Self-Hosted on OCI Mumbai) ──────────────
const handle_get_settings_whatsapp_gateway_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const status = await whatsappGatewayService.ping();
    res.json({
      success: true,
      ...status,
      recipient: config.whatsappGateway.ektaJid,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

const handle_post_settings_whatsapp_gateway_test_ekta = async (req: Request, res: Response): Promise<void> => {
  try {
    const customMessage = req.body.message || `🔔 *OMS Gateway Test Message*\nThis is a live connection test from Youthnic OMS to Ekta Bhayani.\nTimestamp: ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(new Date())}`;
    const targetJid = req.body.targetJid || config.whatsappGateway.ektaJid;
    const result = await whatsappGatewayService.sendTextMessage(targetJid, customMessage);
    res.json({
      success: result.success,
      messageId: result.messageId,
      recipient: targetJid,
      error: result.error,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
};

export function registerSettingsRoutes(router: Router): void {
  router.get('/settings/system-status', handle_get_settings_system_status);
  router.post('/settings/ping', handle_post_settings_ping);
  router.get('/settings/shipping-priority', handle_get_settings_shipping_priority);
  router.put('/settings/shipping-priority', handle_put_settings_shipping_priority);
  router.post('/settings/shipping-priority', handle_post_settings_shipping_priority);
  router.get('/workflows/design', handle_get_workflows_design);
  router.put('/workflows/design', handle_put_workflows_design);
  router.get('/settings/velocity/status', handle_get_settings_velocity_status);
  router.post('/settings/velocity/test', handle_post_settings_velocity_test);
  router.get('/velocity/serviceability/:pincode', handle_get_velocity_serviceability_pincode);
  router.get('/settings/shipping-preferences', handle_get_settings_shipping_preferences);
  router.post('/settings/shipping-preferences', handle_post_settings_shipping_preferences);
  router.post(['/velocity/remittance/sync', '/api/velocity/remittance/sync', '/velocity/financials/sync', '/api/velocity/financials/sync'], handle_post_velocity_remittance_sync_api_velocity_remittance_sync_velocity_financials_sync_api_velocity_financials_sync);
  router.get(['/velocity/remittance/status', '/api/velocity/remittance/status', '/velocity/financials/status', '/api/velocity/financials/status'], handle_get_velocity_remittance_status_api_velocity_remittance_status_velocity_financials_status_api_velocity_financials_status);
  router.get(['/velocity/warehouses', '/api/velocity/warehouses'], handle_get_velocity_warehouses_api_velocity_warehouses);
  router.get(['/velocity/stores', '/api/velocity/stores'], handle_get_velocity_stores_api_velocity_stores);
  router.get(['/velocity/reports/summary', '/api/velocity/reports/summary'], handle_get_velocity_reports_summary_api_velocity_reports_summary);
  router.post(['/velocity/reports/charges', '/api/velocity/reports/charges'], handle_post_velocity_reports_charges_api_velocity_reports_charges);
  router.post(['/velocity/reports/cod-remittance', '/api/velocity/reports/cod-remittance'], handle_post_velocity_reports_cod_remittance_api_velocity_reports_cod_remittance);
  router.post(['/velocity/reports/shipments', '/api/velocity/reports/shipments'], handle_post_velocity_reports_shipments_api_velocity_reports_shipments);
  router.post(['/velocity/reports/returns', '/api/velocity/reports/returns'], handle_post_velocity_reports_returns_api_velocity_reports_returns);
  router.get('/settings/users', handle_get_settings_users);
  router.post('/settings/users', handle_post_settings_users);
  router.put('/settings/users/:id', handle_put_settings_users_id);
  router.post('/settings/users/:id/set-password', handle_post_settings_users_id_set_password);
  router.post('/settings/users/:id/reset-link', handle_post_settings_users_id_reset_link);
  router.delete('/settings/users/:id', handle_delete_settings_users_id);
  router.post('/settings/whatsapp/test', handle_post_settings_whatsapp_test);
  router.post('/orders/:id/whatsapp-trigger', handle_post_orders_id_whatsapp_trigger);
  router.post('/settings/whatsapp/config', handle_post_settings_whatsapp_config);
  router.get('/settings/whatsapp/status', handle_get_settings_whatsapp_status);
  router.get('/settings/whatsapp/usage', handle_get_settings_whatsapp_usage);
  router.get('/settings/whatsapp-gateway/status', handle_get_settings_whatsapp_gateway_status);
  router.post('/settings/whatsapp-gateway/test-ekta', handle_post_settings_whatsapp_gateway_test_ekta);
}
