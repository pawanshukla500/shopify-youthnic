import axios from 'axios';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import delhiveryService from '../modules/delhivery/delhivery.service';
import velocityService from '../modules/velocity/velocity.service';
import firebaseService from '../modules/firebase/firebase.service';
import { isVelocityCourier } from '../utils/courier';
import { isExpiredSignedUrl, isUsableHttpUrl } from '../utils/signed-url';

export interface LoadFreshLabelOptions {
  orderId?: number;
  storagePath?: string | null;
  orderName?: string | null;
  externalShipmentId?: string | null;
  candidateOrderIds?: Array<string | null | undefined>;
  forceRefresh?: boolean;
}

export function isValidPdfBuffer(buffer: Buffer | null | undefined): buffer is Buffer {
  return Buffer.isBuffer(buffer) && buffer.length > 20 && buffer.subarray(0, 10).toString('utf8').includes('%PDF');
}

export function extractOmsGuruCandidateIds(order: {
  shopifyOrderName?: string | null;
  additionalDetails?: unknown;
} | null | undefined): string[] {
  const details = order?.additionalDetails && typeof order.additionalDetails === 'object'
    ? (order.additionalDetails as any)
    : null;
  const oms = details?.omsGuru;
  const name = (order?.shopifyOrderName || '').trim();
  const stripped = name.replace(/^#/, '');
  const list = [
    oms?.lastId,
    oms?.channelOrderId,
    ...(Array.isArray(oms?.channelSubOrderIds) ? oms.channelSubOrderIds : []),
    stripped,
    name,
  ];
  return Array.from(new Set(list.map((v) => String(v || '').trim()).filter(Boolean)));
}

export async function downloadLabelBytes(url: string): Promise<Buffer> {
  if (isExpiredSignedUrl(url) || !url.startsWith('http')) {
    throw new Error('signed_url_expired');
  }
  const response = await axios.get<ArrayBuffer>(url, {
    responseType: 'arraybuffer',
    timeout: 20000,
    maxContentLength: 8 * 1024 * 1024,
    validateStatus: (status) => status >= 200 && status < 300,
  });
  const buffer = Buffer.from(response.data);
  const head = buffer.subarray(0, 240).toString('utf8');
  if (/<Error>|AccessDenied|Request has expired/i.test(head)) {
    throw new Error('signed_url_expired');
  }
  return buffer;
}

async function persistOrderLabelToStorage(params: {
  orderId?: number;
  shipmentId?: number;
  waybill: string;
  pdfBuffer: Buffer;
  freshLabelUrl?: string | null;
}): Promise<string | null> {
  if (!isValidPdfBuffer(params.pdfBuffer)) return null;

  let storedPath: string | null = null;
  if (params.orderId && typeof firebaseService.storeOrderLabelPdf === 'function') {
    try {
      const uploaded = await firebaseService.storeOrderLabelPdf(params.orderId, params.waybill, params.pdfBuffer);
      storedPath = uploaded?.path || null;
    } catch (err: any) {
      logger.warn('Failed to upload order shipping label PDF to Firebase Storage', {
        orderId: params.orderId,
        waybill: params.waybill,
        error: err?.message,
      });
    }
  }

  if (params.shipmentId && (storedPath || params.freshLabelUrl)) {
    const updateData: Record<string, any> = {};
    if (storedPath) updateData.labelStoragePath = storedPath;
    if (params.freshLabelUrl) updateData.labelUrl = params.freshLabelUrl;
    await Promise.resolve(
      (prisma.shipment as any).update?.({ where: { id: params.shipmentId }, data: updateData })
    ).catch(() => undefined);
  } else if (params.orderId && (storedPath || params.freshLabelUrl)) {
    const updateData: Record<string, any> = {};
    if (storedPath) updateData.labelStoragePath = storedPath;
    if (params.freshLabelUrl) updateData.labelUrl = params.freshLabelUrl;
    await Promise.resolve(
      (prisma.shipment as any).updateMany?.({ where: { orderId: params.orderId, waybillNumber: params.waybill }, data: updateData })
    ).catch(() => undefined);
  }

  return storedPath;
}

export async function loadFreshLabelPdf(
  waybill: string,
  currentUrl?: string | null,
  shipmentId?: number,
  courier?: string | null,
  options?: LoadFreshLabelOptions
): Promise<Buffer | null> {
  const cleanWaybill = (waybill || '').trim();
  if (!cleanWaybill) return null;

  let orderId = options?.orderId;
  let storagePath = options?.storagePath;
  let orderName = options?.orderName;
  let externalShipmentId = options?.externalShipmentId;
  let candidateOrderIds = options?.candidateOrderIds;

  // Populate order/storage context from DB when omitted by legacy callers
  if (shipmentId && (!orderId || storagePath === undefined || !orderName)) {
    try {
      const shipRow = await (prisma.shipment as any).findUnique?.({
        where: { id: shipmentId },
        select: {
          orderId: true,
          labelStoragePath: true,
          orderIdDelhivery: true,
          order: { select: { id: true, shopifyOrderName: true, additionalDetails: true } },
        },
      });
      if (shipRow) {
        if (!orderId) orderId = shipRow.orderId ?? shipRow.order?.id;
        if (storagePath === undefined) storagePath = shipRow.labelStoragePath;
        if (!orderName) orderName = shipRow.order?.shopifyOrderName;
        if (!externalShipmentId) externalShipmentId = shipRow.orderIdDelhivery;
        if (!candidateOrderIds && shipRow.order) {
          candidateOrderIds = extractOmsGuruCandidateIds(shipRow.order);
        }
      }
    } catch {
      // ignore DB lookup errors in partial mock tests
    }
  }

  // 1. Durable stored hit: serve archived PDF from Firebase Storage when not forcing refresh
  //    and the stored object matches the active AWB.
  if (
    !options?.forceRefresh &&
    storagePath &&
    typeof firebaseService.downloadBuffer === 'function' &&
    firebaseService.doesLabelPathMatchWaybill(storagePath, cleanWaybill)
  ) {
    const cached = await firebaseService.downloadBuffer(storagePath);
    if (isValidPdfBuffer(cached)) {
      return cached;
    }
  }

  // 2. Velocity / Amazon / Shipfast lookup + durable Firebase storage
  if (isVelocityCourier(courier, currentUrl, cleanWaybill)) {
    try {
      let pdf: Buffer | null = null;
      let resolvedUrl: string | null = null;
      if (typeof velocityService.fetchOfficialLabelPdfWithMeta === 'function') {
        const res = await velocityService.fetchOfficialLabelPdfWithMeta(cleanWaybill, currentUrl, {
          orderName,
          externalShipmentId,
          candidateOrderIds,
          forceRefresh: options?.forceRefresh,
        });
        pdf = res?.pdf || null;
        resolvedUrl = res?.labelUrl || null;
      } else {
        pdf = await velocityService.fetchOfficialLabelPdf(cleanWaybill, currentUrl, {
          orderName,
          externalShipmentId,
          candidateOrderIds,
          forceRefresh: options?.forceRefresh,
        });
      }
      if (isValidPdfBuffer(pdf)) {
        await persistOrderLabelToStorage({
          orderId,
          shipmentId,
          waybill: cleanWaybill,
          pdfBuffer: pdf,
          freshLabelUrl: resolvedUrl,
        });
        return pdf;
      }
    } catch (err: any) {
      logger.warn('Velocity shipping label download failed', { waybill: cleanWaybill, currentUrl, error: err.message });
    }
    return null;
  }

  // 3. Delhivery lookup + durable Firebase storage
  const candidates: string[] = [];
  if (!options?.forceRefresh && isUsableHttpUrl(currentUrl)) candidates.push(currentUrl);

  let fresh: string | null = null;
  try {
    fresh = await delhiveryService.generateLabel(cleanWaybill);
    if (isUsableHttpUrl(fresh) && !candidates.includes(fresh)) candidates.unshift(fresh);
    if (isUsableHttpUrl(fresh) && shipmentId) {
      await prisma.shipment
        .update({ where: { id: shipmentId }, data: { labelUrl: fresh } })
        .catch(() => undefined);
    }
  } catch (err: any) {
    logger.warn('Could not refresh Delhivery packing slip', { waybill: cleanWaybill, error: err.message });
  }
  if (options?.forceRefresh && isUsableHttpUrl(currentUrl) && !candidates.includes(currentUrl)) {
    candidates.push(currentUrl);
  }

  for (const url of candidates) {
    try {
      const buf = await downloadLabelBytes(url);
      if (isValidPdfBuffer(buf)) {
        await persistOrderLabelToStorage({
          orderId,
          shipmentId,
          waybill: cleanWaybill,
          pdfBuffer: buf,
          freshLabelUrl: url === fresh ? fresh : undefined,
        });
      }
      return buf;
    } catch (err: any) {
      logger.warn('Packing slip download failed', { waybill: cleanWaybill, error: err.message });
    }
  }
  return null;
}

/**
 * Best-effort archival of an order's official carrier PDF right after dispatch,
 * external sync, or webhook binding so later downloads stay fast and immune to S3 expiry.
 */
export async function cacheOrderLabelPdf(params: {
  orderId: number;
  shipmentId?: number;
  waybill: string;
  labelUrl?: string | null;
  storagePath?: string | null;
  courier?: string | null;
  orderName?: string | null;
  externalShipmentId?: string | null;
  candidateOrderIds?: Array<string | null | undefined>;
  forceRefresh?: boolean;
}): Promise<boolean> {
  if (!params.waybill) return false;
  if (
    !params.forceRefresh &&
    params.storagePath &&
    typeof firebaseService.doesLabelPathMatchWaybill === 'function' &&
    firebaseService.doesLabelPathMatchWaybill(params.storagePath, params.waybill)
  ) {
    return true;
  }
  try {
    const pdf = await loadFreshLabelPdf(
      params.waybill,
      params.labelUrl,
      params.shipmentId,
      params.courier,
      {
        orderId: params.orderId,
        storagePath: params.storagePath,
        orderName: params.orderName,
        externalShipmentId: params.externalShipmentId,
        candidateOrderIds: params.candidateOrderIds,
        forceRefresh: params.forceRefresh,
      }
    );
    return isValidPdfBuffer(pdf);
  } catch (err: any) {
    logger.debug('Background label archival skipped', {
      orderId: params.orderId,
      waybill: params.waybill,
      error: err?.message,
    });
    return false;
  }
}

export function parsePositiveInt(val: any): number | null {
  // Whole string must be digits: parseInt('12junk') would otherwise act on record 12.
  if (!/^\d+$/.test(String(val ?? '').trim())) return null;
  const n = Number(String(val).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
