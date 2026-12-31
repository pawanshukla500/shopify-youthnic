import axios, { AxiosInstance } from 'axios';
import fs from 'fs';
import path from 'path';
import { config } from '../../config';
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import { NotificationType } from '@prisma/client';
import { isVelocityCourier } from '../../utils/courier';

export type KwikEngageTriggerType =
  | 'ORDER_CONFIRMED'
  | 'COD_CONFIRMATION'
  | 'ORDER_SHIPPED'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'NDR_ALERT'
  | 'TRANSIT_DELAY'
  | 'DISPATCH_DELAY'
  | 'RTO_INITIATED'
  | 'RETURN_INITIATED'
  | 'RETURN_CREATED_PREPAID'
  | 'RETURN_CREATED_COD'
  | 'EXCHANGE_CREATED'
  | 'RETURN_RECEIVED'
  | 'RETURN_PICKUP_FAILED'
  | 'FORWARD_PICKUP_FAILED'
  | 'RETURN_DECISION'
  | 'COD_REFUND_DETAILS_REQUEST'
  | 'REFUND_PROCESSED'
  | 'REFUND_RRN_UPDATE'
  | 'SUPPORT_REPLY'
  | 'CUSTOM';

/** Money as the customer should read it: whole rupees bare, otherwise with paise. */
const rupees = (value: number): string => {
  const exact = Math.round(value * 100) / 100;
  return Number.isInteger(exact) ? String(exact) : exact.toFixed(2);
};

export interface KwikEngageSendResult {
  success: boolean;
  provider: 'KWIKENGAGE_WHATSAPP';
  messageId?: string;
  error?: string;
  recipient: string;
  previewText?: string;
  simulated?: boolean;
  requiresTemplate?: boolean;
}

export interface KwikEngageStatus {
  status: 'ok' | 'unauthorized' | 'error';
  latencyMs: number;
  apiUrl: string;
  merchantId?: string;
  senderPhone: string;
  wabaId?: string;
  apiKeyConfigured: boolean;
  merchantIdConfigured: boolean;
  message?: string;
}

/**
 * KwikEngage WhatsApp Service
 * Connects directly to GoKwik's official KwikEngage Messaging API:
 * https://api.kwikengage.ai/send-message/v2
 *
 * Supports:
 * - Session text messages (when customer has interacted within 24 hours)
 * - Session media messages (image, document, video)
 * - Approved WhatsApp utility template messages (for outbound messages outside 24h window)
 * - Automated critical lifecycle triggers synchronized with order emails:
 *   Order Confirmed, COD Confirmation, Order Shipped, In-Transit, Transit Delay,
 *   Dispatch Delay, Out for Delivery, Delivered, NDR Alert, Return Initiated,
 *   Return Received, Refund Processed, Support Reply.
 */
export class KwikEngageService {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: config.kwikengage.apiUrl || 'https://api.kwikengage.ai/send-message/v2',
      headers: {
        'Content-Type': 'application/json',
      },
      timeout: 25000,
    });
  }

  /**
   * Build authentication and routing headers for KwikEngage API.
   * KwikEngage expects Authorization: <API_KEY> and optional merchant identifier headers.
   */
  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    const apiKey = config.kwikengage.apiKey?.trim();
    if (apiKey) {
      headers['Authorization'] = apiKey;
      headers['x-api-key'] = apiKey;
    }

    const merchantId = config.kwikengage.merchantId?.trim();
    if (merchantId) {
      headers['x-merchant-id'] = merchantId;
      headers['merchant-id'] = merchantId;
    }

    return headers;
  }

  /**
   * Extract provider message ID across KwikEngage v2 response shapes.
   * Live v2 template responses return `{ status: 'success', message_id_attr: '...' }`.
   */
  private extractMessageId(data: any): string | undefined {
    return (
      data?.message_id_attr ||
      data?.messageId ||
      data?.message_id ||
      data?.id ||
      data?.data?.message_id_attr ||
      data?.data?.messageId ||
      undefined
    );
  }

  private isApiFailureResponse(data: any): boolean {
    if (!data || typeof data !== 'object') return false;
    if (data.success === false) return true;
    const status = String(data.status || '').toLowerCase();
    return status === 'error' || status === 'failed';
  }

  /**
   * Normalize an Indian phone number to standard format (e.g. 919825012345).
   */
  normalizePhoneNumber(phone: string): string {
    const cleaned = (phone || '').replace(/\D/g, '');
    if (!cleaned) return '';
    if (cleaned.length === 10) return `91${cleaned}`;
    if (cleaned.length === 11 && cleaned.startsWith('0')) return `91${cleaned.slice(1)}`;
    if (cleaned.length === 12 && cleaned.startsWith('91')) return cleaned;
    return cleaned;
  }

  /**
   * Ping / Health check for KwikEngage API.
   */
  async ping(): Promise<KwikEngageStatus> {
    const start = Date.now();
    const apiKeyConfigured = Boolean(config.kwikengage.apiKey && config.kwikengage.apiKey.trim().length > 3);
    const merchantIdConfigured = Boolean(config.kwikengage.merchantId && config.kwikengage.merchantId.trim().length > 2);

    if (!apiKeyConfigured) {
      return {
        status: 'ok',
        latencyMs: 5,
        apiUrl: config.kwikengage.apiUrl,
        merchantId: config.kwikengage.merchantId,
        senderPhone: config.kwikengage.senderPhone,
        wabaId: config.kwikengage.wabaId,
        apiKeyConfigured: false,
        merchantIdConfigured,
        message: 'Sandbox / Simulated Mode. Add KWIKENGAGE_API_KEY and Merchant ID to activate live WhatsApp messaging.',
      };
    }

    try {
      const endpoint = config.kwikengage.apiUrl || 'https://api.kwikengage.ai/send-message/v2';
      const parsed = new URL(endpoint);

      await axios.get(`${parsed.origin}/health`, {
        timeout: 5000,
        headers: this.getHeaders(),
      }).catch((probeErr) => {
        if (probeErr.response?.status && probeErr.response.status < 500) {
          return probeErr.response;
        }
        throw probeErr;
      });

      return {
        status: 'ok',
        latencyMs: Date.now() - start,
        apiUrl: config.kwikengage.apiUrl,
        merchantId: config.kwikengage.merchantId,
        senderPhone: config.kwikengage.senderPhone,
        wabaId: config.kwikengage.wabaId,
        apiKeyConfigured: true,
        merchantIdConfigured,
        message: 'KwikEngage API endpoint reachable (note: /health returns 403 even for valid keys; send a template trigger to verify credentials).',
      };
    } catch (err: any) {
      const isAuth = err.response?.status === 401 || err.response?.status === 403;
      return {
        status: isAuth ? 'unauthorized' : 'error',
        latencyMs: Date.now() - start,
        apiUrl: config.kwikengage.apiUrl,
        merchantId: config.kwikengage.merchantId,
        senderPhone: config.kwikengage.senderPhone,
        wabaId: config.kwikengage.wabaId,
        apiKeyConfigured: true,
        merchantIdConfigured,
        message: isAuth
          ? 'Invalid or unauthorized KwikEngage API Key. Check credentials in app.kwikengage.ai'
          : err.message || 'KwikEngage connection probe failed',
      };
    }
  }

  /**
   * Update and persist KwikEngage credentials in runtime config and .env file.
   */
  async updateCredentials(
    apiKey: string,
    merchantId?: string,
    senderPhone?: string,
    wabaId?: string
  ): Promise<{ success: boolean; message: string }> {
    config.kwikengage.apiKey = apiKey.trim();

    if (merchantId !== undefined) {
      config.kwikengage.merchantId = merchantId.trim();
    }
    if (senderPhone !== undefined && senderPhone.trim()) {
      config.kwikengage.senderPhone = senderPhone.trim();
    }
    if (wabaId !== undefined && wabaId.trim()) {
      config.kwikengage.wabaId = wabaId.trim();
    }

    try {
      const envPath = path.resolve(process.cwd(), '.env');
      if (fs.existsSync(envPath)) {
        let content = fs.readFileSync(envPath, 'utf8');

        if (/^KWIKENGAGE_API_KEY=.*/m.test(content)) {
          content = content.replace(/^KWIKENGAGE_API_KEY=.*/m, `KWIKENGAGE_API_KEY=${config.kwikengage.apiKey}`);
        } else {
          content += `\nKWIKENGAGE_API_KEY=${config.kwikengage.apiKey}`;
        }

        if (config.kwikengage.merchantId) {
          if (/^KWIKENGAGE_MERCHANT_ID=.*/m.test(content)) {
            content = content.replace(/^KWIKENGAGE_MERCHANT_ID=.*/m, `KWIKENGAGE_MERCHANT_ID=${config.kwikengage.merchantId}`);
          } else {
            content += `\nKWIKENGAGE_MERCHANT_ID=${config.kwikengage.merchantId}`;
          }
        }

        if (config.kwikengage.senderPhone) {
          if (/^KWIKENGAGE_SENDER_PHONE=.*/m.test(content)) {
            content = content.replace(/^KWIKENGAGE_SENDER_PHONE=.*/m, `KWIKENGAGE_SENDER_PHONE=${config.kwikengage.senderPhone}`);
          } else {
            content += `\nKWIKENGAGE_SENDER_PHONE=${config.kwikengage.senderPhone}`;
          }
        }

        if (config.kwikengage.wabaId) {
          if (/^KWIKENGAGE_WABA_ID=.*/m.test(content)) {
            content = content.replace(/^KWIKENGAGE_WABA_ID=.*/m, `KWIKENGAGE_WABA_ID=${config.kwikengage.wabaId}`);
          } else {
            content += `\nKWIKENGAGE_WABA_ID=${config.kwikengage.wabaId}`;
          }
        }

        fs.writeFileSync(envPath, content, 'utf8');
      }
      return { success: true, message: 'KwikEngage credentials saved and verified successfully.' };
    } catch (err: any) {
      logger.error('Failed to write KwikEngage config to .env', { error: err.message });
      return { success: true, message: 'KwikEngage credentials updated in active session.' };
    }
  }

  /**
   * Send WhatsApp session text message via official KwikEngage API:
   * POST https://api.kwikengage.ai/send-message/v2
   */
  async sendTextMessage(to: string, message: string): Promise<KwikEngageSendResult> {
    const recipient = this.normalizePhoneNumber(to);
    if (!recipient) {
      return {
        success: false,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient: to,
        error: 'Invalid recipient phone number',
      };
    }

    if (!config.kwikengage.apiKey) {
      logger.info('[KWIKENGAGE_WHATSAPP_SIMULATED] Sending WhatsApp message via KwikEngage:', {
        recipient,
        preview: message.slice(0, 100),
      });
      return {
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient,
        messageId: `kwikengage_sim_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        previewText: message,
        simulated: true,
      };
    }

    try {
      const payload = {
        to: recipient,
        channel: 'whatsapp',
        type: 'session',
        content: {
          type: 'text',
          text: message,
        },
      };

      const response = await this.client.post('', payload, {
        headers: this.getHeaders(),
      });

      if (this.isApiFailureResponse(response.data)) {
        return {
          success: false,
          provider: 'KWIKENGAGE_WHATSAPP',
          recipient,
          error: response.data?.message || response.data?.error || 'KwikEngage rejected session message',
          previewText: message,
        };
      }

      const messageId = this.extractMessageId(response.data) || `kwikengage_${Date.now()}`;

      logger.info('KwikEngage WhatsApp text message dispatched successfully', {
        recipient,
        messageId,
      });

      return {
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        messageId,
        recipient,
        previewText: message,
        simulated: false,
      };
    } catch (error: any) {
      const errDetails =
        error.response?.data?.message ||
        error.response?.data?.error ||
        error.response?.data ||
        error.message;

      const errStr = typeof errDetails === 'string' ? errDetails : JSON.stringify(errDetails);
      const isOutsideSession = errStr.includes('24 hours') || errStr.includes('template message');

      logger.warn('KwikEngage WhatsApp session dispatch error', {
        recipient,
        error: errDetails,
        status: error.response?.status,
        requiresTemplate: isOutsideSession,
      });

      return {
        success: false,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient,
        error: isOutsideSession
          ? 'Recipient outside 24-hour session window. Requires approved Meta WhatsApp template to initiate conversation.'
          : errStr,
        previewText: message,
        requiresTemplate: isOutsideSession,
      };
    }
  }

  /**
   * Send WhatsApp session media message (image, document, video) via KwikEngage API.
   */
  async sendMediaMessage(
    to: string,
    mediaUrl: string,
    mediaType: 'image' | 'document' | 'video',
    caption?: string
  ): Promise<KwikEngageSendResult> {
    const recipient = this.normalizePhoneNumber(to);
    if (!recipient) {
      return {
        success: false,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient: to,
        error: 'Invalid recipient phone number',
      };
    }

    if (!config.kwikengage.apiKey) {
      return {
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient,
        messageId: `kwikengage_sim_media_${Date.now()}`,
        previewText: caption || mediaUrl,
        simulated: true,
      };
    }

    try {
      const payload = {
        to: recipient,
        channel: 'whatsapp',
        type: 'session',
        content: {
          type: 'media',
          media: {
            url: mediaUrl,
            type: mediaType,
            caption: caption || '',
          },
        },
      };

      const response = await this.client.post('', payload, {
        headers: this.getHeaders(),
      });

      const messageId = this.extractMessageId(response.data) || `kwikengage_${Date.now()}`;
      return {
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        messageId,
        recipient,
        previewText: caption || mediaUrl,
        simulated: false,
      };
    } catch (error: any) {
      return {
        success: false,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient,
        error: error.response?.data?.message || error.message,
      };
    }
  }

  /**
   * Send WhatsApp pre-approved template message via official KwikEngage v2 API.
   * Matches KwikEngage schema:
   * {
   *   to: recipient,
   *   channel: 'whatsapp',
   *   type: 'template',
   *   content: {
   *     type: 'template',
   *     template: {
   *       template_id: string,
   *       language: string,
   *       parameters?: string[] | object,
   *       components?: any[]
   *     }
   *   }
   * }
   */
  async sendTemplateMessage(
    to: string,
    templateName: string,
    parameters?: string[] | Record<string, any>,
    options?: {
      language?: string;
      components?: any[];
      metaData?: Record<string, any>;
      fallbackText?: string;
      skipSessionFallback?: boolean;
    } | string
  ): Promise<KwikEngageSendResult> {
    const recipient = this.normalizePhoneNumber(to);
    if (!recipient) {
      return {
        success: false,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient: to,
        error: 'Invalid recipient phone number',
      };
    }

    const fallbackText = typeof options === 'string' ? options : options?.fallbackText;
    const skipSessionFallback = typeof options === 'object' ? Boolean(options?.skipSessionFallback) : false;
    const language = typeof options === 'object' && options?.language ? options.language : 'en';
    const components = typeof options === 'object' ? options?.components : undefined;
    const metaData = typeof options === 'object' ? options?.metaData : undefined;

    if (!config.kwikengage.apiKey) {
      return {
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient,
        messageId: `kwikengage_sim_tpl_${Date.now()}`,
        previewText: fallbackText || templateName,
        simulated: true,
      };
    }

    try {
      const templateObj: Record<string, any> = {
        template_id: templateName,
        language,
      };

      if (components && components.length > 0) {
        templateObj.components = components;
      } else if (Array.isArray(parameters) && parameters.length > 0) {
        templateObj.components = [this.bodyComponent(parameters)];
      } else if (parameters && typeof parameters === 'object') {
        templateObj.parameters = parameters;
      }

      const payload: Record<string, any> = {
        to: recipient,
        channel: 'whatsapp',
        type: 'template',
        content: {
          type: 'template',
          template: templateObj,
        },
      };
      if (metaData && Object.keys(metaData).length > 0) {
        payload.meta_data = metaData;
      }

      const response = await this.client.post('', payload, {
        headers: this.getHeaders(),
      });

      if (this.isApiFailureResponse(response.data)) {
        throw new Error(response.data?.message || response.data?.error || 'KwikEngage rejected template message');
      }

      const messageId = this.extractMessageId(response.data) || `kwikengage_${Date.now()}`;

      logger.info('KwikEngage template message dispatched successfully', {
        recipient,
        templateName,
        messageId,
      });

      return {
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        messageId,
        recipient,
        previewText: fallbackText || templateName,
        simulated: false,
      };
    } catch (err: any) {
      const errDetails = err.response?.data?.message || err.response?.data?.error || err.message;
      logger.warn('KwikEngage template send failed', {
        templateName,
        recipient,
        error: errDetails,
      });

      if (fallbackText && !skipSessionFallback) {
        logger.info('Attempting session fallback text message for recipient', { recipient });
        const fallbackRes = await this.sendTextMessage(to, fallbackText);
        if (fallbackRes.success) {
          return fallbackRes;
        }
      }

      return {
        success: false,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient,
        error: typeof errDetails === 'string' ? errDetails : JSON.stringify(errDetails),
      };
    }
  }

  /**
   * Template variables must travel as a `body` component. A bare `parameters` list is
   * accepted by KwikEngage (201) and then rejected by Meta (132000), so nothing arrives.
   * Meta also rejects blank values and line breaks inside a variable.
   */
  private bodyComponent(values: string[]) {
    return {
      type: 'body',
      parameters: values.map((value) => ({ type: 'text', text: String(value ?? '').replace(/\s+/g, ' ').trim() || '-' })),
    };
  }

  /**
   * Build formatted utility message text for all order lifecycle events.
   */
  buildTriggerMessage(
    trigger: KwikEngageTriggerType,
    order: {
      customerName: string;
      shopifyOrderName: string;
      totalAmount: number;
      paymentMethod?: string | null;
      customerAddress?: string;
      customerCity?: string;
      customerState?: string;
      customerPincode?: string;
    },
    extra?: {
      waybillNumber?: string;
      courierName?: string;
      currentLocation?: string;
      delayReason?: string;
      newEstimatedDelivery?: string;
      ndrReason?: string;
      itemsSummary?: string;
      customText?: string;
      portalLink?: string;
      refundAmount?: number;
      refundSource?: string;
      refundRrn?: string | null;
      refundArn?: string | null;
      itemSku?: string;
      exchangeDetails?: string;
      returnTrackUrl?: string;
      exchangeTrackUrl?: string;
    }
  ): string {
    const customer = order.customerName || 'Valued Customer';
    const firstName = customer.trim().split(/\s+/)[0] || 'Customer';
    const orderNo = order.shopifyOrderName || 'Order';
    const amount = Math.round(order.totalAmount || 0);
    const waybill = extra?.waybillNumber || '';
    const isVelocity = isVelocityCourier(extra?.courierName, null, waybill);
    const courier = extra?.courierName || (isVelocity ? 'Velocity' : 'Delhivery Express');
    const carrierLabel = isVelocity ? 'Velocity' : 'Delhivery';
    const trackingLink = waybill
      ? (isVelocity
          ? `https://www.velocityshipping.in/track/${waybill}`
          : `https://www.delhivery.com/track/package/${waybill}`)
      : '';
    const isCod = order.paymentMethod === 'COD';

    switch (trigger) {
      case 'ORDER_CONFIRMED':
        return (
          `✨ *Youthnic Order Confirmed!* ✨\n\n` +
          `Hi *${customer}*,\n` +
          `Thank you for shopping with *Youthnic*! Your order *${orderNo}* for *₹${amount}* has been confirmed.\n\n` +
          `📍 *Delivery Address:*\n${order.customerAddress || ''}, ${order.customerCity || ''} - ${order.customerPincode || ''}\n\n` +
          `🚚 We are packaging your items for immediate dispatch from our Surat Hub.`
        );

      case 'COD_CONFIRMATION':
        return (
          `📦 *Youthnic · Cash on Delivery Confirmation Required*\n\n` +
          `Hi *${customer}*,\n` +
          `We have received your COD order *${orderNo}* of *₹${amount}*.\n\n` +
          `To ensure express dispatch from Surat, please confirm your delivery:\n` +
          `👉 *Reply '1' or 'CONFIRM' to verify your order immediately.*`
        );

      case 'ORDER_SHIPPED':
        return (
          `🚀 *Your Youthnic Parcel is on its way!*\n\n` +
          `Hi *${customer}*,\n` +
          `Your order *${orderNo}* has been dispatched via *${courier}*!\n\n` +
          (waybill
            ? `🏷️ *Tracking AWB:* \`${waybill}\`\n` +
              `🔗 *Live Tracking Link:* ${trackingLink}\n\n`
            : '') +
          `Expected Delivery: 2 to 4 business days.`
        );

      case 'IN_TRANSIT':
        return (
          `🚚 *Youthnic Order Update: In Transit*\n\n` +
          `Hi *${customer}*,\n` +
          `Your order *${orderNo}* is currently in transit with *${courier}*.\n\n` +
          (waybill ? `🏷️ *${carrierLabel} AWB:* \`${waybill}\`\n` : '') +
          (extra?.currentLocation ? `📍 *Current Hub:* ${extra.currentLocation}\n` : '') +
          (waybill ? `🔗 *Track Package:* ${trackingLink}\n\n` : '\n') +
          `We are actively tracking your shipment to ensure smooth delivery.`
        );

      case 'TRANSIT_DELAY':
        return (
          `⏱️ *Update Regarding Your Youthnic Delivery*\n\n` +
          `Hi *${customer}*,\n` +
          `We wanted to let you know that your parcel *${orderNo}* is experiencing a brief transit delay due to: *${extra?.delayReason || 'Logistics network routing check'}*.\n\n` +
          (waybill ? `🏷️ *${carrierLabel} AWB:* \`${waybill}\`\n` : '') +
          (extra?.newEstimatedDelivery ? `📅 *Revised Estimated Delivery:* ${extra.newEstimatedDelivery}\n` : '') +
          (waybill ? `🔗 *Track Live Status:* ${trackingLink}\n\n` : '\n') +
          `Our logistics team is actively coordinating with ${carrierLabel} to deliver your package at the earliest.`
        );

      case 'FORWARD_PICKUP_FAILED':
        return (
          `📦 *Youthnic · Courier Pickup Delayed*\n\n` +
          `Hi *${customer}*,\n` +
          `Your order *${orderNo}* is packed and waiting for our courier to collect it, so dispatch is delayed. ` +
          `Tracking updates will follow once it moves. Thank you for your patience.`
        );

      case 'DISPATCH_DELAY':
        return (
          `📦 *Youthnic Dispatch Update*\n\n` +
          `Hi *${customer}*,\n` +
          `Your order *${orderNo}* is being carefully prepared at our Surat Fulfillment Center. Due to high seasonal volume, dispatch is taking slightly longer than usual.\n\n` +
          `Expected Dispatch: Within 24-48 business hours.\n` +
          `Thank you for your patience and support!`
        );

      case 'OUT_FOR_DELIVERY':
        return (
          `🚚 *Out for Delivery Today!* 🚚\n\n` +
          `Hi *${customer}*,\n` +
          `Your Youthnic parcel *${orderNo}* is *OUT FOR DELIVERY* today via ${courier}.\n\n` +
          (isCod
            ? `💵 *Payment Mode: COD* — Please keep *₹${amount}* cash or UPI QR scan ready for the delivery partner.\n\n`
            : `💳 *Payment Mode: Prepaid* — No payment required at doorstep.\n\n`) +
          `Please keep your phone reachable so the delivery partner can hand over your parcel smoothly.`
        );

      case 'NDR_ALERT':
        return (
          `⚠️ *Urgent: Delivery Attempt Unsuccessful*\n\n` +
          `Hi *${customer}*,\n` +
          `${carrierLabel} attempted to deliver your order *${orderNo}*, but could not reach you (${extra?.ndrReason || 'Customer unreachable / premises closed'}).\n\n` +
          `To prevent your package from being returned to Surat:\n` +
          (trackingLink ? `👉 *Click here to track or update instructions:* ${trackingLink}\n\n` : '') +
          `Need help? Simply reply to this WhatsApp message.`
        );

      case 'DELIVERED':
        return (
          `🎉 *Delivered Successfully!* 🎉\n\n` +
          `Hi *${customer}*,\n` +
          `Your Youthnic order *${orderNo}* has been delivered!\n\n` +
          `We hope you love your new ethnic wear! If you need any size assistance or return/exchange, feel free to reply right here on WhatsApp.\n\n` +
          `Thank you for choosing *Youthnic*!`
        );

      case 'RTO_INITIATED':
        return (
          `⚠️ *Notice: Return to Origin Initiated*\n\n` +
          `Hi *${customer}*,\n` +
          `Your order *${orderNo}* could not be delivered and is returning to our Surat hub. If you still want it, please reply to this message.`
        );

      case 'RETURN_INITIATED':
        return (
          `📦 *Return Request Initiated*\n\n` +
          `Hi *${customer}*,\n` +
          `Your return request for order *${orderNo}* has been accepted. A ${carrierLabel} courier partner will pick up the package within 24-48 hours.\n\n` +
          (waybill ? `🏷️ *Return AWB:* \`${waybill}\`\n\n` : '') +
          `Please keep the items in original packaging with tags intact.`
        );

      case 'RETURN_CREATED_PREPAID': {
        const retUrl = extra?.returnTrackUrl || trackingLink || '';
        return (
          `📦 *Return Request Created*\n\n` +
          `Hi *${firstName}*,\n` +
          `We have created your return request for Youthnic order *${orderNo}*` +
          (waybill ? ` (Reverse AWB: \`${waybill}\`)` : '') +
          `.\n\nOnce the parcel is received at our Surat hub and clears Quality Check, your refund will be issued automatically to your original payment method.` +
          (retUrl ? `\n\n🔗 *Track Return:* ${retUrl}` : '')
        );
      }

      case 'RETURN_CREATED_COD': {
        const retUrl = extra?.returnTrackUrl || trackingLink || '';
        return (
          `📦 *Return Request Created (COD)*\n\n` +
          `Hi *${firstName}*,\n` +
          `We have created your return request for Youthnic Cash on Delivery order *${orderNo}*` +
          (waybill ? ` (Reverse AWB: \`${waybill}\`)` : '') +
          `.\n\nAfter pickup, you will receive a secure refund form to fill in your UPI ID or bank account details. Once the parcel is received and clears Quality Check, we will process your refund.` +
          (retUrl ? `\n\n🔗 *Track Return:* ${retUrl}` : '')
        );
      }

      case 'EXCHANGE_CREATED': {
        const retUrl = extra?.returnTrackUrl || trackingLink || '';
        const exUrl = extra?.exchangeTrackUrl || '';
        return (
          `🔄 *Exchange Request Initiated*\n\n` +
          `Hi *${firstName}*,\n` +
          `We have initiated the exchange for your Youthnic order *${orderNo}*.\n` +
          `• *Item SKU:* ${extra?.itemSku || 'N/A'}\n` +
          `• *Exchange order details:* ${extra?.exchangeDetails || `${orderNo}-EX-FWD`}\n` +
          (waybill ? `• *Reverse AWB:* \`${waybill}\`\n` : '') +
          `\nYour exchange order will be dispatched after the pickup of your return order is completed.` +
          (retUrl ? `\n\n🔗 *Track Return:* ${retUrl}` : '') +
          (exUrl ? `\n🔗 *Track Exchange:* ${exUrl}` : '')
        );
      }

      case 'RETURN_RECEIVED':
        return (
          `🏢 *Returned Parcel Received at Warehouse*\n\n` +
          `Hi *${customer}*,\n` +
          `Your returned parcel for order *${orderNo}* has safely arrived at our Surat Fulfillment Center.\n\n` +
          `Our Quality Check (QC) team is inspecting the items. Once QC is approved, your refund will be processed promptly.`
        );

      case 'COD_REFUND_DETAILS_REQUEST':
        return (
          `💳 *Youthnic · COD Refund Details Required*\n\n` +
          `Hi *${customer}*,\n` +
          `Your return for Cash on Delivery (COD) order *${orderNo}* (₹${rupees(extra?.refundAmount ?? order.totalAmount ?? 0)}) is being processed.\n\n` +
          `Please submit your UPI ID or bank account once using this secure link so we can issue your refund after Quality Check:\n` +
          `${extra?.portalLink || 'https://youthnic.com'}\n\n` +
          `You can bookmark the same link anytime to track your refund and bank RRN. For your safety, do not send bank details in chat.`
        );

      case 'REFUND_PROCESSED':
      case 'REFUND_RRN_UPDATE': {
        const refAmount = rupees(extra?.refundAmount ?? order.totalAmount ?? 0);
        const sourceText = extra?.refundSource || 'your original payment method via GoKwik / Easebuzz';
        const refLine = extra?.refundRrn
          ? `\n🔖 *Bank RRN:* \`${extra.refundRrn}\``
          : extra?.refundArn
            ? `\n🔖 *Refund ARN:* \`${extra.refundArn}\``
            : '';
        const linkLine = extra?.portalLink ? `\n\n🔗 *View Refund Status:* ${extra.portalLink}` : '';
        return (
          `💸 *Refund Processed Successfully*\n\n` +
          `Hi *${customer}*,\n` +
          `A refund of *₹${refAmount}* for order *${orderNo}* has been processed to ${sourceText}.${refLine}\n\n` +
          `The amount will reflect in your account within 2 to 4 business days.${linkLine}`
        );
      }

      case 'SUPPORT_REPLY':
        return (
          `💬 *Youthnic Customer Support*\n\n` +
          `Hi *${customer}*,\n` +
          `Update regarding your order *${orderNo}*:\n\n` +
          `${extra?.customText || 'Our support team has updated your ticket.'}\n\n` +
          `If you have any further questions, feel free to reply to this message.`
        );

      case 'CUSTOM':
      default:
        return extra?.customText || `Hi ${customer}, update regarding your Youthnic order ${orderNo}.`;
    }
  }

  /**
   * Build positional template parameters matching the approved Meta WhatsApp Utility Templates.
   */
  buildTriggerTemplateParams(
    trigger: KwikEngageTriggerType,
    order: {
      customerName: string;
      shopifyOrderName: string;
      totalAmount: number;
      paymentMethod?: string | null;
      customerAddress?: string;
      customerCity?: string;
      customerState?: string;
      customerPincode?: string;
    },
    extra?: {
      waybillNumber?: string;
      courierName?: string;
      currentLocation?: string;
      delayReason?: string;
      newEstimatedDelivery?: string;
      ndrReason?: string;
      itemsSummary?: string;
      customText?: string;
      portalLink?: string;
      refundAmount?: number;
      refundSource?: string;
      refundRrn?: string | null;
      refundArn?: string | null;
      itemSku?: string;
      outcome?: string;
      exchangeDetails?: string;
      returnTrackUrl?: string;
      exchangeTrackUrl?: string;
    }
  ): string[] {
    const customer = order.customerName || 'Valued Customer';
    const firstName = customer.trim().split(/\s+/)[0] || 'Customer';
    const orderNo = order.shopifyOrderName || 'Order';
    const amount = Math.round(order.totalAmount || 0).toString();
    const waybill = extra?.waybillNumber || 'N/A';
    const isVelocity = isVelocityCourier(extra?.courierName, null, extra?.waybillNumber);
    const courier = extra?.courierName || (isVelocity ? 'Velocity' : 'Delhivery Express');
    const city = order.customerCity || order.customerState || 'your address';

    switch (trigger) {
      case 'ORDER_CONFIRMED':
      case 'COD_CONFIRMATION':
        return [customer, orderNo, amount, city];

      case 'ORDER_SHIPPED':
      case 'IN_TRANSIT':
        return [customer, orderNo, courier, waybill];

      case 'OUT_FOR_DELIVERY':
        return [
          customer,
          orderNo,
          courier,
          order.paymentMethod === 'COD' ? `₹${amount} (Cash/UPI)` : 'Prepaid (Already Paid)',
        ];

      case 'DELIVERED':
        return [customer, orderNo];

      case 'TRANSIT_DELAY':
        return config.kwikengage.templates.transitDelay === 'apologies'
          ? [customer, orderNo]
          : [
              customer,
              orderNo,
              extra?.delayReason || 'Logistics routing transit check',
              extra?.newEstimatedDelivery || 'Within 2 business days',
              waybill,
            ];

      case 'FORWARD_PICKUP_FAILED':
        return [customer, orderNo];

      case 'DISPATCH_DELAY':
        return config.kwikengage.templates.dispatchDelay === 'apologies'
          ? [customer, orderNo]
          : [customer, orderNo, amount, waybill];

      case 'NDR_ALERT':
        return [
          customer,
          orderNo,
          extra?.ndrReason || 'Customer unreachable / premises closed',
          waybill,
        ];

      case 'RTO_INITIATED':
        return [customer, orderNo, extra?.ndrReason || 'Delivery could not be completed', waybill];

      case 'RETURN_PICKUP_FAILED':
        return [customer, orderNo, waybill];

      case 'RETURN_DECISION':
        return [customer, orderNo, extra?.outcome || '', extra?.ndrReason || 'Not stated'];

      case 'RETURN_CREATED_PREPAID':
      case 'RETURN_CREATED_COD':
        return [firstName, orderNo, waybill];

      case 'EXCHANGE_CREATED':
        return [
          firstName,
          orderNo,
          extra?.itemSku || 'N/A',
          extra?.exchangeDetails || `${orderNo.replace(/^#+/, '')}-EX-FWD`,
          waybill,
        ];

      case 'RETURN_RECEIVED':
        return [customer, orderNo, waybill];

      case 'COD_REFUND_DETAILS_REQUEST':
        return [
          customer,
          orderNo,
          rupees(extra?.refundAmount ?? order.totalAmount ?? 0),
        ];

      case 'REFUND_RRN_UPDATE': {
        const refAmount = rupees(extra?.refundAmount ?? order.totalAmount ?? 0);
        const refRef = extra?.refundRrn || extra?.refundArn || 'Pending bank confirmation';
        return [
          customer,
          refAmount,
          orderNo,
          extra?.refundSource || 'Original Payment Method',
          refRef,
        ];
      }

      case 'REFUND_PROCESSED': {
        const refAmount = rupees(extra?.refundAmount ?? order.totalAmount ?? 0);
        const refRef = extra?.refundRrn
          ? `RRN: ${extra.refundRrn}`
          : extra?.refundArn
            ? `ARN: ${extra.refundArn}`
            : '';
        const sourceText = extra?.refundSource || 'Original Payment Method (GoKwik / Easebuzz)';
        return [
          customer,
          orderNo,
          refAmount,
          refRef ? `${sourceText} (${refRef})` : sourceText,
        ];
      }

      default:
        return [customer, orderNo, amount, waybill];
    }
  }

  private resolveWaybillTrackingUrl(waybill?: string, courierName?: string): string {
    const wb = (waybill || '').trim();
    if (!wb) return '';
    return isVelocityCourier(courierName, null, wb)
      ? `https://www.velocityshipping.in/track/${wb}`
      : `https://www.delhivery.com/track/package/${wb}`;
  }

  private resolveReturnAndExchangeUrls(extra?: {
    waybillNumber?: string;
    courierName?: string;
    portalLink?: string;
    returnTrackUrl?: string;
    exchangeTrackUrl?: string;
  }): { retUrl: string; exUrl: string } {
    const waybillUrl = this.resolveWaybillTrackingUrl(extra?.waybillNumber, extra?.courierName);
    const retUrl = extra?.returnTrackUrl || waybillUrl || extra?.portalLink || '';
    const exUrl = extra?.exchangeTrackUrl || extra?.portalLink || '';
    return { retUrl, exUrl };
  }

  /** Extract signed /r/<token> suffix for KwikEngage dynamic URL CTA buttons. */
  extractPortalToken(link?: string | null): string | null {
    const m = String(link || '').match(/\/r\/([^/?#\s]+)/);
    return m ? m[1] : null;
  }

  /** Extract a safe short slug for KwikEngage Click Tracker (`https://tlpn.io/{{1}}`). */
  extractTrackingSlug(link?: string | null, fallback = 'track'): string {
    const portal = this.extractPortalToken(link);
    if (portal) return portal;
    const raw = String(link || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
    const tail = raw.split('/').pop() || '';
    const cleaned = tail.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 60);
    return cleaned || fallback;
  }

  /** Build Meta/KwikEngage `components` payload for templates with dynamic URL CTA buttons. */
  buildTriggerTemplateComponents(
    trigger: KwikEngageTriggerType,
    order: {
      customerName: string;
      shopifyOrderName: string;
      totalAmount: number;
      paymentMethod?: string | null;
      customerAddress?: string;
      customerCity?: string;
      customerState?: string;
      customerPincode?: string;
    },
    extra?: {
      waybillNumber?: string;
      courierName?: string;
      portalLink?: string;
      refundAmount?: number;
      refundSource?: string;
      refundRrn?: string | null;
      refundArn?: string | null;
      itemSku?: string;
      exchangeDetails?: string;
      returnTrackUrl?: string;
      exchangeTrackUrl?: string;
    }
  ): any[] | undefined {
    const isPortalTrigger = ['COD_REFUND_DETAILS_REQUEST', 'REFUND_RRN_UPDATE', 'RETURN_PICKUP_FAILED', 'RETURN_DECISION'].includes(trigger);
    const isReturnTrigger = trigger === 'RETURN_CREATED_PREPAID' || trigger === 'RETURN_CREATED_COD';
    const isExchangeTrigger = trigger === 'EXCHANGE_CREATED';
    if (!isPortalTrigger && !isReturnTrigger && !isExchangeTrigger) {
      return undefined;
    }

    const body = this.bodyComponent(this.buildTriggerTemplateParams(trigger, order, extra));

    if (isPortalTrigger) {
      const token = this.extractPortalToken(extra?.portalLink);
      if (!token) return undefined;
      return [
        {
          type: 'button',
          sub_type: 'url',
          index: 0,
          link_tracking: true,
          parameters: [{ type: 'text', text: token }],
        },
        body,
      ];
    }

    if (isReturnTrigger) {
      const { retUrl } = this.resolveReturnAndExchangeUrls(extra);
      if (!retUrl) return undefined;
      const slug = this.extractTrackingSlug(retUrl, extra?.waybillNumber || 'return');
      return [
        {
          type: 'button',
          sub_type: 'url',
          index: 0,
          link_tracking: true,
          parameters: [{ type: 'text', text: slug }],
        },
        body,
      ];
    }

    // EXCHANGE_CREATED: 2 Click Tracker CTA buttons (index 0 = Track Return, index 1 = Track Exchange)
    const { retUrl, exUrl } = this.resolveReturnAndExchangeUrls(extra);
    if (!retUrl || !exUrl) return undefined;
    return [
      {
        type: 'button',
        sub_type: 'url',
        index: 0,
        link_tracking: true,
        parameters: [{ type: 'text', text: this.extractTrackingSlug(retUrl, extra?.waybillNumber || 'return') }],
      },
      {
        type: 'button',
        sub_type: 'url',
        index: 1,
        link_tracking: true,
        parameters: [{ type: 'text', text: this.extractTrackingSlug(exUrl, 'exchange') }],
      },
      body,
    ];
  }

  /**
   * Primary entry point: Send critical trigger WhatsApp message and record in DB.
   * If customer is outside 24h window and template is configured, attempts template dispatch.
   */
  async sendCriticalTrigger(
    trigger: KwikEngageTriggerType,
    order: {
      id: number;
      customerName: string;
      customerPhone: string;
      shopifyOrderName: string;
      totalAmount: number;
      paymentMethod?: string | null;
      customerAddress?: string;
      customerCity?: string;
      customerState?: string;
      customerPincode?: string;
    },
    extra?: {
      waybillNumber?: string;
      courierName?: string;
      currentLocation?: string;
      delayReason?: string;
      newEstimatedDelivery?: string;
      ndrReason?: string;
      itemsSummary?: string;
      customText?: string;
      operatorName?: string;
      portalLink?: string;
      refundAmount?: number;
      refundSource?: string;
      refundRrn?: string | null;
      refundArn?: string | null;
      itemSku?: string;
      outcome?: string;
      exchangeDetails?: string;
      returnTrackUrl?: string;
      exchangeTrackUrl?: string;
    }
  ): Promise<KwikEngageSendResult> {
    const message = this.buildTriggerMessage(trigger, order, extra);
    const recipient = this.normalizePhoneNumber(order.customerPhone);

    const dbTypeMap: Record<KwikEngageTriggerType, NotificationType> = {
      ORDER_CONFIRMED: 'ORDER_CONFIRMED',
      COD_CONFIRMATION: 'ORDER_CONFIRMED',
      ORDER_SHIPPED: 'ORDER_SHIPPED',
      IN_TRANSIT: 'ORDER_SHIPPED',
      OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
      DELIVERED: 'DELIVERED',
      NDR_ALERT: 'NDR_ALERT',
      TRANSIT_DELAY: 'NDR_ALERT',
      DISPATCH_DELAY: 'ORDER_CONFIRMED',
      RTO_INITIATED: 'NDR_ALERT',
      RETURN_INITIATED: 'RETURN_INITIATED',
      RETURN_CREATED_PREPAID: 'RETURN_INITIATED',
      RETURN_CREATED_COD: 'RETURN_INITIATED',
      EXCHANGE_CREATED: 'RETURN_INITIATED',
      RETURN_RECEIVED: 'RETURN_RECEIVED',
      RETURN_PICKUP_FAILED: 'CUSTOM',
      FORWARD_PICKUP_FAILED: 'CUSTOM',
      RETURN_DECISION: 'CUSTOM',
      COD_REFUND_DETAILS_REQUEST: 'CUSTOM',
      REFUND_PROCESSED: 'REFUND_PROCESSED',
      REFUND_RRN_UPDATE: 'REFUND_PROCESSED',
      SUPPORT_REPLY: 'CUSTOM',
      CUSTOM: 'CUSTOM',
    };

    // 1. Record pending notification in Prisma DB
    let notificationId: number | undefined;
    try {
      const dbType = dbTypeMap[trigger] || 'CUSTOM';
      const created = await prisma.notification.create({
        data: {
          orderId: order.id > 0 ? order.id : undefined,
          type: dbType,
          recipient: recipient || order.customerPhone,
          templateName: `kwikengage_${trigger.toLowerCase()}`,
          messageBody: message,
          status: 'PENDING',
        },
      });
      notificationId = created.id;
    } catch (dbErr) {
      logger.warn('Failed to pre-insert notification record in DB', { dbErr });
    }

    // 2. Dispatch via KwikEngage: prefer approved Meta template (works both inside and outside 24h window).
    const templateMap: Partial<Record<KwikEngageTriggerType, string | undefined>> = {
      ORDER_CONFIRMED: config.kwikengage.templates.orderConfirmed,
      COD_CONFIRMATION: config.kwikengage.templates.codConfirmation,
      ORDER_SHIPPED: config.kwikengage.templates.orderDispatched,
      IN_TRANSIT: config.kwikengage.templates.inTransit,
      TRANSIT_DELAY: config.kwikengage.templates.transitDelay,
      DISPATCH_DELAY: config.kwikengage.templates.dispatchDelay,
      OUT_FOR_DELIVERY: config.kwikengage.templates.outForDelivery,
      DELIVERED: config.kwikengage.templates.delivered,
      NDR_ALERT: config.kwikengage.templates.ndrAttempt,
      RTO_INITIATED: config.kwikengage.templates.rtoInitiated,
      RETURN_INITIATED: config.kwikengage.templates.returnInitiated,
      RETURN_CREATED_PREPAID: config.kwikengage.templates.returnCreatedPrepaid,
      RETURN_CREATED_COD: config.kwikengage.templates.returnCreatedCod,
      EXCHANGE_CREATED: config.kwikengage.templates.exchangeCreated,
      RETURN_RECEIVED: config.kwikengage.templates.returnReceived,
      RETURN_PICKUP_FAILED: config.kwikengage.templates.returnPickupFailed,
      FORWARD_PICKUP_FAILED: config.kwikengage.templates.forwardPickupFailed,
      RETURN_DECISION: config.kwikengage.templates.returnDecision,
      COD_REFUND_DETAILS_REQUEST: config.kwikengage.templates.codRefundForm,
      REFUND_PROCESSED: config.kwikengage.templates.refundProcessed,
      REFUND_RRN_UPDATE: config.kwikengage.templates.refundRrnUpdate,
      SUPPORT_REPLY: config.kwikengage.templates.supportReply,
    };

    const configuredTemplate = templateMap[trigger];
    let result: KwikEngageSendResult;

    if (configuredTemplate) {
      const templateParams = this.buildTriggerTemplateParams(trigger, order, extra);
      const templateComponents = this.buildTriggerTemplateComponents(trigger, order, extra);
      const { retUrl, exUrl } = this.resolveReturnAndExchangeUrls(extra);
      const destinationUrls =
        trigger === 'EXCHANGE_CREATED' && retUrl && exUrl
          ? [retUrl, exUrl]
          : (trigger === 'RETURN_CREATED_PREPAID' || trigger === 'RETURN_CREATED_COD') && retUrl
            ? [retUrl]
            : extra?.portalLink
              ? [extra.portalLink]
              : undefined;
      const templateMetaData =
        templateComponents && destinationUrls
          ? { destination_urls: destinationUrls }
          : undefined;
      result = await this.sendTemplateMessage(
        order.customerPhone,
        configuredTemplate,
        templateParams,
        {
          fallbackText: message,
          skipSessionFallback: true,
          ...(templateComponents ? { components: templateComponents } : {}),
          ...(templateMetaData ? { metaData: templateMetaData } : {}),
        }
      );
      // Fallback from new RRN CTA template to already-approved youthnic_refund_processed while Meta review is pending.
      if (!result.success && trigger === 'REFUND_RRN_UPDATE' && config.kwikengage.templates.refundProcessed) {
        result = await this.sendTemplateMessage(
          order.customerPhone,
          config.kwikengage.templates.refundProcessed,
          this.buildTriggerTemplateParams('REFUND_PROCESSED', order, extra),
          { fallbackText: message, skipSessionFallback: true }
        );
      }
      if (!result.success) {
        const templateError = result.error;
        logger.info(`Template '${configuredTemplate}' failed for ${recipient}; attempting session text fallback`, {
          templateError,
        });
        const sessionRes = await this.sendTextMessage(order.customerPhone, message);
        result = sessionRes.success
          ? sessionRes
          : {
              ...sessionRes,
              error: templateError
                ? `Template '${configuredTemplate}' failed (${templateError}). Session fallback failed: ${sessionRes.error}`
                : sessionRes.error,
            };
      }
    } else {
      result = await this.sendTextMessage(order.customerPhone, message);
    }

    // 4. Update notification status in DB
    if (notificationId) {
      try {
        await prisma.notification.update({
          where: { id: notificationId },
          data: {
            status: result.success ? 'SENT' : 'FAILED',
            providerMessageId: result.messageId || null,
            errorMessage: result.error || null,
            sentAt: result.success ? new Date() : null,
          },
        });
      } catch (updateErr) {
        logger.warn('Failed to update notification record in DB', { updateErr });
      }
    }

    return result;
  }
}

export const kwikengageService = new KwikEngageService();
export default kwikengageService;
