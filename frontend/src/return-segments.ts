import type { ReturnRecord } from './types'

/** The Returns tab's three segments. Cancelled returns are in none. */
export type ReturnSegment = 'IN_TRANSIT' | 'RECEIVED' | 'ISSUE'
export type ReturnQuickFilter = 'ALL' | 'PICKUP_ISSUE' | 'COD_PENDING' | 'AWAITING_DECISION'
export type ReturnSortMode = 'DEFAULT' | 'NEWEST' | 'OLDEST' | 'AMOUNT_DESC' | 'AMOUNT_ASC'

export const RETURN_PAGE_SIZES = [20, 50, 100, 0] as const
export const DEFAULT_RETURN_PAGE_SIZE = 20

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

export function isPickupIssueReturn(r: Row & Pick<ReturnRecord, 'pickupAction'>): boolean {
  return returnSegment(r) === 'IN_TRANSIT' && Boolean(r.pickupAction?.issue)
}

export function isAwaitingIssueDecision(r: Row & Pick<ReturnRecord, 'issueDecision'>): boolean {
  return returnSegment(r) === 'ISSUE' && !r.issueDecision && !isReturnRefundSettled(r)
}

function returnCreatedMs(r: Pick<ReturnRecord, 'createdAt'>): number {
  const ms = Date.parse(r.createdAt || '')
  return Number.isFinite(ms) ? ms : 0
}

function returnAmountValue(r: Pick<ReturnRecord, 'refundAmount' | 'order'>): number {
  const amt = Number(r.refundAmount)
  if (Number.isFinite(amt) && amt > 0) return amt
  const orderAmt = Number(r.order?.totalAmount)
  return Number.isFinite(orderAmt) ? orderAmt : 0
}

export function filterAndSortReturns(
  returnsList: readonly ReturnRecord[],
  options: {
    segment: ReturnSegment
    quickFilter?: ReturnQuickFilter
    search?: string
    sort?: ReturnSortMode
  }
): ReturnRecord[] {
  const { segment, quickFilter = 'ALL', search = '', sort = 'DEFAULT' } = options
  let items = returnsList.filter((r) => returnSegment(r) === segment)

  if (segment === 'IN_TRANSIT' && quickFilter === 'PICKUP_ISSUE') {
    items = items.filter(isPickupIssueReturn)
  } else if (segment === 'RECEIVED' && quickFilter === 'COD_PENDING') {
    items = items.filter(isCodRefundPending)
  } else if (segment === 'ISSUE' && quickFilter === 'AWAITING_DECISION') {
    items = items.filter(isAwaitingIssueDecision)
  }

  const q = search.trim().toLowerCase()
  if (q) {
    items = items.filter((item) =>
      [
        item.order?.shopifyOrderName,
        item.returnWaybillNumber,
        item.forwardWaybill,
        item.returnReason,
        item.order?.customerName,
        item.carrier,
        item.refundRrn,
        item.refundArn,
        item.shopifyRefundId,
        item.refundSource,
        ...(item.reverseShipmentHistory || []).map((h) => h.waybill),
      ].some((v) => (v || '').toLowerCase().includes(q))
    )
  }

  const sorted = [...items]
  if (sort === 'DEFAULT') {
    // Pickup issues surface first in Return in Transit while preserving server order.
    if (segment === 'IN_TRANSIT') {
      sorted.sort((a, b) => Number(Boolean(b.pickupAction?.issue)) - Number(Boolean(a.pickupAction?.issue)))
    }
    return sorted
  }
  if (sort === 'NEWEST') {
    return sorted.sort((a, b) => returnCreatedMs(b) - returnCreatedMs(a))
  }
  if (sort === 'OLDEST') {
    return sorted.sort((a, b) => returnCreatedMs(a) - returnCreatedMs(b))
  }
  if (sort === 'AMOUNT_DESC') {
    return sorted.sort((a, b) => returnAmountValue(b) - returnAmountValue(a))
  }
  return sorted.sort((a, b) => returnAmountValue(a) - returnAmountValue(b))
}

export interface PaginatedSlice<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
  totalPages: number
  start: number
  end: number
}

export function paginateItems<T>(items: readonly T[], requestedPage: number, pageSize: number): PaginatedSlice<T> {
  const total = items.length
  const normalizedSize = pageSize > 0 ? Math.max(1, Math.floor(pageSize)) : 0
  if (normalizedSize === 0) {
    return {
      items: [...items],
      total,
      page: 1,
      pageSize: 0,
      totalPages: 1,
      start: total > 0 ? 1 : 0,
      end: total,
    }
  }
  const totalPages = Math.max(1, Math.ceil(total / normalizedSize))
  const safeRequested = Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1
  const page = Math.max(1, Math.min(safeRequested || 1, totalPages))
  const startIdx = (page - 1) * normalizedSize
  const slice = items.slice(startIdx, startIdx + normalizedSize)
  return {
    items: slice,
    total,
    page,
    pageSize: normalizedSize,
    totalPages,
    start: total > 0 ? startIdx + 1 : 0,
    end: total > 0 ? startIdx + slice.length : 0,
  }
}

export function buildPageTokens(currentPage: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 1) return [1]
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, idx) => idx + 1)
  }

  const page = Math.max(1, Math.min(currentPage, totalPages))
  const keep = new Set<number>([1, totalPages])
  if (page <= 3) {
    keep.add(2)
    keep.add(3)
    keep.add(4)
  } else if (page >= totalPages - 2) {
    keep.add(totalPages - 3)
    keep.add(totalPages - 2)
    keep.add(totalPages - 1)
  } else {
    keep.add(page - 1)
    keep.add(page)
    keep.add(page + 1)
  }

  const sorted = [...keep].filter((n) => n >= 1 && n <= totalPages).sort((a, b) => a - b)
  const tokens: Array<number | 'ellipsis'> = []
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) {
      tokens.push('ellipsis')
    }
    tokens.push(sorted[i])
  }
  return tokens
}
