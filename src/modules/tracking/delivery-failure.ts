/**
 * Why a dispatched parcel was not delivered (NDR or RTO) and whose side the miss
 * is on. Pure functions over database rows and courier payloads.
 */

import { dispatchSla, extractOrderNdrSummary, isActiveNdrOrder, resolveCourierStage } from '../orders/order-tabs';
import { FailureReason, REASONS, scans } from '../support/support-case';

export const FAULT_SIDES = ['COURIER', 'OURS', 'CUSTOMER', 'UNKNOWN'] as const;
export type FaultSide = (typeof FAULT_SIDES)[number];
export type FailureCause = FailureReason | 'PRODUCT' | 'COURIER_OPS' | 'RESCHEDULE' | 'NOT_GIVEN';
export type FailureOutcome = 'NDR' | 'RTO_IN_TRANSIT' | 'RTO_RECEIVED';

export const CAUSE_LABEL: Record<FailureCause, string> = {
  PRODUCT: 'Wrong or badly packed item',
  COURIER_OPS: 'Courier lost, damaged or did not attempt',
  REFUSED: 'Customer refused or cancelled',
  PAYMENT: 'COD cash not ready',
  ADDRESS: 'Address wrong or incomplete',
  RESCHEDULE: 'Customer asked for another day',
  UNREACHABLE: 'Customer not reachable',
  UNSERVICEABLE: 'Pincode not serviced',
  NOT_GIVEN: 'Courier gave no reason',
};

export interface DeliveryFailure {
  outcome: FailureOutcome;
  cause: FailureCause;
  causeLabel: string;
  /** The courier's own words, when it gave any. */
  reason: string | null;
  side: FaultSide;
  sideSource: 'AUTO' | 'MANUAL';
  explanation: string;
  attempts: number;
  /** Handed to the courier after the dispatch SLA: our miss, whatever the cause. */
  dispatchedLate: boolean;
}

const pattern = (reason: FailureReason) => REASONS.find(([key]) => key === reason)![1];

/** Checked in this order: a remark naming two causes takes the first. */
const CAUSES: Array<[FailureCause, RegExp]> = [
  ['PRODUCT', /wrong\s+(?:product|item|order|size|colou?r)|different\s+(?:product|item)|defective|poor(?:ly)?\s+pack|packag(?:ing|e)\s+(?:issue|problem)|(?:seller|shipper)\s+(?:issue|cancel|instruction)|(?:invalid|missing)\s+(?:invoice|label|document)/i],
  ['COURIER_OPS', /\blost\b|damag|mis[-\s]?rout|mis[-\s]?sort|not\s+attempted|no\s+attempt|fake\s+attempt|vehicle\s+(?:break|issue)|breakdown|(?:operational|network)\s+(?:delay|issue|reason)|shortage|\bstrike\b|weather|flood/i],
  ['REFUSED', new RegExp(`${pattern('REFUSED').source}|customer\\s+cancel|(?:does\\s+not|doesn'?t|do\\s+not|don'?t)\\s+want`, 'i')],
  ['PAYMENT', pattern('PAYMENT')],
  ['ADDRESS', pattern('ADDRESS')],
  ['RESCHEDULE', /resched|future\s+delivery|deliver(?:y)?\s+(?:later|tomorrow)|(?:asked|requested|wants)\b.*\b(?:later|another\s+day|next\s+day)/i],
  ['UNREACHABLE', pattern('UNREACHABLE')],
  ['UNSERVICEABLE', pattern('UNSERVICEABLE')],
];

/** The cause a courier remark names, or null. Velocity sends codes such as `customer_not_available`. */
export function causeIn(text: unknown): FailureCause | null {
  const plain = String(text || '').replace(/_/g, ' ');
  return CAUSES.find(([, re]) => re.test(plain))?.[0] ?? null;
}

const RTO_SCAN = /\brto\b|return(?:ed|ing)?\s+to\s+(?:origin|seller|shipper)/i;
const OUT_FOR_DELIVERY = /out[\s_-]*for[\s_-]*delivery|\bofd\b/i;
const MOVEMENT = /picked[\s_-]*up|in[\s_-]*transit|arrived|received\s+at|reached/i;
const PICKED_UP = /picked[\s_-]*up|in[\s_-]*transit/i;

type Scan = ReturnType<typeof scans>[number];

/** Scans of the outward journey: what happened on the way back does not explain why it was sent back. */
function forwardLeg(rows: Scan[]): Scan[] {
  const rtoAt = rows.filter((r) => r.at && RTO_SCAN.test(r.text)).pop()?.at;
  return rtoAt ? rows.filter((r) => !r.at || r.at <= rtoAt) : rows;
}

function evidence(shipment: any, rows: Scan[]): { cause: FailureCause; reason: string | null } {
  const stored = String(shipment?.failureReason || '').trim();
  const storedCause = causeIn(stored);
  if (storedCause) return { cause: storedCause, reason: stored };

  for (const row of forwardLeg(rows)) {
    const cause = causeIn(row.text);
    if (cause) return { cause, reason: row.text };
  }
  const status = String(shipment?.trackingStatus || '').trim();
  const statusCause = causeIn(status);
  if (statusCause) return { cause: statusCause, reason: status };
  return { cause: 'NOT_GIVEN', reason: stored || null };
}

function sideFor(cause: FailureCause, rows: Scan[]): { side: FaultSide; explanation: string } {
  switch (cause) {
    case 'PRODUCT':
      return { side: 'OURS', explanation: 'The item, packing or paperwork was wrong.' };
    case 'ADDRESS':
      return { side: 'OURS', explanation: 'The address was not checked with the customer before dispatch.' };
    case 'COURIER_OPS':
      return { side: 'COURIER', explanation: 'The courier’s own handling caused it.' };
    case 'UNSERVICEABLE':
      return { side: 'COURIER', explanation: 'The courier booked a pincode it could not deliver to.' };
    case 'REFUSED':
      return { side: 'CUSTOMER', explanation: 'The customer declined the parcel.' };
    case 'PAYMENT':
      return { side: 'CUSTOMER', explanation: 'The customer did not have the cash ready.' };
    case 'RESCHEDULE':
      return { side: 'CUSTOMER', explanation: 'The customer asked for a later delivery.' };
    case 'UNREACHABLE':
      if (rows.some((r) => OUT_FOR_DELIVERY.test(r.text))) {
        return { side: 'CUSTOMER', explanation: 'It went out for delivery but the customer could not be reached.' };
      }
      if (rows.some((r) => MOVEMENT.test(r.text))) {
        return { side: 'COURIER', explanation: 'Marked not reachable, but no out-for-delivery scan. Raise it with the courier.' };
      }
      return { side: 'UNKNOWN', explanation: 'No courier scans to show whether it went out for delivery.' };
    default:
      return { side: 'UNKNOWN', explanation: 'The courier gave no reason. Ask the courier.' };
  }
}

/** NDR or RTO for a shipped parcel, else null. A parcel delivered after an NDR is not a failure. */
export function failureOutcome(order: any): FailureOutcome | null {
  const shipment = order?.shipment;
  if (!shipment?.waybillNumber) return null;
  const status = String(order.status || '').toUpperCase();
  const shipStatus = String(shipment.status || '').toUpperCase();
  if (shipStatus === 'RTO_DELIVERED' || status === 'RTO_DELIVERED') return 'RTO_RECEIVED';
  if (shipStatus === 'RTO' || status === 'RTO_INITIATED' || resolveCourierStage(order) === 'rto') return 'RTO_IN_TRANSIT';
  return isActiveNdrOrder(order) ? 'NDR' : null;
}

export function classifyDeliveryFailure(order: any): DeliveryFailure | null {
  const outcome = failureOutcome(order);
  if (!outcome) return null;
  const shipment = order.shipment;
  const rows = scans(shipment);
  const { cause, reason } = evidence(shipment, rows);
  const auto = sideFor(cause, forwardLeg(rows));
  const manual = FAULT_SIDES.find((side) => side === shipment.faultSide);

  // Rows are newest first, so the last match is the first pickup scan.
  const pickedUpAt = rows.filter((r) => r.at && PICKED_UP.test(r.text) && !/schedul|pending|not\s+picked/i.test(r.text) && !RTO_SCAN.test(r.text)).pop()?.at;
  const handedOver = pickedUpAt || order.dispatchedAt;
  const dueAt = dispatchSla(order).dueAt;

  return {
    outcome,
    cause,
    causeLabel: CAUSE_LABEL[cause],
    reason,
    side: manual ?? auto.side,
    sideSource: manual ? 'MANUAL' : 'AUTO',
    explanation: manual ? `Set by the team. Automatic reading: ${auto.explanation}` : auto.explanation,
    attempts: extractOrderNdrSummary(order).attempts,
    dispatchedLate: Boolean(handedOver && dueAt && new Date(handedOver) > dueAt),
  };
}

const REASON_KEYS = ['rto_reason', 'rto_reasons', 'ndr_reason', 'latest_ndr_reason', 'ndr_reasons', 'reason'];

const reasonText = (value: unknown) =>
  [value].flat().filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).join(', ').trim();

/**
 * The stated NDR/RTO reason in Velocity payloads (shipment list attributes or
 * tracking data). A value naming a known cause wins over a generic one.
 */
export function velocityFailureReason(...payloads: any[]): string | null {
  const sources = payloads.filter(Boolean).flatMap((p) => [p, p.shipment_track?.[0]].filter(Boolean));
  const stated = REASON_KEYS.flatMap((key) => sources.map((s) => reasonText(s[key]))).filter(Boolean);
  const subStatuses = sources.map((s) => reasonText(s.sub_status));
  const reason = [...stated, ...subStatuses].find((v) => causeIn(v)) || stated[0] || null;
  return reason ? reason.slice(0, 300) : null;
}

/** Keep a specific reason already stored rather than replace it with a vaguer one. */
export function betterReason(stored: string | null | undefined, incoming: string | null): string | null {
  if (!incoming || (causeIn(stored) && !causeIn(incoming))) return stored || null;
  return incoming;
}

export interface LeakageRow extends DeliveryFailure {
  orderId: number;
  orderName: string;
  orderDate: Date;
  dispatchedAt: Date | null;
  customerName: string;
  city: string;
  pincode: string;
  courier: string | null;
  awb: string;
  payment: 'COD' | 'PREPAID' | 'EXCHANGE';
  amount: number;
  /** False for exchange replacements and duplicate drafts: their amount is not lost revenue. */
  isSale: boolean;
  /** Billed forward plus return freight, when the courier bill is in. */
  freight: number;
}

export function summarizeLeakage(rows: LeakageRow[]) {
  const tally = () => ({ count: 0, value: 0 });
  const bySide: Record<FaultSide, { count: number; value: number }> = {
    COURIER: tally(), OURS: tally(), CUSTOMER: tally(), UNKNOWN: tally(),
  };
  const byCause = new Map<FailureCause, number>();
  const outcomes: Record<FailureOutcome, number> = { NDR: 0, RTO_IN_TRANSIT: 0, RTO_RECEIVED: 0 };
  let value = 0;
  let freight = 0;
  for (const row of rows) {
    const amount = row.isSale ? row.amount : 0;
    bySide[row.side].count += 1;
    bySide[row.side].value += amount;
    byCause.set(row.cause, (byCause.get(row.cause) || 0) + 1);
    outcomes[row.outcome] += 1;
    value += amount;
    freight += row.freight;
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  Object.values(bySide).forEach((side) => { side.value = round(side.value); });
  return {
    total: rows.length,
    outcomes,
    value: round(value),
    freight: round(freight),
    lateDispatch: rows.filter((r) => r.dispatchedLate).length,
    bySide,
    byCause: [...byCause]
      .map(([cause, count]) => ({ cause, label: CAUSE_LABEL[cause], count }))
      .sort((a, b) => b.count - a.count),
  };
}
