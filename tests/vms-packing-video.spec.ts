import express from 'express';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { prismaStub, axiosGetMock, axiosCreateMock } = vi.hoisted(() => {
  const axiosGetMock = vi.fn();
  const axiosCreateMock = vi.fn(() => ({
    get: axiosGetMock,
    interceptors: {
      request: { use: vi.fn(), eject: vi.fn() },
      response: { use: vi.fn(), eject: vi.fn() },
    },
  }));
  return {
    prismaStub: {
      order: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        count: vi.fn(),
      },
      packingVideo: {
        findMany: vi.fn(),
        findFirst: vi.fn(),
        upsert: vi.fn(),
        update: vi.fn(),
      },
    },
    axiosGetMock,
    axiosCreateMock,
  };
});

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('axios', () => ({
  default: {
    create: axiosCreateMock,
    isAxiosError: () => false,
  },
}));

import { config } from '../src/config';
import vmsService, { isPlaybackUrlFresh, normalizeVmsOrderId } from '../src/modules/vms/vms.service';
import { registerOrdersCoreRoutes } from '../src/routes/api-orders-core';

describe('VMS Packing Video integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.vms.apiKey = 'test-vms-api-key';
    config.vms.endpointUrl = 'https://vms.youthnic.shop/api/v1';
    config.vms.enabled = true;
  });

  it('normalizes Shopify order names to VMS orderId and checks playback link freshness', () => {
    expect(normalizeVmsOrderId('#26YOU7076')).toBe('26YOU7076');
    expect(normalizeVmsOrderId(' 26YOU6924-EX-FWD ')).toBe('26YOU6924-EX-FWD');

    const now = Date.now();
    expect(isPlaybackUrlFresh({ playbackUrl: 'https://cdn/v.mp4', playbackExpiresAt: new Date(now + 120_000) }, now)).toBe(true);
    expect(isPlaybackUrlFresh({ playbackUrl: 'https://cdn/v.mp4', playbackExpiresAt: new Date(now + 20_000) }, now)).toBe(false);
    expect(isPlaybackUrlFresh({ playbackUrl: null, playbackExpiresAt: new Date(now + 120_000) }, now)).toBe(false);
  });

  it('syncs packing video by stripped order ID and stores metadata + signed playback URL against orderId', async () => {
    prismaStub.order.findUnique.mockResolvedValueOnce({
      id: 7076,
      shopifyOrderName: '#26YOU7076',
      shipment: { waybillNumber: 'VELP1645734349' },
    });

    const sampleRecord = {
      id: 'fdec1b8a-4ec6-4ab2-a3b4-d0ff7ae1cd20',
      tracking_id: 'VELP1645734349',
      order_id: '26YOU7076',
      marketplace: 'Shopify',
      station_id: 'PC-5',
      started_at: '2026-12-23T11:40:48.000Z',
      ended_at: '2026-12-23T11:41:07.000Z',
      recorded_at: '2026-12-23T11:41:07.000Z',
      duration_ms: '19000',
      size_bytes: '11657871',
      mime_type: 'video/mp4',
      width: 2560,
      height: 1440,
      fps: '30',
      upload_status: 'completed',
      uploaded_at: '2026-12-23T11:41:12.000Z',
      review_status: 'none',
    };

    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    axiosGetMock
      .mockResolvedValueOnce({ data: { data: [sampleRecord] } })
      .mockResolvedValueOnce({
        data: { data: { url: 'https://storage.googleapis.com/vms-bucket/video.mp4?sig=abc', expiresAt } },
      });

    const storedRow = {
      id: 11,
      orderId: 7076,
      vmsVideoId: sampleRecord.id,
      vmsOrderId: '26YOU7076',
      trackingId: 'VELP1645734349',
      marketplace: 'Shopify',
      stationId: 'PC-5',
      durationMs: 19000,
      sizeBytes: 11657871,
      mimeType: 'video/mp4',
      width: 2560,
      height: 1440,
      fps: 30,
      uploadStatus: 'completed',
      playbackUrl: null,
      playbackExpiresAt: null,
      playbackFetchedAt: null,
      syncedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const updatedRow = {
      ...storedRow,
      playbackUrl: 'https://storage.googleapis.com/vms-bucket/video.mp4?sig=abc',
      playbackExpiresAt: new Date(expiresAt),
      playbackFetchedAt: new Date(),
    };
    prismaStub.packingVideo.upsert.mockResolvedValueOnce(storedRow);
    prismaStub.packingVideo.update.mockResolvedValueOnce(updatedRow);
    prismaStub.packingVideo.findMany.mockResolvedValueOnce([updatedRow]);

    const res = await vmsService.syncOrderPackingVideos(7076);

    expect(res.configured).toBe(true);
    expect(res.syncedCount).toBe(1);
    expect(res.videos).toHaveLength(1);
    expect(res.videos[0].vmsOrderId).toBe('26YOU7076');
    expect(res.videos[0].playbackUrl).toContain('storage.googleapis.com');

    expect(axiosCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://vms.youthnic.shop/api/v1',
        headers: expect.objectContaining({ 'X-API-Key': 'test-vms-api-key' }),
      })
    );
    expect(axiosGetMock).toHaveBeenNthCalledWith(1, '/videos', { params: { orderId: '26YOU7076', limit: 50 } });
    expect(axiosGetMock).toHaveBeenNthCalledWith(2, '/videos/fdec1b8a-4ec6-4ab2-a3b4-d0ff7ae1cd20/playback');
    expect(prismaStub.packingVideo.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { vmsVideoId: sampleRecord.id },
        create: expect.objectContaining({
          orderId: 7076,
          vmsOrderId: '26YOU7076',
          trackingId: 'VELP1645734349',
          durationMs: 19000,
        }),
      })
    );
    expect(prismaStub.packingVideo.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 11 },
        data: expect.objectContaining({
          playbackUrl: 'https://storage.googleapis.com/vms-bucket/video.mp4?sig=abc',
        }),
      })
    );
  });

  it('refreshes expired signed playback link on read without re-listing all videos', async () => {
    const expiredRow = {
      id: 22,
      orderId: 7076,
      vmsVideoId: 'vid-expired',
      vmsOrderId: '26YOU7076',
      uploadStatus: 'completed',
      playbackUrl: 'https://storage.googleapis.com/old-expired',
      playbackExpiresAt: new Date(Date.now() - 10_000),
      playbackFetchedAt: new Date(Date.now() - 600_000),
      syncedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const refreshedRow = {
      ...expiredRow,
      playbackUrl: 'https://storage.googleapis.com/fresh-link',
      playbackExpiresAt: new Date(Date.now() + 300_000),
      playbackFetchedAt: new Date(),
    };

    prismaStub.packingVideo.findMany.mockResolvedValueOnce([expiredRow]);
    prismaStub.packingVideo.findFirst.mockResolvedValueOnce(expiredRow);
    axiosGetMock.mockResolvedValueOnce({
      data: { data: { url: 'https://storage.googleapis.com/fresh-link', expiresAt: refreshedRow.playbackExpiresAt.toISOString() } },
    });
    prismaStub.packingVideo.update.mockResolvedValueOnce(refreshedRow);

    const res = await vmsService.getOrderPackingVideos(7076);
    expect(res.videos[0].playbackUrl).toBe('https://storage.googleapis.com/fresh-link');
    expect(axiosGetMock).toHaveBeenCalledWith('/videos/vid-expired/playback');
  });

  it('matches recent VMS recordings to OMS orders by order ID in batch sync', async () => {
    axiosGetMock
      .mockResolvedValueOnce({
        data: {
          data: [
            { id: 'v-1', order_id: '26YOU7076', tracking_id: 'VEL1', upload_status: 'completed' },
            { id: 'v-2', order_id: 'UNKNOWN99', tracking_id: 'VEL2', upload_status: 'completed' },
          ],
        },
      })
      .mockResolvedValueOnce({
        data: { data: { url: 'https://storage.googleapis.com/batch.mp4', expiresAt: new Date(Date.now() + 300_000).toISOString() } },
      });

    prismaStub.order.findMany.mockResolvedValueOnce([{ id: 7076, shopifyOrderName: '#26YOU7076' }]);
    const row = {
      id: 33,
      orderId: 7076,
      vmsVideoId: 'v-1',
      vmsOrderId: '26YOU7076',
      uploadStatus: 'completed',
      playbackUrl: null,
      playbackExpiresAt: null,
      playbackFetchedAt: null,
      syncedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    prismaStub.packingVideo.upsert.mockResolvedValueOnce(row);
    prismaStub.packingVideo.update.mockResolvedValueOnce({ ...row, playbackUrl: 'https://storage.googleapis.com/batch.mp4' });

    const stats = await vmsService.syncRecentVideos(50);
    expect(stats).toEqual({ configured: true, fetched: 2, matched: 1, upserted: 1 });
  });

  it('registers /orders/:id/packing-videos* routes and serves them cleanly', async () => {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerOrdersCoreRoutes(router);
    app.use('/api', router);

    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = server.address().port;
      prismaStub.order.findUnique.mockResolvedValueOnce({ id: 7076 });
      const syncSpy = vi.spyOn(vmsService, 'getOrderPackingVideos').mockResolvedValueOnce({
        configured: true,
        videos: [
          {
            id: 1,
            orderId: 7076,
            vmsVideoId: 'fdec1b8a',
            vmsOrderId: '26YOU7076',
            trackingId: 'VELP1645734349',
            marketplace: 'Shopify',
            stationId: 'PC-5',
            startedAt: null,
            endedAt: null,
            recordedAt: null,
            durationMs: 19000,
            sizeBytes: 11657871,
            mimeType: 'video/mp4',
            width: 2560,
            height: 1440,
            fps: 30,
            uploadStatus: 'completed',
            uploadedAt: null,
            reviewStatus: 'none',
            playbackUrl: 'https://storage.googleapis.com/video.mp4',
            playbackExpiresAt: null,
            playbackFetchedAt: null,
            syncedAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
      });

      const resp = await fetch(`http://127.0.0.1:${port}/api/orders/7076/packing-videos`);
      const body: any = await resp.json();
      expect(resp.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.videos).toHaveLength(1);
      expect(syncSpy).toHaveBeenCalledWith(7076);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
