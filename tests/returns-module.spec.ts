/**
 * Returns module requirements:
 *   1. Pickup issue detection (courier failure / SLA) and Cancel & Re-raise / Reschedule
 *   2. No-double-refund guardrail (DB lock, Shopify check, blocked attempts logged)
 *   3. Three Returns-tab segments; issue returns wait for the owner's decision
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { prismaStub, delhiveryStub, velocityStub, notifyStub, firebaseStub, opsStub } = vi.hoisted(() => ({
  prismaStub: {
    order: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    return: { findUnique: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    returnItem: { updateMany: vi.fn() },
    accountTrailEvent: { create: vi.fn(), findFirst: vi.fn() },
    syncLog: { create: vi.fn() },
  },
  delhiveryStub: { cancelShipment: vi.fn(), createReturnShipment: vi.fn(), generateLabel: vi.fn(), ndrAction: vi.fn(), trackShipment: vi.fn() },
  velocityStub: {
    cancelShipment: vi.fn(),
    createReverseShipment: vi.fn(),
    trackShipment: vi.fn(),
    mapTrackingToShipmentStatus: vi.fn((s: string) => ({ description: s })),
  },
  opsStub: { notifyOpsPickupProblem: vi.fn() },
  notifyStub: {
    notifyReturnPickupIssue: vi.fn(),
    notifyReturnInitiated: vi.fn(),
    notifyReturnReceived: vi.fn(),
    notifyReturnIssueDecision: vi.fn(),
    notifyRefundProcessed: vi.fn(),
  },
  firebaseStub: { uploadPrivateBuffer: vi.fn() },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaStub }));
vi.mock('../src/modules/delhivery/delhivery.service', () => ({ default: delhiveryStub }));
vi.mock('../src/modules/velocity/velocity.service', () => ({ default: velocityStub }));
vi.mock('../src/modules/notifications/notification.service', () => ({ default: notifyStub }));
vi.mock('../src/modules/firebase/firebase.service', () => ({ default: firebaseStub }));
vi.mock('../src/modules/whatsapp/whatsapp-gateway.service', () => ({ default: opsStub }));

import shopifyService from '../src/modules/shopify/shopify.service';
import returnService from '../src/modules/returns/return.service';
import {
  applyReturnCarrierScan,
  classifyCancelledAwbScan,
  isPickupFailureScan,
  pickupActionState,
} from '../src/modules/returns/return-tracking';
import { alreadyRefundedMessage, pickBlockingShopifyRefund, withOrderRefundLock } from '../src/modules/returns/refund-guard';
import {
  buildPageTokens,
  filterAndSortReturns,
  isAwaitingIssueDecision,
  isCodRefundPending,
  isPickupIssueReturn,
  paginateItems,
  returnSegment,
} from '../frontend/src/shared/return-segments';

const NOW = new Date('2026-12-01T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);

beforeEach(() => {
  for (const group of [...Object.values(prismaStub), delhiveryStub, velocityStub, notifyStub, firebaseStub, opsStub]) {
    for (const fn of Object.values(group)) (fn as any).mockReset();
  }
  velocityStub.mapTrackingToShipmentStatus.mockImplementation((s: string) => ({ description: s }));
  opsStub.notifyOpsPickupProblem.mockResolvedValue({ success: true });
  prismaStub.return.update.mockImplementation(async ({ data }: any) => ({ id: 7, ...data }));
  prismaStub.return.updateMany.mockResolvedValue({ count: 1 });
  prismaStub.order.updateMany.mockResolvedValue({ count: 1 });
  prismaStub.syncLog.create.mockResolvedValue({});
  prismaStub.accountTrailEvent.create.mockResolvedValue({ id: 1 });
  prismaStub.accountTrailEvent.findFirst.mockResolvedValue(null);
  vi.spyOn(shopifyService, 'appendOrderNote').mockResolvedValue({ success: true } as any);
  vi.spyOn(shopifyService, 'updateReverseTracking').mockResolvedValue(undefined);
});

describe('pickup issue detection', () => {
  it('recognises courier pickup failures but not routine pickup scans', () => {
    expect(isPickupFailureScan('Pickup Failed')).toBe(true);
    expect(isPickupFailureScan('pickup_exception')).toBe(true);
    expect(isPickupFailureScan('Pending', 'Customer not available')).toBe(true);
    expect(isPickupFailureScan('Pickup Scheduled')).toBe(false);
    expect(isPickupFailureScan('Out for Pickup')).toBe(false);
    // Our own Reschedule button produces this; it must not re-flag the issue.
    expect(isPickupFailureScan('Pickup Rescheduled')).toBe(false);
    // Delhivery reverse PP "Pending" follows a failed attempt; other "Pending" scans are not failures.
    expect(isPickupFailureScan('Pending', null, 'PP')).toBe(true);
    expect(isPickupFailureScan('Pending', null, 'UD')).toBe(false);
  });

  const base = { returnStatus: 'PICKUP_SCHEDULED', returnWaybillNumber: '3010', carrier: 'Delhivery', createdAt: hoursAgo(10) };

  it('enables actions only on a pickup issue, and explains why otherwise', () => {
    const fresh = pickupActionState(base, NOW, 72);
    expect(fresh.issue).toBeNull();
    expect(fresh.reraise.enabled).toBe(false);
    expect(fresh.reraise.reason).toMatch(/failed pickup attempt, a courier exception, or 72h/);

    const overdue = pickupActionState({ ...base, createdAt: hoursAgo(80) }, NOW, 72);
    expect(overdue.issue).toBe('No pickup within 72h of scheduling');
    expect(overdue.reraise.enabled).toBe(true);
    expect(overdue.reschedule.enabled).toBe(true);

    const failed = pickupActionState({ ...base, pickupIssue: 'Courier: Pickup Failed' }, NOW, 72);
    expect(failed.reraise.enabled).toBe(true);
  });

  it('a rescheduled pickup restarts the SLA clock', () => {
    const state = pickupActionState({ ...base, createdAt: hoursAgo(200), pickupScheduledAt: hoursAgo(5) }, NOW, 72);
    expect(state.issue).toBeNull();
  });

  it('disables actions after pickup, while another action runs, and Reschedule for Velocity', () => {
    expect(pickupActionState({ ...base, returnStatus: 'IN_TRANSIT', pickupIssue: 'x' }, NOW, 72).reraise.enabled).toBe(false);
    const running = pickupActionState({ ...base, pickupIssue: 'x', pickupActionAt: new Date(NOW.getTime() - 60_000) }, NOW, 72);
    expect(running.reraise).toEqual({ enabled: false, reason: 'Another pickup action is already running for this return.' });
    const velocity = pickupActionState({ ...base, carrier: 'Velocity', pickupIssue: 'x' }, NOW, 72);
    expect(velocity.reraise.enabled).toBe(true);
    expect(velocity.reschedule.enabled).toBe(false);
    expect(velocity.reschedule.reason).toMatch(/Velocity has no API/);
  });

  it('flags a failed courier scan once and tells the customer', async () => {
    const record = { id: 7, orderId: 1, returnStatus: 'PICKUP_SCHEDULED', pickupIssue: null, pickupScheduledAt: hoursAgo(30), order: { status: 'RETURN_REQUESTED' } };
    prismaStub.return.findFirst.mockResolvedValue(record);
    prismaStub.return.findUnique.mockResolvedValue({ ...record, order: { id: 1 } });

    await applyReturnCarrierScan('3010', { statusType: 'PP', status: 'Pending', remarks: 'Customer not available', scannedAt: hoursAgo(1) });

    expect(prismaStub.return.update.mock.calls[0][0].data.pickupIssue).toBe('Courier: Pending (Customer not available)');
    expect(prismaStub.return.updateMany).toHaveBeenCalledWith({
      where: { id: 7, pickupIssue: { not: null }, pickupIssueNotifiedAt: null },
      data: { pickupIssueNotifiedAt: expect.any(Date) },
    });
    expect(notifyStub.notifyReturnPickupIssue).toHaveBeenCalledTimes(1);
  });

  it('ignores a failure scan older than the last reschedule, and clears the issue on pickup', async () => {
    prismaStub.return.findFirst.mockResolvedValue({
      id: 7, orderId: 1, returnStatus: 'PICKUP_SCHEDULED', pickupIssue: null, pickupScheduledAt: hoursAgo(1), order: { status: 'RETURN_REQUESTED' },
    });
    await applyReturnCarrierScan('3010', { status: 'Pickup Failed', scannedAt: hoursAgo(3) });
    expect(prismaStub.return.update.mock.calls[0][0].data.pickupIssue).toBeUndefined();
    expect(notifyStub.notifyReturnPickupIssue).not.toHaveBeenCalled();

    prismaStub.return.findFirst.mockResolvedValue({
      id: 7, orderId: 1, returnStatus: 'PICKUP_SCHEDULED', pickupIssue: 'Courier: Pickup Failed', order: { status: 'RETURN_REQUESTED' },
    });
    await applyReturnCarrierScan('3010', { statusType: 'PU', status: 'Picked Up' });
    expect(prismaStub.return.update.mock.calls[1][0].data).toMatchObject({ returnStatus: 'PICKED_UP', pickupIssue: null });
  });
});

describe('Cancel & Re-raise', () => {
  const stuck = () => ({
    id: 7,
    orderId: 1,
    returnStatus: 'PICKUP_SCHEDULED',
    returnWaybillNumber: 'OLD-AWB-1',
    carrier: 'Delhivery',
    createdAt: hoursAgo(100),
    pickupIssue: 'Courier: Pickup Failed',
    returnReason: 'Size issue',
    shopifyReturnId: 'gid://shopify/Return/1',
    reverseShipmentHistory: null,
    items: [{ orderItemId: 11, quantity: 1 }],
    order: {
      id: 1,
      shopifyOrderId: '123',
      shopifyOrderName: '#26YOU6301',
      totalAmount: 999,
      items: [{ id: 11, title: 'Kurta', sku: 'K-M', price: 999, quantity: 1 }],
      shipment: { waybillNumber: 'FWD-1' },
    },
  });
  const actor = { uid: 'u1', email: 'ops@youthnic.com', name: 'Ops' };

  it('cancels the old AWB, books a new one, updates Shopify and our DB, keeps history and audits it', async () => {
    prismaStub.return.findUnique.mockResolvedValue(stuck());
    delhiveryStub.cancelShipment.mockResolvedValue(true);
    delhiveryStub.createReturnShipment.mockResolvedValue({ waybillNumber: 'NEW-AWB-2' });
    delhiveryStub.generateLabel.mockResolvedValue('https://label');

    const result = await returnService.reraisePickup(7, 'Customer available on call', actor);

    expect(result).toEqual({ oldWaybill: 'OLD-AWB-1', newWaybill: 'NEW-AWB-2', carrier: 'Delhivery' });
    expect(delhiveryStub.cancelShipment.mock.invocationCallOrder[0]).toBeLessThan(delhiveryStub.createReturnShipment.mock.invocationCallOrder[0]);
    const final = prismaStub.return.update.mock.calls.at(-1)![0].data;
    expect(final).toMatchObject({ returnWaybillNumber: 'NEW-AWB-2', returnStatus: 'PICKUP_SCHEDULED', pickupIssue: null, pickupActionAt: null });
    expect(final.reverseShipmentHistory[0]).toMatchObject({ waybill: 'OLD-AWB-1', status: 'Cancelled (Re-raised)', replacedBy: 'NEW-AWB-2', by: 'ops@youthnic.com' });
    expect(shopifyService.updateReverseTracking).toHaveBeenCalledWith('gid://shopify/Return/1', 'NEW-AWB-2', 'Delhivery');
    expect(prismaStub.accountTrailEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          eventType: 'PICKUP_RERAISED',
          status: 'COMPLETED',
          actorEmail: 'ops@youthnic.com',
          note: 'Customer available on call',
          metadata: expect.objectContaining({ oldWaybill: 'OLD-AWB-1', newWaybill: 'NEW-AWB-2' }),
        }),
      })
    );
  });

  it('books nothing when the courier refuses to cancel, so there is never a second live pickup', async () => {
    prismaStub.return.findUnique.mockResolvedValue(stuck());
    delhiveryStub.cancelShipment.mockResolvedValue(false);

    await expect(returnService.reraisePickup(7, 'retry', actor)).rejects.toThrow(/did not cancel reverse AWB OLD-AWB-1/);
    expect(delhiveryStub.createReturnShipment).not.toHaveBeenCalled();
    // Fallback: ops are told on WhatsApp that nothing changed and what to do.
    const alert = opsStub.notifyOpsPickupProblem.mock.calls[0][0];
    expect(alert.title).toBe('RETURN PICKUP RE-RAISE FAILED');
    expect(alert.lines.join(' ')).toMatch(/OLD-AWB-1 \(Delhivery\) — still active/);
    expect(prismaStub.return.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ pickupActionAt: null }) }));
  });

  it('a double click is refused by the claim and books nothing', async () => {
    prismaStub.return.findUnique.mockResolvedValue(stuck());
    prismaStub.return.updateMany.mockResolvedValue({ count: 0 });

    await expect(returnService.reraisePickup(7, 'retry', actor)).rejects.toThrow(/already running/);
    expect(delhiveryStub.cancelShipment).not.toHaveBeenCalled();
  });

  it('a retry after "cancelled but booking failed" does not cancel again', async () => {
    prismaStub.return.findUnique.mockResolvedValue({
      ...stuck(),
      reverseShipmentHistory: [{ waybill: 'OLD-AWB-1', status: 'Cancelled (Re-raised)' }],
    });
    delhiveryStub.createReturnShipment.mockResolvedValue({ waybillNumber: 'NEW-AWB-3' });

    await returnService.reraisePickup(7, 'retry', actor);
    expect(delhiveryStub.cancelShipment).not.toHaveBeenCalled();
    expect(delhiveryStub.createReturnShipment).toHaveBeenCalledTimes(1);
  });

  it('the cancelled old AWB reporting "Cancelled" does not cancel the return mid re-raise', async () => {
    prismaStub.return.findFirst.mockResolvedValue({
      id: 7, orderId: 1, returnStatus: 'PICKUP_SCHEDULED', pickupIssue: 'x',
      reverseShipmentHistory: [{ waybill: 'OLD-AWB-1', status: 'Cancelled (Re-raised)' }],
      order: { status: 'RETURN_REQUESTED' },
    });
    await applyReturnCarrierScan('OLD-AWB-1', { statusType: 'CN', status: 'Cancelled' });
    expect(prismaStub.return.update.mock.calls[0][0].data.returnStatus).toBeUndefined();
  });

  it('Velocity: cancels via Velocity, books a new Velocity reverse pickup with a unique order id, and leaves the cancel unconfirmed', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...stuck(), carrier: 'Velocity', returnWaybillNumber: 'VELR1388568849' });
    velocityStub.cancelShipment.mockResolvedValue({ success: true, cancelled: true, message: 'Bulk Shipment cancellation is in progress.' });
    velocityStub.createReverseShipment.mockResolvedValue({ awbCode: 'VELR2000000001', labelUrl: '' });

    const result = await returnService.reraisePickup(7, 'Customer asked again', actor);

    expect(result).toEqual({ oldWaybill: 'VELR1388568849', newWaybill: 'VELR2000000001', carrier: 'Velocity' });
    expect(velocityStub.cancelShipment).toHaveBeenCalledWith('VELR1388568849', 'Customer asked again');
    expect(delhiveryStub.cancelShipment).not.toHaveBeenCalled();
    expect(velocityStub.createReverseShipment.mock.calls[0][0]).toMatchObject({ orderId: '26YOU6301-RET-RR1', forwardAwb: 'FWD-1' });
    const history = prismaStub.return.update.mock.calls.at(-1)![0].data.reverseShipmentHistory;
    expect(history[0]).toMatchObject({ waybill: 'VELR1388568849', carrier: 'Velocity', cancelConfirmed: false, replacedBy: 'VELR2000000001' });
  });

  it('a failed booking after the cancel tells ops the customer has no pickup', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...stuck(), carrier: 'Velocity', returnWaybillNumber: 'VELR1' });
    velocityStub.cancelShipment.mockResolvedValue({ success: true, cancelled: true, message: 'ok' });
    velocityStub.createReverseShipment.mockRejectedValue(new Error('Velocity reverse shipment error: pincode not serviceable'));

    await expect(returnService.reraisePickup(7, 'retry', actor)).rejects.toThrow(/not serviceable/);
    expect(opsStub.notifyOpsPickupProblem.mock.calls[0][0].lines.join(' ')).toMatch(/cancelled, no new pickup booked yet.*NO active pickup/);
  });

it('refuses when there is no pickup issue', async () => {
    // reraisePickup uses real Date.now() (not the frozen NOW helper), so createdAt
    // must be recent against the wall clock or the SLA path treats it as overdue.
    const recent = new Date(Date.now() - 2 * 3600_000);
    prismaStub.return.findUnique.mockResolvedValue({
      ...stuck(),
      pickupIssue: null,
      createdAt: recent,
      pickupScheduledAt: recent,
    });
    await expect(returnService.reraisePickup(7, 'retry', actor)).rejects.toThrow(/Enabled after a failed pickup attempt/);
    expect(prismaStub.return.updateMany).not.toHaveBeenCalled();
  });
});

describe('refund guardrail', () => {
  it('blocks an order refund when Shopify already refunded money, counting pending gateway refunds', () => {
    const refunds = [{ id: 1, created_at: '2026-11-02T10:00:00Z', refund_line_items: [], transactions: [{ kind: 'refund', status: 'pending', amount: '500.00' }] }];
    expect(pickBlockingShopifyRefund(refunds)).toEqual({ at: '2026-11-02T10:00:00Z', ref: '1' });
    expect(pickBlockingShopifyRefund([{ id: 2, transactions: [{ kind: 'refund', status: 'failure', amount: '500' }] }])).toBeNull();
  });

  it('blocks a return refund only for the same line items, and skips our own idempotent attempt', () => {
    const refunds = [{ id: 9, note: '[oms-return-7] Refund issued by Youthnic OMS', refund_line_items: [{ line_item_id: 502 }], transactions: [] }];
    expect(pickBlockingShopifyRefund(refunds, { lineItemIds: [501] })).toBeNull();
    expect(pickBlockingShopifyRefund(refunds, { lineItemIds: [502] })).toEqual({ at: null, ref: '9' });
    expect(pickBlockingShopifyRefund(refunds, { lineItemIds: [502], ownKey: 'oms-return-7' })).toBeNull();
  });

  it('says when and under which reference it was refunded', () => {
    expect(alreadyRefundedMessage({ at: '2026-11-20T10:00:00+05:30', ref: '8800' })).toBe('Already refunded on 20 Nov 2026 — Ref ID 8800');
  });

  it('a second refund of the same order, in any worker, is refused while the first runs', async () => {
    prismaStub.order.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    let release!: () => void;
    const first = withOrderRefundLock(1, () => new Promise<void>((r) => (release = r)));
    await expect(withOrderRefundLock(1, async () => 'second')).rejects.toThrow(/already in progress/);
    release();
    await first;
    // Releases only its own claim, never a newer one taken after it went stale.
    const claimedAt = prismaStub.order.updateMany.mock.calls[0][0].data.refundLockedAt;
    expect(prismaStub.order.updateMany).toHaveBeenLastCalledWith({ where: { id: 1, refundLockedAt: claimedAt }, data: { refundLockedAt: null } });
  });
});

describe('Returns tab segments and issue returns', () => {
  const order = { paymentMethod: 'COD', financialStatus: 'pending', status: 'RETURN_RECEIVED' } as any;
  const row = (over: Record<string, unknown>) => ({ returnStatus: 'IN_TRANSIT', refundStatus: 'NONE', receivedAt: null, qcCheckedAt: null, qcStatus: null, isExchange: false, order, ...over }) as any;

  it('puts each return in exactly one of the three segments', () => {
    expect(returnSegment(row({}))).toBe('IN_TRANSIT');
    // Refunded from the order page while the parcel is still moving: still in transit.
    expect(returnSegment(row({ returnStatus: 'REFUNDED', refundStatus: 'PROCESSED' }))).toBe('IN_TRANSIT');
    expect(returnSegment(row({ returnStatus: 'QC_PENDING', receivedAt: '2026-11-30' }))).toBe('RECEIVED');
    expect(returnSegment(row({ returnStatus: 'RECEIVED', qcStatus: 'APPROVED' }))).toBe('RECEIVED');
    expect(returnSegment(row({ returnStatus: 'RECEIVED', qcStatus: 'PARTIAL' }))).toBe('ISSUE');
    expect(returnSegment(row({ returnStatus: 'QC_REJECTED', qcStatus: 'REJECTED' }))).toBe('ISSUE');
    expect(returnSegment(row({ returnStatus: 'CANCELLED' }))).toBeNull();
  });

  it('lists clean COD returns not yet paid back as COD refund pending', () => {
    expect(isCodRefundPending(row({ returnStatus: 'REFUND_PENDING', qcStatus: 'APPROVED' }))).toBe(true);
    expect(isCodRefundPending(row({ returnStatus: 'REFUND_PENDING', qcStatus: 'APPROVED', isExchange: true }))).toBe(false);
    expect(isCodRefundPending(row({ returnStatus: 'RECEIVED', qcStatus: 'PARTIAL' }))).toBe(false);
  });

  const scanned = (qcStatus: string | null, paymentMethod = 'Prepaid') => ({
    id: 7,
    orderId: 1,
    returnStatus: 'IN_TRANSIT',
    refundStatus: 'NONE',
    qcStatus,
    qcCheckedAt: null,
    issueDecision: null,
    isExchange: false,
    returnReason: 'Damaged',
    refundAmount: 999,
    order: { id: 1, shopifyOrderId: '123', shopifyOrderName: '#26YOU6301', paymentMethod, totalAmount: 999, items: [] },
    items: [{ id: 1, quantity: 1 }],
  });

  it('a scan with an issue refunds nothing and waits for the owner', async () => {
    prismaStub.return.findFirst.mockResolvedValue(scanned(null));
    const processRefund = vi.spyOn(returnService, 'processRefund');

    const result = await returnService.scanReturn('3010', 'PARTIAL', 'Missing dupatta');

    expect(result.refundProcessed).toBe(false);
    expect(result.message).toMatch(/owner decides/);
    expect(processRefund).not.toHaveBeenCalled();
    processRefund.mockRestore();
  });

  it('tells the customer "received" once: the warehouse scan stays quiet after the courier scan', async () => {
    notifyStub.notifyReturnReceived.mockClear();
    prismaStub.return.findFirst.mockResolvedValue({ ...scanned(null), returnStatus: 'QC_PENDING', receivedAt: new Date() });
    await returnService.scanReturn('3010', 'PARTIAL', 'Missing dupatta');
    expect(notifyStub.notifyReturnReceived).not.toHaveBeenCalled();

    prismaStub.return.findFirst.mockResolvedValue(scanned(null));
    await returnService.scanReturn('3010', 'PARTIAL', 'Missing dupatta');
    expect(notifyStub.notifyReturnReceived).toHaveBeenCalledTimes(1);
  });

  const actor = { uid: 'owner-1', email: 'owner@youthnic.com' };

  it('owner rejects: return closed as QC_REJECTED and the customer is told why', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...scanned('REJECTED'), returnStatus: 'RECEIVED' });

    const result = await returnService.decideReturnIssue(7, { decision: 'REJECT', reason: 'Wrong item returned' }, actor);

    expect(result.refund).toBeNull();
    const cas = prismaStub.return.updateMany.mock.calls[0][0];
    expect(cas.where).toMatchObject({ id: 7, issueDecision: null });
    expect(cas.data).toMatchObject({ issueDecision: 'REJECT', returnStatus: 'QC_REJECTED', issueReason: 'Wrong item returned' });
    expect(prismaStub.accountTrailEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ eventType: 'RETURN_ISSUE_DECISION' }) }));
    expect(notifyStub.notifyReturnIssueDecision).toHaveBeenCalledWith(expect.anything(), 'REJECT', 'Wrong item returned', null);
  });

  it('owner partial refund on COD: amount saved, payout left to the manual COD refund, never over the return value', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...scanned('PARTIAL', 'COD'), returnStatus: 'RECEIVED' });
    const processRefund = vi.spyOn(returnService, 'processRefund');

    await expect(
      returnService.decideReturnIssue(7, { decision: 'PARTIAL_REFUND', reason: 'Torn sleeve', amount: 5000 }, actor)
    ).rejects.toThrow(/cannot be more than Rs. 999.00/);

    const result = await returnService.decideReturnIssue(7, { decision: 'PARTIAL_REFUND', reason: 'Torn sleeve', amount: 400 }, actor);
    expect(result.codPayoutDue).toBe(true);
    expect(processRefund).not.toHaveBeenCalled();
    expect(prismaStub.return.updateMany.mock.calls[0][0].data).toMatchObject({ refundAmount: 400, returnStatus: 'REFUND_PENDING' });
    processRefund.mockRestore();
  });

  it('a decision made by someone else in the meantime is not overwritten', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...scanned('REJECTED'), returnStatus: 'RECEIVED', issueDecision: 'HOLD' });
    prismaStub.return.updateMany.mockResolvedValue({ count: 0 });
    const processRefund = vi.spyOn(returnService, 'processRefund');
    await expect(returnService.decideReturnIssue(7, { decision: 'FULL_REFUND', reason: 'ok' }, actor)).rejects.toThrow(/just decided/);
    expect(prismaStub.return.updateMany.mock.calls[0][0].where).toMatchObject({ issueDecision: 'HOLD' });
    expect(processRefund).not.toHaveBeenCalled();
    processRefund.mockRestore();
  });

  it('a full refund is refused when no returned piece is recorded, so the decision stays open', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...scanned('PARTIAL'), returnStatus: 'RECEIVED', items: [] });
    await expect(returnService.decideReturnIssue(7, { decision: 'FULL_REFUND', reason: 'x' }, actor)).rejects.toThrow(/Partial refund/);
    expect(prismaStub.return.updateMany).not.toHaveBeenCalled();
  });

  it('a final decision cannot be made twice', async () => {
    prismaStub.return.findUnique.mockResolvedValue({ ...scanned('PARTIAL'), returnStatus: 'QC_REJECTED', issueDecision: 'REJECT' });
    await expect(returnService.decideReturnIssue(7, { decision: 'FULL_REFUND', reason: 'x' }, actor)).rejects.toThrow(/already decided/);
  });
});

describe('confirming the old AWB was really cancelled after a re-raise', () => {
  it('reads the courier status of a cancelled AWB', () => {
    expect(classifyCancelledAwbScan('CN', 'Cancelled')).toBe('CANCELLED');
    expect(classifyCancelledAwbScan('cancelled', 'Cancelled')).toBe('CANCELLED');
    expect(classifyCancelledAwbScan('PU', 'Picked Up')).toBe('PICKED_UP');
    expect(classifyCancelledAwbScan('in_transit', 'In Transit')).toBe('PICKED_UP');
    expect(classifyCancelledAwbScan('PP', 'Scheduled')).toBe('PENDING');
    // Velocity raw statuses with their descriptions
    expect(classifyCancelledAwbScan('cancelled', 'Shipment Cancelled')).toBe('CANCELLED');
    expect(classifyCancelledAwbScan('return_in_transit', 'Return In Transit')).toBe('PICKED_UP');
    expect(classifyCancelledAwbScan('not_picked', 'Pickup Delayed')).toBe('PENDING');
    expect(classifyCancelledAwbScan('pickup_scheduled', 'Ready for Pickup / Manifested')).toBe('PENDING');
  });

  const reraised = (entry: Record<string, unknown>) => ({
    id: 7,
    returnWaybillNumber: 'VELR2',
    order: { id: 1, shopifyOrderName: '#26YOU6301', customerName: 'Riya', customerPhone: '9876543210' },
    reverseShipmentHistory: [{ waybill: 'VELR1', carrier: 'Velocity', replacedBy: 'VELR2', cancelConfirmed: false, ...entry }],
  });

  it('marks the cancel confirmed once Velocity shows it cancelled, without alerting', async () => {
    prismaStub.return.findMany.mockResolvedValue([reraised({ cancelledAt: hoursAgo(2).toISOString() })]);
    velocityStub.trackShipment.mockResolvedValue({ shipmentStatus: 'cancelled', currentStatus: 'Cancelled' });

    await returnService.verifyReraisedCancellations(NOW);

    expect(prismaStub.return.update.mock.calls[0][0].data.reverseShipmentHistory[0]).toMatchObject({ cancelConfirmed: true });
    expect(opsStub.notifyOpsPickupProblem).not.toHaveBeenCalled();
  });

  it('alerts ops once if the old AWB was picked up anyway (two pickups)', async () => {
    prismaStub.return.findMany.mockResolvedValue([reraised({ cancelledAt: hoursAgo(2).toISOString() })]);
    velocityStub.trackShipment.mockResolvedValue({ shipmentStatus: 'picked_up', currentStatus: 'Picked Up' });

    await returnService.verifyReraisedCancellations(NOW);

    const alert = opsStub.notifyOpsPickupProblem.mock.calls[0][0];
    expect(alert.title).toBe('OLD RETURN PICKUP WAS PICKED UP AFTER RE-RAISE');
    expect(alert.lines.join(' ')).toMatch(/Cancel the NEW pickup/);
    expect(prismaStub.return.update.mock.calls[0][0].data.reverseShipmentHistory[0]).toMatchObject({ cancelAlert: 'PICKED_UP' });
  });

  it('waits up to 24h for confirmation, then alerts ops; never alerts twice', async () => {
    velocityStub.trackShipment.mockResolvedValue({ shipmentStatus: 'pickup_scheduled', currentStatus: 'Pickup Scheduled' });
    prismaStub.return.findMany.mockResolvedValue([reraised({ cancelledAt: hoursAgo(5).toISOString() })]);
    await returnService.verifyReraisedCancellations(NOW);
    expect(opsStub.notifyOpsPickupProblem).not.toHaveBeenCalled();

    prismaStub.return.findMany.mockResolvedValue([reraised({ cancelledAt: hoursAgo(30).toISOString() })]);
    await returnService.verifyReraisedCancellations(NOW);
    expect(opsStub.notifyOpsPickupProblem.mock.calls[0][0].title).toBe('OLD RETURN PICKUP NOT CANCELLED BY COURIER');

    prismaStub.return.findMany.mockResolvedValue([reraised({ cancelledAt: hoursAgo(30).toISOString(), cancelAlertedAt: NOW.toISOString() })]);
    await returnService.verifyReraisedCancellations(NOW);
    expect(opsStub.notifyOpsPickupProblem).toHaveBeenCalledTimes(1);
  });
});

describe('Returns queue filtering, sorting, and pagination helpers', () => {
  const mkReturn = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    orderId: 1000 + id,
    shopifyReturnId: null,
    returnReason: `Reason ${id}`,
    returnStatus: 'RECEIVED',
    returnWaybillNumber: `VELR${1000 + id}`,
    returnShipmentStatus: 'Delivered',
    carrier: 'Velocity',
    refundStatus: 'NONE',
    refundAmount: 500 + id * 10,
    qcStatus: 'APPROVED',
    qcRemark: null,
    qcCheckedAt: '2026-12-01T10:00:00Z',
    customerNotified: false,
    errorMessage: null,
    createdAt: `2026-12-${String((id % 28) + 1).padStart(2, '0')}T10:00:00Z`,
    updatedAt: '2026-12-01T10:00:00Z',
    isExchange: false,
    order: {
      shopifyOrderName: `#26YOU${1000 + id}`,
      customerName: `Customer ${id}`,
      paymentMethod: 'PREPAID',
      paymentGateway: 'Easebuzz',
      financialStatus: 'paid',
      status: 'DELIVERED',
      totalAmount: 500 + id * 10,
    },
    ...over,
  }) as any;

  it('paginates slices and clamps out-of-range pages cleanly', () => {
    const items = Array.from({ length: 47 }, (_, idx) => idx + 1);
    const p1 = paginateItems(items, 1, 20);
    expect(p1).toMatchObject({ total: 47, page: 1, totalPages: 3, start: 1, end: 20 });
    expect(p1.items).toHaveLength(20);

    const p3 = paginateItems(items, 99, 20);
    expect(p3).toMatchObject({ total: 47, page: 3, totalPages: 3, start: 41, end: 47 });
    expect(p3.items).toEqual([41, 42, 43, 44, 45, 46, 47]);

    const all = paginateItems(items, 2, 0);
    expect(all).toMatchObject({ total: 47, page: 1, totalPages: 1, start: 1, end: 47 });
    expect(all.items).toHaveLength(47);

    const empty = paginateItems([], 2, 20);
    expect(empty).toMatchObject({ total: 0, page: 1, totalPages: 1, start: 0, end: 0, items: [] });
  });

  it('builds compact page tokens with ellipsis for large page counts', () => {
    expect(buildPageTokens(1, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(buildPageTokens(1, 10)).toEqual([1, 2, 3, 4, 'ellipsis', 10]);
    expect(buildPageTokens(5, 10)).toEqual([1, 'ellipsis', 4, 5, 6, 'ellipsis', 10]);
    expect(buildPageTokens(10, 10)).toEqual([1, 'ellipsis', 7, 8, 9, 10]);
  });

  it('filters by segment, quick filter, search, and sorts accurately', () => {
    const rows = [
      mkReturn(1, { returnStatus: 'PICKUP_SCHEDULED', qcStatus: null, qcCheckedAt: null, pickupAction: { issue: null, reraise: { enabled: false, reason: '' }, reschedule: { enabled: false, reason: '' } } }),
      mkReturn(2, { returnStatus: 'PICKUP_SCHEDULED', qcStatus: null, qcCheckedAt: null, pickupAction: { issue: 'Failed attempt', reraise: { enabled: true, reason: '' }, reschedule: { enabled: true, reason: '' } } }),
      mkReturn(3, { refundAmount: 1999 }),
      mkReturn(4, { refundAmount: 799, order: { shopifyOrderName: '#26YOU1004', customerName: 'Riya', paymentMethod: 'COD', paymentGateway: 'Cash on Delivery', financialStatus: 'pending', status: 'DELIVERED', totalAmount: 799 } }),
      mkReturn(6, { refundAmount: 0, order: { shopifyOrderName: '#26YOU1006', customerName: 'Zero', paymentMethod: 'PREPAID', paymentGateway: 'Easebuzz', financialStatus: 'paid', status: 'DELIVERED', totalAmount: 9999 } }),
      mkReturn(5, { qcStatus: 'PARTIAL', issueDecision: null }),
    ];

    expect(isPickupIssueReturn(rows[1])).toBe(true);
    expect(isPickupIssueReturn(rows[0])).toBe(false);
    expect(isAwaitingIssueDecision(rows[5])).toBe(true);

    const transit = filterAndSortReturns(rows, { segment: 'IN_TRANSIT' });
    expect(transit.map((r) => r.id)).toEqual([2, 1]);

    const transitIssues = filterAndSortReturns(rows, { segment: 'IN_TRANSIT', quickFilter: 'PICKUP_ISSUE' });
    expect(transitIssues.map((r) => r.id)).toEqual([2]);

    const codPending = filterAndSortReturns(rows, { segment: 'RECEIVED', quickFilter: 'COD_PENDING' });
    expect(codPending.map((r) => r.id)).toEqual([4]);

    // Sorting by amount uses refundAmount directly rather than falling back to order.totalAmount.
    const byAmountDesc = filterAndSortReturns(rows, { segment: 'RECEIVED', sort: 'AMOUNT_DESC' });
    expect(byAmountDesc.map((r) => r.id)).toEqual([3, 4, 6]);

    const bySearch = filterAndSortReturns(rows, { segment: 'RECEIVED', search: 'riya' });
    expect(bySearch.map((r) => r.id)).toEqual([4]);
  });
});
