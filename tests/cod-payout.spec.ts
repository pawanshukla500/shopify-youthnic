import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { db, shopify, axiosStub, gmail, notify } = vi.hoisted(() => ({
  db: {
    return: { findUnique: vi.fn(), update: vi.fn() },
    order: { updateMany: vi.fn() },
    refundPayout: { findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    accountTrailEvent: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn() },
    inboundEmail: { findMany: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  },
  shopify: { fetchOrderRefundData: vi.fn(), fetchOrder: vi.fn(), calculateReturnValue: vi.fn() },
  // create() is for the Shopify client built when the real module is imported for its helpers.
  axiosStub: { post: vi.fn(), get: vi.fn(), create: () => ({ interceptors: { request: { use: () => 0 }, response: { use: () => 0 } } }) },
  gmail: { sendThreadEmail: vi.fn() },
  notify: { notifyRefundProcessed: vi.fn(), notifyCodRefundDetailsRequest: vi.fn() },
}));

vi.mock('../src/database/prisma', () => ({ default: db }));
vi.mock('axios', () => ({ default: axiosStub }));
vi.mock('../src/modules/shopify/shopify.service', async (original) => ({ ...(await original<object>()), default: shopify }));
vi.mock('../src/modules/notifications/notification.service', () => ({ default: notify }));
vi.mock('../src/modules/whatsapp/whatsapp-gateway.service', () => ({
  default: { notifyOpsPickupProblem: vi.fn(async () => ({ success: true })), sendTextMessage: vi.fn() },
}));
vi.mock('../src/modules/support/support-gmail-sync.service', () => ({ default: gmail }));

import { config } from '../src/config';
import { payoutsEnabled, verifyWebhookSignature } from '../src/modules/payouts/cashfree.client';
import { approvalReason, namesMatch, payoutBlocker, payoutState, sendCodPayout } from '../src/modules/payouts/cod-payout.service';
import { encryptRefundDetails } from '../src/modules/returns/return-portal';
import { sendToOpenTicket } from '../src/modules/support/ticket-update';

const key = Buffer.alloc(32, 7);

/** A clean, received COD return of one of two pieces, with made-up customer details. */
function codReturn(details: Record<string, string> = { method: 'UPI', holder: 'ASHA RAO', upiId: 'asha@okaxis' }, over: any = {}) {
  return {
    id: 5,
    orderId: 9,
    isExchange: false,
    returnReason: 'Size issue',
    returnStatus: 'RECEIVED',
    refundStatus: 'NONE',
    refundAmount: null,
    qcStatus: 'APPROVED',
    issueDecision: null,
    receivedAt: new Date(),
    pickedUpAt: new Date(),
    payouts: [],
    refundDetails: { encrypted: encryptRefundDetails(details, key), purgedAt: null, masked: 'masked', updatedAt: new Date() },
    items: [{ quantity: 1, orderItem: { id: 1, title: 'Kurta', quantity: 1 } }],
    order: {
      id: 9,
      shopifyOrderId: '999',
      shopifyOrderName: '#TEST1001',
      customerName: 'Asha Rao',
      customerPhone: '+910000000001',
      paymentMethod: 'COD',
      paymentGateway: 'cash_on_delivery',
      financialStatus: 'pending',
      status: 'RETURN_RECEIVED',
      deliveredAt: new Date(),
      totalAmount: 1000,
      items: [{ quantity: 1 }, { quantity: 1 }],
    },
    ...over,
  } as any;
}

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(config.cashfree, {
    clientId: 'id', clientSecret: 'secret', env: 'sandbox', publicKey: '', payoutsEnabled: true,
    autoPayoutLimit: 5000, dailyPayoutLimit: 25000,
  });
  config.returnPortal.refundDetailsKey = key.toString('base64');
  db.order.updateMany.mockResolvedValue({ count: 1 });
  db.refundPayout.findFirst.mockResolvedValue(null);
  db.refundPayout.findMany.mockResolvedValue([]);
  db.refundPayout.create.mockImplementation(async ({ data }: any) => ({ id: 1, ...data }));
  db.refundPayout.updateMany.mockResolvedValue({ count: 1 });
  db.accountTrailEvent.findFirst.mockResolvedValue(null);
  db.accountTrailEvent.findMany.mockResolvedValue([]);
  db.accountTrailEvent.create.mockResolvedValue({ id: 1 });
  db.return.update.mockResolvedValue({});
  shopify.fetchOrderRefundData.mockResolvedValue({ refunds: [] });
  shopify.fetchOrder.mockResolvedValue({ line_items: [{ id: 11, title: 'Kurta', quantity: 1 }] });
  shopify.calculateReturnValue.mockResolvedValue(499);
});

describe('sendCodPayout', () => {
  it('saves the transfer_id before calling Cashfree, pays only the returned piece, and never re-sends on a lost answer', async () => {
    db.return.findUnique.mockResolvedValue(codReturn());
    axiosStub.post.mockRejectedValue(new Error('timeout'));

    const outcome = await sendCodPayout(5);

    expect(outcome.status).toBe('PENDING');
    expect(shopify.calculateReturnValue).toHaveBeenCalledWith('999', [{ lineItemId: 11, quantity: 1 }], false);
    expect(axiosStub.post).toHaveBeenCalledTimes(1);
    expect(axiosStub.post.mock.calls[0][1]).toMatchObject({ transfer_id: 'YNR5A1', transfer_amount: 499, transfer_mode: 'upi' });
    expect(db.refundPayout.create.mock.invocationCallOrder[0]).toBeLessThan(axiosStub.post.mock.invocationCallOrder[0]);
    expect(db.refundPayout.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1, status: 'SENDING' }, data: expect.objectContaining({ status: 'PENDING' }) })
    );
  });

  it('sends nothing while another transfer for the order is open', async () => {
    db.return.findUnique.mockResolvedValue(codReturn());
    db.refundPayout.findFirst.mockResolvedValue({ transferId: 'YNR5A1', status: 'PENDING', createdAt: new Date() });

    expect((await sendCodPayout(5)).status).toBe('BLOCKED');
    expect(axiosStub.post).not.toHaveBeenCalled();
  });

  it('holds a bank account for an admin, who can then send it', async () => {
    const bank = { method: 'BANK', holder: 'Asha Rao', accountNumber: '000011112222', ifsc: 'TEST0000001' };
    db.return.findUnique.mockResolvedValue(codReturn(bank));
    axiosStub.post.mockRejectedValue(new Error('timeout'));

    expect((await sendCodPayout(5)).status).toBe('NEEDS_APPROVAL');
    expect(axiosStub.post).not.toHaveBeenCalled();
    expect(db.return.update.mock.calls[0][0].data.errorMessage).toMatch(/^Cashfree payout waiting for approval/);

    expect((await sendCodPayout(5, { email: 'admin@example.com' })).status).toBe('PENDING');
    expect(axiosStub.post.mock.calls[0][1]).toMatchObject({ transfer_mode: 'imps' });
  });

  it('stays off when production keys meet a test server, or sandbox keys a production one', () => {
    config.cashfree.env = 'production';
    expect(payoutsEnabled()).toBe(false);
    const nodeEnv = config.nodeEnv;
    config.cashfree.env = 'sandbox';
    config.nodeEnv = 'production';
    expect(payoutsEnabled()).toBe(false);
    config.nodeEnv = nodeEnv;
    expect(payoutsEnabled()).toBe(true);
  });
});

describe('payout rules', () => {
  it('never pays exchanges, online payments, unchecked or held returns', () => {
    const order = codReturn().order;
    expect(payoutBlocker(codReturn())).toBeNull();
    expect(payoutBlocker(codReturn(undefined, { isExchange: true }))).toMatch(/exchange/i);
    expect(payoutBlocker(codReturn(undefined, { order: { ...order, paymentMethod: 'Prepaid', paymentGateway: 'phonepe' } }))).toMatch(/online/);
    expect(payoutBlocker(codReturn(undefined, { qcStatus: 'PARTIAL' }))).toMatch(/warehouse check/);
    expect(payoutBlocker(codReturn(undefined, { issueDecision: 'HOLD' }))).toMatch(/hold/);
    expect(payoutBlocker(codReturn(undefined, { items: [] }))).toMatch(/pieces/);
  });

  it('asks a person for an unverified or different name, a large amount or an old parcel', () => {
    const upi = (holder: string) => ({ method: 'UPI', holder });
    expect(namesMatch('MRS ASHA R', 'Asha Rao')).toBe(true);
    expect(approvalReason(codReturn(), 499, upi('ASHA RAO'))).toBeNull();
    expect(approvalReason(codReturn(), 499, upi(''))).toMatch(/verified/);
    expect(approvalReason(codReturn(), 499, upi('Vikram Shah'))).toMatch(/does not match/);
    expect(approvalReason(codReturn(), 6000, upi('ASHA RAO'))).toMatch(/limit/);
    expect(approvalReason(codReturn(undefined, { receivedAt: new Date(Date.now() - 8 * 86400_000) }), 499, upi('ASHA RAO'))).toMatch(/days ago/);
  });

  it('counts only SUCCESS + COMPLETED as paid', () => {
    expect(payoutState({ status: 'SUCCESS', status_code: 'COMPLETED' })).toBe('PAID');
    expect(payoutState({ status: 'SUCCESS', status_code: 'SENT_TO_BENEFICIARY' })).toBe('PENDING');
    expect(payoutState({ status: 'APPROVAL_PENDING' })).toBe('PENDING');
    expect(payoutState({ status: 'REJECTED' })).toBe('FAILED');
    expect(payoutState({ status: 'REVERSED' })).toBe('REVERSED');
  });

  it('accepts only a webhook signed with the client secret', () => {
    const body = '{"type":"TRANSFER_SUCCESS"}';
    const signature = createHmac('sha256', 'secret').update(`1700000000${body}`).digest('base64');
    expect(verifyWebhookSignature(body, '1700000000', signature)).toBe(true);
    expect(verifyWebhookSignature(`${body} `, '1700000000', signature)).toBe(false);
    expect(verifyWebhookSignature(body, '1700000000', '')).toBe(false);
  });
});

describe('sendToOpenTicket', () => {
  const order = { id: 9, shopifyOrderName: '#TEST1001', customerEmail: 'asha@example.com' };
  const ticket = { id: 3, fromEmail: 'asha@example.com', subject: 'Return', aiAnalysis: { gmailThreadId: 't1' } };

  it('writes into the open thread of the order’s own address, once per reference', async () => {
    db.inboundEmail.findMany.mockResolvedValue([ticket]);
    db.inboundEmail.findUnique.mockResolvedValue(ticket);
    db.inboundEmail.update.mockResolvedValue({});
    gmail.sendThreadEmail.mockResolvedValue({ gmailMessageId: 'm1', fromEmail: 'care@example.com' });

    expect(await sendToOpenTicket(order, 'Refund sent. RRN123', 'RRN123')).toBe(true);
    expect(gmail.sendThreadEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'asha@example.com', threadId: 't1' }));
    expect(db.inboundEmail.findMany.mock.calls[0][0].where.fromEmail).toEqual({ equals: 'asha@example.com', mode: 'insensitive' });
  });

  it('keeps a reply saved while the update was sending', async () => {
    db.inboundEmail.findMany.mockResolvedValue([ticket]);
    db.inboundEmail.findUnique.mockResolvedValue({
      ...ticket,
      aiAnalysis: { gmailThreadId: 't1', threadMessages: [{ id: 'mid-send', direction: 'INBOUND', body: 'One more thing' }] },
    });
    db.inboundEmail.update.mockResolvedValue({});
    gmail.sendThreadEmail.mockResolvedValue({ gmailMessageId: 'm2', fromEmail: 'care@example.com' });

    await sendToOpenTicket(order, 'Refund sent.');
    const saved = db.inboundEmail.update.mock.calls.at(-1)![0].data.aiAnalysis.threadMessages;
    expect(saved.map((m: any) => m.id)).toEqual(['mid-send', 'm2']);
  });

  it('says no when there is no thread or the send fails, so WhatsApp is used', async () => {
    db.inboundEmail.findMany.mockResolvedValue([]);
    expect(await sendToOpenTicket(order, 'x')).toBe(false);
    db.inboundEmail.findMany.mockResolvedValue([ticket]);
    gmail.sendThreadEmail.mockRejectedValue(new Error('not connected'));
    expect(await sendToOpenTicket(order, 'x')).toBe(false);
  });
});
