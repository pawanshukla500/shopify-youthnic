import { beforeEach, describe, expect, it } from 'vitest';
import {
  decryptExtSecret,
  encryptExtSecret,
  isExtensionKey,
  maskSecret,
  normalizeGoogleCustomerId,
  normalizeMetaAccountId,
} from '../src/modules/extensions/extensions.service';

describe('extensions service helpers', () => {
  beforeEach(() => {
    process.env.EXTENSIONS_ENCRYPTION_KEY = 'test-secret-key-for-extensions-spec';
  });

  it('validates extension keys against allowlist', () => {
    expect(isExtensionKey('meta-ads')).toBe(true);
    expect(isExtensionKey('google-ads')).toBe(true);
    expect(isExtensionKey('search-console')).toBe(true);
    expect(isExtensionKey('../etc/passwd')).toBe(false);
    expect(isExtensionKey('klaviyo')).toBe(false);
  });

  it('encrypts, decrypts, and masks secrets safely', () => {
    const plain = 'EAAGm0PX4ZCpsBA-secret-token-9876';
    const enc = encryptExtSecret(plain);
    expect(enc).toMatch(/^enc:v1:/);
    expect(enc).not.toContain(plain);
    expect(decryptExtSecret(enc)).toBe(plain);
    expect(maskSecret(plain)).toBe('••••9876');
    expect(maskSecret('ab')).toBe('••••');
  });

  it('normalizes Meta and Google Ads account IDs', () => {
    expect(normalizeMetaAccountId('1234567890')).toBe('act_1234567890');
    expect(normalizeMetaAccountId('ACT_987-654')).toBe('act_987654');
    expect(normalizeGoogleCustomerId('123-456-7890')).toBe('1234567890');
  });
});
