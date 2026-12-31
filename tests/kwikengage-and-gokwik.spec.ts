import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import axios from 'axios';

vi.mock('../src/utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { kwikengageService } from '../src/modules/whatsapp/kwikengage.service';
import gokwikService from '../src/modules/payments/gokwik.service';
import { config } from '../src/config';

describe('KwikEngage Service (Official WhatsApp API)', () => {
  const originalConfig = { ...config.kwikengage };
  const clientPost = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    config.kwikengage.apiKey = 'test_kwik_key_123';
    config.kwikengage.merchantId = 'test_merchant_456';
    config.kwikengage.apiUrl = 'https://api.kwikengage.ai/send-message/v2';
    config.kwikengage.senderPhone = '+91 79849 84563';
    config.kwikengage.wabaId = '1173075567986214';

    (kwikengageService as any).client = {
      post: clientPost,
    };
  });

  afterEach(() => {
    Object.assign(config.kwikengage, originalConfig);
  });

  describe('Phone Number Normalization', () => {
    it('normalizes 10-digit Indian numbers to 91XXXXXXXXXX format', () => {
      expect(kwikengageService.normalizePhoneNumber('9825012345')).toBe('919825012345');
    });

    it('normalizes formatted numbers like +91 79849 84563 to 917984984563', () => {
      expect(kwikengageService.normalizePhoneNumber('+91 79849 84563')).toBe('917984984563');
    });

    it('leaves already normalized 12-digit numbers starting with 91 intact', () => {
      expect(kwikengageService.normalizePhoneNumber('919825012345')).toBe('919825012345');
    });

    it('returns empty string for invalid numbers', () => {
      expect(kwikengageService.normalizePhoneNumber('')).toBe('');
      expect(kwikengageService.normalizePhoneNumber('abc')).toBe('');
    });
  });

  describe('Official API Payload Formatting & Sending', () => {
    it('sends session text message with official KwikEngage payload', async () => {
      clientPost.mockResolvedValueOnce({
        data: { success: true, messageId: 'kw_msg_001' },
      });

      const res = await kwikengageService.sendTextMessage('9825012345', 'Hello Customer');
      expect(res.success).toBe(true);
      expect(res.messageId).toBe('kw_msg_001');
      expect(res.provider).toBe('KWIKENGAGE_WHATSAPP');
      expect(clientPost).toHaveBeenCalledWith(
        '',
        {
          to: '919825012345',
          channel: 'whatsapp',
          type: 'session',
          content: { type: 'text', text: 'Hello Customer' },
        },
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'test_kwik_key_123',
            'x-api-key': 'test_kwik_key_123',
            'x-merchant-id': 'test_merchant_456',
          }),
        })
      );
    });

    it('formats template messages with parameters and language code', async () => {
      clientPost.mockResolvedValueOnce({
        data: { status: 'sent', message_id: 'kw_tmpl_789' },
      });

      const res = await kwikengageService.sendTemplateMessage(
        '9825012345',
        'order_confirmed',
        ['Pawan', 'YOUTH-1001', '1499'],
        'Fallback text preview'
      );

      expect(res.success).toBe(true);
      expect(res.messageId).toBe('kw_tmpl_789');
      expect(clientPost).toHaveBeenCalledWith(
        '',
        {
          to: '919825012345',
          channel: 'whatsapp',
          type: 'template',
          content: {
            type: 'template',
            template: {
              template_id: 'order_confirmed',
              language: 'en',
              components: [{ type: 'body', parameters: ['Pawan', 'YOUTH-1001', '1499'].map((text) => ({ type: 'text', text })) }],
            },
          },
        },
        expect.any(Object)
      );
    });

    it('formats session media messages with caption', async () => {
      clientPost.mockResolvedValueOnce({
        data: { success: true, id: 'media_001' },
      });

      const res = await kwikengageService.sendMediaMessage(
        '9825012345',
        'https://youthnic.com/cdn/receipt.jpg',
        'image',
        'Your invoice receipt'
      );

      expect(res.success).toBe(true);
      expect(res.messageId).toBe('media_001');
      expect(clientPost).toHaveBeenCalledWith(
        '',
        {
          to: '919825012345',
          channel: 'whatsapp',
          type: 'session',
          content: {
            type: 'media',
            media: {
              url: 'https://youthnic.com/cdn/receipt.jpg',
              type: 'image',
              caption: 'Your invoice receipt',
            },
          },
        },
        expect.any(Object)
      );
    });

    it('detects 24-hour session window expiry and flags requiresTemplate', async () => {
      clientPost.mockRejectedValueOnce({
        response: {
          status: 400,
          data: {
            statusCode: 400,
            message: "You can no longer reply directly to this user as it's been over 24 hours since their last message. You may now only send a template message on WhatsApp",
            error: 'Bad Request',
          },
        },
      });

      const res = await kwikengageService.sendTextMessage('9426279142', 'Test text');
      expect(res.success).toBe(false);
      expect(res.requiresTemplate).toBe(true);
      expect(res.error).toContain('outside 24-hour session window');
    });

    it('builds trigger messages correctly for TRANSIT_DELAY, IN_TRANSIT, and DISPATCH_DELAY', () => {
      const order = {
        customerName: 'Pawan Shukla',
        shopifyOrderName: '#26YOU5752',
        totalAmount: 1499,
      };

      const transitDelayMsg = kwikengageService.buildTriggerMessage('TRANSIT_DELAY', order, {
        waybillNumber: '30100810010054',
        delayReason: 'Logistics routing check',
        newEstimatedDelivery: 'Within 2 days',
      });
      expect(transitDelayMsg).toContain('brief transit delay');
      expect(transitDelayMsg).toContain('30100810010054');
      expect(transitDelayMsg).toContain('Logistics routing check');

      const inTransitMsg = kwikengageService.buildTriggerMessage('IN_TRANSIT', order, {
        waybillNumber: '30100810010054',
        currentLocation: 'Bhiwandi Hub',
      });
      expect(inTransitMsg).toContain('currently in transit');
      expect(inTransitMsg).toContain('Bhiwandi Hub');

      const dispatchDelayMsg = kwikengageService.buildTriggerMessage('DISPATCH_DELAY', order);
      expect(dispatchDelayMsg).toContain('Youthnic Dispatch Update');
      expect(dispatchDelayMsg).toContain('Surat Fulfillment Center');
    });

    it('builds approved template parameters accurately matching Meta approved schemas', () => {
      const order = {
        customerName: 'Pawan Shukla',
        shopifyOrderName: '#26YOU5752',
        totalAmount: 1499,
        paymentMethod: 'Prepaid',
        customerCity: 'Surat',
      };

      const confirmedParams = kwikengageService.buildTriggerTemplateParams('ORDER_CONFIRMED', order);
      expect(confirmedParams).toEqual(['Pawan Shukla', '#26YOU5752', '1499', 'Surat']);

      const shippedParams = kwikengageService.buildTriggerTemplateParams('ORDER_SHIPPED', order, {
        courierName: 'Delhivery Express',
        waybillNumber: '30100810010054',
      });
      expect(shippedParams).toEqual(['Pawan Shukla', '#26YOU5752', 'Delhivery Express', '30100810010054']);

      const ofdParams = kwikengageService.buildTriggerTemplateParams('OUT_FOR_DELIVERY', order, {
        courierName: 'Delhivery Express',
      });
      expect(ofdParams).toEqual(['Pawan Shukla', '#26YOU5752', 'Delhivery Express', 'Prepaid (Already Paid)']);

      const deliveredParams = kwikengageService.buildTriggerTemplateParams('DELIVERED', order);
      expect(deliveredParams).toEqual(['Pawan Shukla', '#26YOU5752']);

      const ndrParams = kwikengageService.buildTriggerTemplateParams('NDR_ALERT', order, {
        ndrReason: 'Customer unreachable / premises closed',
        waybillNumber: '30100810010054',
      });
      expect(ndrParams).toEqual(['Pawan Shukla', '#26YOU5752', 'Customer unreachable / premises closed', '30100810010054']);

      const refundParams = kwikengageService.buildTriggerTemplateParams('REFUND_PROCESSED', order);
      expect(refundParams).toEqual(['Pawan Shukla', '#26YOU5752', '1499', 'Original Payment Method (GoKwik / Easebuzz)']);

      const realRefundParams = kwikengageService.buildTriggerTemplateParams('REFUND_PROCESSED', order, {
        refundAmount: 814,
        refundSource: 'UPI',
        refundRrn: '612345678901',
      });
      expect(realRefundParams).toEqual(['Pawan Shukla', '#26YOU5752', '814', 'UPI (RRN: 612345678901)']);

      const codRefundParams = kwikengageService.buildTriggerTemplateParams('COD_REFUND_DETAILS_REQUEST', order, {
        refundAmount: 814,
        portalLink: 'https://shopify.youthnic.shop/r/o.9.xyz',
      });
      expect(codRefundParams).toEqual(['Pawan Shukla', '#26YOU5752', '814']);
      const codComponents = kwikengageService.buildTriggerTemplateComponents('COD_REFUND_DETAILS_REQUEST', order, {
        refundAmount: 814,
        portalLink: 'https://shopify.youthnic.shop/r/o.9.xyz',
      });
      expect(codComponents).toEqual([
        { type: 'button', sub_type: 'url', index: 0, link_tracking: true, parameters: [{ type: 'text', text: 'o.9.xyz' }] },
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Pawan Shukla' },
            { type: 'text', text: '#26YOU5752' },
            { type: 'text', text: '814' },
          ],
        },
      ]);
      const rrnComponents = kwikengageService.buildTriggerTemplateComponents('REFUND_RRN_UPDATE', order, {
        refundAmount: 814,
        refundSource: 'UPI (name@okaxis)',
        refundRrn: '612345678901',
        portalLink: 'https://shopify.youthnic.shop/r/o.9.xyz',
      });
      expect(rrnComponents?.[0]).toEqual({ type: 'button', sub_type: 'url', index: 0, link_tracking: true, parameters: [{ type: 'text', text: 'o.9.xyz' }] });
      expect(rrnComponents?.[1].parameters.map((p: any) => p.text)).toEqual([
        'Pawan Shukla',
        '814',
        '#26YOU5752',
        'UPI (name@okaxis)',
        '612345678901',
      ]);
      expect(kwikengageService.buildTriggerMessage('COD_REFUND_DETAILS_REQUEST', order, {
        portalLink: 'https://shopify.youthnic.shop/r/o.9.xyz',
      })).toContain('Cash on Delivery (COD)');
      const rrnMsg = kwikengageService.buildTriggerMessage('REFUND_RRN_UPDATE', order, {
        refundAmount: 814,
        refundSource: 'UPI (name@okaxis)',
        refundRrn: '612345678901',
        portalLink: 'https://shopify.youthnic.shop/r/o.9.xyz',
      });
      expect(rrnMsg).toContain('₹814');
      expect(rrnMsg).toContain('612345678901');
      expect(rrnMsg).toContain('UPI (name@okaxis)');
      expect(rrnMsg).not.toContain('GoKwik / Easebuzz');
    });

    it('extracts message_id_attr from live KwikEngage v2 template responses', async () => {
      clientPost.mockResolvedValueOnce({
        data: { status: 'success', message_id_attr: '6b2f67945c6db7369d68d41e' },
      });

      const res = await kwikengageService.sendTemplateMessage(
        '9426279142',
        'youthnic_order_confirmed',
        ['Pawan', '#26YOU7009', '1499', 'Surat']
      );

      expect(res.success).toBe(true);
      expect(res.messageId).toBe('6b2f67945c6db7369d68d41e');
    });

    it('sendCriticalTrigger sends approved template first without a failing session call', async () => {
      clientPost.mockResolvedValueOnce({
        data: { status: 'success', message_id_attr: 'tpl_live_001' },
      });

      const res = await kwikengageService.sendCriticalTrigger('ORDER_CONFIRMED', {
        id: 0,
        customerName: 'Pawan',
        customerPhone: '9426279142',
        shopifyOrderName: '#26YOU7009',
        totalAmount: 1499,
        customerCity: 'Surat',
      });

      expect(res.success).toBe(true);
      expect(res.messageId).toBe('tpl_live_001');
      expect(clientPost).toHaveBeenCalledTimes(1);
      expect(clientPost).toHaveBeenCalledWith(
        '',
        expect.objectContaining({ type: 'template' }),
        expect.any(Object)
      );
    });

    it('sendCriticalTrigger falls back to session once when template is missing and reports both errors outside 24h', async () => {
      clientPost
        .mockRejectedValueOnce({
          response: {
            status: 404,
            data: { message: "template 'youthnic_cod_confirmation' (language: en) does not exist" },
          },
        })
        .mockRejectedValueOnce({
          response: {
            status: 400,
            data: { message: "You can no longer reply directly to this user as it's been over 24 hours since their last message." },
          },
        });

      const res = await kwikengageService.sendCriticalTrigger('COD_CONFIRMATION', {
        id: 0,
        customerName: 'Pawan',
        customerPhone: '9426279142',
        shopifyOrderName: '#26YOU7009',
        totalAmount: 1499,
      });

      expect(clientPost).toHaveBeenCalledTimes(2);
      expect(res.success).toBe(false);
      expect(res.requiresTemplate).toBe(true);
      expect(res.error).toContain('youthnic_cod_confirmation');
      expect(res.error).toContain('outside 24-hour session window');
    });

    it('falls back to simulation mode cleanly when API key is missing', async () => {
      config.kwikengage.apiKey = '';

      const res = await kwikengageService.sendTextMessage('9825012345', 'Simulated message');
      expect(res.success).toBe(true);
      expect(res.simulated).toBe(true);
      expect(res.messageId).toMatch(/^kwikengage_sim_/);
      expect(clientPost).not.toHaveBeenCalled();
    });
  });

  describe('KwikEngage Delivery Flow Coordination', () => {
    it('skips duplicate WhatsApp dispatch when KwikEngage automated journey flow is active', async () => {
      const sendTriggerSpy = vi.spyOn(kwikengageService, 'sendCriticalTrigger');
      config.kwikengage.flowOrderDeliveredActive = true;
      config.kwikengage.dispatchDelivered = true;

      const notificationEngine = (await import('../src/modules/notifications/notification.service')).default;
      const sendEmailSpy = vi.spyOn(notificationEngine as any, 'sendLifecycleEmail').mockResolvedValue(undefined);

      const mockOrder: any = {
        id: 999,
        customerName: 'Pawan Shukla',
        customerPhone: '9426279142',
        shopifyOrderName: '#26YOU5752',
        totalAmount: 1499,
        customerEmail: 'pawan@example.com',
      };

      await notificationEngine.notifyDelivered(mockOrder, '30100810010054');

      expect(sendTriggerSpy).not.toHaveBeenCalled();
      expect(sendEmailSpy).toHaveBeenCalledWith(mockOrder, 'DELIVERED', {
        waybillNumber: '30100810010054',
        courier: 'Delhivery Express',
      });

      sendTriggerSpy.mockRestore();
      sendEmailSpy.mockRestore();
    });

    it('dispatches WhatsApp template when KwikEngage automated flow is disabled and dispatchDelivered is true', async () => {
      const sendTriggerSpy = vi.spyOn(kwikengageService, 'sendCriticalTrigger').mockResolvedValue({
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient: '919426279142',
      });
      config.kwikengage.flowOrderDeliveredActive = false;
      config.kwikengage.dispatchDelivered = true;

      const notificationEngine = (await import('../src/modules/notifications/notification.service')).default;
      const sendEmailSpy = vi.spyOn(notificationEngine as any, 'sendLifecycleEmail').mockResolvedValue(undefined);

      const mockOrder: any = {
        id: 999,
        customerName: 'Pawan Shukla',
        customerPhone: '9426279142',
        shopifyOrderName: '#26YOU5752',
        totalAmount: 1499,
        customerEmail: 'pawan@example.com',
      };

      await notificationEngine.notifyDelivered(mockOrder, '30100810010054');

      expect(sendTriggerSpy).toHaveBeenCalledWith('DELIVERED', mockOrder, {
        waybillNumber: '30100810010054',
        courierName: 'Delhivery Express',
      });
      expect(sendEmailSpy).toHaveBeenCalledWith(mockOrder, 'DELIVERED', {
        waybillNumber: '30100810010054',
        courier: 'Delhivery Express',
      });

      sendTriggerSpy.mockRestore();
      sendEmailSpy.mockRestore();
    });
  });

  describe('Diagnostic Ping', () => {
    it('returns ok status and latency when endpoint responds', async () => {
      const getSpy = vi.spyOn(axios, 'get').mockResolvedValueOnce({
        status: 200,
        data: { status: 'healthy' },
      } as any);

      const ping = await kwikengageService.ping();
      expect(ping.status).toBe('ok');
      expect(ping.latencyMs).toBeGreaterThanOrEqual(0);
      expect(ping.apiKeyConfigured).toBe(true);
      expect(ping.merchantIdConfigured).toBe(true);
      getSpy.mockRestore();
    });

    it('handles simulated state when API key is empty', async () => {
      config.kwikengage.apiKey = '';

      const ping = await kwikengageService.ping();
      expect(ping.status).toBe('ok');
      expect(ping.apiKeyConfigured).toBe(false);
      expect(ping.message).toContain('Sandbox / Simulated Mode');
    });
  });

  describe('Return & Exchange Creation WhatsApp Templates', () => {
    it('sends RETURN_CREATED_PREPAID with automatic refund copy and Track Return CTA', async () => {
      clientPost.mockResolvedValueOnce({ data: { status: 'success', message_id_attr: 'msg_ret_pre_1' } });
      const res = await kwikengageService.sendCriticalTrigger(
        'RETURN_CREATED_PREPAID',
        {
          id: 1,
          customerName: 'Naina Tomar',
          customerPhone: '9426279142',
          shopifyOrderName: '#26YOU6808',
          totalAmount: 769,
          paymentMethod: 'Pre-paid',
        },
        {
          waybillNumber: 'VELR0691758492',
          courierName: 'Velocity',
          returnTrackUrl: 'https://www.velocityshipping.in/track/VELR0691758492',
        }
      );

      expect(res.success).toBe(true);
      expect(clientPost).toHaveBeenCalledWith(
        '',
        expect.objectContaining({
          to: '919426279142',
          type: 'template',
          content: {
            type: 'template',
            template: {
              template_id: 'youthnic_return_created_prepaid',
              language: 'en',
              components: [
                {
                  type: 'button',
                  sub_type: 'url',
                  index: 0,
                  link_tracking: true,
                  parameters: [{ type: 'text', text: 'VELR0691758492' }],
                },
                {
                  type: 'body',
                  parameters: [
                    { type: 'text', text: 'Naina' },
                    { type: 'text', text: '#26YOU6808' },
                    { type: 'text', text: 'VELR0691758492' },
                  ],
                },
              ],
            },
          },
          meta_data: {
            destination_urls: ['https://www.velocityshipping.in/track/VELR0691758492'],
          },
        }),
        expect.any(Object)
      );
      expect(res.previewText).toContain('automatically to your original payment method');
    });

    it('sends RETURN_CREATED_COD with post-pickup refund form copy and Track Return CTA', async () => {
      clientPost.mockResolvedValueOnce({ data: { status: 'success', message_id_attr: 'msg_ret_cod_1' } });
      const res = await kwikengageService.sendCriticalTrigger(
        'RETURN_CREATED_COD',
        {
          id: 2,
          customerName: 'Smita Jagtap',
          customerPhone: '9426279142',
          shopifyOrderName: '#26YOU6844',
          totalAmount: 814,
          paymentMethod: 'COD',
        },
        {
          waybillNumber: 'VELR1127372342',
          courierName: 'Velocity',
          returnTrackUrl: 'https://www.velocityshipping.in/track/VELR1127372342',
        }
      );

      expect(res.success).toBe(true);
      expect(clientPost).toHaveBeenCalledWith(
        '',
        expect.objectContaining({
          content: {
            type: 'template',
            template: expect.objectContaining({
              template_id: 'youthnic_return_created_cod',
              components: [
                {
                  type: 'button',
                  sub_type: 'url',
                  index: 0,
                  link_tracking: true,
                  parameters: [{ type: 'text', text: 'VELR1127372342' }],
                },
                {
                  type: 'body',
                  parameters: [
                    { type: 'text', text: 'Smita' },
                    { type: 'text', text: '#26YOU6844' },
                    { type: 'text', text: 'VELR1127372342' },
                  ],
                },
              ],
            }),
          },
          meta_data: {
            destination_urls: ['https://www.velocityshipping.in/track/VELR1127372342'],
          },
        }),
        expect.any(Object)
      );
      expect(res.previewText).toContain('secure refund form');
    });

    it('sends EXCHANGE_CREATED with SKU, exchange order details, dispatch-after-pickup copy, and 2 CTAs', async () => {
      clientPost.mockResolvedValueOnce({ data: { status: 'success', message_id_attr: 'msg_ex_1' } });
      const res = await kwikengageService.sendCriticalTrigger(
        'EXCHANGE_CREATED',
        {
          id: 3,
          customerName: 'Naina Tomar',
          customerPhone: '9426279142',
          shopifyOrderName: '#26YOU6924',
          totalAmount: 1299,
          paymentMethod: 'COD',
        },
        {
          waybillNumber: 'VELR0691758492',
          courierName: 'Velocity',
          itemSku: 'BT218-Cat-Light Blue_M',
          exchangeDetails: '#26YOU6924-EX-FWD · Size L',
          returnTrackUrl: 'https://www.velocityshipping.in/track/VELR0691758492',
          exchangeTrackUrl: 'https://shopify.youthnic.shop/r/o.3.abc123def456',
        }
      );

      expect(res.success).toBe(true);
      expect(clientPost).toHaveBeenCalledWith(
        '',
        expect.objectContaining({
          content: {
            type: 'template',
            template: {
              template_id: 'youthnic_exchange_created',
              language: 'en',
              components: [
                {
                  type: 'button',
                  sub_type: 'url',
                  index: 0,
                  link_tracking: true,
                  parameters: [{ type: 'text', text: 'VELR0691758492' }],
                },
                {
                  type: 'button',
                  sub_type: 'url',
                  index: 1,
                  link_tracking: true,
                  parameters: [{ type: 'text', text: 'o.3.abc123def456' }],
                },
                {
                  type: 'body',
                  parameters: [
                    { type: 'text', text: 'Naina' },
                    { type: 'text', text: '#26YOU6924' },
                    { type: 'text', text: 'BT218-Cat-Light Blue_M' },
                    { type: 'text', text: '#26YOU6924-EX-FWD · Size L' },
                    { type: 'text', text: 'VELR0691758492' },
                  ],
                },
              ],
            },
          },
          meta_data: {
            destination_urls: [
              'https://www.velocityshipping.in/track/VELR0691758492',
              'https://shopify.youthnic.shop/r/o.3.abc123def456',
            ],
          },
        }),
        expect.any(Object)
      );
      expect(res.previewText).toContain('dispatched after the pickup');
    });

    it('routes notifyReturnInitiated to prepaid, COD, and exchange WhatsApp triggers with tracking URLs', async () => {
      const sendTriggerSpy = vi.spyOn(kwikengageService, 'sendCriticalTrigger').mockResolvedValue({
        success: true,
        provider: 'KWIKENGAGE_WHATSAPP',
        recipient: '919426279142',
      });
      const notificationEngine = (await import('../src/modules/notifications/notification.service')).default;
      const sendEmailSpy = vi.spyOn(notificationEngine as any, 'sendLifecycleEmail').mockResolvedValue(undefined);
      const resolveItemsSpy = vi.spyOn(notificationEngine as any, 'resolveReturnEmailItems').mockResolvedValue([]);

      const baseOrder: any = {
        id: 50,
        customerName: 'Naina Tomar',
        customerPhone: '9426279142',
        shopifyOrderName: '#26YOU6924',
        totalAmount: 1299,
        items: [{ sku: 'SKU-ORIG-M' }],
      };

      await notificationEngine.notifyReturnInitiated(
        { ...baseOrder, paymentMethod: 'Pre-paid' },
        { id: 10, isExchange: false, carrier: 'Velocity', returnWaybillNumber: 'VELR111', returnReason: 'Size issue' } as any
      );
      expect(sendTriggerSpy).toHaveBeenLastCalledWith(
        'RETURN_CREATED_PREPAID',
        expect.anything(),
        expect.objectContaining({
          waybillNumber: 'VELR111',
          returnTrackUrl: 'https://www.velocityshipping.in/track/VELR111',
        })
      );

      await notificationEngine.notifyReturnInitiated(
        { ...baseOrder, paymentMethod: 'COD' },
        { id: 11, isExchange: false, carrier: 'Velocity', returnWaybillNumber: 'VELR222', returnReason: 'Quality' } as any
      );
      expect(sendTriggerSpy).toHaveBeenLastCalledWith(
        'RETURN_CREATED_COD',
        expect.anything(),
        expect.objectContaining({
          waybillNumber: 'VELR222',
          returnTrackUrl: 'https://www.velocityshipping.in/track/VELR222',
        })
      );

      await notificationEngine.notifyReturnInitiated(
        { ...baseOrder, paymentMethod: 'COD' },
        {
          id: 12,
          isExchange: true,
          carrier: 'Velocity',
          returnWaybillNumber: 'VELR333',
          returnReason: 'Size exchange',
          exchangeSku: 'SKU-NEW-L',
          exchangeTitle: 'Size L',
        } as any,
        { exchangeOrderName: '#26YOU6924-EX-FWD', exchangeForwardAwb: 'VELF999' }
      );
      expect(sendTriggerSpy).toHaveBeenLastCalledWith(
        'EXCHANGE_CREATED',
        expect.anything(),
        expect.objectContaining({
          itemSku: 'SKU-NEW-L',
          exchangeDetails: '#26YOU6924-EX-FWD · Size L',
          returnTrackUrl: 'https://www.velocityshipping.in/track/VELR333',
          exchangeTrackUrl: 'https://www.velocityshipping.in/track/VELF999',
        })
      );

      sendTriggerSpy.mockRestore();
      sendEmailSpy.mockRestore();
      resolveItemsSpy.mockRestore();
    });

    it('derives waybill tracking URL when returnTrackUrl is omitted and skips exchange CTA if exchangeTrackUrl is missing', () => {
      const baseOrder = {
        customerName: 'Naina Tomar',
        shopifyOrderName: '#26YOU6924',
        totalAmount: 1299,
      };
      const retComponents = kwikengageService.buildTriggerTemplateComponents('RETURN_CREATED_PREPAID', baseOrder, {
        waybillNumber: 'VELR555',
        courierName: 'Velocity',
      });
      expect(retComponents?.[0]).toMatchObject({
        type: 'button',
        index: 0,
        parameters: [{ type: 'text', text: 'VELR555' }],
      });
      const exComponentsMissingDest = kwikengageService.buildTriggerTemplateComponents('EXCHANGE_CREATED', baseOrder, {
        waybillNumber: 'VELR555',
        courierName: 'Velocity',
        returnTrackUrl: 'https://www.velocityshipping.in/track/VELR555',
      });
      expect(exComponentsMissingDest).toBeUndefined();
    });
  });
});

describe('GoKwik Payment & Integrated Refund API', () => {
  const origGkConfig = { ...config.gokwik };
  const gkPost = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    config.gokwik.appId = 'test_gk_app_id';
    config.gokwik.appSecret = 'test_gk_app_secret';
    config.gokwik.merchantId = 'youthnic';
    config.gokwik.apiUrl = 'https://gkx.gokwik.co';
    config.gokwik.verifyEnabled = true;
    config.gokwik.statusPath = '';
    config.gokwik.refundPath = '/v3/orders/update';

    (gokwikService as any).client = {
      post: gkPost,
    };
    (gokwikService as any).orderClient = {
      post: gkPost,
    };
  });

  afterEach(() => {
    Object.assign(config.gokwik, origGkConfig);
    (gokwikService as any).initClient();
  });

  describe('Order & Payment Status Verification (/v3/orders/fetch)', () => {
    it('fetches order details using merchant_order_id via POST /v3/orders/fetch', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            gokwik_order_id: 'GK-98765',
            merchant_order_id: 'YOUTH-1001',
            status: 'CONFIRMED',
            payment_status: 'PAID',
            payment_method: 'UPI',
            total: 1499,
            transaction_id: 'txn_123456',
          },
        },
      });

      const res = await gokwikService.fetchOrder('YOUTH-1001');

      expect(res.success).toBe(true);
      expect(res.data?.merchant_order_id).toBe('YOUTH-1001');
      expect(res.data?.payment_status).toBe('PAID');
      expect(gkPost).toHaveBeenCalledWith(
        '/v3/orders/fetch',
        { merchant_order_id: 'YOUTH-1001' }
      );
    });

    it('verifies paid order status correctly via verifyPayment', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            merchant_order_id: 'YOUTH-1001',
            payment_status: 'PAID',
            payment_mode: 'prepaid',
            total: 1499,
            transaction_id: 'txn_123456',
          },
        },
      });

      const res = await gokwikService.verifyPayment('YOUTH-1001');
      expect(res.verified).toBe(true);
      expect(res.status).toBe('PAID');
      expect(res.transactionId).toBe('txn_123456');
      expect(res.amount).toBe(1499);
    });

    it('identifies uncaptured or failed payments correctly', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            merchant_order_id: 'YOUTH-1002',
            payment_status: 'FAILED',
          },
        },
      });

      const res = await gokwikService.verifyPayment('YOUTH-1002');
      expect(res.verified).toBe(false);
      expect(res.status).toBe('FAILED');
    });
  });

  describe('Integrated Refund API (/v3/orders/update & /v2/order/refund/initiate)', () => {
    it('initiates refund via official GoKwik Refund V2 API (/v2/order/refund/initiate)', async () => {
      config.gokwik.refundPath = '/v2/order/refund/initiate';
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          statusCode: 200,
          statusMessage: 'Refund initiated successfully',
          data: {
            refund_id: 'RKWIKPPBAZAYY3176643MP',
            amount: 1344,
            status: 'Initiated',
            created_at: '2026-11-16T10:00:00.000Z',
          },
        },
      });

      const res = await gokwikService.processRefund(
        '26YOU5759',
        1344,
        'RTO Delivery refund',
        { gokwikOrderId: 'KWIKZEOIYJUT1946889MP' }
      );

      expect(res.success).toBe(true);
      expect(res.refundId).toBe('RKWIKPPBAZAYY3176643MP');
      expect(res.statusCode).toBe(200);
      expect(gkPost).toHaveBeenCalledWith(
        '/v2/order/refund/initiate',
        {
          amount: 1344,
          moid: '#26YOU5759',
          gokwik_oid: 'KWIKZEOIYJUT1946889MP',
        }
      );
    });

    it('verifies refund status via official GoKwik Verify Refund API (/v2/order/refund/verify)', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          statusCode: 200,
          statusMessage: 'Refund initiated',
          data: {
            refund_id: 'RKWIKPPBAZAYY3176643MP',
            amount: '1344.0',
            status: 'Initiated',
            reference_id: 'NA',
            created_at: '2026-11-16T10:00:00.000Z',
            refunded_at: 'NA',
          },
        },
      });

      const res = await gokwikService.verifyRefund('RKWIKPPBAZAYY3176643MP');
      expect(res.success).toBe(true);
      expect(res.refundId).toBe('RKWIKPPBAZAYY3176643MP');
      expect(res.amount).toBe(1344);
      expect(res.status).toBe('Initiated');
      expect(gkPost).toHaveBeenCalledWith('/v2/order/refund/verify', {
        refund_id: 'RKWIKPPBAZAYY3176643MP',
      });
    });

    it('posts refund amount and note to GoKwik update order endpoint when v3 path configured', async () => {
      config.gokwik.refundPath = '/v3/orders/update';
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            refund_id: 'rfnd_gk_555',
            refund_amount: 599,
            order_status: 'Cancelled',
          },
        },
      });

      const res = await gokwikService.processRefund(
        'YOUTH-1001',
        599,
        'Customer returned size M Kurta',
        { orderStatus: 'Cancelled' }
      );

      expect(res.success).toBe(true);
      expect(res.refundId).toBe('rfnd_gk_555');
      expect(res.message).toContain('Refund request initiated successfully');
      expect(gkPost).toHaveBeenCalledWith(
        '/v3/orders/update',
        {
          merchant_order_id: 'YOUTH-1001',
          refund_amount: 599,
          order_note: 'Customer returned size M Kurta',
          order_status: 'Cancelled',
        }
      );
    });

    it('handles refund failures and captures error message', async () => {
      config.gokwik.refundPath = '/v3/orders/update';
      gkPost.mockRejectedValueOnce({
        response: {
          status: 400,
          data: { error: 'Order cannot be refunded after 30 days' },
        },
      });

      const res = await gokwikService.processRefund(
        'YOUTH-1003',
        899,
        'Late return'
      );

      expect(res.success).toBe(false);
      expect(res.error).toContain('Order cannot be refunded after 30 days');
    });
  });

  describe('GoKwik Webhook Processing', () => {
    it('parses refund.successful and normalizes payload structure', () => {
      const webhookPayload = {
        event: 'refund.successful',
        entity: 'refund',
        data: {
          merchant_order_id: 'YOUTH-1001',
          refund_id: 'gk_rf_999',
          amount: 599,
          status: 'SUCCESS',
        },
      };

      const parsed = gokwikService.processWebhook(webhookPayload);
      expect(parsed.isRefund).toBe(true);
      expect(parsed.isPayment).toBe(false);
      expect(parsed.event).toBe('refund.successful');
      expect(parsed.merchantOrderId).toBe('YOUTH-1001');
      expect(parsed.refundId).toBe('gk_rf_999');
      expect(parsed.amount).toBe(599);
    });

    it('parses payment.successful and normalizes payload structure', () => {
      const webhookPayload = {
        event: 'payment.successful',
        entity: 'payment',
        data: {
          merchantReferenceId: 'YOUTH-1005',
          transactionPaymentId: 'pay_gk_888',
          amount: 1999,
          status: 'SUCCESS',
        },
      };

      const parsed = gokwikService.processWebhook(webhookPayload);
      expect(parsed.isPayment).toBe(true);
      expect(parsed.isRefund).toBe(false);
      expect(parsed.merchantOrderId).toBe('YOUTH-1005');
      expect(parsed.paymentId).toBe('pay_gk_888');
      expect(parsed.amount).toBe(1999);
    });
  });

  describe('RTO Predict API (/v2/rto/predict)', () => {
    it('successfully predicts LOW risk with allow_cod and risk score', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            request_id: 'req_rto_12345',
            risk_flag: 'Low Risk',
            risk_score: 15,
            risk_reason: 'High successful delivery propensity',
            recommendations: {
              allow_cod: true,
              incentivize_prepaid: false,
            },
          },
        },
      });

      const res = await gokwikService.predictRtoRisk({
        merchantOrderId: '#26YOU5999',
        totalPrice: 1299,
        paymentMethod: 'COD',
        customer: {
          firstName: 'Pawan',
          lastName: 'Shukla',
          phone: '9426279142',
          email: 'pawan@example.com',
        },
        shippingAddress: {
          firstName: 'Pawan',
          lastName: 'Shukla',
          address1: 'Plot 42, Green Avenue',
          city: 'Surat',
          state: 'Gujarat',
          postcode: '395007',
          phone: '9426279142',
        },
        lineItems: [
          {
            title: 'Classic Kurta Pajama',
            quantity: 1,
            price: 1299,
            sku: 'YTH-KRT-01',
          },
        ],
      });

      expect(res.success).toBe(true);
      expect(res.riskFlag).toBe('LOW');
      expect(res.riskScore).toBe(15);
      expect(res.riskReason).toBe('High successful delivery propensity');
      expect(res.allowCod).toBe(true);
      expect(res.incentivizePrepaid).toBe(false);
      expect(res.requestId).toBe('req_rto_12345');

      expect(gkPost).toHaveBeenCalledWith(
        '/v2/rto/predict',
        expect.objectContaining({
          order: expect.objectContaining({
            total: '1299',
            shipping_address: expect.objectContaining({
              city: 'Surat',
              postcode: '395007',
            }),
          }),
          customer: expect.objectContaining({
            phone: '9426279142',
          }),
        }),
        expect.objectContaining({
          headers: expect.objectContaining({
            appid: 'test_gk_app_id',
            appsecret: 'test_gk_app_secret',
            'gk-app-id': 'test_gk_app_id',
            'gk-app-secret': 'test_gk_app_secret',
          }),
        })
      );
    });

    it('identifies HIGH risk and restricts COD recommendation', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            request_id: 'req_rto_99999',
            risk_flag: 'High Risk',
            risk_score: 87,
            risk_reason: 'High RTO propensity detected in pin code & phone network',
            recommendations: {
              allow_cod: false,
              incentivize_prepaid: true,
            },
          },
        },
      });

      const res = await gokwikService.predictRtoRisk({
        merchantOrderId: '#26YOU6000',
        totalPrice: 2499,
        paymentMethod: 'COD',
        customer: {
          firstName: 'Suspicious',
          lastName: 'Buyer',
          phone: '9999999999',
        },
        shippingAddress: {
          firstName: 'Suspicious',
          address1: 'Somewhere far away',
          city: 'Remote City',
          state: 'State',
          postcode: '110001',
          phone: '9999999999',
        },
      });

      expect(res.success).toBe(true);
      expect(res.riskFlag).toBe('HIGH');
      expect(res.riskScore).toBe(87);
      expect(res.allowCod).toBe(false);
      expect(res.incentivizePrepaid).toBe(true);
    });

    it('identifies MEDIUM risk with moderate intent', async () => {
      gkPost.mockResolvedValueOnce({
        status: 200,
        data: {
          success: true,
          data: {
            risk_flag: 'Medium Risk',
            risk_score: 48,
            recommendations: {
              allow_cod: true,
              incentivize_prepaid: true,
            },
          },
        },
      });

      const res = await gokwikService.predictRtoRisk({
        merchantOrderId: '#26YOU6001',
        totalPrice: 899,
        paymentMethod: 'COD',
      });

      expect(res.success).toBe(true);
      expect(res.riskFlag).toBe('MEDIUM');
      expect(res.riskScore).toBe(48);
      expect(res.allowCod).toBe(true);
      expect(res.incentivizePrepaid).toBe(true);
    });

    it('returns error when GoKwik client is unconfigured', async () => {
      (gokwikService as any).client = null;
      (gokwikService as any).orderClient = null;

      const res = await gokwikService.predictRtoRisk({
        merchantOrderId: '#26YOU6002',
      });

      expect(res.success).toBe(false);
      expect(res.riskFlag).toBe('UNKNOWN');
      expect(res.error).toContain('not configured');
    });

    it('handles API network failure gracefully without throwing', async () => {
      gkPost.mockRejectedValueOnce({
        response: {
          status: 500,
          data: { message: 'Internal GoKwik Service Error' },
        },
      });

      const res = await gokwikService.predictRtoRisk({
        merchantOrderId: '#26YOU6003',
      });

      expect(res.success).toBe(false);
      expect(res.riskFlag).toBe('UNKNOWN');
      expect(res.error).toBe('Internal GoKwik Service Error');
    });
  });
});
