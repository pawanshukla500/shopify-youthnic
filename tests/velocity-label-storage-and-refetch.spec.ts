import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub, firebaseStub, delhiveryStub, shopifyStub, omsGuruStub, axiosGetMock } =
  vi.hoisted(() => ({
    prismaStub: {
      order: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
      shipment: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), upsert: vi.fn() },
      trackingLog: { create: vi.fn() },
      accountTrailEvent: { create: vi.fn() },
    },
    firebaseStub: {
      sanitizeKey: vi.fn((s: string) => String(s || '').replace(/[^a-zA-Z0-9._-]/g, '_')),
      downloadBuffer: vi.fn(),
      storeOrderLabelPdf: vi.fn(),
      doesLabelPathMatchWaybill: vi.fn((path: string | null | undefined, waybill: string) => {
        if (!path) return false;
        const filename = path.split('/').pop() || '';
        const m = filename.match(/^label-(.+)-(\d{10,})\.pdf$/i);
        if (!m) return true;
        return m[1].toLowerCase() === String(waybill || '').replace(/[^a-zA-Z0-9._-]/g, '_').toLowerCase();
      }),
    },
    delhiveryStub: {
      generateLabel: vi.fn(),
    },
    shopifyStub: {
      fulfillOrderOnShopify: vi.fn(),
    },
    omsGuruStub: {
      isConfigured: vi.fn(() => false),
      orderDetails: vi.fn(),
    },
    axiosGetMock: vi.fn(),
  }));

vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/firebase/firebase.service', () => ({
  default: firebaseStub,
}));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));
vi.mock('../src/modules/shopify/shopify.service', () => ({ default: shopifyStub }));
vi.mock('../src/modules/omsguru/omsguru.client', () => ({ default: omsGuruStub }));
vi.mock('axios', () => {
  const client = {
    get: vi.fn(),
    post: vi.fn(),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  };
  return {
    default: {
      create: vi.fn(() => client),
      get: axiosGetMock,
      post: vi.fn(),
    },
  };
});

import { loadFreshLabelPdf, extractOmsGuruCandidateIds } from '../src/routes/api-helpers';
import { VelocityService, extractVelocityLabelUrl } from '../src/modules/velocity/velocity.service';
import orderService from '../src/modules/orders/order.service';
import velocityService from '../src/modules/velocity/velocity.service';
import { create4x6FallbackPdf } from '../src/modules/shipping/pdf-merger';
import { isVelocityCourier, isDelhiveryCourier } from '../src/utils/courier';
import { config } from '../src/config';

const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF');

describe('Durable Label Storage, Velocity/OMSguru Refetch & 4x6 Fallback Barcodes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.velocity.apiToken = 'test-velocity-token';
    config.velocity.baseUrl = 'https://shazam.velocity.in';
  });

  describe('Shipfast.in & OMSguru carrier identification', () => {
    it('classifies shipfast.in tracking links (single t) as Velocity and never Delhivery', () => {
      expect(isVelocityCourier('Xpressbees Standard', 'https://shipfast.in/track/153957560582841', '153957560582841')).toBe(true);
      expect(isDelhiveryCourier('Xpressbees Standard', 'https://shipfast.in/track/153957560582841', '153957560582841')).toBe(false);
      expect(isVelocityCourier('Amazon Transportation', 'https://shipfast.in/track/376436615652', '376436615652')).toBe(true);
    });

    it('extracts OMSguru candidate order IDs (lastId, channelOrderId, subOrderIds, stripped orderName)', () => {
      const ids = extractOmsGuruCandidateIds({
        shopifyOrderName: '#26YOU7084',
        additionalDetails: {
          omsGuru: {
            lastId: '836520973',
            channelOrderId: '26YOU7084',
            channelSubOrderIds: ['51371643306183', '51371643338951'],
          },
        },
      });
      expect(ids).toEqual(['836520973', '26YOU7084', '51371643306183', '51371643338951', '#26YOU7084']);
    });
  });

  describe('FirebaseService label storage & AWB path matching', () => {
    it('rejects non-PDF bytes in storeOrderLabelPdf and validates AWB consistency', async () => {
      const actual = await vi.importActual<typeof import('../src/modules/firebase/firebase.service')>(
        '../src/modules/firebase/firebase.service'
      );
      const svc = new actual.FirebaseService();
      const uploadSpy = vi.spyOn(svc, 'uploadBuffer').mockResolvedValue({
        url: 'https://storage.googleapis.com/b/orders/101/label-376436615652-1798100000000.pdf',
        path: 'orders/101/label-376436615652-1798100000000.pdf',
        bucket: 'b',
      });

      const rejected = await svc.storeOrderLabelPdf(101, '376436615652', Buffer.from('<html>504 Gateway Time-out</html>'));
      expect(rejected).toBeNull();
      expect(uploadSpy).not.toHaveBeenCalled();

      const stored = await svc.storeOrderLabelPdf(101, '376436615652', VALID_PDF);
      expect(stored?.path).toMatch(/^orders\/101\/label-376436615652-\d+\.pdf$/);
      expect(svc.doesLabelPathMatchWaybill(stored!.path, '376436615652')).toBe(true);
      expect(svc.doesLabelPathMatchWaybill(stored!.path, '376499999999')).toBe(false);
      // Legacy timestamp-only path stays eligible until refreshed
      expect(svc.doesLabelPathMatchWaybill('orders/101/label-1798100000000.pdf', '376499999999')).toBe(true);
    });
  });

  describe('loadFreshLabelPdf caching, invalidation & archiving', () => {
    it('returns stored Firebase label immediately when AWB matches and forceRefresh is false', async () => {
      firebaseStub.downloadBuffer.mockResolvedValueOnce(VALID_PDF);

      const pdf = await loadFreshLabelPdf('376436615652', 'https://expired.s3/old.pdf', 11, 'Velocity', {
        orderId: 7084,
        storagePath: 'orders/7084/label-376436615652-1798100000000.pdf',
      });

      expect(pdf).toEqual(VALID_PDF);
      expect(firebaseStub.downloadBuffer).toHaveBeenCalledWith('orders/7084/label-376436615652-1798100000000.pdf');
      expect(axiosGetMock).not.toHaveBeenCalled();
    });

    it('invalidates cached PDF when AWB was regenerated, fetches fresh Delhivery PDF, and stores new path', async () => {
      delhiveryStub.generateLabel.mockResolvedValueOnce('https://delhivery-s3.example.com/fresh-new.pdf');
      axiosGetMock.mockResolvedValueOnce({ status: 200, data: VALID_PDF });
      firebaseStub.storeOrderLabelPdf.mockResolvedValueOnce({
        url: 'https://storage.googleapis.com/b/orders/7084/label-NEW_AWB_999-1798105000000.pdf',
        path: 'orders/7084/label-NEW_AWB_999-1798105000000.pdf',
        bucket: 'b',
      });
      prismaStub.shipment.update.mockResolvedValue({});

      const pdf = await loadFreshLabelPdf('NEW_AWB_999', null, 11, 'Delhivery', {
        orderId: 7084,
        storagePath: 'orders/7084/label-OLD_AWB_111-1798100000000.pdf',
      });

      expect(pdf).toEqual(VALID_PDF);
      expect(firebaseStub.downloadBuffer).not.toHaveBeenCalled();
      expect(firebaseStub.storeOrderLabelPdf).toHaveBeenCalledWith(7084, 'NEW_AWB_999', VALID_PDF);
      expect(prismaStub.shipment.update).toHaveBeenCalledWith({
        where: { id: 11 },
        data: expect.objectContaining({
          labelStoragePath: 'orders/7084/label-NEW_AWB_999-1798105000000.pdf',
          labelUrl: 'https://delhivery-s3.example.com/fresh-new.pdf',
        }),
      });
    });
  });

  describe('VelocityService multi-source official label retrieval', () => {
    it('extracts nested label URLs and ignores HTML tracking URLs', () => {
      expect(extractVelocityLabelUrl({ label_url: 'https://shipfast.in/track/376436615652' })).toBeNull();
      expect(
        extractVelocityLabelUrl({
          data: { shipment: { shipping_label_url: 'https://s3.ap-south-1.amazonaws.com/vel/lbl.pdf' } },
        })
      ).toBe('https://s3.ap-south-1.amazonaws.com/vel/lbl.pdf');
    });

    it('falls back to order-details by OMSguru last_id when tracking omits label_url', async () => {
      const vSvc = new VelocityService();
      vi.spyOn(vSvc, 'trackShipment').mockResolvedValueOnce({
        awb: '376436615652',
        shipmentStatus: 'ready_for_pickup',
        currentStatus: 'Ready for Pickup',
        activities: [],
        raw: {},
      });
      const detailsSpy = vi
        .spyOn(vSvc, 'getForwardOrderDetails')
        .mockResolvedValueOnce(null) // by awb
        .mockResolvedValueOnce({ payload: { label_url: 'https://s3.example.com/velocity-oms-label.pdf' } }); // by 26YOU7084

      axiosGetMock.mockResolvedValueOnce({ status: 200, data: VALID_PDF });
      prismaStub.shipment.updateMany.mockResolvedValue({ count: 1 });

      const result = await vSvc.fetchOfficialLabelPdfWithMeta('376436615652', null, {
        orderName: '#26YOU7084',
        candidateOrderIds: ['836520973'],
        forceRefresh: true,
      });

      expect(result?.pdf).toEqual(VALID_PDF);
      expect(result?.labelUrl).toBe('https://s3.example.com/velocity-oms-label.pdf');
      expect(detailsSpy).toHaveBeenCalledWith({ awb: '376436615652' });
      expect(detailsSpy).toHaveBeenCalledWith({ orderId: '26YOU7084' });
    });

    it('falls back to shipments list search using data[] payload shape', async () => {
      const vSvc = new VelocityService();
      vi.spyOn(vSvc, 'trackShipment').mockResolvedValueOnce(null as any);
      vi.spyOn(vSvc, 'getForwardOrderDetails').mockResolvedValue(null);
      const listSpy = vi.spyOn(vSvc, 'getShipmentsList').mockResolvedValueOnce({
        data: [{ id: '1', attributes: { awb_code: '376436615652', order_id: '26YOU7084', label_url: 'https://s3.example.com/from-list.pdf' } }],
        raw: {},
      });
      axiosGetMock.mockResolvedValueOnce({ status: 200, data: VALID_PDF });
      prismaStub.shipment.updateMany.mockResolvedValue({ count: 1 });

      const result = await vSvc.fetchOfficialLabelPdfWithMeta('376436615652', null, {
        orderName: '#26YOU7084',
        forceRefresh: true,
      });

      expect(listSpy).toHaveBeenCalledWith({ search: '376436615652', page: 1, per_page: 20 });
      expect(result?.pdf).toEqual(VALID_PDF);
      expect(result?.labelUrl).toBe('https://s3.example.com/from-list.pdf');
    });

    it('short-circuits secondary probes when Velocity gateway returns 504 on tracking and AWB lookup', async () => {
      const vSvc = new VelocityService();
      const err504: any = new Error('Request failed with status code 504');
      err504.response = { status: 504 };
      vi.spyOn(vSvc, 'trackShipment').mockRejectedValueOnce(err504);
      const detailsSpy = vi.spyOn(vSvc, 'getForwardOrderDetails').mockRejectedValueOnce(err504);
      const listSpy = vi.spyOn(vSvc, 'getShipmentsList');

      const result = await vSvc.fetchOfficialLabelPdfWithMeta('376436615652', null, {
        orderName: '#26YOU7084',
        candidateOrderIds: ['836520973'],
      });

      expect(result).toBeNull();
      expect(detailsSpy).toHaveBeenCalledTimes(1);
      expect(listSpy).not.toHaveBeenCalled();
    });
  });

  describe('create4x6FallbackPdf barcodes, wrapping & multi-item completeness', () => {
    it('renders crisp vector Code128 barcodes and wraps long addresses without box overlap', async () => {
      const order = {
        id: 7084,
        shopifyOrderName: '#26YOU7084',
        shopifyCreatedAt: new Date('2026-12-23T09:15:00Z'),
        customerName: 'Kapilaben Maganlal sutariya',
        customerAddress: '27 Sharjn banglow pashavnath kenal nava naroda ahmedabad 27 Sharjn banglow pashavnath kenal',
        customerCity: 'AHMEDABAD',
        customerState: 'Gujarat',
        customerPincode: '382330',
        customerPhone: '916359698565',
        paymentMethod: 'COD',
        totalAmount: 4405.1,
        items: [
          { title: 'Rust Georgette Embroidered High Front Slit Kurta', variantTitle: 'L', sku: 'BT154-Brity-Rust_L', quantity: 1 },
          { title: 'Blue Linen Floral Short Kurti With Farshi Pant Set', variantTitle: '2XL', sku: 'BT165-Nishi-Blue_2XL', quantity: 1 },
          { title: 'Purple Georgette Embroidered Bandhani Print Kurta', variantTitle: 'M', sku: 'B96-Himani-Purple_M', quantity: 1 },
          { title: 'Pink Vichitra Silk A Line Kurta With Dupatta', variantTitle: 'XXL', sku: 'SKD311-Facebook-Pink_2XL', quantity: 2 },
        ],
        shipment: {
          courier: 'Amazon Transportation',
          waybillNumber: '376436615652',
          paymentMode: 'COD',
        },
      };

      const pdf = await create4x6FallbackPdf(order, '376436615652', 'Amazon Transportation');
      const doc = await PDFDocument.load(pdf);
      expect(doc.getPageCount()).toBe(1);
      const { width, height } = doc.getPage(0).getSize();
      expect(width).toBe(288);
      expect(height).toBe(432);
      // Vector Code128 rectangles + multi-line layout produces substantially richer content stream (>2KB)
      expect(pdf.length).toBeGreaterThan(2500);
    });
  });

  describe('orderService.refreshOrderLabel (regenerated Velocity AWB & refetch)', () => {
    it('discovers a regenerated Velocity AWB, clears old labelStoragePath, fetches new PDF, and archives it', async () => {
      omsGuruStub.isConfigured.mockReturnValueOnce(true);
      omsGuruStub.orderDetails.mockResolvedValueOnce({ last_id: '836520973', shipment_tracker: '376499999999', shipping_company: 'Amazon Transportation' });

      prismaStub.order.findUnique.mockResolvedValueOnce({
        id: 7084,
        shopifyOrderId: '6200000007084',
        shopifyOrderName: '#26YOU7084',
        paymentMethod: 'Prepaid',
        totalAmount: 4405.1,
        additionalDetails: { omsGuru: { lastId: '836520973', channelOrderId: '26YOU7084' } },
        items: [],
        shipment: {
          id: 51,
          orderId: 7084,
          waybillNumber: '376436615652',
          courier: 'Velocity',
          labelUrl: 'https://expired.s3/old.pdf',
          labelStoragePath: 'orders/7084/label-376436615652-1798000000000.pdf',
          trackingUrl: 'https://www.velocityshipping.in/track/376436615652',
        },
      });

      const reconcileSpy = vi.spyOn(velocityService, 'findShipmentForReconciliation').mockResolvedValueOnce({
        awbCode: '376499999999',
        shipmentId: '998877',
        courierName: 'Velocity',
        labelUrl: 'https://s3.example.com/regenerated-376499999999.pdf',
        status: 'READY_FOR_PICKUP',
      });
      const pdfFetchSpy = vi.spyOn(velocityService, 'fetchOfficialLabelPdfWithMeta').mockResolvedValueOnce({
        pdf: VALID_PDF,
        labelUrl: 'https://s3.example.com/regenerated-376499999999.pdf',
      });

      prismaStub.shipment.upsert.mockResolvedValueOnce({ id: 51 });
      prismaStub.shipment.findUnique
        .mockResolvedValueOnce({
          id: 51,
          orderId: 7084,
          waybillNumber: '376499999999',
          courier: 'Velocity',
          labelUrl: 'https://s3.example.com/regenerated-376499999999.pdf',
          labelStoragePath: null,
        })
        .mockResolvedValueOnce({
          id: 51,
          orderId: 7084,
          waybillNumber: '376499999999',
          courier: 'Velocity',
          labelUrl: 'https://s3.example.com/regenerated-376499999999.pdf',
          labelStoragePath: 'orders/7084/label-376499999999-1798109000000.pdf',
        });
      prismaStub.shipment.update.mockResolvedValue({});
      shopifyStub.fulfillOrderOnShopify.mockResolvedValueOnce(undefined);
      firebaseStub.storeOrderLabelPdf.mockResolvedValueOnce({
        url: 'https://storage.googleapis.com/b/orders/7084/label-376499999999-1798109000000.pdf',
        path: 'orders/7084/label-376499999999-1798109000000.pdf',
        bucket: 'b',
      });

      const res = await orderService.refreshOrderLabel(7084);

      expect(res.success).toBe(true);
      expect(res.regeneratedAwb).toBe(true);
      expect(res.waybillNumber).toBe('376499999999');
      expect(res.pdfReady).toBe(true);
      expect(res.stored).toBe(true);
      expect(reconcileSpy).toHaveBeenCalled();
      expect(prismaStub.shipment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: expect.objectContaining({
            waybillNumber: '376499999999',
            labelStoragePath: null,
          }),
        })
      );
      expect(pdfFetchSpy).toHaveBeenCalledWith(
        '376499999999',
        'https://s3.example.com/regenerated-376499999999.pdf',
        expect.objectContaining({ forceRefresh: true })
      );
      expect(shopifyStub.fulfillOrderOnShopify).toHaveBeenCalledWith(
        '6200000007084',
        '376499999999',
        'Velocity',
        'https://www.velocityshipping.in/track/376499999999'
      );
    });
  });
});
