import { describe, expect, it } from 'vitest';
import { classifyNeedsHuman } from '../src/modules/support/support-shopify-filter';

describe('classifyNeedsHuman', () => {
  it('lets high-confidence order status tickets stay LLM-eligible', () => {
    const res = classifyNeedsHuman({
      status: 'OPEN',
      urgency: 'NORMAL',
      sentiment: 'NEUTRAL',
      category: 'ORDER_STATUS',
      orderId: 101,
      aiAnalysis: { confidence: 0.96 },
    }, 0.9);
    expect(res).toEqual({ needsHuman: false, reason: null });
  });

  it('skips already replied or resolved tickets', () => {
    expect(classifyNeedsHuman({ status: 'REPLIED', urgency: 'URGENT', category: 'DAMAGED_ITEM', orderId: 1 })).toEqual({
      needsHuman: false,
      reason: null,
    });
  });

  it('escalates critical -EX-FWD exchange pending tickets', () => {
    const res = classifyNeedsHuman({
      status: 'OPEN',
      urgency: 'HIGH',
      category: 'EXCHANGE_REQUEST',
      orderId: 6924,
      aiAnalysis: { exchangeAlert: { critical: true } },
    });
    expect(res.needsHuman).toBe(true);
    expect(res.reason).toContain('-EX-FWD');
  });

  it('escalates damaged item, unmatched order, and low-confidence tickets', () => {
    expect(classifyNeedsHuman({ status: 'OPEN', category: 'DAMAGED_ITEM', orderId: 5 }).needsHuman).toBe(true);
    expect(classifyNeedsHuman({ status: 'OPEN', category: 'ORDER_STATUS', orderId: null }).reason).toContain('Unmatched');
    const lowConf = classifyNeedsHuman({
      status: 'OPEN',
      urgency: 'NORMAL',
      sentiment: 'NEUTRAL',
      category: 'ORDER_STATUS',
      orderId: 5,
      aiAnalysis: { confidence: 0.72 },
    }, 0.9);
    expect(lowConf.needsHuman).toBe(true);
    expect(lowConf.reason).toContain('72%');
  });
});
