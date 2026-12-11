import { describe, expect, it } from 'vitest';
import { omsGuruPanelState } from '../frontend/src/omsguru-status';
import type { OmsGuruOrderView } from '../src/modules/omsguru/omsguru.types';

const base: OmsGuruOrderView = {
  enabled: true, expectedStatus: 'Ready To Ship', expectedStatusCode: 1,
  verified: false, awbMatch: 'MISSING_REMOTE',
  omsGuru: { matched: true, observedStatus: 'New', lastOutcome: 'BLOCKED_WRITE' },
};

describe('OMS Guru panel feedback', () => {
  it('never presents a blocked HTTP-success response as synchronized', () => {
    expect(omsGuruPanelState(base)).toMatchObject({ label: 'Update blocked', tone: 'warning' });
    expect(omsGuruPanelState(base).message).toMatch(/API|write/i);
  });

  it('does not show stale verification as successful after the app stage changes', () => {
    expect(omsGuruPanelState({ ...base, omsGuru: { matched: true, lastOutcome: 'VERIFIED' } }).label)
      .toBe('Check required');
  });

  it('only shows verification when the current backend comparison is verified', () => {
    expect(omsGuruPanelState({ ...base, verified: true, awbMatch: 'MATCH' })).toMatchObject({
      label: 'Verified', tone: 'success',
    });
  });

  it.each([
    ['CONFLICT', 'Conflict', 'danger'],
    ['ERROR', 'Check failed', 'danger'],
    ['PENDING_MATCH', 'Waiting for OMS Guru', 'warning'],
  ] as const)('presents %s distinctly', (lastOutcome, label, tone) => {
    expect(omsGuruPanelState({ ...base, omsGuru: { matched: false, lastOutcome } }))
      .toMatchObject({ label, tone });
  });

  it('explains disabled and not-yet-checked states', () => {
    expect(omsGuruPanelState({ ...base, enabled: false }).label).toBe('Not configured');
    expect(omsGuruPanelState({ ...base, omsGuru: null }).label).toBe('Not checked');
  });
});
