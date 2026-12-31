import prisma from '../../database/prisma';
import { Prisma, type Order, type OrderItem, type Shipment } from '@prisma/client';
import { config } from '../../config';
import delhiveryService from '../delhivery/delhivery.service';
import velocityService from '../velocity/velocity.service';
import { isVelocityCourier } from '../../utils/courier';
import shopifyService, { matchShopifyLineItem } from '../shopify/shopify.service';
import notificationEngine from '../notifications/notification.service';
import { randomUUID } from 'node:crypto';
import { decodeEvidence, recordAccountTrailEvent, type AccountTrailActor, type ManualRefundInput } from '../accounts/account-trail.service';
import firebaseService from '../firebase/firebase.service';
import { requestCodRefundDetails } from './return-portal';
import { orderPortalLink, returnPortalLink } from './portal-link';
import whatsappGatewayService from '../whatsapp/whatsapp-gateway.service';
import logger from '../../utils/logger';
import {
  applyReturnCarrierScan,
  CANCEL_CONFIRM_ALERT_MS,
  classifyCancelledAwbScan,
  notifyPickupIssueOnce,
  pickupActionState,
  PICKUP_ACTION_STALE_MS,
  PRE_PICKUP_STATUSES,
} from './return-tracking';
import { mapReturnReason, reverseProductDescription } from './return-reasons';
import { extractRefundDetailsFromShopify, formatRefundSource, pickHigherRefundStage } from './refund-details';
import {
  alreadyRefundedMessage,
  findExistingDbRefund,
  findExistingShopifyRefund,
  isCodOrder,
  isExchangeReturn,
  logBlockedRefund,
  RefundBlockedError,
  RefundLockBusyError,
  withOrderRefundLock,
  type ExistingRefund,
} from './refund-guard';

/** Failed refund attempts before the hourly retry leaves a return for a person. */
export const REFUND_MAX_ATTEMPTS = 5;

/** A refund claim (PENDING) older than this was abandoned by a dead process. */
const STALE_REFUND_CLAIM_MS = 30 * 60 * 1000;
// COD money goes out by payout or by hand, so the gateway retry sweep leaves those returns alone.
const NOT_COD_ORDER = { NOT: [{ paymentMethod: 'COD' }, { paymentGateway: { contains: 'cash', mode: 'insensitive' as const } }] };

/**
 * Orders with a reverse-pickup booking in flight in this process. A double
 * click must not book two Delhivery reverse pickups (each booking takes a
 * fresh waybill, so Delhivery does not dedupe them). Refunds use the DB lock
 * in refund-guard.ts, which also covers other PM2 workers.
 */
const returnBookingsInFlight = new Set<number>();

/** Note for an order with no captured online payment, so nothing was refunded. */
const NO_ONLINE_PAYMENT_NOTE =
  'Shopify recorded the refund, but the order has no captured online payment (COD), so no money moved. Pay the customer by UPI or bank transfer.';

/**
 * Returns Service
 * Full return lifecycle:
 *   INITIATED → PICKUP_SCHEDULED → PICKED_UP → IN_TRANSIT → RECEIVED
 *   → QC_PENDING → QC_APPROVED/REJECTED → REFUND_PENDING → REFUNDED
 *
 * The "scan" flow: when returned goods arrive at the warehouse, they are scanned.
 * This triggers QC. If QC passes, the refund is automatically processed on Shopify.
 */
/** The order with the phone/address the customer gave on the return portal, for booking a new pickup. */
export function withCustomerContact<T extends { customerPhone: string; customerAddress: string; customerPincode: string }>(order: T, response: unknown): T {
  const contact = response as { action?: string; phone?: string; address?: string; pincode?: string } | null;
  if (contact?.action !== 'UPDATE_CONTACT') return order;
  return {
    ...order,
    ...(contact.phone ? { customerPhone: contact.phone } : {}),
    ...(contact.address ? { customerAddress: contact.address, customerPincode: contact.pincode || order.customerPincode } : {}),
  };
}

/** Shape processRefund loads; the claim and payout checks inside the lock use fresh data. */
const loadReturnForRefund = (id: number) =>
  prisma.return.findUnique({
    where: { id },
    include: { order: { include: { items: true } }, items: { include: { orderItem: true } } },
  });

class ReturnService {
  /**
   * Create a return request for an order.
   * This creates the return in our DB and initiates a reverse pickup with Delhivery,
   * while also triggering reverse tracking and notes on Shopify.
   */
  /**
   * Create an exchange request for an order:
   * 1. Validates order delivery & line items
   * 2. Schedules reverse pickup for the returned item via Velocity or Delhivery
   * 3. Manifests forward replacement shipment for the new size via Velocity (if immediate dispatch)
   * 4. Registers return + exchangeLineItems on Shopify via GraphQL
   * 5. Saves Return record with isExchange: true, reverse AWB & forward replacement AWB
   * 6. Fulfills exchange fulfillment order on Shopify with forward AWB
   */
  async createExchange(
    orderId: number,
    params: {
      returnOrderItemId: number;
      returnQuantity: number;
      returnReason: string;
      exchangeType?: 'SIZE' | 'SKU';
      exchangeVariantId: string;
      exchangeSku?: string;
      exchangeTitle?: string;
      dispatchMode?: 'IMMEDIATE' | 'ON_PICKUP' | 'ON_RECEIVED';
      carrier?: string;
    }
  ): Promise<{
    returnId: number;
    returnWaybill: string;
    exchangeForwardAwb?: string;
    exchangeForwardOrderId?: number | null;
    exchangeForwardOrderName?: string | null;
    exchangeLabelUrl?: string;
    shopifyReturnId?: string | null;
    shopifyTriggered: boolean;
    carrier: string;
    dispatchMode: string;
  }> {
    if (returnBookingsInFlight.has(orderId)) {
      throw new Error('An exchange or return for this order is already being booked. Wait for it to finish.');
    }
    returnBookingsInFlight.add(orderId);
    try {
      return await this.bookExchange(orderId, params);
    } finally {
      returnBookingsInFlight.delete(orderId);
    }
  }

  private async bookExchange(
    orderId: number,
    params: {
      returnOrderItemId: number;
      returnQuantity: number;
      returnReason: string;
      exchangeType?: 'SIZE' | 'SKU';
      exchangeVariantId: string;
      exchangeSku?: string;
      exchangeTitle?: string;
      dispatchMode?: 'IMMEDIATE' | 'ON_PICKUP' | 'ON_RECEIVED';
      carrier?: string;
    }
  ): Promise<{
    returnId: number;
    returnWaybill: string;
    exchangeForwardAwb?: string;
    exchangeForwardOrderId?: number | null;
    exchangeForwardOrderName?: string | null;
    exchangeLabelUrl?: string;
    shopifyReturnId?: string | null;
    shopifyTriggered: boolean;
    carrier: string;
    dispatchMode: string;
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, returns: true, shipment: true },
    });

    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }

    const activeReturn = order.returns.find(
      (r) => !['REFUNDED', 'CANCELLED'].includes(r.returnStatus)
    );
    if (activeReturn) {
      throw new Error(`Order ${order.shopifyOrderName} already has an active return or exchange (${activeReturn.returnWaybillNumber || activeReturn.returnStatus}).`);
    }

    const forwardDelivered =
      order.status === 'DELIVERED' ||
      Boolean(order.deliveredAt) ||
      order.shipment?.status === 'DELIVERED' ||
      (/delivered/i.test(order.shipment?.trackingStatus || '') && !/undeliver/i.test(order.shipment?.trackingStatus || ''));

    if (!forwardDelivered) {
      throw new Error(`Exchange request becomes available after the forward shipment is delivered to the customer. ${order.shopifyOrderName} is currently ${order.status}.`);
    }

    const returnItem = order.items.find((i) => i.id === params.returnOrderItemId);
    if (!returnItem) {
      throw new Error('The selected item to return was not found in this order.');
    }

    // Validate exchange SKU from listings if SKU-level exchange is requested
    if (params.exchangeType === 'SKU' && params.exchangeSku) {
      const validation = await shopifyService.validateExchangeSku(params.exchangeSku, params.exchangeVariantId);
      if (!validation.valid) {
        throw new Error(validation.error || `Exchange SKU "${params.exchangeSku}" is not valid in product listings.`);
      }
    }

    const returnQty = Math.max(1, Math.min(returnItem.quantity, params.returnQuantity || 1));
    const carrierName = (params.carrier || (order.shipment && isVelocityCourier(order.shipment.courier, order.shipment.labelUrl, order.shipment.waybillNumber) ? 'Velocity' : 'Delhivery')).trim();
    let isVel = isVelocityCourier(carrierName, null, undefined) || /velocity/i.test(carrierName);
    const forwardWaybill = order.shipment?.waybillNumber || null;
    const dispatchMode = params.dispatchMode || 'ON_PICKUP';

    // 1. Manifest Reverse Pickup (Leg 1)
    let finalReturnWaybill: string = '';
    let reverseLabelUrl: string | null = null;

    if (isVel) {
      const rawName = (order.customerName || 'Customer').trim();
      const parts = rawName.split(/\s+/);
      const velReturn = await velocityService.createReverseShipment({
        orderId: `${order.shopifyOrderName.replace('#', '')}-EX-RET`,
        forwardAwb: forwardWaybill || undefined,
        returnReason: params.returnReason,
        storeName: 'youthnic2024',
        pickupCustomerName: parts[0] || 'Customer',
        pickupLastName: parts.slice(1).join(' ') || '.',
        pickupAddress: (order.customerAddress || 'Address').substring(0, 200),
        pickupCity: order.customerCity || 'City',
        pickupState: order.customerState || 'State',
        pickupPincode: order.customerPincode?.trim() || '000000',
        pickupPhone: order.customerPhone || '9999999999',
        pickupEmail: order.customerEmail || undefined,
        items: [
          {
            name: returnItem.title,
            sku: returnItem.sku || `SKU-${returnItem.id}`,
            units: returnQty,
            selling_price: Math.max(1, Math.round(returnItem.price || 0)),
          },
        ],
        totalAmount: Math.max(1, Math.round((returnItem.price || 0) * returnQty)),
      });
      finalReturnWaybill = velReturn.awbCode;
      reverseLabelUrl = velReturn.labelUrl || null;
    } else {
      try {
        const created = await delhiveryService.createReturnShipment(
          order,
          params.returnReason,
          forwardWaybill || undefined,
          [{ title: returnItem.title, sku: returnItem.sku, quantity: returnQty }]
        );
        finalReturnWaybill = created.waybillNumber;
        try {
          reverseLabelUrl = await delhiveryService.generateLabel(finalReturnWaybill);
        } catch {
          reverseLabelUrl = null;
        }
      } catch (delhiveryErr: any) {
        const isNonServiceable = /non serviceable|not serviceable|unserviceable/i.test(delhiveryErr?.message || '');
        if (isNonServiceable) {
          logger.warn(`Delhivery exchange reverse pickup non-serviceable for pincode ${order.customerPincode}. Falling back to Velocity reverse orchestration.`, {
            orderId: order.id,
            error: delhiveryErr.message,
          });
          const rawName = (order.customerName || 'Customer').trim();
          const parts = rawName.split(/\s+/);
          const velReturn = await velocityService.createReverseShipment({
            orderId: `${order.shopifyOrderName.replace('#', '')}-EX-RET`,
            forwardAwb: forwardWaybill || undefined,
            returnReason: params.returnReason,
            storeName: 'youthnic2024',
            pickupCustomerName: parts[0] || 'Customer',
            pickupLastName: parts.slice(1).join(' ') || '.',
            pickupAddress: (order.customerAddress || 'Address').substring(0, 200),
            pickupCity: order.customerCity || 'City',
            pickupState: order.customerState || 'State',
            pickupPincode: order.customerPincode?.trim() || '000000',
            pickupPhone: order.customerPhone || '9999999999',
            pickupEmail: order.customerEmail || undefined,
            items: [
              {
                name: returnItem.title,
                sku: returnItem.sku || `SKU-${returnItem.id}`,
                units: returnQty,
                selling_price: Math.max(1, Math.round(returnItem.price || 0)),
              },
            ],
            totalAmount: Math.max(1, Math.round((returnItem.price || 0) * returnQty)),
          });
          finalReturnWaybill = velReturn.awbCode;
          reverseLabelUrl = velReturn.labelUrl || null;
          isVel = true;
        } else {
          throw delhiveryErr;
        }
      }
    }

    if (!finalReturnWaybill) {
      throw new Error(`Failed to generate reverse waybill with ${isVel ? 'Velocity' : 'Delhivery'}.`);
    }

    // 2. Manifest Forward Replacement (Leg 2) if IMMEDIATE dispatch
    let exchangeForwardAwb: string | undefined;
    let exchangeForwardShipmentId: string | undefined;
    let exchangeLabelUrl: string | undefined;

    if (dispatchMode === 'IMMEDIATE') {
      try {
        if (isVel) {
          const velFwd = await velocityService.createExchangeForwardShipment({
            order,
            exchangeItem: {
              name: params.exchangeType === 'SKU'
                ? (params.exchangeTitle || params.exchangeSku || returnItem.title)
                : (params.exchangeTitle ? `${returnItem.title} (${params.exchangeTitle})` : returnItem.title),
              sku: params.exchangeSku || returnItem.sku || `SKU-${returnItem.id}`,
              units: returnQty,
              selling_price: Math.max(1, Math.round(returnItem.price || 0)),
            },
            customOrderId: `${order.shopifyOrderName.replace('#', '')}-EX-FWD`,
          });
          exchangeForwardAwb = velFwd.awbCode;
          exchangeForwardShipmentId = velFwd.shipmentId;
          exchangeLabelUrl = velFwd.labelUrl;
        }
      } catch (fwdErr: any) {
        logger.warn('Forward replacement shipment creation deferred or failed; reverse pickup remains valid', {
          orderId: order.id,
          error: fwdErr.message,
        });
      }
    }

    // 3. Register Return & Exchange on Shopify (parent order gets return + tags/note;
    // replacement item itself lives on companion <OrderID>-EX-FWD Shopify order).
    const exchangeOrderName = `${order.shopifyOrderName.replace(/^#+/, '')}-EX-FWD`;
    let shopifyTriggered = false;
    let shopifyReturnId: string | null = null;
    try {
      const shopifyRes = await shopifyService.registerExchangeOnShopify(order.shopifyOrderId, {
        returnReason: params.returnReason,
        returnTrackingNumber: finalReturnWaybill,
        carrier: isVel ? 'Velocity' : carrierName,
        items: [{ sku: returnItem.sku, title: returnItem.title, quantity: returnQty }],
        exchangeItems: [{ variantId: params.exchangeVariantId, quantity: returnQty }],
        exchangeTitle: params.exchangeTitle,
        forwardTrackingNumber: exchangeForwardAwb,
        forwardOrderName: dispatchMode === 'IMMEDIATE' ? exchangeOrderName : undefined,
        useCompanionOrder: true,
      });
      shopifyTriggered = shopifyRes.success;
      shopifyReturnId = shopifyRes.shopifyReturnId || null;
    } catch (shopErr: any) {
      logger.warn('Shopify exchange registration encountered warning', {
        orderId: order.id,
        error: shopErr.message,
      });
    }

    // 4. Save to Database
    const returnRecord = await prisma.return.create({
      data: {
        orderId: order.id,
        returnReason: params.returnReason,
        returnStatus: 'PICKUP_SCHEDULED',
        returnWaybillNumber: finalReturnWaybill,
        returnShipmentStatus: 'Pickup scheduled',
        forwardWaybill,
        carrier: isVel ? 'Velocity' : carrierName,
        pickupAutomatic: true,
        trackingStatus: 'Pickup scheduled',
        labelUrl: reverseLabelUrl,
        refundStatus: 'NONE',
        shopifyReturnId,
        // Exchange properties
        isExchange: true,
        exchangeType: params.exchangeType || 'SIZE',
        exchangeVariantId: params.exchangeVariantId,
        exchangeSku: params.exchangeSku || returnItem.sku,
        exchangeTitle: params.exchangeTitle || (params.exchangeType === 'SKU' ? params.exchangeSku : 'Replacement Size'),
        exchangeForwardAwb: exchangeForwardAwb || null,
        exchangeForwardShipmentId: exchangeForwardShipmentId || null,
        exchangeForwardStatus: exchangeForwardAwb ? 'DISPATCHED' : 'PENDING',
        exchangeDispatchMode: dispatchMode,
        exchangeLabelUrl: exchangeLabelUrl || null,
        items: {
          create: [
            {
              orderItemId: returnItem.id,
              quantity: returnQty,
            },
          ],
        },
      },
      include: { items: { include: { orderItem: true } } },
    });

    // Update order status to EXCHANGE_REQUESTED
    await prisma.order.update({
      where: { id: order.id },
      data: { status: 'EXCHANGE_REQUESTED' },
    });

    // 5. Companion <OrderID>-EX-FWD order in Shopify + Ready to Dispatch tab:
    // ONLY created immediately in IMMEDIATE mode. Default ON_PICKUP mode waits
    // until original return pickup is actually completed before creating the order
    // in Shopify and putting it in the Dispatch tab.
    let exchangeOrder: any = null;
    if (dispatchMode === 'IMMEDIATE') {
      try {
        const provisioned = await this.provisionExchangeForwardOrder(returnRecord.id, {
          requirePickupDone: false,
          fulfillmentTrackingNumber: exchangeForwardAwb || null,
          fulfillmentShipmentId: exchangeForwardShipmentId || null,
          fulfillmentLabelUrl: exchangeLabelUrl || null,
          fulfillmentCarrier: isVel ? 'Velocity' : carrierName,
        });
        if (provisioned.created) {
          exchangeOrder = {
            id: provisioned.exchangeOrderId || null,
            shopifyOrderName: provisioned.exchangeOrderName || exchangeOrderName,
          };
        }
      } catch (orderCreateErr: any) {
        logger.warn('Failed to create exchange forward order in Shopify/OMS on immediate dispatch', {
          orderId: order.id,
          returnId: returnRecord.id,
          error: orderCreateErr.message,
        });
      }
    }

    // Notify customer
    await notificationEngine.notifyReturnInitiated(order, returnRecord, {
      exchangeOrderName: exchangeOrder?.shopifyOrderName || exchangeOrderName,
      exchangeForwardAwb,
      exchangeOrderId: exchangeOrder?.id || null,
    });

    // Record Sync Log
    await prisma.syncLog.create({
      data: {
        orderId: order.id,
        syncType: 'RETURN_CREATE',
        status: 'SUCCESS',
        message: `Exchange created. Reverse AWB: ${finalReturnWaybill}${exchangeForwardAwb ? ` · Forward Replacement AWB: ${exchangeForwardAwb}` : ''} via ${isVel ? 'Velocity' : 'Delhivery'}.`,
      },
    });

    logger.info('Exchange created successfully', {
      orderId: order.id,
      returnId: returnRecord.id,
      returnWaybill: finalReturnWaybill,
      exchangeForwardAwb,
      dispatchMode,
    });

    return {
      returnId: returnRecord.id,
      returnWaybill: finalReturnWaybill,
      exchangeForwardAwb,
      exchangeForwardOrderId: exchangeOrder?.id || null,
      exchangeForwardOrderName: exchangeOrder?.shopifyOrderName || null,
      exchangeLabelUrl,
      shopifyReturnId,
      shopifyTriggered,
      carrier: returnRecord.carrier || 'Velocity',
      dispatchMode,
    };
  }

  /**
   * Provision the zero-value `<OrderID>-EX-FWD` replacement order in BOTH Shopify
   * and the OMS Ready to Dispatch (`DISPATCH_PENDING`) queue once original return pickup is done.
   */
  async provisionExchangeForwardOrder(
    returnId: number,
    options?: {
      requirePickupDone?: boolean;
      fulfillmentTrackingNumber?: string | null;
      fulfillmentShipmentId?: string | null;
      fulfillmentLabelUrl?: string | null;
      fulfillmentCarrier?: string | null;
    }
  ): Promise<{
    created: boolean;
    reason?: string;
    exchangeOrderId?: number | null;
    exchangeOrderName?: string | null;
    shopifyOrderId?: string | null;
    alreadyExisted?: boolean;
  }> {
    const ret = await prisma.return.findUnique({
      where: { id: returnId },
      include: {
        order: { include: { items: true, shipment: true } },
        items: { include: { orderItem: true } },
      },
    });
    if (!ret || !ret.isExchange || !ret.order) {
      return { created: false, reason: 'Return is not a valid exchange record' };
    }
    if (ret.returnStatus === 'CANCELLED' || ret.returnStatus === 'QC_REJECTED') {
      return { created: false, reason: `Return status is ${ret.returnStatus}` };
    }

    const pickupDone =
      Boolean(ret.pickedUpAt) ||
      ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'QC_PENDING', 'QC_APPROVED'].includes((ret.returnStatus || '').toUpperCase());
    if (options?.requirePickupDone !== false && !pickupDone) {
      return { created: false, reason: 'Awaiting original return pickup before creating -EX-FWD order' };
    }

    let claimedLock = false;
    if (!options?.fulfillmentTrackingNumber && ret.exchangeForwardStatus === 'PENDING') {
      const claim = await prisma.return.updateMany({
        where: { id: returnId, exchangeForwardStatus: 'PENDING' },
        data: { exchangeForwardStatus: 'PROVISIONING' },
      });
      if (!claim.count) {
        return { created: false, reason: 'Provisioning already claimed or completed' };
      }
      claimedLock = true;
    }

    try {
      const order = ret.order;
      const parentBare = order.shopifyOrderName.replace(/^#+/, '').trim();
      const exchangeOrderName = `${parentBare}-EX-FWD`;
      const returnItem = ret.items?.[0]?.orderItem || order.items?.[0];
      const returnQty = Math.max(1, ret.items?.[0]?.quantity || 1);
      const carrierName = options?.fulfillmentCarrier || ret.carrier || 'Velocity';
      const fwdAwb = options?.fulfillmentTrackingNumber || ret.exchangeForwardAwb || null;
      const fwdShipmentId = options?.fulfillmentShipmentId || ret.exchangeForwardShipmentId || null;
      const fwdLabelUrl = options?.fulfillmentLabelUrl || ret.exchangeLabelUrl || null;
      const sizeOrVariant = ret.exchangeTitle || returnItem?.variantTitle || 'Replacement Size';
      const itemTitle =
        ret.exchangeType === 'SKU'
          ? (ret.exchangeTitle || ret.exchangeSku || returnItem?.title || 'Replacement Item')
          : (returnItem?.title || 'Replacement Item');
      const itemSku = ret.exchangeSku || returnItem?.sku || (returnItem?.id ? `SKU-${returnItem.id}` : 'EXCH-SKU');

      const baseTags = [
        'EXCHANGE_FORWARD',
        'REPLACEMENT',
        `Parent:${parentBare}`,
        `Size:${sizeOrVariant}`,
        '#CONFIRMED',
        ...(fwdAwb ? [`${carrierName}-AWB:${fwdAwb}`, 'ReadyToShip'] : ['#DISPATCH_THIS']),
      ];
      const noteText = `Zero-value replacement exchange forward order for parent ${order.shopifyOrderName}. Replacement: ${sizeOrVariant} (${itemSku}). Reverse AWB: ${ret.returnWaybillNumber || 'N/A'}. Forward AWB: ${fwdAwb || 'Ready in Dispatch tab'}.`;

      const shopifyFwd = await shopifyService.createExchangeForwardOrderOnShopify({
        parentShopifyOrderId: order.shopifyOrderId,
        parentOrderName: order.shopifyOrderName,
        exchangeOrderName,
        exchangeItem: {
          variantId: ret.exchangeVariantId,
          sku: itemSku,
          title: itemTitle,
          variantTitle: sizeOrVariant,
          quantity: returnQty,
        },
        tags: baseTags,
        note: noteText,
        forwardTrackingNumber: fwdAwb,
        carrier: carrierName,
        customerFallback: {
          customerName: order.customerName,
          customerPhone: order.customerPhone,
          customerEmail: order.customerEmail,
          customerAddress: order.customerAddress,
          customerCity: order.customerCity,
          customerState: order.customerState,
          customerPincode: order.customerPincode,
          customerCountry: order.customerCountry,
          currency: order.currency,
        },
      });

      const resolvedShopifyId = shopifyFwd.shopifyOrderId;
      const resolvedOrderName = shopifyFwd.shopifyOrderName || exchangeOrderName;
      const now = new Date();
      const rawVar = (ret.exchangeVariantId || '').replace(/^gid:\/\/shopify\/ProductVariant\//, '').trim();
      const numericVariantId = /^\d+$/.test(rawVar) ? rawVar : null;

      const existingFwd = await prisma.order.findFirst({
        where: {
          OR: [
            { shopifyOrderId: resolvedShopifyId },
            { shopifyOrderName: resolvedOrderName },
            { shopifyOrderName: exchangeOrderName },
            { shopifyOrderName: `#${exchangeOrderName}` },
            { shopifyOrderId: `EX-FWD-${order.shopifyOrderId}` },
          ],
        },
      });

      const existingShipment = fwdAwb
        ? await prisma.shipment.findUnique({ where: { waybillNumber: fwdAwb } })
        : null;

      let exchangeOrder: any;
      if (existingFwd) {
        exchangeOrder = await prisma.order.update({
          where: { id: existingFwd.id },
          data: {
            shopifyOrderId: resolvedShopifyId,
            shopifyOrderName: resolvedOrderName,
            totalAmount: 0,
            totalShipping: 0,
            totalDiscounts: 0,
            totalTax: 0,
            paymentMethod: 'EXCHANGE',
            paymentGateway: 'exchange_replacement',
            paymentVerified: true,
            paymentVerifiedAt: existingFwd.paymentVerifiedAt || now,
            paymentVerificationSource: existingFwd.paymentVerificationSource || 'exchange_zero_order',
            financialStatus: 'paid',
            fulfillmentStatus: fwdAwb ? 'fulfilled' : 'unfulfilled',
            status: fwdAwb ? 'DISPATCHED' : 'DISPATCH_PENDING',
            tags: baseTags.join(', '),
            shopifyNote: noteText,
          },
        });
      } else {
        exchangeOrder = await prisma.order.create({
          data: {
            shopifyOrderId: resolvedShopifyId,
            shopifyOrderName: resolvedOrderName,
            shopifyOrderNumber: order.shopifyOrderNumber * 100 + 1,
            customerName: order.customerName,
            customerPhone: order.customerPhone,
            customerEmail: order.customerEmail,
            customerAddress: order.customerAddress,
            customerCity: order.customerCity,
            customerState: order.customerState,
            customerPincode: order.customerPincode,
            customerCountry: order.customerCountry,
            totalAmount: 0,
            totalShipping: 0,
            totalDiscounts: 0,
            totalTax: 0,
            currency: order.currency || 'INR',
            paymentMethod: 'EXCHANGE',
            paymentGateway: 'exchange_replacement',
            paymentVerified: true,
            paymentVerifiedAt: now,
            paymentVerificationSource: 'exchange_zero_order',
            financialStatus: 'paid',
            fulfillmentStatus: fwdAwb ? 'fulfilled' : 'unfulfilled',
            status: fwdAwb ? 'DISPATCHED' : 'DISPATCH_PENDING',
            dispatchedAt: fwdAwb ? now : null,
            tags: baseTags.join(', '),
            shopifyNote: noteText,
            salesChannel: 'Shopify Exchange',
            sourceName: 'shopify_exchange',
            shopifyCreatedAt: shopifyFwd.shopifyCreatedAt ? new Date(shopifyFwd.shopifyCreatedAt) : now,
            shopifyUpdatedAt: now,
            items: {
              create: [
                {
                  shopifyVariantId: numericVariantId,
                  title: itemTitle,
                  variantTitle: sizeOrVariant,
                  sku: itemSku,
                  quantity: returnQty,
                  price: 0,
                  returnable: true,
                },
              ],
            },
            ...(fwdAwb && !existingShipment
              ? {
                  shipment: {
                    create: {
                      courier: carrierName,
                      waybillNumber: fwdAwb,
                      labelUrl: fwdLabelUrl,
                      status: 'CREATED',
                      paymentMode: 'Pre-paid',
                      declaredValue: Math.round(returnItem?.price || 0),
                      manifestedByOms: true,
                      omsManifestedAt: now,
                    },
                  },
                }
              : {}),
          },
        });
      }

      if (existingShipment && exchangeOrder && existingShipment.orderId !== exchangeOrder.id) {
        await prisma.shipment.update({
          where: { id: existingShipment.id },
          data: { orderId: exchangeOrder.id },
        });
      }

      await prisma.return.update({
        where: { id: ret.id },
        data: {
          exchangeForwardStatus: fwdAwb ? 'DISPATCHED' : 'READY_FOR_DISPATCH',
          ...(fwdAwb ? { exchangeForwardAwb: fwdAwb } : {}),
          ...(fwdShipmentId ? { exchangeForwardShipmentId: fwdShipmentId } : {}),
          ...(fwdLabelUrl ? { exchangeLabelUrl: fwdLabelUrl } : {}),
        },
      });

      if (typeof shopifyService.addOrderTags === 'function') {
        await shopifyService
          .addOrderTags(order.shopifyOrderId, [`Exchange-Forward-Order:${resolvedOrderName}`])
          .catch(() => {});
      }

      const orderServiceModule = await import('../orders/order.service').catch(() => null);
      if (typeof orderServiceModule?.default?.clearTabCountsCache === 'function') {
        orderServiceModule.default.clearTabCountsCache();
      }

      await prisma.syncLog.create({
        data: {
          orderId: order.id,
          syncType: 'RETURN_CREATE',
          status: 'SUCCESS',
          message: `Exchange forward order ${resolvedOrderName} (Shopify #${resolvedShopifyId}, ₹0) ${fwdAwb ? `dispatched (${fwdAwb})` : 'placed in Dispatch tab'}.`,
        },
      }).catch(() => {});

      return {
        created: true,
        exchangeOrderId: exchangeOrder.id,
        exchangeOrderName: resolvedOrderName,
        shopifyOrderId: resolvedShopifyId,
        alreadyExisted: Boolean(shopifyFwd.alreadyExisted || existingFwd),
      };
    } catch (err: any) {
      if (claimedLock) {
        await prisma.return.update({
          where: { id: returnId },
          data: { exchangeForwardStatus: 'PENDING' },
        }).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Catch up any picked-up exchange returns from #26YOU6924 onward whose ₹0
   * `-EX-FWD` Shopify + Dispatch tab order is still `PENDING`.
   */
  async syncPendingExchangeForwardOrders(): Promise<number> {
    const candidates = await prisma.return.findMany({
      where: {
        isExchange: true,
        exchangeForwardStatus: 'PENDING',
        exchangeForwardAwb: null,
        returnStatus: { in: ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'QC_PENDING', 'QC_APPROVED'] },
        order: {
          status: { not: 'CANCELLED' },
          OR: [
            { shopifyOrderNumber: { gte: 6924 } },
            { shopifyOrderName: { contains: '26YOU6924' } },
          ],
        },
      },
      select: { id: true },
      take: 50,
    });

    let provisioned = 0;
    for (const c of candidates) {
      try {
        const res = await this.provisionExchangeForwardOrder(c.id, { requirePickupDone: true });
        if (res.created) provisioned += 1;
      } catch (err: any) {
        logger.warn('Pending exchange forward order catch-up failed', {
          returnId: c.id,
          error: err?.message,
        });
      }
    }
    return provisioned;
  }

  async createReturn(
    orderId: number,
    returnReason: string,
    items: Array<{ orderItemId: number; quantity: number }>,
    options?: {
      returnWaybillNumber?: string;
      carrier?: string;
      triggerShopify?: boolean;
    }
  ): Promise<{
    returnId: number;
    returnWaybill: string;
    shopifyTriggered: boolean;
    pickupAutomatic: boolean;
    forwardWaybill: string | null;
    shopifyReturnId: string | null;
    carrier?: string | null;
  }> {
    if (returnBookingsInFlight.has(orderId)) {
      throw new Error('A return for this order is already being booked. Wait for it to finish.');
    }
    returnBookingsInFlight.add(orderId);
    try {
      return await this.bookReturn(orderId, returnReason, items, options);
    } finally {
      returnBookingsInFlight.delete(orderId);
    }
  }

  /**
   * Book a reverse pickup with the courier and return its AWB. Delhivery
   * falls back to Velocity when the pincode is not serviceable. Used by new
   * returns and by Cancel & Re-raise.
   */
  private async createReversePickup(
    order: Order & { items: OrderItem[]; shipment?: Shipment | null },
    returnReason: string,
    items: Array<{ orderItemId: number; quantity: number }>,
    carrier: 'Velocity' | 'Delhivery',
    velocityOrderId: string
  ): Promise<{ waybill: string; labelUrl: string | null; carrier: 'Velocity' | 'Delhivery' }> {
    const forwardWaybill = order.shipment?.waybillNumber || null;
    if (carrier === 'Delhivery') {
      const selectedLines = items.map((item) => {
        const line = order.items.find((row) => row.id === item.orderItemId)!;
        return { title: line.title, sku: line.sku, quantity: item.quantity };
      });
      try {
        const created = await delhiveryService.createReturnShipment(order, returnReason, forwardWaybill || undefined, selectedLines);
        let labelUrl: string | null = null;
        try {
          labelUrl = (await delhiveryService.generateLabel(created.waybillNumber)) || null;
        } catch {
          labelUrl = null;
        }
        return { waybill: created.waybillNumber, labelUrl, carrier: 'Delhivery' };
      } catch (delhiveryErr: any) {
        if (!/non serviceable|not serviceable|unserviceable/i.test(delhiveryErr?.message || '')) throw delhiveryErr;
        logger.warn(`Delhivery return reverse pickup non-serviceable for pincode ${order.customerPincode}. Falling back to Velocity reverse orchestration.`, {
          orderId: order.id,
          error: delhiveryErr.message,
        });
      }
    }

    if (!forwardWaybill) {
      throw new Error(
        `Cannot create Velocity reverse pickup for ${order.shopifyOrderName}: forward AWB is required to link the return to the delivered shipment.`
      );
    }
    const selectedLines = items.map((item) => {
      const line = order.items.find((row) => row.id === item.orderItemId)!;
      const unitPrice = Math.max(1, Math.round(line.price || 0));
      return {
        name: line.title,
        sku: line.sku || `SKU-${line.id}`,
        units: item.quantity,
        quantity: item.quantity,
        selling_price: unitPrice,
        price: unitPrice,
      };
    });
    const parts = (order.customerName || 'Customer').trim().split(/\s+/);
    const totalOrderItemsSum = (order.items || []).reduce((sum, i) => sum + (i.price || 0) * i.quantity, 0);
    const returnedItemsSum = items.reduce((sum, item) => {
      const line = order.items.find((i) => i.id === item.orderItemId);
      return sum + (line?.price || 0) * item.quantity;
    }, 0);
    const proRatedReturnAmount = totalOrderItemsSum > 0
      ? Math.round((order.totalAmount * (returnedItemsSum / totalOrderItemsSum)) * 100) / 100
      : returnedItemsSum;

    const velReturn = await velocityService.createReverseShipment({
      orderId: velocityOrderId,
      forwardAwb: forwardWaybill,
      returnReason,
      storeName: 'youthnic2024',
      pickupCustomerName: parts[0] || 'Customer',
      pickupLastName: parts.slice(1).join(' ') || '.',
      pickupAddress: (order.customerAddress || 'Address').substring(0, 200),
      pickupCity: order.customerCity || 'City',
      pickupState: order.customerState || 'State',
      pickupPincode: order.customerPincode?.trim() || '000000',
      pickupPhone: order.customerPhone || '9999999999',
      pickupEmail: order.customerEmail || undefined,
      items: selectedLines,
      totalAmount: Math.max(1, Math.round(proRatedReturnAmount)),
    });
    return { waybill: velReturn.awbCode, labelUrl: velReturn.labelUrl || null, carrier: 'Velocity' };
  }

  private async bookReturn(
    orderId: number,
    returnReason: string,
    items: Array<{ orderItemId: number; quantity: number }>,
    options?: {
      returnWaybillNumber?: string;
      carrier?: string;
      triggerShopify?: boolean;
    }
  ): Promise<{
    returnId: number;
    returnWaybill: string;
    shopifyTriggered: boolean;
    pickupAutomatic: boolean;
    forwardWaybill: string | null;
    shopifyReturnId: string | null;
    carrier?: string | null;
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, returns: true, shipment: true },
    });

    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }

    const activeReturn = order.returns.find(
      (r) => !['REFUNDED', 'CANCELLED'].includes(r.returnStatus)
    );
    if (activeReturn) {
      throw new Error(`Order ${order.shopifyOrderName} already has an active return (${activeReturn.returnWaybillNumber || activeReturn.returnStatus}).`);
    }

    if (!items.length) {
      throw new Error('Select at least one item to return.');
    }

    if (['RTO_INITIATED', 'RTO_DELIVERED', 'CANCELLED', 'REFUNDED'].includes(order.status)) {
      throw new Error(`Order ${order.shopifyOrderName} is ${order.status.replaceAll('_', ' ').toLowerCase()}. A customer reverse pickup is not created for that state.`);
    }

    for (const item of items) {
      const line = order.items.find((row) => row.id === item.orderItemId);
      if (!line) throw new Error('One of the return items does not belong to this order.');
      if (!Number.isFinite(item.quantity) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > line.quantity) {
        throw new Error(`Return quantity for ${line.title} must be a whole number between 1 and ${line.quantity}.`);
      }
    }

    // Default to Velocity (our primary multi-carrier partner) unless caller explicitly requested Delhivery
    const defaultCarrier = (options?.carrier || (order.shipment && isVelocityCourier(order.shipment.courier, order.shipment.labelUrl, order.shipment.waybillNumber) ? 'Velocity' : 'Velocity')).trim();
    let carrierName = (options?.carrier || defaultCarrier).trim() || defaultCarrier;
    const typedWaybill = (options?.returnWaybillNumber || '').trim();
    if (/^REV-DEL-/i.test(typedWaybill)) {
      throw new Error('Placeholder return codes are not accepted. Leave the AWB blank so Delhivery can assign a real reverse waybill.');
    }

    const forwardWaybill = order.shipment?.waybillNumber || null;
    const forwardDelivered =
      order.status === 'DELIVERED' ||
      Boolean(order.deliveredAt) ||
      order.shipment?.status === 'DELIVERED' ||
      (/delivered/i.test(order.shipment?.trackingStatus || '') && !/undeliver/i.test(order.shipment?.trackingStatus || ''));

    let finalReturnWaybill = typedWaybill;
    let pickupAutomatic = false;
    let labelUrl: string | null = null;

    let isVel = isVelocityCourier(carrierName, null, typedWaybill) || /velocity/i.test(carrierName);
    let isDelhivery = /delhivery/i.test(carrierName) && !isVel;

    if (!finalReturnWaybill && (isVel || isDelhivery)) {
      if (!forwardDelivered) {
        throw new Error(
          `Reverse pickup is created after the forward shipment is delivered, the same way Delhivery ONE "Initiate Return" works. ${order.shopifyOrderName} is still ${order.status}.`
        );
      }
      const cleanOrderName = order.shopifyOrderName.replace('#', '').trim();
      const returnCount = (order.returns || []).length;
      const booked = await this.createReversePickup(
        order,
        returnReason,
        items,
        isVel ? 'Velocity' : 'Delhivery',
        returnCount > 0 ? `${cleanOrderName}-RET-${returnCount + 1}` : `${cleanOrderName}-RET`
      );
      finalReturnWaybill = booked.waybill;
      labelUrl = booked.labelUrl;
      pickupAutomatic = Boolean(booked.waybill);
      isVel = booked.carrier === 'Velocity';
      isDelhivery = !isVel;
      carrierName = booked.carrier;
    } else if (!finalReturnWaybill) {
      throw new Error(`Enter the ${carrierName} return waybill. Automatic reverse pickup is available for Delhivery and Velocity.`);
    } else if (isDelhivery && !/^\d{8,}$/.test(finalReturnWaybill)) {
      throw new Error('A Delhivery return AWB is the numeric waybill from Delhivery. Leave the field blank to create one automatically.');
    }

    const returnRecord = await prisma.return.create({
      data: {
        orderId: order.id,
        returnReason,
        returnStatus: 'PICKUP_SCHEDULED',
        returnWaybillNumber: finalReturnWaybill,
        returnShipmentStatus: pickupAutomatic ? 'Pickup scheduled' : 'Linked',
        forwardWaybill,
        carrier: isVel ? 'Velocity' : carrierName,
        pickupAutomatic,
        trackingStatus: pickupAutomatic ? 'Pickup scheduled' : 'Linked AWB',
        pickupScheduledAt: new Date(),
        labelUrl,
        refundStatus: 'NONE',
        refundAmount: (() => {
          const totalOrderItemsSum = (order.items || []).reduce((sum, i) => sum + (i.price || 0) * i.quantity, 0);
          const returnedItemsSum = items.reduce((sum, item) => {
            const line = order.items.find((i) => i.id === item.orderItemId);
            return sum + (line?.price || 0) * item.quantity;
          }, 0);
          return totalOrderItemsSum > 0
            ? Math.round((order.totalAmount * (returnedItemsSum / totalOrderItemsSum)) * 100) / 100
            : returnedItemsSum;
        })(),
        items: {
          create: items.map((item) => ({
            orderItemId: item.orderItemId,
            quantity: item.quantity,
          })),
        },
      },
      include: { items: { include: { orderItem: true } } },
    });

    // Update order status
    await prisma.order.update({
      where: { id: order.id },
      data: { status: 'RETURN_REQUESTED' },
    });

    // Trigger on Shopify (Tags, Order Notes, and timeline)
    let shopifyTriggered = false;
    let shopifyReturnId: string | null = null;
    if (options?.triggerShopify !== false) {
      const shopifyRes = await shopifyService.registerReturnOnShopify(order.shopifyOrderId, {
        returnReason,
        returnTrackingNumber: finalReturnWaybill,
        carrier: isVel ? 'Velocity' : (options?.carrier || 'Delhivery'),
        items: items.map((item) => {
          const line = order.items.find((row) => row.id === item.orderItemId);
          return { sku: line?.sku, title: line?.title, quantity: item.quantity };
        }),
      });
      shopifyTriggered = shopifyRes.success;
      shopifyReturnId = shopifyRes.shopifyReturnId || null;
      if (shopifyReturnId) {
        await prisma.return.update({
          where: { id: returnRecord.id },
          data: { shopifyReturnId },
        });
      }
    }

    // Notify customer via WhatsApp
    await notificationEngine.notifyReturnInitiated(order, returnRecord);

    // Record sync log
    await prisma.syncLog.create({
      data: {
        orderId: order.id,
        syncType: 'RETURN_CREATE',
        status: 'SUCCESS',
        message: pickupAutomatic
          ? `Reverse AWB ${finalReturnWaybill} manifested against forward ${forwardWaybill || 'order'}. ${isVel ? 'Velocity' : 'Delhivery'} schedules the customer pickup automatically.`
          : `Return linked with waybill ${finalReturnWaybill}${shopifyTriggered ? ' · Synced to Shopify' : ''}`,
      },
    });

    logger.info('Return created', {
      orderId: order.id,
      returnId: returnRecord.id,
      returnWaybill: finalReturnWaybill,
      shopifyTriggered,
    });

    return {
      returnId: returnRecord.id,
      returnWaybill: finalReturnWaybill,
      shopifyTriggered,
      pickupAutomatic,
      forwardWaybill,
      shopifyReturnId,
      carrier: returnRecord.carrier,
    };
  }

  /**
   * Change the return reason before Delhivery picks the parcel up.
   * Delhivery's edit API accepts products_desc while the reverse shipment is
   * still manifested / scheduled. Shopify's return reason is fixed at
   * returnCreate; a later change is written to the order note.
   */
  async updateReturnReason(returnId: number, returnReason: string): Promise<{
    returnReason: string;
    delhiveryReason: string;
    delhiveryUpdated: boolean;
    delhiveryError?: string;
  }> {
    const reason = returnReason.trim();
    if (!reason) throw new Error('A return reason is required.');
    const record = await prisma.return.findUnique({
      where: { id: returnId },
      include: { order: true },
    });
    if (!record) throw new Error('Return not found.');
    const locked = ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'QC_PENDING', 'QC_APPROVED', 'QC_REJECTED', 'REFUND_PENDING', 'REFUNDED', 'CANCELLED'];
    if (locked.includes(record.returnStatus)) {
      throw new Error('The reason can only be changed before the courier picks up the return.');
    }

    const mapped = mapReturnReason(reason);
    let delhiveryUpdated = false;
    let delhiveryError: string | undefined;
    if (record.returnWaybillNumber && /delhivery/i.test(record.carrier || 'Delhivery')) {
      try {
        await delhiveryService.updateShipment(record.returnWaybillNumber, {
          productsDescription: reverseProductDescription(reason),
        });
        delhiveryUpdated = true;
      } catch (error: any) {
        delhiveryError = error.message || 'Delhivery did not accept the reason update.';
        logger.warn('Delhivery return reason update failed', { returnId, error: delhiveryError });
      }
    }

    await prisma.return.update({
      where: { id: returnId },
      data: { returnReason: reason },
    });

    try {
      await shopifyService.registerReturnOnShopify(record.order.shopifyOrderId, {
        returnReason: `Reason updated to ${mapped.delhiveryReason}: ${reason}`,
        returnTrackingNumber: record.returnWaybillNumber || undefined,
        carrier: record.carrier || 'Delhivery',
        noteOnly: true,
      });
    } catch (error: any) {
      logger.warn('Shopify note for return reason update failed', { returnId, error: error.message });
    }

    return { returnReason: reason, delhiveryReason: mapped.delhiveryReason, delhiveryUpdated, delhiveryError };
  }

  /**
   * Poll Delhivery for open reverse AWBs and advance return + order status.
   * Called from the tracking cron. No manual status marking.
   */
  async syncActiveReturns(force = false): Promise<number> {
    const minIntervalMs = (config.tracking.minIntervalMinutes || 10) * 60 * 1000;
    const staleBefore = new Date(Date.now() - minIntervalMs);
    const rows = await prisma.return.findMany({
      where: {
        returnWaybillNumber: { not: null },
        returnStatus: { in: ['INITIATED', 'PICKUP_SCHEDULED', 'PICKED_UP', 'IN_TRANSIT'] },
        ...(force
          ? {}
          : { OR: [{ trackingUpdatedAt: null }, { trackingUpdatedAt: { lt: staleBefore } }] }),
      },
      orderBy: { trackingUpdatedAt: 'asc' },
      take: 100,
    });

    let updated = 0;
    for (const row of rows) {
      if (!row.returnWaybillNumber) continue;
      const isVel = isVelocityCourier(row.carrier, null, row.returnWaybillNumber);
      try {
        if (isVel) {
          const vTracking = await velocityService.trackShipment(row.returnWaybillNumber);
          const mapped = velocityService.mapTrackingToShipmentStatus(vTracking.shipmentStatus);
          const handled = await applyReturnCarrierScan(row.returnWaybillNumber, {
            statusType: vTracking.shipmentStatus,
            status: mapped.description,
            location: vTracking.destination || vTracking.origin,
            remarks: vTracking.currentStatus,
            scannedAt: new Date(),
            history: vTracking.activities as any,
          });
          if (handled === 'updated') updated += 1;
        } else {
          const tracking = await delhiveryService.trackShipment(row.returnWaybillNumber);
          const handled = await applyReturnCarrierScan(row.returnWaybillNumber, {
            statusType: tracking.statusType,
            status: tracking.status,
            location: tracking.location,
            remarks: tracking.remarks,
            scannedAt: tracking.scanDateTime ? new Date(tracking.scanDateTime) : new Date(),
            history: tracking.history,
          });
          if (handled === 'updated') updated += 1;
        }
      } catch (err: any) {
        logger.warn('Reverse tracking poll failed', {
          returnId: row.id,
          waybill: row.returnWaybillNumber,
          error: err.message,
        });
      }
    }
    await this.syncPendingExchangeForwardOrders().catch((err) => logger.warn('Exchange forward catch-up failed', { error: err.message }));
    await this.flagPickupSlaBreaches().catch((err) => logger.warn('Pickup SLA check failed', { error: err.message }));
    await this.verifyReraisedCancellations().catch((err) => logger.warn('Re-raise cancellation check failed', { error: err.message }));
    return updated;
  }

  /**
   * Flag reverse pickups not done within RETURN_PICKUP_SLA_HOURS and tell the
   * customer once. Only returns from the last 30 days, so a deploy does not
   * message customers about months-old stuck pickups (those still show the
   * badge and actions on the Returns page).
   */
  async flagPickupSlaBreaches(now = new Date()): Promise<number> {
    const hours = config.tracking.returnPickupSlaHours;
    const cutoff = new Date(now.getTime() - hours * 3600_000);
    const rows = await prisma.return.findMany({
      where: {
        returnStatus: { in: PRE_PICKUP_STATUSES as any },
        returnWaybillNumber: { not: null },
        pickupIssue: null,
        createdAt: { gte: new Date(now.getTime() - 30 * 24 * 3600_000) },
        OR: [{ pickupScheduledAt: { lt: cutoff } }, { pickupScheduledAt: null, createdAt: { lt: cutoff } }],
      },
      select: { id: true },
      take: 100,
    });
    let flagged = 0;
    for (const row of rows) {
      const claimed = await prisma.return.updateMany({
        where: { id: row.id, pickupIssue: null },
        data: { pickupIssue: `No pickup within ${hours}h of scheduling`, pickupIssueAt: now },
      });
      if (!claimed.count) continue;
      flagged += 1;
      await notifyPickupIssueOnce(row.id);
    }
    return flagged;
  }

  /** Load a return for a pickup action and check the action is allowed now. */
  private async loadForPickupAction(returnId: number, action: 'reraise' | 'reschedule') {
    const record = await prisma.return.findUnique({
      where: { id: returnId },
      include: { order: { include: { items: true, shipment: true } }, items: true },
    });
    if (!record) throw new Error(`Return not found: ${returnId}`);
    const state = pickupActionState(record, new Date(), config.tracking.returnPickupSlaHours);
    if (!state[action].enabled) throw new Error(state[action].reason);
    // Claim: one re-raise/reschedule per return at a time, across PM2 workers.
    // A double click or a second admin stops here instead of booking two pickups.
    const claimed = await prisma.return.updateMany({
      where: {
        id: returnId,
        returnWaybillNumber: record.returnWaybillNumber,
        OR: [{ pickupActionAt: null }, { pickupActionAt: { lt: new Date(Date.now() - PICKUP_ACTION_STALE_MS) } }],
      },
      data: { pickupActionAt: new Date() },
    });
    if (!claimed.count) throw new Error('Another pickup action is already running for this return.');
    return { record, issue: state.issue };
  }

  /**
   * Cancel & Re-raise: cancel the stuck reverse AWB, book a new one, point
   * Shopify and our DB at it, keep the old AWB in history and audit it.
   * The old AWB is cancelled before the new one is booked, and a failed
   * cancel stops the action, so a return never has two live pickups.
   */
  async reraisePickup(returnId: number, reason: string, actor?: AccountTrailActor | null): Promise<{
    oldWaybill: string;
    newWaybill: string;
    carrier: string;
  }> {
    const cleanReason = (reason || '').trim();
    if (!cleanReason) throw new Error('Enter why the pickup is being re-raised.');
    const { record, issue } = await this.loadForPickupAction(returnId, 'reraise');
    const oldWaybill = record.returnWaybillNumber as string;
    const oldCarrier: 'Velocity' | 'Delhivery' = isVelocityCourier(record.carrier, null, oldWaybill) ? 'Velocity' : 'Delhivery';
    const history: any[] = Array.isArray(record.reverseShipmentHistory) ? [...(record.reverseShipmentHistory as any[])] : [];
    const by = actor?.email || actor?.name || 'OMS automation';
    const auditActor = {
      actorType: actor?.uid ? 'USER' : 'SYSTEM',
      actor: actor || { name: 'OMS automation', role: 'SYSTEM' },
    } as const;

    try {
      // A retry after "cancelled but booking failed" must not cancel again.
      if (!history.some((h) => h?.waybill === oldWaybill)) {
        const cancelled =
          oldCarrier === 'Velocity'
            ? (await velocityService.cancelShipment(oldWaybill, cleanReason)).cancelled
            : await delhiveryService.cancelShipment(oldWaybill);
        if (!cancelled) {
          throw new Error(
            `${oldCarrier} did not cancel reverse AWB ${oldWaybill}, so no new pickup was booked. Try again, or cancel it on the ${oldCarrier} panel first.`
          );
        }
        history.push({
          waybill: oldWaybill,
          carrier: oldCarrier,
          status: 'Cancelled (Re-raised)',
          cancelledAt: new Date().toISOString(),
          // The courier accepted the cancel request; tracking confirms it later
          // (Velocity cancels asynchronously). See verifyReraisedCancellations.
          cancelConfirmed: false,
          pickupIssue: issue,
          reason: cleanReason,
          by,
        });
        await prisma.return.update({
          where: { id: returnId },
          data: { reverseShipmentHistory: history, trackingStatus: 'Pickup cancelled, re-raising' },
        });
      }

      const cleanOrderName = record.order.shopifyOrderName.replace('#', '').trim();
      const booked = await this.createReversePickup(
        withCustomerContact(record.order, record.pickupCustomerResponse),
        record.returnReason,
        record.items.map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity })),
        oldCarrier,
        `${cleanOrderName}-RET-RR${history.length}`
      );
      if (!booked.waybill) throw new Error(`${booked.carrier} did not return an AWB for the new pickup.`);
      const entry = history.find((h) => h?.waybill === oldWaybill);
      if (entry) entry.replacedBy = booked.waybill;

      const updated = await prisma.return.update({
        where: { id: returnId },
        data: {
          returnWaybillNumber: booked.waybill,
          carrier: booked.carrier,
          labelUrl: booked.labelUrl,
          pickupAutomatic: true,
          returnStatus: 'PICKUP_SCHEDULED',
          returnShipmentStatus: 'Pickup scheduled',
          trackingStatus: 'Pickup scheduled',
          trackingLocation: null,
          trackingHistory: [],
          trackingUpdatedAt: null,
          pickupScheduledAt: new Date(),
          pickupIssue: null,
          pickupIssueAt: null,
          pickupIssueNotifiedAt: null,
          pickupActionAt: null,
          pickupCustomerResponse: Prisma.DbNull,
          reverseShipmentHistory: history,
          errorMessage: null,
        },
      });

      const note = `[Return pickup re-raised] Reverse AWB ${oldWaybill} (${oldCarrier}) cancelled, new AWB ${booked.waybill} (${booked.carrier}). Reason: ${cleanReason}. By: ${by}`;
      if (record.shopifyReturnId) {
        await shopifyService
          .updateReverseTracking(record.shopifyReturnId, booked.waybill, booked.carrier)
          .catch((err: any) => logger.warn('Shopify reverse tracking not updated after re-raise', { returnId, error: err.message }));
      }
      Promise.resolve(shopifyService.appendOrderNote(record.order.shopifyOrderId, note)).catch((err: any) =>
        logger.warn('Failed to append Shopify order note for re-raise', { error: err.message })
      );

      await recordAccountTrailEvent({
        orderId: record.orderId,
        returnId,
        eventType: 'PICKUP_RERAISED',
        ...auditActor,
        source: 'OMS_UI',
        status: 'COMPLETED',
        externalReference: booked.waybill,
        note: cleanReason,
        metadata: { oldWaybill, newWaybill: booked.waybill, oldCarrier, newCarrier: booked.carrier, pickupIssue: issue },
      }).catch((err: any) => logger.error('Re-raise audit event not written', { returnId, error: err.message }));
      await prisma.syncLog.create({
        data: { orderId: record.orderId, syncType: 'RETURN_CREATE', status: 'SUCCESS', message: note },
      });
      await Promise.resolve(notificationEngine.notifyReturnInitiated(record.order, updated)).catch((err: any) =>
        logger.warn('New pickup notification failed', { returnId, error: err.message })
      );

      return { oldWaybill, newWaybill: booked.waybill, carrier: booked.carrier };
    } catch (err: any) {
      await prisma.return
        .update({ where: { id: returnId }, data: { pickupActionAt: null, errorMessage: `Re-raise failed: ${err.message}` } })
        .catch(() => undefined);
      const oldCancelled = history.some((h) => h?.waybill === oldWaybill);
      await Promise.resolve(
        whatsappGatewayService.notifyOpsPickupProblem({
          order: record.order,
          returnId,
          title: 'RETURN PICKUP RE-RAISE FAILED',
          lines: [
            `*Old AWB:* ${oldWaybill} (${oldCarrier}) — ${oldCancelled ? 'cancelled, no new pickup booked yet' : 'still active'}`,
            `*Error:* ${err.message}`,
            `*By:* ${by}`,
            oldCancelled
              ? 'The customer has NO active pickup. Retry Cancel & Re-raise, or book the pickup on the courier panel.'
              : 'Nothing changed. Retry, or cancel the old pickup on the courier panel first.',
          ],
          dedupKey: `${returnId}:RERAISE_FAILED:${oldWaybill}:${new Date().toISOString().slice(0, 13)}`,
        })
      ).catch((alertErr: any) => logger.warn('Ops alert for failed re-raise not sent', { returnId, error: alertErr.message }));
      await recordAccountTrailEvent({
        orderId: record.orderId,
        returnId,
        eventType: 'PICKUP_RERAISED',
        ...auditActor,
        source: 'OMS_UI',
        status: 'FAILED',
        note: `${cleanReason} | ${err.message}`.slice(0, 1000),
        metadata: { oldWaybill, cancelledOld: history.some((h) => h?.waybill === oldWaybill) },
      }).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Follow up every AWB cancelled for a re-raise until the courier confirms it.
   * Velocity's cancel is asynchronous ("cancellation is in progress"), so a
   * cancel that silently fails would leave two live pickups. Ops are alerted
   * once if the old AWB gets picked up anyway, or is not confirmed in 24h.
   */
  async verifyReraisedCancellations(now = new Date()): Promise<number> {
    const rows = await prisma.return.findMany({
      where: {
        reverseShipmentHistory: { not: Prisma.DbNull },
        updatedAt: { gte: new Date(now.getTime() - 14 * 24 * 3600_000) },
      },
      include: { order: true },
      take: 50,
    });
    let changed = 0;
    for (const row of rows) {
      const history: any[] = Array.isArray(row.reverseShipmentHistory) ? [...(row.reverseShipmentHistory as any[])] : [];
      let dirty = false;
      for (const entry of history) {
        if (!entry?.waybill || entry.cancelConfirmed !== false || entry.cancelAlertedAt) continue;
        let verdict: 'CANCELLED' | 'PICKED_UP' | 'PENDING' = 'PENDING';
        let seen = '';
        try {
          if (isVelocityCourier(entry.carrier, null, entry.waybill)) {
            const t = await velocityService.trackShipment(entry.waybill);
            seen = `${t.shipmentStatus || ''} ${t.currentStatus || ''}`.trim();
            verdict = classifyCancelledAwbScan(t.shipmentStatus || '', velocityService.mapTrackingToShipmentStatus(t.shipmentStatus).description, t.currentStatus);
          } else {
            const t = await delhiveryService.trackShipment(entry.waybill);
            seen = `${t.status || ''} ${t.remarks || ''}`.trim();
            verdict = classifyCancelledAwbScan(t.statusType, t.status, t.remarks);
          }
        } catch (err: any) {
          logger.warn('Could not track an AWB cancelled for re-raise', { returnId: row.id, waybill: entry.waybill, error: err.message });
        }
        const overdue = now.getTime() - new Date(entry.cancelledAt).getTime() > CANCEL_CONFIRM_ALERT_MS;
        if (verdict === 'CANCELLED') {
          Object.assign(entry, { cancelConfirmed: true, cancelConfirmedAt: now.toISOString() });
          dirty = true;
          continue;
        }
        if (verdict === 'PENDING' && !overdue) continue;
        const pickedUp = verdict === 'PICKED_UP';
        await Promise.resolve(
          whatsappGatewayService.notifyOpsPickupProblem({
            order: row.order,
            returnId: row.id,
            title: pickedUp ? 'OLD RETURN PICKUP WAS PICKED UP AFTER RE-RAISE' : 'OLD RETURN PICKUP NOT CANCELLED BY COURIER',
            lines: [
              `*Old AWB:* ${entry.waybill} (${entry.carrier}) — courier says: ${seen || 'no update'}`,
              `*New AWB:* ${entry.replacedBy || row.returnWaybillNumber || 'not booked'}`,
              pickedUp
                ? 'The parcel went with the OLD AWB. Cancel the NEW pickup on the courier panel so the customer is not visited twice, and track the old AWB.'
                : `Cancellation was requested ${Math.round((now.getTime() - new Date(entry.cancelledAt).getTime()) / 3600_000)}h ago and is still not confirmed. Cancel it on the ${entry.carrier} panel so there is only one pickup.`,
            ],
            dedupKey: `${row.id}:${pickedUp ? 'OLD_PICKED_UP' : 'CANCEL_UNCONFIRMED'}:${entry.waybill}`,
          })
        ).catch((err: any) => logger.warn('Ops alert for unconfirmed cancellation not sent', { returnId: row.id, error: err.message }));
        Object.assign(entry, { cancelAlertedAt: now.toISOString(), cancelAlert: pickedUp ? 'PICKED_UP' : 'NOT_CONFIRMED' });
        dirty = true;
      }
      if (dirty) {
        await prisma.return.update({ where: { id: row.id }, data: { reverseShipmentHistory: history } });
        changed += 1;
      }
    }
    return changed;
  }

  /** Ask Delhivery to attempt the reverse pickup again (Velocity has no such API). */
  async reschedulePickup(returnId: number, reason: string, actor?: AccountTrailActor | null): Promise<{ waybill: string }> {
    const cleanReason = (reason || '').trim();
    if (!cleanReason) throw new Error('Enter why the pickup is being rescheduled.');
    const { record, issue } = await this.loadForPickupAction(returnId, 'reschedule');
    const waybill = record.returnWaybillNumber as string;
    const contact = record.pickupCustomerResponse as any;
    if (contact?.action === 'UPDATE_CONTACT') {
      // Delhivery edits phone and address line only; a new pincode needs a new pickup.
      if (contact.pincode && contact.pincode !== (record.order.customerPincode || '').trim()) {
        await prisma.return.update({ where: { id: returnId }, data: { pickupActionAt: null } }).catch(() => undefined);
        throw new Error('The customer gave an address with a different pincode. Use Cancel & Re-raise so the new pickup goes there.');
      }
      const edited = await delhiveryService
        .ndrAction(waybill, 'EDIT_DETAILS', { phone: contact.phone, address: contact.address })
        .catch((err: any) => ({ success: false, message: err.message }));
      if (!edited.success) {
        await prisma.return.update({ where: { id: returnId }, data: { pickupActionAt: null } }).catch(() => undefined);
        throw new Error(`Delhivery did not accept the customer's new phone/address for ${waybill}: ${edited.message || 'unknown error'}. Use Cancel & Re-raise instead.`);
      }
    }
    const result: { success: boolean; message?: string; uplId?: string } = await delhiveryService
      .ndrAction(waybill, 'PICKUP_RESCHEDULE')
      .catch((err: any) => ({ success: false, message: err.message }));
    if (!result.success) {
      await prisma.return.update({ where: { id: returnId }, data: { pickupActionAt: null } }).catch(() => undefined);
      throw new Error(`Delhivery did not accept the reschedule for ${waybill}: ${result.message || 'unknown error'}`);
    }
    await prisma.return.update({
      where: { id: returnId },
      data: {
        pickupScheduledAt: new Date(),
        pickupIssue: null,
        pickupIssueAt: null,
        pickupIssueNotifiedAt: null,
        pickupActionAt: null,
        pickupCustomerResponse: Prisma.DbNull,
        trackingStatus: 'Pickup rescheduled',
      },
    });
    await recordAccountTrailEvent({
      orderId: record.orderId,
      returnId,
      eventType: 'PICKUP_RESCHEDULED',
      actorType: actor?.uid ? 'USER' : 'SYSTEM',
      actor: actor || { name: 'OMS automation', role: 'SYSTEM' },
      source: 'OMS_UI',
      status: 'COMPLETED',
      note: cleanReason,
      metadata: { waybill, pickupIssue: issue, uplId: result.uplId || null },
    }).catch((err: any) => logger.error('Reschedule audit event not written', { returnId, error: err.message }));
    await prisma.syncLog.create({
      data: {
        orderId: record.orderId,
        syncType: 'RETURN_TRACKING',
        status: 'SUCCESS',
        message: `Reverse pickup ${waybill} rescheduled on Delhivery. Reason: ${cleanReason}`,
      },
    });
    return { waybill };
  }

  /**
   * Process a direct refund for an order through Shopify.
   * Can be invoked directly from Order Detail without requiring return package scan.
   */
  async refundOrder(
    orderId: number,
    refundAmount?: number,
    reason?: string,
    actor?: AccountTrailActor | null
  ): Promise<{
    success: boolean;
    refundId: string;
    refundAmount: number;
    moneyMoved: boolean;
    refundRrn?: string | null;
    refundArn?: string | null;
    refundSource?: string | null;
    emailDispatched?: boolean;
    emailResult?: any;
  }> {
    return withOrderRefundLock(orderId, () => this.refundOrderUnlocked(orderId, refundAmount, reason, actor));
  }

  private async refundOrderUnlocked(
    orderId: number,
    refundAmount?: number,
    reason?: string,
    actor?: AccountTrailActor | null
  ): Promise<{
    success: boolean;
    refundId: string;
    refundAmount: number;
    moneyMoved: boolean;
    refundRrn?: string | null;
    refundArn?: string | null;
    refundSource?: string | null;
    emailDispatched?: boolean;
    emailResult?: any;
  }> {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, returns: true },
    });

    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }

    // Single-refund invariant: each order can only be refunded once. Checked
    // against our DB and Shopify's own refunds; a refusal is logged.
    const refuse = async (existing: ExistingRefund) => {
      const message = `Order ${order.shopifyOrderName}: ${alreadyRefundedMessage(existing)}. Only one refund per order is permitted.`;
      await logBlockedRefund({ orderId, actor, source: 'ORDER_PAGE', message, amount: refundAmount ?? null, existing });
      return new RefundBlockedError(message, existing);
    };
    const priorDbRefund = await findExistingDbRefund(orderId);
    if (priorDbRefund) throw await refuse(priorDbRefund);
    if (order.financialStatus === 'refunded' || order.status === 'REFUNDED') {
      throw await refuse({ at: order.refundReferenceUpdatedAt || order.updatedAt, ref: order.refundRrn || order.refundArn || null });
    }
    const priorShopifyRefund = await findExistingShopifyRefund(order.shopifyOrderId, { ownKey: `oms-order-${orderId}` });
    if (priorShopifyRefund) throw await refuse(priorShopifyRefund);

    // Exchange guard: an order with an active exchange return cannot have direct monetary refund
    if (order.returns?.some((r) => r.isExchange && r.returnStatus !== 'CANCELLED')) {
      throw new Error(`Order ${order.shopifyOrderName} has an active size exchange return; replacement item is fulfilled instead of a monetary refund.`);
    }

    if (order.paymentMethod === 'EXCHANGE' || (order.tags || '').includes('EXCHANGE_FORWARD')) {
      throw new Error(`Order ${order.shopifyOrderName} is an exchange replacement order; refunds are not issued on replacement orders.`);
    }



    const amount = refundAmount && refundAmount > 0 ? refundAmount : order.totalAmount;
    const isPartial = amount < order.totalAmount;
    // An open customer return is closed by a full refund only. A partial
    // (goodwill) refund leaves it to run its normal scan → QC → refund course.
    const openReturn = isPartial ? undefined : order.returns.find((r) => r.refundStatus !== 'PROCESSED');

    // A partial refund is money only. A full refund also closes the line items
    // on Shopify, matched by variant so sizes are not mixed up. Items are
    // restocked only when a return is bringing them back (that return's scan
    // then records receipt without refunding again); otherwise the goods may
    // still be with the customer and are not restocked.
    let shopifyRefundItems: Array<{ lineItemId: number; quantity: number; restockType: 'return' | 'no_restock' }> = [];
    if (!isPartial) {
      const restockType = openReturn ? ('return' as const) : ('no_restock' as const);
      const shopifyOrder = await shopifyService.fetchOrder(order.shopifyOrderId);
      const taken = new Set<number>();
      shopifyRefundItems = (order.items || []).flatMap((item) => {
        const matched = matchShopifyLineItem(shopifyOrder.line_items, item, taken);
        if (!matched) return [];
        taken.add(matched.id);
        return [{ lineItemId: matched.id, quantity: item.quantity, restockType }];
      });
    }

    const refundResult = await shopifyService.createRefund(
      order.shopifyOrderId,
      amount,
      shopifyRefundItems,
      !isPartial,
      { idempotencyKey: `oms-order-${orderId}` }
    );
    const refundedAmount = refundResult.amount;
    const orderExtracted = extractRefundDetailsFromShopify({
      noteAttributes: Array.isArray(order.additionalDetails) ? (order.additionalDetails as any) : undefined,
      tags: order.tags,
      paymentGateway: order.paymentGateway,
      paymentProvider: order.paymentProvider,
      paymentMethod: order.paymentMethod,
    });
    const resolvedInstrument = refundResult.paymentInstrument || order.paymentInstrument || orderExtracted.paymentInstrument || null;
    const resolvedRefundRrn = refundResult.refundRrn || order.refundRrn || orderExtracted.refundRrn || null;
    const resolvedRefundArn = refundResult.refundArn || order.refundArn || orderExtracted.refundArn || null;
    const resolvedRefundSource = refundResult.moneyMoved
      ? refundResult.refundSource ||
        formatRefundSource({
          paymentInstrument: resolvedInstrument,
          paymentProvider: order.paymentProvider || orderExtracted.paymentProvider,
          paymentGateway: order.paymentGateway,
        }) ||
        order.refundSource ||
        null
      : null;
    const resolvedRefundStage = refundResult.moneyMoved
      ? pickHigherRefundStage(order.refundGatewayStatus, refundResult.refundGatewayStatus || (resolvedRefundRrn || resolvedRefundArn ? 'CREDITED' : 'INITIATED'))
      : null;
    const processedAt = new Date();

    // Shopify has the refund now. Bookkeeping failures below are logged, never
    // reported as a failed refund (which would invite a second one).
    let activeReturn = openReturn;
    try {
      // A partial refund does not close the order: an in-transit parcel must
      // still be delivered and tracked normally.
      await prisma.order.update({
        where: { id: order.id },
        data: {
          ...(isPartial
            ? { financialStatus: 'partially_refunded' }
            : { status: 'REFUNDED', financialStatus: 'refunded' }),
          ...(resolvedInstrument ? { paymentInstrument: resolvedInstrument } : {}),
          ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
          ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
          ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
          ...(resolvedRefundStage ? { refundGatewayStatus: resolvedRefundStage } : {}),
          ...(resolvedRefundRrn || resolvedRefundArn ? { refundReferenceUpdatedAt: processedAt } : {}),
        },
      });

      // Close the open return. Its later warehouse scan sees PROCESSED,
      // records receipt and QC, and does not refund again.
      if (activeReturn) {
        await prisma.return.update({
          where: { id: activeReturn.id },
          data: {
            returnStatus: 'REFUNDED',
            refundStatus: 'PROCESSED',
            refundAmount: refundedAmount,
            shopifyRefundId: refundResult.refundId,
            ...(refundResult.refundTransactionId ? { refundTransactionId: refundResult.refundTransactionId } : {}),
            ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
            ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
            ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
            ...(resolvedRefundStage ? { refundGatewayStatus: resolvedRefundStage } : {}),
            refundProcessedAt: processedAt,
            ...(resolvedRefundStage === 'CREDITED' ? { refundCreditedAt: processedAt } : {}),
            ...(refundResult.moneyMoved ? {} : { errorMessage: NO_ONLINE_PAYMENT_NOTE }),
          },
        });
      }

      await prisma.syncLog.create({
        data: {
          orderId: order.id,
          syncType: 'REFUND_PROCESS',
          status: 'SUCCESS',
          message: refundResult.moneyMoved
            ? `Refund of ₹${refundedAmount} processed on Shopify. Refund ID: ${refundResult.refundId}${resolvedRefundRrn ? ` | RRN: ${resolvedRefundRrn}` : ''}${resolvedRefundArn ? ` | ARN: ${resolvedRefundArn}` : ''}${resolvedRefundSource ? ` | Source: ${resolvedRefundSource}` : ''}. Reason: ${reason || 'Customer refund'}`
            : `Refund recorded on Shopify (Refund ID: ${refundResult.refundId}) with no money moved. ${NO_ONLINE_PAYMENT_NOTE}`,
        },
      });
    } catch (dbErr: any) {
      logger.error('Refund succeeded on Shopify but OMS bookkeeping failed', {
        orderId: order.id,
        refundId: refundResult.refundId,
        error: dbErr.message,
      });
      activeReturn = undefined;
    }

    try {
      await recordAccountTrailEvent({
        orderId: order.id,
        returnId: activeReturn?.id,
        eventType: 'REFUND_AUTOMATIC',
        actorType: actor?.uid ? 'USER' : 'SYSTEM',
        actor: actor || { name: 'OMS automation', role: 'SYSTEM' },
        source: 'ORDER_PAGE',
        status: refundResult.moneyMoved ? 'COMPLETED' : 'NO_MONEY_MOVED',
        amount: refundResult.moneyMoved ? refundedAmount : 0,
        currency: order.currency || 'INR',
        refundMode: refundResult.moneyMoved ? 'ORIGINAL_PAYMENT_METHOD' : null,
        accountUsed: refundResult.moneyMoved
          ? resolvedRefundSource || order.paymentProvider || order.paymentGateway || 'Shopify original payment method'
          : null,
        externalReference: refundResult.refundId,
        note: reason || 'Refund initiated from order details.',
        metadata: {
          moneyMoved: refundResult.moneyMoved,
          isPartial,
          alreadyRefunded: refundResult.alreadyRefunded,
          ...(refundResult.refundTransactionId ? { refundTransactionId: refundResult.refundTransactionId } : {}),
          ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
          ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
          ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
        },
      });
    } catch (auditError: any) {
      logger.error('Refund succeeded but account-trail event could not be written', {
        orderId: order.id,
        refundId: refundResult.refundId,
        error: auditError.message,
      });
    }

    // Append refund details note on Shopify and OMS
    const itemNames = (order.items || []).map((i: any) => `${i.title || 'Item'} (x${i.quantity})`).join(', ');
    const refundNote = `[Refund Processed - ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(processedAt)}] ${isPartial ? 'Partial refund' : 'Refund'} processed ₹${refundedAmount.toFixed(2)} (Shopify Refund ID: ${refundResult.refundId}${resolvedRefundRrn ? ` | RRN: ${resolvedRefundRrn}` : ''}${resolvedRefundArn ? ` | ARN: ${resolvedRefundArn}` : ''}${resolvedRefundSource ? ` | Source: ${resolvedRefundSource}` : ''}) | Items: ${itemNames}`;
    Promise.resolve(shopifyService.appendOrderNote(order.shopifyOrderId, refundNote)).catch((e) =>
      logger.warn('Failed to append Shopify order note for refund', { error: e.message })
    );
    Promise.resolve(prisma.order.update({ where: { id: order.id }, data: { shopifyNote: refundNote } })).catch(() => undefined);

    // Tell the customer only when money actually went back to them.
    let emailDispatched = false;
    let emailResult: any = null;
    if (refundResult.moneyMoved) {
      const updatedReturnSnapshot = activeReturn
        ? {
            ...activeReturn,
            shopifyRefundId: refundResult.refundId,
            refundRrn: resolvedRefundRrn,
            refundArn: resolvedRefundArn,
            refundSource: resolvedRefundSource,
            refundGatewayStatus: resolvedRefundStage,
            refundProcessedAt: processedAt,
          }
        : undefined;
      const notifyRes = await notificationEngine.notifyRefundProcessed(order, refundedAmount, updatedReturnSnapshot, {
        shopifyRefundId: refundResult.refundId,
        refundRrn: resolvedRefundRrn,
        refundArn: resolvedRefundArn,
        refundSource: resolvedRefundSource,
        refundGatewayStatus: resolvedRefundStage,
        refundProcessedAt: processedAt,
        refundContext: activeReturn ? 'RETURN' : 'ORDER',
      });
      emailDispatched = notifyRes?.emailDispatched ?? false;
      emailResult = notifyRes?.emailResult ?? null;
    }

    return {
      success: true,
      refundId: refundResult.refundId,
      refundAmount: refundedAmount,
      moneyMoved: refundResult.moneyMoved,
      refundRrn: resolvedRefundRrn,
      refundArn: resolvedRefundArn,
      refundSource: resolvedRefundSource,
      emailDispatched,
      emailResult,
    };
  }

  /**
   * Scan a returned package when it arrives at the warehouse.
   * This is the key entry point for the return → refund automation.
   *
   * When a returned item is scanned (by waybill number or barcode):
   *   1. Find the return record
   *   2. Mark it as RECEIVED
   *   3. Trigger QC (quality check)
   *   4. If QC passes → auto-process refund on Shopify
   *   5. Notify customer via WhatsApp
   */
  async scanReturn(
    waybillNumber: string,
    qcStatus: 'APPROVED' | 'REJECTED' | 'PARTIAL' = 'APPROVED',
    qcRemark?: string,
    actor?: AccountTrailActor | null
  ): Promise<{
    returnId: number;
    refundProcessed: boolean;
    refundAmount?: number;
    shopifyRefundId?: string;
    refundRrn?: string | null;
    refundArn?: string | null;
    refundSource?: string | null;
    emailDispatched?: boolean;
    emailResult?: any;
    moneyMoved?: boolean;
    refundError?: string;
    alreadyRefunded?: boolean;
    isExchange?: boolean;
    isCod?: boolean;
    refundRequired?: boolean;
    message?: string;
  }> {
    // Find return by waybill number
    const returnRecord = await prisma.return.findFirst({
      where: { returnWaybillNumber: waybillNumber },
      include: {
        order: { include: { items: true } },
        items: { include: { orderItem: true } },
      },
    });

    if (!returnRecord) {
      throw new Error(`No return found for waybill: ${waybillNumber}`);
    }

    // A second scan (barcode gun double read, re-scan on another desk) must
    // never reopen a return whose refund is done or under way. A QC_REJECTED
    // return may be scanned again to change the decision.
    if (returnRecord.refundStatus === 'PENDING') {
      throw new Error(`Return ${waybillNumber} was already sent for refund. Scanning it again does not refund again.`);
    }
    if (returnRecord.returnStatus === 'CANCELLED') {
      throw new Error(`Return ${waybillNumber} is cancelled.`);
    }
    if (returnRecord.issueDecision && returnRecord.refundStatus !== 'PROCESSED') {
      throw new Error(`The owner already decided this return (${returnRecord.issueDecision.replace('_', ' ').toLowerCase()}). Change it on the Returns page.`);
    }
    const refundedAlready = returnRecord.returnStatus === 'REFUNDED' || returnRecord.refundStatus === 'PROCESSED';
    if (refundedAlready) {
      if (returnRecord.qcCheckedAt) {
        throw new Error(`Return ${waybillNumber} was already scanned in and refunded. Scanning it again does not refund again.`);
      }
      // Refunded before the parcel arrived (direct refund from the order page).
      // The goods still have to be received and inspected; nothing is refunded.
      const now = new Date();
      await prisma.return.update({
        where: { id: returnRecord.id },
        data: { qcStatus, qcRemark: qcRemark || null, qcCheckedAt: now, receivedAt: returnRecord.receivedAt || now },
      });
      await prisma.returnItem.updateMany({
        where: { returnId: returnRecord.id },
        data: { qcStatus, qcRemark: qcRemark || null },
      });
      await prisma.syncLog.create({
        data: {
          orderId: returnRecord.orderId,
          syncType: 'RETURN_TRACKING',
          status: 'SUCCESS',
          message: `Return ${waybillNumber} received at warehouse after it was refunded. QC: ${qcStatus}. No second refund.`,
        },
      });
      return { returnId: returnRecord.id, refundProcessed: false, alreadyRefunded: true };
    }

    logger.info('Return scanned at warehouse', {
      waybillNumber,
      returnId: returnRecord.id,
      orderId: returnRecord.orderId,
    });

    // Update return status to RECEIVED + QC
    await prisma.return.update({
      where: { id: returnRecord.id },
      data: {
        returnStatus: 'RECEIVED',
        qcStatus,
        qcRemark: qcRemark || null,
        qcCheckedAt: new Date(),
        order: {
          update: { status: 'RETURN_RECEIVED' },
        },
      },
    });

    // Update individual return items QC status
    await prisma.returnItem.updateMany({
      where: { returnId: returnRecord.id },
      data: { qcStatus, qcRemark: qcRemark || null },
    });

    // Record sync log
    await prisma.syncLog.create({
      data: {
        orderId: returnRecord.orderId,
        syncType: 'RETURN_TRACKING',
        status: 'SUCCESS',
        message: `Return ${waybillNumber} scanned and received at warehouse. QC: ${qcStatus}`,
      },
    });

    // Notify customer that return is received, unless the courier's delivery scan already did.
    if (!returnRecord.receivedAt) await notificationEngine.notifyReturnReceived(returnRecord.order, waybillNumber);

    // Mark return received and close return on Shopify
    if (returnRecord.order?.shopifyOrderId) {
      shopifyService.markReturnReceivedOnShopify(returnRecord.order.shopifyOrderId, {
        scanId: returnRecord.id,
        tracking: waybillNumber,
        issueLabel: qcRemark,
        shopifyReturnId: returnRecord.shopifyReturnId,
      }).catch((err) => {
        logger.warn('Failed to mark return received on Shopify from scanReturnAtWarehouse', {
          orderId: returnRecord.orderId,
          error: err.message,
        });
      });
    }

    // Exchange handling: size replacement orders never receive monetary refunds
    if (returnRecord.isExchange) {
      await prisma.return.update({
        where: { id: returnRecord.id },
        data: {
          returnStatus: qcStatus === 'REJECTED' ? 'QC_REJECTED' : 'RECEIVED',
          qcStatus,
          qcRemark,
          qcCheckedAt: new Date(),
          receivedAt: returnRecord.receivedAt || new Date(),
        },
      });
      if (qcStatus !== 'REJECTED' && returnRecord.exchangeForwardStatus === 'PENDING') {
        await this.provisionExchangeForwardOrder(returnRecord.id, { requirePickupDone: true }).catch((err) =>
          logger.warn('Failed to provision exchange forward order on warehouse scan', {
            returnId: returnRecord.id,
            error: err?.message,
          })
        );
      }
      return {
        returnId: returnRecord.id,
        refundProcessed: false,
        isExchange: true,
        message: qcStatus === 'REJECTED'
          ? 'Exchange package received but QC rejected'
          : 'Exchange package received and QC recorded. Size replacement order will be dispatched.',
      };
    }

    // Received with an issue (PARTIAL / REJECTED QC: wrong item, damaged,
    // missing parts). Nothing is refunded automatically; the owner decides on
    // the Returns page ("Received with Issue").
    if (qcStatus !== 'APPROVED') {
      await prisma.return.update({
        where: { id: returnRecord.id },
        data: { returnStatus: 'RECEIVED', refundStatus: 'NONE', receivedAt: returnRecord.receivedAt || new Date() },
      });
      logger.info('Return received with an issue, waiting for owner decision', { returnId: returnRecord.id, qcStatus, qcRemark });
      return {
        returnId: returnRecord.id,
        refundProcessed: false,
        message: 'Return received with an issue. Nothing was refunded; the owner decides under Received with Issue.',
      };
    }

    // COD handling: COD orders must be refunded manually with bank UTR or payment screenshot proof
    const isCod = returnRecord.order.paymentMethod === 'COD' || /cash/i.test(returnRecord.order.paymentGateway || '');
    if (isCod) {
      if (qcStatus === 'APPROVED' || qcStatus === 'PARTIAL') {
        await prisma.return.update({
          where: { id: returnRecord.id },
          data: {
            returnStatus: 'REFUND_PENDING',
            refundStatus: 'PENDING',
            qcStatus,
            qcRemark,
            qcCheckedAt: new Date(),
            receivedAt: returnRecord.receivedAt || new Date(),
            errorMessage: 'COD return QC passed. Manual refund required via bank transfer or UPI with proof (screenshot or UTR).',
          },
        });
        await requestCodRefundDetails(returnRecord.id).catch((err) =>
          logger.warn('COD refund details request failed', { returnId: returnRecord.id, error: err.message })
        );
        try {
          await shopifyService.updateOrderTags(returnRecord.order.shopifyOrderId, ['COD_MANUAL_REFUND_DUE']);
        } catch (tagErr: any) {
          logger.warn('Failed to tag order for COD manual refund', { orderId: returnRecord.orderId, error: tagErr.message });
        }
        Promise.resolve(
          whatsappGatewayService.notifyEktaCodReturnReceived({
            order: returnRecord.order,
            returnRecord,
            qcStatus,
            qcRemark,
          })
        ).catch((waErr) =>
          logger.warn('Failed to dispatch Ekta WhatsApp notification for COD return scan', { error: waErr.message })
        );
        return {
          returnId: returnRecord.id,
          refundProcessed: false,
          isCod: true,
          refundRequired: true,
          message: 'Return received and QC passed. This order was paid via COD: manual refund must be initiated with bank UTR or payment screenshot.',
        };
      }
    }

    // Single-refund guard: if order is already refunded, do not issue another refund
    if (returnRecord.order.financialStatus === 'refunded' || returnRecord.order.status === 'REFUNDED') {
      await prisma.return.update({
        where: { id: returnRecord.id },
        data: {
          returnStatus: 'REFUNDED',
          refundStatus: 'PROCESSED',
          qcStatus,
          qcRemark,
          qcCheckedAt: new Date(),
          receivedAt: returnRecord.receivedAt || new Date(),
        },
      });
      return {
        returnId: returnRecord.id,
        refundProcessed: false,
        alreadyRefunded: true,
        message: 'Return received and QC recorded. Order was already refunded.',
      };
    }

    // Clean scan + QC pass on a prepaid order: refund automatically.
    {
      const refundResult = await this.processRefund(returnRecord.id, false, actor);
      return {
        returnId: returnRecord.id,
        refundProcessed: refundResult.success,
        refundAmount: refundResult.refundAmount,
        shopifyRefundId: refundResult.shopifyRefundId,
        refundRrn: refundResult.refundRrn,
        refundArn: refundResult.refundArn,
        refundSource: refundResult.refundSource,
        emailDispatched: refundResult.emailDispatched,
        emailResult: refundResult.emailResult,
        moneyMoved: refundResult.moneyMoved,
        refundError: refundResult.error,
      };
    }
  }

  /**
   * Process a refund through Shopify API.
   * This automatically refunds the customer via the original payment method.
   */
  /**
   * Refund a received, QC-passed return on Shopify.
   *
   * Only the returned items are refunded, at the price the customer actually
   * paid (Shopify's refunds/calculate applies order discounts and taxes).
   * Shipping is refunded only when QC fully approved a return of every unit in
   * the order. PARTIAL QC refunds the items but does not restock them as
   * sellable, since part of the return failed inspection.
   *
   * Safe to call twice: the return is claimed atomically (NONE/FAILED →
   * PENDING) before Shopify is called, and the refund carries an idempotency
   * key, so a retry after a lost response adopts the refund Shopify already
   * made instead of refunding again.
   *
   * @param partial - true for PARTIAL QC. Defaults to the QC result stored on the return.
   */
  async processRefund(
    returnId: number,
    partial?: boolean,
    actor?: AccountTrailActor | null,
    approveQc?: boolean
  ): Promise<Awaited<ReturnType<ReturnService['processRefundUnlocked']>>> {
    // Same order lock as direct and manual COD refunds, so a QC refund and a
    // manual payout for this return can never both pass their checks at once.
    const returnRecord = await loadReturnForRefund(returnId);
    if (!returnRecord) throw new Error(`Return not found: ${returnId}`);
    try {
      return await withOrderRefundLock(returnRecord.orderId, () =>
        this.processRefundUnlocked(returnRecord, partial, actor, approveQc)
      );
    } catch (err) {
      if (err instanceof RefundLockBusyError) return { success: false, refundAmount: 0, error: err.message };
      throw err;
    }
  }

  private async processRefundUnlocked(
    returnRecord: NonNullable<Awaited<ReturnType<typeof loadReturnForRefund>>>,
    partial?: boolean,
    actor?: AccountTrailActor | null,
    approveQc?: boolean
  ): Promise<{
    success: boolean;
    refundAmount: number;
    shopifyRefundId?: string;
    moneyMoved?: boolean;
    refundRrn?: string | null;
    refundArn?: string | null;
    refundSource?: string | null;
    emailDispatched?: boolean;
    emailResult?: any;
    error?: string;
  }> {
    const returnId = returnRecord.id;

    // Exchange guard
    if (isExchangeReturn(returnRecord)) {
      if (!returnRecord.isExchange) {
        await prisma.return.update({ where: { id: returnId }, data: { isExchange: true } });
      }
      return {
        success: false,
        refundAmount: 0,
        error: `Return ${returnRecord.returnWaybillNumber || returnId} is a size exchange order; replacement item is fulfilled instead of a monetary refund.`,
      };
    }

    // Single-refund invariant per order
    if (returnRecord.order.financialStatus === 'refunded' || returnRecord.order.status === 'REFUNDED') {
      const existing = (await findExistingDbRefund(returnRecord.orderId)) || {
        at: returnRecord.order.refundReferenceUpdatedAt || returnRecord.order.updatedAt,
        ref: returnRecord.order.refundRrn || returnRecord.order.refundArn || null,
      };
      const error = `Order ${returnRecord.order.shopifyOrderName}: ${alreadyRefundedMessage(existing)}. Only one refund per order is permitted.`;
      await logBlockedRefund({ orderId: returnRecord.orderId, returnId, actor, source: 'RETURN_QC', message: error, existing });
      return { success: false, refundAmount: 0, error };
    }

    // COD guard: no payment to reverse; paid by Cashfree payout or by hand with proof
    if (isCodOrder(returnRecord.order)) {
      return {
        success: false,
        refundAmount: 0,
        error: `Order ${returnRecord.order.shopifyOrderName} was paid via COD. COD returns must be refunded manually via bank transfer/UPI with payment proof (UTR or screenshot).`,
      };
    }

    // "Approve QC & Refund" is for a parcel the courier delivered but nobody
    // inspected. It never overrides an issue found at QC (owner decides those).
    if (approveQc && !returnRecord.qcStatus) {
      const isReceived = Boolean(
        returnRecord.receivedAt ||
        returnRecord.returnStatus === 'RECEIVED' ||
        returnRecord.returnStatus === 'QC_PENDING' ||
        returnRecord.trackingStatus === 'DTO' ||
        /dto|delivered to origin/i.test(returnRecord.trackingStatus || '')
      );
      if (!isReceived) {
        return {
          success: false,
          refundAmount: 0,
          error: `Cannot approve QC or refund return ${returnRecord.returnWaybillNumber || returnId} because the package has not yet been received at the warehouse.`,
        };
      }
      const now = new Date();
      await prisma.return.update({
        where: { id: returnId },
        data: {
          qcStatus: 'APPROVED',
          qcCheckedAt: now,
          returnStatus: 'RECEIVED',
          receivedAt: returnRecord.receivedAt || now,
        },
      });
      await prisma.returnItem.updateMany({
        where: { returnId },
        data: { qcStatus: 'APPROVED' },
      });
      returnRecord.qcStatus = 'APPROVED';
      returnRecord.returnStatus = 'RECEIVED';
      returnRecord.receivedAt = returnRecord.receivedAt || now;
    }

    // An issue return (PARTIAL/REJECTED QC) is refunded only on the owner's decision.
    const ownerApproved = returnRecord.issueDecision === 'FULL_REFUND' || returnRecord.issueDecision === 'PARTIAL_REFUND';
    if (returnRecord.qcStatus !== 'APPROVED' && !ownerApproved) {
      return {
        success: false,
        refundAmount: 0,
        error: returnRecord.qcStatus
          ? `Return ${returnRecord.returnWaybillNumber || returnId} arrived with an issue (QC ${returnRecord.qcStatus}). The owner decides under Received with Issue.`
          : `Return ${returnRecord.returnWaybillNumber || returnId} has not passed QC (not scanned). Scan it in with QC first.`,
      };
    }
    const partialQc = partial ?? returnRecord.qcStatus !== 'APPROVED';
    // Owner-approved partial refund: money capped at the approved amount (also on cron retries).
    const ownerAmount = returnRecord.issueDecision === 'PARTIAL_REFUND' ? returnRecord.refundAmount : null;

    // A manual payout already recorded for this return (COD, or paid by hand).
    const priorPayout = await findExistingDbRefund(returnRecord.orderId, returnId);
    if (priorPayout) {
      const error = `Return ${returnRecord.returnWaybillNumber || returnId}: ${alreadyRefundedMessage(priorPayout)}.`;
      await logBlockedRefund({ orderId: returnRecord.orderId, returnId, actor, source: 'RETURN_QC', message: error, existing: priorPayout });
      return { success: false, refundAmount: 0, error };
    }

    // With no piece recorded there is nothing to price; only an owner's amount can be refunded.
    if (!returnRecord.items.length && !ownerAmount) {
      return {
        success: false,
        refundAmount: 0,
        error: `Return ${returnRecord.returnWaybillNumber || returnId} has no returned piece recorded. The owner enters the amount as a partial refund.`,
      };
    }

    // Claim the refund. Only one caller (scan, retry cron, Returns page button)
    // can move it out of NONE/FAILED; everyone else stops here.
    const claim = await prisma.return.updateMany({
      where: { id: returnId, refundStatus: { in: ['NONE', 'FAILED'] } },
      data: { returnStatus: 'REFUND_PENDING', refundStatus: 'PENDING' },
    });
    if (claim.count === 0) {
      const error =
        returnRecord.refundStatus === 'PROCESSED'
          ? `Return ${returnRecord.returnWaybillNumber || returnId}: ${alreadyRefundedMessage({
              at: returnRecord.refundProcessedAt,
              ref: returnRecord.shopifyRefundId || returnRecord.refundRrn,
            })}`
          : `Refund for return ${returnRecord.returnWaybillNumber || returnId} is already in progress.`;
      await logBlockedRefund({ orderId: returnRecord.orderId, returnId, actor, source: 'RETURN_QC', message: error });
      return { success: false, refundAmount: returnRecord.refundAmount || 0, error };
    }

    const orderUnits = (returnRecord.order.items || []).reduce((sum, item) => sum + item.quantity, 0);
    const returnedUnits = returnRecord.items.reduce((sum, item) => sum + item.quantity, 0);
    let refundResult: Awaited<ReturnType<typeof shopifyService.createRefund>>;
    try {
      const shopifyOrderId = returnRecord.order.shopifyOrderId;

      // Fetch the order from Shopify to get accurate line item IDs
      const shopifyOrder = await shopifyService.fetchOrder(shopifyOrderId);

      const restockType = partialQc ? ('no_restock' as const) : ('return' as const);
      const taken = new Set<number>();
      const shopifyRefundItems = returnRecord.items.map((retItem) => {
        const lineItem = matchShopifyLineItem(shopifyOrder.line_items, retItem.orderItem, taken);
        if (!lineItem) {
          throw new Error(
            `Could not match returned item "${retItem.orderItem.title}${retItem.orderItem.variantTitle ? ` / ${retItem.orderItem.variantTitle}` : ''}" to a Shopify line item`
          );
        }
        taken.add(lineItem.id);
        return { lineItemId: lineItem.id, quantity: retItem.quantity, restockType };
      });

      const refundShipping = !partialQc && !ownerAmount && orderUnits > 0 && returnedUnits >= orderUnits;

      // Shopify may already hold a refund for these items (made on Shopify
      // admin, or by a direct order refund). Never refund them twice.
      const priorShopifyRefund = await findExistingShopifyRefund(shopifyOrderId, {
        lineItemIds: shopifyRefundItems.map((i) => i.lineItemId),
        ownKey: `oms-return-${returnId}`,
      });
      if (priorShopifyRefund) {
        throw new RefundBlockedError(
          `Return ${returnRecord.returnWaybillNumber || returnId}: ${alreadyRefundedMessage(priorShopifyRefund)} (on Shopify).`,
          priorShopifyRefund
        );
      }

      refundResult = await shopifyService.createRefund(
        shopifyOrderId,
        ownerAmount ?? null,
        shopifyRefundItems,
        refundShipping,
        { idempotencyKey: `oms-return-${returnId}` }
      );
    } catch (error: any) {
      if (error instanceof RefundBlockedError) {
        // Not a failure to retry: release the claim and leave it for a person.
        await prisma.return.update({
          where: { id: returnId },
          data: { refundStatus: 'NONE', returnStatus: returnRecord.returnStatus, errorMessage: error.message },
        });
        await logBlockedRefund({ orderId: returnRecord.orderId, returnId, actor, source: 'RETURN_QC', message: error.message, existing: error.existing });
        return { success: false, refundAmount: 0, error: error.message };
      }
      await prisma.return.update({
        where: { id: returnId },
        data: {
          refundStatus: 'FAILED',
          refundAttempts: { increment: 1 },
          errorMessage: error.message,
        },
      });

      await prisma.syncLog.create({
        data: {
          orderId: returnRecord.orderId,
          syncType: 'REFUND_PROCESS',
          status: 'FAILED',
          message: `Refund processing failed`,
          errorMessage: error.message,
        },
      });

      logger.error('Refund processing failed', {
        returnId,
        error: error.message,
      });

      return { success: false, refundAmount: 0, error: error.message };
    }

    // Shopify has the refund now. Bookkeeping failures below are logged and
    // must never mark the refund FAILED, which would make the cron retry it.
    const refundAmount = refundResult.amount;
    const isPartialReturn = orderUnits > 0 && returnedUnits < orderUnits;
    const orderExtracted = extractRefundDetailsFromShopify({
      noteAttributes: Array.isArray(returnRecord.order.additionalDetails) ? (returnRecord.order.additionalDetails as any) : undefined,
      tags: returnRecord.order.tags,
      paymentGateway: returnRecord.order.paymentGateway,
      paymentProvider: returnRecord.order.paymentProvider,
      paymentMethod: returnRecord.order.paymentMethod,
    });
    const resolvedInstrument =
      refundResult.paymentInstrument || returnRecord.order.paymentInstrument || orderExtracted.paymentInstrument || null;
    const resolvedRefundRrn = refundResult.refundRrn || returnRecord.order.refundRrn || orderExtracted.refundRrn || null;
    const resolvedRefundArn = refundResult.refundArn || returnRecord.order.refundArn || orderExtracted.refundArn || null;
    const resolvedRefundSource = refundResult.moneyMoved
      ? refundResult.refundSource ||
        formatRefundSource({
          paymentInstrument: resolvedInstrument,
          paymentProvider: returnRecord.order.paymentProvider || orderExtracted.paymentProvider,
          paymentGateway: returnRecord.order.paymentGateway,
        }) ||
        returnRecord.order.refundSource ||
        null
      : null;
    const resolvedRefundStage = refundResult.moneyMoved
      ? pickHigherRefundStage(
          returnRecord.order.refundGatewayStatus,
          refundResult.refundGatewayStatus || (resolvedRefundRrn || resolvedRefundArn ? 'CREDITED' : 'INITIATED')
        )
      : null;
    const processedAt = new Date();

    try {
      await prisma.return.update({
        where: { id: returnId },
        data: {
          returnStatus: 'REFUNDED',
          refundStatus: 'PROCESSED',
          refundAmount,
          shopifyRefundId: refundResult.refundId,
          ...(refundResult.refundTransactionId ? { refundTransactionId: refundResult.refundTransactionId } : {}),
          ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
          ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
          ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
          ...(resolvedRefundStage ? { refundGatewayStatus: resolvedRefundStage } : {}),
          refundProcessedAt: processedAt,
          ...(resolvedRefundStage === 'CREDITED' ? { refundCreditedAt: processedAt } : {}),
          errorMessage: refundResult.moneyMoved ? null : NO_ONLINE_PAYMENT_NOTE,
          order: {
            update: {
              status: isPartialReturn ? (returnRecord.order.deliveredAt ? 'DELIVERED' : 'RETURN_RECEIVED') : 'REFUNDED',
              financialStatus: isPartialReturn ? 'partially_refunded' : 'refunded',
              ...(resolvedInstrument ? { paymentInstrument: resolvedInstrument } : {}),
              ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
              ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
              ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
              ...(resolvedRefundStage ? { refundGatewayStatus: resolvedRefundStage } : {}),
              ...(resolvedRefundRrn || resolvedRefundArn ? { refundReferenceUpdatedAt: processedAt } : {}),
            },
          },
        },
      });

      await prisma.syncLog.create({
        data: {
          orderId: returnRecord.orderId,
          syncType: 'REFUND_PROCESS',
          status: 'SUCCESS',
          message: refundResult.moneyMoved
            ? `Refund of Rs. ${refundAmount} processed on Shopify. Refund ID: ${refundResult.refundId}${resolvedRefundRrn ? ` | RRN: ${resolvedRefundRrn}` : ''}${resolvedRefundArn ? ` | ARN: ${resolvedRefundArn}` : ''}${resolvedRefundSource ? ` | Source: ${resolvedRefundSource}` : ''}`
            : `Return refund recorded on Shopify (Refund ID: ${refundResult.refundId}) with no money moved. ${NO_ONLINE_PAYMENT_NOTE}`,
        },
      });
    } catch (dbErr: any) {
      logger.error('Refund succeeded on Shopify but the return row was not updated', {
        returnId,
        refundId: refundResult.refundId,
        error: dbErr.message,
      });
    }

    try {
      await recordAccountTrailEvent({
        orderId: returnRecord.orderId,
        returnId,
        eventType: 'REFUND_AUTOMATIC',
        actorType: actor?.uid ? 'USER' : 'SYSTEM',
        actor: actor || { name: 'OMS automation', role: 'SYSTEM' },
        source: 'RETURN_QC',
        status: refundResult.moneyMoved ? 'COMPLETED' : 'NO_MONEY_MOVED',
        amount: refundResult.moneyMoved ? refundAmount : 0,
        currency: returnRecord.order.currency || 'INR',
        refundMode: refundResult.moneyMoved ? 'ORIGINAL_PAYMENT_METHOD' : null,
        accountUsed: refundResult.moneyMoved
          ? resolvedRefundSource || returnRecord.order.paymentProvider || returnRecord.order.paymentGateway || 'Shopify original payment method'
          : null,
        externalReference: refundResult.refundId,
        note: refundResult.moneyMoved ? 'Automatically refunded after warehouse QC.' : NO_ONLINE_PAYMENT_NOTE,
        metadata: {
          moneyMoved: refundResult.moneyMoved,
          alreadyRefunded: refundResult.alreadyRefunded,
          qcStatus: returnRecord.qcStatus,
          ...(refundResult.refundTransactionId ? { refundTransactionId: refundResult.refundTransactionId } : {}),
          ...(resolvedRefundRrn ? { refundRrn: resolvedRefundRrn } : {}),
          ...(resolvedRefundArn ? { refundArn: resolvedRefundArn } : {}),
          ...(resolvedRefundSource ? { refundSource: resolvedRefundSource } : {}),
        },
      });
    } catch (auditError: any) {
      logger.error('Refund succeeded but account-trail event could not be written', {
        returnId,
        refundId: refundResult.refundId,
        error: auditError.message,
      });
    }

    // Append refund details note on Shopify and OMS
    const itemNames = returnRecord.items.map((i: any) => `${i.orderItem?.title || 'Item'} (x${i.quantity})`).join(', ');
    const refundNote = `[Refund Processed - ${new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' }).format(processedAt)}] ${isPartialReturn ? 'Partial return' : 'Return'} auto-refunded ₹${refundAmount.toFixed(2)} (Shopify Refund ID: ${refundResult.refundId}${resolvedRefundRrn ? ` | RRN: ${resolvedRefundRrn}` : ''}${resolvedRefundArn ? ` | ARN: ${resolvedRefundArn}` : ''}${resolvedRefundSource ? ` | Source: ${resolvedRefundSource}` : ''}) | Items: ${itemNames} | AWB: ${returnRecord.returnWaybillNumber || 'N/A'}`;
    Promise.resolve(shopifyService.appendOrderNote(returnRecord.order.shopifyOrderId, refundNote)).catch((e) =>
      logger.warn('Failed to append Shopify order note for return refund', { error: e.message })
    );
    Promise.resolve(prisma.order.update({ where: { id: returnRecord.orderId }, data: { shopifyNote: refundNote } })).catch(() => undefined);

    // Notify Ekta on WhatsApp
    Promise.resolve(
      whatsappGatewayService.notifyEktaPrepaidReturnRefund({
        order: returnRecord.order,
        returnRecord: {
          ...returnRecord,
          shopifyRefundId: refundResult.refundId,
          refundRrn: resolvedRefundRrn,
          refundArn: resolvedRefundArn,
          refundSource: resolvedRefundSource,
        },
        refundAmount,
        shopifyRefundId: refundResult.refundId,
        refundRrn: resolvedRefundRrn,
        refundArn: resolvedRefundArn,
        refundSource: resolvedRefundSource,
        isPartialReturn,
      })
    ).catch((waErr) =>
      logger.warn('Failed to dispatch Ekta WhatsApp notification for prepaid return refund', { error: waErr.message })
    );

    // Tell the customer only when money actually went back to them.
    let emailDispatched = false;
    let emailResult: any = null;
    if (refundResult.moneyMoved) {
      const updatedReturnSnapshot = {
        ...returnRecord,
        shopifyRefundId: refundResult.refundId,
        refundRrn: resolvedRefundRrn,
        refundArn: resolvedRefundArn,
        refundSource: resolvedRefundSource,
        refundGatewayStatus: resolvedRefundStage,
        refundProcessedAt: processedAt,
      };
      const notifyRes = await notificationEngine.notifyRefundProcessed(
        returnRecord.order,
        refundAmount,
        updatedReturnSnapshot,
        {
          shopifyRefundId: refundResult.refundId,
          refundRrn: resolvedRefundRrn,
          refundArn: resolvedRefundArn,
          refundSource: resolvedRefundSource,
          refundGatewayStatus: resolvedRefundStage,
          refundProcessedAt: processedAt,
          refundContext: 'RETURN',
          qcStatus: returnRecord.qcStatus,
          qcRemark: returnRecord.qcRemark,
        }
      );
      emailDispatched = notifyRes?.emailDispatched ?? false;
      emailResult = notifyRes?.emailResult ?? null;
    }

    logger.info('Refund processed successfully', {
      returnId,
      refundAmount,
      moneyMoved: refundResult.moneyMoved,
      shopifyRefundId: refundResult.refundId,
      refundRrn: resolvedRefundRrn,
      refundArn: resolvedRefundArn,
      refundSource: resolvedRefundSource,
    });

    return {
      success: true,
      refundAmount,
      shopifyRefundId: refundResult.refundId,
      moneyMoved: refundResult.moneyMoved,
      refundRrn: resolvedRefundRrn,
      refundArn: resolvedRefundArn,
      refundSource: resolvedRefundSource,
      emailDispatched,
      emailResult,
    };
  }

  /**
   * Owner decision for a return received with an issue (PARTIAL/REJECTED QC):
   * full refund, partial refund (amount), hold, or reject. Records reason and
   * photos, audits it, and tells the customer. Refunds go through processRefund
   * (prepaid) or the manual COD payout, so the refund guardrail applies.
   */
  async decideReturnIssue(
    returnId: number,
    input: {
      decision: string;
      reason: string;
      note?: string;
      amount?: number;
      photos?: Array<NonNullable<ManualRefundInput['evidence']>>;
    },
    actor?: AccountTrailActor | null
  ): Promise<{ decision: string; refund: Awaited<ReturnType<ReturnService['processRefund']>> | null; codPayoutDue: boolean }> {
    const decision = String(input.decision || '').toUpperCase();
    if (!['FULL_REFUND', 'PARTIAL_REFUND', 'HOLD', 'REJECT'].includes(decision)) {
      throw new Error('Choose Full refund, Partial refund, Hold refund or Reject return.');
    }
    const reason = (input.reason || '').trim().slice(0, 500);
    if (!reason) throw new Error('Enter the reason the customer will see.');
    if (!actor?.uid) throw new Error('An authenticated user is required to decide a return.');

    const record = await prisma.return.findUnique({ where: { id: returnId }, include: { order: true, items: true } });
    if (!record) throw new Error(`Return not found: ${returnId}`);
    if (record.qcStatus !== 'PARTIAL' && record.qcStatus !== 'REJECTED') {
      throw new Error('Only a return received with an issue needs an owner decision.');
    }
    if (record.issueDecision && record.issueDecision !== 'HOLD') {
      throw new Error(`This return was already decided: ${record.issueDecision.replace('_', ' ').toLowerCase()}.`);
    }
    if (record.refundStatus === 'PROCESSED') {
      throw new Error(alreadyRefundedMessage({ at: record.refundProcessedAt, ref: record.shopifyRefundId || record.refundRrn }));
    }
    if (record.refundStatus === 'PENDING') throw new Error('A refund for this return is already in progress.');
    // A decision is final, so refuse here the one that could never be priced.
    if (decision === 'FULL_REFUND' && record.items?.length === 0) {
      throw new Error('No returned piece is recorded on this return. Choose Partial refund and enter the amount.');
    }
    const refunding = decision === 'FULL_REFUND' || decision === 'PARTIAL_REFUND';
    if (refunding && record.isExchange) throw new Error('Exchange returns get the replacement item, not a refund.');

    let amount: number | null = null;
    if (decision === 'PARTIAL_REFUND') {
      amount = Math.round(Number(input.amount) * 100) / 100;
      const cap = record.refundAmount || record.order.totalAmount;
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter the partial refund amount.');
      if (amount > cap) throw new Error(`Partial refund cannot be more than Rs. ${cap.toFixed(2)}.`);
    }

    const photos = input.photos || [];
    if (photos.length > 3) throw new Error('Attach up to 3 photos.');
    const decoded = photos.map((photo) => ({ photo, ...decodeEvidence(photo) })); // validate all before uploading any
    const photoPaths: string[] = [];
    for (const { photo, buffer, extension } of decoded) {
      const uploaded = await firebaseService.uploadPrivateBuffer(
        `orders/${record.orderId}/return-issue-${returnId}-${randomUUID()}.${extension}`,
        buffer,
        photo.contentType
      );
      photoPaths.push(uploaded.path);
    }

    const isCod = record.order.paymentMethod === 'COD' || /cash/i.test(record.order.paymentGateway || '');
    const priorPhotos = Array.isArray(record.issuePhotoPaths) ? (record.issuePhotoPaths as string[]) : [];
    // Compare-and-set on the decision we read: a second owner submitting at
    // the same time gets an error instead of silently replacing this one.
    const saved = await prisma.return.updateMany({
      where: { id: returnId, issueDecision: record.issueDecision, refundStatus: { notIn: ['PROCESSED', 'PENDING'] } },
      data: {
        issueDecision: decision,
        issueReason: reason,
        issueDecisionAt: new Date(),
        issuePhotoPaths: [...priorPhotos, ...photoPaths],
        ...(amount !== null ? { refundAmount: amount } : {}),
        ...(decision === 'REJECT' ? { returnStatus: 'QC_REJECTED', refundStatus: 'NONE' } : {}),
        ...(refunding && isCod
          ? { returnStatus: 'REFUND_PENDING', errorMessage: 'Owner approved a manual COD refund. Record the payout with proof.' }
          : {}),
      },
    });
    if (!saved.count) throw new Error('This return was just decided or refunded by someone else. Reload the page.');

    await recordAccountTrailEvent({
      orderId: record.orderId,
      returnId,
      eventType: 'RETURN_ISSUE_DECISION',
      actorType: 'USER',
      actor,
      source: 'OMS_UI',
      status: 'COMPLETED',
      amount,
      note: [reason, input.note?.trim()].filter(Boolean).join(' | ').slice(0, 1000),
      evidenceStoragePath: photoPaths[0] || null,
      evidenceFileName: decoded[0]?.fileName || null,
      evidenceContentType: decoded[0]?.photo.contentType || null,
      metadata: { decision, qcStatus: record.qcStatus, qcRemark: record.qcRemark, photos: photoPaths },
    }).catch((err: any) => logger.error('Return decision audit event not written', { returnId, error: err.message }));

    // Prepaid refunds email the customer themselves (refund receipt); other
    // decisions get a decision notice.
    const refund = refunding && !isCod ? await this.processRefund(returnId, true, actor) : null;
    if (refunding && isCod) {
      await requestCodRefundDetails(returnId).catch((err) => logger.warn('COD refund details request failed', { returnId, error: err.message }));
    }
    if (!refund) {
      await Promise.resolve(notificationEngine.notifyReturnIssueDecision(record.order, decision as any, reason, amount)).catch((err: any) =>
        logger.warn('Return decision notification failed', { returnId, error: err.message })
      );
    }
    return { decision, refund, codPayoutDue: refunding && isCod };
  }

  /**
   * Get all returns with optional status filter.
   */
  async getReturns(status?: string): Promise<any[]> {
    const rows = await prisma.return.findMany({
      where: status ? { returnStatus: status as any } : undefined,
      include: {
        order: {
          select: {
            id: true,
            shopifyOrderId: true,
            shopifyOrderName: true,
            customerName: true,
            customerPhone: true,
            customerEmail: true,
            totalAmount: true,
            paymentMethod: true,
            paymentGateway: true,
            paymentProvider: true,
            paymentAggregator: true,
            paymentInstrument: true,
            refundRrn: true,
            refundArn: true,
            refundSource: true,
            refundGatewayStatus: true,
            additionalDetails: true,
            tags: true,
            financialStatus: true,
            status: true,
            items: true,
          },
        },
        items: { include: { orderItem: true } },
        refundDetails: { select: { method: true, masked: true, purgedAt: true, updatedAt: true } },
        payouts: {
          select: { transferId: true, status: true, amount: true, masked: true, utr: true, error: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const now = new Date();
    const slaHours = config.tracking.returnPickupSlaHours;
    // Fallback enrichment so historical returns immediately surface RRN/ARN/Source even before backfill
    return rows.map((row: any) => {
      const ord = row.order;
      if (!ord) return row;
      const extracted = extractRefundDetailsFromShopify({
        noteAttributes: Array.isArray(ord.additionalDetails) ? ord.additionalDetails : undefined,
        tags: ord.tags,
        paymentGateway: ord.paymentGateway,
        paymentProvider: ord.paymentProvider,
        paymentMethod: ord.paymentMethod,
      });
      return {
        ...row,
        pickupAction: pickupActionState(row, now, slaHours),
        portalLink: row.isExchange ? returnPortalLink(row.id) : (orderPortalLink(row.orderId) || returnPortalLink(row.id)),
        refundRrn: row.refundRrn || ord.refundRrn || extracted.refundRrn || null,
        refundArn: row.refundArn || ord.refundArn || extracted.refundArn || null,
        refundSource: row.refundSource || ord.refundSource || extracted.refundSource || null,
        refundGatewayStatus: row.refundGatewayStatus || ord.refundGatewayStatus || extracted.refundGatewayStatus || null,
      };
    });
  }

  /**
   * Retry failed refunds.
   */
  async retryFailedRefunds(): Promise<number> {
    // A claim (PENDING) left behind by a process that died mid-refund (a
    // deploy restart) is retried too. The idempotency key makes that retry
    // adopt the refund if Shopify already made it.
    // COD returns stay PENDING on purpose while they wait for a payout.
    await prisma.return.updateMany({
      where: {
        refundStatus: 'PENDING',
        updatedAt: { lt: new Date(Date.now() - STALE_REFUND_CLAIM_MS) },
        order: NOT_COD_ORDER,
      },
      data: { refundStatus: 'FAILED', errorMessage: 'Refund attempt was interrupted; retrying.' },
    });

    // Only returns that passed QC, and only up to the attempt cap. The QC
    // result stored on the return decides full vs partial, so a PARTIAL
    // return is never retried as a full refund.
    const failedReturns = await prisma.return.findMany({
      where: {
        refundStatus: 'FAILED',
        OR: [{ qcStatus: 'APPROVED' }, { issueDecision: { in: ['FULL_REFUND', 'PARTIAL_REFUND'] } }],
        refundAttempts: { lt: REFUND_MAX_ATTEMPTS },
        isExchange: false,
        order: NOT_COD_ORDER,
      },
      select: { id: true },
      take: 50,
    });

    let retriedCount = 0;
    for (const ret of failedReturns) {
      try {
        const result = await this.processRefund(ret.id);
        if (result.success) retriedCount++;
      } catch (error: any) {
        logger.error('Retry refund failed', { returnId: ret.id, error: error.message });
      }
    }

    return retriedCount;
  }
}

export default new ReturnService();
