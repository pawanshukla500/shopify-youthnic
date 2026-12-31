import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/database/prisma', () => ({
  default: {
    notification: {
      create: vi.fn(async () => ({ id: 1 })),
      update: vi.fn(async () => ({})),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
    },
  },
}));

import { kwikengageService } from '../src/modules/whatsapp/kwikengage.service';
import notificationEngine from '../src/modules/notifications/notification.service';
import emailLogService from '../src/modules/email/email-log.service';
import resendService from '../src/modules/email/resend.service';
import { config } from '../src/config';
import prisma from '../src/database/prisma';

const order = {
  id: 0,
  customerName: 'Asha Test',
  customerPhone: '9000000000',
  shopifyOrderName: '#TEST1001',
  totalAmount: 999,
  paymentMethod: 'PREPAID',
} as any;

describe('customer WhatsApp updates go out as templates', () => {
  const post = vi.fn();

  beforeEach(() => {
    post.mockReset().mockResolvedValue({ data: { success: true, messageId: 'm1' } });
    config.kwikengage.apiKey = 'test_key';
    (kwikengageService as any).client = { post };
  });

  const templateSent = () => post.mock.calls[0][1].content.template;
  const values = () => templateSent().components.find((c: any) => c.type === 'body').parameters.map((p: any) => p.text);

  it('sends RTO as the RTO template, without inventing a reason', async () => {
    await notificationEngine.notifyRtoInitiated(order, 'AWB1');

    expect(post).toHaveBeenCalledTimes(1);
    expect(templateSent().template_id).toBe(config.kwikengage.templates.rtoInitiated);
    expect(values()).toEqual(['Asha Test', '#TEST1001', 'Delivery could not be completed', 'AWB1']);
    // Meta drops a template whose values arrive anywhere but the body component.
    expect(templateSent().parameters).toBeUndefined();
  });

  it('keeps line breaks and blanks out of template values', async () => {
    await kwikengageService.sendTemplateMessage(order.customerPhone, 'any_template', ['Stain on sleeve.\n\nPhotos   attached', '']);
    expect(values()).toEqual(['Stain on sleeve. Photos attached', '-']);
  });

  it('leaves confirmation and shipping to the KwikEngage flows, unless those are switched off', async () => {
    await notificationEngine.notifyOrderConfirmed(order);
    await notificationEngine.notifyOrderShipped(order, 'AWB1');
    expect(post).not.toHaveBeenCalled();

    config.kwikengage.flowOrderConfirmedActive = false;
    await notificationEngine.notifyOrderConfirmed(order);
    expect(templateSent().template_id).toBe(config.kwikengage.templates.orderConfirmed);
    config.kwikengage.flowOrderConfirmedActive = true;
  });

  it('uses the button-less refund template when there is no return page to link', async () => {
    // The reference update follows an earlier refund email.
    vi.spyOn(emailLogService, 'findDeliveredNotification').mockResolvedValue({ metadata: {} } as any);
    vi.spyOn(resendService, 'sendEmail').mockResolvedValue({ success: true, mode: 'SIMULATED' } as any);
    await notificationEngine.notifyRefundRrnUpdated(
      { ...order, customerEmail: 'asha@example.test' },
      { refundRrn: '000000000000', refundAmount: 999 } as any,
      null
    );
    expect(templateSent().template_id).toBe(config.kwikengage.templates.refundProcessed);
  });

  it('tells the customer once when the courier has not collected the parcel, retrying a failed send', async () => {
    const waiting = { status: 'CREATED', createdAt: new Date() };
    await notificationEngine.notifyForwardPickupDelayed(order, waiting);
    expect(templateSent().template_id).toBe(config.kwikengage.templates.forwardPickupFailed);
    expect(values()).toEqual(['Asha Test', '#TEST1001']);

    post.mockClear();
    vi.mocked(prisma.notification.findMany).mockResolvedValueOnce([{ status: 'FAILED' }] as any);
    await notificationEngine.notifyForwardPickupDelayed(order, waiting); // the first send failed: again
    expect(post).toHaveBeenCalledTimes(1);

    post.mockClear();
    vi.mocked(prisma.notification.findMany).mockResolvedValueOnce([{ status: 'SENT' }] as any);
    await notificationEngine.notifyForwardPickupDelayed(order, waiting); // already told
    vi.mocked(prisma.notification.findMany).mockResolvedValueOnce(Array(3).fill({ status: 'FAILED' }) as any);
    await notificationEngine.notifyForwardPickupDelayed(order, waiting); // gave up
    await notificationEngine.notifyForwardPickupDelayed(order, { status: 'IN_TRANSIT', createdAt: new Date() });
    await notificationEngine.notifyForwardPickupDelayed(order, {
      status: 'CREATED',
      createdAt: new Date(Date.now() - 8 * 86_400_000),
    });
    expect(post).not.toHaveBeenCalled();
  });

  it('quotes the returned value on the COD refund form, with its tracked link', async () => {
    const link = 'https://oms.example.test/r/test-token';
    await notificationEngine.notifyCodRefundDetailsRequest({ ...order, paymentMethod: 'COD' }, link, {
      skipEmail: true,
      amount: 333,
    });
    expect(values()).toEqual(['Asha Test', '#TEST1001', '333']);
    expect(post.mock.calls[0][1].meta_data.destination_urls).toEqual([link]);
  });

  it('keeps the paise in refund amounts', async () => {
    await notificationEngine.notifyRefundProcessed(order, 499.5, null, { refundRrn: '000000000000' });
    expect(templateSent().template_id).toBe(config.kwikengage.templates.refundProcessed);
    expect(values().slice(0, 3)).toEqual(['Asha Test', '#TEST1001', '499.50']);
    expect(values()[3]).toContain('RRN: 000000000000');
  });

  it('sends a late bank reference on WhatsApp once, even without an email address', async () => {
    const summary = { refundRrn: '000000000000', refundAmount: 769 } as any;
    await notificationEngine.notifyRefundRrnUpdated(order, summary, null);
    expect(values()[2]).toBe('769');

    post.mockClear();
    vi.mocked(prisma.notification.findFirst).mockResolvedValueOnce({ id: 1 } as any);
    await notificationEngine.notifyRefundRrnUpdated(order, summary, null);
    expect(post).not.toHaveBeenCalled();
  });

  it('does not confirm a ₹0 exchange replacement as a new order', async () => {
    await notificationEngine.notifyOrderConfirmed({ ...order, shopifyOrderName: '#TEST1001-EX-FWD', totalAmount: 0 });
    expect(post).not.toHaveBeenCalled();
  });
});
