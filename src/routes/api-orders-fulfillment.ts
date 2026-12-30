import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import orderService from '../modules/orders/order.service';
import { DISPATCH_THIS_TAG, isApprovedForDispatch, isHighRtoCancel, isPrepaidOrder } from '../modules/orders/order-tabs';
import trackingService from '../modules/tracking/tracking.service';
import shopifyService from '../modules/shopify/shopify.service';
import delhiveryService from '../modules/delhivery/delhivery.service';
import { readSpreadsheet } from '../modules/accounts/spreadsheet';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { recordAccountTrailEvent } from '../modules/accounts/account-trail.service';
import { recordManualRefund } from '../modules/accounts/manual-refund.service';
import { config } from '../config';
import prisma from '../database/prisma';
import logger from '../utils/logger';
import shippingLabelService from '../modules/delhivery/shipping-label.service';
import picklistService from '../modules/picklist/picklist.service';
import bulkPackService from '../modules/bulk-pack/bulk-pack.service';
import { isUsableHttpUrl } from '../utils/signed-url';
import { scheduleWaitingParcels } from '../modules/delhivery/pickup-batch.service';
import { recordOrderAction } from '../modules/orders/order-activity.service';
import shippingRouterService from '../modules/shipping/shipping-router.service';
import velocityService from '../modules/velocity/velocity.service';
import omsGuruSyncService from '../modules/omsguru/omsguru-sync.service';
import { isVelocityCourier } from '../utils/courier';
import { mergePdfBuffers, create4x6FallbackPdf, create4x6InvoicePdf } from '../modules/shipping/pdf-merger';
import { analyticsService } from '../modules/analytics/analytics.service';
import { extractOmsGuruCandidateIds, loadFreshLabelPdf, parsePositiveInt } from './api-helpers';
import { invalidateDashboardStatsCache } from './api-dashboard';

// Single Shipping Label (Thermal 4R / Official Delhivery)
const handle_get_orders_id_label = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).send('<h1>Order not found</h1>');
      return;
    }

    let waybillNumber = order.shipment?.waybillNumber;
    if (!waybillNumber || order.shipment?.status === 'ERROR') {
      const err = order.shipment?.errorMessage || 'Order has not been manifested yet. Please click Dispatch to generate an official waybill.';
      res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head><title>Label Not Available - ${order.shopifyOrderName}</title></head>
        <body style="font-family:sans-serif; text-align:center; padding: 50px 20px; background:#f8fafc;">
          <div style="max-width:500px; margin:0 auto; background:#fff; padding:30px; border-radius:12px; box-shadow:0 4px 12px rgba(0,0,0,0.08); border:1px solid #e2e8f0;">
            <h2 style="color:#ef4444; margin-top:0;">⚠️ Label Not Available</h2>
            <p style="color:#334155; font-size:15px; line-height:1.5;">${err}</p>
            <p style="color:#64748b; font-size:13px;">Please check courier serviceability and credentials, then click <strong>Dispatch</strong> on the OMS dashboard to create this shipment.</p>
            <button onclick="window.close()" style="margin-top:15px; padding:8px 20px; background:#0f172a; color:#fff; border:none; border-radius:6px; cursor:pointer; font-weight:600;">Close Window</button>
          </div>
        </body>
        </html>
      `);
      return;
    }

    const isVelocity = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, waybillNumber);

    // Refresh the packing-slip URL for Delhivery when it is missing or the S3 signature has expired.
    // Velocity provides a direct immutable label_url PDF at orchestration time.
    const storedLabel = order.shipment?.labelUrl;
    if (!isVelocity && !isUsableHttpUrl(storedLabel)) {
      try {
        const officialUrl = await delhiveryService.generateLabel(waybillNumber);
        if (isUsableHttpUrl(officialUrl)) {
          if (order.shipment) order.shipment.labelUrl = officialUrl;
          await prisma.shipment.update({
            where: { orderId: order.id },
            data: { labelUrl: officialUrl },
          });
        } else if (order.shipment) {
          order.shipment.labelUrl = null;
        }
      } catch {
        if (order.shipment) order.shipment.labelUrl = null;
      }
    }

    if (isVelocity) {
      const pdf = await loadFreshLabelPdf(
        waybillNumber,
        order.shipment?.labelUrl,
        order.shipment?.id,
        order.shipment?.courier,
        {
          orderId: order.id,
          storagePath: order.shipment?.labelStoragePath,
          orderName: order.shopifyOrderName,
          externalShipmentId: order.shipment?.orderIdDelhivery,
          candidateOrderIds: extractOmsGuruCandidateIds(order),
          forceRefresh: req.query.refresh === 'true',
        }
      );
      if (pdf) {
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="velocity-label-${waybillNumber}.pdf"`);
        res.send(pdf);
        return;
      }
      res.status(404).send(`
        <!DOCTYPE html>
        <html>
        <head><title>Velocity Label Pending - ${order.shopifyOrderName}</title></head>
        <body style="font-family:sans-serif; text-align:center; padding: 50px 20px; background:#f8fafc;">
          <div style="max-width:500px; margin:0 auto; background:#fff; padding:30px; border-radius:12px; box-shadow:0 4px 12px rgba(0,0,0,0.08); border:1px solid #e2e8f0;">
            <h2 style="color:#7c3aed; margin-top:0;">⚡ Velocity Shipping Label</h2>
            <p style="color:#334155; font-size:15px; line-height:1.5;">Official PDF label is being generated by the Velocity shipping network for AWB <strong>${waybillNumber}</strong>.</p>
            <p style="color:#64748b; font-size:13px;">Please reload this page in a few seconds or check order tracking.</p>
            <button onclick="location.reload()" style="margin-top:15px; padding:8px 20px; background:#7c3aed; color:#fff; border:none; border-radius:6px; cursor:pointer; font-weight:600;">Reload Label</button>
          </div>
        </body>
        </html>
      `);
      return;
    }

    if (req.query.pdf === 'true' && isUsableHttpUrl(order.shipment?.labelUrl)) {
      res.redirect(order.shipment!.labelUrl!);
      return;
    }

    const html = shippingLabelService.generatePrintableLabelPage(order as any, waybillNumber);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating shipping label: ${error.message}</h1>`);
  }
};

// Download Single Shipping Label
const handle_get_orders_id_label_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const waybill = order.shipment?.waybillNumber || `PENDING-${order.shopifyOrderName.replace('#', '')}`;
    const isVelocity = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, waybill);
    const pdf = await loadFreshLabelPdf(
      waybill,
      order.shipment?.labelUrl,
      order.shipment?.id,
      order.shipment?.courier,
      {
        orderId: order.id,
        storagePath: order.shipment?.labelStoragePath,
        orderName: order.shopifyOrderName,
        externalShipmentId: order.shipment?.orderIdDelhivery,
        candidateOrderIds: extractOmsGuruCandidateIds(order),
        forceRefresh: req.query.refresh === 'true',
      }
    );
    if (pdf) {
      const prefix = isVelocity ? 'velocity' : 'delhivery';
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${prefix}-label-${waybill}.pdf"`);
      res.send(pdf);
      return;
    }
    if (isVelocity) {
      res.status(404).json({ error: 'Official Velocity label not ready yet. Please try again shortly.' });
      return;
    }
    const html = shippingLabelService.generatePrintableLabelPage(order as any, waybill);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="delhivery-label-${waybill}.html"`);
    res.send(html);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Bulk Shipping Labels (Multi-Page Thermal 4R)
const handle_post_orders_bulk_labels = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).send('<h1>orderIds array is required</h1>');
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).send('<h1>No orders found</h1>');
      return;
    }

    const skippedOrders: string[] = [];
    const validOrders: typeof orders = [];

    for (const order of orders) {
      const waybill = order.shipment?.waybillNumber;
      if (!waybill || order.shipment?.status === 'ERROR') {
        skippedOrders.push(order.shopifyOrderName);
        continue;
      }
      validOrders.push(order);
    }

    if (!validOrders.length) {
      res.status(400).send(`
        <!DOCTYPE html>
        <html>
        <head><title>No Manifested Labels</title></head>
        <body style="font-family:sans-serif; text-align:center; padding: 50px 20px; background:#f8fafc;">
          <div style="max-width:500px; margin:0 auto; background:#fff; padding:30px; border-radius:12px; box-shadow:0 4px 12px rgba(0,0,0,0.08); border:1px solid #e2e8f0;">
            <h2 style="color:#ef4444; margin-top:0;">⚠️ No Manifested Orders Selected</h2>
            <p style="color:#334155; font-size:15px; line-height:1.5;">The selected orders (${skippedOrders.join(', ')}) do not have active shipping waybills yet.</p>
            <p style="color:#64748b; font-size:13px;">Please dispatch them first to generate official shipping labels.</p>
            <button onclick="window.close()" style="margin-top:15px; padding:8px 20px; background:#0f172a; color:#fff; border:none; border-radius:6px; cursor:pointer; font-weight:600;">Close Window</button>
          </div>
        </body>
        </html>
      `);
      return;
    }

    // Parallel fetch of official label PDFs (especially for Velocity / Amazon orders)
    const orderList = await Promise.all(
      validOrders.map(async (order) => {
        const waybillNumber = order.shipment!.waybillNumber!;
        let pdfBuffer: Buffer | null = null;
        const isVel = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, waybillNumber);
        if (isVel) {
          try {
            pdfBuffer = await loadFreshLabelPdf(
              waybillNumber,
              order.shipment?.labelUrl,
              order.shipment?.id,
              order.shipment?.courier,
              {
                orderId: order.id,
                storagePath: order.shipment?.labelStoragePath,
                orderName: order.shopifyOrderName,
                externalShipmentId: order.shipment?.orderIdDelhivery,
                candidateOrderIds: extractOmsGuruCandidateIds(order),
                forceRefresh: req.body?.refresh === true,
              }
            );
          } catch (err: any) {
            logger.warn('Could not load official Velocity PDF in bulk view', {
              waybillNumber,
              error: err.message,
            });
          }
        }
        return { order: order as any, waybillNumber, pdfBuffer };
      })
    );

    const html = shippingLabelService.generateBulkPrintableLabelsPage(orderList);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating bulk labels: ${error.message}</h1>`);
  }
};

// Bulk Shipping Labels Download (Direct file download - Official Merged PDF if all have PDF / format=pdf, or HTML)
const handle_post_orders_bulk_labels_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).json({ error: 'orderIds array is required' });
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).json({ error: 'No orders found' });
      return;
    }

    const orderListWithPdfs = await Promise.all(
      orders.map(async (order) => {
        const waybill = order.shipment?.waybillNumber || `PENDING-${order.shopifyOrderName.replace('#', '')}`;
        let pdfBuffer: Buffer | null = null;
        if (order.shipment?.waybillNumber) {
          try {
            pdfBuffer = await loadFreshLabelPdf(
              waybill,
              order.shipment?.labelUrl,
              order.shipment?.id,
              order.shipment?.courier,
              {
                orderId: order.id,
                storagePath: order.shipment?.labelStoragePath,
                orderName: order.shopifyOrderName,
                externalShipmentId: order.shipment?.orderIdDelhivery,
                candidateOrderIds: extractOmsGuruCandidateIds(order),
                forceRefresh: req.body?.refresh === true,
              }
            );
          } catch (err: any) {
            logger.warn('Could not load label PDF for bulk download', { waybill, error: err.message });
          }
        }
        return { order: order as any, waybillNumber: waybill, pdfBuffer };
      })
    );

    // Build complete PDF list for every order in the batch:
    // Strictly sequenced: Order 1 Label -> Order 1 Invoice -> Order 2 Label -> Order 2 Invoice...
    const completePdfBuffers: Buffer[] = [];
    for (const item of orderListWithPdfs) {
      let labelPdf: Buffer;
      if (item.pdfBuffer && item.pdfBuffer.length > 50) {
        labelPdf = item.pdfBuffer;
      } else {
        labelPdf = await create4x6FallbackPdf(item.order, item.waybillNumber, item.order.shipment?.courier);
      }
      completePdfBuffers.push(labelPdf);

      const invoicePdf = await create4x6InvoicePdf(item.order, item.waybillNumber, item.order.shipment?.courier);
      completePdfBuffers.push(invoicePdf);
    }

    const mergedPdf = await mergePdfBuffers(completePdfBuffers);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Bulk-Labels-${orders.length}-Orders.pdf"`
    );
    res.send(mergedPdf);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Single Shipping Label + GST Tax Invoice (Label then Invoice sequence)
const handle_get_orders_id_label_and_invoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).send('<h1>Valid positive integer order ID is required</h1>');
      return;
    }
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).send('<h1>Order not found</h1>');
      return;
    }
    const waybill = order.shipment?.waybillNumber || `PENDING-${order.shopifyOrderName.replace('#', '')}`;
    let pdfBuffer: Buffer | null = null;
    if (order.shipment?.waybillNumber) {
      try {
        pdfBuffer = await loadFreshLabelPdf(
          waybill,
          order.shipment?.labelUrl,
          order.shipment?.id,
          order.shipment?.courier,
          {
            orderId: order.id,
            storagePath: order.shipment?.labelStoragePath,
            orderName: order.shopifyOrderName,
            externalShipmentId: order.shipment?.orderIdDelhivery,
            candidateOrderIds: extractOmsGuruCandidateIds(order),
            forceRefresh: req.query.refresh === 'true',
          }
        );
      } catch (err: any) {
        logger.warn('Could not load shipping label PDF for single label+invoice', { waybill, error: err.message });
      }
    }
    const html = shippingLabelService.generateLabelAndInvoiceHtml(order as any, waybill, pdfBuffer);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating label and invoice: ${error.message}</h1>`);
  }
};

// Download Single Shipping Label + GST Tax Invoice (Direct attachment download)
const handle_get_orders_id_label_and_invoice_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    const waybill = order.shipment?.waybillNumber || `PENDING-${order.shopifyOrderName.replace('#', '')}`;
    let pdfBuffer: Buffer | null = null;
    if (order.shipment?.waybillNumber) {
      try {
        pdfBuffer = await loadFreshLabelPdf(
          waybill,
          order.shipment?.labelUrl,
          order.shipment?.id,
          order.shipment?.courier,
          {
            orderId: order.id,
            storagePath: order.shipment?.labelStoragePath,
            orderName: order.shopifyOrderName,
            externalShipmentId: order.shipment?.orderIdDelhivery,
            candidateOrderIds: extractOmsGuruCandidateIds(order),
            forceRefresh: req.query.refresh === 'true',
          }
        );
      } catch (err: any) {
        logger.warn('Could not load shipping label PDF for single label+invoice download', { waybill, error: err.message });
      }
    }
    let labelPdf: Buffer;
    if (pdfBuffer && pdfBuffer.length > 50) {
      labelPdf = pdfBuffer;
    } else {
      labelPdf = await create4x6FallbackPdf(order, waybill, order.shipment?.courier);
    }
    const invoicePdf = await create4x6InvoicePdf(order, waybill, order.shipment?.courier);
    const merged = await mergePdfBuffers([labelPdf, invoicePdf]);
    const filename = `Label-Invoice-${order.shopifyOrderName.replace('#', '')}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(merged);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Bulk Shipping Labels + Invoices (Alternating: Order 1 Label -> Order 1 Invoice -> Order 2 Label -> Order 2 Invoice...)
const handle_post_orders_bulk_labels_and_invoices = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).send('<h1>orderIds array is required</h1>');
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).send('<h1>No orders found</h1>');
      return;
    }

    const orderList = await Promise.all(
      orders.map(async (order) => {
        const waybillNumber = order.shipment?.waybillNumber || `PENDING-${order.shopifyOrderName.replace('#', '')}`;
        let pdfBuffer: Buffer | null = null;
        if (order.shipment?.waybillNumber) {
          try {
            pdfBuffer = await loadFreshLabelPdf(
              waybillNumber,
              order.shipment?.labelUrl,
              order.shipment?.id,
              order.shipment?.courier,
              {
                orderId: order.id,
                storagePath: order.shipment?.labelStoragePath,
                orderName: order.shopifyOrderName,
                externalShipmentId: order.shipment?.orderIdDelhivery,
                candidateOrderIds: extractOmsGuruCandidateIds(order),
                forceRefresh: req.body?.refresh === true,
              }
            );
          } catch (err: any) {
            logger.warn('Could not load Velocity label PDF for bulk label+invoice', { waybillNumber, error: err.message });
          }
        }
        return {
          order: order as any,
          waybillNumber,
          pdfBuffer,
        };
      })
    );

    const html = shippingLabelService.generateBulkLabelsAndInvoicesHtml(orderList);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating bulk labels and invoices: ${error.message}</h1>`);
  }
};

// Download Bulk Shipping Labels + Invoices (Direct file download as HTML attachment)
const handle_post_orders_bulk_labels_and_invoices_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).json({ error: 'orderIds array is required' });
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).json({ error: 'No orders found' });
      return;
    }

    const orderList = await Promise.all(
      orders.map(async (order) => {
        const waybillNumber = order.shipment?.waybillNumber || `PENDING-${order.shopifyOrderName.replace('#', '')}`;
        let pdfBuffer: Buffer | null = null;
        if (order.shipment?.waybillNumber) {
          try {
            pdfBuffer = await loadFreshLabelPdf(
              waybillNumber,
              order.shipment?.labelUrl,
              order.shipment?.id,
              order.shipment?.courier,
              {
                orderId: order.id,
                storagePath: order.shipment?.labelStoragePath,
                orderName: order.shopifyOrderName,
                externalShipmentId: order.shipment?.orderIdDelhivery,
                candidateOrderIds: extractOmsGuruCandidateIds(order),
                forceRefresh: req.body?.refresh === true,
              }
            );
          } catch (err: any) {
            logger.warn('Could not load Velocity label PDF for bulk label+invoice download', { waybillNumber, error: err.message });
          }
        }
        return {
          order: order as any,
          waybillNumber,
          pdfBuffer,
        };
      })
    );

    const completePdfBuffers: Buffer[] = [];
    for (const item of orderList) {
      let labelPdf: Buffer;
      if (item.pdfBuffer && item.pdfBuffer.length > 50) {
        labelPdf = item.pdfBuffer;
      } else {
        labelPdf = await create4x6FallbackPdf(item.order, item.waybillNumber, item.order.shipment?.courier);
      }
      completePdfBuffers.push(labelPdf);

      const invoicePdf = await create4x6InvoicePdf(item.order, item.waybillNumber, item.order.shipment?.courier);
      completePdfBuffers.push(invoicePdf);
    }

    const mergedPdf = await mergePdfBuffers(completePdfBuffers);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Bulk-Labels-And-Invoices-${orders.length}-Orders.pdf"`
    );
    res.send(mergedPdf);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Bulk Picklist (Consolidated SKU Picking Manifest Preview & Print)
const handle_post_orders_picklist = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).send('<h1>orderIds array is required</h1>');
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).send('<h1>No orders found</h1>');
      return;
    }
    const html = picklistService.generatePicklistHtml(orders as any);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  } catch (error: any) {
    res.status(500).send(`<h1>Error generating picklist: ${error.message}</h1>`);
  }
};

// Bulk Picklist Download (Direct file download as HTML attachment)
const handle_post_orders_picklist_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).json({ error: 'orderIds array is required' });
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).json({ error: 'No orders found' });
      return;
    }
    const html = picklistService.generatePicklistHtml(orders as any);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="Picklist-${orders.length}-Orders.html"`
    );
    res.send(html);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Bulk Pack Download (Complete ZIP containing Picklist, Collated Labels & Invoices, Individual Labels, Individual Invoices, and Manifest CSV)
const handle_post_orders_bulk_pack_download = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    if (!Array.isArray(orderIds) || !orderIds.length) {
      res.status(400).json({ error: 'orderIds array is required' });
      return;
    }
    const orders = await prisma.order.findMany({
      where: { id: { in: orderIds.map(Number) } },
      include: { items: true, shipment: true },
      orderBy: { id: 'asc' },
    });
    if (!orders.length) {
      res.status(404).json({ error: 'No orders found' });
      return;
    }

    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `Youthnic-Bulk-Pack-${orders.length}-Orders-${dateStamp}.zip`;

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    await bulkPackService.streamBulkPackZip(orders as any, res);
  } catch (error: any) {
    logger.error('Bulk pack streaming error', { error: error.message });
    if (!res.headersSent) {
      res.status(500).json({ error: error.message });
    }
  }
};

// Trigger Live Delhivery Tracking for a Specific Order
const handle_post_orders_id_track = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    let order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    // If order does not have an assigned waybill yet, automatically attempt to fetch
    // external fulfillment from Shopify (e.g. OMS Guru) or Delhivery ONE packages API
    if (!order.shipment?.waybillNumber) {
      const reconcileRes = await orderService.fetchAndReconcileOrderFulfillment(orderId);
      if (reconcileRes.found && reconcileRes.waybillNumber) {
        order = await prisma.order.findUnique({
          where: { id: orderId },
          include: { shipment: true },
        });
      }
    }

    if (!order?.shipment?.waybillNumber) {
      res.status(400).json({
        error: 'Order does not have an assigned waybill number yet, and no external fulfillment was found on Shopify or Delhivery ONE.',
      });
      return;
    }

    let isVel = isVelocityCourier(order.shipment.courier, order.shipment.labelUrl, order.shipment.waybillNumber);
    const explicitDelhivery =
      /delhivery/i.test(order.shipment.courier || '') || /delhivery/i.test(order.shipment.labelUrl || '');

    // If processed externally (e.g. via OMS Guru using Velocity API with sub-carrier name like Xpressbees / Shadowfax),
    // verify against Velocity API so tracking logs, charges, and remittance are fetched cleanly.
    if (!isVel && !explicitDelhivery && config.velocity.apiToken) {
      try {
        const probe = await velocityService.findShipmentForReconciliation({
          candidateOrderIds: [order.shopifyOrderId, order.shopifyOrderName, String(order.shopifyOrderNumber || '')].filter(Boolean),
          shopifyOrderName: order.shopifyOrderName,
          knownAwb: order.shipment.waybillNumber,
        });
        if (probe && probe.awbCode.toLowerCase() === order.shipment.waybillNumber.trim().toLowerCase()) {
          isVel = true;
          await prisma.shipment.update({
            where: { id: order.shipment.id },
            data: {
              courier: 'Velocity',
              ...(probe.labelUrl && !order.shipment.labelUrl ? { labelUrl: probe.labelUrl } : {}),
            },
          });
        }
      } catch {
        // Fall through to standard courier routing
      }
    }

    if (isVel) {
      const { velocityFinancialSyncService } = await import('../modules/velocity/velocity-financial-sync.service');
      const vResult = await velocityFinancialSyncService.syncSingleOrderVelocityDetails(order.id, (req as AuthenticatedRequest).user);
      const refreshedOrder = await orderService.getOrder(orderId);
      res.json({
        success: true,
        tracking: {
          status: vResult.trackingStatus,
          courier: vResult.courier,
          waybill: vResult.waybillNumber,
          trackUrl: `https://www.velocityshipping.in/track/${encodeURIComponent(vResult.waybillNumber)}`,
        },
        shipment: refreshedOrder?.shipment,
        order: refreshedOrder,
        charges: vResult.shippingCharges,
        remittance: vResult.codRemittance,
      });
      return;
    }

    const result = await trackingService.syncShipmentTracking(order.shipment.waybillNumber);
    res.json({ success: true, tracking: result?.tracking, shipment: result?.shipment, order });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Direct Velocity Live Sync (tracking, shipping charges ledger, and COD remittance)
const handle_post_orders_id_velocity_sync_api_orders_id_velocity_sync = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const { velocityFinancialSyncService } = await import('../modules/velocity/velocity-financial-sync.service');
    const result = await velocityFinancialSyncService.syncSingleOrderVelocityDetails(orderId, req.user);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Evaluates available shipping options across courier partners for an order
const handle_get_orders_id_shipping_options_api_orders_id_shipping_options = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const options = await shippingRouterService.getShippingOptionsForOrder(orderId);
    res.json({ success: true, ...options });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Check and fetch external fulfillment for a single order (Shopify OMS Guru / Delhivery ONE)
const handle_post_orders_id_sync_external = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const result = await orderService.fetchAndReconcileOrderFulfillment(orderId);
    res.json({
      success: true,
      ...result,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Reconcile external fulfillments in bulk across all pending orders or selected order IDs
const handle_post_orders_sync_external = async (req: Request, res: Response): Promise<void> => {
  try {
    const { orderIds } = req.body;
    let reconciledCount = 0;
    const results: any[] = [];

    if (Array.isArray(orderIds) && orderIds.length > 0) {
      for (const id of orderIds) {
        try {
          const resObj = await orderService.fetchAndReconcileOrderFulfillment(Number(id));
          if (resObj.found && resObj.source !== 'existing') {
            reconciledCount++;
          }
          results.push({ orderId: id, ...resObj });
        } catch (err: any) {
          results.push({ orderId: id, found: false, error: err.message });
        }
      }
    } else {
      reconciledCount = await orderService.reconcilePendingChannelOrders();
    }

    res.json({
      success: true,
      reconciledCount,
      results,
      message: `Reconciled ${reconciledCount} external fulfillment(s)`,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Delhivery Warehouse Courier Pickup Request
const handle_post_delhivery_pickup = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const batch = await scheduleWaitingParcels(req.user);
    res.json({ success: batch?.status === 'SCHEDULED', message: batch?.message || 'No manifested parcels are awaiting a next-day pickup.', batch,
      details: batch ? { location: batch.pickupLocation, date: batch.pickupDate, time: batch.pickupTime, packageCount: batch.submittedPackageCount } : null });
  } catch (error: any) { res.status(400).json({ error: error.message }); }
};

// Confirm Prepaid or COD order manually (adds #CONFIRMED tag on Shopify & DB, plus COD_CONFIRMED for COD, moves order to dispatch queue)
const confirmOrderForDispatchHandler = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (Number.isNaN(orderId) || orderId <= 0) {
      res.status(400).json({ error: 'Valid order ID is required' });
      return;
    }
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, shipment: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }

    const currentTags = order.tags || '';
    const hasLiveShipment =
      Boolean(order.shipment?.waybillNumber) &&
      !['ERROR', 'CANCELLED'].includes(order.shipment?.status || '');

    if (!['NEW', 'DISPATCH_PENDING'].includes(order.status) || hasLiveShipment || isHighRtoCancel(order)) {
      res.status(409).json({ error: 'Only an unshipped, non-cancelled order can be confirmed.' });
      return;
    }

    const prepaid = isPrepaidOrder(order);
    const baseTagSet = new Set(currentTags.split(',').map((t) => t.trim()).filter(Boolean));
    baseTagSet.add('#CONFIRMED');
    if (!prepaid) {
      baseTagSet.add('COD_CONFIRMED');
      baseTagSet.add('Confirmed');
    }
    const shopifyTagSet = new Set(baseTagSet);
    shopifyTagSet.add(DISPATCH_THIS_TAG);

    // Push tag update to Shopify first; only persist #DISPATCH_THIS locally when Shopify accepts
    // so a transient Shopify failure can still be retried by backfill/cron.
    let shopifyDispatchTagSynced = false;
    try {
      const tagRes = await shopifyService.updateOrderTags(order.shopifyOrderId, Array.from(shopifyTagSet));
      shopifyDispatchTagSynced = tagRes === undefined || (tagRes as any)?.success !== false;
    } catch (shopifyErr: any) {
      logger.warn('Failed to update tags on Shopify directly, continuing with DB confirmation without #DISPATCH_THIS', {
        orderId,
        orderName: order.shopifyOrderName,
        error: shopifyErr.message,
      });
    }

    const updatedTags = Array.from(shopifyDispatchTagSynced ? shopifyTagSet : baseTagSet).join(', ');
    const tagsAdded = shopifyDispatchTagSynced ? ['#CONFIRMED', DISPATCH_THIS_TAG] : ['#CONFIRMED'];

    // Update in database
    const claimed = await prisma.order.updateMany({
      where: { id: orderId, status: order.status, tags: order.tags },
      data: {
        tags: updatedTags,
        status: 'DISPATCH_PENDING',
        // The COD 48h dispatch clock starts at the first approval, not at a repeat click.
        ...(isApprovedForDispatch(order) ? {} : { confirmedAt: new Date() }),
      },
    });
    if (claimed.count !== 1) {
      res.status(409).json({ error: 'Order changed while confirming. Reload before trying again.' });
      return;
    }
    const updated = await prisma.order.findUnique({ where: { id: orderId }, include: { items: true, shipment: true } });

    await recordAccountTrailEvent({
      orderId,
      eventType: prepaid ? 'PREPAID_APPROVED' : 'COD_APPROVED',
      externalReference: prepaid ? '#CONFIRMED' : 'COD_CONFIRMED',
      actorType: 'USER',
      actor: req.user,
      source: 'OMS_UI',
      status: 'COMPLETED',
      note: prepaid
        ? `Prepaid order manually confirmed (${tagsAdded.join(' & ')}) for dispatch.`
        : `COD order approved (${tagsAdded.join(' & ')}) for dispatch.`,
      metadata: {
        previousStatus: order.status,
        tagAdded: '#CONFIRMED',
        tagsAdded,
        paymentMethod: order.paymentMethod,
      },
    }).catch((auditError: any) => {
      logger.error('Order confirmation succeeded but account-trail event could not be written', {
        orderId,
        actorUid: req.user?.uid,
        error: auditError.message,
      });
    });

    orderService.clearTabCountsCache();
    invalidateDashboardStatsCache();
    // Mirror Ready to Dispatch -> OMS Guru Packed (read-back / blocked-write audit).
    omsGuruSyncService.enqueue(orderId, 'ready_to_dispatch');
    logger.info('Order manually confirmed and moved to dispatch queue', {
      orderId,
      orderName: order.shopifyOrderName,
      tagsAdded,
      paymentMethod: order.paymentMethod,
      approvedBy: req.user?.email,
    });
    res.json({
      success: true,
      tagAdded: '#CONFIRMED',
      tagsAdded,
      message: `Order ${order.shopifyOrderName} confirmed (${tagsAdded.join(' & ')})! Moved to Ready to Dispatch.`,
      order: updated,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Live RTO Risk Prediction via GoKwik Predict API (/v2/rto/predict)
const handle_post_orders_id_check_rto_risk = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    if (isNaN(orderId)) {
      res.status(400).json({ error: 'Valid order ID is required' });
      return;
    }

    const evaluation = await orderService.evaluateOrderRtoRisk(orderId);
    res.json({
      success: true,
      data: evaluation,
      message: `RTO risk evaluated: ${evaluation.rtoRiskLevel} (${evaluation.source})`,
    });
  } catch (error: any) {
    logger.error('Error evaluating order RTO risk', { orderId: req.params.id, error: error.message });
    if (error.message?.includes('not found')) {
      res.status(404).json({ error: error.message });
      return;
    }
    res.status(500).json({ error: error.message });
  }
};

// Cancel order (with trigger confirmation, cancels Delhivery shipment if any and cancels in Shopify)
const handle_post_orders_id_cancel = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const { reason } = req.body;
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { shipment: true },
    });
    if (!order) {
      res.status(404).json({ error: 'Order not found' });
      return;
    }
    if (
      ['DELIVERED', 'RTO_DELIVERED', 'RETURN_REQUESTED', 'RETURN_DISPATCHED', 'RETURN_RECEIVED', 'REFUNDED'].includes(
        order.status
      )
    ) {
      res.status(409).json({
        error: `Order ${order.shopifyOrderName} is ${order.status.replaceAll('_', ' ').toLowerCase()}. Use a return or refund instead of cancelling it.`,
      });
      return;
    }

    // Delhivery answers a refused cancel with false, not an error. The shipment
    // is marked cancelled only when Delhivery accepted, and the operator is
    // told when the parcel may still move.
    let delhiveryCancel: 'none' | 'cancelled' | 'refused' = 'none';
    try {
      delhiveryCancel = await orderService.cancelLiveShipment(order);
    } catch (delErr: any) {
      delhiveryCancel = 'refused';
      logger.warn('Failed to cancel Delhivery shipment during order cancel', { error: delErr.message });
    }
    const delhiveryCancelled = delhiveryCancel === 'cancelled';

    let shopifyCancelled = false;
    try {
      await shopifyService.cancelOrder(order.shopifyOrderId, reason || 'customer');
      shopifyCancelled = true;
    } catch (shopErr: any) {
      logger.warn('Failed to cancel on Shopify directly', { error: shopErr.message });
    }

    const currentTags = order.tags || '';
    const tagSet = new Set(currentTags.split(',').map((t) => t.trim()).filter(Boolean));
    tagSet.add('CANCELLED');
    const updatedTags = Array.from(tagSet).join(', ');

    const updated = await prisma.order.update({
      where: { id: orderId },
      data: {
        status: 'CANCELLED',
        tags: updatedTags,
        cancelledAt: order.cancelledAt || new Date(),
        ...(delhiveryCancel === 'refused'
          ? {
              hasUrgentSupport: true,
              supportFlag: isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber)
                ? 'VELOCITY_CANCEL_FAILED'
                : 'DELHIVERY_CANCEL_FAILED',
            }
          : {}),
      },
      include: { items: true, shipment: true },
    });

    logger.info('Order cancelled successfully', { orderId, orderName: order.shopifyOrderName, delhiveryCancel });
    await recordOrderAction(orderId, 'ORDER_CANCELLED', (req as AuthenticatedRequest).user, {
      note: `Order cancellation requested. Carrier: ${delhiveryCancel}; Shopify accepted: ${shopifyCancelled}.`,
      status: delhiveryCancel === 'refused' ? 'REVIEW' : 'COMPLETED',
    });
    res.json({
      success: true,
      delhiveryCancel,
      warning:
        delhiveryCancel === 'refused'
          ? `Delhivery did not accept the cancel for AWB ${order.shipment?.waybillNumber}. Cancel it in Delhivery One; the parcel may still move.`
          : undefined,
      message: `Order ${order.shopifyOrderName} cancelled.${delhiveryCancelled ? ' Delhivery shipment cancelled.' : ''}${
        delhiveryCancel === 'refused' ? ' Delhivery REFUSED the shipment cancel.' : ''
      }${shopifyCancelled ? ' Shopify order cancelled.' : ''}`,
      order: updated,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Delete order (with trigger confirmation for test/deleted orders).
// Orders with financial audit history are never deleted: the trail is the
// permanent record. The check and the deletion run in one transaction so a
// trail event inserted between them cannot leave a partial deletion behind.
const handle_delete_orders_id = async (req: Request, res: Response): Promise<void> => {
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
    const waybillNumber = order.shipment?.waybillNumber || null;
    const shipmentLive = Boolean(waybillNumber) && order.shipment!.status !== 'CANCELLED';

    try {
      await prisma.$transaction(async (tx) => {
        const trailCount = await tx.accountTrailEvent.count({ where: { orderId } });
        if (trailCount > 0) {
          throw Object.assign(
            new Error('This order has financial audit history and cannot be deleted.'),
            { code: 'ACCOUNT_TRAIL_PRESENT' }
          );
        }
        await tx.orderItem.deleteMany({ where: { orderId } });
        if (order.shipment) {
          await tx.shipment.delete({ where: { id: order.shipment.id } });
        }
        await tx.notification.deleteMany({ where: { orderId } });
        await tx.order.delete({ where: { id: orderId } });
      });
    } catch (txError: any) {
      if (txError?.code === 'ACCOUNT_TRAIL_PRESENT') {
        res.status(409).json({ error: 'This order has financial audit history and cannot be deleted.' });
        return;
      }
      if (txError?.code === 'P2003') {
        res.status(409).json({ error: 'This order still has linked records and cannot be deleted.' });
        return;
      }
      throw txError;
    }

    if (shipmentLive && waybillNumber) {
      try {
        await delhiveryService.cancelShipment(waybillNumber);
      } catch (e) {}
    }

    res.json({ success: true, message: `Order ${order.shopifyOrderName} deleted.` });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Manually trigger order sync from Shopify
const handle_post_orders_sync = async (_req: Request, res: Response): Promise<void> => {
  try {
    const syncedCount = await orderService.syncOrdersFromShopify();
    const dispatched = await orderService.autoDispatchPendingOrders();
    res.json({ success: true, syncedCount, dispatchedCount: dispatched });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

// Channel Status: Returns summary of Shopify channel in Delhivery One
const handle_get_delhivery_channel_status = async (_req: Request, res: Response): Promise<void> => {
  try {
    const totalOrders = await prisma.order.count();
    const pendingAwbCount = await prisma.order.count({
      where: {
        fulfillmentStatus: null,
        status: { not: 'CANCELLED' },
      },
    });
    const manifestedCount = await prisma.order.count({
      where: {
        fulfillmentStatus: 'fulfilled',
      },
    });
    const inTransitCount = await prisma.order.count({
      where: {
        status: { in: ['IN_TRANSIT', 'OUT_FOR_DELIVERY'] },
      },
    });

    res.json({
      success: true,
      channel: {
        name: 'youthnic2024',
        platform: 'Shopify',
        shopDomain: config.shopify.shopDomain,
        status: 'Connected',
        syncStartDate: config.shopify.syncStartDate,
        autoPaymentStatusUpdate: true,
      },
      stats: {
        totalChannelOrders: totalOrders,
        pendingAwb: pendingAwbCount,
        manifested: manifestedCount,
        inTransit: inTransitCount,
      },
    });
  } catch (error: any) {
    logger.error('Failed to get Delhivery channel status', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// Trigger channel-specific order sync
const handle_post_orders_sync_channel = async (_req: Request, res: Response): Promise<void> => {
  try {
    const syncedCount = await orderService.syncOrdersFromShopify();
    res.json({
      success: true,
      message: `Synced ${syncedCount} order(s) from Shopify and ran external AWB reconciliation`,
      syncedCount,
    });
  } catch (error: any) {
    logger.error('Channel order sync failed', { error: error.message });
    res.status(500).json({ error: error.message });
  }
};

// Process Auto-Refund / Restock for RTO Delivered order (Scenario 2 & Scenario 1)
const handle_post_orders_id_rto_refund = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parseInt(req.params.id, 10);
    const result = await orderService.processRtoRefund(orderId);
    // A held refund (not confirmed as RTO, already part-refunded, ...) is not a success.
    res.status(result.success ? 200 : 409).json(result.success ? result : { ...result, error: result.message });
  } catch (error: any) {
    logger.error('Error processing RTO refund', { orderId: req.params.id, error: error.message });
    res.status(500).json({ success: false, error: error.message });
  }
};

// Live NDR diagnostics for an order (Velocity + Delhivery)
const handle_get_orders_id_ndr_details = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid order ID is required' });
      return;
    }
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const details = await orderService.getOrderNdrDetails(orderId, refresh);
    res.json({ success: true, details });
  } catch (error: any) {
    const status = /not found/i.test(error.message) ? 404 : 500;
    res.status(status).json({ success: false, error: error.message });
  }
};

// Handle NDR exception action (Re-attempt, Defer delivery, Edit phone/address, or Initiate RTO) across Velocity & Delhivery
const handle_post_orders_id_ndr_action = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid order ID is required' });
      return;
    }
    const { action, notes, deferredDate, phone, address, landmark } = req.body;
    if (!action || !['RE-ATTEMPT', 'DEFER_DLV', 'EDIT_DETAILS', 'RTO'].includes(action)) {
      res.status(400).json({ error: 'Valid action (RE-ATTEMPT, DEFER_DLV, EDIT_DETAILS, or RTO) is required' });
      return;
    }
    const result = await orderService.handleNdrAction(orderId, action, {
      notes,
      deferredDate,
      phone,
      address,
      landmark,
    });
    invalidateDashboardStatsCache();
    await recordOrderAction(orderId, 'NDR_ACTION', (req as AuthenticatedRequest).user, {
      note: `Requested ${action} (${result.courier})${result.uplId ? ` · UPL ${result.uplId}` : ''}${notes ? `: ${String(notes).slice(0, 1000)}` : ''}.`,
    });
    res.json(result);
  } catch (error: any) {
    logger.error('Error handling NDR action', { orderId: req.params.id, error: error.message });
    const msg = error.message || 'NDR action failed';
    const status = /not found/i.test(msg)
      ? 404
      : /only supported|required|valid|10-digit|enter a corrected/i.test(msg)
        ? 400
        : /already initiated|cannot accept/i.test(msg)
          ? 409
          : 500;
    res.status(status).json({ success: false, error: msg });
  }
};

export function registerOrdersFulfillmentRoutes(router: Router): void {
  // Force-refetch / regenerate shipping label PDF and store against order in Firebase Storage
const handle_post_orders_id_label_refresh = async (req: Request, res: Response): Promise<void> => {
  try {
    const orderId = parsePositiveInt(req.params.id);
    if (!orderId) {
      res.status(400).json({ error: 'Valid positive integer order ID is required' });
      return;
    }
    const result = await orderService.refreshOrderLabel(orderId);
    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

router.get('/orders/:id/label', handle_get_orders_id_label);
router.post('/orders/:id/label/refresh', handle_post_orders_id_label_refresh);
  router.get('/orders/:id/label/download', handle_get_orders_id_label_download);
  router.post('/orders/bulk-labels', handle_post_orders_bulk_labels);
  router.post('/orders/bulk-labels/download', handle_post_orders_bulk_labels_download);
  router.get('/orders/:id/label-and-invoice', handle_get_orders_id_label_and_invoice);
  router.get('/orders/:id/label-and-invoice/download', handle_get_orders_id_label_and_invoice_download);
  router.post('/orders/bulk-labels-and-invoices', handle_post_orders_bulk_labels_and_invoices);
  router.post('/orders/bulk-labels-and-invoices/download', handle_post_orders_bulk_labels_and_invoices_download);
  router.post('/orders/picklist', handle_post_orders_picklist);
  router.post('/orders/picklist/download', handle_post_orders_picklist_download);
  router.post('/orders/bulk-pack/download', handle_post_orders_bulk_pack_download);
  router.post('/orders/:id/track', handle_post_orders_id_track);
  router.post(['/orders/:id/velocity/sync', '/api/orders/:id/velocity/sync'], handle_post_orders_id_velocity_sync_api_orders_id_velocity_sync);
  router.get(['/orders/:id/shipping-options', '/api/orders/:id/shipping-options'], handle_get_orders_id_shipping_options_api_orders_id_shipping_options);
  router.post('/orders/:id/sync-external', handle_post_orders_id_sync_external);
  router.post('/orders/sync-external', handle_post_orders_sync_external);
  router.post('/delhivery/pickup', handle_post_delhivery_pickup);
  router.post('/orders/:id/confirm', confirmOrderForDispatchHandler);
  router.post('/orders/:id/confirm-cod', confirmOrderForDispatchHandler);
  router.post('/orders/:id/check-rto-risk', handle_post_orders_id_check_rto_risk);
  router.post('/orders/:id/cancel', handle_post_orders_id_cancel);
  router.delete('/orders/:id', handle_delete_orders_id);
  router.post('/orders/sync', handle_post_orders_sync);
  router.get('/delhivery/channel-status', handle_get_delhivery_channel_status);
  router.post('/orders/sync-channel', handle_post_orders_sync_channel);
  router.post('/orders/:id/rto-refund', handle_post_orders_id_rto_refund);
  router.get('/orders/:id/ndr-details', handle_get_orders_id_ndr_details);
  router.post('/orders/:id/ndr-action', handle_post_orders_id_ndr_action);
}
