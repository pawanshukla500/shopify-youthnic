/**
 * Customer return portal: signed links, pickup responses, encrypted COD refund
 * details with the UPI name lookup, audited staff reveal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import axios from 'axios';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub, notifyStub, delhiveryStub } = vi.hoisted(() => ({
  prismaStub: {
    order: { updateMany: vi.fn() },
    return: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    customerRefundDetails: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    accountTrailEvent: { create: vi.fn(), findFirst: vi.fn() },
    syncLog: { create: vi.fn() },
  },
  notifyStub: { notifyCodRefundDetailsRequest: vi.fn(), notifyReturnPickupIssue: vi.fn() },
  delhiveryStub: { ndrAction: vi.fn() },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/notifications/notification.service', () => ({ default: notifyStub }));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));

import { config } from '../src/config';
import { codPortalLinkFor, orderPortalLink, redactLoggedUrl, returnPortalLink, signOrderPortalToken, signPortalToken, verifyPortalTarget, verifyPortalToken } from '../src/modules/returns/portal-link';
import {
  buildPortalView,
  decryptRefundDetails,
  encryptRefundDetails,
  normalizeRefundDetails,
  normalizeUpiId,
  previewUpiName,
  UPI_LOOKUP_LIMIT,
  UPI_SAVE_LOOKUP_LIMIT,
  requestCodRefundDetails,
  revealRefundDetails,
  submitPickupResponse,
  submitRefundDetails,
  validatePickupDate,
} from '../src/modules/returns/return-portal';
import { UPI_PATTERN, isUpiReadyForPreview, upiFormatError } from '../frontend/src/shared/lib';
import returnService, { withCustomerContact } from '../src/modules/returns/return.service';

const KEY = randomBytes(32);
const NOW = Date.parse('2026-12-01T06:00:00Z');

function record(over: Record<string, unknown> = {}) {
  return {
    id: 7,
    orderId: 1,
    returnStatus: 'PICKUP_SCHEDULED',
    refundStatus: 'NONE',
    isExchange: false,
    issueDecision: null,
    pickupIssue: 'Courier: Pickup Failed',
    pickupCustomerResponse: null,
    returnWaybillNumber: '3010',
    carrier: 'Delhivery',
    refundDetails: null,
    order: {
      shopifyOrderName: '#26YOU6301',
      customerName: 'Riya Shah',
      customerPhone: '+91 98765 43210',
      customerPincode: '395002',
      paymentMethod: 'COD',
      financialStatus: 'pending',
      status: 'RETURN_REQUESTED',
    },
    ...over,
  };
}

beforeEach(() => {
  for (const group of [...Object.values(prismaStub), notifyStub, delhiveryStub]) {
    for (const fn of Object.values(group)) (fn as any).mockReset();
  }
  config.returnPortal.secret = 'test-portal-secret';
  config.returnPortal.refundDetailsKey = KEY.toString('base64');
  config.easebuzz.verifyKey = '';
  config.easebuzz.verifySalt = '';
  vi.restoreAllMocks();
  prismaStub.return.update.mockResolvedValue({});
  prismaStub.return.updateMany.mockResolvedValue({ count: 1 });
  prismaStub.accountTrailEvent.create.mockResolvedValue({ id: 1 });
  prismaStub.customerRefundDetails.create.mockImplementation(async ({ data }: any) => ({ ...data, updatedAt: new Date() }));
});

const token = () => signPortalToken(7)!;

describe('signed portal links', () => {
  it('accepts its own token and rejects tampered, foreign or expired ones', () => {
    const t = signPortalToken(7, NOW)!;
    expect(verifyPortalToken(t, NOW)).toBe(7);
    expect(verifyPortalToken(t.replace(/^7\./, '8.'), NOW)).toBeNull();
    expect(verifyPortalToken(t, NOW, 'another-secret')).toBeNull();
    expect(verifyPortalToken(t, NOW + 31 * 86400_000)).toBeNull();
    expect(verifyPortalToken('7.9999999999.short', NOW)).toBeNull();
  });

  it('masks link tokens and secrets before a URL is logged', () => {
    expect(redactLoggedUrl('/r/7.1893456000.abcDEF_-123')).toBe('/r/[REDACTED]');
    expect(redactLoggedUrl('/api/portal/returns/7.1893456000.abc/pickup')).toBe('/api/portal/returns/[REDACTED]/pickup');
    expect(redactLoggedUrl('https://oms.example/r/7.1.abc')).toBe('https://oms.example/r/[REDACTED]');
    expect(redactLoggedUrl('/webhooks/x?secret=abc&a=1')).toBe('/webhooks/x?secret=[REDACTED]&a=1');
    expect(redactLoggedUrl('/returns?tab=ISSUE')).toBe('/returns?tab=ISSUE');
  });

  it('sends no link when the portal secret is not configured', () => {
    config.returnPortal.secret = '';
    expect(returnPortalLink(7)).toBeNull();
    expect(verifyPortalToken(signPortalToken(7, NOW, 'x')!, NOW)).toBeNull();
  });
});

describe('refund details validation and encryption', () => {
  it('masks UPI and bank details and rejects bad input', () => {
    expect(normalizeRefundDetails({ method: 'UPI', upiId: 'Riya.Shah@OkAxis' }, 'Riya Shah').masked).toBe('Riya Shah · UPI ri••••@okaxis');
    const bank = normalizeRefundDetails({ method: 'BANK', accountHolder: 'Riya Shah', accountNumber: '123456789012', accountNumberConfirm: '123456789012', ifsc: 'hdfc0001234' });
    expect(bank).toMatchObject({ ifsc: 'HDFC0001234', masked: 'Riya Shah · HDFC0001234 ••••9012' });
    expect(() => normalizeRefundDetails({ method: 'UPI', accountHolder: 'Riya', upiId: 'not-a-upi' })).toThrow(/valid UPI ID/);
    expect(() => normalizeRefundDetails({ method: 'BANK', accountHolder: 'Riya', accountNumber: '123456789', accountNumberConfirm: '123456780', ifsc: 'HDFC0001234' })).toThrow(/do not match/);
    expect(() => normalizeRefundDetails({ method: 'BANK', accountHolder: 'Riya', accountNumber: '123456789', ifsc: 'HDFC1001234' })).toThrow(/IFSC/);
    expect(() => normalizeRefundDetails({ method: 'BANK', accountHolder: '<script>', accountNumber: '123456789', ifsc: 'HDFC0001234' })).toThrow(/holder name/);
    // For UPI, typed names are ignored: only the looked-up one is stored.
    expect(normalizeRefundDetails({ method: 'UPI', accountHolder: 'Someone Else', upiId: 'riya@okaxis' })).toMatchObject({ holder: '', masked: 'UPI ri••••@okaxis' });
  });

  it('rejects partial UPI handle prefixes while accepting valid Indian UPI handles', () => {
    for (const partial of ['riya@ok', 'riya@ax', 'riya@ok.', 'riya@ok-', 'riya@a..b', 'a@ybl', 'not-a-upi']) {
      expect(UPI_PATTERN.test(partial), partial).toBe(false);
      expect(isUpiReadyForPreview(partial), partial).toBe(false);
      expect(() => normalizeUpiId(partial), partial).toThrow(/valid UPI ID/);
    }
    // Incomplete Google Pay handle prefixes block preview & submit and show a targeted completion error on blur/submit.
    for (const typingGpay of ['riya@oka', 'riya@okh', 'name@okhdfc', 'riya@oks']) {
      expect(isUpiReadyForPreview(typingGpay), typingGpay).toBe(false);
      expect(upiFormatError(typingGpay), typingGpay).toMatch(/Finish the Google Pay handle/i);
    }
    expect(upiFormatError('riya@ok')).toMatch(/valid UPI ID/i);
    expect(upiFormatError('')).toBe('');
    for (const valid of [
      'name@okhdfcbank',
      'name@okaxis',
      'name@okicici',
      'name@oksbi',
      '9876543210@ybl',
      'name@ibl',
      'name@axl',
      'name@paytm',
      'name@upi',
      'name@axisbank',
    ]) {
      expect(UPI_PATTERN.test(valid), valid).toBe(true);
      expect(isUpiReadyForPreview(valid), valid).toBe(true);
      expect(upiFormatError(valid), valid).toBe('');
      expect(normalizeUpiId(valid), valid).toBe(valid);
    }
  });

  it('round-trips through AES-GCM, and a tampered blob does not decrypt', () => {
    const blob = encryptRefundDetails({ upiId: 'riya@okaxis' }, KEY);
    expect(blob).not.toContain('riya');
    expect(decryptRefundDetails(blob, KEY)).toEqual({ upiId: 'riya@okaxis' });
    const parts = blob.split(':');
    parts[3] = Buffer.from('tampered').toString('base64');
    expect(() => decryptRefundDetails(parts.join(':'), KEY)).toThrow();
  });

  it('accepts a pickup date only within the next 7 days (India time)', () => {
    const now = new Date(NOW);
    expect(validatePickupDate('2026-12-03', now)).toBe('2026-12-03');
    expect(() => validatePickupDate('2026-11-30', now)).toThrow(/next 7 days/);
    expect(() => validatePickupDate('2026-12-09', now)).toThrow(/next 7 days/);
  });
});

describe('partial return', () => {
  it('lists only the pieces coming back', () => {
    const base = record();
    const view = buildPortalView(
      record({
        order: { ...base.order, items: [{ title: 'Blue Kurta', quantity: 1 }, { title: 'Red Kurta', quantity: 2 }] },
        items: [{ quantity: 1, orderItem: { title: 'Red Kurta', quantity: 2 } }],
      }) as any
    );
    expect(view.items.map((i: any) => [i.title, i.quantity])).toEqual([['Red Kurta', 1]]);
  });
});

describe('pickup response', () => {
  it('needs nothing but the signed link', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record());
    const view = await submitPickupResponse(token(), { action: 'CONFIRM_AVAILABLE' });
    expect(view.pickup.response?.action).toBe('CONFIRM_AVAILABLE');
  });

  it('stores a new address and audits it without the address text', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record());
    const view = await submitPickupResponse(token(), {
      action: 'UPDATE_CONTACT',
      address: '12 Ring Road, Near City Light, Surat',
      pincode: '395007',
    });
    const saved = prismaStub.return.update.mock.calls.find((c: any) => c[0].data.pickupCustomerResponse)![0].data.pickupCustomerResponse;
    expect(saved).toMatchObject({ action: 'UPDATE_CONTACT', address: '12 Ring Road, Near City Light, Surat', pincode: '395007' });
    const audit = prismaStub.accountTrailEvent.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ eventType: 'PICKUP_CUSTOMER_RESPONSE', actorType: 'EXTERNAL' });
    expect(JSON.stringify(audit)).not.toContain('Ring Road');
    expect(view.pickup.response?.action).toBe('UPDATE_CONTACT');
  });

  it('refuses once the parcel is picked up', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ returnStatus: 'IN_TRANSIT' }));
    await expect(submitPickupResponse(token(), { action: 'CONFIRM_AVAILABLE' })).rejects.toMatchObject({ status: 409 });
  });

  it('an invalid link reveals nothing', async () => {
    await expect(submitPickupResponse('7.123.bad', { action: 'CONFIRM_AVAILABLE' })).rejects.toMatchObject({ status: 404 });
    expect(prismaStub.return.findUnique).not.toHaveBeenCalled();
  });
});

describe('COD refund details', () => {
  const bank = { method: 'BANK', accountHolder: 'Riya Shah', accountNumber: '123456789012', accountNumberConfirm: '123456789012', ifsc: 'HDFC0001234' };

  it('stores them encrypted and audits only the masked label', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ returnStatus: 'REFUND_PENDING' }));
    const view = await submitRefundDetails(token(), bank);
    const { data: create } = prismaStub.customerRefundDetails.create.mock.calls[0][0];
    expect(create.encrypted).not.toContain('123456789012');
    expect(decryptRefundDetails(create.encrypted, KEY)).toMatchObject({ accountNumber: '123456789012', ifsc: 'HDFC0001234' });
    expect(JSON.stringify(prismaStub.accountTrailEvent.create.mock.calls[0][0])).not.toContain('123456789012');
    expect(view.refund.shared?.masked).toBe('Riya Shah · HDFC0001234 ••••9012');
  });

  it('is refused for prepaid, exchange or refunded returns, and when no key is set', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ order: { ...record().order, paymentMethod: 'Prepaid' } }));
    await expect(submitRefundDetails(token(), bank)).rejects.toMatchObject({ status: 409 });
    prismaStub.return.findUnique.mockResolvedValue(record({ isExchange: true }));
    await expect(submitRefundDetails(token(), bank)).rejects.toMatchObject({ status: 409 });
    prismaStub.return.findUnique.mockResolvedValue(record({ refundStatus: 'PROCESSED' }));
    await expect(submitRefundDetails(token(), bank)).rejects.toMatchObject({ status: 409 });
    expect(prismaStub.customerRefundDetails.create).not.toHaveBeenCalled();
    config.returnPortal.refundDetailsKey = '';
    await expect(submitRefundDetails(token(), bank)).rejects.toMatchObject({ status: 503 });
  });

  it('staff reveal decrypts and is audited; deleted details stay deleted', async () => {
    prismaStub.customerRefundDetails.findUnique.mockResolvedValue({
      method: 'UPI',
      masked: 'Riya Shah · UPI ri••••@okaxis',
      encrypted: encryptRefundDetails({ method: 'UPI', holder: 'Riya Shah', upiId: 'riya@okaxis' }, KEY),
      returnObj: { orderId: 1 },
    });
    await expect(revealRefundDetails(7, null)).rejects.toMatchObject({ status: 401 });
    const details = await revealRefundDetails(7, { uid: 'u1', email: 'ops@youthnic.com' });
    expect(details.upiId).toBe('riya@okaxis');
    expect(prismaStub.accountTrailEvent.create.mock.calls.at(-1)[0].data).toMatchObject({ eventType: 'REFUND_DETAILS_VIEWED', actorEmail: 'ops@youthnic.com' });

    prismaStub.customerRefundDetails.findUnique.mockResolvedValue({ masked: 'x', encrypted: null, returnObj: { orderId: 1 } });
    await expect(revealRefundDetails(7, { uid: 'u1' })).rejects.toMatchObject({ status: 410 });
  });

  it('produces one permanent deterministic link per order and verifies it', () => {
    const t1 = signOrderPortalToken(123)!;
    const t2 = signOrderPortalToken(123)!;
    expect(t1).toBe(t2);
    expect(t1).toMatch(/^o\.123\.[A-Za-z0-9_-]{43}$/);
    expect(verifyPortalTarget(t1)).toEqual({ kind: 'order', id: 123 });
    expect(verifyPortalTarget(t1.replace('o.123.', 'o.124.'))).toBeNull();
    expect(orderPortalLink(123)).toBe(orderPortalLink(123));
    expect(orderPortalLink(123)).toContain('/r/o.123.');
    expect(redactLoggedUrl('/r/o.123.abcDEF_-123')).toBe('/r/[REDACTED]');
  });

  it('locks COD payout details after one submission and exposes highlighted RRN fields', async () => {
    const lockedRec = record({
      refundStatus: 'PROCESSED',
      refundAmount: 769,
      refundRrn: '104519502377',
      refundArn: 'RVL9Z7IJ39',
      refundSource: 'UPI ra••••@okaxis',
      issueReason: 'Manual COD UPI refund processed',
      refundDetails: { method: 'UPI', masked: 'Naina · UPI na••••@okaxis', encrypted: 'v1:x:y:z', purgedAt: null, updatedAt: new Date() },
    });
    prismaStub.return.findFirst.mockResolvedValue(lockedRec);
    const view = buildPortalView(lockedRec as any);
    expect(view.refund).toMatchObject({
      detailsLocked: true,
      canShareDetails: false,
      amount: 769,
      rrn: '104519502377',
      arn: 'RVL9Z7IJ39',
      referenceNote: 'Manual COD UPI refund processed',
    });

    // Second submission on an open return with details already saved is blocked with 409.
    const openLocked = record({
      returnStatus: 'IN_TRANSIT',
      refundDetails: { method: 'UPI', masked: 'Naina · UPI na••••@okaxis', encrypted: 'v1:x:y:z', purgedAt: null, updatedAt: new Date() },
    });
    prismaStub.return.findFirst.mockResolvedValue(openLocked);
    await expect(
      submitRefundDetails(signOrderPortalToken(1)!, { method: 'UPI', upiId: 'new@okaxis' })
    ).rejects.toMatchObject({ status: 409 });
  });

  it('asks the COD customer for details once, with the signed link', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ id: 7, orderId: 1, order: record().order, refundAmount: 499 });
    expect(await requestCodRefundDetails(7)).toBe(true);
    expect(prismaStub.return.updateMany).toHaveBeenCalledWith({
      where: { id: 7, refundDetailsRequestedAt: null, isExchange: false, refundDetails: { is: null } },
      data: { refundDetailsRequestedAt: expect.any(Date) },
    });
    expect(notifyStub.notifyCodRefundDetailsRequest).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/\/r\/o\.1\./), {
      amount: 499,
    });

    prismaStub.return.updateMany.mockResolvedValue({ count: 0 });
    expect(await requestCodRefundDetails(7)).toBe(false);
    expect(notifyStub.notifyCodRefundDetailsRequest).toHaveBeenCalledTimes(1);
  });
});

describe('UPI name lookup', () => {
  const answer = (data: Record<string, unknown>) => ({ data: { success: true, data: { status: 'success', ...data } } });
  const open = () => prismaStub.return.findUnique.mockResolvedValue(record({ returnStatus: 'REFUND_PENDING' }));
  const stored = () => decryptRefundDetails(prismaStub.customerRefundDetails.create.mock.calls[0][0].data.encrypted, KEY);
  const configure = () => {
    config.easebuzz.verifyKey = 'vk';
    config.easebuzz.verifySalt = 'vs';
  };

  it('takes the UPI ID without a name when the lookup is not set up', async () => {
    open();
    const post = vi.spyOn(axios, 'post');
    expect(await previewUpiName(token(), { upiId: 'plain@okaxis' })).toEqual({ name: null });
    const view = await submitRefundDetails(token(), { method: 'UPI', upiId: 'plain@okaxis' });
    expect(view.refund.shared?.masked).toBe('UPI pl••••@okaxis');
    expect(post).not.toHaveBeenCalled();
  });

  it('shows the registered name and saves it, paying for one call', async () => {
    configure();
    open();
    const post = vi.spyOn(axios, 'post').mockResolvedValue(answer({ is_valid: true, vpa_holder_name: 'RIYA  SHAH' }));
    expect(await previewUpiName(token(), { upiId: 'Riya@okaxis' })).toEqual({ name: 'RIYA SHAH' });
    await submitRefundDetails(token(), { method: 'UPI', upiId: 'riya@okaxis', accountHolder: 'Someone Else' });
    expect(stored()).toMatchObject({ upiId: 'riya@okaxis', holder: 'RIYA SHAH' });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      'https://api.easebuzz.in/verify/v1/vpa/',
      { key: 'vk', vpa: 'riya@okaxis' },
      expect.objectContaining({ headers: { Authorization: createHash('sha512').update('vk|riya@okaxis|vs').digest('hex') } })
    );
  });

  it('refuses a UPI ID that does not exist, and saves nothing', async () => {
    configure();
    open();
    vi.spyOn(axios, 'post').mockResolvedValue(answer({ is_valid: false }));
    await expect(previewUpiName(token(), { upiId: 'nobody@okaxis' })).rejects.toThrow(/could not find this UPI ID/);
    await expect(submitRefundDetails(token(), { method: 'UPI', upiId: 'nobody@okaxis' })).rejects.toThrow(/could not find this UPI ID/);
    expect(prismaStub.customerRefundDetails.create).not.toHaveBeenCalled();
  });

  it('allows transient lookup timeouts, stops previews at the preview limit, and fails closed on save when verification limit is exhausted', async () => {
    configure();
    open();
    // Seed a verified preview inside this test so the cache assertion below is self-contained.
    const post = vi.spyOn(axios, 'post').mockResolvedValueOnce(answer({ is_valid: true, vpa_holder_name: 'CACHED USER' }));
    expect(await previewUpiName(token(), { upiId: 'cached@okaxis' })).toEqual({ name: 'CACHED USER' });

    post.mockRejectedValue(new Error('timeout'));
    expect(await previewUpiName(token(), { upiId: 'down@okaxis' })).toEqual({ name: null });
    await submitRefundDetails(token(), { method: 'UPI', upiId: 'down@okaxis' });
    expect(stored()).toMatchObject({ upiId: 'down@okaxis', holder: '' });

    // Once the lookup limit is exhausted, previews return null and saving an unverified UPI fails closed.
    prismaStub.customerRefundDetails.create.mockClear();
    prismaStub.return.updateMany.mockResolvedValue({ count: 0 });
    expect(await previewUpiName(token(), { upiId: 'eleventh@okaxis' })).toEqual({ name: null });
    expect(prismaStub.return.updateMany).toHaveBeenLastCalledWith({
      where: { id: 7, portalUpiLookups: { lt: UPI_LOOKUP_LIMIT } },
      data: { portalUpiLookups: { increment: 1 } },
    });
    expect(post).toHaveBeenCalledTimes(3);
    await expect(submitRefundDetails(token(), { method: 'UPI', upiId: 'eleventh@okaxis' })).rejects.toMatchObject({
      status: 429,
      message: expect.stringMatching(/UPI verification limit reached/i),
    });
    expect(prismaStub.customerRefundDetails.create).not.toHaveBeenCalled();

    // A UPI already verified in preview can still be saved from cache even if the quota is exhausted.
    await submitRefundDetails(token(), { method: 'UPI', upiId: 'cached@okaxis' });
    expect(prismaStub.customerRefundDetails.create).toHaveBeenCalledTimes(1);
    expect(decryptRefundDetails(prismaStub.customerRefundDetails.create.mock.calls[0][0].data.encrypted, KEY)).toMatchObject({
      upiId: 'cached@okaxis',
      holder: 'CACHED USER',
    });
  });

  it('still checks the saved UPI ID after the previews are used up', async () => {
    configure();
    open();
    prismaStub.return.updateMany.mockImplementation(async ({ where }: any) => ({ count: where.portalUpiLookups.lt > UPI_LOOKUP_LIMIT ? 1 : 0 }));
    vi.spyOn(axios, 'post').mockResolvedValue(answer({ is_valid: false }));
    expect(await previewUpiName(token(), { upiId: 'spent@okaxis' })).toEqual({ name: null });
    await expect(submitRefundDetails(token(), { method: 'UPI', upiId: 'spent@okaxis' })).rejects.toThrow(/could not find this UPI ID/);
    expect(prismaStub.return.updateMany).toHaveBeenLastCalledWith({
      where: { id: 7, portalUpiLookups: { lt: UPI_SAVE_LOOKUP_LIMIT } },
      data: { portalUpiLookups: { increment: 1 } },
    });
  });

  it('keeps the first of two parallel submissions', async () => {
    open();
    prismaStub.customerRefundDetails.create.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
    await expect(submitRefundDetails(token(), { method: 'UPI', upiId: 'second@okaxis' })).rejects.toMatchObject({ status: 409 });

    // Same for a row whose details were emptied: replaced only if nobody got there first.
    const updatedAt = new Date(NOW);
    prismaStub.return.findUnique.mockResolvedValue(
      record({ returnStatus: 'REFUND_PENDING', refundDetails: { method: 'UPI', masked: 'x', encrypted: null, purgedAt: updatedAt, updatedAt } })
    );
    prismaStub.customerRefundDetails.updateMany.mockResolvedValue({ count: 0 });
    await expect(submitRefundDetails(token(), { method: 'UPI', upiId: 'second@okaxis' })).rejects.toMatchObject({ status: 409 });
    expect(prismaStub.customerRefundDetails.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { returnId: 7, updatedAt } }));
  });
});

describe('who gets the refund form link', () => {
  const order = { id: 1, customerEmail: 'Riya@Example.com', customerPhone: '+91 98765 43210' };

  it('gives it only to the email or phone on the order', () => {
    expect(codPortalLinkFor(order, 7, 'riya@example.com')).toContain('/r/o.1.');
    expect(codPortalLinkFor(order, 7, '919876543210')).toContain('/r/o.1.');
    for (const other of ['someone@example.com', '9999999999', '', undefined]) expect(codPortalLinkFor(order, 7, other)).toBeNull();
    expect(codPortalLinkFor({ id: 1 }, 7, 'riya@example.com')).toBeNull();
    expect(codPortalLinkFor(order, undefined, 'riya@example.com')).toBeNull();
  });
});

describe('staff actions use what the customer said', () => {
  it('a re-raised pickup is booked at the new phone and address', () => {
    const order = { customerPhone: '9000000000', customerAddress: 'Old', customerPincode: '395002' };
    expect(withCustomerContact(order, { action: 'UPDATE_CONTACT', phone: '9876543210', address: 'New road', pincode: '395007' })).toEqual({
      customerPhone: '9876543210',
      customerAddress: 'New road',
      customerPincode: '395007',
    });
    expect(withCustomerContact(order, { action: 'RESCHEDULE', preferredDate: '2026-12-03' })).toBe(order);
  });

  it('reschedule sends the new phone/address to Delhivery first, and refuses a new pincode', async () => {
    const stuck = {
      ...record({ createdAt: new Date(), pickupCustomerResponse: { action: 'UPDATE_CONTACT', phone: '9876543210', address: '12 Ring Road', pincode: '395002' } }),
      items: [],
    };
    prismaStub.return.findUnique.mockResolvedValue(stuck);
    delhiveryStub.ndrAction.mockResolvedValue({ success: true });
    await returnService.reschedulePickup(7, 'Customer gave new phone', { uid: 'u1' });
    expect(delhiveryStub.ndrAction.mock.calls[0]).toEqual(['3010', 'EDIT_DETAILS', { phone: '9876543210', address: '12 Ring Road' }]);
    expect(delhiveryStub.ndrAction.mock.calls[1]).toEqual(['3010', 'PICKUP_RESCHEDULE']);

    delhiveryStub.ndrAction.mockClear();
    prismaStub.return.findUnique.mockResolvedValue({ ...stuck, pickupCustomerResponse: { action: 'UPDATE_CONTACT', address: 'Far away', pincode: '110001' } });
    await expect(returnService.reschedulePickup(7, 'x', { uid: 'u1' })).rejects.toThrow(/different pincode/);
    expect(delhiveryStub.ndrAction).not.toHaveBeenCalled();
  });
});
