import { beforeEach, describe, expect, it, vi } from 'vitest';

// The whole RTO conversation through the real Gmail sync, with Gmail, the
// database, Shopify and Firebase faked: offer, confirmation, one new order.
const { axiosGet, axiosPost } = vi.hoisted(() => ({ axiosGet: vi.fn(), axiosPost: vi.fn() }));
vi.mock('axios', () => ({ default: { get: axiosGet, post: axiosPost } }));
vi.mock('../src/utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../src/config', () => ({
  config: {
    appBaseUrl: 'https://shopify.youthnic.shop',
    gmail: { clientId: 'cid', clientSecret: 'csecret' },
    supportGmail: { refreshToken: 'rtok', userEmail: 'contact@youthnic.com', query: 'in:inbox', enabled: true },
    metaLlm: { apiKey: '', baseUrl: '', model: '', fallbackModel: '' },
    velocity: {},
    delhivery: {},
  },
}));
vi.mock('../src/modules/firebase/firebase.service', () => ({
  default: { syncInboundEmail: vi.fn(), syncCustomerHistory: vi.fn() },
}));
// The learning store talks to the live Firebase database; tests never may.
vi.mock('../src/modules/ai/firebase-learning-store.service', async (importOriginal) => {
  const quiet = new Proxy({}, { get: (_target, name) => (name === 'then' ? undefined : async () => null) });
  return { ...(await importOriginal<object>()), firebaseLearningStore: quiet, default: quiet };
});
vi.mock('../src/modules/ai/email-analyzer.service', () => ({
  default: {
    analyzeInboundEmail: vi.fn(async () => ({
      matchedOrderId: 1,
      extractedOrderNumber: '26YOU1001',
      category: 'ORDER_STATUS',
      urgency: 'NORMAL',
      sentiment: 'NEUTRAL',
      flagReason: null,
      confidence: 0.95,
      isLearnedMatch: false,
      suggestedAction: 'Reply with status',
      suggestedReply: 'We are checking.',
    })),
  },
}));

const db = vi.hoisted(() => ({
  settings: new Map<string, string>(),
  tickets: [] as any[],
  orders: [] as any[],
}));
vi.mock('../src/database/prisma', () => {
  const nameMatches = (order: any, clause: any) => {
    const rule = clause.shopifyOrderName;
    const name = order.shopifyOrderName.toLowerCase();
    if (rule?.equals) return name === rule.equals.toLowerCase();
    if (rule?.startsWith) return name.startsWith(rule.startsWith.toLowerCase());
    return false;
  };
  const find = (where: any) =>
    db.orders.filter((order) =>
      where.OR
        ? where.OR.some((clause: any) => nameMatches(order, clause))
        : order.customerEmail === where.customerEmail?.equals
    );
  const withOrder = (ticket: any) =>
    ticket && { ...ticket, order: db.orders.find((o) => o.id === ticket.orderId) || null };
  return {
    default: {
      setting: {
        findUnique: async ({ where }: any) =>
          db.settings.has(where.key) ? { key: where.key, value: db.settings.get(where.key) } : null,
        create: async ({ data }: any) => {
          if (db.settings.has(data.key)) throw Object.assign(new Error('unique'), { code: 'P2002' });
          db.settings.set(data.key, data.value);
        },
        upsert: async ({ where, create, update }: any) => {
          db.settings.set(where.key, db.settings.has(where.key) ? update.value : create.value);
        },
        update: async ({ where, data }: any) => void db.settings.set(where.key, data.value),
        updateMany: async ({ where, data }: any) => {
          if (db.settings.get(where.key) !== where.value) return { count: 0 };
          db.settings.set(where.key, data.value);
          return { count: 1 };
        },
        deleteMany: async ({ where }: any) => {
          if (db.settings.get(where.key) !== where.value) return { count: 0 };
          db.settings.delete(where.key);
          return { count: 1 };
        },
      },
      inboundEmail: {
        create: async ({ data }: any) => {
          const row = { id: db.tickets.length + 1, createdAt: new Date(), ...data };
          db.tickets.push(row);
          return withOrder(row);
        },
        findFirst: async ({ where }: any) => {
          const path = where.aiAnalysis?.path?.[0];
          if (path) return withOrder(db.tickets.find((t) => t.aiAnalysis?.[path] === where.aiAnalysis.equals)) || null;
          return withOrder(db.tickets.find((t) => t.id === where.id && t.fromEmail === where.fromEmail.equals)) || null;
        },
        findUnique: async ({ where }: any) => withOrder(db.tickets.find((t) => t.id === where.id)) || null,
        findMany: async () => [],
        update: async ({ where, data }: any) => {
          const row = db.tickets.find((t) => t.id === where.id);
          Object.assign(row, data);
          return withOrder(row);
        },
      },
      order: {
        findFirst: async ({ where }: any) => find(where)[0] || null,
        findUnique: async ({ where }: any) => db.orders.find((o) => o.id === where.id) || null,
        findMany: async ({ where }: any) => find(where),
      },
      return: { findUnique: async () => null },
      syncLog: { create: async () => undefined },
    },
  };
});

const shopify = vi.hoisted(() => ({
  getVariantStock: vi.fn(),
  createReshipmentOrderOnShopify: vi.fn(),
  fetchOrder: vi.fn(),
  addOrderTags: vi.fn(async () => undefined),
}));
vi.mock('../src/modules/shopify/shopify.service', () => ({ default: shopify }));
vi.mock('../src/modules/orders/order.service', () => ({
  default: { getOrderNdrDetails: vi.fn(async () => ({})), syncOrderFromWebhook: vi.fn(async () => undefined) },
}));

import {
  GMAIL_SEND_SCOPE,
  SUPPORT_GMAIL_SCOPES_KEY,
  SUPPORT_GMAIL_WATERMARK_KEY,
  SupportGmailSyncService,
} from '../src/modules/support/support-gmail-sync.service';
import { SUPPORT_AUTOMATION_KEY } from '../src/modules/support/support-shopify-filter';
import { RESHIP_CONFIRM_LINE } from '../src/modules/support/support-case';

const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const sent: string[] = [];
let inbox: { id: string; body: string } | null = null;

function order() {
  return {
    id: 1,
    shopifyOrderId: '5001',
    shopifyOrderName: '#26YOU1001',
    status: 'RTO_INITIATED',
    paymentMethod: 'COD',
    financialStatus: 'PENDING',
    totalAmount: 1499,
    createdAt: new Date(),
    customerName: 'Aarav Mehta',
    customerEmail: 'aarav@example.com',
    customerAddress: '14 Rose Lane',
    customerCity: 'Ludhiana',
    customerState: 'Punjab',
    customerPincode: '141001',
    items: [{ id: 11, shopifyVariantId: '900', title: 'Cotton Kurta', quantity: 1, price: 1499 }],
    returns: [],
    emailLogs: [],
    shipment: {
      courier: 'Velocity',
      waybillNumber: 'VEL123',
      status: 'RTO',
      trackingLogs: [{ status: 'UNDELIVERED', remark: 'Consignee not available', scannedAt: new Date() }],
    },
  };
}

async function receive(svc: SupportGmailSyncService, id: string, body: string) {
  inbox = { id, body };
  return svc.syncSupportEmails();
}

describe('RTO reshipment conversation', () => {
  let svc: SupportGmailSyncService;

  const configure = (autoCreateOrders: boolean) =>
    db.settings.set(SUPPORT_AUTOMATION_KEY, JSON.stringify({ autoReplyOrderStatus: true, autoCreateOrders }));

  beforeEach(() => {
    vi.clearAllMocks();
    db.settings.clear();
    db.tickets.length = 0;
    db.orders.length = 0;
    db.orders.push(order());
    sent.length = 0;
    db.settings.set(SUPPORT_GMAIL_WATERMARK_KEY, String(Math.floor(Date.now() / 1000) - 3600));
    db.settings.set(SUPPORT_GMAIL_SCOPES_KEY, GMAIL_SEND_SCOPE);
    shopify.getVariantStock.mockResolvedValue(new Map([['900', 4]]));
    shopify.createReshipmentOrderOnShopify.mockResolvedValue({
      shopifyOrderId: '6001',
      shopifyOrderName: '#26YOU1001-RS',
    });

    axiosGet.mockImplementation(async (url: string) => {
      if (url.endsWith('/messages')) return { data: { messages: [{ id: inbox!.id }] } };
      if (url.includes('/threads/')) return { data: { messages: [] } };
      return {
        data: {
          threadId: 'thread-1',
          internalDate: String(Date.now()),
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'Aarav Mehta <aarav@example.com>' },
              { name: 'To', value: 'contact@youthnic.com' },
              { name: 'Subject', value: 'Where is my order #26YOU1001' },
              { name: 'Message-ID', value: `<${inbox!.id}@mail.example>` },
            ],
            body: { data: b64u(inbox!.body) },
          },
        },
      };
    });
    axiosPost.mockImplementation(async (url: string, body: any) => {
      if (!url.includes('/messages/send')) return { data: { access_token: 'tok', expires_in: 3600 } };
      sent.push(Buffer.from(body.raw, 'base64url').toString('utf8'));
      return { data: { id: `sent-${sent.length}`, threadId: body.threadId } };
    });
    svc = new SupportGmailSyncService();
  });

  const flow = () => db.tickets[0].aiAnalysis.reshipFlow?.stage;
  const mailText = (mime: string) =>
    [...mime.matchAll(/Content-Transfer-Encoding: base64\r?\n\r?\n([A-Za-z0-9+/=\r\n]+)/g)]
      .map((m) => Buffer.from(m[1], 'base64').toString('utf8'))
      .join('\n') || mime;

  it('offers a new order, creates exactly one on a yes, and ignores repeats', async () => {
    configure(true);
    await receive(svc, 'm1', 'Where is my order?');
    expect(sent).toHaveLength(1);
    expect(mailText(sent[0])).toContain('could not reach you');
    expect(mailText(sent[0])).toContain(RESHIP_CONFIRM_LINE);
    expect(flow()).toBe('OFFERED');
    expect(shopify.createReshipmentOrderOnShopify).not.toHaveBeenCalled();

    await receive(svc, 'm2', 'Yes, please send it');
    expect(shopify.createReshipmentOrderOnShopify).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(2);
    expect(mailText(sent[1])).toContain('#26YOU1001-RS');
    expect(flow()).toBe('CREATED');
    expect(db.tickets[0].aiAnalysis.actions).toHaveLength(1);

    await receive(svc, 'm2', 'Yes, please send it'); // the same Gmail message again
    await receive(svc, 'm3', 'Yes, please send it'); // the customer writes it twice
    expect(shopify.createReshipmentOrderOnShopify).toHaveBeenCalledTimes(1);
    expect(db.tickets).toHaveLength(1);
  });

  it('waits for a person when automatic order creation is off (the default)', async () => {
    configure(false);
    await receive(svc, 'm1', 'Where is my order?');
    await receive(svc, 'm2', 'Yes');
    expect(flow()).toBe('CONFIRMED');
    expect(shopify.createReshipmentOrderOnShopify).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(db.tickets[0].suggestedReply).toContain('arranging your new order');
  });

  it('sends a changed address to a person', async () => {
    configure(true);
    await receive(svc, 'm1', 'Where is my order?');
    await receive(svc, 'm2', 'Yes but send it to my new address in Delhi');
    expect(flow()).toBe('NEEDS_AGENT');
    expect(shopify.createReshipmentOrderOnShopify).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });

  it('says nothing about a booking it could not make', async () => {
    configure(true);
    await receive(svc, 'm1', 'Where is my order?');
    shopify.getVariantStock.mockResolvedValue(new Map([['900', 0]]));
    await receive(svc, 'm2', 'Yes');
    expect(shopify.createReshipmentOrderOnShopify).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(db.tickets[0].aiAnalysis.actionBlocked).toContain('out of stock');
    expect(db.tickets[0].status).not.toBe('REPLIED');
  });

  it('sends no returns answer on its own when the records disagree', async () => {
    configure(true);
    Object.assign(db.orders[0], { status: 'DELIVERED', deliveredAt: new Date(), shipment: { courier: 'Velocity', waybillNumber: 'VEL123', status: 'DELIVERED' } });
    await receive(svc, 'm1', 'I have not received my parcel. I want to return it.');
    expect(db.tickets[0].aiAnalysis.assistant?.body).toBeTruthy();
    expect(db.tickets[0].aiAnalysis.discrepancies).toContain('Customer says the parcel marked delivered has not arrived');
    // Only the ticket number goes out; the drafted answer waits for a person.
    expect(mailText(sent[0])).not.toContain(db.tickets[0].aiAnalysis.assistant.body.split('\n')[0]);
    expect(db.tickets[0].status).not.toBe('REPLIED');
  });

  it('does not offer or claim a reason when the courier gave none', async () => {
    configure(true);
    db.orders[0].shipment.trackingLogs = [];
    await receive(svc, 'm1', 'Where is my order?');
    expect(db.tickets[0].aiAnalysis.discrepancies).toContain('Courier has not given a clear reason for non-delivery');
    expect(db.tickets[0].suggestedReply).toContain('We are still checking');
    // A conflict in the records is a person's call: only the ticket number goes out.
    expect(sent.join('')).not.toContain(RESHIP_CONFIRM_LINE);
    expect(flow()).toBeUndefined();
  });
});
