import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, apiError, decideReturnIssue, getReturns, syncAllRefundDetails } from '../shared/api'
import { formatDate, formatMoney } from '../shared/lib'
import { Button, EmptyState, ErrorBox, FormField, Icon, LoadingState, Modal, PageIntro, Panel, PanelHeading, StatusBadge, useDocumentTitle, useToast } from '../components/UI'
import { ManualRefundModal, encodeFileBase64 } from '../components/ManualRefundModal'
import { PickupActionModal } from '../components/PickupActionModal'
import {
  buildPageTokens,
  DEFAULT_RETURN_PAGE_SIZE,
  filterAndSortReturns,
  isAwaitingIssueDecision,
  isCodRefundPending,
  isCodReturn,
  isPickupIssueReturn,
  isReturnRefundSettled,
  paginateItems,
  RETURN_PAGE_SIZES,
  returnSegment,
  type ReturnQuickFilter,
  type ReturnSegment,
  type ReturnSortMode,
} from '../shared/return-segments'
import type { ReturnRecord } from '../shared/types'
import './Returns.css'

const SEGMENTS: Array<{ key: ReturnSegment; label: string; hint: string; icon: 'package' | 'check' | 'alert'; dotClass: string }> = [
  { key: 'IN_TRANSIT', label: 'Return in Transit', hint: 'Pickup booked or moving, not at warehouse yet', icon: 'package', dotClass: 'is-transit' },
  { key: 'RECEIVED', label: 'Return Received', hint: 'Scanned at warehouse with no QC issue', icon: 'check', dotClass: 'is-received' },
  { key: 'ISSUE', label: 'Received with Issue', hint: 'Wrong item, damaged, or missing parts', icon: 'alert', dotClass: 'is-issue' },
]

const DECISION_LABEL = {
  FULL_REFUND: 'Full refund',
  PARTIAL_REFUND: 'Partial refund',
  HOLD: 'Refund on hold',
  REJECT: 'Return rejected',
} as const

function customerReplyText(r: NonNullable<ReturnRecord['pickupCustomerResponse']>): string {
  const what =
    r.action === 'CONFIRM_AVAILABLE' ? 'available' : r.action === 'RESCHEDULE' ? 'new date' : 'new contact'
  return [
    what,
    r.preferredDate,
    r.phone ? `phone ${r.phone}` : null,
    r.address ? `${r.address} ${r.pincode || ''}`.trim() : null,
    r.note,
  ]
    .filter(Boolean)
    .join(' · ')
}

function qcSummaryLabel(item: ReturnRecord): { text: string; toneClass: string } {
  if (item.qcStatus === 'APPROVED') return { text: 'QC: Approved', toneClass: 'is-approved' }
  if (item.qcStatus === 'PARTIAL') return { text: 'QC: Partial issue', toneClass: 'is-partial' }
  if (item.qcStatus === 'REJECTED') return { text: 'QC: Rejected', toneClass: 'is-rejected' }
  return { text: 'QC: Pending', toneClass: '' }
}

/** Refund owed for a return: stored amount, else its pro-rated share of the order total. */
function suggestedRefundAmount(item: ReturnRecord): number {
  if (Number(item.refundAmount) > 0) return Number(item.refundAmount)
  const orderItems = (item.order as any)?.items || []
  if (item.items?.length && orderItems.length) {
    const totalItemsSum = orderItems.reduce((s: number, i: any) => s + (Number(i.price) || 0) * (Number(i.quantity) || 1), 0)
    const returnedSum = item.items.reduce((s: number, ri: any) => s + (Number(ri.orderItem?.price || ri.price) || 0) * (Number(ri.quantity) || 1), 0)
    if (totalItemsSum > 0 && Number(item.order?.totalAmount) > 0) {
      return Math.round(Number(item.order?.totalAmount) * (returnedSum / totalItemsSum) * 100) / 100
    }
  }
  return Number(item.order?.totalAmount) || 0
}

export function Returns() {
  useDocumentTitle('Returns & Refunds')
  const toast = useToast()
  const queryClient = useQueryClient()
  const waybillInputRef = useRef<HTMLInputElement>(null)
  const queuePanelRef = useRef<HTMLDivElement>(null)
  const shouldFocusQueueRef = useRef(false)

  const [search, setSearch] = useState('')
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab') as ReturnSegment | null
  const segment: ReturnSegment = tabParam && SEGMENTS.some((x) => x.key === tabParam) ? tabParam : 'IN_TRANSIT'
  const rawPage = Number(searchParams.get('page') || '1')
  const urlPage = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1

  const [quickFilter, setQuickFilter] = useState<ReturnQuickFilter>('ALL')
  const [sortMode, setSortMode] = useState<ReturnSortMode>('DEFAULT')
  const [pageSize, setPageSize] = useState<number>(DEFAULT_RETURN_PAGE_SIZE)

  const [waybill, setWaybill] = useState('')
  const [qcStatus, setQcStatus] = useState<'APPROVED' | 'REJECTED' | 'PARTIAL'>('APPROVED')
  const [remark, setRemark] = useState('')
  const [manualRefundTarget, setManualRefundTarget] = useState<{
    orderId: number
    shopifyOrderName: string
    suggestedAmount: number
    returnId?: number
    returnWaybill?: string
    customerName?: string
    payoutMasked?: string | null
  } | null>(null)
  const [pickupTarget, setPickupTarget] = useState<{ item: ReturnRecord; mode: 'reraise' | 'reschedule' } | null>(null)
  const [issueTarget, setIssueTarget] = useState<ReturnRecord | null>(null)
  const [payoutTarget, setPayoutTarget] = useState<ReturnRecord | null>(null)
  const [refundConfirmTarget, setRefundConfirmTarget] = useState<{
    id: number
    orderName?: string
    approveQc?: boolean
    amount: number
  } | null>(null)

  const updateUrl = (nextTab: ReturnSegment, nextPage: number) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.set('tab', nextTab)
        if (nextPage > 1) next.set('page', String(nextPage))
        else next.delete('page')
        return next
      },
      { replace: true }
    )
  }

  const selectSegment = (key: ReturnSegment) => {
    setQuickFilter('ALL')
    updateUrl(key, 1)
  }

  const query = useQuery({ queryKey: ['returns', 'all'], queryFn: () => getReturns(), retry: false })

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['returns'] })
    await queryClient.invalidateQueries({ queryKey: ['orders'] })
  }

  const openCodRefund = (item: ReturnRecord) =>
    setManualRefundTarget({
      orderId: item.orderId,
      shopifyOrderName: item.order?.shopifyOrderName || `Order #${item.orderId}`,
      suggestedAmount: suggestedRefundAmount(item),
      returnId: item.id,
      returnWaybill: item.returnWaybillNumber || undefined,
      customerName: item.order?.customerName,
      payoutMasked: item.refundDetails && !item.refundDetails.purgedAt ? item.refundDetails.masked : null,
    })

  const payout = useMutation({
    mutationFn: async (id: number) => (await api.post<{ message: string }>(`/api/returns/${id}/payout`)).data,
    onSuccess: (data) => toast.toast('success', data.message),
    onError: (error) => toast.toast('error', apiError(error)),
    // A refusal also changes the return (reason, status), so reload either way.
    onSettled: async () => {
      setPayoutTarget(null)
      await invalidate()
    },
  })

  /** COD refund buttons: pay through Cashfree when the details are in, or record a payment made by hand. */
  const codRefundActions = (item: ReturnRecord) => {
    const status = item.payouts?.[0]?.status
    if (status === 'SENDING' || status === 'PENDING' || status === 'PAID') {
      return <span className="returns-state-note is-info">Cashfree payout in progress</span>
    }
    const canPay = Boolean(query.data?.cashfreePayouts && item.refundDetails && !item.refundDetails.purgedAt)
    return (
      <div className="returns-actions-group">
        {canPay && (
          <Button className="button-small button-primary" disabled={payout.isPending} onClick={() => setPayoutTarget(item)}>
            <Icon name="rupee" size={12} />
            Pay with Cashfree
          </Button>
        )}
        <Button
          className={`button-small ${canPay ? 'button-secondary' : 'button-primary returns-btn-warning'}`}
          onClick={() => openCodRefund(item)}
        >
          <Icon name="rupee" size={12} />
          Record COD Refund
        </Button>
      </div>
    )
  }

  const syncRrn = useMutation({
    mutationFn: () => syncAllRefundDetails(30),
    onSuccess: (res) => {
      toast.toast(
        'success',
        `Refund details synced: ${res.synced.updated + res.backfill.returnsUpdated} updated${res.synced.emailed ? ` · ${res.synced.emailed} RRN email(s) sent` : ''}.`
      )
      queryClient.invalidateQueries({ queryKey: ['returns'] })
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const scan = useMutation({
    mutationFn: async () => {
      if (!waybill.trim()) throw new Error('Enter a return waybill.')
      return (await api.post('/api/returns/scan', { waybillNumber: waybill.trim(), qcStatus, qcRemark: remark.trim() || undefined })).data
    },
    onSuccess: async (data) => {
      toast.toast(
        data.refundError ? 'error' : 'success',
        data.message ?? `Package scanned${data.refundProcessed ? ' · Refund processed' : ''}.`
      )
      setWaybill('')
      setRemark('')
      waybillInputRef.current?.focus()
      await invalidate()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const refund = useMutation({
    mutationFn: async ({ id, approveQc }: { id: number; orderName?: string; approveQc?: boolean }) => {
      return (await api.post(`/api/returns/${id}/refund`, { approveQc })).data
    },
    onSuccess: async (data) => {
      setRefundConfirmTarget(null)
      if (data.moneyMoved === false) {
        toast.toast('error', 'Shopify recorded the refund, but this order has no online payment (COD). Pay the customer by UPI or bank transfer.')
      } else {
        toast.toast('success', `Shopify refund processed${typeof data.refundAmount === 'number' ? ` · ${formatMoney(data.refundAmount)}` : ''}.`)
      }
      await invalidate()
    },
    onError: (error) => {
      toast.toast('error', apiError(error))
    },
  })

  const copyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link)
      toast.toast('success', 'Link copied. Send it only to the WhatsApp number or email on the order.')
    } catch {
      window.prompt('Copy customer link:', link)
    }
  }

  const copyWaybill = async (awb: string) => {
    try {
      await navigator.clipboard.writeText(awb)
      toast.toast('success', `Waybill ${awb} copied!`)
    } catch {
      window.prompt('Copy waybill:', awb)
    }
  }

  const returnsList = query.data?.returns ?? []

  const counts = useMemo(() => {
    const c = { IN_TRANSIT: 0, RECEIVED: 0, ISSUE: 0, codPending: 0, pickupIssues: 0, awaitingDecision: 0 }
    for (const r of returnsList) {
      const seg = returnSegment(r)
      if (seg) c[seg] += 1
      if (isCodRefundPending(r)) c.codPending += 1
      if (isPickupIssueReturn(r)) c.pickupIssues += 1
      if (isAwaitingIssueDecision(r)) c.awaitingDecision += 1
    }
    return c
  }, [returnsList])

  const filtered = useMemo(
    () =>
      filterAndSortReturns(returnsList, {
        segment,
        quickFilter,
        search,
        sort: sortMode,
      }),
    [returnsList, segment, quickFilter, search, sortMode]
  )

  const paged = useMemo(() => paginateItems(filtered, urlPage, pageSize), [filtered, urlPage, pageSize])
  const pageTokens = useMemo(() => buildPageTokens(paged.page, paged.totalPages), [paged.page, paged.totalPages])

  // Keep URL page clamped when the filtered list shrinks after a mutation.
  useEffect(() => {
    if (!query.isLoading && paged.page !== urlPage) {
      updateUrl(segment, paged.page)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.isLoading, paged.page, urlPage, segment])

  // Reset quick filter whenever the URL segment changes (including browser back/forward).
  useEffect(() => {
    setQuickFilter('ALL')
  }, [segment])

  // Reset hidden pickup-issue quick filter automatically when the last pickup issue clears.
  useEffect(() => {
    if (!query.isLoading && segment === 'IN_TRANSIT' && quickFilter === 'PICKUP_ISSUE' && counts.pickupIssues === 0) {
      setQuickFilter('ALL')
    }
  }, [query.isLoading, segment, quickFilter, counts.pickupIssues])

  // Focus the queue region after user-triggered pagination so focus never drops when Prev/Next becomes disabled.
  useEffect(() => {
    if (!shouldFocusQueueRef.current) return
    shouldFocusQueueRef.current = false
    queuePanelRef.current?.focus({ preventScroll: true })
  }, [paged.page])

  const changePage = (nextPage: number) => {
    const clamped = Math.max(1, Math.min(nextPage, paged.totalPages))
    if (clamped !== paged.page) {
      shouldFocusQueueRef.current = true
    }
    updateUrl(segment, clamped)
    const reducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    queuePanelRef.current?.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' })
  }

  const changePageSize = (nextSize: number) => {
    setPageSize(nextSize)
    updateUrl(segment, 1)
  }

  const handleSearchChange = (value: string) => {
    setSearch(value)
    updateUrl(segment, 1)
  }

  const handleQuickFilterChange = (nextFilter: ReturnQuickFilter) => {
    setQuickFilter(nextFilter)
    updateUrl(segment, 1)
  }

  const handleSortChange = (nextSort: ReturnSortMode) => {
    setSortMode(nextSort)
    updateUrl(segment, 1)
  }

  return (
    <div className="returns-workspace">
      <PageIntro
        eyebrow="Reverse logistics & settlements"
        title="Returns & Refunds"
        description="Scan incoming parcels, resolve failed pickups, and settle prepaid or COD refunds."
        action={
          <Button
            className="button-secondary"
            loading={syncRrn.isPending}
            onClick={() => syncRrn.mutate()}
            title="Fetch latest Refund RRN, ARN and refund sources from Shopify"
          >
            <Icon name="refresh" size={14} />
            Sync RRN Details
          </Button>
        }
      />

      {/* ─── Three Segments ─────────────────────────────────── */}
      <div className="returns-metrics-grid returns-segments" role="group" aria-label="Return queue segments">
        {SEGMENTS.map((seg) => {
          const isActive = segment === seg.key
          const subText =
            seg.key === 'IN_TRANSIT' && counts.pickupIssues > 0
              ? `${counts.pickupIssues} with pickup issue`
              : seg.key === 'RECEIVED' && counts.codPending > 0
                ? `${counts.codPending} COD refund pending`
                : seg.key === 'ISSUE' && counts.awaitingDecision > 0
                  ? `${counts.awaitingDecision} awaiting decision`
                  : seg.hint
          const hintTone =
            seg.key === 'IN_TRANSIT' && counts.pickupIssues > 0
              ? 'is-danger'
              : (seg.key === 'RECEIVED' && counts.codPending > 0) || (seg.key === 'ISSUE' && counts.awaitingDecision > 0)
                ? 'is-attention'
                : ''

          return (
            <button
              type="button"
              key={seg.key}
              className={`returns-metric-card ${isActive ? 'active' : ''}`}
              onClick={() => selectSegment(seg.key)}
              aria-pressed={isActive}
              title={seg.hint}
            >
              <div className="returns-metric-label">
                <span className="returns-metric-title-wrap">
                  <span className={`returns-segment-dot ${seg.dotClass}`} aria-hidden="true" />
                  <span>{seg.label}</span>
                </span>
                <Icon name={seg.icon} size={15} />
              </div>
              <div className="returns-metric-value-row">
                <strong className="returns-metric-value">{counts[seg.key]}</strong>
              </div>
              <span className={`returns-segment-hint ${hintTone}`}>{subText}</span>
            </button>
          )
        })}
      </div>

      {/* ─── Warehouse Barcode Intake ───────────────────────── */}
      <section className="scan-panel-card" aria-label="Scan return package">
        <div className="scan-header-section">
          <div className="scan-icon-bubble" aria-hidden="true">
            <Icon name="package" size={18} />
          </div>
          <div>
            <h2 className="scan-heading-title">Scan return package</h2>
            <p className="scan-heading-sub">Barcode gun Enter triggers submit · Records QC arrival and triggers eligible refunds</p>
          </div>
        </div>

        <div className="scan-form-row">
          <div className="scan-input-waybill">
            <FormField label="Return waybill">
              <input
                ref={waybillInputRef}
                autoFocus
                value={waybill}
                onChange={(event) => setWaybill(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    scan.mutate()
                  }
                }}
                placeholder="Scan or enter waybill (press Enter)"
              />
            </FormField>
          </div>
          <div className="scan-select-outcome">
            <FormField label="QC outcome">
              <select value={qcStatus} onChange={(event) => setQcStatus(event.target.value as typeof qcStatus)}>
                <option value="APPROVED">Approved (Pass)</option>
                <option value="PARTIAL">Partial (Minor issue)</option>
                <option value="REJECTED">Rejected (Damaged / Fake)</option>
              </select>
            </FormField>
          </div>
          <div className="scan-input-remark">
            <FormField label="QC remark (optional)">
              <input
                value={remark}
                onChange={(event) => setRemark(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    scan.mutate()
                  }
                }}
                placeholder="Condition notes..."
              />
            </FormField>
          </div>
          <div>
            <Button
              className="button-primary scan-submit-btn"
              loading={scan.isPending}
              onClick={() => scan.mutate()}
            >
              <Icon name="check" size={15} />
              Complete Scan
            </Button>
          </div>
        </div>
      </section>

      {/* ─── Returns Queue & Pagination ─────────────────────── */}
      <div ref={queuePanelRef} tabIndex={-1} className="returns-queue-region">
        <Panel className="table-panel returns-queue-panel">
          <PanelHeading
            eyebrow="Reverse logistics queue"
            title={`Returns Queue (${filtered.length})`}
            action={
              <div className="returns-toolbar-controls">
                <div className="search-field returns-search-field">
                  <Icon name="search" size={14} />
                  <input
                    value={search}
                    onChange={(e) => handleSearchChange(e.target.value)}
                    placeholder="Search order, waybill, customer…"
                    aria-label="Search returns by order, waybill, or customer"
                  />
                  {search && (
                    <button
                      type="button"
                      className="search-clear-btn"
                      onClick={() => handleSearchChange('')}
                      aria-label="Clear search"
                    >
                      <Icon name="close" size={13} />
                    </button>
                  )}
                </div>

                <select
                  className="returns-sort-select"
                  value={sortMode}
                  onChange={(e) => handleSortChange(e.target.value as ReturnSortMode)}
                  aria-label="Sort returns"
                >
                  <option value="DEFAULT">Priority / newest first</option>
                  <option value="NEWEST">Newest first</option>
                  <option value="OLDEST">Oldest first</option>
                  <option value="AMOUNT_DESC">Amount: high to low</option>
                  <option value="AMOUNT_ASC">Amount: low to high</option>
                </select>
              </div>
            }
          />

          {segment === 'IN_TRANSIT' && (counts.pickupIssues > 0 || quickFilter === 'PICKUP_ISSUE') && (
            <div className="returns-filter-nav" role="group" aria-label="In-transit quick filters">
              <button
                type="button"
                className={`returns-tab-btn ${quickFilter === 'ALL' ? 'active' : ''}`}
                aria-pressed={quickFilter === 'ALL'}
                onClick={() => handleQuickFilterChange('ALL')}
              >
                All in transit
                <span className="returns-tab-count">{counts.IN_TRANSIT}</span>
              </button>
              <button
                type="button"
                className={`returns-tab-btn ${quickFilter === 'PICKUP_ISSUE' ? 'active' : ''}`}
                aria-pressed={quickFilter === 'PICKUP_ISSUE'}
                onClick={() => handleQuickFilterChange('PICKUP_ISSUE')}
              >
                Pickup issues
                <span className="returns-tab-count is-warning">{counts.pickupIssues}</span>
              </button>
            </div>
          )}

          {segment === 'RECEIVED' && (
            <div className="returns-filter-nav" role="group" aria-label="Received quick filters">
              <button
                type="button"
                className={`returns-tab-btn ${quickFilter === 'ALL' ? 'active' : ''}`}
                aria-pressed={quickFilter === 'ALL'}
                onClick={() => handleQuickFilterChange('ALL')}
              >
                All received
                <span className="returns-tab-count">{counts.RECEIVED}</span>
              </button>
              <button
                type="button"
                className={`returns-tab-btn ${quickFilter === 'COD_PENDING' ? 'active' : ''}`}
                aria-pressed={quickFilter === 'COD_PENDING'}
                onClick={() => handleQuickFilterChange('COD_PENDING')}
              >
                COD refund pending
                <span className="returns-tab-count is-warning">{counts.codPending}</span>
              </button>
            </div>
          )}

          {segment === 'ISSUE' && counts.ISSUE > 0 && (
            <div className="returns-filter-nav" role="group" aria-label="Issue quick filters">
              <button
                type="button"
                className={`returns-tab-btn ${quickFilter === 'ALL' ? 'active' : ''}`}
                aria-pressed={quickFilter === 'ALL'}
                onClick={() => handleQuickFilterChange('ALL')}
              >
                All with issue
                <span className="returns-tab-count">{counts.ISSUE}</span>
              </button>
              <button
                type="button"
                className={`returns-tab-btn ${quickFilter === 'AWAITING_DECISION' ? 'active' : ''}`}
                aria-pressed={quickFilter === 'AWAITING_DECISION'}
                onClick={() => handleQuickFilterChange('AWAITING_DECISION')}
              >
                Awaiting decision
                <span className="returns-tab-count is-warning">{counts.awaitingDecision}</span>
              </button>
            </div>
          )}

          {query.isError && <ErrorBox message={apiError(query.error)} />}
          {query.isLoading ? (
            <LoadingState label="Loading returns queue…" />
          ) : paged.items.length ? (
            <>
              <div className="table-wrap">
                <table className="data-table returns-table">
                  <thead>
                    <tr>
                      <th>Order &amp; customer</th>
                      <th>Return tracking</th>
                      <th>Reason &amp; notes</th>
                      <th>Status &amp; QC</th>
                      <th>Refund</th>
                      <th className="num">Amount</th>
                      <th style={{ textAlign: 'right' }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {paged.items.map((item) => {
                      const isCod = isCodReturn(item)
                      const isRefunded = isReturnRefundSettled(item)
                      const seg = returnSegment(item)
                      const ownerRefund = item.issueDecision === 'FULL_REFUND' || item.issueDecision === 'PARTIAL_REFUND'
                      const qcInfo = qcSummaryLabel(item)

                      return (
                        <tr key={item.id}>
                          <td data-label="Order & customer">
                            <div className="returns-order-head">
                              <Link className="order-link" to={`/orders/${item.orderId}`}>
                                {item.order?.shopifyOrderName ?? `Order #${item.orderId}`}
                              </Link>
                              {item.isExchange && <span className="badge-pill badge-exchange">Exchange</span>}
                              <span className={`badge-pill ${isCod ? 'badge-cod' : 'badge-prepaid'}`}>
                                {isCod ? 'COD' : 'Prepaid'}
                              </span>
                            </div>
                            <span className="returns-subline">{item.order?.customerName ?? 'Customer'}</span>
                            <span className="returns-subline tabular-nums">{formatDate(item.createdAt)}</span>
                            {item.portalLink && (seg === 'IN_TRANSIT' || isCod) && !isRefunded && (
                              <button type="button" className="link-button" onClick={() => copyLink(item.portalLink!)}>
                                Copy customer link
                              </button>
                            )}
                          </td>

                          <td data-label="Return tracking">
                            {item.returnWaybillNumber ? (
                              <button
                                type="button"
                                className="waybill-chip returns-mono-chip"
                                onClick={() => copyWaybill(item.returnWaybillNumber || '')}
                                title="Click to copy waybill"
                                aria-label={`Copy waybill ${item.returnWaybillNumber}`}
                              >
                                <span>{item.returnWaybillNumber}</span>
                                <Icon name="copy" size={12} />
                              </button>
                            ) : (
                              <span className="returns-subline">Waybill pending</span>
                            )}
                            <span className="returns-subline">
                              {item.carrier || 'Courier'}
                              {item.pickupAutomatic ? ' · Auto carrier pickup' : ''}
                            </span>
                            {seg === 'IN_TRANSIT' && item.pickupAction?.issue ? (
                              <span className="badge-pill badge-pickup-issue" title={item.pickupAction.issue} style={{ marginTop: '5px' }}>
                                <Icon name="alert" size={12} />
                                Pickup Issue
                              </span>
                            ) : null}
                            {item.trackingStatus ? (
                              <span className="returns-subline">
                                {item.trackingStatus}
                                {item.trackingLocation ? ` · ${item.trackingLocation}` : ''}
                              </span>
                            ) : null}
                            {item.trackingUpdatedAt ? (
                              <span className="returns-subline tabular-nums">Updated {formatDate(item.trackingUpdatedAt)}</span>
                            ) : null}
                            {item.forwardWaybill ? (
                              <div className="awb-forward-chip" title="Original forward AWB">
                                <Icon name="package" size={12} />
                                <span>Fwd {item.forwardWaybill}</span>
                              </div>
                            ) : null}
                          </td>

                          <td data-label="Reason & notes">
                            <span className="returns-reason-title">{item.returnReason}</span>
                            {item.qcRemark && <span className="returns-subline">QC Note: {item.qcRemark}</span>}
                            {item.pickupAction?.issue && seg === 'IN_TRANSIT' && (
                              <span className="returns-subline is-danger">{item.pickupAction.issue}</span>
                            )}
                            {item.pickupCustomerResponse && seg === 'IN_TRANSIT' && (
                              <span className="badge-pill badge-customer-reply" title={customerReplyText(item.pickupCustomerResponse)}>
                                Customer: {customerReplyText(item.pickupCustomerResponse)}
                              </span>
                            )}
                            {item.issueDecision && (
                              <span className="returns-subline">
                                Owner: <strong>{DECISION_LABEL[item.issueDecision]}</strong>
                                {item.issueReason ? ` · ${item.issueReason}` : ''}
                              </span>
                            )}
                          </td>

                          <td data-label="Status & QC">
                            <div className="returns-status-stack">
                              <StatusBadge status={item.returnStatus} />
                              <span className={`returns-qc-line ${qcInfo.toneClass}`}>{qcInfo.text}</span>
                            </div>
                          </td>

                          <td data-label="Refund">
                            {item.isExchange ? (
                              <span className="badge-pill badge-exchange">Size Replacement (No Cash Refund)</span>
                            ) : isRefunded ? (
                              <div className="returns-status-stack">
                                <span
                                  className={`badge-pill ${
                                    item.refundGatewayStatus === 'FAILED'
                                      ? 'badge-refund-danger'
                                      : item.refundGatewayStatus === 'INITIATED'
                                        ? 'badge-refund-due'
                                        : 'badge-settled'
                                  }`}
                                >
                                  {item.refundGatewayStatus === 'SETTLED'
                                    ? '✓ Settled'
                                    : item.refundGatewayStatus === 'CREDITED'
                                      ? '✓ Credited'
                                      : item.refundGatewayStatus === 'MANUAL_RECORDED'
                                        ? '✓ Manual COD'
                                        : item.refundGatewayStatus === 'FAILED'
                                          ? '✕ Failed'
                                          : item.refundGatewayStatus === 'INITIATED'
                                            ? '⏳ Initiated'
                                            : item.refundRrn
                                              ? '✓ Credited'
                                              : '✓ Refunded'}
                                </span>
                                {item.refundRrn && (
                                  <button
                                    type="button"
                                    className="waybill-chip returns-mono-chip returns-ref-chip"
                                    onClick={() => copyWaybill(item.refundRrn || '')}
                                    title="Click to copy Refund RRN"
                                    aria-label={`Copy RRN ${item.refundRrn}`}
                                  >
                                    <span>RRN: {item.refundRrn}</span>
                                    <Icon name="copy" size={11} />
                                  </button>
                                )}
                                {!item.refundRrn && item.refundArn && (
                                  <button
                                    type="button"
                                    className="waybill-chip returns-mono-chip returns-ref-chip"
                                    onClick={() => copyWaybill(item.refundArn || '')}
                                    title="Click to copy Gateway Refund ARN"
                                    aria-label={`Copy ARN ${item.refundArn}`}
                                  >
                                    <span>ARN: {item.refundArn}</span>
                                    <Icon name="copy" size={11} />
                                  </button>
                                )}
                                {item.refundSource && <span className="returns-subline">{item.refundSource}</span>}
                              </div>
                            ) : seg === 'ISSUE' ? (
                              <span className="badge-pill badge-refund-due">
                                {item.issueDecision ? DECISION_LABEL[item.issueDecision] : 'Awaiting owner decision'}
                              </span>
                            ) : isCod && /^(Cashfree payout|Payout not sent)/.test(item.errorMessage || '') ? (
                              <div className="returns-status-stack">
                                <span className={`badge-pill ${item.refundStatus === 'FAILED' ? 'badge-refund-danger' : 'badge-refund-due'}`}>
                                  {item.refundStatus === 'FAILED' ? 'Payout failed' : 'Payout waiting'}
                                </span>
                                <span className="returns-subline">{item.errorMessage}</span>
                              </div>
                            ) : isCod && ['SENDING', 'PENDING'].includes(item.payouts?.[0]?.status || '') ? (
                              <span className="badge-pill badge-refund-due" title={item.payouts?.[0]?.masked}>
                                Payout on its way
                              </span>
                            ) : isCod && item.refundDetails && !item.refundDetails.purgedAt ? (
                              <span className="badge-pill badge-refund-due" title={item.refundDetails.masked}>
                                {item.refundDetails.method === 'UPI' ? 'UPI' : 'Bank'} details shared
                              </span>
                            ) : isCod &&
                              (item.qcStatus === 'APPROVED' ||
                                item.qcStatus === 'PARTIAL' ||
                                item.returnStatus === 'QC_PENDING' ||
                                item.trackingStatus === 'DTO' ||
                                Boolean(item.receivedAt)) ? (
                              <span className="badge-pill badge-refund-due">Manual Refund Due</span>
                            ) : !isCod &&
                              (item.refundStatus === 'NONE' || item.refundStatus === 'FAILED') &&
                              Boolean(item.receivedAt || item.returnStatus === 'RECEIVED' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO') ? (
                              <span className="badge-pill badge-refund-danger">Refund Pending Push</span>
                            ) : (
                              <StatusBadge status={item.refundStatus} />
                            )}
                          </td>

                          <td className="returns-amount-cell" data-label="Amount">
                            <strong>{formatMoney(item.refundAmount)}</strong>
                          </td>

                          <td className="returns-actions-cell" data-label="Actions">
                            {seg === 'IN_TRANSIT' && !isRefunded ? (
                              <div className="returns-actions-group">
                                <span title={item.pickupAction?.reraise.enabled ? 'Cancel this pickup and book a new one' : item.pickupAction?.reraise.reason}>
                                  <Button
                                    className="button-small button-secondary"
                                    disabled={!item.pickupAction?.reraise.enabled}
                                    onClick={() => setPickupTarget({ item, mode: 'reraise' })}
                                  >
                                    <Icon name="refresh" size={12} />
                                    Cancel & Re-raise
                                  </Button>
                                </span>
                                <span title={item.pickupAction?.reschedule.enabled ? 'Ask the courier to attempt the pickup again' : item.pickupAction?.reschedule.reason}>
                                  <Button
                                    className="button-small button-secondary"
                                    disabled={!item.pickupAction?.reschedule.enabled}
                                    onClick={() => setPickupTarget({ item, mode: 'reschedule' })}
                                  >
                                    <Icon name="clock" size={12} />
                                    Reschedule
                                  </Button>
                                </span>
                              </div>
                            ) : seg === 'ISSUE' && !isRefunded ? (
                              item.issueDecision === 'REJECT' ? (
                                <span className="returns-state-note is-danger">Return rejected</span>
                              ) : ownerRefund && isCod ? (
                                codRefundActions(item)
                              ) : ownerRefund ? (
                                <Button
                                  className="button-small button-secondary"
                                  loading={refund.isPending && refund.variables?.id === item.id}
                                  disabled={refund.isPending}
                                  onClick={() =>
                                    setRefundConfirmTarget({
                                      id: item.id,
                                      orderName: item.order?.shopifyOrderName,
                                      amount: suggestedRefundAmount(item),
                                    })
                                  }
                                  title={item.errorMessage || 'Retry the owner-approved refund'}
                                >
                                  <Icon name="rupee" size={12} />
                                  Retry Refund
                                </Button>
                              ) : (
                                <Button className="button-small button-primary" onClick={() => setIssueTarget(item)}>
                                  <Icon name="alert" size={12} />
                                  {item.issueDecision === 'HOLD' ? 'On hold · Decide' : 'Decide'}
                                </Button>
                              )
                            ) : item.isExchange ? (
                              <span className="returns-state-note is-info">Size Replacement</span>
                            ) : isRefunded ? (
                              <span className="returns-state-note is-success">Settled</span>
                            ) : isCod ? (
                              item.qcStatus === 'APPROVED' ||
                              item.qcStatus === 'PARTIAL' ||
                              Boolean(item.receivedAt || item.returnStatus === 'RECEIVED' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO') ? (
                                codRefundActions(item)
                              ) : (
                                <span className="returns-state-note">In Transit</span>
                              )
                            ) : (item.refundStatus === 'NONE' || item.refundStatus === 'FAILED') &&
                              (item.qcStatus === 'APPROVED' || item.qcStatus === 'PARTIAL') ? (
                              <Button
                                className="button-small button-secondary returns-btn-danger-outline"
                                loading={refund.isPending && refund.variables?.id === item.id}
                                onClick={() =>
                                  setRefundConfirmTarget({
                                    id: item.id,
                                    orderName: item.order?.shopifyOrderName,
                                    amount: suggestedRefundAmount(item),
                                  })
                                }
                                disabled={refund.isPending}
                              >
                                <Icon name="rupee" size={12} />
                                Shopify Auto-Refund
                              </Button>
                            ) : (item.refundStatus === 'NONE' || item.refundStatus === 'FAILED') &&
                              Boolean(item.receivedAt || item.returnStatus === 'RECEIVED' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO') ? (
                              <Button
                                className="button-small button-primary returns-btn-success"
                                loading={refund.isPending && refund.variables?.id === item.id}
                                onClick={() =>
                                  setRefundConfirmTarget({
                                    id: item.id,
                                    orderName: item.order?.shopifyOrderName,
                                    approveQc: true,
                                    amount: suggestedRefundAmount(item),
                                  })
                                }
                                disabled={refund.isPending}
                                title="Package received at warehouse: approve QC and push refund to Shopify"
                              >
                                <Icon name="check" size={12} />
                                Approve QC &amp; Refund
                              </Button>
                            ) : (
                              <span className="returns-state-note">QC Required</span>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              <div className="returns-pagination-bar">
                <span className="returns-pagination-info">
                  Showing <strong>{paged.start}–{paged.end}</strong> of <strong>{paged.total}</strong> {paged.total === 1 ? 'return' : 'returns'}
                </span>

                <div className="returns-pagination-controls">
                  <div className="returns-page-size-wrap">
                    <span className="returns-page-size-label">Rows</span>
                    <div className="returns-page-size-group" role="group" aria-label="Rows per page">
                      {RETURN_PAGE_SIZES.map((size) => (
                        <button
                          key={size}
                          type="button"
                          className={`returns-page-btn ${pageSize === size ? 'is-active' : ''}`}
                          aria-pressed={pageSize === size}
                          onClick={() => changePageSize(size)}
                        >
                          {size === 0 ? 'All' : size}
                        </button>
                      ))}
                    </div>
                  </div>

                  {pageSize > 0 && paged.totalPages > 1 && (
                    <nav className="returns-page-nav" aria-label="Returns pagination">
                      <button
                        type="button"
                        className="returns-page-btn"
                        disabled={paged.page <= 1}
                        onClick={() => changePage(paged.page - 1)}
                        aria-label="Previous page"
                      >
                        Prev
                      </button>
                      {pageTokens.map((token, idx) =>
                        token === 'ellipsis' ? (
                          <span key={`ellipsis-${idx}`} className="returns-page-ellipsis" aria-hidden="true">
                            …
                          </span>
                        ) : (
                          <button
                            key={token}
                            type="button"
                            className={`returns-page-btn ${paged.page === token ? 'is-active' : ''}`}
                            aria-current={paged.page === token ? 'page' : undefined}
                            aria-label={`Page ${token}`}
                            onClick={() => changePage(token)}
                          >
                            {token}
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        className="returns-page-btn"
                        disabled={paged.page >= paged.totalPages}
                        onClick={() => changePage(paged.page + 1)}
                        aria-label="Next page"
                      >
                        Next
                      </button>
                    </nav>
                  )}
                </div>
              </div>
            </>
          ) : (
            <EmptyState
              title={`No returns in ${SEGMENTS.find((x) => x.key === segment)?.label}`}
              description="Returns matching this segment and your filters will appear here."
              icon="return"
              action={
                search || quickFilter !== 'ALL' ? (
                  <Button
                    className="button-secondary button-small"
                    onClick={() => {
                      setSearch('')
                      setQuickFilter('ALL')
                      updateUrl(segment, 1)
                    }}
                  >
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          )}
        </Panel>
      </div>

      {pickupTarget && (
        <PickupActionModal
          target={pickupTarget}
          onClose={() => setPickupTarget(null)}
          onDone={async () => {
            setPickupTarget(null)
            await invalidate()
          }}
        />
      )}

      {refundConfirmTarget && (
        <Modal
          isOpen
          onClose={refund.isPending ? () => undefined : () => setRefundConfirmTarget(null)}
          title={refundConfirmTarget.approveQc ? 'Approve QC and issue Shopify refund?' : 'Issue Shopify refund?'}
          description={`${refundConfirmTarget.orderName || `Return #${refundConfirmTarget.id}`} · Estimated amount ${formatMoney(refundConfirmTarget.amount)}`}
          footer={
            <>
              <Button className="button-secondary" onClick={() => setRefundConfirmTarget(null)} disabled={refund.isPending}>
                Cancel
              </Button>
              <Button
                className="button-primary"
                loading={refund.isPending}
                onClick={() =>
                  refund.mutate({
                    id: refundConfirmTarget.id,
                    orderName: refundConfirmTarget.orderName,
                    approveQc: refundConfirmTarget.approveQc,
                  })
                }
              >
                {refundConfirmTarget.approveQc ? 'Approve & Refund' : 'Process Refund'}
              </Button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: '13.5px', lineHeight: 1.5, color: 'var(--ink-secondary)' }}>
            {refundConfirmTarget.approveQc
              ? `This marks QC as approved and pushes the refund for the returned items of ${refundConfirmTarget.orderName || `Return #${refundConfirmTarget.id}`} to Shopify.`
              : `Shopify calculates and issues the refund for the returned items of ${refundConfirmTarget.orderName || `Return #${refundConfirmTarget.id}`} from what the customer paid.`}
          </p>
        </Modal>
      )}

      {payoutTarget && (
        <Modal
          isOpen
          onClose={payout.isPending ? () => undefined : () => setPayoutTarget(null)}
          title="Send this COD refund through Cashfree?"
          description={`${payoutTarget.order?.shopifyOrderName || `Return #${payoutTarget.id}`} · ${payoutTarget.refundDetails?.masked || ''}`}
          footer={
            <>
              <Button className="button-secondary" onClick={() => setPayoutTarget(null)} disabled={payout.isPending}>
                Cancel
              </Button>
              <Button className="button-primary" loading={payout.isPending} onClick={() => payout.mutate(payoutTarget.id)}>
                Send money
              </Button>
            </>
          }
        >
          <p style={{ margin: 0, fontSize: '13.5px', lineHeight: 1.5, color: 'var(--ink-secondary)' }}>
            Cashfree sends what was paid for the returned pieces to this UPI ID or account. Money sent cannot be recalled, so check that
            it was not already paid by hand.
          </p>
        </Modal>
      )}

      {issueTarget && (
        <IssueDecisionModal
          item={issueTarget}
          onClose={() => setIssueTarget(null)}
          onDone={async (res, amount) => {
            const item = issueTarget
            setIssueTarget(null)
            if (res.refund && !res.refund.success) {
              toast.toast('error', res.refund.error || 'Decision saved, but the refund did not go through.')
            } else if (res.codPayoutDue) {
              toast.toast('success', 'Decision saved. Record the COD payout with proof.')
              openCodRefund({ ...item, refundAmount: amount ?? item.refundAmount })
            } else {
              toast.toast('success', `Decision saved: ${DECISION_LABEL[res.decision as keyof typeof DECISION_LABEL] || res.decision}. Customer notified.`)
            }
            await invalidate()
          }}
        />
      )}

      {manualRefundTarget && (
        <ManualRefundModal
          isOpen={Boolean(manualRefundTarget)}
          onClose={() => setManualRefundTarget(null)}
          orderId={manualRefundTarget.orderId}
          shopifyOrderName={manualRefundTarget.shopifyOrderName}
          suggestedAmount={manualRefundTarget.suggestedAmount}
          returnId={manualRefundTarget.returnId}
          returnWaybill={manualRefundTarget.returnWaybill}
          customerName={manualRefundTarget.customerName}
          payoutMasked={manualRefundTarget.payoutMasked}
        />
      )}
    </div>
  )
}

type Decision = 'FULL_REFUND' | 'PARTIAL_REFUND' | 'HOLD' | 'REJECT'

/** Owner decision for a return received with an issue. */
function IssueDecisionModal({
  item,
  onClose,
  onDone,
}: {
  item: ReturnRecord
  onClose: () => void
  onDone: (res: Awaited<ReturnType<typeof decideReturnIssue>>, amount: number | null) => void
}) {
  const toast = useToast()
  const options = (Object.keys(DECISION_LABEL) as Decision[]).filter((d) => !item.isExchange || d === 'HOLD' || d === 'REJECT')
  const [decision, setDecision] = useState<Decision>(options[0])
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const cap = suggestedRefundAmount(item)
  const partialAmount = decision === 'PARTIAL_REFUND' ? Number(amount) : null
  const amountInvalid = decision === 'PARTIAL_REFUND' && !(Number(amount) > 0 && Number(amount) <= cap)
  // Photos go as base64 JSON; the server takes 10 MB per request and 5 MB per file.
  const photoError = files.some((f) => f.size > 5 * 1024 * 1024)
    ? 'Each photo must be 5 MB or smaller.'
    : files.reduce((sum, f) => sum + f.size, 0) > 6 * 1024 * 1024
      ? 'Photos together must be 6 MB or smaller. Attach fewer or smaller photos.'
      : undefined

  const mutation = useMutation({
    mutationFn: async () => {
      const photos = await Promise.all(
        files.map(async (f) => ({ fileName: f.name, contentType: f.type, contentBase64: await encodeFileBase64(f) }))
      )
      return decideReturnIssue(item.id, {
        decision,
        reason: reason.trim(),
        note: note.trim() || undefined,
        amount: partialAmount ?? undefined,
        photos,
      })
    },
    onSuccess: (res) => onDone(res, partialAmount),
    onError: (err) => toast.toast('error', apiError(err)),
  })
  const busy = mutation.isPending

  return (
    <Modal
      isOpen
      onClose={busy ? () => undefined : onClose}
      maxWidth={560}
      title="Decide return with issue"
      description={`${item.order?.shopifyOrderName || `Return #${item.id}`} · QC ${item.qcStatus}${item.qcRemark ? ` · ${item.qcRemark}` : ''}`}
      footer={
        <>
          <Button className="button-secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button className="button-primary" loading={busy} disabled={busy || !reason.trim() || amountInvalid || Boolean(photoError)} onClick={() => mutation.mutate()}>
            Save decision
          </Button>
        </>
      }
    >
      <FormField label="Decision" required>
        <select value={decision} onChange={(e) => setDecision(e.target.value as Decision)}>
          {options.map((d) => (
            <option key={d} value={d}>
              {DECISION_LABEL[d]}
            </option>
          ))}
        </select>
      </FormField>
      {decision === 'PARTIAL_REFUND' && (
        <FormField label={`Refund amount (up to ${formatMoney(cap)})`} required error={amount && amountInvalid ? `Enter an amount between 1 and ${cap}` : undefined}>
          <input type="number" min={1} max={cap} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </FormField>
      )}
      <FormField label="Reason (sent to the customer)" required>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} placeholder="e.g. One kurta came back with a torn sleeve" />
      </FormField>
      <FormField label="Internal notes (not sent)">
        <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} maxLength={500} />
      </FormField>
      <FormField label="Photos (up to 3, JPG/PNG/WebP/PDF, 5 MB each, 6 MB total)" error={photoError}>
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp,application/pdf"
          multiple
          onChange={(e) => setFiles(Array.from(e.target.files || []).slice(0, 3))}
        />
      </FormField>
      {isCodReturn(item) && (decision === 'FULL_REFUND' || decision === 'PARTIAL_REFUND') && (
        <p style={{ margin: '8px 0 0', fontSize: '12.5px', color: 'var(--muted)' }}>
          COD order: after saving, record the bank/UPI payout with proof.
        </p>
      )}
    </Modal>
  )
}
