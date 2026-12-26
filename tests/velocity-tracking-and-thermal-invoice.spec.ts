import { describe, it, expect, vi } from 'vitest';
import { getTrackingUrl, isVelocityCourier, normalizeCourierName } from '../src/utils/courier';
import prisma from '../src/database/prisma';
import invoiceService from '../src/modules/invoice/invoice.service';
import { create4x6InvoicePdf } from '../src/modules/shipping/pdf-merger';
import { PDFDocument } from 'pdf-lib';
import shippingLabelService from '../src/modules/delhivery/shipping-label.service';
import kwikengageService from '../src/modules/whatsapp/kwikengage.service';
import {
  renderTransitDelayEmail,
  renderInTransitEmail,
  renderNdrEmail,
  renderOutForDeliveryEmail,
  renderDeliveredEmail,
  renderReturnInitiatedEmail,
} from '../src/modules/email/email-templates';
import emailLogService from '../src/modules/email/email-log.service';
import { carrierTrackingUrl } from '../frontend/src/shared/lib';

describe('Velocity Tracking URL & Customer Notification Synchronization', () => {
  const velocityAwb = 'VEHR9876543210';
  const amazonVelocityAwb = 'PD1234567890';
  const delhiveryAwb = '30100810012345';

  it('correctly identifies Velocity shipments and resolves standard tracking URL', () => {
    expect(isVelocityCourier('Velocity', null, velocityAwb)).toBe(true);
    expect(isVelocityCourier('Amazon Transportation', null, amazonVelocityAwb)).toBe(true);
    expect(isVelocityCourier('Shipfastt', null, 'VEL12345')).toBe(true);

    expect(getTrackingUrl('Velocity', velocityAwb)).toBe(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(getTrackingUrl('Amazon Transportation', amazonVelocityAwb)).toBe(`https://www.velocityshipping.in/track/${amazonVelocityAwb}`);
    expect(getTrackingUrl('Delhivery Express', delhiveryAwb)).toBe(`https://www.delhivery.com/track/package/${delhiveryAwb}`);
  });

  it('generates WhatsApp message with exact Velocity tracking URL', () => {
    const dummyOrder: any = {
      id: 501,
      customerName: 'Priya Verma',
      shopifyOrderName: '#26YOU6001',
      totalAmount: 1299,
      customerPhone: '9876500000',
      paymentMethod: 'COD',
      customerAddress: 'B-402, Royal Residency',
      customerCity: 'Mumbai',
      customerState: 'Maharashtra',
      customerPincode: '400001',
    };

    // ORDER_SHIPPED WhatsApp message
    const shippedMsg = kwikengageService.buildTriggerMessage('ORDER_SHIPPED', dummyOrder, {
      waybillNumber: velocityAwb,
      courierName: 'Velocity',
    });
    expect(shippedMsg).toContain(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(shippedMsg).toContain('Velocity');
    expect(shippedMsg).toContain('#26YOU6001');

    // NDR_ALERT WhatsApp message
    const ndrMsg = kwikengageService.buildTriggerMessage('NDR_ALERT', dummyOrder, {
      waybillNumber: velocityAwb,
      courierName: 'Velocity',
      ndrReason: 'Customer premises closed',
    });
    expect(ndrMsg).toContain(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(ndrMsg).toContain('Velocity attempted to deliver');
    expect(ndrMsg).not.toContain('delhivery.com');
  });

  it('renders Email templates with Velocity tracking URL and carrier branding', () => {
    const emailData: any = {
      orderName: '#26YOU6001',
      customerName: 'Priya Verma',
      waybillNumber: velocityAwb,
      courier: 'Velocity',
      currentLocation: 'Velocity Hub Mumbai',
    };

    const inTransit = renderInTransitEmail(emailData);
    expect(inTransit.html).toContain(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(inTransit.html).toContain('Velocity');

    const transitDelay = renderTransitDelayEmail(emailData);
    expect(transitDelay.html).toContain(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(transitDelay.html).toContain('Track on Velocity →');
    expect(transitDelay.html).toContain('Live tracking powered by Velocity Shipping Network');

    const ndr = renderNdrEmail(emailData);
    expect(ndr.html).toContain(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(ndr.html).toContain('Velocity attempted to deliver your order');
    expect(ndr.html).toContain(velocityAwb);

    const ofd = renderOutForDeliveryEmail(emailData);
    expect(ofd.html).toContain('Velocity Shipping');
    expect(ofd.html).not.toContain('Delhivery');

    const delivered = renderDeliveredEmail(emailData);
    expect(delivered.html).toContain('delivered by Velocity');
    expect(delivered.html).not.toContain('Delhivery');

    const returnInitiated = renderReturnInitiatedEmail({ ...emailData, courier: 'Velocity Reverse' });
    expect(returnInitiated.html).toContain('Velocity Reverse');
    expect(returnInitiated.html).not.toContain('Delhivery');

    const returnMsg = kwikengageService.buildTriggerMessage('RETURN_INITIATED', {
      customerName: 'Priya Verma',
      shopifyOrderName: '#26YOU6001',
      totalAmount: 1299,
    }, { waybillNumber: 'R2757220019VEO', courierName: 'Velocity Reverse' });
    expect(returnMsg).toContain('Velocity');
    expect(returnMsg).not.toContain('Delhivery');
  });

  it('emailLogService.trackClick redirects Velocity AWBs even when log.courier defaulted to Delhivery Express and skips label PDFs', async () => {
    const findSpy = vi.spyOn(prisma.emailLog, 'findUnique').mockResolvedValueOnce({
      id: 6176,
      waybillNumber: '376312623641',
      courier: 'Delhivery Express',
      conversionAt: null,
      order: {
        courierPartner: 'Velocity',
        shipment: {
          waybillNumber: '376312623641',
          courier: 'Velocity',
          labelUrl: 'https://storage.googleapis.com/shopify-134b9.firebasestorage.app/labels/376312623641.pdf',
        },
      },
    } as any);
    const updateSpy = vi.spyOn(prisma.emailLog, 'update').mockResolvedValueOnce({} as any);

    const url = await emailLogService.trackClick(6176, true);
    expect(url).toBe('https://www.velocityshipping.in/track/376312623641');
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // HEAD preview checks must not inflate clickCount
    findSpy.mockResolvedValueOnce({
      id: 6176,
      waybillNumber: '376312623641',
      courier: 'Velocity',
      order: { shipment: { waybillNumber: '376312623641', courier: 'Velocity', labelUrl: null } },
    } as any);
    expect(await emailLogService.trackClick(6176, false)).toBe('https://www.velocityshipping.in/track/376312623641');
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Return AWB that differs from forward shipment uses log.courier, not forward shipment courier
    findSpy.mockResolvedValueOnce({
      id: 6177,
      waybillNumber: '30100810012345',
      courier: 'Delhivery Surface Reverse',
      order: { shipment: { waybillNumber: '376312623641', courier: 'Velocity', labelUrl: 'https://labels.velocityshipping.in/376312623641.pdf' } },
    } as any);
    expect(await emailLogService.trackClick(6177, false)).toBe('https://www.delhivery.com/track/package/30100810012345');

    // Never redirect to a shipping label PDF URL for an unknown courier
    expect(getTrackingUrl('OtherCourier', 'ABC123', 'https://storage.googleapis.com/bucket/labels/abc.pdf')).toBeUndefined();
    expect(await emailLogService.trackClick(0)).toBe('https://youthnic.com');

    findSpy.mockRestore();
    updateSpy.mockRestore();
  });

  it('frontend carrierTrackingUrl produces Velocity tracking links', () => {
    expect(carrierTrackingUrl('Velocity', velocityAwb)).toBe(`https://www.velocityshipping.in/track/${velocityAwb}`);
    expect(carrierTrackingUrl('Amazon Transportation', amazonVelocityAwb)).toBe(`https://www.velocityshipping.in/track/${amazonVelocityAwb}`);
    expect(carrierTrackingUrl('Delhivery Express', delhiveryAwb)).toBe(`https://www.delhivery.com/track/package/${delhiveryAwb}`);
  });
});

describe('4x6" Thermal GST Tax Invoice Layout & Print Standard', () => {
  const dummyOrder: any = {
    id: 601,
    shopifyOrderNumber: '6001',
    shopifyOrderName: '#26YOU6001',
    customerName: 'Ananya Deshmukh',
    customerPhone: '9822012345',
    customerAddress: 'Flat 501, Greenfield Heights',
    customerCity: 'Pune',
    customerState: 'Maharashtra',
    customerPincode: '411001',
    totalAmount: 1899,
    paymentMethod: 'COD',
    shopifyCreatedAt: new Date('2026-10-15T10:00:00Z'),
    items: [
      {
        id: 1,
        title: 'Georgette Foil Print Kurti Set with Dupatta',
        sku: 'KURTI-FOIL-L',
        variantTitle: 'Large',
        quantity: 1,
        price: 1899,
      },
    ],
    shipment: {
      id: 701,
      waybillNumber: 'VEHR1122334455',
      courier: 'Velocity',
      paymentMode: 'COD',
      codAmount: 1899,
      status: 'SHIPPED',
    },
  };

  it('renders the Velocity-style 4x6" invoice HTML with the sample layout fields', () => {
    const html = invoiceService.generateInvoiceHtml(dummyOrder);

    // Thermal wrapper & container
    expect(html).toContain('invoice-wrapper');
    expect(html).toContain('invoice-container');

    // Header: logo + title
    expect(html).toContain('data:image/png;base64,');
    expect(html).toContain('Tax Invoice');

    // Meta grid
    expect(html).toContain('Invoice Date');
    expect(html).toContain('15-Oct-2026');
    expect(html).toContain('#26YOU6001');
    expect(html).toContain('INV-2026-6001');
    expect(html).toContain('Cash on Delivery');
    expect(html).toContain('Youthnic');

    // Parties
    expect(html).toContain('Shipping Address');
    expect(html).toContain('Ananya Deshmukh');
    expect(html).toContain('Flat 501, Greenfield Heights');
    expect(html).toContain('Maharashtra 411001');
    expect(html).toContain('VB EXPORTS');
    expect(html).toContain('24AERPB8666E1ZB');

    // Item row: SKU, HSN, GST inclusive at 5%
    expect(html).toContain('Georgette Foil Print Kurti Set with Dupatta - Large');
    expect(html).toContain('SKU: KURTI-FOIL-L');
    expect(html).toContain('HSN: 6204');
    expect(html).toContain('90.43 | 5%');
    expect(html).toContain('₹1899.00');

    // Totals: COD means nothing received yet
    expect(html).toContain('Payment Received</td><td class="r">₹0.00');
    expect(html).toContain('Total Payment Due</td><td class="r">₹1899.00');
    expect(html).toContain('Amount Chargeable (in words)');
    expect(html).toContain('One Thousand Eight Hundred Ninety Nine Rupees Only');
    expect(html).toContain('This is a computer-generated invoice; no signature is required.');
  });

  it('spreads order discounts across lines so they add up to the order total', () => {
    const d = invoiceService.buildInvoiceData({
      ...dummyOrder,
      paymentMethod: 'prepaid',
      shipment: null,
      totalAmount: 1566,
      totalShipping: 0,
      items: [
        { title: 'Navy Kurta Set', sku: 'A', quantity: 1, price: 999 },
        { title: 'Blue Kurti Set', sku: 'B', quantity: 1, price: 799 },
      ],
    });
    expect(d.lines.map((l) => l.discount)).toEqual([128.9, 103.1]);
    expect(d.lines.map((l) => l.net)).toEqual([870.1, 695.9]);
    expect(Math.round(d.lines.reduce((a, l) => a + l.net, 0) * 100) / 100).toBe(1566);
    expect(d.otherCharges).toBe(0);
    expect(d.received).toBe(1566);
    expect(d.due).toBe(0);
    expect(d.paymentStatus).toBe('Paid');
  });

  it('takes payment status from Shopify financialStatus', () => {
    const prepaid = { ...dummyOrder, paymentMethod: 'prepaid', shipment: null };
    const pending = invoiceService.buildInvoiceData({ ...prepaid, financialStatus: 'pending' });
    expect([pending.paymentStatus, pending.received, pending.due]).toEqual(['Pending', 0, 1899]);
    const partRefund = invoiceService.buildInvoiceData({ ...prepaid, financialStatus: 'partially_refunded' });
    expect([partRefund.paymentStatus, partRefund.received, partRefund.due]).toEqual(['Partially Refunded', 1899, 0]);
    const codPaid = invoiceService.buildInvoiceData({ ...dummyOrder, financialStatus: 'paid' });
    expect([codPaid.paymentStatus, codPaid.received, codPaid.due]).toEqual(['Paid', 1899, 0]);
    const codPending = invoiceService.buildInvoiceData({ ...dummyOrder, financialStatus: 'pending' });
    expect([codPending.paymentStatus, codPending.received, codPending.due]).toEqual(['Cash on Delivery', 0, 1899]);
  });

  it('keeps shipping out of the item discount and lists it as its own row', () => {
    const d = invoiceService.buildInvoiceData({
      ...dummyOrder,
      totalAmount: 1372.02,
      totalShipping: 99,
      items: [{ title: 'Mustard Kurti', sku: 'M', quantity: 1, price: 1499 }],
    });
    expect(d.lines[0].discount).toBe(225.98);
    expect(d.lines[0].net).toBe(1273.02);
    expect(d.shipping).toBe(99);
    expect(d.shippingGst).toBe(4.71); // shipping taxed with the goods at 5%
    expect(d.due).toBe(1372.02);
    expect(invoiceService.generateInvoiceHtml({ ...dummyOrder, totalAmount: 1372.02, totalShipping: 99 } as any)).toContain('Shipping (incl. GST ₹');
  });

  it('escapes customer text and summarises rows that do not fit on 4x6"', () => {
    const html = invoiceService.generateInvoiceHtml({
      ...dummyOrder,
      customerName: '<script>alert(1)</script>',
      totalAmount: 6000,
      items: Array.from({ length: 6 }, (_, i) => ({ title: `Kurta ${i + 1}`, sku: `K${i}`, quantity: 1, price: 1000 })),
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('+ 2 more items (included in the total)');
  });

  it('enforces 100mm x 150mm thermal print CSS rules', () => {
    const styles = invoiceService.getInvoiceStyles();
    expect(styles).toContain('size: 100mm 150mm');
    expect(styles).toContain('width: 100mm');
    expect(styles).toContain('height: 150mm');
    expect(styles).toContain('max-height: 150mm');
    expect(styles).toContain('page-break-after: always');
    expect(styles).toContain('overflow: hidden');
  });

  it('enforces matching 100mm x 150mm dimensions in combined Label + Invoice styles', () => {
    const combinedStyles = shippingLabelService.getCombinedStyles();
    expect(combinedStyles).toContain('size: 100mm 150mm');
    expect(combinedStyles).toContain('.invoice-wrapper');
    expect(combinedStyles).toContain('.label-wrapper');
    expect(combinedStyles).toContain('width: 100mm !important');
    expect(combinedStyles).toContain('height: 150mm !important');
  });
  it('generates 4x6" PDF invoice with corrected registered GSTIN and standard thermal dimensions', async () => {
    const pdfBuf = await create4x6InvoicePdf(dummyOrder, 'VEHR1122334455', 'Velocity');
    expect(pdfBuf).toBeInstanceOf(Buffer);
    expect(pdfBuf.length).toBeGreaterThan(1000);
    const doc = await PDFDocument.load(pdfBuf);
    expect(doc.getPageCount()).toBe(1);
    const page = doc.getPage(0);
    expect(page.getWidth()).toBe(288);
    expect(page.getHeight()).toBe(432);
  });
});
