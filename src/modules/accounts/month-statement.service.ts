/**
 * Month-by-month statement: opening balance, money collected from customers, every expense,
 * and the net carried into the next month. Money figures come from the same order movements
 * as the accounts pack; freight comes from billed parcel charges only.
 */
import prisma from '../../database/prisma';
import { isRealSaleOrder, monthOf, sum } from './accounts-helpers';
import { computeMonth, isCodOrder, loadPackData, orderMovements, shiftMonth, type PackData } from './monthly-pack.service';

/** Settings key prefix for the expenses the app cannot see itself (Meta ads and the like). */
export const OTHER_EXPENSE_PREFIX = 'statement_expenses:';
export interface OtherExpense { label: string; amount: number }

export interface StatementRow {
  month: string;
  opening: number;
  collected: number; // paid by customers, before gateway and courier deductions
  gatewayFees: number; // MDR and GST kept by the payment gateway
  codShortfall: number; // cash the courier collected but did not pass on
  refunds: number;
  forward: number;
  rto: number;
  returnFreight: number; // return pickups and exchange parcels
  otherFreight: number;
  otherExpenses: number;
  otherItems: OtherExpense[];
  expenses: number;
  net: number;
  closing: number;
  unbilledFreight: number; // still on an estimate, so not yet in expenses
  outstanding: number; // sales not yet received at the end of the month
}

/** Pure. */
export function buildMonthStatement(data: PackData, extras: Map<string, OtherExpense[]>, now: Date): StatementRow[] {
  const current = monthOf(now) as string;
  const movements = data.orders
    .filter((o) => isRealSaleOrder(o))
    .flatMap((o) => orderMovements(o, data, now).map((m) => ({ ...m, cod: isCodOrder(o) })));
  const known = [...movements.map((m) => m.month), ...data.orders.map((o) => monthOf(o.shopifyCreatedAt)), ...extras.keys()]
    .filter((m): m is string => Boolean(m) && (m as string) <= current)
    .sort();
  if (!known.length) return [];

  const rows: StatementRow[] = [];
  let opening = 0;
  let outstanding = 0;
  for (let month = known[0]; month <= current; month = shiftMonth(month, 1)) {
    const inMonth = movements.filter((m) => m.month === month);
    const gatewayFees = sum(inMonth.filter((m) => !m.cod).map((m) => m.deductions));
    const codShortfall = sum(inMonth.filter((m) => m.cod).map((m) => m.deductions));
    const collected = sum([...inMonth.filter((m) => m.receipts > 0).map((m) => m.receipts), gatewayFees, codShortfall]);
    const refunds = sum(inMonth.filter((m) => m.receipts < 0).map((m) => -m.receipts));

    const charges = computeMonth(data, month, now).charges.filter((c) => c.category !== 'Gateway');
    const freight = (...kinds: string[]) => sum(charges.filter((c) => c.actual && kinds.includes(c.category)).map((c) => c.total));
    const forward = freight('Forward');
    const rto = freight('RTO');
    const returnFreight = freight('Reverse', 'Exchange');
    const otherFreight = freight('Other');

    const otherItems = extras.get(month) || [];
    const otherExpenses = sum(otherItems.map((i) => i.amount));
    const expenses = sum([gatewayFees, codShortfall, refunds, forward, rto, returnFreight, otherFreight, otherExpenses]);
    const net = sum([collected, -expenses]);
    const closing = sum([opening, net]);
    outstanding = sum([outstanding, ...inMonth.map((m) => m.sales - m.returns - m.deductions - m.receipts)]);

    rows.push({
      month, opening, collected, gatewayFees, codShortfall, refunds, forward, rto, returnFreight, otherFreight,
      otherExpenses, otherItems, expenses, net, closing,
      unbilledFreight: sum(charges.filter((c) => !c.actual).map((c) => c.total)),
      outstanding,
    });
    opening = closing;
  }
  return rows;
}

async function loadOtherExpenses(): Promise<Map<string, OtherExpense[]>> {
  const rows = await prisma.setting.findMany({ where: { key: { startsWith: OTHER_EXPENSE_PREFIX } } });
  const out = new Map<string, OtherExpense[]>();
  for (const row of rows) {
    try {
      out.set(row.key.slice(OTHER_EXPENSE_PREFIX.length), JSON.parse(row.value));
    } catch {
      // an unreadable entry is left out rather than breaking the statement
    }
  }
  return out;
}

export async function getMonthStatement(now: Date = new Date()): Promise<StatementRow[]> {
  const [data, extras, invoices] = await Promise.all([
    loadPackData(monthOf(now) as string),
    loadOtherExpenses(),
    prisma.providerInvoice.findMany(), // every month's itemised bills, not just the last two
  ]);
  return buildMonthStatement({ ...data, invoices }, extras, now);
}

export async function saveOtherExpenses(month: string, items: unknown): Promise<OtherExpense[]> {
  if (!Array.isArray(items) || items.length > 30) throw new Error('Send up to 30 expense lines.');
  const clean = items.map((item: any) => {
    const label = String(item?.label || '').trim().slice(0, 60);
    const amount = Math.round(Number(item?.amount) * 100) / 100;
    if (!label || !Number.isFinite(amount) || amount <= 0) throw new Error('Each expense needs a name and an amount above zero.');
    return { label, amount };
  });
  const key = OTHER_EXPENSE_PREFIX + month;
  const value = JSON.stringify(clean);
  await prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
  return clean;
}
