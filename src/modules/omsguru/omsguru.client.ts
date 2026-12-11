import axios, { AxiosInstance } from 'axios';
import { config } from '../../config';
import logger from '../../utils/logger';
import { getRetryAfterMs, withRetry } from '../../utils/retry';
import type { OmsGuruOrderDetails } from './omsguru.types';
import { normalizeOrderName } from './omsguru.types';

/** Documented limit: 60 requests / 5 minutes per client. */
const WINDOW_MS = 5 * 60 * 1000;
const MAX_REQUESTS = 60;

class OmsGuruClient {
  private http: AxiosInstance | null = null;
  private timestamps: number[] = [];
  private channelIdCache: { id: string; name: string; at: number } | null = null;

  isConfigured(): boolean {
    return Boolean(config.omsguru.token && config.omsguru.cid);
  }

  private client(): AxiosInstance {
    if (!this.isConfigured()) {
      throw new Error('OMS Guru is not configured (OMSGURU_TOKEN / OMSGURU_CID)');
    }
    if (!this.http) {
      this.http = axios.create({
        baseURL: config.omsguru.baseUrl,
        timeout: 25_000,
        headers: {
          Authorization: `Bearer ${config.omsguru.token}`,
          'Oms-Cid': config.omsguru.cid,
          Accept: 'application/json',
        },
      });
    }
    return this.http;
  }

  private async throttle(): Promise<void> {
    const now = Date.now();
    this.timestamps = this.timestamps.filter((t) => now - t < WINDOW_MS);
    if (this.timestamps.length < MAX_REQUESTS) {
      this.timestamps.push(now);
      return;
    }
    const waitMs = WINDOW_MS - (now - this.timestamps[0]) + 50;
    logger.warn('OMS Guru rate limit window full; waiting', { waitMs });
    await new Promise((r) => setTimeout(r, Math.max(waitMs, 250)));
    return this.throttle();
  }

  private async request<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(
      async () => {
        await this.throttle();
        try {
          return await fn();
        } catch (error: any) {
          if (error?.response?.status === 429) {
            const retryAfter = getRetryAfterMs(error);
            if (retryAfter != null) {
              await new Promise((r) => setTimeout(r, retryAfter + 100));
            }
          }
          throw error;
        }
      },
      { attempts: 3, baseDelayMs: 500, maxDelayMs: 8_000 }
    );
  }

  private unwrapData(payload: any): any {
    if (payload == null) return null;
    if (payload.error != null && String(payload.error) !== '0') {
      const err: any = new Error(payload.message || `OMS Guru error ${payload.error}`);
      err.omsGuruError = payload.error;
      err.omsGuruPayload = { error: payload.error, message: payload.message };
      throw err;
    }
    return Object.prototype.hasOwnProperty.call(payload, 'data') ? payload.data : payload;
  }

  async listChannels(): Promise<Array<{ id: string; name: string; channel_name: string; company_name: string; status: string }>> {
    const res = await this.request(() => this.client().get('/order_api/list_channels'));
    const data = this.unwrapData(res.data);
    return Array.isArray(data) ? data.map((row) => ({ ...row, id: String(row.id) })) : [];
  }

  async listWarehouses(): Promise<Array<{ id: string; name: string; alias?: string }>> {
    const res = await this.request(() => this.client().get('/order_api/warehouses'));
    const data = this.unwrapData(res.data);
    return Array.isArray(data) ? data.map((row) => ({ ...row, id: String(row.id) })) : [];
  }

  async resolveShopifyChannelId(): Promise<string | null> {
    if (config.omsguru.channelId) return config.omsguru.channelId;
    if (this.channelIdCache && Date.now() - this.channelIdCache.at < 6 * 3600_000) {
      return this.channelIdCache.id;
    }
    const channels = await this.listChannels();
    const match =
      channels.find((c) => /shopify/i.test(c.channel_name) && /vb\s*export/i.test(c.company_name || c.name)) ||
      channels.find((c) => /shopify/i.test(c.channel_name) || /shopify/i.test(c.name));
    if (!match) return null;
    this.channelIdCache = { id: String(match.id), name: match.name, at: Date.now() };
    return this.channelIdCache.id;
  }

  /**
   * Single-order lookup. Send exactly one of order_id / sub_order_id / id.
   * Channel order ids are matched without a leading #.
   */
  async orderDetails(params: {
    orderId?: string;
    subOrderId?: string;
    id?: string;
  }): Promise<OmsGuruOrderDetails | null> {
    const identifiers = Object.entries({
      order_id: normalizeOrderName(params.orderId),
      sub_order_id: String(params.subOrderId ?? '').trim(),
      id: String(params.id ?? '').trim(),
    }).filter(([, value]) => value);
    if (identifiers.length !== 1) {
      throw new Error('order_details requires exactly one of order_id, sub_order_id, or id');
    }
    const body = new URLSearchParams(identifiers);

    const res = await this.request(() =>
      this.client().post('/order_api/order_details', body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })
    );
    const data = this.unwrapData(res.data);
    if (Array.isArray(data)) return (data[0] as OmsGuruOrderDetails) || null;
    if (data && typeof data === 'object') return data as OmsGuruOrderDetails;
    return null;
  }

  /** Packing evidence only; date bounds are Unix seconds and at most 45 days apart. */
  async packLogs(warehouseId?: string, range?: { start: number; end: number }, channelCompanyId?: string): Promise<any[]> {
    const wh = warehouseId || config.omsguru.warehouseId;
    if (!wh) throw new Error('pack_logs requires warehouse_id');
    const end = range?.end ?? Math.floor(Date.now() / 1000);
    const start = range?.start ?? end - 7 * 86400;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
        start < 1431349783 || end > 9999999999 || end < start) {
      throw new Error('pack_logs requires valid Unix-second date timestamps');
    }
    if (end - start > 45 * 86400) throw new Error('pack_logs date range must not exceed 45 days');
    const body = new URLSearchParams({
      warehouse_id: String(wh), start_date: String(start), end_date: String(end),
    });
    if (channelCompanyId) body.set('channel_company_id', channelCompanyId);
    const res = await this.request(() =>
      this.client().post('/order_api/pack_logs', body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      })
    );
    const data = this.unwrapData(res.data);
    return Array.isArray(data) ? data : [];
  }

  /**
   * Public API v1.0.1 documents create_order for offline/custom channels only.
   * Never call this for native Shopify channel orders — it would duplicate OMS records.
   */
  assertNoShopifyCreateOrder(): never {
    throw new Error(
      'OMS Guru create_order is for offline/custom channels only. Shopify orders must use the native Shopify channel import.'
    );
  }
}

export const omsGuruClient = new OmsGuruClient();
export default omsGuruClient;
