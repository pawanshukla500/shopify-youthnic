import axios from 'axios';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import delhiveryService from '../modules/delhivery/delhivery.service';
import velocityService from '../modules/velocity/velocity.service';
import { isVelocityCourier } from '../utils/courier';
import { isExpiredSignedUrl, isUsableHttpUrl } from '../utils/signed-url';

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

export async function loadFreshLabelPdf(
  waybill: string,
  currentUrl?: string | null,
  shipmentId?: number,
  courier?: string | null
): Promise<Buffer | null> {
  const candidates: string[] = [];
  if (isUsableHttpUrl(currentUrl)) candidates.push(currentUrl);

  if (isVelocityCourier(courier, currentUrl, waybill)) {
    try {
      const vPdf = await velocityService.fetchOfficialLabelPdf(waybill, currentUrl);
      if (vPdf) return vPdf;
    } catch (err: any) {
      logger.warn('Velocity shipping label download failed', { waybill, currentUrl, error: err.message });
    }
    return null;
  }

  try {
    const fresh = await delhiveryService.generateLabel(waybill);
    if (isUsableHttpUrl(fresh) && !candidates.includes(fresh)) candidates.unshift(fresh);
    if (isUsableHttpUrl(fresh) && shipmentId) {
      await prisma.shipment
        .update({ where: { id: shipmentId }, data: { labelUrl: fresh } })
        .catch(() => undefined);
    }
  } catch (err: any) {
    logger.warn('Could not refresh Delhivery packing slip', { waybill, error: err.message });
  }

  for (const url of candidates) {
    try {
      return await downloadLabelBytes(url);
    } catch (err: any) {
      logger.warn('Packing slip download failed', { waybill, error: err.message });
    }
  }
  return null;
}

export function parsePositiveInt(val: any): number | null {
  // Whole string must be digits: parseInt('12junk') would otherwise act on record 12.
  if (!/^\d+$/.test(String(val ?? '').trim())) return null;
  const n = Number(String(val).trim());
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
