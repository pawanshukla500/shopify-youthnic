import type { ReturnRecord } from './types'

/** The Returns tab's three segments. Cancelled returns are in none. */
export type ReturnSegment = 'IN_TRANSIT' | 'RECEIVED' | 'ISSUE'

const AT_WAREHOUSE = ['RECEIVED', 'QC_PENDING', 'QC_APPROVED', 'QC_REJECTED', 'REFUND_PENDING']

type Row = Pick<ReturnRecord, 'returnStatus' | 'receivedAt' | 'qcCheckedAt' | 'qcStatus' | 'refundStatus' | 'isExchange' | 'order'>

/** Reached the warehouse (courier delivered or scanned). A return refunded straight from the order page while still moving is not. */
export function isReturnAtWarehouse(r: Row): boolean {
  return Boolean(r.receivedAt || r.qcCheckedAt || r.qcStatus || AT_WAREHOUSE.includes(r.returnStatus))
}

export function returnSegment(r: Row): ReturnSegment | null {
  if (r.returnStatus === 'CANCELLED') return null
  if (!isReturnAtWarehouse(r)) return 'IN_TRANSIT'
  return r.qcStatus === 'PARTIAL' || r.qcStatus === 'REJECTED' ? 'ISSUE' : 'RECEIVED'
}

export function isCodReturn(r: Pick<ReturnRecord, 'order'>): boolean {
  return r.order?.paymentMethod === 'COD' || /cash/i.test(r.order?.paymentGateway || '')
}

export function isReturnRefundSettled(r: Pick<ReturnRecord, 'order' | 'refundStatus'>): boolean {
  return r.order?.financialStatus === 'refunded' || r.order?.status === 'REFUNDED' || r.refundStatus === 'PROCESSED'
}

/** "COD refund pending" list inside Return Received: clean COD return still owed a manual payout. */
export function isCodRefundPending(r: Row): boolean {
  return returnSegment(r) === 'RECEIVED' && isCodReturn(r) && !r.isExchange && !isReturnRefundSettled(r)
}
