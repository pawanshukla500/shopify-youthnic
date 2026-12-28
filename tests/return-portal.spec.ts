/**
 * Customer return portal: signed links, phone-digit check with lockout,
 * pickup responses, encrypted COD refund details, audited staff reveal.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { randomBytes } from 'node:crypto';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub, notifyStub, delhiveryStub } = vi.hoisted(() => ({
  prismaStub: {
    order: { updateMany: vi.fn() },
    return: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    customerRefundDetails: { upsert: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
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
import { orderPortalLink, redactLoggedUrl, returnPortalLink, signOrderPortalToken, signPortalToken, verifyPortalTarget, verifyPortalToken } from '../src/modules/returns/portal-link';
import {
  buildPortalView,
  decryptRefundDetails,
  encryptRefundDetails,
  normalizeRefundDetails,
  requestCodRefundDetails,
  revealRefundDetails,
  submitPickupResponse,
  submitRefundDetails,
  validatePickupDate,
} from '../src/modules/returns/return-portal';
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
    portalFailedAttempts: 0,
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
  prismaStub.return.update.mockResolvedValue({});
  prismaStub.return.updateMany.mockResolvedValue({ count: 1 });
  prismaStub.accountTrailEvent.create.mockResolvedValue({ id: 1 });
  prismaStub.customerRefundDetails.upsert.mockImplementation(async ({ create }: any) => ({ ...create, updatedAt: new Date() }));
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
    expect(normalizeRefundDetails({ method: 'UPI', accountHolder: 'Riya Shah', upiId: 'Riya.Shah@OkAxis' }).masked).toBe('Riya Shah · UPI ri••••@okaxis');
    const bank = normalizeRefundDetails({ method: 'BANK', accountHolder: 'Riya Shah', accountNumber: '123456789012', accountNumberConfirm: '123456789012', ifsc: 'hdfc0001234' });
    expect(bank).toMatchObject({ ifsc: 'HDFC0001234', masked: 'Riya Shah · HDFC0001234 ••••9012' });
    expect(() => normalizeRefundDetails({ method: 'UPI', accountHolder: 'Riya', upiId: 'not-a-upi' })).toThrow(/valid UPI ID/);
    expect(() => normalizeRefundDetails({ method: 'BANK', accountHolder: 'Riya', accountNumber: '123456789', accountNumberConfirm: '123456780', ifsc: 'HDFC0001234' })).toThrow(/do not match/);
    expect(() => normalizeRefundDetails({ method: 'BANK', accountHolder: 'Riya', accountNumber: '123456789', ifsc: 'HDFC1001234' })).toThrow(/IFSC/);
    expect(() => normalizeRefundDetails({ method: 'UPI', accountHolder: '<script>', upiId: 'a@b' })).toThrow(/holder name/);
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

describe('pickup response', () => {
  it('a wrong phone digit counts an attempt and changes nothing', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record());
    await expect(submitPickupResponse(token(), { action: 'CONFIRM_AVAILABLE', phoneLast4: '1111' })).rejects.toMatchObject({ status: 403 });
    // The attempt is reserved atomically before comparing, so parallel guesses cannot exceed the limit.
    expect(prismaStub.return.updateMany).toHaveBeenCalledWith({
      where: { id: 7, portalFailedAttempts: { lt: 5 } },
      data: { portalFailedAttempts: { increment: 1 } },
    });
    expect(prismaStub.return.update).not.toHaveBeenCalled();
  });

  it('locks after 5 wrong attempts', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ portalFailedAttempts: 5 }));
    prismaStub.return.updateMany.mockResolvedValue({ count: 0 });
    await expect(submitPickupResponse(token(), { action: 'CONFIRM_AVAILABLE', phoneLast4: '3210' })).rejects.toMatchObject({ status: 429 });
    expect(prismaStub.return.update).not.toHaveBeenCalled();
  });

  it('stores a new address and audits it without the address text', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ portalFailedAttempts: 2 }));
    const view = await submitPickupResponse(token(), {
      action: 'UPDATE_CONTACT',
      phoneLast4: '3210',
      address: '12 Ring Road, Near City Light, Surat',
      pincode: '395007',
    });
    const saved = prismaStub.return.update.mock.calls.find((c: any) => c[0].data.pickupCustomerResponse)![0].data.pickupCustomerResponse;
    expect(saved).toMatchObject({ action: 'UPDATE_CONTACT', address: '12 Ring Road, Near City Light, Surat', pincode: '395007' });
    expect(prismaStub.return.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { portalFailedAttempts: 0 } });
    const audit = prismaStub.accountTrailEvent.create.mock.calls[0][0].data;
    expect(audit).toMatchObject({ eventType: 'PICKUP_CUSTOMER_RESPONSE', actorType: 'EXTERNAL' });
    expect(JSON.stringify(audit)).not.toContain('Ring Road');
    expect(view.pickup.response?.action).toBe('UPDATE_CONTACT');
  });

  it('refuses once the parcel is picked up', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ returnStatus: 'IN_TRANSIT' }));
    await expect(submitPickupResponse(token(), { action: 'CONFIRM_AVAILABLE', phoneLast4: '3210' })).rejects.toMatchObject({ status: 409 });
  });

  it('an invalid link reveals nothing', async () => {
    await expect(submitPickupResponse('7.123.bad', { action: 'CONFIRM_AVAILABLE' })).rejects.toMatchObject({ status: 404 });
    expect(prismaStub.return.findUnique).not.toHaveBeenCalled();
  });
});

describe('COD refund details', () => {
  const bank = { method: 'BANK', accountHolder: 'Riya Shah', accountNumber: '123456789012', accountNumberConfirm: '123456789012', ifsc: 'HDFC0001234', phoneLast4: '3210' };

  it('stores them encrypted and audits only the masked label', async () => {
    prismaStub.return.findUnique.mockResolvedValue(record({ returnStatus: 'REFUND_PENDING' }));
    const view = await submitRefundDetails(token(), bank);
    const { create } = prismaStub.customerRefundDetails.upsert.mock.calls[0][0];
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
    expect(prismaStub.customerRefundDetails.upsert).not.toHaveBeenCalled();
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
      submitRefundDetails(signOrderPortalToken(1)!, { method: 'UPI', accountHolder: 'Naina', upiId: 'new@okaxis', phoneLast4: '3210' })
    ).rejects.toMatchObject({ status: 409 });
  });

  it('asks the COD customer for details once, with the signed link', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ id: 7, orderId: 1, order: record().order });
    expect(await requestCodRefundDetails(7)).toBe(true);
    expect(prismaStub.return.updateMany).toHaveBeenCalledWith({
      where: { id: 7, refundDetailsRequestedAt: null, isExchange: false, refundDetails: { is: null } },
      data: { refundDetailsRequestedAt: expect.any(Date) },
    });
    expect(notifyStub.notifyCodRefundDetailsRequest).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/\/r\/o\.1\./));

    prismaStub.return.updateMany.mockResolvedValue({ count: 0 });
    expect(await requestCodRefundDetails(7)).toBe(false);
    expect(notifyStub.notifyCodRefundDetailsRequest).toHaveBeenCalledTimes(1);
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
