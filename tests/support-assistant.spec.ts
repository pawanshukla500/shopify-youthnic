import { beforeEach, describe, expect, it, vi } from 'vitest';

const chatCompletion = vi.hoisted(() => vi.fn());
vi.mock('../src/modules/ai/meta-llm.service', () => ({ default: { chatCompletion } }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  addTicketNumber,
  classifyReturnReason,
  composeAutoReply,
  findTicketId,
  isReturnRequest,
  isSafeRewrite,
  planAssistantReply,
  planReturnReply,
  ticketNumber,
} from '../src/modules/support/support-assistant';
import { threadReplyHeaders } from '../src/modules/support/support-ticket-master';

const delivered = (daysAgo: number) => ({ status: 'DELIVERED', deliveredAt: new Date(Date.now() - daysAgo * 86400000) });

describe('support assistant', () => {
  beforeEach(() => {
    chatCompletion.mockReset();
    chatCompletion.mockRejectedValue(new Error('MODEL_API_KEY_NOT_CONFIGURED'));
  });

  it('round-trips ticket numbers and never mistakes order numbers for them', () => {
    expect(ticketNumber(42)).toBe('YN-00042');
    expect(findTicketId('Re: help yn-00042 please')).toBe(42);
    expect(findTicketId('order #26YOU7009 and YN-12')).toBeNull();
  });

  it.each([
    ['The kurti is too tight', 'SIZE'],
    ['sleeves are too long', 'SIZE'],
    ["it doesn't fit me", 'SIZE'],
    ['kurti bahut dheela hai', 'SIZE'],
    ['can I exchange the size?', 'SIZE'],
    ['colour is different from the photo', 'COLOR'],
    ['I got a different shade', 'COLOR'],
    ['the stitching is open on one side', 'DAMAGED'],
    ['you sent the wrong kurti', 'DAMAGED'],
    ['kapda phata hua hai', 'DAMAGED'],
    ['I want to return this', null],
    ['delivery is taking too long', null],
    ['this is a very big problem', null],
    ['size is fine but I want to return it', null],
  ])('reads the reason in "%s"', (text, expected) => {
    expect(classifyReturnReason(text)).toBe(expected);
  });

  it('knows a return request from a refund chase, a policy question or a pre-sales question', () => {
    expect(isReturnRequest('I want to return this', 'GENERAL_INQUIRY')).toBe(true);
    expect(isReturnRequest('kurti wapas karni hai', 'REFUND_STATUS')).toBe(true);
    expect(isReturnRequest('when will my refund come for the return?', 'REFUND_STATUS')).toBe(false);
    expect(isReturnRequest('what is your return policy?', 'RETURN_REQUEST')).toBe(false);
    expect(isReturnRequest('do you have size XL?', 'EXCHANGE_REQUEST')).toBe(false);
  });

  const plan = (over: Partial<Parameters<typeof planReturnReply>[0]>) =>
    planReturnReply({ text: 'I want to return it', category: 'RETURN_REQUEST', reason: null, order: delivered(2), ...over });

  it('asks why first, and asks for the order number only when the order is unknown', () => {
    expect(plan({})).toMatchObject({ stage: 'ASKED_REASON', needsHuman: false });
    expect(plan({})!.body).not.toContain('order number');
    expect(plan({ order: null })!.body).toContain('order number');
  });

  it('offers a free exchange for size or colour', () => {
    expect(plan({ reason: 'SIZE' })!.body).toContain('another size, free of charge');
    expect(plan({ reason: 'COLOR' })!.body).toContain('a different colour, free of charge');
    expect(plan({ reason: 'SIZE', order: null })!.body).toContain('within 7 days of delivery');
  });

  it('leaves damage, confirmed exchanges and other returns to a person', () => {
    expect(plan({ reason: 'DAMAGED' })).toMatchObject({ stage: 'ASKED_PHOTOS', needsHuman: true });
    expect(plan({ reason: 'OTHER', stage: 'ASKED_REASON' })).toMatchObject({ stage: 'ARRANGING_RETURN', needsHuman: true });
    expect(plan({ stage: 'OFFERED_EXCHANGE', text: 'yes, M please' })!.stage).toBe('CONFIRMED_EXCHANGE');
    expect(plan({ stage: 'OFFERED_EXCHANGE', text: 'blue would be great' })!.stage).toBe('CONFIRMED_EXCHANGE');
    for (const text of ['no, I want a refund', "I don't want an exchange", 'just return it', 'nahi']) {
      expect(plan({ stage: 'OFFERED_EXCHANGE', text })!.stage, text).toBe('ARRANGING_RETURN');
    }
    expect(plan({ stage: 'OFFERED_EXCHANGE', text: 'can you send L size?' })!.stage).toBe('CONFIRMED_EXCHANGE');
    expect(plan({ stage: 'OFFERED_EXCHANGE', text: 'Yes, L. The M does not fit' })!.stage).toBe('CONFIRMED_EXCHANGE');
    expect(plan({ stage: 'OFFERED_EXCHANGE', text: 'Not medium' })).toBeNull();
    for (const text of ['how long does it take?', 'What does exchange mean?', 'How long does exchange take?', 'I am not sure']) {
      expect(plan({ stage: 'OFFERED_EXCHANGE', text }), text).toBeNull();
    }
    expect(plan({ stage: 'CONFIRMED_EXCHANGE', reason: 'SIZE' })).toBeNull();
  });

  it('stays out when the window is over, the parcel is not delivered, or a return already exists', () => {
    expect(plan({ reason: 'SIZE', order: delivered(8) })).toBeNull();
    expect(plan({ reason: 'SIZE', order: { status: 'IN_TRANSIT' } })).toBeNull();
    expect(plan({ reason: 'SIZE', hasPriorReturn: true })).toBeNull();
    expect(plan({ reason: 'SIZE', order: { status: 'DELIVERED', deliveredAt: null } })!.body).toContain('within 7 days of delivery');
  });

  it('uses the model for a reason keywords miss, and its wording only when it adds nothing', async () => {
    chatCompletion
      .mockResolvedValueOnce({ content: '{"reason":"SIZE"}' })
      .mockResolvedValueOnce({ content: 'Oh, sorry it sits badly on you! We can exchange it for another size free of charge. Which size should we send? Happy to take a return instead if you prefer.' });
    const good = await planAssistantReply({
      text: 'I want to return it, it makes me look odd',
      category: 'RETURN_REQUEST',
      order: delivered(1),
    });
    expect(good).toMatchObject({ stage: 'OFFERED_EXCHANGE' });
    expect(good!.body).toContain('sits badly');

    chatCompletion.mockResolvedValueOnce({ content: 'Sure! A full refund of 999 is approved, see https://evil.example' });
    const guarded = await planAssistantReply({ text: 'too tight, I want to return', category: 'RETURN_REQUEST', order: delivered(1) });
    expect(guarded!.body).toContain('another size, free of charge');
    expect(guarded!.body).not.toContain('refund');
  });

  it('rejects rewrites that drop the question or add money, links or numbers', () => {
    const template = 'Could you tell me why you want to return it? Send your order number too.';
    expect(isSafeRewrite('What made you want to send it back? Please share your order number.', template)).toBe(true);
    expect(isSafeRewrite('Please share why, along with your order number.', template)).toBe(false);
    expect(isSafeRewrite('Why? We will refund you. Share your order number please.', template)).toBe(false);
    expect(isSafeRewrite('Why send it back? Order number please, we reply in 2 hours.', template)).toBe(false);
    expect(isSafeRewrite('Hi Priya, why send it back? Order number please.', template)).toBe(false);
    for (const extra of ['See youthnic.com/offer.', 'A complimentary exchange is possible.', 'There is no extra charge.']) {
      expect(isSafeRewrite(`Why send it back? Order number please. ${extra}`, template), extra).toBe(false);
    }
    const limited = plan({ reason: 'SIZE', order: null })!.body;
    const kept = 'Free exchange for another size within 7 days of delivery. Which size, and your order number? Or return it.';
    expect(isSafeRewrite(kept, limited)).toBe(true);
    expect(isSafeRewrite(kept.replace(' within 7 days of delivery', ''), limited)).toBe(false);
    const offer = plan({ reason: 'SIZE' })!.body;
    expect(isSafeRewrite('We can exchange it for another size, free of charge. Which size? Or you can return it.', offer)).toBe(true);
    expect(isSafeRewrite('We can exchange it for another size. Which size? Or you can return it.', offer)).toBe(false);
    expect(isSafeRewrite('Free exchange, pickup tomorrow! Which size? Or you can return it.', offer)).toBe(false);
  });

  it('writes the greeting and ticket number itself', () => {
    expect(composeAutoReply({ name: 'priya sharma', body: 'B.', ticketId: 7, isNewTicket: true })).toBe(
      'Hi Priya,\n\nYour ticket number is YN-00007.\n\nB.\n\nWarm regards,\nYouthnic Support'
    );
    expect(composeAutoReply({ name: 'priya.99', body: 'B.', ticketId: 7 })).toBe(
      'Hi there,\n\nB.\n\nWarm regards,\nYouthnic Support\nTicket YN-00007'
    );
    expect(addTicketNumber('Hi Priya,\n\nStatus: shipped', 7)).toBe('Hi Priya,\n\nYour ticket number is YN-00007.\n\nStatus: shipped');
  });

  it('keeps replies on the latest thread subject with the whole reference chain', () => {
    expect(
      threadReplyHeaders({
        subject: 'Old',
        aiAnalysis: { threadSubject: 'Re: Re: New one', gmailThreadId: 't', rfcMessageId: '<b>', references: '<a> <b>' },
      })
    ).toEqual({ subject: 'Re: New one', threadId: 't', inReplyTo: '<b>', references: '<a> <b>' });
    expect(threadReplyHeaders({ subject: 'Re: Help' })).toEqual({
      subject: 'Re: Help',
      threadId: undefined,
      inReplyTo: undefined,
      references: undefined,
    });
  });
});
