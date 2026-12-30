import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decryptExtSecret,
  encryptExtSecret,
  isExtensionKey,
  maskSecret,
  normalizeGoogleCustomerId,
  normalizeMetaAccountId,
  GOOGLE_ADS_API_VERSION,
  buildGoogleOAuthUrl,
  getGoogleOAuthRedirectUri,
  parseGoogleAdsCustomerRow,
  summarizeSearchConsole,
  testExtension,
  createGoogleOAuthUrl,
  handleGoogleOAuthCallback,
} from '../src/modules/extensions/extensions.service';

const { axiosGet, axiosPost, findUnique, upsert, deleteMany } = vi.hoisted(() => ({
  axiosGet: vi.fn(),
  axiosPost: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
}));
vi.mock('axios', () => ({ default: { get: axiosGet, post: axiosPost } }));
vi.mock('../src/database/prisma', () => ({ default: { setting: { findUnique, upsert, deleteMany } } }));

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

  it('uses a supported Google Ads API version (v18 is sunset)', () => {
    expect(GOOGLE_ADS_API_VERSION).not.toBe('v18');
    expect(GOOGLE_ADS_API_VERSION).toBe('v26');
  });

  it('builds a Google OAuth URL covering Ads + Search Console with offline access', () => {
    const url = buildGoogleOAuthUrl('client-123.apps.googleusercontent.com', 'state-abc');
    expect(url).toContain('https://accounts.google.com/o/oauth2/v2/auth?');
    expect(url).toContain('access_type=offline');
    expect(url).toContain('prompt=consent');
    expect(decodeURIComponent(url)).toContain('https://www.googleapis.com/auth/adwords');
    expect(decodeURIComponent(url)).toContain('https://www.googleapis.com/auth/webmasters.readonly');
    expect(getGoogleOAuthRedirectUri()).toContain('/api/extensions/google/oauth/callback');
  });

  it('parses the real Google Ads customer row for account name/currency', () => {
    expect(parseGoogleAdsCustomerRow({ customer: { descriptiveName: 'Youthnic Ads', currencyCode: 'INR', timeZone: 'Asia/Kolkata' } })).toEqual({
      name: 'Youthnic Ads',
      currency: 'INR',
      timeZone: 'Asia/Kolkata',
    });
    expect(parseGoogleAdsCustomerRow(null)).toEqual({ name: null, currency: null, timeZone: null });
  });

  it('accepts a Google Ads account reached through a manager account', async () => {
    const secretsEnc = {
      developerToken: encryptExtSecret('dev'),
      clientSecret: encryptExtSecret('secret'),
      refreshToken: encryptExtSecret('refresh'),
    };
    const fields = { customerId: '123-456-7890', loginCustomerId: '999-000-1111', clientId: 'client' };
    findUnique.mockResolvedValue({ value: JSON.stringify({ fields, secretsEnc }) });
    axiosGet.mockResolvedValue({ data: { resourceNames: ['customers/9990001111'] } });
    axiosPost.mockImplementation(async (url: string) =>
      url.includes('oauth2')
        ? { data: { access_token: 'access' } }
        : { data: { results: [{ customer: { descriptiveName: 'Youthnic Ads', currencyCode: 'INR' } }] } }
    );

    await expect(testExtension('google-ads')).resolves.toMatchObject({ accountName: 'Youthnic Ads' });

    // Without a manager ID the account has to be in the direct list.
    findUnique.mockResolvedValue({ value: JSON.stringify({ fields: { ...fields, loginCustomerId: '' }, secretsEnc }) });
    await expect(testExtension('google-ads')).resolves.toMatchObject({
      lastError: expect.stringContaining('cannot access Google Ads customer'),
    });
  });

  it('redeems an OAuth state only once', async () => {
    findUnique.mockResolvedValue({ value: JSON.stringify({ createdAt: Date.now(), key: 'search-console' }) });
    deleteMany.mockResolvedValue({ count: 0 }); // another request removed it first
    axiosPost.mockClear();
    await expect(handleGoogleOAuthCallback('code', 'search-console.abc')).rejects.toThrow('Invalid or expired OAuth state');
    expect(axiosPost).not.toHaveBeenCalled();
  });

  it('pins OAuth callback to the initiating Google client and rejects deleted or rotated credentials without storing clientSecret', async () => {
    const store = new Map<string, string>();
    const saveClient = (key: string, clientId: string, clientSecret: string) => {
      store.set(
        `ext_config_${key}`,
        JSON.stringify({ fields: { clientId }, secretsEnc: { clientSecret: encryptExtSecret(clientSecret) } })
      );
    };
    findUnique.mockImplementation(async ({ where }: any) => (store.has(where.key) ? { key: where.key, value: store.get(where.key) } : null));
    upsert.mockImplementation(async ({ where, create, update }: any) => {
      const value = store.has(where.key) ? update.value : create.value;
      store.set(where.key, value);
      return { key: where.key, value };
    });
    deleteMany.mockImplementation(async ({ where }: any) => ({ count: store.delete(where.key) ? 1 : 0 }));

    saveClient('google-ads', 'client-a.apps.googleusercontent.com', 'secret-a');
    saveClient('search-console', 'client-b.apps.googleusercontent.com', 'secret-b');

    // 1. State stores client identity & non-secret fingerprint, never the raw clientSecret.
    const { authUrl } = await createGoogleOAuthUrl('google-ads');
    const state = new URL(authUrl).searchParams.get('state')!;
    const rawState = store.get(`ext_google_oauth_state_${state}`)!;
    expect(rawState).not.toContain('secret-a');
    expect(JSON.parse(rawState)).toMatchObject({
      key: 'google-ads',
      clientKey: 'google-ads',
      clientId: 'client-a.apps.googleusercontent.com',
      clientFingerprint: expect.any(String),
    });

    // 2. Deleting the initiating record must NOT silently fall back to search-console's client.
    store.delete('ext_config_google-ads');
    axiosPost.mockClear();
    await expect(handleGoogleOAuthCallback('code-1', state)).rejects.toThrow(/no longer saved/i);
    expect(axiosPost).not.toHaveBeenCalled();

    // 3. Rotating clientSecret before callback must fail before calling Google token endpoint.
    saveClient('google-ads', 'client-a.apps.googleusercontent.com', 'secret-a');
    const { authUrl: authUrl2 } = await createGoogleOAuthUrl('google-ads');
    const state2 = new URL(authUrl2).searchParams.get('state')!;
    saveClient('google-ads', 'client-a.apps.googleusercontent.com', 'secret-rotated');
    axiosPost.mockClear();
    await expect(handleGoogleOAuthCallback('code-2', state2)).rejects.toThrow(/credentials changed/i);
    expect(axiosPost).not.toHaveBeenCalled();

    // 4. Changing clientId before callback must also fail before calling Google token endpoint.
    saveClient('google-ads', 'client-a.apps.googleusercontent.com', 'secret-a');
    const { authUrl: authUrl3 } = await createGoogleOAuthUrl('google-ads');
    const state3 = new URL(authUrl3).searchParams.get('state')!;
    saveClient('google-ads', 'client-other.apps.googleusercontent.com', 'secret-a');
    axiosPost.mockClear();
    await expect(handleGoogleOAuthCallback('code-3', state3)).rejects.toThrow(/credentials changed/i);
    expect(axiosPost).not.toHaveBeenCalled();

    // 5. Unchanged client succeeds and exchanges with the exact pinned client.
    saveClient('google-ads', 'client-a.apps.googleusercontent.com', 'secret-a');
    const { authUrl: authUrl4 } = await createGoogleOAuthUrl('google-ads');
    const state4 = new URL(authUrl4).searchParams.get('state')!;
    axiosPost.mockResolvedValueOnce({ data: { refresh_token: '1//refresh-ok' } });
    await expect(handleGoogleOAuthCallback('code-4', state4)).resolves.toEqual({ key: 'google-ads' });
    expect(axiosPost).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/token',
      expect.stringContaining('client_id=client-a.apps.googleusercontent.com'),
      expect.any(Object)
    );
  });

  it('summarizes Search Console from the dimension-less totals row, not just top queries', () => {
    const topQueries = [{ clicks: 10, impressions: 100, ctr: 10, position: 2 }];
    const summary = summarizeSearchConsole({ clicks: 500, impressions: 10000, ctr: 0.05, position: 6.5 }, topQueries);
    expect(summary).toEqual({ clicks: 500, impressions: 10000, ctr: 5, position: 6.5 });
    // Fallback (no totals row) must impression-weight position, not average it
    const fallback = summarizeSearchConsole(null, [
      { clicks: 9, impressions: 900, ctr: 1, position: 2 },
      { clicks: 1, impressions: 100, ctr: 1, position: 20 },
    ]);
    expect(fallback.clicks).toBe(10);
    expect(fallback.position).toBeCloseTo(3.8);
  });
});
