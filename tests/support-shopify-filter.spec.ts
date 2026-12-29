import { beforeEach, describe, expect, it, vi } from 'vitest';

const settingStore = new Map<string, string>();
const prismaMock = vi.hoisted(() => ({
  setting: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
  },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaMock }));

import {
  DEFAULT_AUTOMATION_CONFIG,
  buildOrderGroundedReply,
  classifyShopifySupportEmail,
  detectExchangeDispatchIssue,
  extractCandidateOrderNumbers,
  extractLearningKeywords,
  findCodReturnNeedingDetails,
  getAutomationConfig,
  shouldAutoReplyTicket,
  splitEmailQuotes,
  updateAutomationConfig,
} from '../src/modules/support/support-shopify-filter';

describe('support-shopify-filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingStore.clear();
    prismaMock.setting.findUnique.mockImplementation(async ({ where }: any) =>
      settingStore.has(where.key) ? { key: where.key, value: settingStore.get(where.key) } : null
    );
    prismaMock.setting.upsert.mockImplementation(async ({ where, create, update }: any) => {
      const val = settingStore.has(where.key) ? update.value : create.value;
      settingStore.set(where.key, val);
      return { key: where.key, value: val };
    });
  });

  it('rejects self-sent, auto-submitted, newsletters, noreply, vendor domains, and non-Shopify chatter', () => {
    const base = {
      ownEmail: 'contact@youthnic.com',
      subject: 'Question',
      bodyText: 'Hello there',
      headers: {},
      matchedOrderByNumber: false,
      matchedOrderByEmail: false,
      config: { shopifyOnlyFilter: true, skipNewsletters: true },
    };

    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'contact@youthnic.com' })).toEqual({
      accepted: false,
      reason: 'SELF_SENT',
    });
    expect(
      classifyShopifySupportEmail({
        ...base,
        fromEmail: 'user@example.com',
        headers: { autoSubmitted: 'auto-replied' },
      })
    ).toEqual({ accepted: false, reason: 'AUTO_SUBMITTED' });
    expect(
      classifyShopifySupportEmail({
        ...base,
        fromEmail: 'shopper@example.com',
        headers: { listUnsubscribe: '<mailto:unsub@brand.com>' },
      })
    ).toEqual({ accepted: false, reason: 'NEWSLETTER_UNSUBSCRIBE' });
    expect(
      classifyShopifySupportEmail({
        ...base,
        fromEmail: 'digest@example.com',
        headers: { precedence: 'bulk' },
      })
    ).toEqual({ accepted: false, reason: 'BULK_PRECEDENCE' });
    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'noreply@example.com' })).toEqual({
      accepted: false,
      reason: 'NOREPLY_OR_SYSTEM_SENDER',
    });
    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'support@easebuzz.in' })).toEqual({
      accepted: false,
      reason: 'NON_CUSTOMER_VENDOR_DOMAIN',
    });
    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'alerts@example.com' })).toEqual({
      accepted: false,
      reason: 'NOREPLY_OR_SYSTEM_SENDER',
    });
    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'team@github.com' })).toEqual({
      accepted: false,
      reason: 'NON_CUSTOMER_VENDOR_DOMAIN',
    });
    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'seller@amazon.in' })).toEqual({
      accepted: false,
      reason: 'NON_CUSTOMER_VENDOR_DOMAIN',
    });
    expect(classifyShopifySupportEmail({ ...base, fromEmail: 'friend@gmail.com' })).toEqual({
      accepted: false,
      reason: 'NOT_SHOPIFY_QUERY',
    });
  });

  it('accepts Shopify mail matched by order number, customer email, or query keyword', () => {
    const base = {
      fromEmail: 'priya@gmail.com',
      ownEmail: 'contact@youthnic.com',
      subject: 'Hi',
      bodyText: 'Checking in',
      headers: {},
      config: { shopifyOnlyFilter: true, skipNewsletters: true },
    };

    expect(
      classifyShopifySupportEmail({ ...base, matchedOrderByNumber: true, matchedOrderByEmail: false })
    ).toMatchObject({ accepted: true, matchedBy: 'ORDER_NUMBER' });
    expect(
      classifyShopifySupportEmail({ ...base, matchedOrderByNumber: false, matchedOrderByEmail: true })
    ).toMatchObject({ accepted: true, matchedBy: 'CUSTOMER_EMAIL' });
    expect(
      classifyShopifySupportEmail({
        ...base,
        matchedOrderByNumber: false,
        matchedOrderByEmail: false,
        subject: 'Need size exchange for my kurti',
      })
    ).toMatchObject({ accepted: true, matchedBy: 'KEYWORD' });
  });

  it('extracts candidate order numbers across common customer phrasing', () => {
    expect(
      extractCandidateOrderNumbers('Order #26YOU7009 and order number is 5752, plus #6176 and 26YOU1234 and #26YOU6924-EX-FWD')
    ).toEqual(['26YOU7009', '5752', '6176', '26YOU6924-EX-FWD', '26YOU6924', '26YOU1234']);
  });

  it('detects Hinglish queries, existing thread replies, critical undispatched -EX-FWD orders, and COD refund links', () => {
    const base = {
      fromEmail: 'naina@gmail.com',
      ownEmail: 'contact@youthnic.com',
      headers: {},
      matchedOrderByNumber: false,
      matchedOrderByEmail: false,
      config: { shopifyOnlyFilter: true, skipNewsletters: true },
    };

    expect(
      classifyShopifySupportEmail({ ...base, subject: 'Re: Kurta review', bodyText: 'Mera refund abhi tak nhi aaya' })
    ).toMatchObject({ accepted: true, matchedBy: 'KEYWORD' });
    expect(
      classifyShopifySupportEmail({
        ...base,
        subject: 'Re: Kurta review',
        bodyText: 'I have already sent it.',
        matchedByExistingThread: true,
      })
    ).toMatchObject({ accepted: true, matchedBy: 'THREAD' });

    // Nikita scenario: #26YOU6924 + undispatched #26YOU6924-EX-FWD
    const nikitaOrders = [
      { id: 1, shopifyOrderName: '#26YOU6924', status: 'DELIVERED', returns: [{ isExchange: true, returnStatus: 'PICKED_UP' }] },
      { id: 2, shopifyOrderName: '#26YOU6924-EX-FWD', status: 'NEW', shipment: null },
    ];
    const exAlert = detectExchangeDispatchIssue(nikitaOrders);
    expect(exAlert).toMatchObject({
      isCritical: true,
      parentOrderName: '#26YOU6924',
      exchangeOrderId: 2,
      exchangeOrderName: '#26YOU6924-EX-FWD',
    });
    const exReply = buildOrderGroundedReply({
      customerName: 'Nikita Prajapati',
      category: 'EXCHANGE_REQUEST',
      order: nikitaOrders[0],
      exchangeAlert: exAlert,
    });
    expect(exReply).toContain('#26YOU6924-EX-FWD');
    expect(exReply).toContain('CRITICAL');
    expect(exReply).not.toContain('delhivery.com/track');

    // Naina scenario: #26YOU6808 COD return missing payout details -> includes secure /r/:token link
    const nainaOrder = {
      id: 3,
      shopifyOrderName: '#26YOU6808',
      status: 'DELIVERED',
      paymentMethod: 'COD',
      returns: [{ id: 88, isExchange: false, returnStatus: 'IN_TRANSIT', refundDetails: null }],
    };
    expect(findCodReturnNeedingDetails(nainaOrder)?.id).toBe(88);
    const codReply = buildOrderGroundedReply({
      customerName: 'Naina Tomar',
      category: 'REFUND_STATUS',
      order: nainaOrder,
      codPortalLink: 'https://shopify.youthnic.shop/r/88.1999999999.abc',
    });
    expect(codReply).toContain('Cash on Delivery (COD)');
    expect(codReply).toContain('https://shopify.youthnic.shop/r/88.1999999999.abc');

    // Smita Jagtap scenario: #26YOU6844 COD RETURN_RECEIVED + "Still not received my refund"
    const smitaOrder = {
      id: 9,
      shopifyOrderName: '#26YOU6844',
      status: 'RETURN_RECEIVED',
      paymentMethod: 'COD',
      returns: [{ id: 91, isExchange: false, returnStatus: 'RECEIVED', returnWaybillNumber: 'VELR1127372342', refundDetails: null }],
    };
    const smitaReply = buildOrderGroundedReply({
      customerName: 'Smita Jagtap',
      category: 'RETURN_REQUEST',
      order: smitaOrder,
      codPortalLink: 'https://shopify.youthnic.shop/r/o.9.xyz',
      latestCustomerText: 'Still not received my refund',
    });
    expect(smitaReply).toContain('received your returned parcel');
    expect(smitaReply).toContain('VELR1127372342');
    expect(smitaReply).toContain('Cash on Delivery (COD)');
    expect(smitaReply).toContain('https://shopify.youthnic.shop/r/o.9.xyz');
    expect(smitaReply).toContain('after Quality Check');
    expect(smitaReply).not.toContain('Once the parcel arrives');

    // Already submitted COD payout details -> acknowledge masked details instead of re-asking
    const smitaSavedReply = buildOrderGroundedReply({
      customerName: 'Smita Jagtap',
      category: 'REFUND_STATUS',
      order: {
        ...smitaOrder,
        returns: [{ ...smitaOrder.returns[0], refundDetails: { masked: 'Smita · UPI sm••••@okaxis', purgedAt: null } }],
      },
      latestCustomerText: 'Still not received my refund',
    });
    expect(smitaSavedReply).toContain('already have your payout details safely on file');
    expect(smitaSavedReply).toContain('Smita · UPI sm••••@okaxis');
    expect(smitaSavedReply).not.toContain('Once the parcel arrives');

    // Guard against overbroad delivery phrasing & QC_REJECTED payout promise
    expect(buildOrderGroundedReply({
      customerName: 'Asha',
      category: 'ORDER_STATUS',
      order: { id: 12, shopifyOrderName: '#26YOU9012', status: 'IN_TRANSIT', paymentMethod: 'COD', shipment: { courier: 'Velocity', waybillNumber: 'VEL123' }, returns: [{ id: 1, isExchange: false, returnStatus: 'QC_REJECTED', refundDetails: null }] },
      latestCustomerText: 'My parcel has not been received yet',
    })).toContain('velocityshipping.in/track/VEL123');
    expect(buildOrderGroundedReply({
      customerName: 'Smita',
      category: 'REFUND_STATUS',
      order: { ...smitaOrder, returns: [{ ...smitaOrder.returns[0], returnStatus: 'QC_REJECTED', refundDetails: { masked: 'Smita · UPI sm••••@okaxis', purgedAt: null } }] },
      latestCustomerText: 'Still not received my refund',
    })).toContain('cannot process a payout right now');

    // Non-refund/return inquiry (e.g. TRANSIT_DELAY) still gets courier tracking instead of payout link.
    const transitReply = buildOrderGroundedReply({
      customerName: 'Naina Tomar',
      category: 'TRANSIT_DELAY',
      order: { ...nainaOrder, status: 'IN_TRANSIT', shipment: { courier: 'Delhivery', waybillNumber: '1234567890123' } },
      codPortalLink: 'https://shopify.youthnic.shop/r/88.1999999999.abc',
    });
    expect(transitReply).toContain('delhivery.com/track/package/1234567890123');
    expect(transitReply).not.toContain('/r/88.');

    // Missing sibling order must NOT fabricate a fake -EX-FWD order name.
    const noSiblingAlert = detectExchangeDispatchIssue([
      { id: 10, shopifyOrderName: '#26YOU9001', status: 'DELIVERED', returns: [{ isExchange: true, returnStatus: 'PICKED_UP' }] },
    ]);
    expect(noSiblingAlert?.exchangeOrderName).toBeUndefined();
    const noSiblingReply = buildOrderGroundedReply({
      customerName: 'Nikita',
      category: 'EXCHANGE_REQUEST',
      order: { id: 10, shopifyOrderName: '#26YOU9001', status: 'DELIVERED' },
      exchangeAlert: noSiblingAlert,
    });
    expect(noSiblingReply).not.toContain('#26YOU9001-EX-FWD');

    // Quote stripping & learning keyword extraction on Naina's Judge.me reply thread.
    const rawNaina = `I have already sent it.\n\nOn Mon, 28 Dec 2026, 2:46 pm Youthnic Care, <contact@youthnic.com> wrote:\n> Hi Naina,\n> Your return is currently in transit. Please reply with your UPI ID or bank details.`;
    const split = splitEmailQuotes(rawNaina);
    expect(split.latest).toBe('I have already sent it.');
    expect(split.quoted).toContain('Your return is currently in transit');
    expect(split.lastYouthnicNote).toContain('UPI ID');
    expect(extractLearningKeywords('Re: Naina, what did you think about Kurta refund?', 'Mera refund nahi aaya')).toContain('refund');
    expect(extractLearningKeywords('Re: Naina, what did you think about Kurta refund?', 'Mera refund nahi aaya')).not.toContain('what');
    const claimedSentReply = buildOrderGroundedReply({
      customerName: 'Naina Tomar',
      category: 'REFUND_STATUS',
      order: nainaOrder,
      codPortalLink: 'https://shopify.youthnic.shop/r/o.3.abc',
      latestCustomerText: split.latest,
      lastYouthnicNote: split.lastYouthnicNote,
    });
    expect(claimedSentReply).toContain("already shared your details");
    expect(claimedSentReply).toContain('https://shopify.youthnic.shop/r/o.3.abc');

    // All-quoted message (quoteIdx === 0) must not misattribute quoted Youthnic text as latest customer reply.
    const allQuoted = splitEmailQuotes('On Mon, 28 Dec 2026 Youthnic Care wrote:\n> Please share your UPI ID.');
    expect(allQuoted.latest).toBe('');
    expect(allQuoted.lastYouthnicNote).toContain('UPI ID');
    expect(shouldAutoReplyTicket({
      config: { ...DEFAULT_AUTOMATION_CONFIG, autoReplyRefundStatus: true },
      category: 'REFUND_STATUS',
      sentiment: 'NEUTRAL',
      urgency: 'NORMAL',
      confidence: 0.99,
      hasMatchedOrder: true,
      matchedBy: 'THREAD',
    })).toBe(false);
  });

  it('builds factual replies grounded in Velocity, Delhivery, returnStatus, and refund RRN', () => {
    expect(buildOrderGroundedReply({ customerName: 'Ananya', category: 'ORDER_STATUS', order: null })).toContain(
      'Shopify order number'
    );

    const velReply = buildOrderGroundedReply({
      customerName: 'Ananya Verma',
      category: 'ORDER_STATUS',
      order: {
        shopifyOrderName: '#26YOU7009',
        status: 'IN_TRANSIT',
        shipment: {
          courier: 'Velocity',
          waybillNumber: 'VEHR123456',
          trackingLocation: 'Surat Hub',
        },
      },
    });
    expect(velReply).toContain('Velocity Shipping');
    expect(velReply).toContain('https://www.velocityshipping.in/track/VEHR123456');
    expect(velReply).not.toContain('delhivery.com');

    const delReply = buildOrderGroundedReply({
      customerName: 'Meera',
      category: 'TRANSIT_DELAY',
      order: {
        shopifyOrderName: '#26YOU6176',
        status: 'IN_TRANSIT',
        shipment: { courier: 'Delhivery', waybillNumber: '1234567890123' },
      },
    });
    expect(delReply).toContain('https://www.delhivery.com/track/package/1234567890123');

    const retReply = buildOrderGroundedReply({
      customerName: 'Riya',
      category: 'RETURN_REQUEST',
      order: {
        shopifyOrderName: '#26YOU5752',
        status: 'DELIVERED',
        returns: [{ returnStatus: 'PICKUP_SCHEDULED', returnWaybillNumber: 'REV987654' }],
      },
    });
    expect(retReply).toContain('Status: PICKUP_SCHEDULED');
    expect(retReply).toContain('Reverse AWB: REV987654');

    const refReply = buildOrderGroundedReply({
      customerName: 'Kavita',
      category: 'REFUND_STATUS',
      order: {
        shopifyOrderName: '#26YOU5001',
        status: 'REFUNDED',
        returns: [{ returnStatus: 'RECEIVED', refundRrn: '104519502377', refundArn: 'RVL9Z7IJ39', refundAmount: 1499 }],
      },
    });
    expect(refReply).toContain('1,499');
    expect(refReply).toContain('104519502377');
    expect(refReply).toContain('RVL9Z7IJ39');
  });

  it('keeps auto-reply rules strictly gated and off by default', async () => {
    const defaults = await getAutomationConfig();
    expect(defaults).toEqual(DEFAULT_AUTOMATION_CONFIG);
    expect(defaults.autoReplyOrderStatus).toBe(false);
    expect(defaults.autoReplyTransitDelay).toBe(false);
    expect(defaults.autoReplyRefundStatus).toBe(false);

    const updated = await updateAutomationConfig({ autoReplyOrderStatus: true, minConfidence: 1.5 });
    expect(updated.autoReplyOrderStatus).toBe(true);
    expect(updated.minConfidence).toBe(0.99);

    const base = {
      config: updated,
      category: 'ORDER_STATUS',
      sentiment: 'NEUTRAL',
      urgency: 'NORMAL',
      confidence: 0.99,
      hasMatchedOrder: true,
      matchedBy: 'ORDER_NUMBER' as const,
    };

    expect(shouldAutoReplyTicket(base)).toBe(true);
    expect(shouldAutoReplyTicket({ ...base, matchedBy: 'KEYWORD' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, hasMatchedOrder: false })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, sentiment: 'FRUSTRATED' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, urgency: 'URGENT' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, category: 'DAMAGED_ITEM' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, category: 'RETURN_REQUEST' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, category: 'EXCHANGE_REQUEST' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, category: 'CANCELLATION' })).toBe(false);
    expect(shouldAutoReplyTicket({ ...base, confidence: 0.85 })).toBe(false);
  });
});
