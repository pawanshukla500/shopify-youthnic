import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/config', () => ({
  config: {
    appBaseUrl: 'https://shopify.youthnic.shop',
    metaLlm: { apiKey: '', baseUrl: '', model: '', fallbackModel: '' },
    velocity: {},
    delhivery: {},
  },
}));

// The learning store talks to the live Firebase database; tests never may.
vi.mock('../src/modules/firebase/firebase.service', () => ({ default: {} }));
vi.mock('../src/modules/ai/firebase-learning-store.service', () => ({
  default: {},
  firebaseLearningStoreService: {},
  saveSupportExample: vi.fn(),
  listSupportExamples: vi.fn(async () => []),
}));

const db = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  tickets: new Map<number, any>(),
  orders: new Map<number, any>(),
  syncLogs: [] as any[],
  cancelledReturns: new Set<number>(),
}));
vi.mock('../src/database/prisma', () => ({
  default: {
    setting: {
      create: vi.fn(async ({ data }: any) => {
        if (db.settings.has(data.key)) throw Object.assign(new Error('unique'), { code: 'P2002' });
        db.settings.set(data.key, data.value);
      }),
      findUnique: vi.fn(async ({ where }: any) =>
        db.settings.has(where.key) ? { key: where.key, value: db.settings.get(where.key) } : null
      ),
      update: vi.fn(async ({ where, data }: any) => void db.settings.set(where.key, data.value)),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (db.settings.get(where.key) !== where.value) return { count: 0 };
        db.settings.set(where.key, data.value);
        return { count: 1 };
      }),
      deleteMany: vi.fn(async ({ where }: any) => {
        if (db.settings.get(where.key) !== where.value) return { count: 0 };
        db.settings.delete(where.key);
        return { count: 1 };
      }),
    },
    inboundEmail: {
      findUnique: vi.fn(async ({ where }: any) => db.tickets.get(where.id) || null),
      update: vi.fn(async ({ where, data }: any) => Object.assign(db.tickets.get(where.id), data)),
    },
    order: {
      findUnique: vi.fn(async ({ where }: any) => db.orders.get(where.id) || null),
      findMany: vi.fn(async ({ where }: any) =>
        [...db.orders.values()].filter((o) => !where?.shopifyOrderName || o.shopifyOrderName === where.shopifyOrderName)
      ),
    },
    return: {
      findUnique: vi.fn(async ({ where }: any) => ({
        returnStatus: db.cancelledReturns.has(where.id) ? 'CANCELLED' : 'INITIATED',
      })),
    },
    syncLog: { create: vi.fn(async ({ data }: any) => void db.syncLogs.push(data)) },
  },
}));

const shopify = vi.hoisted(() => ({
  getVariantStock: vi.fn(),
  getSiblingVariants: vi.fn(),
  createReshipmentOrderOnShopify: vi.fn(),
  fetchOrder: vi.fn(),
  addOrderTags: vi.fn(),
}));
vi.mock('../src/modules/shopify/shopify.service', () => ({ default: shopify }));
const returns = vi.hoisted(() => ({ createReturn: vi.fn(), createExchange: vi.fn() }));
vi.mock('../src/modules/returns/return.service', () => ({ default: returns }));
vi.mock('../src/modules/orders/order.service', () => ({
  default: { syncOrderFromWebhook: vi.fn(), getOrderNdrDetails: vi.fn() },
}));

import { buildCaseFacts, buildNonDeliveryReply, RESHIP_CONFIRM_LINE } from '../src/modules/support/support-case';
import {
  isAddressConfirmation,
  isDecline,
  pickExchangeVariant,
  reshipBlocker,
  returnBlocker,
  runSupportAction,
} from '../src/modules/support/support-actions';
import { verifyIntent } from '../src/modules/support/support-assistant';
import { buildOrderGroundedReply, splitEmailQuotes } from '../src/modules/support/support-shopify-filter';
import { metaLlmService } from '../src/modules/ai/meta-llm.service';
import { buildSupportExample, evaluateExamples, fewShotPrompt, redactSupportText } from '../src/modules/ai/support-examples';

const NOW = new Date('2026-12-28T12:00:00Z').getTime();
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

function rtoOrder(overrides: Record<string, any> = {}, remark = 'Consignee not available') {
  return {
    id: 1,
    shopifyOrderId: '5001',
    shopifyOrderName: '#26YOU1001',
    status: 'RTO_INITIATED',
    paymentMethod: 'COD',
    financialStatus: 'PENDING',
    totalAmount: 1499,
    customerName: 'Aarav Mehta',
    customerEmail: 'aarav@example.com',
    customerPhone: '9876543210',
    customerAddress: '14 Rose Lane, Civil Lines',
    customerCity: 'Ludhiana',
    customerState: 'Punjab',
    customerPincode: '141001',
    items: [{ id: 11, shopifyVariantId: '900', title: 'Cotton Kurta', variantTitle: 'M', quantity: 1, price: 1499 }],
    returns: [],
    shipment: {
      courier: 'Velocity',
      waybillNumber: 'VEL123',
      status: 'RTO',
      trackingLogs: remark ? [{ status: 'UNDELIVERED', remark, scannedAt: daysAgo(1) }] : [],
    },
    ...overrides,
  };
}

const deliveredOrder = (overrides: Record<string, any> = {}) =>
  rtoOrder({
    status: 'DELIVERED',
    deliveredAt: daysAgo(1),
    shipment: { courier: 'Velocity', waybillNumber: 'VEL123', status: 'DELIVERED' },
    ...overrides,
  });

describe('verified case facts', () => {
  it('explains a confirmed reason, says the parcel is on its way back and asks about a new order', () => {
    const order = rtoOrder();
    const facts = buildCaseFacts(order);
    expect(facts).toMatchObject({ stage: 'RTO_IN_TRANSIT', nonDelivery: { reason: 'UNREACHABLE' }, discrepancies: [] });
    const reply = buildNonDeliveryReply({ facts, order, name: 'Aarav', offerReship: true })!;
    expect(reply).toContain('they could not reach you');
    expect(reply).toContain('on its way back');
    expect(reply).toContain('Cash on Delivery: ₹1,499');
    expect(reply).toContain('141001');
    expect(reply).toContain(RESHIP_CONFIRM_LINE);
  });

  it('never invents a reason: an unknown or conflicting one is flagged and said to be still checked', () => {
    for (const order of [
      rtoOrder({}, 'Shipment undelivered'),
      rtoOrder({
        shipment: {
          courier: 'Velocity',
          waybillNumber: 'VEL123',
          status: 'RTO',
          trackingLogs: [
            { remark: 'Consignee refused to accept', scannedAt: daysAgo(1) },
            { remark: 'Incomplete address', scannedAt: daysAgo(2) },
          ],
        },
      }),
    ]) {
      const facts = buildCaseFacts(order);
      expect(facts.nonDelivery.reason).toBeNull();
      expect(facts.discrepancies.length).toBe(1);
      const reply = buildNonDeliveryReply({ facts, order, name: 'Aarav' })!;
      expect(reply).not.toContain(' because ');
      expect(reply).toContain('We are still checking why the courier could not deliver it');
    }
  });

  it('counts every cause in one scan, and will not resend past an unserviceable one', () => {
    const both = rtoOrder({}, 'Phone switched off, unserviceable ODA');
    const facts = buildCaseFacts(both);
    expect(facts.nonDelivery.reason).toBeNull();
    expect(facts.discrepancies.length).toBe(1);
    expect(reshipBlocker(both, facts)).toBe('The courier cannot service this address');
    expect(buildCaseFacts(rtoOrder({}, 'COD cash not available')).nonDelivery.reason).toBe('PAYMENT');
  });

  it('says when the returned parcel has been received', () => {
    const order = rtoOrder({ status: 'RTO_DELIVERED' });
    const facts = buildCaseFacts(order);
    expect(facts.stage).toBe('RTO_RECEIVED');
    expect(buildNonDeliveryReply({ facts, order, name: 'S' })).toContain('has reached our Surat hub');
  });

  it('quotes a recorded refund and flags a returned prepaid parcel with none', () => {
    const refunded = rtoOrder({ status: 'RTO_DELIVERED', paymentMethod: 'razorpay', refundRrn: 'RRN777' });
    expect(buildNonDeliveryReply({ facts: buildCaseFacts(refunded), order: refunded, name: 'S' })).toContain('reference RRN777');

    const owed = rtoOrder({ status: 'RTO_DELIVERED', paymentMethod: 'razorpay', financialStatus: 'PAID' });
    expect(buildCaseFacts(owed).discrepancies).toContain('Prepaid parcel is back but no refund is recorded');
  });

  it('flags a delivered parcel the customer says never arrived, and a sender who is not on the order', () => {
    const facts = buildCaseFacts(deliveredOrder(), {
      customerText: 'I have not received my parcel',
      senderEmail: 'someone@else.com',
    });
    expect(facts.discrepancies).toEqual([
      'Customer says the parcel marked delivered has not arrived',
      'Sender email does not match the email on the order',
    ]);
  });
});

describe('regression: #26YOU1001 status question answered as a return', () => {
  const raw =
    'Can I know the status of my order?and will i receive it or is it fake\n\n' +
    'On Sat, 19 Dec, 2026, 10:32 am Youthnic Logistics, <delivery@youthnic.com>\nwrote:\n' +
    '> Live tracking update: Order #26YOU1001 is in transit with Velocity.';

  it('splits a wrapped quote attribution off the customer words', () => {
    const quoted = splitEmailQuotes(raw);
    expect(quoted.latest).toBe('Can I know the status of my order?and will i receive it or is it fake');
    expect(quoted.lastYouthnicNote).toContain('in transit');
  });

  it('reads it as a status question, without a model and whatever the model says', async () => {
    const { latest } = splitEmailQuotes(raw);
    for (const wrong of ['RETURN_REQUEST', 'EXCHANGE_REQUEST', 'SIZE_EXCHANGE', 'DAMAGED_ITEM']) {
      expect(verifyIntent(wrong, latest)).toBe('ORDER_STATUS');
    }
    const analysis = await metaLlmService.analyzeConversation({
      customerIdentifier: 'aarav@example.com',
      inboundText: `${latest}\n\n[Prior Youthnic reply: return pickup and COD refund]`,
      subject: 'Re: Your Youthnic Order #26YOU1001 is on Its Way!',
      channel: 'EMAIL',
    });
    expect(analysis.intent).toBe('ORDER_STATUS');
    expect(analysis.confidence).toBeLessThan(0.6);
  });

  it('drafts a tracking answer that addresses the genuineness worry', () => {
    const order = rtoOrder({
      status: 'IN_TRANSIT',
      shipment: { courier: 'Velocity', waybillNumber: 'VEL123', status: 'IN_TRANSIT' },
    });
    const draft = buildOrderGroundedReply({
      customerName: 'Aarav Mehta',
      category: 'ORDER_STATUS',
      order,
      latestCustomerText: splitEmailQuotes(raw).latest,
      caseFacts: buildCaseFacts(order, { now: NOW }),
    });
    expect(draft).toContain('genuine');
    expect(draft).toContain('VEL123');
    expect(draft).not.toMatch(/photo|return/i);
  });
});

describe('answers to "same address?"', () => {
  it('accepts only a clear yes', () => {
    for (const yes of ['Yes', 'yes please send it', 'OK', 'Haan, same address', 'Confirmed, resend it', 'Yes please.\n\nRegards,\nAarav']) {
      expect(isAddressConfirmation(yes), yes).toBe(true);
    }
    for (const other of [
      'Yes but to a new address',
      'Please send it to my office',
      "Yes, deliver to my brother's house",
      'yes, 560001 is my pincode now',
      'Ok when will it come?',
      'no',
      "yes don't send",
      'I want my money back',
      `yes ${'x'.repeat(200)}`,
    ]) {
      expect(isAddressConfirmation(other), other).toBe(false);
    }
    expect(isDecline('No thanks')).toBe(true);
  });
});

describe('picking the exchange variant', () => {
  const variants = ['M', 'L', 'XL'].flatMap((size) =>
    ['Blue', 'Red'].map((colour) => ({ id: `${size}-${colour}`, options: { Size: size, Colour: colour } }))
  );
  it('changes only what the customer named', () => {
    expect(pickExchangeVariant(variants, 'M-Blue', 'please send L')?.id).toBe('L-Blue');
    expect(pickExchangeVariant(variants, 'M-Blue', 'I want extra large in red')?.id).toBe('XL-Red');
    expect(pickExchangeVariant(variants, 'M-Blue', 'large')?.id).toBe('L-Blue');
  });
  it('matches sizes the shop spells out', () => {
    const spelled = ['Small', 'Medium', 'Large', 'Extra Large'].map((size) => ({ id: size, options: { Size: size } }));
    expect(pickExchangeVariant(spelled, 'Medium', 'can I get large')?.id).toBe('Large');
    expect(pickExchangeVariant(spelled, 'Medium', 'extra large please')?.id).toBe('Extra Large');
  });
  it('gives up when it is not exactly one variant', () => {
    expect(pickExchangeVariant(variants, 'M-Blue', 'L or XL')).toBeNull();
    expect(pickExchangeVariant(variants, 'M-Blue', "I'm not happy")).toBeNull();
  });
});

describe('eligibility', () => {
  it('only resends an unrefunded COD parcel that is coming back', () => {
    const blocker = (order: any, related: any[] = []) => reshipBlocker(order, buildCaseFacts(order), related);
    expect(blocker(rtoOrder())).toBeNull();
    expect(blocker(rtoOrder({ paymentMethod: 'razorpay' }))).toMatch(/Prepaid/);
    expect(blocker(rtoOrder({ financialStatus: 'partially_paid' }))).toMatch(/already paid/);
    expect(blocker(rtoOrder({ totalOutstanding: 1199 }))).toMatch(/already paid/);
    expect(blocker(rtoOrder({}, 'Consignee refused to accept'))).toMatch(/refused/);
    expect(blocker(rtoOrder({ paymentMethod: 'EXCHANGE' }))).toMatch(/Exchange replacement/);
    expect(blocker(rtoOrder(), [{ shopifyOrderName: '#26YOU1001-RS', status: 'PENDING' }])).toMatch(/already exists/);
    expect(blocker(deliveredOrder())).toMatch(/not returning/);
  });

  it('only books a return inside the window, once, for a single item', () => {
    expect(returnBlocker(deliveredOrder())).toBeNull();
    expect(returnBlocker(deliveredOrder({ deliveredAt: daysAgo(90) }))).toMatch(/window/);
    expect(returnBlocker(deliveredOrder({ returns: [{ returnStatus: 'INITIATED' }] }))).toMatch(/already/);
    expect(returnBlocker(deliveredOrder({ items: [{ quantity: 2 }] }))).toMatch(/more than one/);
  });
});

describe('order actions happen once', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.settings.clear();
    db.tickets.clear();
    db.orders.clear();
    db.syncLogs.length = 0;
    db.cancelledReturns.clear();
    shopify.getVariantStock.mockResolvedValue(new Map([['900', 3]]));
    shopify.createReshipmentOrderOnShopify.mockResolvedValue({
      shopifyOrderId: '6001',
      shopifyOrderName: '#26YOU1001-RS',
    });
    shopify.addOrderTags.mockResolvedValue(undefined);
    returns.createReturn.mockResolvedValue({ returnId: 41, returnWaybill: 'REV1', carrier: 'Velocity' });
    returns.createExchange.mockResolvedValue({ returnId: 42, returnWaybill: 'REV2', carrier: 'Velocity' });
  });

  const setUp = (order: any, ai: Record<string, any> = {}, fromEmail = 'aarav@example.com') => {
    db.orders.set(order.id, order);
    db.tickets.set(5, { id: 5, orderId: order.id, fromEmail, aiAnalysis: ai });
  };
  const run = (type: 'RESHIP' | 'RETURN' | 'EXCHANGE', manual = false) =>
    runSupportAction({ ticketId: 5, type, actor: 'Test', manual });

  it('creates one reshipment, links it to the ticket, and repeats the answer on retries', async () => {
    setUp(rtoOrder());
    const first = await run('RESHIP');
    const second = await run('RESHIP');
    expect(first.orderName).toBe('#26YOU1001-RS');
    expect(second).toMatchObject({ orderName: '#26YOU1001-RS', alreadyDone: true });
    expect(shopify.createReshipmentOrderOnShopify).toHaveBeenCalledTimes(1);
    expect(shopify.createReshipmentOrderOnShopify).toHaveBeenCalledWith(
      expect.objectContaining({ orderName: '26YOU1001-RS', totalAmount: 1499, parentShopifyOrderId: '5001' })
    );
    expect(db.tickets.get(5).aiAnalysis).toMatchObject({
      reshipFlow: { stage: 'CREATED' },
      actions: [{ type: 'RESHIP', orderName: '#26YOU1001-RS', by: 'Test' }],
    });
    expect(db.tickets.get(5).aiAnalysis.actions).toHaveLength(1);
    expect(db.syncLogs).toHaveLength(1);
  });

  it('refuses a second run while the first is still going', async () => {
    setUp(rtoOrder());
    let finish!: (value: any) => void;
    shopify.createReshipmentOrderOnShopify.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const first = run('RESHIP');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await expect(run('RESHIP', true)).rejects.toThrow('already running');
    finish({ shopifyOrderId: '6001', shopifyOrderName: '#26YOU1001-RS' });
    await first;
  });

  it('creates nothing when out of stock, and can be tried again later', async () => {
    setUp(rtoOrder());
    shopify.getVariantStock.mockResolvedValueOnce(new Map([['900', 0]]));
    await expect(run('RESHIP')).rejects.toThrow('out of stock');
    expect(shopify.createReshipmentOrderOnShopify).not.toHaveBeenCalled();
    await expect(run('RESHIP')).resolves.toMatchObject({ orderName: '#26YOU1001-RS' });
  });

  it('leaves a failed attempt for a person to retry', async () => {
    setUp(rtoOrder());
    shopify.createReshipmentOrderOnShopify.mockRejectedValueOnce(new Error('Shopify 502'));
    await expect(run('RESHIP')).rejects.toThrow('Shopify 502');
    await expect(run('RESHIP')).rejects.toThrow('did not finish');
    await expect(run('RESHIP', true)).resolves.toMatchObject({ orderName: '#26YOU1001-RS' });
  });

  it('does not repeat a cancelled reshipment as done, and lets a person make it again', async () => {
    setUp(rtoOrder());
    await run('RESHIP');
    db.orders.set(2, { ...rtoOrder(), id: 2, shopifyOrderName: '#26YOU1001-RS', status: 'CANCELLED' });
    await expect(run('RESHIP')).rejects.toThrow(/was cancelled/);
    await expect(run('RESHIP', true)).resolves.not.toHaveProperty('alreadyDone');
    expect(shopify.createReshipmentOrderOnShopify).toHaveBeenCalledTimes(2);
  });

  it('adds up two lines of the same item before checking stock', async () => {
    const line = { id: 11, shopifyVariantId: '900', title: 'Cotton Kurta', quantity: 2, price: 1499 };
    setUp(rtoOrder({ items: [line, { ...line, id: 12 }] }));
    shopify.getVariantStock.mockResolvedValue(new Map([['900', 3]]));
    await expect(run('RESHIP')).rejects.toThrow(/out of stock/);
    expect(shopify.createReshipmentOrderOnShopify).not.toHaveBeenCalled();
  });

  it('leaves a later claim alone when a slow attempt finishes after it', async () => {
    setUp(rtoOrder());
    let taken = '';
    shopify.createReshipmentOrderOnShopify.mockImplementationOnce(async () => {
      const key = [...db.settings.keys()].find((k) => k.startsWith('support_action:'))!;
      taken = JSON.stringify({ status: 'PENDING', at: new Date().toISOString(), ticketId: 99 });
      db.settings.set(key, taken);
      throw new Error('Shopify timed out');
    });
    await expect(run('RESHIP')).rejects.toThrow('Shopify timed out');
    expect([...db.settings.values()]).toContain(taken);

    // Same if the stale attempt succeeds after another owner took over the claim.
    db.settings.clear();
    shopify.createReshipmentOrderOnShopify.mockImplementationOnce(async () => {
      const key = [...db.settings.keys()].find((k) => k.startsWith('support_action:'))!;
      taken = JSON.stringify({ status: 'PENDING', at: new Date().toISOString(), ticketId: 100 });
      db.settings.set(key, taken);
      return { shopifyOrderId: '6002', shopifyOrderName: '#26YOU1001-RS' };
    });
    await run('RESHIP');
    expect([...db.settings.values()]).toContain(taken);
  });

  it('refuses to act for someone who is not the order contact', async () => {
    setUp(rtoOrder(), {}, 'someone@else.com');
    await expect(run('RESHIP', true)).rejects.toThrow('does not match');
    expect(db.settings.size).toBe(0);
  });

  it('books one return, and a new one only after the first was cancelled', async () => {
    setUp(deliveredOrder(), { returnReason: 'OTHER' });
    await run('RETURN');
    await expect(run('RETURN')).resolves.toMatchObject({ returnId: 41, alreadyDone: true });
    expect(returns.createReturn).toHaveBeenCalledTimes(1);
    expect(returns.createReturn).toHaveBeenCalledWith(1, expect.stringContaining('YN-00005'), [
      { orderItemId: 11, quantity: 1 },
    ]);
    db.cancelledReturns.add(41);
    await run('RETURN', true);
    expect(returns.createReturn).toHaveBeenCalledTimes(2);
  });

  it('books one exchange for the size asked for, and asks a person when it is unclear', async () => {
    shopify.getSiblingVariants.mockResolvedValue([
      { id: '900', options: { Size: 'M' }, title: 'Kurta - M', sku: 'K-M', quantity: 2 },
      { id: '901', options: { Size: 'L' }, title: 'Kurta - L', sku: 'K-L', quantity: 2 },
    ]);
    setUp(deliveredOrder(), { returnReason: 'SIZE', exchangeChoiceText: 'something bigger' });
    await expect(run('EXCHANGE')).rejects.toThrow('not clear');
    db.tickets.get(5).aiAnalysis.exchangeChoiceText = 'yes, size L please';
    await run('EXCHANGE');
    await expect(run('EXCHANGE')).resolves.toMatchObject({ returnId: 42, alreadyDone: true });
    expect(returns.createExchange).toHaveBeenCalledTimes(1);
    expect(returns.createExchange).toHaveBeenCalledWith(1, expect.objectContaining({ exchangeVariantId: '901' }));
  });
});

describe('reviewed examples', () => {
  const order = rtoOrder();
  const ticket = {
    id: 5,
    category: 'ORDER_STATUS',
    fromName: 'Aarav Mehta',
    bodyText:
      'I am Aarav, order #26YOU1001, call 9876543210 or mail aarav@example.com. ' +
      'UPI aarav@okaxis, ref 123456789012',
    aiAnalysis: { aiIntent: 'RETURN_REQUEST' },
  };

  it('stores no personal details and records the correction', () => {
    const example = buildSupportExample({
      ticket,
      order,
      finalReply: 'Hi Aarav, your order #26YOU1001 is on the way to 14 Rose Lane, Ludhiana 141001.',
      replyIndex: 2,
    });
    const stored = JSON.stringify(example);
    expect(redactSupportText('Sending to Rose Lane today', order)).not.toContain('Rose Lane');
    for (const secret of ['Aarav', 'Mehta', '26YOU1001', '9876543210', 'example.com', 'okaxis', 'Rose Lane', '141001', 'Ludhiana', '123456789012']) {
      expect(stored, secret).not.toContain(secret);
    }
    expect(example).toMatchObject({ intent: 'ORDER_STATUS', corrected: { intent: true } });
    expect(redactSupportText('Is Ref 123456789012 mine?', order, 'S')).not.toContain('123456789012');
    const withAddress = { ...ticket, bodyText: 'Send it to Flat 2, MG Road, Pune 411001' };
    expect(buildSupportExample({ ticket: withAddress, order, finalReply: 'Noted.', replyIndex: 3 })!.customerMessage).not.toContain('MG Road');
    const typed = buildSupportExample({
      ticket: { ...ticket, bodyText: 'Send it to 12 MG Road instead' },
      order,
      finalReply: 'We will send it to 12 MG Road.',
      replyIndex: 6,
    });
    expect(JSON.stringify(typed)).not.toContain('MG Road');
    const teamTyped = buildSupportExample({ ticket, order, finalReply: 'Noted: 9 Palm Street.', replyIndex: 7 });
    expect(teamTyped!.finalReply).not.toContain('Palm Street');
    // Even when the customer message had no address keywords, replies echoing typed places ("near", "opposite") must be hidden.
    const teamNear = buildSupportExample({
      ticket,
      order,
      finalReply: 'Sure, we will deliver near Palm Grove.',
      replyIndex: 9,
    });
    expect(teamNear!.finalReply).toBe('[message containing an address, not stored]');
    const teamOpp = buildSupportExample({
      ticket: { ...ticket, suggestedReply: 'We updated it to opposite City Mall.' },
      order,
      finalReply: 'All set.',
      replyIndex: 10,
    });
    expect(teamOpp!.draftReply).toBe('[message containing an address, not stored]');
    // Already-redacted [address]/[pincode] tokens (even with "pincode" label) keep the redacted reply usable,
    // while a foreign pincode (not on the order) still hides the reply.
    expect(example!.finalReply).toContain('[address]');
    expect(example!.finalReply).not.toBe('[message containing an address, not stored]');
    const labelledOwn = buildSupportExample({
      ticket,
      order,
      finalReply: 'Delivering to 14 Rose Lane, pincode 141001.',
      replyIndex: 11,
    });
    expect(labelledOwn!.finalReply).toBe('Delivering to [address], pincode [pincode].');
    const foreignPin = buildSupportExample({
      ticket,
      order,
      finalReply: 'Updated to Palm Grove, pincode 400001.',
      replyIndex: 12,
    });
    expect(foreignPin!.finalReply).toBe('[message containing an address, not stored]');
    const nearby = buildSupportExample({
      ticket: { ...ticket, bodyText: 'Deliver near Palm Grove' },
      order,
      finalReply: 'We will deliver near Palm Grove.',
      replyIndex: 8,
    });
    expect(JSON.stringify(nearby)).not.toContain('Palm Grove');
    const noComma = { ...ticket, bodyText: 'house near Palm Grove Kochi' };
    expect(buildSupportExample({ ticket: noComma, order, finalReply: 'Noted.', replyIndex: 5 })!.customerMessage).not.toContain('Palm Grove');
    const noPincode = { ...ticket, bodyText: 'Send it to Flat 9, Palm Grove, Kochi' };
    expect(buildSupportExample({ ticket: noPincode, order, finalReply: 'Noted.', replyIndex: 4 })!.customerMessage).not.toContain('Palm Grove');
    expect(fewShotPrompt([example])).toContain('ORDER_STATUS');
  });

  it('scores a classifier against what people decided', async () => {
    const example = buildSupportExample({ ticket, order, finalReply: 'On its way.', replyIndex: 1 });
    const right = await evaluateExamples([example], async () => 'ORDER_STATUS');
    const wrong = await evaluateExamples([example], async () => 'RETURN_REQUEST');
    expect(right).toMatchObject({ graded: 1, intentAccuracy: 1 });
    expect(wrong).toMatchObject({ graded: 1, intentAccuracy: 0 });
    expect(wrong.wrong).toHaveLength(1);
  });
});
