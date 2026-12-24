import axios, { AxiosInstance } from 'axios';
import { config } from '../../config';
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { withRetry } from '../../utils/retry';

export interface VmsVideoRecord {
  id: string;
  tracking_id?: string | null;
  order_id?: string | null;
  marketplace?: string | null;
  station_id?: string | null;
  started_at?: string | null;
  ended_at?: string | null;
  recorded_at?: string | null;
  duration_ms?: number | string | null;
  size_bytes?: number | string | null;
  mime_type?: string | null;
  width?: number | string | null;
  height?: number | string | null;
  fps?: number | string | null;
  upload_status?: string | null;
  uploaded_at?: string | null;
  review_status?: string | null;
}

export interface SerializedPackingVideo {
  id: number;
  orderId: number;
  vmsVideoId: string;
  vmsOrderId: string;
  trackingId: string | null;
  marketplace: string | null;
  stationId: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
  recordedAt: Date | null;
  durationMs: number | null;
  sizeBytes: number | null;
  mimeType: string | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  uploadStatus: string;
  uploadedAt: Date | null;
  reviewStatus: string | null;
  playbackUrl: string | null;
  playbackExpiresAt: Date | null;
  playbackFetchedAt: Date | null;
  syncedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const PLAYBACK_REFRESH_MARGIN_MS = 60_000;
const PLAYBACK_NO_EXPIRY_TTL_MS = 3 * 60_000;

export function normalizeVmsOrderId(orderName?: string | null): string {
  return String(orderName || '').trim().replace(/^#+/, '');
}

function parseOptionalInt(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : parseInt(String(val), 10);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function parseOptionalFloat(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseOptionalDate(val: unknown): Date | null {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(String(val));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function serializePackingVideo(row: any): SerializedPackingVideo {
  return {
    id: row.id,
    orderId: row.orderId,
    vmsVideoId: row.vmsVideoId,
    vmsOrderId: row.vmsOrderId,
    trackingId: row.trackingId ?? null,
    marketplace: row.marketplace ?? null,
    stationId: row.stationId ?? null,
    startedAt: row.startedAt ?? null,
    endedAt: row.endedAt ?? null,
    recordedAt: row.recordedAt ?? null,
    durationMs: row.durationMs ?? null,
    sizeBytes: row.sizeBytes != null ? Number(row.sizeBytes) : null,
    mimeType: row.mimeType ?? null,
    width: row.width ?? null,
    height: row.height ?? null,
    fps: row.fps ?? null,
    uploadStatus: row.uploadStatus || 'completed',
    uploadedAt: row.uploadedAt ?? null,
    reviewStatus: row.reviewStatus ?? null,
    playbackUrl: row.playbackUrl ?? null,
    playbackExpiresAt: row.playbackExpiresAt ?? null,
    playbackFetchedAt: row.playbackFetchedAt ?? null,
    syncedAt: row.syncedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function isPlaybackUrlFresh(
  video: { playbackUrl?: string | null; playbackExpiresAt?: Date | string | null; playbackFetchedAt?: Date | string | null },
  nowMs = Date.now()
): boolean {
  if (!video.playbackUrl) return false;
  if (video.playbackExpiresAt) {
    const expMs = new Date(video.playbackExpiresAt).getTime();
    return Number.isFinite(expMs) && expMs - nowMs > PLAYBACK_REFRESH_MARGIN_MS;
  }
  if (video.playbackFetchedAt) {
    const fetchedMs = new Date(video.playbackFetchedAt).getTime();
    return Number.isFinite(fetchedMs) && nowMs - fetchedMs < PLAYBACK_NO_EXPIRY_TTL_MS;
  }
  return false;
}

class VmsService {
  resolveBaseUrl(): string {
    const raw = (config.vms?.endpointUrl || 'https://vms.youthnic.shop/api/v1').trim().replace(/\/+$/, '');
    if (!raw) return 'https://vms.youthnic.shop/api/v1';
    if (/\/api\/v1$/i.test(raw)) return raw;
    return `${raw}/api/v1`;
  }

  isConfigured(): boolean {
    return Boolean(config.vms?.enabled !== false && config.vms?.apiKey?.trim() && this.resolveBaseUrl());
  }

  private createClient(): AxiosInstance {
    if (!this.isConfigured()) {
      throw new Error('VMS API is not configured (set VMS_API_KEY and VMS_API_ENDPOINT_URL)');
    }
    return axios.create({
      baseURL: this.resolveBaseUrl(),
      timeout: 15_000,
      headers: {
        'X-API-Key': config.vms.apiKey.trim(),
        Accept: 'application/json',
      },
    });
  }

  /**
   * Query VMS /videos endpoint with optional filters.
   */
  async listVideos(params: {
    orderId?: string;
    trackingId?: string;
    uploadStatus?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ videos: VmsVideoRecord[]; nextCursor: string | null }> {
    const client = this.createClient();
    const query: Record<string, string | number> = {};
    if (params.orderId) query.orderId = params.orderId;
    if (params.trackingId) query.trackingId = params.trackingId;
    if (params.uploadStatus) query.uploadStatus = params.uploadStatus;
    if (params.limit) query.limit = params.limit;
    if (params.cursor) query.cursor = params.cursor;

    const response = await withRetry(() => client.get('/videos', { params: query }), { attempts: 3 });
    const payload = response.data;
    const rawList =
      (Array.isArray(payload?.data) && payload.data) ||
      (Array.isArray(payload?.videos) && payload.videos) ||
      (Array.isArray(payload?.items) && payload.items) ||
      (Array.isArray(payload) ? payload : []);

    const videos = rawList.filter((item: any): item is VmsVideoRecord => Boolean(item && item.id));
    const nextCursor =
      payload?.pagination?.nextCursor ||
      payload?.nextCursor ||
      payload?.meta?.nextCursor ||
      null;

    return { videos, nextCursor };
  }

  /**
   * Fetch a short-lived signed playback URL for a VMS video ID.
   */
  async fetchPlaybackLink(vmsVideoId: string): Promise<{ url: string; expiresAt: Date | null }> {
    const client = this.createClient();
    const response = await withRetry(
      () => client.get(`/videos/${encodeURIComponent(vmsVideoId)}/playback`),
      { attempts: 3 }
    );
    const data = response.data?.data ?? response.data;
    const url = typeof data?.url === 'string' ? data.url.trim() : '';
    if (!url) {
      throw new Error(`VMS playback endpoint did not return a URL for video ${vmsVideoId}`);
    }
    const expiresAt = parseOptionalDate(data?.expiresAt || data?.expires_at);
    return { url, expiresAt };
  }

  private buildUpsertData(orderId: number, fallbackOrderRef: string, video: VmsVideoRecord) {
    const vmsOrderId = normalizeVmsOrderId(video.order_id) || fallbackOrderRef;
    const recordedAt = parseOptionalDate(video.recorded_at) || parseOptionalDate(video.started_at);
    return {
      orderId,
      vmsVideoId: String(video.id),
      vmsOrderId,
      trackingId: video.tracking_id ? String(video.tracking_id).trim() : null,
      marketplace: video.marketplace ? String(video.marketplace).trim() : null,
      stationId: video.station_id ? String(video.station_id).trim() : null,
      startedAt: parseOptionalDate(video.started_at),
      endedAt: parseOptionalDate(video.ended_at),
      recordedAt,
      durationMs: parseOptionalInt(video.duration_ms),
      sizeBytes: parseOptionalFloat(video.size_bytes),
      mimeType: video.mime_type ? String(video.mime_type).trim() : null,
      width: parseOptionalInt(video.width),
      height: parseOptionalInt(video.height),
      fps: parseOptionalInt(video.fps),
      uploadStatus: video.upload_status ? String(video.upload_status).trim() : 'completed',
      uploadedAt: parseOptionalDate(video.uploaded_at),
      reviewStatus: video.review_status ? String(video.review_status).trim() : null,
      syncedAt: new Date(),
    };
  }

  private async upsertAndCachePlayback(
    orderId: number,
    fallbackOrderRef: string,
    video: VmsVideoRecord,
    opts?: { forceRefreshPlayback?: boolean }
  ): Promise<SerializedPackingVideo> {
    const fields = this.buildUpsertData(orderId, fallbackOrderRef, video);
    const upserted = await prisma.packingVideo.upsert({
      where: { vmsVideoId: fields.vmsVideoId },
      create: fields,
      update: fields,
    });

    const canFetchPlayback =
      this.isConfigured() &&
      (!upserted.uploadStatus || upserted.uploadStatus.toLowerCase() === 'completed') &&
      (opts?.forceRefreshPlayback || !isPlaybackUrlFresh(upserted));

    if (canFetchPlayback) {
      try {
        const playback = await this.fetchPlaybackLink(upserted.vmsVideoId);
        const updated = await prisma.packingVideo.update({
          where: { id: upserted.id },
          data: {
            playbackUrl: playback.url,
            playbackExpiresAt: playback.expiresAt,
            playbackFetchedAt: new Date(),
          },
        });
        return serializePackingVideo(updated);
      } catch (err: any) {
        logger.warn('Failed to fetch VMS playback link for packing video', {
          orderId,
          vmsVideoId: upserted.vmsVideoId,
          error: err?.message,
        });
      }
    }

    return serializePackingVideo(upserted);
  }

  /**
   * Look up and store all VMS packing videos matching a single OMS order by order ID
   * (e.g. #26YOU7076 -> orderId=26YOU7076), with verified tracking-ID fallback.
   */
  async syncOrderPackingVideos(
    orderId: number,
    opts?: { forceRefreshPlayback?: boolean }
  ): Promise<{
    configured: boolean;
    syncedCount: number;
    videos: SerializedPackingVideo[];
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        shopifyOrderName: true,
        shipment: { select: { waybillNumber: true } },
      },
    });

    if (!order) {
      throw new Error(`Order ${orderId} not found`);
    }

    const configured = this.isConfigured();
    if (!configured) {
      const existing = await prisma.packingVideo.findMany({
        where: { orderId },
        orderBy: [{ recordedAt: 'desc' }, { createdAt: 'desc' }],
      });
      return {
        configured: false,
        syncedCount: 0,
        videos: existing.map(serializePackingVideo),
      };
    }

    const bareOrderId = normalizeVmsOrderId(order.shopifyOrderName);
    const rawOrderId = String(order.shopifyOrderName || '').trim();
    const collected = new Map<string, VmsVideoRecord>();

    if (bareOrderId) {
      const bareRes = await this.listVideos({ orderId: bareOrderId, limit: 50 });
      for (const v of bareRes.videos) {
        collected.set(String(v.id), v);
      }
    }

    if (collected.size === 0 && rawOrderId && rawOrderId !== bareOrderId) {
      const rawRes = await this.listVideos({ orderId: rawOrderId, limit: 50 });
      for (const v of rawRes.videos) {
        collected.set(String(v.id), v);
      }
    }

    const awb = order.shipment?.waybillNumber?.trim();
    if (collected.size === 0 && awb) {
      const awbRes = await this.listVideos({ trackingId: awb, limit: 20 });
      for (const v of awbRes.videos) {
        const videoOrderRef = normalizeVmsOrderId(v.order_id);
        if (!videoOrderRef || videoOrderRef.toUpperCase() === bareOrderId.toUpperCase()) {
          collected.set(String(v.id), v);
        }
      }
    }

    for (const video of collected.values()) {
      await this.upsertAndCachePlayback(orderId, bareOrderId, video, opts);
    }

    const stored = await prisma.packingVideo.findMany({
      where: { orderId },
      orderBy: [{ recordedAt: 'desc' }, { createdAt: 'desc' }],
    });

    return {
      configured: true,
      syncedCount: collected.size,
      videos: stored.map(serializePackingVideo),
    };
  }

  /**
   * Retrieve stored packing videos for an order, auto-syncing on first view when
   * empty and automatically refreshing expired signed playback URLs in Postgres.
   */
  async getOrderPackingVideos(
    orderId: number,
    opts?: { syncIfEmpty?: boolean; refreshStalePlayback?: boolean }
  ): Promise<{
    configured: boolean;
    videos: SerializedPackingVideo[];
    syncError?: string;
  }> {
    const configured = this.isConfigured();
    const existing = await prisma.packingVideo.findMany({
      where: { orderId },
      orderBy: [{ recordedAt: 'desc' }, { createdAt: 'desc' }],
    });

    if (existing.length === 0 && opts?.syncIfEmpty !== false && configured) {
      try {
        const synced = await this.syncOrderPackingVideos(orderId);
        return { configured: synced.configured, videos: synced.videos };
      } catch (err: any) {
        logger.warn('Auto-sync VMS packing videos failed on order read', { orderId, error: err?.message });
        return { configured, videos: [], syncError: err?.message };
      }
    }

    if (existing.length > 0 && opts?.refreshStalePlayback !== false && configured) {
      const refreshed: SerializedPackingVideo[] = [];
      for (const row of existing) {
        if (!isPlaybackUrlFresh(row) && (!row.uploadStatus || row.uploadStatus.toLowerCase() === 'completed')) {
          try {
            refreshed.push(await this.refreshVideoPlayback(orderId, row.id));
            continue;
          } catch (err: any) {
            logger.warn('Failed to refresh stale VMS playback link', {
              orderId,
              videoId: row.id,
              vmsVideoId: row.vmsVideoId,
              error: err?.message,
            });
          }
        }
        refreshed.push(serializePackingVideo(row));
      }
      return { configured, videos: refreshed };
    }

    return { configured, videos: existing.map(serializePackingVideo) };
  }

  /**
   * Refresh and store a fresh signed playback URL for a specific PackingVideo row.
   */
  async refreshVideoPlayback(orderId: number, videoRowId: number): Promise<SerializedPackingVideo> {
    const row = await prisma.packingVideo.findFirst({
      where: { id: videoRowId, orderId },
    });
    if (!row) {
      throw new Error(`Packing video ${videoRowId} not found for order ${orderId}`);
    }
    const playback = await this.fetchPlaybackLink(row.vmsVideoId);
    const updated = await prisma.packingVideo.update({
      where: { id: row.id },
      data: {
        playbackUrl: playback.url,
        playbackExpiresAt: playback.expiresAt,
        playbackFetchedAt: new Date(),
      },
    });
    return serializePackingVideo(updated);
  }

  /**
   * Periodic background sync: pull recent completed VMS recordings and map them to
   * matching OMS orders by order ID so playback links are stored even before UI open.
   */
  async syncRecentVideos(limit = 100): Promise<{
    configured: boolean;
    fetched: number;
    matched: number;
    upserted: number;
  }> {
    if (!this.isConfigured()) {
      return { configured: false, fetched: 0, matched: 0, upserted: 0 };
    }

    const { videos } = await this.listVideos({
      uploadStatus: 'completed',
      limit: Math.min(Math.max(limit, 1), 100),
    });

    if (videos.length === 0) {
      return { configured: true, fetched: 0, matched: 0, upserted: 0 };
    }

    const bareNames = Array.from(
      new Set(
        videos
          .map((v) => normalizeVmsOrderId(v.order_id))
          .filter(Boolean)
      )
    );

    const candidateNames = Array.from(
      new Set(
        bareNames.flatMap((name) => [name, `#${name}`, name.toUpperCase(), `#${name.toUpperCase()}`])
      )
    );

    const matchedOrders = candidateNames.length
      ? await prisma.order.findMany({
          where: { shopifyOrderName: { in: candidateNames } },
          select: { id: true, shopifyOrderName: true },
        })
      : [];

    const orderIdByNormalizedName = new Map<string, number>();
    for (const o of matchedOrders) {
      const key = normalizeVmsOrderId(o.shopifyOrderName).toUpperCase();
      if (key && !orderIdByNormalizedName.has(key)) {
        orderIdByNormalizedName.set(key, o.id);
      }
    }

    let matched = 0;
    let upserted = 0;
    for (const video of videos) {
      const normalizedRef = normalizeVmsOrderId(video.order_id);
      if (!normalizedRef) continue;
      const targetOrderId = orderIdByNormalizedName.get(normalizedRef.toUpperCase());
      if (!targetOrderId) continue;

      matched += 1;
      await this.upsertAndCachePlayback(targetOrderId, normalizedRef, video);
      upserted += 1;
    }

    return {
      configured: true,
      fetched: videos.length,
      matched,
      upserted,
    };
  }
}

export const vmsService = new VmsService();
export default vmsService;
