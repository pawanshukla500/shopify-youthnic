import { beforeEach, describe, expect, it, vi } from 'vitest';

const { axiosGet, axiosPost } = vi.hoisted(() => ({ axiosGet: vi.fn(), axiosPost: vi.fn() }));
vi.mock('axios', () => ({ default: { get: axiosGet, post: axiosPost } }));

vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const settingStore = new Map<string, string>();
const createdTickets: any[] = [];
const prismaMock = vi.hoisted(() => ({
  setting: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    delete: vi.fn(),
  },
  inboundEmail: {
    create: vi.fn(),
    findFirst: vi.fn(),
    update: vi.fn(),
  },
  order: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
}));
vi.mock('../src/database/prisma', () => ({ default: prismaMock }));

const resendSendEmail = vi.hoisted(() => vi.fn());
vi.mock('../src/modules/email/resend.service', () => ({
  default: { sendEmail: resendSendEmail },
}));

const analyzeInboundEmail = vi.hoisted(() => vi.fn());
vi.mock('../src/modules/ai/email-analyzer.service', () => ({ default: { analyzeInboundEmail } }));

const syncInboundEmail = vi.hoisted(() => vi.fn());
const syncCustomerHistory = vi.hoisted(() => vi.fn());
vi.mock('../src/modules/firebase/firebase.service', () => ({
  default: { syncInboundEmail, syncCustomerHistory },
}));

const mockConfig = vi.hoisted(() => ({
  appBaseUrl: 'https://shopify.youthnic.shop',
  gmail: { clientId: 'cid', clientSecret: 'csecret' },
  supportGmail: {
    refreshToken: 'rtok',
    userEmail: 'contact@youthnic.com',
    query: 'in:inbox -from:me',
    enabled: true,
  },
  // No model key: the assistant uses its own wording and keyword reasons.
  metaLlm: { apiKey: '', baseUrl: '', model: '', fallbackModel: '' },
}));
vi.mock('../src/config', () => ({ config: mockConfig }));

import {
  GMAIL_SEND_SCOPE,
  SUPPORT_GMAIL_EMAIL_KEY,
  SUPPORT_GMAIL_SCOPES_KEY,
  SUPPORT_GMAIL_SUMMARY_KEY,
  SUPPORT_GMAIL_TOKEN_KEY,
  SUPPORT_GMAIL_WATERMARK_KEY,
  SupportGmailSendError,
  SupportGmailSyncService,
  buildRawGmailMime,
  decryptToken,
  encryptToken,
  extractEmailBodyText,
  linkifyPlainTextToHtml,
  parseFromHeader,
} from '../src/modules/support/support-gmail-sync.service';
import { SUPPORT_AUTOMATION_KEY } from '../src/modules/support/support-shopify-filter';

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('SupportGmailSyncService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    settingStore.clear();
    createdTickets.length = 0;

    prismaMock.setting.findUnique.mockImplementation(async ({ where }: any) =>
      settingStore.has(where.key) ? { key: where.key, value: settingStore.get(where.key) } : null
    );
    prismaMock.setting.upsert.mockImplementation(async ({ where, create, update }: any) => {
      const val = settingStore.has(where.key) ? update.value : create.value;
      settingStore.set(where.key, val);
      return { key: where.key, value: val };
    });
    prismaMock.setting.delete.mockImplementation(async ({ where }: any) => {
      settingStore.delete(where.key);
      return { key: where.key };
    });
    prismaMock.inboundEmail.create.mockImplementation(async ({ data }: any) => {
      const matched = data.orderId ? await prismaMock.order.findUnique({ where: { id: data.orderId } }) : null;
      const row = { id: createdTickets.length + 1, createdAt: new Date('2026-12-28T07:00:00Z'), order: matched, ...data };
      createdTickets.push(row);
      return row;
    });
    prismaMock.inboundEmail.findFirst.mockImplementation(async ({ where }: any) => {
      if (where?.id) {
        return createdTickets.find((t) => t.id === where.id && t.fromEmail === where.fromEmail.equals) || null;
      }
      const pathKey = where?.aiAnalysis?.path?.[0];
      const target = where?.aiAnalysis?.equals;
      if (pathKey === 'gmailThreadId') {
        return createdTickets.find((x) => x.aiAnalysis?.gmailThreadId === target) || null;
      }
      const found = createdTickets.find((t) => t.aiAnalysis?.gmailMessageId === target);
      return found ? { id: found.id } : null;
    });
    prismaMock.inboundEmail.update.mockImplementation(async ({ where, data }: any) => {
      const found = createdTickets.find((t) => t.id === where.id);
      if (found) Object.assign(found, data);
      return found;
    });
    prismaMock.order.findFirst.mockResolvedValue(null);
    prismaMock.order.findUnique.mockResolvedValue(null);
    prismaMock.order.findMany.mockResolvedValue([]);
    resendSendEmail.mockResolvedValue({ success: true });
    analyzeInboundEmail.mockResolvedValue({
      matchedOrderId: 7009,
      extractedOrderNumber: '26YOU7009',
      category: 'RETURN_REQUEST',
      urgency: 'HIGH',
      sentiment: 'NEUTRAL',
      flagReason: 'Size swap request',
      confidence: 0.92,
      isLearnedMatch: false,
      suggestedAction: 'Approve return',
      suggestedReply: 'We can swap your size.',
    });
    axiosPost.mockResolvedValue({ data: { access_token: 'tok', expires_in: 3600 } });
  });

  it('parses display name + email and decodes plain/html bodies', () => {
    expect(parseFromHeader('"Priya Sharma" <Priya@Gmail.com>')).toEqual({
      fromName: 'Priya Sharma',
      fromEmail: 'priya@gmail.com',
    });
    expect(
      extractEmailBodyText({
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/html', body: { data: b64u('<p>Hi<br>Order #26YOU7009</p>') } },
          { mimeType: 'text/plain', body: { data: b64u('Hi\nOrder #26YOU7009') } },
        ],
      })
    ).toBe('Hi\nOrder #26YOU7009');
    expect(
      extractEmailBodyText({
        mimeType: 'text/html',
        body: { data: b64u('<p>Need help<br/>please</p>') },
      })
    ).toBe('Need help\nplease');
  });

  it('initializes watermark on first run without ingesting historical inbox messages', async () => {
    const svc = new SupportGmailSyncService();
    const res = await svc.syncSupportEmails();
    expect(res).toMatchObject({ success: true, configured: true, initialized: true, ingested: 0 });
    expect(settingStore.has(SUPPORT_GMAIL_WATERMARK_KEY)).toBe(true);
    expect(axiosGet).not.toHaveBeenCalled();
  });

  it('ingests new customer mail, skips self/auto-reply/duplicates, and advances watermark', async () => {
    settingStore.set(SUPPORT_GMAIL_WATERMARK_KEY, '1798440000');
    settingStore.set('support_gmail_processed_m_dup', '{}');

    axiosGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/messages')) {
        return { data: { messages: [{ id: 'm_new' }, { id: 'm_self' }, { id: 'm_auto' }, { id: 'm_dup' }] } };
      }
      if (url.endsWith('/m_self')) {
        return {
          data: {
            internalDate: '1798440100000',
            payload: { headers: [{ name: 'From', value: 'contact@youthnic.com' }] },
          },
        };
      }
      if (url.endsWith('/m_auto')) {
        return {
          data: {
            internalDate: '1798440200000',
            payload: {
              headers: [
                { name: 'From', value: 'mailer@example.com' },
                { name: 'Auto-Submitted', value: 'auto-replied' },
              ],
            },
          },
        };
      }
      return {
        data: {
          internalDate: '1798440300000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'Priya Sharma <priya@example.com>' },
              { name: 'To', value: 'contact@youthnic.com' },
              { name: 'Subject', value: 'Return for #26YOU7009' },
            ],
            body: { data: b64u('Please swap size M to L.') },
          },
        },
      };
    });

    const svc = new SupportGmailSyncService();
    const res = await svc.syncSupportEmails();

    expect(res).toMatchObject({ success: true, scanned: 4, ingested: 1, filteredNonShopify: 2, skipped: 3, autoReplied: 0, errors: [] });
    expect(createdTickets).toHaveLength(1);
    expect(createdTickets[0]).toMatchObject({
      fromEmail: 'priya@example.com',
      fromName: 'Priya Sharma',
      toEmail: 'contact@youthnic.com',
      subject: 'Return for #26YOU7009',
      bodyText: 'Please swap size M to L.',
    });
    expect(syncInboundEmail).toHaveBeenCalledTimes(1);
    expect(syncCustomerHistory).toHaveBeenCalledTimes(1);
    expect(settingStore.get(SUPPORT_GMAIL_WATERMARK_KEY)).toBe('1798440300');
  });

  it('leaves failed message unmarked and holds watermark for retry', async () => {
    settingStore.set(SUPPORT_GMAIL_WATERMARK_KEY, '1798440000');
    axiosGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/messages')) return { data: { messages: [{ id: 'm_fail' }] } };
      return {
        data: {
          internalDate: '1798440500000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'buyer@example.com' },
              { name: 'Subject', value: 'Help with my order #26YOU7009' },
            ],
            body: { data: b64u('Where is my order?') },
          },
        },
      };
    });
    analyzeInboundEmail.mockRejectedValueOnce(new Error('LLM timeout'));

    const svc = new SupportGmailSyncService();
    const res = await svc.syncSupportEmails();

    expect(res.success).toBe(false);
    expect(res.ingested).toBe(0);
    expect(settingStore.has('support_gmail_processed_m_fail')).toBe(false);
    expect(settingStore.get(SUPPORT_GMAIL_WATERMARK_KEY)).toBe('1798440000');
  });

  it('follows nextPageToken pagination, advances watermark past processed markers, and avoids duplicate tickets on marker-write failure', async () => {
    settingStore.set(SUPPORT_GMAIL_WATERMARK_KEY, '1798440000');
    settingStore.set('support_gmail_processed_m_newer_done', JSON.stringify({ ticketId: 99, msgEpoch: 1798440900 }));

    axiosGet.mockImplementation(async (url: string, opts?: any) => {
      if (url.endsWith('/messages')) {
        if (!opts?.params?.pageToken) {
          return { data: { messages: [{ id: 'm_newer_done' }], nextPageToken: 'page2' } };
        }
        return { data: { messages: [{ id: 'm_older_page2' }] } };
      }
      return {
        data: {
          internalDate: '1798440200000',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'buyer2@example.com' },
              { name: 'Subject', value: 'Order #26YOU7009 status' },
            ],
            body: { data: b64u('Checking delivery status from page 2') },
          },
        },
      };
    });

    // Simulate marker upsert failure after ticket creation on the first run.
    const origUpsert = prismaMock.setting.upsert.getMockImplementation()!;
    prismaMock.setting.upsert.mockImplementationOnce(async () => {
      throw new Error('DB transient error');
    });

    const svc = new SupportGmailSyncService();
    const first = await svc.syncSupportEmails();
    expect(first).toMatchObject({ success: false, scanned: 2, ingested: 0, skipped: 1 });
    expect(createdTickets).toHaveLength(1);
    expect(createdTickets[0].aiAnalysis.gmailMessageId).toBe('m_older_page2');
    expect(settingStore.get(SUPPORT_GMAIL_WATERMARK_KEY)).toBe('1798440000');

    // Retry recovers marker without creating a duplicate ticket and advances watermark to 1798440900.
    prismaMock.setting.upsert.mockImplementation(origUpsert);
    const second = await svc.syncSupportEmails();
    expect(second).toMatchObject({ success: true, scanned: 2, ingested: 0, skipped: 2, errors: [] });
    expect(createdTickets).toHaveLength(1);
    expect(settingStore.get(SUPPORT_GMAIL_WATERMARK_KEY)).toBe('1798440900');
  });

  it('encrypts/decrypts refresh tokens and completes OAuth URL -> single-use callback -> status -> disconnect', async () => {
    const enc = encryptToken('1//secret-refresh-token');
    expect(enc.startsWith('enc:v1:')).toBe(true);
    expect(enc).not.toContain('secret-refresh-token');
    expect(decryptToken(enc)).toBe('1//secret-refresh-token');

    const svc = new SupportGmailSyncService();
    const authUrl = await svc.createOAuthUrl('contact@youthnic.com');
    const parsed = new URL(authUrl);
    const state = parsed.searchParams.get('state')!;
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'https://shopify.youthnic.shop/api/support/gmail/oauth/callback'
    );
    expect(parsed.searchParams.get('scope')).toBe(
      `https://www.googleapis.com/auth/gmail.readonly ${GMAIL_SEND_SCOPE} https://www.googleapis.com/auth/userinfo.email`
    );
    expect(parsed.searchParams.get('login_hint')).toBe('contact@youthnic.com');

    // Rejects forged state.
    await expect(svc.handleOAuthCallback('code123', 'bad-state')).rejects.toThrow(/state/i);

    axiosPost.mockResolvedValueOnce({
      data: {
        access_token: 'atok',
        refresh_token: '1//db-refresh-token',
        scope: `https://www.googleapis.com/auth/gmail.readonly ${GMAIL_SEND_SCOPE} https://www.googleapis.com/auth/userinfo.email`,
      },
    });
    axiosGet.mockResolvedValueOnce({ data: { emailAddress: 'contact@youthnic.com' } });

    const cb = await svc.handleOAuthCallback('code123', state);
    expect(cb).toEqual({ userEmail: 'contact@youthnic.com' });
    // Single-use state deleted after exchange.
    await expect(svc.handleOAuthCallback('code123', state)).rejects.toThrow(/state/i);

    // Status uses DB token (source: 'db'), reports canSend: true, and never leaks token string.
    const status = await svc.getStatus();
    expect(status).toMatchObject({
      configured: true,
      source: 'db',
      connectedEmail: 'contact@youthnic.com',
      canSend: true,
      oauthConfigured: true,
    });
    expect(JSON.stringify(status)).not.toContain('db-refresh-token');
    expect(settingStore.get(SUPPORT_GMAIL_TOKEN_KEY)).toMatch(/^enc:v1:/);
    expect(settingStore.get(SUPPORT_GMAIL_EMAIL_KEY)).toBe('contact@youthnic.com');
    expect(settingStore.get(SUPPORT_GMAIL_SCOPES_KEY)).toContain(GMAIL_SEND_SCOPE);

    // Disconnect revokes & removes DB keys including scopes, and honestly reports env fallback still active.
    axiosPost.mockResolvedValueOnce({ status: 200 });
    const discWithEnv = await svc.disconnect();
    expect(discWithEnv.disconnected).toBe(false);
    expect(discWithEnv.source).toBe('env');
    expect(settingStore.has(SUPPORT_GMAIL_TOKEN_KEY)).toBe(false);
    expect(settingStore.has(SUPPORT_GMAIL_EMAIL_KEY)).toBe(false);
    expect(settingStore.has(SUPPORT_GMAIL_SCOPES_KEY)).toBe(false);

    // Without env token and even without OAuth client, disconnect removes DB keys cleanly.
    mockConfig.supportGmail.refreshToken = '';
    mockConfig.gmail.clientSecret = '';
    settingStore.set(SUPPORT_GMAIL_TOKEN_KEY, 'enc:v1:stale');
    settingStore.set(SUPPORT_GMAIL_EMAIL_KEY, 'contact@youthnic.com');
    const discClean = await svc.disconnect();
    expect(discClean).toEqual({ disconnected: true, source: 'db' });
    expect(settingStore.has(SUPPORT_GMAIL_TOKEN_KEY)).toBe(false);
    expect(settingStore.has(SUPPORT_GMAIL_EMAIL_KEY)).toBe(false);
    mockConfig.supportGmail.refreshToken = 'rtok';
    mockConfig.gmail.clientSecret = 'csecret';
  });

  it('filters non-Shopify noise, preserves live watermark on lookbackDays backfill, and sends safe threaded auto-replies only when enabled', async () => {
    settingStore.set(SUPPORT_GMAIL_WATERMARK_KEY, '1798440000');
    settingStore.set(
      SUPPORT_AUTOMATION_KEY,
      JSON.stringify({
        shopifyOnlyFilter: true,
        skipNewsletters: true,
        autoReplyOrderStatus: true,
        autoReplyTransitDelay: false,
        autoReplyRefundStatus: false,
        autoFlagUrgentDamage: true,
        minConfidence: 0.9,
        autoAcknowledge: false,
      })
    );
    const receivedAt = String(Date.now());

    const matchedOrder = {
      id: 7009,
      shopifyOrderName: '#26YOU7009',
      customerName: 'Priya Sharma',
      customerEmail: 'priya@example.com',
      status: 'IN_TRANSIT',
      shipment: { courier: 'Velocity', waybillNumber: 'VEHR9988', trackingLocation: 'Mumbai Hub' },
      returns: [],
    };
    prismaMock.order.findFirst.mockResolvedValue(matchedOrder);
    prismaMock.order.findUnique.mockResolvedValue(matchedOrder);
    analyzeInboundEmail.mockResolvedValue({
      matchedOrderId: 7009,
      extractedOrderNumber: '26YOU7009',
      category: 'ORDER_STATUS',
      urgency: 'NORMAL',
      sentiment: 'NEUTRAL',
      flagReason: 'Order tracking inquiry',
      confidence: 0.95,
      isLearnedMatch: false,
      suggestedAction: 'Share live tracking',
      suggestedReply: 'Fallback',
    });

    axiosGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/messages')) {
        return { data: { messages: [{ id: 'm_order' }, { id: 'm_news' }] } };
      }
      if (url.endsWith('/m_news')) {
        return {
          data: {
            internalDate: '1798440100000',
            payload: {
              headers: [
                { name: 'From', value: 'deals@shopifyemail.com' },
                { name: 'List-Unsubscribe', value: '<mailto:u@shopifyemail.com>' },
                { name: 'Subject', value: 'Big Sale' },
              ],
              body: { data: b64u('Unsubscribe anytime') },
            },
          },
        };
      }
      return {
        data: {
          threadId: 'thr_7009',
          internalDate: receivedAt,
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'Priya Sharma <priya@example.com>' },
              { name: 'Subject', value: 'Status of #26YOU7009' },
              { name: 'Message-ID', value: '<msg-7009@mail.gmail.com>' },
            ],
            body: { data: b64u('Where is my order #26YOU7009?') },
          },
        },
      };
    });

    // Backfill run skips auto-reply and leaves live watermark unchanged.
    const svc = new SupportGmailSyncService();
    const backfill = await svc.syncSupportEmails({ lookbackDays: 7 });
    expect(backfill).toMatchObject({ success: true, scanned: 2, ingested: 1, filteredNonShopify: 1, autoReplied: 0 });
    expect(resendSendEmail).not.toHaveBeenCalled();
    expect(axiosPost.mock.calls.some(([url]) => String(url).includes('/messages/send'))).toBe(false);
    expect(settingStore.get(SUPPORT_GMAIL_WATERMARK_KEY)).toBe('1798440000');
    expect(createdTickets[0].suggestedReply).toContain('https://www.velocityshipping.in/track/VEHR9988');
    expect(createdTickets[0].aiAnalysis.rfcMessageId).toBe('<msg-7009@mail.gmail.com>');

    // Live run sends threaded auto-reply directly via Gmail API (never Resend) with threadId + In-Reply-To / References headers.
    axiosPost.mockImplementation(async (url: string, body: any) => {
      if (String(url).includes('/messages/send')) {
        return { data: { id: 'gm_auto_7009', threadId: body.threadId } };
      }
      return { data: { access_token: 'tok', expires_in: 3600, scope: GMAIL_SEND_SCOPE } };
    });
    settingStore.delete('support_gmail_processed_m_order');
    createdTickets.length = 0;
    const live = await svc.syncSupportEmails();
    expect(live).toMatchObject({ success: true, ingested: 1, autoReplied: 1 });
    expect(resendSendEmail).not.toHaveBeenCalled();
    const sendCalls = () => axiosPost.mock.calls.filter(([url]) => String(url).includes('/messages/send'));
    expect(sendCalls()).toHaveLength(1);
    const sentPayload = sendCalls()[0][1];
    expect(sentPayload.threadId).toBe('thr_7009');
    const decodedMime = Buffer.from(sentPayload.raw, 'base64url').toString('utf8');
    expect(decodedMime).toContain('Your ticket number is YN-00001.');
    expect(decodedMime).toContain('Auto-Submitted: auto-replied');
    expect(decodedMime).toContain('In-Reply-To: <msg-7009@mail.gmail.com>');
    expect(decodedMime).toContain('References: <msg-7009@mail.gmail.com>');
    expect(decodedMime).toContain('href="https://www.velocityshipping.in/track/VEHR9988"');
    expect(createdTickets[0].aiAnalysis.threadMessages.some((m: any) => m.via === 'AUTO_REPLY' && m.gmailMessageId === 'gm_auto_7009')).toBe(true);
    expect(JSON.parse(settingStore.get(SUPPORT_GMAIL_SUMMARY_KEY) || '{}')).toMatchObject({
      scanned: 2,
      ingested: 1,
      autoReplied: 1,
    });

    // Reprocessing within 24h must not send a duplicate auto-reply for the same order.
    settingStore.delete('support_gmail_processed_m_order');
    createdTickets.length = 0;
    const dedup = await svc.syncSupportEmails();
    expect(dedup).toMatchObject({ success: true, ingested: 1, autoReplied: 0 });
    expect(sendCalls()).toHaveLength(1);
    expect(resendSendEmail).not.toHaveBeenCalled();

    // First-ever lookback backfill initializes watermark so subsequent live mail isn't skipped.
    settingStore.delete(SUPPORT_GMAIL_WATERMARK_KEY);
    settingStore.delete('support_gmail_processed_m_order');
    createdTickets.length = 0;
    const firstBackfill = await svc.syncSupportEmails({ lookbackDays: 7 });
    expect(firstBackfill.success).toBe(true);
    expect(Number(settingStore.get(SUPPORT_GMAIL_WATERMARK_KEY))).toBeGreaterThanOrEqual(1798440500);

    // Exact-match query (never substring contains) protects unrelated orders.
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: expect.arrayContaining([
            { shopifyOrderName: { equals: '26YOU7009', mode: 'insensitive' } },
            { shopifyOrderName: { equals: '#26YOU7009', mode: 'insensitive' } },
          ]),
        },
      })
    );
    expect(JSON.stringify(prismaMock.order.findFirst.mock.calls)).not.toContain('"contains"');

    // Different sender email than order.customerEmail blocks auto-reply disclosure even outside the 24h dedup window.
    settingStore.delete('support_auto_replied_order_7009');
    settingStore.delete('support_gmail_processed_m_order');
    createdTickets.length = 0;
    prismaMock.order.findFirst.mockResolvedValue({ ...matchedOrder, customerEmail: 'realowner@example.com' });
    prismaMock.order.findUnique.mockResolvedValue({ ...matchedOrder, customerEmail: 'realowner@example.com' });
    const otherSender = await svc.syncSupportEmails();
    expect(otherSender).toMatchObject({ success: true, ingested: 1, autoReplied: 0 });
    expect(sendCalls()).toHaveLength(1);
    expect(resendSendEmail).not.toHaveBeenCalled();
  });

  describe('ticket numbers and the AI return conversation', () => {
    type Mail = { id: string; threadId: string; from: string; body: string; subject?: string; headers?: Record<string, string>; ageMs?: number };
    const inbox = new Map<string, Mail>();
    let pending: string[] = [];
    let gmailThreads: Record<string, Array<{ id: string; labelIds: string[] }>> = {};
    let sent: Array<{ threadId?: string; mime: string }> = [];
    let svc: InstanceType<typeof SupportGmailSyncService>;

    const order = {
      id: 7009,
      shopifyOrderName: '#26YOU7009',
      customerName: 'Priya Sharma',
      customerEmail: 'priya@example.com',
      status: 'DELIVERED',
      deliveredAt: new Date(Date.now() - 2 * 86400000),
      returns: [],
    };

    beforeEach(() => {
      inbox.clear();
      pending = [];
      gmailThreads = {};
      sent = [];
      svc = new SupportGmailSyncService();
      settingStore.set(SUPPORT_GMAIL_WATERMARK_KEY, String(Math.floor(Date.now() / 1000) - 60));
      prismaMock.order.findFirst.mockResolvedValue(order);
      prismaMock.order.findUnique.mockResolvedValue(order);
      analyzeInboundEmail.mockResolvedValue({
        matchedOrderId: 7009,
        category: 'GENERAL_INQUIRY',
        urgency: 'NORMAL',
        sentiment: 'NEUTRAL',
        flagReason: 'Customer mail',
        confidence: 0.95,
        suggestedReply: 'Draft',
      });
      axiosGet.mockImplementation(async (url: string) => {
        if (url.endsWith('/messages')) return { data: { messages: [...pending].reverse().map((id) => ({ id })) } };
        const thread = url.match(/\/threads\/(.+)$/);
        if (thread) return { data: { messages: gmailThreads[thread[1]] || [] } };
        const mail = inbox.get(url.split('/').pop()!)!;
        const headers = {
          From: mail.from,
          To: 'contact@youthnic.com',
          Subject: mail.subject || 'Return request',
          'Message-ID': `<${mail.id}@mail.example>`,
          ...mail.headers,
        };
        return {
          data: {
            threadId: mail.threadId,
            internalDate: String(Date.now() - (mail.ageMs || 0)),
            payload: {
              mimeType: 'text/plain',
              headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
              body: { data: b64u(mail.body) },
            },
          },
        };
      });
      axiosPost.mockImplementation(async (url: string, body: any) => {
        if (!String(url).includes('/messages/send')) return { data: { access_token: 'tok', expires_in: 3600 } };
        const id = `sent_${sent.length + 1}`;
        sent.push({ threadId: body.threadId, mime: Buffer.from(body.raw, 'base64url').toString('utf8') });
        (gmailThreads[body.threadId] ||= []).push({ id, labelIds: ['SENT'] });
        return { data: { id, threadId: body.threadId } };
      });
    });

    async function receive(mail: Mail) {
      inbox.set(mail.id, mail);
      pending = [mail.id];
      return svc.syncSupportEmails();
    }
    const priya = 'Priya Sharma <priya@example.com>';

    it('numbers the ticket, asks why, offers a free exchange, then hands over, all in one thread', async () => {
      await receive({ id: 'm1', threadId: 't1', from: priya, body: 'I want to return my kurti from order #26YOU7009.' });
      expect(sent).toHaveLength(1);
      expect(sent[0].threadId).toBe('t1');
      expect(sent[0].mime).toContain('Subject: Re: Return request');
      expect(sent[0].mime).toContain('In-Reply-To: <m1@mail.example>');
      expect(sent[0].mime).toContain('Hi Priya,');
      expect(sent[0].mime).toContain('Your ticket number is YN-00001.');
      expect(sent[0].mime).toContain("why you'd like to return it");
      expect(createdTickets[0]).toMatchObject({ status: 'REPLIED', category: 'RETURN_REQUEST' });
      expect(createdTickets[0].aiAnalysis.returnFlow.stage).toBe('ASKED_REASON');
      expect(createdTickets[0].suggestedReply).toBeNull();

      // The quoted copy of our own question must not be read as the customer's words.
      await receive({
        id: 'm2',
        threadId: 't1',
        from: priya,
        headers: { References: '<m1@mail.example>' },
        body: "It is too tight around the chest.\n\nOn Tue, 29 Dec 2026, Youthnic <contact@youthnic.com> wrote:\n> Could you tell me why you'd like to return it?",
      });
      expect(createdTickets).toHaveLength(1);
      expect(sent).toHaveLength(2);
      expect(sent[1].mime).toContain('another size, free of charge');
      expect(sent[1].mime).toContain('References: <m1@mail.example> <m2@mail.example>');
      expect(sent[1].mime).not.toContain('Your ticket number is');
      expect(sent[1].mime).toContain('Ticket YN-00001');
      expect(createdTickets[0].aiAnalysis.returnFlow.stage).toBe('OFFERED_EXCHANGE');

      await receive({ id: 'm3', threadId: 't1', from: priya, body: 'Yes please, size L' });
      expect(sent).toHaveLength(3);
      expect(sent[2].mime).toContain('passed your exchange request to our team');
      expect(createdTickets[0]).toMatchObject({ status: 'OPEN', category: 'EXCHANGE_REQUEST' });
      expect(createdTickets[0].aiAnalysis.returnFlow.stage).toBe('CONFIRMED_EXCHANGE');

      await receive({ id: 'm4', threadId: 't1', from: priya, body: 'ok thanks' });
      expect(sent).toHaveLength(3);
      expect(createdTickets[0]).toMatchObject({ status: 'OPEN', category: 'EXCHANGE_REQUEST' });
      expect(createdTickets[0].aiAnalysis.threadMessages.map((m: any) => m.direction)).toEqual([
        'INBOUND', 'OUTBOUND', 'INBOUND', 'OUTBOUND', 'INBOUND', 'OUTBOUND', 'INBOUND',
      ]);
    });

    it('acknowledges other mail once, leaving the ticket open with a draft for the team', async () => {
      await receive({ id: 'm1', threadId: 't1', from: priya, subject: 'Question', body: 'Is order #26YOU7009 gift wrapped?' });
      await receive({ id: 'm2', threadId: 't1', from: priya, subject: 'Question', body: 'Please let me know' });
      expect(sent).toHaveLength(1);
      expect(sent[0].mime).toContain('Your ticket number is YN-00001.');
      expect(createdTickets[0].status).toBe('OPEN');
      expect(createdTickets[0].repliedAt).toBeUndefined();
      expect(createdTickets[0].suggestedReply).toBeTruthy();
    });

    it('does not guess which order when the sender has several', async () => {
      const older = { ...order, id: 7001, shopifyOrderName: '#26YOU7001' };
      prismaMock.order.findMany.mockImplementation(async ({ where }: any) => (where?.customerEmail ? [order, older] : []));
      await receive({ id: 'm1', threadId: 't1', from: priya, body: 'I want to return my kurti, it is too tight' });
      expect(sent[0].mime).toContain('within 7 days of delivery');
      expect(sent[0].mime).toContain('send your order number');
      expect(createdTickets[0].aiAnalysis.orderMeant).toBe(false);

      await receive({ id: 'm2', threadId: 't1', from: priya, body: 'Yes, size L. Order #26YOU7009' });
      expect(sent[1].mime).toContain('passed your exchange request');
      expect(sent[1].mime).not.toContain('send your order number');
      expect(createdTickets[0].aiAnalysis.orderMeant).toBe(true);
    });

    it('moves to the order the customer names and ignores the stale reply subject', async () => {
      const older = { ...order, id: 7001, shopifyOrderName: '#26YOU7001' };
      prismaMock.order.findUnique.mockImplementation(async ({ where }: any) => (where.id === 7001 ? older : order));
      analyzeInboundEmail.mockImplementation(async ({ subject, bodyText }: any) => ({
        matchedOrderId: `${subject} ${bodyText}`.match(/26YOU(\d+)/)?.[1] === '7001' ? 7001 : 7009,
        category: 'GENERAL_INQUIRY',
        sentiment: 'NEUTRAL',
        urgency: 'NORMAL',
        confidence: 0.95,
      }));
      const subject = 'Return #26YOU7009';
      await receive({ id: 'm1', threadId: 't1', from: priya, subject, body: 'It is too tight' });
      expect(createdTickets[0].orderId).toBe(7009);
      await receive({ id: 'm2', threadId: 't1', from: priya, subject: `Re: ${subject}`, body: 'Sorry, it is order #26YOU7001, size L' });
      expect(createdTickets[0].orderId).toBe(7001);
      await receive({ id: 'm3', threadId: 't1', from: priya, subject: `Re: ${subject}`, body: 'Any update?' });
      expect(createdTickets[0]).toMatchObject({ orderId: 7001, shopifyOrderName: '#26YOU7001' });
    });

    it('does not acknowledge into a thread the team started', async () => {
      gmailThreads.t1 = [{ id: 'staff_wrote_first', labelIds: ['SENT'] }];
      await receive({ id: 'm1', threadId: 't1', from: priya, subject: 'Re: Hello', body: 'Is order #26YOU7009 gift wrapped?' });
      expect(createdTickets).toHaveLength(1);
      expect(sent).toHaveLength(0);
    });

    it('stays quiet once a person has answered from Gmail itself', async () => {
      await receive({ id: 'm1', threadId: 't1', from: priya, body: 'I want to return order #26YOU7009' });
      gmailThreads.t1.push({ id: 'typed_in_gmail', labelIds: ['SENT'] });
      await receive({ id: 'm2', threadId: 't1', from: priya, body: 'The size is too small' });
      expect(sent).toHaveLength(1);
      expect(createdTickets[0].status).toBe('OPEN');
    });

    it('joins a new thread by ticket number only for the ticket owner', async () => {
      await receive({ id: 'm1', threadId: 't1', from: priya, body: 'Order #26YOU7009 kurti query' });
      await receive({ id: 'm2', threadId: 't2', from: priya, subject: 'About YN-00001', body: 'Any update on my order?' });
      expect(createdTickets).toHaveLength(1);
      expect(createdTickets[0].aiAnalysis).toMatchObject({ gmailThreadId: 't2', threadSubject: 'About YN-00001' });

      await receive({ id: 'm3', threadId: 't3', from: 'Someone <other@example.com>', subject: 'YN-00001', body: 'Where is this order?' });
      expect(createdTickets).toHaveLength(2);
      expect(createdTickets[0].aiAnalysis.threadMessages.some((m: any) => m.authorEmail === 'other@example.com')).toBe(false);
    });

    it('never answers stale, bulk, or own-domain mail, and caps replies per sender', async () => {
      await receive({ id: 'old', threadId: 'a', from: priya, body: 'order help', ageMs: 25 * 3600000 });
      await receive({ id: 'auto', threadId: 'b', from: priya, body: 'order help', headers: { Precedence: 'bulk' } });
      await receive({ id: 'staff', threadId: 'c', from: 'Ops <ops@youthnic.com>', body: 'order help' });
      expect(sent).toHaveLength(0);

      for (let i = 0; i < 7; i++) {
        await receive({ id: `n${i}`, threadId: `n${i}`, from: priya, body: `order help ${i}` });
      }
      expect(sent).toHaveLength(5);
    });

    it('sends nothing when both switches are off', async () => {
      settingStore.set(SUPPORT_AUTOMATION_KEY, JSON.stringify({ autoAcknowledge: false, aiReturnAssistant: false }));
      await receive({ id: 'm1', threadId: 't1', from: priya, body: 'I want to return order #26YOU7009' });
      expect(createdTickets).toHaveLength(1);
      expect(sent).toHaveLength(0);
      expect(createdTickets[0].suggestedReply).toContain("why you'd like to return it");
    });
  });

  it('builds safe multipart MIME with clickable links and throws actionable Gmail send errors (never Resend)', async () => {
    const html = linkifyPlainTextToHtml('Open https://shopify.youthnic.shop/r/o.6808.abc, or <script>alert(1)</script>');
    expect(html).toContain('<a href="https://shopify.youthnic.shop/r/o.6808.abc"');
    expect(html).toContain('</a>, or &lt;script&gt;alert(1)&lt;/script&gt;');

    const mime = buildRawGmailMime({
      fromName: 'Youthnic',
      fromEmail: 'contact@youthnic.com',
      to: 'buyer@example.com\r\nBcc: evil@example.com',
      subject: 'Re: ₹769 refund for #26YOU6808',
      text: 'Link: https://shopify.youthnic.shop/r/o.6808.abc',
      inReplyTo: '<msg1@gmail.com>',
    });
    expect(mime).toContain('To: buyer@example.com Bcc: evil@example.com');
    expect(mime).not.toContain('\r\nBcc:');
    expect(mime).toContain('Subject: =?UTF-8?B?');
    expect(mime).toContain('Content-Type: multipart/alternative;');

    const svc = new SupportGmailSyncService();

    // Missing gmail.send scope on Google 403 maps to SupportGmailSendError(403, 'MISSING_SEND_SCOPE').
    axiosPost.mockImplementation(async (url: string) => {
      if (String(url).includes('/messages/send')) {
        const err: any = new Error('Request had insufficient authentication scopes.');
        err.response = { status: 403, data: { error: { message: 'Request had insufficient authentication scopes.', status: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' } } };
        throw err;
      }
      return { data: { access_token: 'tok', expires_in: 3600 } };
    });
    await expect(
      svc.sendThreadEmail({ to: 'buyer@example.com', subject: 'Re: Hi', text: 'Test link https://youthnic.com', threadId: 'thr_1' })
    ).rejects.toMatchObject({ name: 'SupportGmailSendError', status: 403, code: 'MISSING_SEND_SCOPE' });
    expect(resendSendEmail).not.toHaveBeenCalled();

    // Unconnected mailbox throws 503 NOT_CONNECTED.
    mockConfig.supportGmail.refreshToken = '';
    await expect(
      svc.sendThreadEmail({ to: 'buyer@example.com', subject: 'Re: Hi', text: 'Hello' })
    ).rejects.toBeInstanceOf(SupportGmailSendError);
    mockConfig.supportGmail.refreshToken = 'rtok';
  });
});
