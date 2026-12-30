import crypto from 'crypto';
import axios from 'axios';
import prisma from '../../database/prisma';
import { config } from '../../config';

export type ExtensionKey = 'meta-ads' | 'google-ads' | 'search-console';

export const EXTENSION_KEYS: ExtensionKey[] = ['meta-ads', 'google-ads', 'search-console'];

export function isExtensionKey(value: string): value is ExtensionKey {
  return (EXTENSION_KEYS as string[]).includes(value);
}

const SETTING_PREFIX = 'ext_config_';

interface StoredExtensionRecord {
  fields: Record<string, string>;
  secretsEnc: Record<string, string>;
  lastTestedAt?: string | null;
  lastStatus?: 'CONNECTED' | 'ERROR' | 'NOT_CONFIGURED';
  lastError?: string | null;
  accountName?: string | null;
  currency?: string | null;
  updatedAt: string;
}

export interface ExtensionPublicView {
  key: ExtensionKey;
  name: string;
  description: string;
  configured: boolean;
  status: 'CONNECTED' | 'ERROR' | 'NOT_CONFIGURED';
  fields: Record<string, string>;
  secretStatus: Record<string, { set: boolean; masked: string | null }>;
  accountName: string | null;
  currency: string | null;
  lastTestedAt: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

const EXTENSION_META: Record<
  ExtensionKey,
  { name: string; description: string; fieldKeys: string[]; requiredFieldKeys: string[]; secretKeys: string[]; requiredSecretKeys: string[] }
> = {
  'meta-ads': {
    name: 'Meta Ads',
    description: 'Connect your Meta Marketing API ad account to track spend, CTR, purchases, and ROAS against Shopify revenue.',
    fieldKeys: ['adAccountId', 'pixelId'],
    requiredFieldKeys: ['adAccountId'],
    secretKeys: ['accessToken'],
    requiredSecretKeys: ['accessToken'],
  },
  'google-ads': {
    name: 'Google Ads',
    description: 'Connect your Google Ads account to track Search & Shopping spend, clicks, conversions, and ROAS.',
    fieldKeys: ['customerId', 'loginCustomerId', 'clientId'],
    requiredFieldKeys: ['customerId', 'clientId'],
    secretKeys: ['developerToken', 'clientSecret', 'refreshToken'],
    requiredSecretKeys: ['developerToken', 'clientSecret', 'refreshToken'],
  },
  'search-console': {
    name: 'Search Console',
    description: 'Connect Google Search Console to monitor organic clicks, impressions, CTR, average position, and top queries.',
    fieldKeys: ['siteUrl', 'clientId'],
    requiredFieldKeys: ['siteUrl', 'clientId'],
    secretKeys: ['clientSecret', 'refreshToken'],
    requiredSecretKeys: ['clientSecret', 'refreshToken'],
  },
};

function getExtKey(): Buffer {
  const raw =
    process.env.EXTENSIONS_ENCRYPTION_KEY ||
    config.gmail.clientSecret ||
    process.env.RETURN_PORTAL_SECRET ||
    '';
  if (!raw) {
    throw new Error('Set EXTENSIONS_ENCRYPTION_KEY (or GMAIL_CLIENT_SECRET / RETURN_PORTAL_SECRET) to store extension credentials securely.');
  }
  return crypto.createHash('sha256').update(`youthnic-extensions:${raw}`).digest();
}

export function encryptExtSecret(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getExtKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
}

export function decryptExtSecret(stored: string): string {
  const parts = stored.split(':');
  if (parts.length !== 5 || parts[0] !== 'enc' || parts[1] !== 'v1') {
    throw new Error('Malformed encrypted extension secret.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', getExtKey(), Buffer.from(parts[2], 'base64url'));
  decipher.setAuthTag(Buffer.from(parts[3], 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(parts[4], 'base64url')), decipher.final()]).toString('utf8');
}

export function maskSecret(value: string | null | undefined): string | null {
  const clean = (value || '').trim();
  if (!clean) return null;
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

export function normalizeMetaAccountId(raw: string): string {
  const digits = raw.trim().replace(/^act_/i, '').replace(/\D/g, '');
  return digits ? `act_${digits}` : '';
}

export function normalizeGoogleCustomerId(raw: string): string {
  return raw.replace(/\D/g, '');
}

// shortcut: bump yearly — v26 sunsets Nov 2027 (developers.google.com/google-ads/api/docs/sunset-dates)
export const GOOGLE_ADS_API_VERSION = 'v26';
export const GOOGLE_OAUTH_SCOPES =
  'https://www.googleapis.com/auth/adwords https://www.googleapis.com/auth/webmasters.readonly';
const GOOGLE_OAUTH_STATE_PREFIX = 'ext_google_oauth_state_';
const GOOGLE_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const GOOGLE_EXTENSION_KEYS: ExtensionKey[] = ['google-ads', 'search-console'];

export function getGoogleOAuthRedirectUri(): string {
  const base = (config.appBaseUrl || 'http://localhost:3000').replace(/\/+$/, '');
  return `${base}/api/extensions/google/oauth/callback`;
}

export function buildGoogleOAuthUrl(clientId: string, state: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: getGoogleOAuthRedirectUri(),
    response_type: 'code',
    scope: GOOGLE_OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/** Totals row comes from a dimension-less GSC query; Google returns impression-weighted CTR/position there. Fallback weights by impressions. */
export function summarizeSearchConsole(
  totalsRow: { clicks?: number; impressions?: number; ctr?: number; position?: number } | null,
  queryRows: Array<{ clicks: number; impressions: number; ctr: number; position: number }>
): { clicks: number; impressions: number; ctr: number; position: number } {
  if (totalsRow) {
    const clicks = Number(totalsRow.clicks || 0);
    const impressions = Number(totalsRow.impressions || 0);
    return {
      clicks,
      impressions,
      ctr: impressions > 0 ? (clicks / impressions) * 100 : Number(totalsRow.ctr || 0) * 100,
      position: Number(totalsRow.position || 0),
    };
  }
  const clicks = queryRows.reduce((s, r) => s + r.clicks, 0);
  const impressions = queryRows.reduce((s, r) => s + r.impressions, 0);
  const weightedPos = impressions > 0 ? queryRows.reduce((s, r) => s + r.position * r.impressions, 0) / impressions : 0;
  return { clicks, impressions, ctr: impressions > 0 ? (clicks / impressions) * 100 : 0, position: weightedPos };
}

export function parseGoogleAdsCustomerRow(row: any): { name: string | null; currency: string | null; timeZone: string | null } {
  const c = row?.customer || {};
  return {
    name: c.descriptiveName ? String(c.descriptiveName) : null,
    currency: c.currencyCode ? String(c.currencyCode) : null,
    timeZone: c.timeZone ? String(c.timeZone) : null,
  };
}

async function readRecord(key: ExtensionKey): Promise<StoredExtensionRecord | null> {
  const row = await prisma.setting.findUnique({ where: { key: `${SETTING_PREFIX}${key}` } });
  if (!row?.value) return null;
  try {
    return JSON.parse(String(row.value)) as StoredExtensionRecord;
  } catch {
    return null;
  }
}

async function writeRecord(key: ExtensionKey, record: StoredExtensionRecord): Promise<void> {
  await prisma.setting.upsert({
    where: { key: `${SETTING_PREFIX}${key}` },
    create: { key: `${SETTING_PREFIX}${key}`, value: JSON.stringify(record) },
    update: { value: JSON.stringify(record) },
  });
}

function toPublicView(key: ExtensionKey, rec: StoredExtensionRecord | null): ExtensionPublicView {
  const meta = EXTENSION_META[key];
  const fields: Record<string, string> = {};
  for (const fk of meta.fieldKeys) fields[fk] = rec?.fields?.[fk] || '';
  const secretStatus: Record<string, { set: boolean; masked: string | null }> = {};
  for (const sk of meta.secretKeys) {
    const enc = rec?.secretsEnc?.[sk];
    if (!enc) {
      secretStatus[sk] = { set: false, masked: null };
    } else {
      try {
        secretStatus[sk] = { set: true, masked: maskSecret(decryptExtSecret(enc)) };
      } catch {
        secretStatus[sk] = { set: true, masked: '••••' };
      }
    }
  }
  const hasRequiredField = meta.requiredFieldKeys.every((fk) => Boolean(fields[fk]));
  const hasRequiredSecret = meta.requiredSecretKeys.every((sk) => secretStatus[sk].set);
  const configured = hasRequiredField && hasRequiredSecret;
  return {
    key,
    name: meta.name,
    description: meta.description,
    configured,
    status: !configured ? 'NOT_CONFIGURED' : rec?.lastStatus || 'NOT_CONFIGURED',
    fields,
    secretStatus,
    accountName: rec?.accountName || null,
    currency: rec?.currency || null,
    lastTestedAt: rec?.lastTestedAt || null,
    lastError: rec?.lastError || null,
    updatedAt: rec?.updatedAt || null,
  };
}

export async function listExtensions(): Promise<ExtensionPublicView[]> {
  return Promise.all(EXTENSION_KEYS.map(async (k) => toPublicView(k, await readRecord(k))));
}

export async function getExtension(key: ExtensionKey): Promise<ExtensionPublicView> {
  return toPublicView(key, await readRecord(key));
}

export async function saveExtension(
  key: ExtensionKey,
  body: { fields?: Record<string, unknown>; secrets?: Record<string, unknown> }
): Promise<ExtensionPublicView> {
  const meta = EXTENSION_META[key];
  const prev = await readRecord(key);
  const fields: Record<string, string> = { ...(prev?.fields || {}) };
  for (const fk of meta.fieldKeys) {
    if (body.fields && typeof body.fields[fk] === 'string') {
      let val = String(body.fields[fk]).trim();
      if (key === 'meta-ads' && fk === 'adAccountId' && val) val = normalizeMetaAccountId(val);
      if (key === 'google-ads' && (fk === 'customerId' || fk === 'loginCustomerId') && val) {
        val = normalizeGoogleCustomerId(val);
      }
      fields[fk] = val;
    }
  }
  const secretsEnc: Record<string, string> = { ...(prev?.secretsEnc || {}) };
  for (const sk of meta.secretKeys) {
    if (body.secrets && typeof body.secrets[sk] === 'string') {
      const val = String(body.secrets[sk]).trim();
      if (val) secretsEnc[sk] = encryptExtSecret(val);
    }
  }
  const next: StoredExtensionRecord = {
    fields,
    secretsEnc,
    accountName: prev?.accountName || null,
    currency: prev?.currency || null,
    lastTestedAt: prev?.lastTestedAt || null,
    lastStatus: prev?.lastStatus || 'NOT_CONFIGURED',
    lastError: prev?.lastError || null,
    updatedAt: new Date().toISOString(),
  };
  await writeRecord(key, next);
  return toPublicView(key, next);
}

export async function deleteExtension(key: ExtensionKey): Promise<void> {
  await prisma.setting.deleteMany({ where: { key: `${SETTING_PREFIX}${key}` } });
}

async function exchangeGoogleAccessToken(clientId: string, clientSecret: string, refreshToken: string): Promise<string> {
  const params = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const res = await axios.post('https://oauth2.googleapis.com/token', params.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 10_000,
  });
  if (!res.data?.access_token) throw new Error('Google OAuth token exchange returned no access_token.');
  return String(res.data.access_token);
}

export async function testExtension(key: ExtensionKey): Promise<ExtensionPublicView> {
  const rec = await readRecord(key);
  if (!rec) throw new Error('Save extension credentials before testing connection.');
  const nowIso = new Date().toISOString();

  try {
    if (key === 'meta-ads') {
      const actId = normalizeMetaAccountId(rec.fields.adAccountId || '');
      const tokenEnc = rec.secretsEnc.accessToken;
      if (!actId || !tokenEnc) throw new Error('Ad Account ID and Access Token are required.');
      const token = decryptExtSecret(tokenEnc);
      const { data } = await axios.get(`https://graph.facebook.com/v21.0/${actId}`, {
        params: { fields: 'name,account_status,currency', access_token: token },
        timeout: 10_000,
      });
      const updated: StoredExtensionRecord = {
        ...rec,
        lastTestedAt: nowIso,
        lastStatus: 'CONNECTED',
        lastError: null,
        accountName: data?.name || actId,
        currency: data?.currency || 'INR',
        updatedAt: nowIso,
      };
      await writeRecord(key, updated);
      return toPublicView(key, updated);
    }

    if (key === 'google-ads') {
      const { customerId, loginCustomerId, clientId } = rec.fields;
      if (!customerId || !clientId || !rec.secretsEnc.developerToken || !rec.secretsEnc.clientSecret || !rec.secretsEnc.refreshToken) {
        throw new Error('Customer ID, Client ID, Developer Token, Client Secret, and Refresh Token are required.');
      }
      const accessToken = await exchangeGoogleAccessToken(
        clientId,
        decryptExtSecret(rec.secretsEnc.clientSecret),
        decryptExtSecret(rec.secretsEnc.refreshToken)
      );
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        'developer-token': decryptExtSecret(rec.secretsEnc.developerToken),
      };
      if (loginCustomerId) headers['login-customer-id'] = normalizeGoogleCustomerId(loginCustomerId);
      const { data: accessible } = await axios.get(
        `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers:listAccessibleCustomers`,
        { headers, timeout: 10_000 }
      );
      const resourceNames: string[] = accessible?.resourceNames || [];
      const cid = normalizeGoogleCustomerId(customerId);
      // Google lists only directly accessible accounts, so one reached through a manager is never in it.
      if (!loginCustomerId && resourceNames.length && !resourceNames.includes(`customers/${cid}`)) {
        throw new Error(`Authenticated account cannot access Google Ads customer ${cid}. Check Customer ID / Manager (MCC) ID.`);
      }
      const { data: custData } = await axios.post(
        `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${cid}/googleAds:search`,
        { query: 'SELECT customer.descriptive_name, customer.currency_code, customer.time_zone FROM customer LIMIT 1' },
        { headers, timeout: 10_000 }
      );
      const cust = parseGoogleAdsCustomerRow(custData?.results?.[0]);
      const updated: StoredExtensionRecord = {
        ...rec,
        lastTestedAt: nowIso,
        lastStatus: 'CONNECTED',
        lastError: null,
        accountName: cust.name || `Google Ads ${cid}`,
        currency: cust.currency || rec.currency || 'INR',
        updatedAt: nowIso,
      };
      await writeRecord(key, updated);
      return toPublicView(key, updated);
    }

    // search-console
    const { siteUrl, clientId } = rec.fields;
    if (!siteUrl || !clientId || !rec.secretsEnc.clientSecret || !rec.secretsEnc.refreshToken) {
      throw new Error('Site URL, Client ID, Client Secret, and Refresh Token are required.');
    }
    const accessToken = await exchangeGoogleAccessToken(
      clientId,
      decryptExtSecret(rec.secretsEnc.clientSecret),
      decryptExtSecret(rec.secretsEnc.refreshToken)
    );
    const { data } = await axios.get('https://www.googleapis.com/webmasters/v3/sites', {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 10_000,
    });
    const sites: Array<{ siteUrl: string }> = data?.siteEntry || [];
    const matched = sites.find((s) => s.siteUrl.toLowerCase() === siteUrl.toLowerCase());
    if (!matched) {
      throw new Error(`Authenticated account cannot access "${siteUrl}". Verify property permission in Search Console.`);
    }
    const updated: StoredExtensionRecord = {
      ...rec,
      lastTestedAt: nowIso,
      lastStatus: 'CONNECTED',
      lastError: null,
      accountName: matched.siteUrl,
      updatedAt: nowIso,
    };
    await writeRecord(key, updated);
    return toPublicView(key, updated);
  } catch (err: any) {
    const errMsg = err?.response?.data?.error?.message || err?.response?.data?.error_description || err.message || 'Connection test failed.';
    const updated: StoredExtensionRecord = {
      ...rec,
      lastTestedAt: nowIso,
      lastStatus: 'ERROR',
      lastError: errMsg,
      updatedAt: nowIso,
    };
    await writeRecord(key, updated);
    return toPublicView(key, updated);
  }
}

function googleClientFingerprint(clientId: string, clientSecret: string): string {
  // Non-secret HMAC so callback detects rotated/changed client credentials without ever storing clientSecret in state.
  return crypto.createHmac('sha256', getExtKey()).update(`${clientId}\0${clientSecret}`).digest('base64url');
}

function fingerprintsMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

async function findGoogleClient(preferred: ExtensionKey) {
  const order = [preferred, ...GOOGLE_EXTENSION_KEYS.filter((k) => k !== preferred)];
  for (const k of order) {
    const rec = await readRecord(k);
    if (rec?.fields?.clientId && rec?.secretsEnc?.clientSecret) {
      return { key: k, clientId: rec.fields.clientId, clientSecret: decryptExtSecret(rec.secretsEnc.clientSecret) };
    }
  }
  return null;
}

export async function createGoogleOAuthUrl(preferred: ExtensionKey): Promise<{ authUrl: string; redirectUri: string }> {
  if (!GOOGLE_EXTENSION_KEYS.includes(preferred)) throw new Error('OAuth connect is only available for Google extensions.');
  const client = await findGoogleClient(preferred);
  if (!client) throw new Error('Save an OAuth Client ID and Client Secret first, then click Connect with Google.');
  // The prefix tells the callback which page to return to, even when Google reports an error.
  const state = `${preferred}.${crypto.randomBytes(24).toString('base64url')}`;
  const stateValue = JSON.stringify({
    createdAt: Date.now(),
    key: preferred,
    clientKey: client.key,
    clientId: client.clientId,
    clientFingerprint: googleClientFingerprint(client.clientId, client.clientSecret),
  });
  await prisma.setting.upsert({
    where: { key: `${GOOGLE_OAUTH_STATE_PREFIX}${state}` },
    create: { key: `${GOOGLE_OAUTH_STATE_PREFIX}${state}`, value: stateValue },
    update: { value: stateValue },
  });
  return { authUrl: buildGoogleOAuthUrl(client.clientId, state), redirectUri: getGoogleOAuthRedirectUri() };
}

export async function handleGoogleOAuthCallback(code: string, state: string): Promise<{ key: ExtensionKey }> {
  if (!code || !state) throw new Error('Missing OAuth code or state.');
  const stateKey = `${GOOGLE_OAUTH_STATE_PREFIX}${state}`;
  const stateRow = await prisma.setting.findUnique({ where: { key: stateKey } });
  if (!stateRow?.value) throw new Error('Invalid or expired OAuth state. Please click Connect with Google again.');
  // Only the request that removes the row may redeem it.
  const { count } = await prisma.setting.deleteMany({ where: { key: stateKey } });
  if (!count) throw new Error('Invalid or expired OAuth state. Please click Connect with Google again.');
  let createdAt = 0;
  let key: ExtensionKey = 'google-ads';
  let expectedClientKey: ExtensionKey | null = null;
  let expectedClientId = '';
  let expectedFingerprint = '';
  try {
    const parsed = JSON.parse(String(stateRow.value));
    createdAt = Number(parsed?.createdAt || 0);
    if (GOOGLE_EXTENSION_KEYS.includes(parsed?.key)) key = parsed.key;
    if (GOOGLE_EXTENSION_KEYS.includes(parsed?.clientKey)) expectedClientKey = parsed.clientKey;
    if (typeof parsed?.clientId === 'string') expectedClientId = parsed.clientId;
    if (typeof parsed?.clientFingerprint === 'string') expectedFingerprint = parsed.clientFingerprint;
  } catch { /* keep defaults */ }
  if (!createdAt || Date.now() - createdAt > GOOGLE_OAUTH_STATE_TTL_MS) {
    throw new Error('OAuth session expired. Please click Connect with Google again.');
  }
  let client: { key: ExtensionKey; clientId: string; clientSecret: string } | null = null;
  if (expectedClientKey) {
    const rec = await readRecord(expectedClientKey);
    if (rec?.fields?.clientId && rec?.secretsEnc?.clientSecret) {
      client = { key: expectedClientKey, clientId: rec.fields.clientId, clientSecret: decryptExtSecret(rec.secretsEnc.clientSecret) };
    }
  } else {
    client = await findGoogleClient(key);
  }
  if (!client) throw new Error('Google OAuth client is no longer saved. Save Client ID/Secret and reconnect.');
  if (
    (expectedClientId && client.clientId !== expectedClientId) ||
    (expectedFingerprint && !fingerprintsMatch(googleClientFingerprint(client.clientId, client.clientSecret), expectedFingerprint))
  ) {
    throw new Error('Google OAuth client credentials changed during sign-in. Click Connect with Google again.');
  }
  const { data } = await axios.post(
    'https://oauth2.googleapis.com/token',
    new URLSearchParams({
      code,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      redirect_uri: getGoogleOAuthRedirectUri(),
      grant_type: 'authorization_code',
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15_000 }
  );
  const refreshToken = data?.refresh_token;
  if (!refreshToken) throw new Error('Google did not return a refresh token. Revoke prior access in your Google Account and connect again.');
  // One Google connection serves both Ads and Search Console: same client + refresh token on both records.
  const nowIso = new Date().toISOString();
  for (const k of GOOGLE_EXTENSION_KEYS) {
    const prev = await readRecord(k);
    const next: StoredExtensionRecord = {
      fields: { ...(prev?.fields || {}), clientId: client.clientId },
      secretsEnc: {
        ...(prev?.secretsEnc || {}),
        clientSecret: encryptExtSecret(client.clientSecret),
        refreshToken: encryptExtSecret(String(refreshToken)),
      },
      accountName: prev?.accountName || null,
      currency: prev?.currency || null,
      lastTestedAt: prev?.lastTestedAt || null,
      lastStatus: prev?.lastStatus || 'NOT_CONFIGURED',
      lastError: null,
      updatedAt: nowIso,
    };
    await writeRecord(k, next);
  }
  return { key };
}

export async function fetchExtensionMetrics(key: ExtensionKey, days = 30) {
  const safeDays = days === 7 ? 7 : 30;
  const rec = await readRecord(key);
  const view = toPublicView(key, rec);
  if (!rec || !view.configured) {
    return { success: true, connected: false, days: safeDays, summary: null, rows: [] };
  }

  const end = new Date();
  const start = new Date(end.getTime() - (safeDays - 1) * 24 * 3600 * 1000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);

  if (key === 'meta-ads') {
    const actId = normalizeMetaAccountId(rec.fields.adAccountId || '');
    const token = decryptExtSecret(rec.secretsEnc.accessToken);
    const { data } = await axios.get(`https://graph.facebook.com/v21.0/${actId}/insights`, {
      params: {
        time_range: JSON.stringify({ since: fmt(start), until: fmt(end) }),
        fields: 'spend,impressions,clicks,ctr,cpc,actions,action_values',
        level: 'campaign',
        limit: 25,
        access_token: token,
      },
      timeout: 12_000,
    });
    const list: any[] = data?.data || [];
    let spend = 0;
    let impressions = 0;
    let clicks = 0;
    let purchases = 0;
    let revenue = 0;
    const rows = list.map((r) => {
      const sp = Number(r.spend || 0);
      const im = Number(r.impressions || 0);
      const cl = Number(r.clicks || 0);
      const pAct = (r.actions || []).find((a: any) => a.action_type === 'purchase');
      const vAct = (r.action_values || []).find((a: any) => a.action_type === 'purchase');
      const pu = Number(pAct?.value || 0);
      const rv = Number(vAct?.value || 0);
      spend += sp;
      impressions += im;
      clicks += cl;
      purchases += pu;
      revenue += rv;
      return {
        label: r.campaign_name || 'Campaign',
        spend: sp,
        impressions: im,
        clicks: cl,
        ctr: Number(r.ctr || 0),
        conversions: pu,
        revenue: rv,
        roas: sp > 0 ? rv / sp : 0,
      };
    });
    return {
      success: true,
      connected: true,
      days: safeDays,
      summary: {
        spend: Math.round(spend * 100) / 100,
        impressions,
        clicks,
        ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
        conversions: purchases,
        revenue: Math.round(revenue * 100) / 100,
        roas: spend > 0 ? revenue / spend : 0,
      },
      rows,
    };
  }

  if (key === 'search-console') {
    const accessToken = await exchangeGoogleAccessToken(
      rec.fields.clientId,
      decryptExtSecret(rec.secretsEnc.clientSecret),
      decryptExtSecret(rec.secretsEnc.refreshToken)
    );
    const encodedSite = encodeURIComponent(rec.fields.siteUrl);
    // shortcut: GSC data lags ~3 days; shift window so the last days are complete, upgrade if Google ever offers fresher data
    const gscEnd = new Date(end.getTime() - 3 * 24 * 3600 * 1000);
    const gscStart = new Date(gscEnd.getTime() - (safeDays - 1) * 24 * 3600 * 1000);
    const qHeaders = { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 12_000 };
    const qUrl = `https://www.googleapis.com/webmasters/v3/sites/${encodedSite}/searchAnalytics/query`;
    const [{ data }, { data: totalsData }] = await Promise.all([
      axios.post(qUrl, { startDate: fmt(gscStart), endDate: fmt(gscEnd), dimensions: ['query'], rowLimit: 25 }, qHeaders),
      axios.post(qUrl, { startDate: fmt(gscStart), endDate: fmt(gscEnd), rowLimit: 1 }, qHeaders),
    ]);
    const rows = (data?.rows || []).map((r: any) => ({
      label: r.keys?.[0] || '(query)',
      clicks: Number(r.clicks || 0),
      impressions: Number(r.impressions || 0),
      ctr: Number(r.ctr || 0) * 100,
      position: Number(r.position || 0),
    }));
    return {
      success: true,
      connected: true,
      days: safeDays,
      summary: summarizeSearchConsole(totalsData?.rows?.[0] || null, rows),
      rows,
    };
  }

  // Google Ads GAQL campaign summary
  const accessToken = await exchangeGoogleAccessToken(
    rec.fields.clientId,
    decryptExtSecret(rec.secretsEnc.clientSecret),
    decryptExtSecret(rec.secretsEnc.refreshToken)
  );
  const cid = normalizeGoogleCustomerId(rec.fields.customerId || '');
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'developer-token': decryptExtSecret(rec.secretsEnc.developerToken),
  };
  if (rec.fields.loginCustomerId) headers['login-customer-id'] = normalizeGoogleCustomerId(rec.fields.loginCustomerId);
  const query = `SELECT campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${fmt(start)}' AND '${fmt(end)}' ORDER BY metrics.cost_micros DESC LIMIT 20`;
  const { data } = await axios.post(
    `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${cid}/googleAds:search`,
    { query },
    { headers, timeout: 12_000 }
  );
  let spend = 0;
  let impressions = 0;
  let clicks = 0;
  let conversions = 0;
  let revenue = 0;
  const rows = (data?.results || []).map((r: any) => {
    const sp = Number(r.metrics?.costMicros || 0) / 1_000_000;
    const im = Number(r.metrics?.impressions || 0);
    const cl = Number(r.metrics?.clicks || 0);
    const co = Number(r.metrics?.conversions || 0);
    const rv = Number(r.metrics?.conversionsValue || 0);
    spend += sp;
    impressions += im;
    clicks += cl;
    conversions += co;
    revenue += rv;
    return {
      label: r.campaign?.name || 'Campaign',
      spend: sp,
      impressions: im,
      clicks: cl,
      ctr: im > 0 ? (cl / im) * 100 : 0,
      conversions: co,
      revenue: rv,
      roas: sp > 0 ? rv / sp : 0,
    };
  });
  return {
    success: true,
    connected: true,
    days: safeDays,
    summary: {
      spend: Math.round(spend * 100) / 100,
      impressions,
      clicks,
      ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
      conversions,
      revenue: Math.round(revenue * 100) / 100,
      roas: spend > 0 ? revenue / spend : 0,
    },
    rows,
  };
}
