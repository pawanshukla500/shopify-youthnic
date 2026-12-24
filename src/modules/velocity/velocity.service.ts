import axios, { AxiosInstance } from 'axios';
import crypto from 'crypto';
import { config } from '../../config';
import logger from '../../utils/logger';
import prisma from '../../database/prisma';
import { Order, OrderItem, ShipmentStatus } from '@prisma/client';
import { isPrepaidOrder } from '../orders/order-tabs';
import { isExpiredSignedUrl } from '../../utils/signed-url';

export function isVelocityLabelUrlCandidate(u: unknown): u is string {
  if (typeof u !== 'string') return false;
  const trimmed = u.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  // Never treat HTML carrier tracking pages as printable PDF labels
  return !/\/track(\/|$)/i.test(trimmed);
}

/**
 * Recursively extracts the first usable shipping-label PDF/document URL from any
 * Velocity API payload (`order-tracking`, `order-details`, `shipments`, webhooks).
 */
export function extractVelocityLabelUrl(payload: any): string | null {
  if (!payload) return null;
  if (typeof payload === 'string') {
    return isVelocityLabelUrlCandidate(payload) ? payload.trim() : null;
  }
  const visited = new Set<any>();
  const keys = [
    'label_url',
    'shipping_label_url',
    'labelUrl',
    'shippingLabelUrl',
    'label_pdf',
    'pdf_url',
    'label',
    'document_url',
  ];
  const walk = (node: any, depth: number): string | null => {
    if (!node || typeof node !== 'object' || visited.has(node) || depth > 4) return null;
    visited.add(node);
    if (Array.isArray(node)) {
      for (const entry of node) {
        const found = walk(entry, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const k of keys) {
      const val = (node as any)[k];
      if (isVelocityLabelUrlCandidate(val)) return val.trim();
    }
    for (const nestedKey of ['tracking_data', 'data', 'payload', 'result', 'order', 'shipment', 'packages', 'documents']) {
      if ((node as any)[nestedKey]) {
        const found = walk((node as any)[nestedKey], depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(payload, 0);
}

export const DEFAULT_VELOCITY_CARRIER_PRIORITY: Record<string, number> = {
  'ekart standard': 1,
  'ekart': 1,
  'bluedart standard': 2,
  'bluedart': 2,
  'delhivery standard': 3,
  'delhivery': 3,
  'amazon transportation': 4,
  'amazon standard 5kg': 5,
  'ats': 4,
  'amazon': 4,
  'xpressbees standard': 6,
  'xpressbees': 6,
  'dtdc standard': 7,
  'dtdc': 7,
  'shadowfax standard': 8,
  'shadowfax': 8,
  'bluedart air': 9,
};

export const VELOCITY_CARRIER_PRIORITY: Record<string, number> = DEFAULT_VELOCITY_CARRIER_PRIORITY;

export function getVelocityCarrierRank(
  identifier?: string | { name?: string; code?: string; id?: string },
  customPriority?: Record<string, number>
): number {
  if (!identifier) return 99;

  const priorityMap = customPriority || VELOCITY_CARRIER_PRIORITY;
  const names: string[] = [];

  if (typeof identifier === 'string') {
    const raw = identifier.trim().toLowerCase();
    if (raw) names.push(raw);
  } else if (typeof identifier === 'object') {
    if (identifier.name) names.push(identifier.name.trim().toLowerCase());
    if (identifier.code) names.push(identifier.code.trim().toLowerCase());
    if (identifier.id) names.push(identifier.id.trim().toLowerCase());
  }

  // Map known courier aliases bidirectionally so user settings using either "amazon" or "ats" match
  for (const n of [...names]) {
    if (n.includes('amazon') || n.includes('ats')) {
      if (!names.includes('amazon')) names.push('amazon');
      if (!names.includes('ats')) names.push('ats');
    }
    if (n.includes('bluedart') || n.includes('blue dart')) {
      if (!names.includes('bluedart')) names.push('bluedart');
    }
    if (n.includes('ekart') || n.includes('e-kart')) {
      if (!names.includes('ekart')) names.push('ekart');
    }
  }

  // Exact or pattern match: longer keys first so specific matches (e.g. 'amazon standard 5kg') precede generic 'amazon'
  const sortedKeys = Object.keys(priorityMap).sort((a, b) => b.length - a.length);
  for (const target of names) {
    for (const key of sortedKeys) {
      const k = key.toLowerCase();
      if (target === k || target.includes(k) || k.includes(target)) {
        return priorityMap[key];
      }
    }
  }
  return 99;
}

export const VELOCITY_PRIORITY_CARRIERS = [
  { id: 'CARR5H4WQY3PM', name: 'Ekart Standard', code: 'ekart' },
  { id: 'CAR2FZNOLGJ2X', name: 'Bluedart Standard', code: 'bluedart' },
  { id: 'CARO0ZZQH1H6U', name: 'Delhivery Standard', code: 'delhivery' },
  { id: 'CARPGK29DN9ZW', name: 'Amazon Transportation', code: 'ats' },
  { id: 'CARZB0CTTMHJD', name: 'Amazon Standard 5KG', code: 'ats' },
  { id: 'CARADCBTZMQMM', name: 'Xpressbees Standard', code: 'xpressbees' },
  { id: 'CAR0EPDPJXXL4', name: 'DTDC Standard', code: 'dtdc' },
  { id: 'CAR7RFCSBPAV7', name: 'Shadowfax Standard', code: 'shadowfax' },
  { id: 'CARISGEX1QMVB', name: 'Bluedart Air', code: 'bluedart' },
];

/**
 * Safely extracts human-readable carrier error details from Velocity responses,
 * preserving specific fields (e.g. unserviceable pincode, wallet balance, validation maps).
 */
export function extractVelocityErrorMessage(data: any, fallbackMessage?: string): string {
  if (!data) return fallbackMessage || "Unknown Velocity error";
  if (typeof data === "string") {
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === "object") {
        return extractVelocityErrorMessage(parsed, fallbackMessage);
      }
    } catch {
      return data;
    }
  }

  // 1. Direct message/detail fields - combine meta.message and meta.details if distinct so details are not lost
  const metaMsg = typeof data.meta?.message === 'string' ? data.meta.message.trim() : undefined;
  const metaDetails = typeof data.meta?.details === 'string' ? data.meta.details.trim() : undefined;
  let message: string | undefined;
  if (metaMsg && metaDetails && metaMsg !== metaDetails) {
    message = metaMsg + ' (' + metaDetails + ')';
  } else {
    message =
      metaDetails ||
      metaMsg ||
      data.message ||
      data.error ||
      data.detail ||
      data.payload?.message ||
      data.payload?.error ||
      data.result?.message;
  }

  // 2. Errors field (could be array or dictionary of field -> errors[] or field -> string)
  const rawErrors = data.meta?.errors || data.errors;
  let errorsFormatted: string | undefined;

  if (Array.isArray(rawErrors) && rawErrors.length > 0) {
    errorsFormatted = rawErrors
      .map((e: any) => (typeof e === "object" && e !== null ? extractVelocityErrorMessage(e) : String(e)))
      .join("; ");
  } else if (rawErrors && typeof rawErrors === "object") {
    const errorEntries = Object.entries(rawErrors).map(([field, errVal]) => {
      if (Array.isArray(errVal)) return field + ": " + errVal.join(", ");
      if (typeof errVal === "object" && errVal !== null) return field + ": " + JSON.stringify(errVal);
      return field + ": " + String(errVal);
    });
    if (errorEntries.length > 0) {
      errorsFormatted = errorEntries.join("; ");
    }
  }

  if (message && errorsFormatted && message !== errorsFormatted) {
    return message + " (" + errorsFormatted + ")";
  }
  if (errorsFormatted) return errorsFormatted;
  if (message) return typeof message === "object" ? JSON.stringify(message) : String(message);

  if (data.status_code || data.error_code) {
    return "Error code " + (data.status_code || data.error_code) + ": " + (data.status_message || fallbackMessage || "Operation failed");
  }

  return fallbackMessage || JSON.stringify(data);
}

export interface VelocityServiceabilityParams {
  fromPincode: string;
  toPincode: string;
  paymentMode: 'cod' | 'prepaid';
  shipmentType?: 'forward' | 'return';
}

export interface VelocityCourierOption {
  carrier_id: string;
  carrier_name: string;
  min_weight?: number;
  max_weight?: number;
  price?: number;
  expected_delivery_days?: number;
  zone?: string;
  cod_available?: boolean;
}

export interface VelocityServiceabilityResult {
  serviceable: boolean;
  zone?: string;
  couriers: VelocityCourierOption[];
  remark?: string;
  raw?: any;
}

export interface VelocityForwardOrderOptions {
  warehouseId?: string;
  pickupLocation?: string;
  carrierId?: string;
  length?: number;
  breadth?: number;
  height?: number;
  weight?: number;
}

export interface VelocityForwardShipmentResult {
  orderId: string;
  shipmentId: string;
  awbCode: string;
  courierName: string;
  courierCompanyId?: string;
  labelUrl: string;
  assignedDateTime?: string;
  charges?: any;
  raw?: any;
  status?: string;
}

export interface VelocityTrackingActivity {
  date: string;
  activity: string;
  location?: string;
  remark?: string;
}

export interface VelocityTrackingResult {
  awb: string;
  shipmentStatus: string;
  currentStatus: string;
  subStatus?: string | null;
  ndrReason?: string | null;
  attemptsCount?: number;
  subCarrier?: string | null;
  trackStatus?: string | null;
  trackUrl?: string;
  destination?: string;
  origin?: string;
  consigneeName?: string;
  pickupDate?: string;
  deliveredDate?: string;
  activities: VelocityTrackingActivity[];
  raw?: any;
}

export interface VelocityRatesParams {
  originPincode: string;
  destinationPincode: string;
  deadWeightGrams: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  paymentMethod: 'cod' | 'prepaid';
  shipmentValue?: number;
  journeyType?: 'forward' | 'return';
  qcApplicable?: boolean;
}

export interface VelocityReverseShipmentParams {
  orderId: string;
  orderDate?: string;
  carrierId?: string;
  forwardAwb?: string;
  storeName?: string;
  returnReason?: string;
  pickupCustomerName: string;
  pickupLastName?: string;
  pickupAddress: string;
  pickupAddress2?: string;
  pickupCity: string;
  pickupState: string;
  pickupCountry?: string;
  pickupPincode: string;
  pickupPhone: string;
  pickupEmail?: string;
  shippingCustomerName?: string;
  shippingAddress?: string;
  shippingCity?: string;
  shippingState?: string;
  shippingPincode?: string;
  shippingPhone?: string;
  warehouseId?: string;
  items: Array<{
    name: string;
    sku: string;
    units: number;
    selling_price: number;
    discount?: number;
    qc_enable?: boolean;
    qc_product_name?: string;
    qc_product_image?: string;
  }>;
  totalAmount: number;
  length?: number;
  breadth?: number;
  height?: number;
  weight?: number;
}

export interface VelocityShippingChargeItem {
  eventType: string;
  transactionType: string;
  amountWithoutGst: number;
  amountWithGst: number;
}

export interface VelocityShippingChargeEntry {
  trackingNumber: string;
  charges?: VelocityShippingChargeItem[];
  error?: string;
}

export interface VelocityCodRemittanceEntry {
  trackingNumber: string;
  deliveryDate?: string | null;
  codAmount?: number;
  remittanceDate?: string | null;
  utrNo?: string | null;
  error?: string;
}

/** Extract every Velocity order identifier variant (display_id, external_id, order_id, etc.) from a shipment item. */
export function extractVelocityShipmentOrderIds(attr: any): string[] {
  if (!attr || typeof attr !== 'object') return [];
  const candidates = [
    attr.order?.display_id,
    attr.order?.external_id,
    attr.order?.order_id,
    attr.order?.reference_id,
    attr.display_id,
    attr.external_id,
    attr.order_id,
    attr.channel_order_id,
    attr.reference_number,
    attr.reference_id,
  ];
  return Array.from(new Set(candidates.map((v) => String(v || '').trim()).filter(Boolean)));
}

/** True when a Velocity tracking payload has real scan events or an explicit carrier status (not synthetic fallback). */
export function hasRealVelocityTrackingData(tracked?: VelocityTrackingResult | null): boolean {
  if (!tracked) return false;
  if (Array.isArray(tracked.activities) && tracked.activities.length > 0) return true;
  const rawTrack: any = tracked.raw || {};
  const rawMain: any = (Array.isArray(rawTrack.shipment_track) ? rawTrack.shipment_track[0] : null) || {};
  const explicitStatus = String(
    rawTrack.shipment_status || rawMain.current_status || rawTrack.current_status || rawTrack.status || ''
  ).trim();
  return Boolean(explicitStatus) && !/^(unknown|not[\s_-]*found|error|invalid)$/i.test(explicitStatus);
}

/**
 * Velocity Shipping API Client & Integration Service
 * Base URL: https://shazam.velocity.in
 *
 * Provides full integration with Velocity Shipping:
 * - Serviceability checking
 * - Forward order orchestration (creates order, assigns best courier, manifests, generates AWB & label)
 * - Order tracking (single & bulk)
 * - Shipment cancellation
 * - Reverse pickup order orchestration
 * - Shipping rate calculation
 * - Webhook HMAC verification
 */
export class VelocityService {
  private client: AxiosInstance;

  constructor() {
    const createFn = typeof (axios as any).create === 'function'
      ? (axios as any).create.bind(axios)
      : () => ({
          get: (url: string, c: any) => (axios as any).get?.(url, c),
          post: (url: string, d: any, c: any) => (axios as any).post?.(url, d, c),
          interceptors: { request: { use: () => {} }, response: { use: () => {} } },
          defaults: { headers: {} },
        });

    this.client = createFn({
      baseURL: config.velocity.baseUrl || 'https://shazam.velocity.in',
      headers: {
        'Accept': 'application/json',
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });

    if (this.client.interceptors?.request?.use) {
      this.client.interceptors.request.use((reqConfig) => {
        const token = config.velocity.apiToken;
        if (!token) {
          throw new Error(
            'VELOCITY_API_TOKEN is not configured. Add your Velocity API token in Settings or environment variables.'
          );
        }
        // Ensure Bearer prefix is handled cleanly (Velocity supports Bearer <token>)
        const authValue = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
        reqConfig.headers['Authorization'] = authValue;
        return reqConfig;
      });
    }
  }

  /**
   * Load effective carrier priority map from DB settings or default.
   * Enables dynamic priority reconfiguration at any time without redeployment.
   */
  async getEffectiveCarrierPriority(): Promise<Record<string, number>> {
    try {
      const setting = await prisma.setting.findUnique({
        where: { key: 'velocity_courier_priority' },
      });
      if (setting?.value) {
        const parsed = JSON.parse(setting.value);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const map: Record<string, number> = {};
          parsed.forEach((item: string, idx: number) => {
            map[item.toLowerCase().trim()] = idx + 1;
          });
          return map;
        }
        if (typeof parsed === 'object' && parsed !== null) {
          return parsed;
        }
      }
    } catch {
      // ignore & use default
    }
    return VELOCITY_CARRIER_PRIORITY;
  }

  /**
   * Load effective priority carriers list (with dynamic DB setting override if present).
   */
  async getEffectivePriorityCarriers(): Promise<Array<{ id: string; name: string; code: string }>> {
    try {
      const setting = await prisma.setting.findUnique({
        where: { key: 'velocity_priority_carriers' },
      });
      if (setting?.value) {
        const parsed = JSON.parse(setting.value);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // ignore & use default
    }
    return VELOCITY_PRIORITY_CARRIERS;
  }

  /**
   * Diagnostic probe for connection testing
   */
  async ping(): Promise<{ ok: boolean; message: string; latencyMs: number }> {
    const start = Date.now();
    try {
      // Probe serviceability for a default pincode pair (Surat to Mumbai)
      const res = await this.checkServiceability({
        fromPincode: config.delhivery.seller.pincode || '395002',
        toPincode: '400001',
        paymentMode: 'prepaid',
      });
      return {
        ok: res.serviceable || (res.couriers && res.couriers.length > 0) || Boolean(res.zone),
        message: res.serviceable
          ? `Connected · Serviceable (${res.couriers.length} couriers)`
          : `Connected · Zone ${res.zone || 'OK'}`,
        latencyMs: Date.now() - start,
      };
    } catch (err: any) {
      return { ok: false, message: err.message || 'Connection failed', latencyMs: Date.now() - start };
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 1. PINCODE SERVICEABILITY
  // ═══════════════════════════════════════════════════════════

  /**
   * Check serviceability between origin and destination pincodes
   * POST /custom/api/v1/serviceability
   */
  async checkServiceability(params: VelocityServiceabilityParams): Promise<VelocityServiceabilityResult> {
    try {
      const response = await this.client.post('/custom/api/v1/serviceability', {
        from: params.fromPincode.trim(),
        to: params.toPincode.trim(),
        payment_mode: params.paymentMode.toLowerCase(),
        shipment_type: params.shipmentType || 'forward',
      });

      const data = response.data;
      const resObj = data?.result || data?.data || data;
      const rawCouriers = resObj?.serviceability_results || resObj?.couriers || [];
      const zone = resObj?.zone || data?.zone;
      const isExplicitlyServiceable = resObj?.serviceable === true || data?.status === 'SUCCESS' || data?.success === true;

      const couriers: VelocityCourierOption[] = (Array.isArray(rawCouriers) ? rawCouriers : []).map((c: any) => ({
        carrier_id: String(c.carrier_id ?? c.id ?? c.courier_id ?? c.code ?? '').trim(),
        carrier_name: String(c.carrier_name ?? c.name ?? c.courier_name ?? 'Velocity Partner').trim(),
        min_weight: c.min_weight != null ? Number(c.min_weight) : undefined,
        max_weight: c.max_weight != null ? Number(c.max_weight) : undefined,
        price: c.price != null ? Number(c.price) : c.freight_charge != null ? Number(c.freight_charge) : undefined,
        expected_delivery_days: c.expected_delivery_days != null ? Number(c.expected_delivery_days) : c.tat != null ? Number(c.tat) : undefined,
        zone: c.zone || zone,
        cod_available: c.cod_available !== undefined ? Boolean(c.cod_available) : params.paymentMode === 'cod',
      }));

      if (couriers.length > 0 || isExplicitlyServiceable) {
        return {
          serviceable: true,
          zone,
          couriers,
          remark: couriers.length > 0 ? 'Serviceable' : 'Pincode serviceable',
          raw: data,
        };
      }

      return {
        serviceable: false,
        couriers: [],
        remark: data?.meta?.message || data?.meta?.details || data?.message || resObj?.remark || 'Serviceability check failed',
        raw: data,
      };
    } catch (error: any) {
      logger.warn('Velocity serviceability check failed', {
        from: params.fromPincode,
        to: params.toPincode,
        error: error.response?.data || error.message,
      });
      return {
        serviceable: false,
        couriers: [],
        remark: error.response?.data?.meta?.message || error.response?.data?.meta?.details || error.response?.data?.message || error.message,
      };
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 2. FORWARD SHIPMENT CREATION (ORCHESTRATION)
  // ═══════════════════════════════════════════════════════════

  /**
   * Create and manifest forward shipment using single-step orchestration
   * POST /custom/api/v1/forward-order-orchestration
   */
  /**
   * Search Velocity for an existing order/shipment under connected store (youthnic2024).
   * Used before forward orchestration to avoid duplicate manifestations and link
   * pre-synced shipments directly.
   */
  async findExistingShipment(
    baseOrderId: string,
    shopifyOrderName: string
  ): Promise<VelocityForwardShipmentResult | null> {
    const cleanName = shopifyOrderName.replace(/^#/, '');
    const idsToSearch = Array.from(new Set([baseOrderId, shopifyOrderName, cleanName]));

    for (const id of idsToSearch) {
      try {
        const details = await this.getForwardOrderDetails({ orderId: id });
        const p = details?.payload || details?.data || details?.result || details;
        const awb = p?.awb_code || p?.awb || p?.tracking_number;
        const orderStatus = String(p?.status || p?.shipment_status || p?.order_status || '').toUpperCase();
        const isTerminal = ['CANCELLED', 'CANCELED', 'DELIVERED', 'RTO_DELIVERED', 'RTO', 'RETURNED', 'LOST', 'FAILED'].includes(orderStatus) || orderStatus.startsWith('RTO');
        if (awb && !isTerminal) {
          logger.info('Found existing Velocity order via order-details under youthnic2024', {
            orderId: id,
            awb,
          });
          return {
            orderId: p.order_id || id,
            shipmentId: String(p.shipment_id || p.order_id || p.id || ''),
            awbCode: String(awb).trim(),
            courierName: 'Velocity',
            courierCompanyId: p.courier_company_id || p.carrier_id,
            labelUrl: extractVelocityLabelUrl(p) || '',
            assignedDateTime: p.assigned_date_time?.date || p.assigned_date_time,
            charges: p.charges,
            raw: details,
            status: orderStatus,
          };
        }
      } catch (err: any) {
        const status = err.response?.status || err.status || err.statusCode;
        const isAuthOrOutage = (status && (status === 401 || status === 403 || status === 429 || status >= 500)) || (!status && /timeout|network|econn|enotfound|rate limit/i.test(err.message));
        if (isAuthOrOutage) {
          throw new Error(`Velocity order details lookup temporarily unavailable (${status || 'network'}): ${err.message}`);
        }
      }
    }

    try {
      const listRes = await this.getShipmentsList({ search: cleanName });
      const items = listRes.data || [];
      const match = items.find((item: any) => {
        const attr = item?.attributes || item || {};
        const dId = String(attr.order?.display_id || attr.order?.external_id || attr.order_id || '').trim().toLowerCase();
        const target = cleanName.toLowerCase();
        const hasAwb = Boolean(attr.tracking_number || attr.awb_code || attr.awb);
        const itemStatus = String(attr.status || attr.shipment_status || item.status || '').toUpperCase();
        const isTerminal = ['CANCELLED', 'CANCELED', 'DELIVERED', 'RTO_DELIVERED', 'RTO', 'RETURNED', 'LOST', 'FAILED'].includes(itemStatus) || itemStatus.startsWith('RTO');
        return hasAwb && !isTerminal && (dId === target || dId === '#' + target || dId.replace(/^#/, '') === target);
      });

      if (match) {
        const attr = match.attributes || match;
        const awb = String(attr.tracking_number || attr.awb_code || attr.awb).trim();
        const itemStatus = String(attr.status || attr.shipment_status || match.status || '').toUpperCase();
        logger.info('Found existing Velocity order via shipments list search under youthnic2024', {
          search: cleanName,
          awb,
        });
        return {
          orderId: baseOrderId,
          shipmentId: String(attr.shipment_id || attr.id || ''),
          awbCode: awb,
          courierName: 'Velocity',
          courierCompanyId: attr.carrier?.id || attr.carrier_id,
          labelUrl: extractVelocityLabelUrl(attr) || '',
          assignedDateTime: attr.assigned_date_time || attr.created_at,
          charges: attr.charges,
          raw: match,
          status: itemStatus,
        };
      }
    } catch (err: any) {
      const status = err.response?.status || err.status || err.statusCode;
      const isAuthOrOutage = (status && (status === 401 || status === 403 || status === 429 || status >= 500)) || (!status && /timeout|network|econn|enotfound|rate limit/i.test(err.message));
      if (isAuthOrOutage) {
        throw new Error(`Velocity search temporarily unavailable (${status || 'network'}): ${err.message}`);
      }
      logger.warn('Velocity findExistingShipment search non-fatal failure', {
        search: cleanName,
        error: err.message,
      });
    }

    return null;
  }

  /**
   * Finds any non-cancelled Velocity shipment for external OMS (e.g. OMS Guru) reconciliation.
   * Unlike findExistingShipment, this ALSO matches shipments already in terminal delivery/RTO
   * states, checks direct AWB order-details/tracking, and searches multiple candidate order IDs.
   */
  hasRealTrackingData(tracked?: VelocityTrackingResult | null): boolean {
    return hasRealVelocityTrackingData(tracked);
  }

  async findShipmentForReconciliation(params: {
    candidateOrderIds: string[];
    shopifyOrderName: string;
    knownAwb?: string | null;
  }): Promise<VelocityForwardShipmentResult | null> {
    const cleanName = params.shopifyOrderName.replace(/^#/, '').trim();
    const knownAwb = (params.knownAwb || '').trim();
    const idsToSearch = Array.from(
      new Set(
        [
          ...(params.candidateOrderIds || []),
          params.shopifyOrderName,
          cleanName,
          cleanName ? `#${cleanName}` : '',
        ]
          .map((v) => String(v || '').trim())
          .filter(Boolean)
      )
    );

    const parseOrderPayload = (details: any, fallbackOrderId: string): VelocityForwardShipmentResult | null => {
      const p = details?.payload || details?.data || details?.result || details;
      if (!p || typeof p !== 'object') return null;
      const awb = String(p?.awb_code || p?.awb || p?.tracking_number || '').trim();
      const orderStatus = String(p?.status || p?.shipment_status || p?.order_status || '').toUpperCase();
      if (!awb || ['CANCELLED', 'CANCELED'].includes(orderStatus)) return null;
      return {
        orderId: String(p.order_id || fallbackOrderId),
        shipmentId: String(p.shipment_id || p.order_id || p.id || ''),
        awbCode: awb,
        courierName: 'Velocity',
        courierCompanyId: p.courier_company_id || p.carrier_id,
        labelUrl: extractVelocityLabelUrl(p) || '',
        assignedDateTime: p.assigned_date_time?.date || p.assigned_date_time,
        charges: p.charges,
        raw: details,
        status: orderStatus || 'READY_FOR_PICKUP',
      };
    };

    if (knownAwb) {
      try {
        const byAwb = await this.getForwardOrderDetails({ awb: knownAwb });
        const parsed = parseOrderPayload(byAwb, cleanName);
        if (parsed) return parsed;
      } catch {
        // Continue to orderId / shipments list / direct tracking checks
      }
    }

    for (const id of idsToSearch) {
      try {
        const details = await this.getForwardOrderDetails({ orderId: id });
        const parsed = parseOrderPayload(details, id);
        if (parsed) return parsed;
      } catch {
        // Non-fatal per-identifier lookup
      }
    }

    const normalizedTargets = new Set(idsToSearch.map((id) => id.replace(/^#/, '').toLowerCase()));
    const searchTerms = Array.from(new Set([knownAwb, cleanName].filter(Boolean)));
    for (const term of searchTerms) {
      try {
        const listRes = await this.getShipmentsList({ search: term });
        const items = Array.isArray(listRes?.data) ? listRes.data : [];
        const match = items.find((item: any) => {
          const attr = item?.attributes || item || {};
          const itemAwb = String(attr.tracking_number || attr.awb_code || attr.awb || '').trim();
          if (!itemAwb) return false;
          const itemStatus = String(attr.status || attr.shipment_status || item.status || '').toUpperCase();
          if (['CANCELLED', 'CANCELED'].includes(itemStatus)) return false;
          if (knownAwb && itemAwb.toLowerCase() === knownAwb.toLowerCase()) return true;
          return extractVelocityShipmentOrderIds(attr).some((rawId) =>
            normalizedTargets.has(rawId.replace(/^#/, '').toLowerCase())
          );
        });
        if (match) {
          const attr = match.attributes || match;
          const awb = String(attr.tracking_number || attr.awb_code || attr.awb).trim();
          const itemStatus = String(attr.status || attr.shipment_status || match.status || 'READY_FOR_PICKUP').toUpperCase();
          const matchedOrderId = extractVelocityShipmentOrderIds(attr)[0] || cleanName;
          return {
            orderId: matchedOrderId,
            shipmentId: String(attr.shipment_id || attr.id || ''),
            awbCode: awb,
            courierName: 'Velocity',
            courierCompanyId: attr.carrier?.id || attr.carrier_id,
            labelUrl: extractVelocityLabelUrl(attr) || '',
            assignedDateTime: attr.assigned_date_time || attr.created_at,
            charges: attr.charges,
            raw: match,
            status: itemStatus,
          };
        }
      } catch (err: any) {
        logger.debug('Velocity reconciliation shipments list search skipped', { term, error: err.message });
      }
    }

    if (knownAwb) {
      try {
        const tracked = await this.trackShipment(knownAwb);
        const rawTrack: any = tracked?.raw || {};
        const rawMain: any = (Array.isArray(rawTrack.shipment_track) ? rawTrack.shipment_track[0] : null) || {};
        const explicitStatus = String(
          rawTrack.shipment_status || rawMain.current_status || rawTrack.current_status || rawTrack.status || ''
        ).trim();
        const statusStr = String(explicitStatus || tracked?.shipmentStatus || tracked?.currentStatus || '').trim();
        if (hasRealVelocityTrackingData(tracked)) {
          return {
            orderId: cleanName,
            shipmentId: '',
            awbCode: knownAwb,
            courierName: 'Velocity',
            labelUrl: extractVelocityLabelUrl(rawTrack) || '',
            raw: tracked,
            status: statusStr.toUpperCase() || 'IN_TRANSIT',
          };
        }
      } catch {
        // Not a Velocity-tracked AWB
      }
    }

    return null;
  }

  async createForwardShipment(
    order: Order & { items: OrderItem[] },
    options?: VelocityForwardOrderOptions
  ): Promise<VelocityForwardShipmentResult> {
    const isCod =
      !isPrepaidOrder(order as any) ||
      (order.paymentMethod || '').toUpperCase().includes('COD') ||
      (order.paymentMethod || '').toLowerCase().includes('cash');

    const warehouseId = options?.warehouseId || config.velocity.warehouseId || 'WHGSYR';
    const pickupLocation =
      options?.pickupLocation ||
      (config.velocity as any).pickupLocation ||
      config.delhivery.pickupLocation ||
      'Surat Warehouse';
    const storeName = config.shopify.shopDomain?.replace('.myshopify.com', '') || 'youthnic2024';

    // Split customer name into first & last name
    const rawName = (order.customerName || 'Customer').trim();
    const nameParts = rawName.split(/\s+/);
    const firstName = nameParts[0] || 'Customer';
    const lastName = nameParts.slice(1).join(' ') || '.';

    // Normalize phone (Velocity requires 10 digit Indian number)
    let phone = (order.customerPhone || '').replace(/\D/g, '');
    if (phone.length === 12 && phone.startsWith('91')) {
      phone = phone.substring(2);
    }
    if (phone.length > 10) {
      phone = phone.slice(-10);
    }
    if (phone.length < 10) {
      phone = '9999999999';
    }

    // Dimensions: default to single-piece or multi-piece settings
    const itemCount = order.items?.length || 1;
    const length = options?.length ?? (itemCount > 1 ? config.delhivery.multiItemLengthCm : config.delhivery.singleItemLengthCm);
    const breadth = options?.breadth ?? (itemCount > 1 ? config.delhivery.multiItemBreadthCm : config.delhivery.singleItemBreadthCm);
    const height = options?.height ?? (itemCount > 1 ? config.delhivery.multiItemHeightCm : config.delhivery.singleItemHeightCm);
    // Velocity weight is in KG (e.g. 0.35 or 0.4)
    const weightKg = options?.weight ?? ((itemCount > 1 ? 500 : 350) / 1000);

    // Order date in YYYY-MM-DD HH:mm format
    const now = new Date();
    const orderDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    // Map line items
    const orderItems = (order.items && order.items.length > 0)
      ? order.items.map((item) => ({
          name: (item.title || 'Product').substring(0, 100),
          sku: item.sku || `SKU-${item.id}`,
          units: Math.max(1, item.quantity || 1),
          selling_price: Math.max(1, Math.round(item.price || 0)),
          discount: 0,
        }))
      : [
          {
            name: order.shopifyOrderName,
            sku: `ORD-${order.id}`,
            units: 1,
            selling_price: Math.max(1, Math.round(order.totalAmount || 0)),
            discount: 0,
          },
        ];

    const customerAddress = (order.customerAddress || 'Address').substring(0, 200);
    const customerCity = order.customerCity || 'City';
    const customerState = order.customerState || 'State';
    const customerCountry = order.customerCountry || 'India';
    const customerPincode = order.customerPincode?.trim() || '000000';
    const totalAmount = Math.max(1, Math.round(order.totalAmount || 0));

    // Order ID for Velocity: Shopify orders synced into Velocity use the exact display_id (e.g. #26YOU6001).
    // If order already had a cancelled shipment and is being re-routed, append rerun suffix to allow clean Velocity allocation.
    const baseOrderId = order.shopifyOrderName.startsWith('#')
      ? order.shopifyOrderName
      : `#${order.shopifyOrderName}`;
    let hasCancelledShipment = Boolean(
      (order as any).shipment?.status === 'CANCELLED' && (order as any).shipment?.waybillNumber
    );
    if (!hasCancelledShipment && order.id) {
      try {
        const existingShipment = await prisma.shipment.findUnique({ where: { orderId: order.id } });
        if (existingShipment?.status === 'CANCELLED' && existingShipment?.waybillNumber) {
          hasCancelledShipment = true;
        }
      } catch {
        // non-fatal DB query fallback
      }
    }
    const orderId = hasCancelledShipment ? `${baseOrderId}-R1` : baseOrderId;

    // Carrier priority list: 1. Ekart Standard, 2. Bluedart Standard, 3. Delhivery Standard, 4. Amazon Transportation, 5. Amazon Standard 5KG, etc.
    const priorityCarriers = await this.getEffectivePriorityCarriers();
    let carriersToTry: string[] = [];
    if (options?.carrierId) {
      carriersToTry.push(options.carrierId);
      const chosenIndex = priorityCarriers.findIndex((p) => p.id === options.carrierId);
      if (chosenIndex >= 0) {
        // Fall forward only to downstream priority carriers, never backwards to a higher-ranked one
        for (let idx = chosenIndex + 1; idx < priorityCarriers.length; idx++) {
          carriersToTry.push(priorityCarriers[idx].id);
        }
      } else {
        for (const p of priorityCarriers) {
          if (!carriersToTry.includes(p.id)) carriersToTry.push(p.id);
        }
      }
    } else {
      carriersToTry = priorityCarriers.map((p) => p.id);
      carriersToTry.push('');
    }

    let lastError: any = null;

    try {
      for (let i = 0; i < carriersToTry.length; i++) {
        const candidateCarrierId = carriersToTry[i];

        const payload: any = {
          order_id: orderId,
          external_id: order.shopifyOrderId ? String(order.shopifyOrderId) : orderId,
          store_name: storeName,
          order_date: orderDateStr,
          carrier_id: candidateCarrierId || undefined,
          billing_customer_name: firstName,
          billing_last_name: lastName,
          billing_address: customerAddress,
          billing_city: customerCity,
          billing_state: customerState,
          billing_country: customerCountry,
          billing_pincode: customerPincode,
          billing_phone: phone,
          billing_email: order.customerEmail || undefined,
          shipping_is_billing: true,
          shipping_customer_name: firstName,
          shipping_last_name: lastName,
          shipping_address: customerAddress,
          shipping_city: customerCity,
          shipping_state: customerState,
          shipping_country: customerCountry,
          shipping_pincode: customerPincode,
          shipping_phone: phone,
          shipping_email: order.customerEmail || undefined,
          pickup_location: pickupLocation,
          warehouse_id: warehouseId,
          order_items: orderItems,
          payment_method: isCod ? 'COD' : 'PREPAID',
          payment_mode: isCod ? 'cod' : 'prepaid',
          cod_amount: isCod ? totalAmount : 0,
          cod_collectible: isCod ? totalAmount : 0,
          sub_total: totalAmount,
          total_discount: Math.round(order.totalDiscounts || 0),
          length,
          breadth,
          height,
          weight: weightKg,
          request_pickup: true,
          print_label: true,
        };

        logger.info('Creating Velocity forward shipment', {
          orderId: order.id,
          shopifyOrderName: order.shopifyOrderName,
          warehouseId,
          carrierId: candidateCarrierId || 'AUTO_DEFAULT',
          paymentMethod: payload.payment_method,
          paymentMode: payload.payment_mode,
          codAmount: payload.cod_amount,
          attempt: i + 1,
          totalCandidates: carriersToTry.length,
        });

        try {
          const response = await this.client.post('/custom/api/v1/forward-order-orchestration', payload);
          const data = response.data;

          const isSuccess = data?.status === 1 || data?.status === 'SUCCESS' || data?.success === true || Boolean(data?.payload) || Boolean(data?.data);
          const p = data?.payload || data?.data || data?.result;

          if (isSuccess && p && (p.awb_code || p.awb)) {
            const awbCode = p.awb_code || p.awb;
            return {
              orderId: p.order_id || payload.order_id,
              shipmentId: String(p.shipment_id || p.order_id || ''),
              awbCode,
              courierName: 'Velocity',
              courierCompanyId: p.courier_company_id || p.carrier_id,
              labelUrl: extractVelocityLabelUrl(p) || '',
              assignedDateTime: p.assigned_date_time?.date || p.assigned_date_time,
              charges: p.charges,
              raw: data,
            };
          }

          const errMsg = extractVelocityErrorMessage(data, 'Velocity shipment creation failed');
          throw new Error(`Velocity shipment creation failed: ${errMsg}`);
        } catch (err: any) {
          lastError = err;
          const errPayload = err.response?.data;
          const errStr = JSON.stringify(errPayload || err.message || '');
          const isUnserviceableCarrier =
            errStr.includes('NO_SERVICE_FOR_DESTINATION') ||
            errStr.includes('ALL_CARRIERS_FAILED') ||
            errStr.includes('A-306') ||
            errStr.includes('not serviceable');

          if (isUnserviceableCarrier && i < carriersToTry.length - 1) {
            logger.warn('Velocity candidate carrier unserviceable, falling forward to next preference', {
              attemptedCarrierId: candidateCarrierId,
              nextCarrierId: carriersToTry[i + 1],
              pincode: customerPincode,
            });
            continue;
          }

          throw err;
        }
      }

      throw lastError || new Error('All Velocity candidate couriers failed');
    } catch (error: any) {
      if (typeof error.message === 'string' && error.message.startsWith('Velocity error')) {
        throw error;
      }
      const respData = error.response?.data;
      const status = error.response?.status;
      const extractedMsg = extractVelocityErrorMessage(respData, error.message);
      logger.error('Velocity forward shipment creation error', {
        orderId: order.id,
        status,
        data: respData,
        error: extractedMsg,
      });
      const finalMsg = status
        ? `Velocity error (${status}): ${extractedMsg}`
        : (extractedMsg.startsWith('Velocity') ? extractedMsg : `Velocity error: ${extractedMsg}`);
      throw new Error(finalMsg);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 3. TRACKING
  // ═══════════════════════════════════════════════════════════

  /**
   * Track one or more shipments by AWB
   * POST /custom/api/v1/order-tracking
   */
  async trackShipment(awb: string): Promise<VelocityTrackingResult> {
    const bulk = await this.trackShipmentsBulk([awb]);
    const res = bulk[awb];
    if (!res) {
      throw new Error(`No tracking data returned for AWB: ${awb}`);
    }
    return res;
  }

  /**
   * Bulk tracking for up to 50 AWBs
   */
  async trackShipmentsBulk(awbs: string[]): Promise<Record<string, VelocityTrackingResult>> {
    if (!awbs || awbs.length === 0) return {};

    const cleanAwbs = awbs.map((a) => a.trim()).filter(Boolean);
    const results: Record<string, VelocityTrackingResult> = {};

    try {
      const response = await this.client.post('/custom/api/v1/order-tracking', {
        awbs: cleanAwbs,
      });

      const data = response.data;
      const resultMap = data?.result || data?.data || data || {};

      for (const awb of cleanAwbs) {
        let item = resultMap[awb]?.tracking_data || resultMap[awb];
        if (!item && Array.isArray(resultMap)) {
          item = resultMap.find((entry: any) => entry.awb === awb || entry.tracking_number === awb);
        }
        if (!item) continue;

        const mainTrack = item.shipment_track?.[0] || item;
        const activities: VelocityTrackingActivity[] = (
          item.shipment_track_activities ||
          item.activities ||
          []
        ).map((act: any) => ({
          date: act.date,
          activity: act.activity,
          location: act.location,
          remark: act.remark || act['sr-status-label'] || act.reason || act.status_description || undefined,
        }));

        const rawAttempts = Number(
          mainTrack.attempts_count ?? item.attempts_count ?? mainTrack.delivery_attempts ?? item.delivery_attempts
        );
        const ndrReason =
          String(
            mainTrack.ndr_reason ||
              item.ndr_reason ||
              mainTrack.reason ||
              item.reason ||
              item.sub_status ||
              mainTrack.sub_status ||
              ''
          ).trim() || null;

        results[awb] = {
          awb,
          shipmentStatus: item.shipment_status || mainTrack.current_status || item.status || 'in_transit',
          currentStatus: mainTrack.current_status || item.current_status || item.shipment_status || 'in_transit',
          subStatus: item.sub_status || mainTrack.sub_status || null,
          ndrReason,
          attemptsCount: Number.isFinite(rawAttempts) && rawAttempts > 0 ? rawAttempts : undefined,
          subCarrier: item.courier_name || item.carrier_name || mainTrack.courier_name || null,
          trackStatus: item.track_status,
          trackUrl: item.track_url,
          destination: mainTrack.destination,
          origin: mainTrack.origin,
          consigneeName: mainTrack.consignee_name,
          pickupDate: mainTrack.pickup_date,
          deliveredDate: mainTrack.delivered_date,
          activities,
          raw: item,
        };
      }

      return results;
    } catch (error: any) {
      logger.warn('Velocity tracking lookup failed', {
        awbs: cleanAwbs,
        error: error.response?.data || error.message,
      });
      throw new Error(`Velocity tracking failed: ${error.response?.data?.message || error.message}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 4. CANCELLATION
  // ═══════════════════════════════════════════════════════════

  /**
   * Cancel shipment before pickup
   * POST /custom/api/v1/cancel-order
   */
  async cancelShipment(awb: string, _reason?: string): Promise<{ success: boolean; cancelled: boolean; message: string }> {
    try {
      const cleanAwb = awb.trim();
      const response = await this.client.post('/custom/api/v1/cancel-order', {
        awb: cleanAwb,
        awbs: [cleanAwb],
      });

      const data = response.data;
      const isSuccess =
        data?.status === 'SUCCESS' ||
        data?.status === 1 ||
        data?.success === true ||
        (response.status >= 200 && response.status < 300 && !data?.error);

      return {
        success: Boolean(isSuccess),
        cancelled: Boolean(isSuccess),
        message: data?.message || (isSuccess ? 'Cancellation request accepted' : 'Cancellation could not be completed'),
      };
    } catch (error: any) {
      const respData = error.response?.data;
      const msg = respData?.meta?.message || respData?.meta?.details || respData?.message || error.message;
      logger.warn('Velocity cancellation failed', { awb, error: msg });
      return { success: false, cancelled: false, message: typeof msg === 'object' ? JSON.stringify(msg) : msg };
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 5. REVERSE PICKUP SHIPMENT
  // ═══════════════════════════════════════════════════════════

  /**
   * Creates and manifests reverse pickup shipment
   * POST /custom/api/v1/reverse-order-orchestration
   */
  async createReverseShipment(params: VelocityReverseShipmentParams): Promise<any> {
    const warehouseId = params.warehouseId || config.velocity.warehouseId || 'WHGSYR';
    const storeName = params.storeName || config.shopify.shopDomain?.replace('.myshopify.com', '') || 'youthnic2024';

    const mappedItems = (params.items || []).map((item: any) => {
      const qty = item.units ?? item.quantity ?? 1;
      const prc = item.selling_price ?? item.price ?? 0;
      return {
        name: item.name || 'Product',
        sku: item.sku || 'SKU',
        units: qty,
        quantity: qty,
        selling_price: prc,
        price: prc,
      };
    });

    const payload: any = {
      order_id: params.orderId,
      order_date: params.orderDate || new Date().toISOString().slice(0, 10),
      store_name: storeName,
      carrier_id: params.carrierId || '',
      ...(params.forwardAwb ? { forward_awb: params.forwardAwb, tracking_number: params.forwardAwb } : {}),
      ...(params.returnReason ? { return_reason: params.returnReason, remarks: params.returnReason } : {}),
      pickup_customer_name: params.pickupCustomerName,
      pickup_last_name: params.pickupLastName || '.',
      pickup_address: params.pickupAddress,
      pickup_address_2: params.pickupAddress2 || '',
      pickup_city: params.pickupCity,
      pickup_state: params.pickupState,
      pickup_country: params.pickupCountry || 'India',
      pickup_pincode: params.pickupPincode,
      pickup_phone: params.pickupPhone.replace(/\D/g, '').slice(-10),
      pickup_email: params.pickupEmail,
      pickup_isd_code: '91',
      shipping_customer_name: params.shippingCustomerName || config.delhivery.seller.name || 'Youthnic',
      shipping_address: params.shippingAddress || config.delhivery.seller.address || 'Surat Hub',
      shipping_city: params.shippingCity || config.delhivery.seller.city || 'Surat',
      shipping_state: params.shippingState || config.delhivery.seller.state || 'Gujarat',
      shipping_country: 'India',
      shipping_pincode: params.shippingPincode || config.delhivery.seller.pincode || '395002',
      shipping_phone: (params.shippingPhone || config.delhivery.seller.phone || '9999999999').replace(/\D/g, '').slice(-10),
      warehouse_id: warehouseId,
      order_items: mappedItems,
      return_items: mappedItems,
      items: mappedItems,
      payment_method: 'PREPAID',
      sub_total: Math.round(params.totalAmount),
      total_discount: 0,
      length: params.length || 3,
      breadth: params.breadth || 1,
      height: params.height || 1,
      weight: params.weight || Math.max(0.2, Math.round(mappedItems.reduce((s, i) => s + (i.quantity || 1) * 0.3, 0) * 10) / 10),
      request_pickup: true,
    };

    try {
      const response = await this.client.post('/custom/api/v1/reverse-order-orchestration', payload);
      const data = response.data;
      const p = data?.payload || data?.data || data?.result || data;
      const awbCode = p?.awb_code || p?.awb || p?.tracking_number;
      return {
        awbCode: awbCode ? String(awbCode).trim() : '',
        shipmentId: String(p?.shipment_id || p?.order_id || ''),
        courierName: 'Velocity',
        labelUrl: extractVelocityLabelUrl(p) || '',
        raw: data,
      };
    } catch (error: any) {
      const respData = error.response?.data;
      const msg = respData?.meta?.message || respData?.meta?.details || respData?.message || error.message;
      logger.error('Velocity reverse shipment failed', { error: msg });
      throw new Error(`Velocity reverse shipment error: ${typeof msg === 'object' ? JSON.stringify(msg) : msg}`);
    }
  }

  /**
   * Manifest a forward replacement shipment for an exchange order via Velocity
   * POST /custom/api/v1/forward-order-orchestration
   */
  async createExchangeForwardShipment(params: {
    order: any;
    exchangeItem: {
      name: string;
      sku: string;
      units: number;
      selling_price: number;
    };
    customOrderId?: string;
    carrierId?: string;
  }): Promise<VelocityForwardShipmentResult> {
    const warehouseId = config.velocity.warehouseId || 'WHGSYR';
    const storeName = config.shopify.shopDomain?.replace('.myshopify.com', '') || 'youthnic2024';

    const rawName = (params.order.customerName || 'Customer').trim();
    const nameParts = rawName.split(/\s+/);
    const firstName = nameParts[0] || 'Customer';
    const lastName = nameParts.slice(1).join(' ') || '.';

    let phone = (params.order.customerPhone || '').replace(/\D/g, '');
    if (phone.length === 12 && phone.startsWith('91')) phone = phone.substring(2);
    if (phone.length > 10) phone = phone.slice(-10);
    if (phone.length < 10) phone = '9999999999';

    const orderId = params.customOrderId || `${params.order.shopifyOrderName.replace('#', '')}-EX-FWD`;

    const payload: any = {
      order_id: orderId,
      warehouse_id: warehouseId,
      store_name: storeName,
      billing_customer_name: firstName,
      billing_last_name: lastName,
      billing_address: (params.order.customerAddress || 'Address').substring(0, 200),
      billing_city: params.order.customerCity || 'City',
      billing_state: params.order.customerState || 'State',
      billing_pincode: params.order.customerPincode?.trim() || '000000',
      billing_phone: phone,
      shipping_is_billing: true,
      shipping_customer_name: firstName,
      shipping_last_name: lastName,
      shipping_address: (params.order.customerAddress || 'Address').substring(0, 200),
      shipping_city: params.order.customerCity || 'City',
      shipping_state: params.order.customerState || 'State',
      shipping_pincode: params.order.customerPincode?.trim() || '000000',
      shipping_phone: phone,
      order_items: [
        {
          name: params.exchangeItem.name.substring(0, 100),
          sku: params.exchangeItem.sku,
          units: Math.max(1, params.exchangeItem.units || 1),
          selling_price: Math.max(1, Math.round(params.exchangeItem.selling_price || 0)),
          discount: 0,
        },
      ],
      payment_method: 'PREPAID',
      sub_total: Math.max(1, Math.round(params.exchangeItem.selling_price * params.exchangeItem.units)),
      cod_collectible: 0,
      length: config.delhivery.singleItemLengthCm || 22,
      breadth: config.delhivery.singleItemBreadthCm || 20,
      height: config.delhivery.singleItemHeightCm || 3,
      weight: 0.35,
      print_label: true,
    };

    if (params.carrierId) {
      payload.carrier_id = params.carrierId;
    }

    try {
      const response = await this.client.post('/custom/api/v1/forward-order-orchestration', payload);
      const data = response.data;
      const p = data?.payload || data?.data || data?.result || data;
      const awbCode = p?.awb_code || p?.awb || p?.tracking_number;
      return {
        orderId: String(p?.order_id || orderId),
        shipmentId: String(p?.shipment_id || ''),
        awbCode: awbCode ? String(awbCode).trim() : '',
        courierName: 'Velocity',
        courierCompanyId: p?.courier_company_id ? String(p.courier_company_id) : undefined,
        labelUrl: extractVelocityLabelUrl(p) || '',
        charges: p?.charges,
        raw: data,
        status: p?.status,
      };
    } catch (error: any) {
      const msg = extractVelocityErrorMessage(error.response?.data, error.message);
      logger.error('Velocity exchange forward shipment failed', { error: msg, orderId });
      throw new Error(`Velocity exchange forward shipment error: ${msg}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 6. RATES & PRICING
  // ═══════════════════════════════════════════════════════════

  /**
   * Get calculated shipping rates
   * POST /custom/api/v1/rates
   */
  async getRates(params: VelocityRatesParams): Promise<any> {
    const payload = {
      journey_type: params.journeyType || 'forward',
      origin_pincode: params.originPincode.trim(),
      destination_pincode: params.destinationPincode.trim(),
      dead_weight: params.deadWeightGrams,
      length: params.lengthCm,
      width: params.widthCm,
      height: params.heightCm,
      payment_method: params.paymentMethod.toLowerCase(),
      shipment_value: params.paymentMethod === 'cod' ? (params.shipmentValue || 1000) : undefined,
      qc_applicable: params.qcApplicable,
    };

    try {
      const response = await this.client.post('/custom/api/v1/rates', payload);
      return response.data;
    } catch (error: any) {
      throw new Error(`Velocity rate calculation failed: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * Helper to normalize shipping rate options from Velocity Rates API
   */
  async calculateCourierRates(params: VelocityRatesParams): Promise<Array<{
    carrierId: string;
    carrierName: string;
    freightCharge: number;
    codCharge: number;
    totalCharge: number;
    expectedDeliveryDays?: number;
    zone?: string;
    raw?: any;
  }>> {
    const raw = await this.getRates(params);
    const list = Array.isArray(raw?.result?.serviceable_couriers)
      ? raw.result.serviceable_couriers
      : Array.isArray(raw?.payload?.serviceable_couriers)
      ? raw.payload.serviceable_couriers
      : Array.isArray(raw?.payload)
      ? raw.payload
      : Array.isArray(raw?.data)
      ? raw.data
      : Array.isArray(raw?.result)
      ? raw.result
      : Array.isArray(raw)
      ? raw
      : [];

    const mapped = list.map((item: any, originalIndex: number) => {
      const freight = Number(
        item.charges?.forward_freight_charges ??
        item.charges?.freight_charges ??
        item.freight_charge ??
        item.freight ??
        item.rate ??
        item.price ??
        0
      );
      const cod = Number(
        item.charges?.cod_charges ??
        item.charges?.cod_fee ??
        item.cod_charge ??
        item.cod_fee ??
        0
      );
      const total = Number(
        item.charges?.total_forward_charges ??
        item.total_charge ??
        item.total_price ??
        item.total ??
        (freight + cod)
      );

      let deliveryDays: number | undefined = undefined;
      if (item.expected_delivery_days != null) {
        deliveryDays = Number(item.expected_delivery_days);
      } else if (item.expected_delivery?.delivery?.human_readable) {
        const match = String(item.expected_delivery.delivery.human_readable).match(/\d+/);
        if (match) deliveryDays = parseInt(match[0], 10);
      }

      return {
        carrierId: String(item.carrier_id ?? item.id ?? item.courier_id ?? '').trim(),
        carrierName: String(item.carrier_name ?? item.courier_name ?? item.name ?? 'Velocity Partner').trim(),
        freightCharge: freight,
        codCharge: cod,
        totalCharge: total,
        expectedDeliveryDays: deliveryDays,
        zone: item.zone || raw?.result?.shipment_details?.zone || undefined,
        raw: item,
        originalIndex,
      };
    });

    const priorityMap = await this.getEffectiveCarrierPriority();

    return mapped.sort((a: any, b: any) => {
      const rankA = getVelocityCarrierRank(
        { name: a.carrierName, code: a.raw?.carrier_code, id: a.carrierId },
        priorityMap
      );
      const rankB = getVelocityCarrierRank(
        { name: b.carrierName, code: b.raw?.carrier_code, id: b.carrierId },
        priorityMap
      );
      if (rankA !== rankB) return rankA - rankB;
      if (a.originalIndex !== undefined && b.originalIndex !== undefined && a.originalIndex !== b.originalIndex) {
        return a.originalIndex - b.originalIndex;
      }
      return a.totalCharge - b.totalCharge;
    });
  }

  // ═══════════════════════════════════════════════════════════
  // 7. WAREHOUSE REGISTRATION
  // ═══════════════════════════════════════════════════════════

  /**
   * Register a new pickup warehouse in Velocity
   * POST /custom/api/v1/warehouse
   */
  async createWarehouse(warehouse: {
    name: string;
    phoneNumber: string;
    email: string;
    contactPerson: string;
    streetAddress: string;
    city: string;
    state: string;
    zip: string;
    country?: string;
    gstNo?: string;
  }): Promise<{ warehouseId: string; raw: any }> {
    const payload = {
      name: warehouse.name,
      phone_number: warehouse.phoneNumber.replace(/\D/g, '').slice(-10),
      gst_no: warehouse.gstNo,
      email: warehouse.email,
      contact_person: warehouse.contactPerson,
      address_attributes: {
        street_address: warehouse.streetAddress,
        zip: warehouse.zip,
        city: warehouse.city,
        state: warehouse.state,
        country: warehouse.country || 'India',
      },
    };

    try {
      const response = await this.client.post('/custom/api/v1/warehouse', payload);
      const data = response.data;
      if (data?.status === 'SUCCESS' && data?.payload?.warehouse_id) {
        return { warehouseId: data.payload.warehouse_id, raw: data };
      }
      throw new Error(data?.message || 'Failed to create warehouse');
    } catch (error: any) {
      throw new Error(`Velocity warehouse creation failed: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * List registered warehouses
   * GET /custom/api/v1/warehouse
   */
  async listWarehouses(): Promise<any[]> {
    try {
      const response = await this.client.get('/custom/api/v1/warehouse');
      const data = response.data;
      return data?.payload?.warehouses || data?.data || (Array.isArray(data) ? data : []);
    } catch (error: any) {
      logger.warn('Failed to list Velocity warehouses', { error: error.message });
      return [];
    }
  }

  /**
   * List connected stores
   * GET /custom/api/v1/store
   */
  async listStores(): Promise<any[]> {
    try {
      const response = await this.client.get('/custom/api/v1/store');
      const data = response.data;
      return data?.payload?.stores || data?.data || (Array.isArray(data) ? data : []);
    } catch (error: any) {
      logger.warn('Failed to list Velocity stores', { error: error.message });
      return [];
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 9. NDR ACTIONS (Non-Delivery Report Management)
  // ═══════════════════════════════════════════════════════════

  private isVelocityActionAccepted(responseStatus: number, data: any): boolean {
    const statusText = String(data?.status || '').trim();
    const explicitlyRejected =
      data?.success === false ||
      data?.status === 0 ||
      /^(fail|failed|error|rejected)$/i.test(statusText) ||
      Boolean(data?.error) ||
      (Array.isArray(data?.errors) && data.errors.length > 0);
    if (explicitlyRejected) return false;
    return (
      data?.success === true ||
      statusText.toUpperCase() === 'SUCCESS' ||
      data?.status === 1 ||
      (responseStatus >= 200 && responseStatus < 300)
    );
  }

  /**
   * Submit NDR action via official Velocity Custom API v1 endpoints:
   * - Re-attempt / edit phone or street: POST /custom/api/v1/reattempt
   * - Initiate RTO: POST /custom/api/v1/initiate-rto
   */
  async submitNdrAction(params: {
    awb: string;
    action: 'reattempt' | 'rto';
    deferredDate?: string;
    remarks?: string;
    phone?: string;
    address?: string;
    landmark?: string;
  }): Promise<{ success: boolean; message: string; endpoint: string; raw?: any }> {
    const cleanAwb = params.awb.trim();
    if (!cleanAwb) {
      throw new Error('AWB is required to submit a Velocity NDR action.');
    }

    if (params.action === 'rto') {
      const endpoint = '/custom/api/v1/initiate-rto';
      try {
        const response = await this.client.post(endpoint, { awb: cleanAwb });
        const data = response.data;
        if (!this.isVelocityActionAccepted(response.status, data)) {
          throw new Error(extractVelocityErrorMessage(data, 'Velocity rejected the RTO initiation request'));
        }
        return {
          success: true,
          endpoint,
          message: data?.message || 'RTO initiated on Velocity successfully',
          raw: data,
        };
      } catch (error: any) {
        const msg = error.response?.data
          ? extractVelocityErrorMessage(error.response.data, error.message)
          : error.message;
        logger.error('Failed to initiate Velocity RTO', { awb: cleanAwb, error: msg });
        throw new Error(`Velocity initiate-rto failed: ${msg}`);
      }
    }

    const endpoint = '/custom/api/v1/reattempt';
    const payload: Record<string, any> = { awb: cleanAwb };

    if (params.phone?.trim()) {
      const digits = params.phone.replace(/\D/g, '').slice(-10);
      if (digits.length !== 10) {
        throw new Error('Corrected customer phone must be a valid 10-digit mobile number.');
      }
      payload.updated_phone_number = `+91${digits}`;
    }

    if (params.address?.trim() || params.landmark?.trim()) {
      const addrLine = (params.address || '').trim();
      const landmark = (params.landmark || '').trim();
      payload.updated_address = {
        ...(addrLine ? { address_line: addrLine } : {}),
        ...(landmark ? { landmark } : {}),
      };
    }

    const commentText = (params.remarks || '').trim() || 'Customer requested reattempt';
    payload.comments = commentText;

    try {
      const response = await this.client.post(endpoint, payload);
      const data = response.data;
      if (!this.isVelocityActionAccepted(response.status, data)) {
        throw new Error(extractVelocityErrorMessage(data, 'Velocity rejected the re-attempt request'));
      }
      return {
        success: true,
        endpoint,
        message: data?.message || 'Reattempt initiated successfully on Velocity',
        raw: data,
      };
    } catch (error: any) {
      const msg = error.response?.data
        ? extractVelocityErrorMessage(error.response.data, error.message)
        : error.message;
      logger.error('Failed to submit Velocity NDR reattempt', { awb: cleanAwb, error: msg });
      throw new Error(`Velocity reattempt failed: ${msg}`);
    }
  }

  /**
   * Query Velocity directly for open NDR shipments (`status: 'ndr_raised'`)
   * so OMS NDR queue counts stay aligned with Velocity's NDR console.
   */
  async fetchOpenNdrShipments(maxPages = 5): Promise<
    Array<{
      awb: string;
      orderIds: string[];
      status: string;
      subStatus?: string;
      ndrReason?: string;
      attemptsCount?: number;
      courierName?: string;
      location?: string;
      updatedAt?: string;
      raw: any;
    }>
  > {
    const collected: Array<{
      awb: string;
      orderIds: string[];
      status: string;
      subStatus?: string;
      ndrReason?: string;
      attemptsCount?: number;
      courierName?: string;
      location?: string;
      updatedAt?: string;
      raw: any;
    }> = [];

    for (let page = 1; page <= maxPages; page++) {
      const res = await this.getShipmentsList({ page, per_page: 50, status: 'ndr_raised' });
      const items = res.data || [];
      if (!items.length) break;

      for (const item of items) {
        const attr = item?.attributes || item || {};
        const awb = String(attr.tracking_number || attr.awb_code || attr.awb || '').trim();
        if (!awb) continue;
        const attemptsRaw = Number(attr.attempts_count ?? attr.delivery_attempts ?? attr.attempt_count);
        const ndrReason =
          String(
            attr.ndr_reason ||
              attr.latest_ndr_reason ||
              (Array.isArray(attr.ndr_reasons) ? attr.ndr_reasons[0] : '') ||
              attr.reason ||
              attr.sub_status ||
              ''
          ).trim() || undefined;

        collected.push({
          awb,
          orderIds: extractVelocityShipmentOrderIds(attr),
          status: String(attr.status || attr.shipment_status || item?.status || 'ndr_raised').trim(),
          subStatus: attr.sub_status ? String(attr.sub_status).trim() : undefined,
          ndrReason,
          attemptsCount: Number.isFinite(attemptsRaw) && attemptsRaw > 0 ? attemptsRaw : undefined,
          courierName:
            String(attr.courier_name || attr.carrier_name || attr.carrier?.name || '').trim() || undefined,
          location: String(attr.current_location || attr.location || attr.destination || '').trim() || undefined,
          updatedAt: attr.updated_at || attr.last_updated_at || attr.assigned_date_time || undefined,
          raw: item,
        });
      }

      const totalPages = Number((res.meta as any)?.pagination?.total_pages || 1);
      if (items.length < 50 || page >= totalPages) break;
    }

    return collected;
  }

  // ═══════════════════════════════════════════════════════════
  // 10. UPDATE ORDER DETAILS
  // ═══════════════════════════════════════════════════════════

  /**
   * Update address, phone, or details on an active order
   * POST /custom/api/v1/update-order
   */
  async updateOrder(params: {
    orderId?: string;
    awb?: string;
    phone?: string;
    address?: string;
    city?: string;
    state?: string;
    pincode?: string;
  }): Promise<{ success: boolean; message: string; raw?: any }> {
    const payload: any = {
      order_id: params.orderId,
      awb: params.awb,
    };
    if (params.phone) payload.shipping_phone = params.phone.replace(/\D/g, '').slice(-10);
    if (params.address) payload.shipping_address = params.address;
    if (params.city) payload.shipping_city = params.city;
    if (params.state) payload.shipping_state = params.state;
    if (params.pincode) payload.shipping_pincode = params.pincode.trim();

    try {
      const response = await this.client.post('/custom/api/v1/update-order', payload);
      const data = response.data;
      return {
        success: data?.status === 'SUCCESS' || data?.success === true,
        message: data?.message || 'Order updated successfully',
        raw: data,
      };
    } catch (error: any) {
      const msg = error.response?.data?.message || error.message;
      logger.error('Failed to update Velocity order', { error: msg });
      throw new Error(`Velocity update order failed: ${msg}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 11. ORDER DETAILS (Forward & Returns)
  // ═══════════════════════════════════════════════════════════

  /**
   * Fetch full details for a forward shipment
   * GET /custom/api/v1/order-details
   */
  async getForwardOrderDetails(identifier: { orderId?: string; awb?: string }): Promise<any> {
    try {
      const response = await this.client.get('/custom/api/v1/order-details', {
        params: {
          order_id: identifier.orderId,
          awb: identifier.awb,
        },
      });
      return response?.data?.payload || response?.data?.data || response?.data;
    } catch (error: any) {
      const wrapped: any = new Error(`Failed to fetch forward order details: ${error.response?.data?.message || error.message}`);
      wrapped.response = error.response;
      wrapped.status = error.response?.status || error.status;
      throw wrapped;
    }
  }

  /**
   * Fetch full details for a return / reverse shipment
   * GET /custom/api/v1/return-order-details
   */
  async getReturnOrderDetails(identifier: { orderId?: string; awb?: string }): Promise<any> {
    try {
      const response = await this.client.get('/custom/api/v1/return-order-details', {
        params: {
          order_id: identifier.orderId,
          awb: identifier.awb,
        },
      });
      return response.data?.payload || response.data?.data || response.data;
    } catch (error: any) {
      throw new Error(`Failed to fetch return order details: ${error.response?.data?.message || error.message}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 12. EXCHANGE ORDERS
  // ═══════════════════════════════════════════════════════════

  /**
   * Create an exchange order (reverse pickup + forward delivery)
   * POST /custom/api/v1/exchange-order
   */
  async createExchangeOrder(params: {
    orderId: string;
    reverseWarehouseId?: string;
    pickupAddress: any;
    forwardItems: any[];
    returnItems: any[];
  }): Promise<any> {
    try {
      const response = await this.client.post('/custom/api/v1/exchange-order', params);
      return response.data?.payload || response.data;
    } catch (error: any) {
      throw new Error(`Failed to create exchange order: ${error.response?.data?.message || error.message}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 13. FINANCE & REMITTANCE
  // ═══════════════════════════════════════════════════════════

  /**
   * Fetch remittance and COD payout statements
   * GET /custom/api/v1/finance/remittance
   */
  async getRemittanceDetails(params?: { startDate?: string; endDate?: string }): Promise<any> {
    try {
      const response = await this.client.get('/custom/api/v1/finance/remittance', {
        params: {
          start_date: params?.startDate,
          end_date: params?.endDate,
        },
      });
      return response.data?.payload || response.data?.data || response.data;
    } catch (error: any) {
      throw new Error(`Failed to fetch finance remittance: ${error.response?.data?.message || error.message}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // 14. REPORTS EXPORT
  // ═══════════════════════════════════════════════════════════

  /**
   * Trigger export of operational reports (orders, tracking, ndr, remittances)
   * POST /custom/api/v1/reports/export
   */
  async requestReport(reportType: 'orders' | 'tracking' | 'ndr' | 'remittance', filterParams?: any): Promise<any> {
    try {
      const response = await this.client.post('/custom/api/v1/reports/export', {
        report_type: reportType,
        ...filterParams,
      });
      return response.data?.payload || response.data;
    } catch (error: any) {
      throw new Error(`Failed to request report export: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * Fetch status-based summary report for forward and return/reverse shipments
   * POST /custom/api/v1/reports
   */
  async getSummaryReport(params: {
    startDateTime: string;
    endDateTime: string;
    shipmentType?: 'forward' | 'return';
  }): Promise<{
    dateRange: { startDateTime: string; endDateTime: string };
    shipmentType: string;
    summary: Record<string, { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }>;
    totalShipments: number;
    raw: any;
  }> {
    try {
      const response = await this.client.post('/custom/api/v1/reports', {
        start_date_time: params.startDateTime,
        end_date_time: params.endDateTime,
        shipment_type: params.shipmentType || 'forward',
      });
      const payload = response.data?.payload || response.data;
      return {
        dateRange: {
          startDateTime: payload?.date_range?.start_date_time || params.startDateTime,
          endDateTime: payload?.date_range?.end_date_time || params.endDateTime,
        },
        shipmentType: payload?.shipment_type || params.shipmentType || 'forward',
        summary: payload?.summary || {},
        totalShipments: payload?.summary?.total_shipments || 0,
        raw: response.data,
      };
    } catch (error: any) {
      throw new Error(`Failed to fetch Velocity summary report: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * Fetch shipment-level financial charges breakdown per AWB
   * POST /custom/api/v1/shipping-charges
   */
  async getShippingCharges(awbs: string[]): Promise<VelocityShippingChargeEntry[]> {
    if (!awbs || awbs.length === 0) return [];
    try {
      const response = await this.client.post('/custom/api/v1/shipping-charges', {
        awbs: awbs.slice(0, 100),
      });
      const list = response.data?.data || [];
      return list.map((item: any) => ({
        trackingNumber: item.tracking_number,
        charges: item.charges?.map((c: any) => ({
          eventType: c.event_type,
          transactionType: c.transaction_type,
          amountWithoutGst: Number(c.amount_without_gst || 0),
          amountWithGst: Number(c.amount_with_gst || 0),
        })),
        error: item.error,
      }));
    } catch (error: any) {
      throw new Error(`Failed to fetch Velocity shipping charges: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * Fetch shipment-level COD remittance details per AWB
   * POST /custom/api/v1/cod-remittance
   */
  async getCodRemittance(awbs: string[]): Promise<VelocityCodRemittanceEntry[]> {
    if (!awbs || awbs.length === 0) return [];
    try {
      const response = await this.client.post('/custom/api/v1/cod-remittance', {
        awbs: awbs.slice(0, 100),
      });
      const list = response.data?.data || [];
      return list.map((item: any) => ({
        trackingNumber: item.tracking_number,
        deliveryDate: item.delivery_date,
        codAmount: item.cod_amount ? Number(item.cod_amount) : undefined,
        remittanceDate: item.remittance_date,
        utrNo: item.utr_no,
        error: item.error,
      }));
    } catch (error: any) {
      throw new Error(`Failed to fetch Velocity COD remittance: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * Fetch paginated list of forward shipments with filters
   * POST /custom/api/v1/shipments
   */
  async getShipmentsList(params?: any): Promise<{
    data: any[];
    meta?: any;
    raw: any;
  }> {
    try {
      const response = await this.client.post('/custom/api/v1/shipments', params || { page: 1, per_page: 20 });
      return {
        data: response.data?.data || [],
        meta: response.data?.meta,
        raw: response.data,
      };
    } catch (error: any) {
      const wrapped: any = new Error(`Failed to fetch Velocity shipments list: ${error.response?.data?.message || error.message}`);
      wrapped.response = error.response;
      wrapped.status = error.response?.status || error.status;
      throw wrapped;
    }
  }

  /**
   * Fetch paginated list of return orders with filters
   * POST /custom/api/v1/returns
   */
  async getReturnsList(params?: any): Promise<{
    data: any[];
    meta?: any;
    raw: any;
  }> {
    try {
      const response = await this.client.post('/custom/api/v1/returns', params || { page: 1, per_page: 20 });
      return {
        data: response.data?.data || [],
        meta: response.data?.meta,
        raw: response.data,
      };
    } catch (error: any) {
      throw new Error(`Failed to fetch Velocity returns list: ${error.response?.data?.message || error.message}`);
    }
  }

  /**
   * Fetch and normalize remittance records from Velocity finance API
   */
  async fetchRemittanceRecords(params?: { startDate?: string; endDate?: string }): Promise<Array<{
    awb: string;
    orderId?: string;
    remittedAmount: number;
    codAmount: number;
    utr: string;
    remittanceRef: string;
    remittanceDate: string;
    status: string;
  }>> {
    const raw = await this.getRemittanceDetails(params);
    const list = Array.isArray(raw)
      ? raw
      : raw?.remittances || raw?.records || raw?.data || raw?.orders || [];

    return list.map((item: any) => ({
      awb: String(item.awb || item.waybill || item.tracking_number || '').trim(),
      orderId: item.order_id || item.orderId || item.client_order_id,
      remittedAmount: Number(item.remitted_amount || item.remittedAmount || item.net_amount || item.amount || 0),
      codAmount: Number(item.cod_amount || item.codAmount || item.collected_amount || 0),
      utr: String(item.bank_transaction_id || item.utr || item.bank_ref || item.reference_number || '').trim(),
      remittanceRef: String(item.crn || item.remittance_number || item.remittance_id || item.batch_id || 'VEL-REMIT').trim(),
      remittanceDate: item.remittance_date || item.processed_date || item.date || new Date().toISOString(),
      status: item.status || 'PROCESSED',
    })).filter((r: any) => Boolean(r.awb || r.orderId));
  }

  /**
   * Extract a valid shipping label URL from any Velocity payload shape.
   */
  extractLabelUrl(payload: any): string | null {
    return extractVelocityLabelUrl(payload);
  }

  /**
   * Fetch the official Velocity label PDF together with the resolved fresh label URL.
   * Checks directUrl (unless expired or forceRefresh), then tracking, order-details
   * (by AWB and candidate order IDs including OMSguru IDs), and shipments list.
   */
  async fetchOfficialLabelPdfWithMeta(
    waybill: string,
    directUrl?: string | null,
    options?: {
      orderName?: string | null;
      externalShipmentId?: string | null;
      candidateOrderIds?: Array<string | null | undefined>;
      forceRefresh?: boolean;
    }
  ): Promise<{ pdf: Buffer; labelUrl: string | null } | null> {
    const cleanWaybill = (waybill || '').trim();
    if (!cleanWaybill) return null;

    const triedUrls = new Set<string>();
    const download = async (url: string, depth = 0): Promise<{ pdf: Buffer; labelUrl: string } | null> => {
      const cleanUrl = (url || '').trim();
      if (!isVelocityLabelUrlCandidate(cleanUrl) || triedUrls.has(cleanUrl)) return null;
      triedUrls.add(cleanUrl);
      try {
        const res = await axios.get<ArrayBuffer>(cleanUrl, {
          responseType: 'arraybuffer',
          timeout: 20000,
          headers: cleanUrl.includes('shazam.velocity.in') && config.velocity.apiToken ? {
            Authorization: config.velocity.apiToken.startsWith('Bearer ')
              ? config.velocity.apiToken
              : `Bearer ${config.velocity.apiToken}`,
          } : undefined,
        });
        const buffer = Buffer.from(res.data);
        if (buffer.length > 20 && buffer.subarray(0, 10).toString('utf8').includes('%PDF')) {
          return { pdf: buffer, labelUrl: cleanUrl };
        }
        // Some label endpoints respond with JSON `{ label_url }` instead of raw bytes
        if (depth === 0 && buffer.length > 2 && buffer.length < 16384 && buffer.subarray(0, 1).toString('utf8') === '{') {
          try {
            const parsed = JSON.parse(buffer.toString('utf8'));
            const nestedUrl = extractVelocityLabelUrl(parsed);
            if (nestedUrl) return await download(nestedUrl, 1);
          } catch {
            // ignore non-JSON body
          }
        }
        return null;
      } catch (err: any) {
        logger.warn('Failed to stream official Velocity label candidate', { waybill: cleanWaybill, error: err.message });
        return null;
      }
    };

    const persistFreshLabelUrl = (freshUrl: string) => {
      // Scoped to Velocity so a courier switch during the download isn't overwritten.
      Promise.resolve(
        prisma.shipment.updateMany({
          where: { waybillNumber: cleanWaybill, courier: 'Velocity' },
          data: { labelUrl: freshUrl },
        })
      ).catch(() => undefined);
    };

    const isUpstreamOutageError = (err: any): boolean => {
      const status = Number(err?.response?.status || err?.status || 0);
      if (status >= 500) return true;
      return /502|503|504|timeout|ETIMEDOUT|ECONNRESET|ECONNABORTED|EAI_AGAIN/i.test(String(err?.message || ''));
    };

    const tryCandidateUrls = async (
      urls: Array<string | null | undefined>
    ): Promise<{ pdf: Buffer; labelUrl: string } | null> => {
      for (const candidate of urls) {
        if (!isVelocityLabelUrlCandidate(candidate)) continue;
        const resolved = await download(candidate);
        if (resolved) {
          persistFreshLabelUrl(resolved.labelUrl);
          return resolved;
        }
      }
      return null;
    };

    if (!options?.forceRefresh && isVelocityLabelUrlCandidate(directUrl) && !isExpiredSignedUrl(directUrl)) {
      const stored = await download(directUrl);
      if (stored) return stored;
    }

    // 1. Primary live lookup: tracking API (returns freshly signed S3 label_url when active)
    let trackingOutage = false;
    try {
      const tracked = await this.trackShipment(cleanWaybill);
      const fromTrack = await tryCandidateUrls([
        extractVelocityLabelUrl(tracked?.raw),
        extractVelocityLabelUrl(tracked),
      ]);
      if (fromTrack) return fromTrack;
    } catch (err: any) {
      trackingOutage = isUpstreamOutageError(err);
      logger.warn('Velocity tracking lookup for label failed', { waybill: cleanWaybill, error: err.message });
    }

    // 2. Fallback: order-details by AWB (needed for shipments where order-tracking omits label_url)
    try {
      const byAwb = await this.getForwardOrderDetails({ awb: cleanWaybill });
      const fromAwb = await tryCandidateUrls([extractVelocityLabelUrl(byAwb)]);
      if (fromAwb) return fromAwb;
    } catch (err: any) {
      if (trackingOutage && isUpstreamOutageError(err)) {
        logger.warn('Velocity gateway unreachable during label lookup; skipping secondary probes', { waybill: cleanWaybill });
        return null;
      }
    }

    // 3. Fallback: order-details by Shopify order name, OMSguru last_id, or externalShipmentId
    const rawOrderName = (options?.orderName || '').trim();
    const strippedOrderName = rawOrderName.replace(/^#/, '');
    const orderIdCandidates = Array.from(
      new Set(
        [
          strippedOrderName,
          rawOrderName,
          options?.externalShipmentId?.trim(),
          ...(options?.candidateOrderIds || []).map((v) => String(v || '').trim()),
        ].filter(Boolean)
      )
    );

    for (const oid of orderIdCandidates) {
      try {
        const byOrder = await this.getForwardOrderDetails({ orderId: oid });
        const fromOrder = await tryCandidateUrls([extractVelocityLabelUrl(byOrder)]);
        if (fromOrder) return fromOrder;
      } catch (err: any) {
        if (isUpstreamOutageError(err)) return null;
      }
    }

    // 4. Fallback: shipments search list by AWB then order name
    for (const search of Array.from(new Set([cleanWaybill, strippedOrderName].filter(Boolean)))) {
      try {
        const listRes = await this.getShipmentsList({ search, page: 1, per_page: 20 });
        const rawRows = Array.isArray(listRes?.data) ? listRes.data : [];
        const rows = rawRows.map((r: any) => (r?.attributes && typeof r.attributes === 'object' ? { ...r.attributes, id: r.id } : r));
        const matched = rows.filter((row: any) => {
          const awb = String(row?.awb_code || row?.awb_number || row?.waybill || row?.awb || '').trim();
          const ord = String(row?.order_id || row?.channel_order_id || row?.order?.order_id || '').trim().replace(/^#/, '');
          return awb === cleanWaybill || (strippedOrderName && ord.toLowerCase() === strippedOrderName.toLowerCase());
        });
        const fromList = await tryCandidateUrls(
          (matched.length ? matched : rows).map((r: any) => extractVelocityLabelUrl(r))
        );
        if (fromList) return fromList;
      } catch (err: any) {
        if (isUpstreamOutageError(err)) break;
      }
    }

    return null;
  }

  /**
   * Fetch the official Velocity label PDF.
   * Stored label_url values are signed S3 links that expire, so an expired one is skipped and
   * live tracking / order-details / shipments APIs are queried for a freshly signed label_url.
   */
  async fetchOfficialLabelPdf(
    waybill: string,
    directUrl?: string | null,
    options?: {
      orderName?: string | null;
      externalShipmentId?: string | null;
      candidateOrderIds?: Array<string | null | undefined>;
      forceRefresh?: boolean;
    }
  ): Promise<Buffer | null> {
    const res = await this.fetchOfficialLabelPdfWithMeta(waybill, directUrl, options);
    return res?.pdf || null;
  }

  // ═══════════════════════════════════════════════════════════
  // 8. WEBHOOK VERIFICATION & STATUS MAPPING
  // ═══════════════════════════════════════════════════════════

  /**
   * Verify Velocity HMAC Webhook signature
   */
  verifyWebhookSignature(
    payload: string | object,
    receivedSignature: string,
    secretOverride?: string
  ): boolean {
    const secret = secretOverride || config.velocity.webhookSecret;
    if (!secret) return true; // If no secret configured, allow (open mode)
    if (!receivedSignature) return false;

    try {
      const bodyStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const computed = crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
      const sigBuf = Buffer.from(receivedSignature, 'utf8');
      const compBuf = Buffer.from(computed, 'utf8');
      if (sigBuf.length !== compBuf.length) {
        return false;
      }
      return crypto.timingSafeEqual(compBuf, sigBuf);
    } catch {
      return false;
    }
  }

  /**
   * Map Velocity shipment status to internal OMS ShipmentStatus and OrderStatus
   */
  mapTrackingToShipmentStatus(velocityStatus: string): {
    shipmentStatus: ShipmentStatus;
    orderStatus: string;
    description: string;
  } {
    const s = (velocityStatus || '').toLowerCase().trim().replace(/[\s-]+/g, '_');

    switch (s) {
      case 'pending':
        return { shipmentStatus: 'PENDING', orderStatus: 'DISPATCH_PENDING', description: 'Pending Courier Assignment' };
      case 'ready_for_pickup':
      case 'pickup_scheduled':
        return { shipmentStatus: 'CREATED', orderStatus: 'DISPATCHED', description: 'Ready for Pickup / Manifested' };
      case 'not_picked':
        return { shipmentStatus: 'CREATED', orderStatus: 'DISPATCHED', description: 'Pickup Delayed' };
      case 'in_transit':
        return { shipmentStatus: 'IN_TRANSIT', orderStatus: 'IN_TRANSIT', description: 'In Transit' };
      case 'out_for_delivery':
        return { shipmentStatus: 'OUT_FOR_DELIVERY', orderStatus: 'OUT_FOR_DELIVERY', description: 'Out for Delivery' };
      case 'delivered':
        return { shipmentStatus: 'DELIVERED', orderStatus: 'DELIVERED', description: 'Delivered' };
      case 'ndr_raised':
      case 'ndr':
      case 'need_attention':
      case 'reattempt_delivery':
      case 'reattempt_requested':
      case 'reattempt':
      case 'undelivered':
      case 'delivery_failed':
      case 'failed_delivery':
      case 'attempted_delivery':
      case 'attempt_failed':
      case 'customer_unavailable':
      case 'action_required':
        return { shipmentStatus: 'FAILED', orderStatus: 'FAILED_DELIVERY', description: 'Delivery Attempt Failed (NDR)' };
      case 'rto_initiated':
      case 'rto_in_transit':
      case 'rto_pending':
      case 'rto_out_for_delivery':
      case 'rto_requested':
      case 'return_to_origin':
      case 'rto':
        return { shipmentStatus: 'RTO', orderStatus: 'RTO_INITIATED', description: 'Return to Origin Initiated' };
      case 'rto_delivered':
      case 'rto_complete':
      case 'rto_completed':
        return { shipmentStatus: 'RTO_DELIVERED', orderStatus: 'RTO_DELIVERED', description: 'RTO Delivered to Origin' };
      case 'cancelled':
      case 'rejected':
        return { shipmentStatus: 'CANCELLED', orderStatus: 'CANCELLED', description: 'Shipment Cancelled' };
      case 'return_pickup_scheduled':
        return { shipmentStatus: 'CREATED', orderStatus: 'RETURN_DISPATCHED', description: 'Return Pickup Scheduled' };
      case 'return_in_transit':
        return { shipmentStatus: 'IN_TRANSIT', orderStatus: 'RETURN_DISPATCHED', description: 'Return In Transit' };
      case 'return_delivered':
        return { shipmentStatus: 'DELIVERED', orderStatus: 'RETURN_RECEIVED', description: 'Return Delivered at Warehouse' };
      default:
        return { shipmentStatus: 'IN_TRANSIT', orderStatus: 'IN_TRANSIT', description: velocityStatus };
    }
  }
}

export const velocityService = new VelocityService();
export default velocityService;
