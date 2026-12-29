import prisma from '../../database/prisma';
import { config } from '../../config';
import { isVelocityCourier } from '../../utils/courier';

export const IST_OFFSET_MS = 5.5 * 3600 * 1000;

export type PaymentRailName = 'Delhivery' | 'EaseBuzz' | 'PhonePe' | 'Velocity';

/** 'YYYY-MM' of an instant in IST (+05:30). */
export function monthOf(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Human-readable month label (e.g. 'October 2026') for a 'YYYY-MM' key, independent of server TZ. */
export function monthLabel(monthKey: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!m) return monthKey;
  return new Date(Date.UTC(+m[1], +m[2] - 1, 15)).toLocaleString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/** 'YYYY-MM' → the month's start and end instants in IST, plus a label. */
export function monthRange(month: string): { start: Date; end: Date; label: string } {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) throw new Error(`Month must be YYYY-MM, got "${month}"`);
  const year = +m[1];
  const monthIndex = +m[2] - 1;
  if (monthIndex < 0 || monthIndex > 11) throw new Error(`Month must be YYYY-MM, got "${month}"`);
  const start = new Date(Date.UTC(year, monthIndex, 1) - IST_OFFSET_MS);
  const end = new Date(Date.UTC(year, monthIndex + 1, 1) - IST_OFFSET_MS);
  const label = new Date(Date.UTC(year, monthIndex, 15)).toLocaleString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { start, end, label };
}

/** The month before `now` (in IST) as 'YYYY-MM'. */
export function previousMonth(now: Date = new Date()): string {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCMonth() === 0 ? ist.getUTCFullYear() - 1 : ist.getUTCFullYear();
  const month = ist.getUTCMonth() === 0 ? 12 : ist.getUTCMonth();
  return `${year}-${String(month).padStart(2, '0')}`;
}

/** An instant as an Excel date cell showing the IST calendar date. */
export function istDay(value?: Date | string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

export const money = (value?: number | null): number | null =>
  value === null || value === undefined || Number.isNaN(value) ? null : Math.round(value * 100) / 100;

export function sum(values: Array<number | null | undefined>): number {
  return Math.round(values.reduce<number>((total, v) => total + (v || 0), 0) * 100) / 100;
}

/**
 * Attribute an order's payment rail strictly into:
 *   - "Delhivery"
 *   - "EaseBuzz"
 *   - "PhonePe"
 *   - "Velocity"
 */
export function resolvePaymentRailName(order: {
  paymentReceivedSource?: string | null;
  paymentGateway?: string | null;
  paymentProvider?: string | null;
  paymentAggregator?: string | null;
  paymentMethod?: string | null;
  tags?: string | null;
  shipment?: { courier?: string | null; labelUrl?: string | null; waybillNumber?: string | null } | null;
}): PaymentRailName {
  const isCod = order.paymentMethod === 'COD' || (order.paymentGateway || '').toLowerCase().includes('cash');
  const courier = order.shipment?.courier || '';
  const labelUrl = order.shipment?.labelUrl || '';
  const waybill = order.shipment?.waybillNumber || '';
  const src = (order.paymentReceivedSource || '').toLowerCase();
  const gwAll = `${order.paymentProvider || ''} ${order.paymentAggregator || ''} ${order.paymentGateway || ''} ${order.tags || ''}`.toLowerCase();

  if (src.includes('velocity') || isVelocityCourier(courier, labelUrl, waybill)) {
    return 'Velocity';
  }
  if (isCod) {
    return 'Delhivery';
  }
  if (src.includes('phonepe') || gwAll.includes('phonepe') || gwAll.includes('phone_pe')) {
    return 'PhonePe';
  }
  if (src.includes('gokwik') || src.includes('easebuzz') || gwAll.includes('gokwik') || gwAll.includes('easebuzz')) {
    return 'EaseBuzz';
  }
  return 'EaseBuzz';
}

/** OMS or Shopify `-EX-FWD` replacement orders: ₹0, not a sale; their freight belongs to the parent exchange. */
export function isExchangeReplacement(order: {
  paymentMethod?: string | null;
  shopifyOrderId?: string | null;
  shopifyOrderName?: string | null;
  tags?: string | null;
}): boolean {
  if (order.paymentMethod === 'EXCHANGE') return true;
  if (/^EX-FWD-/.test(order.shopifyOrderId || '')) return true;
  const bareName = (order.shopifyOrderName || '').replace(/^#+/, '').trim();
  if (/-EX-FWD$/i.test(bareName)) return true;
  return (order.tags || '').toUpperCase().includes('EXCHANGE_FORWARD');
}

/** Duplicate Shopify draft order linked to a parent order (`paymentVerificationSource: 'duplicate_draft_of:#...'`). */
export function isDuplicateDraft(order: {
  paymentVerificationSource?: string | null;
}): boolean {
  return String(order?.paymentVerificationSource || '').startsWith('duplicate_draft_of:');
}

/** Real customer sale order: excludes ₹0 exchange replacements and duplicate draft orders. */
export function isRealSaleOrder(order: {
  paymentMethod?: string | null;
  shopifyOrderId?: string | null;
  shopifyOrderName?: string | null;
  tags?: string | null;
  paymentVerificationSource?: string | null;
}): boolean {
  return !isExchangeReplacement(order) && !isDuplicateDraft(order);
}

/** Extract parent order identifiers (legacy EX-FWD-<id> and Shopify #<Order>-EX-FWD name / Parent tag). */
export function parseParentOrderRefFromExchange(order: {
  shopifyOrderId?: string | null;
  shopifyOrderName?: string | null;
  tags?: string | null;
}): { parentShopifyOrderId: string | null; parentOrderNames: string[] } {
  const parentShopifyOrderId = order.shopifyOrderId?.startsWith('EX-FWD-')
    ? order.shopifyOrderId.slice('EX-FWD-'.length) || null
    : null;

  const candidates = new Set<string>();
  const cleanName = (order.shopifyOrderName || '').trim().replace(/^#+/, '');
  if (/-EX-FWD$/i.test(cleanName)) {
    const base = cleanName.replace(/-EX-FWD$/i, '').trim();
    if (base) {
      candidates.add(base);
      candidates.add(`#${base}`);
    }
  }
  const parentTagMatch = /(?:^|,)\s*Parent:([^,]+)/i.exec(order.tags || '');
  if (parentTagMatch?.[1]) {
    const tagParent = parentTagMatch[1].trim().replace(/^#+/, '');
    if (tagParent) {
      candidates.add(tagParent);
      candidates.add(`#${tagParent}`);
    }
  }
  return {
    parentShopifyOrderId,
    parentOrderNames: Array.from(candidates),
  };
}

export const GST_STATE_CODES: Record<string, string> = {
  'jammu and kashmir': '01',
  'jammu & kashmir': '01',
  'himachal pradesh': '02',
  'punjab': '03',
  'chandigarh': '04',
  'uttarakhand': '05',
  'haryana': '06',
  'delhi': '07',
  'rajasthan': '08',
  'uttar pradesh': '09',
  'bihar': '10',
  'sikkim': '11',
  'arunachal pradesh': '12',
  'nagaland': '13',
  'manipur': '14',
  'mizoram': '15',
  'tripura': '16',
  'meghalaya': '17',
  'assam': '18',
  'west bengal': '19',
  'jharkhand': '20',
  'odisha': '21',
  'chhattisgarh': '22',
  'madhya pradesh': '23',
  'gujarat': '24',
  'dadra and nagar haveli': '26',
  'daman and diu': '26',
  'maharashtra': '27',
  'andhra pradesh': '37',
  'karnataka': '29',
  'goa': '30',
  'lakshadweep': '31',
  'kerala': '32',
  'tamil nadu': '33',
  'puducherry': '34',
  'andaman and nicobar islands': '35',
  'telangana': '36',
  'ladakh': '38',
};

/**
 * Maps an Indian state or union territory name to its two-digit GST state code.
 * Defaults to '99' for unknown or unspecified states.
 */
export function getGstStateCode(stateName?: string | null): string {
  const norm = (stateName || '').toLowerCase().trim().replace(/[^a-z0-9 &]/g, '');
  return GST_STATE_CODES[norm] || '99';
}

export const RECIPIENTS_KEY = 'accounts_report_recipients';
export const CC_RECIPIENTS_KEY = 'accounts_report_cc_recipients';

/**
 * Splits a delimiter-separated email string into a deduplicated list of lowercase valid emails.
 */
export function parseRecipients(value?: string | null): string[] {
  return Array.from(
    new Set(
      (value || '')
        .split(/[,;\s]+/)
        .map((email) => email.trim().toLowerCase())
        .filter((email) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
    )
  );
}

/**
 * Retrieves the primary email recipients for monthly accounting reports from settings.
 */
export async function getReportRecipients(): Promise<string[]> {
  const stored = await prisma.setting.findUnique({ where: { key: RECIPIENTS_KEY } });
  const list = parseRecipients(stored?.value ?? config.accounts.reportRecipients);
  return list.length ? list : ['accounts2@vbexports.co.in'];
}

/**
 * Retrieves the CC email recipients for monthly accounting reports from settings.
 */
export async function getReportCcRecipients(): Promise<string[]> {
  const stored = await prisma.setting.findUnique({ where: { key: CC_RECIPIENTS_KEY } });
  const list = parseRecipients(stored?.value ?? config.accounts.reportCcRecipients);
  return list.length ? list : ['returnorders@vbexports.co.in', 'vaibhav@vbexports.co.in', 'accounts@vbexports.co.in'];
}

/** Computes a ledger row's payment reconciliation status. Pure. */
export function paymentStatus(row: {
  order: { deliveredAt?: unknown };
  today: { outstanding: number; sales: number; receipts: number };
}): string {
  const o = row.order;
  const t = row.today;
  if (Math.abs(t.outstanding) <= 1) return t.sales || t.receipts ? 'Reconciled' : 'No sale, no money';
  if (t.outstanding > 0) return t.receipts > 0 ? 'Short paid' : 'Awaiting payment';
  return o.deliveredAt ? 'Excess / refund not recorded' : 'Advance before delivery';
}
