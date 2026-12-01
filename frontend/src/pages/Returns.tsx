import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, apiError, decideReturnIssue, getReturns, reraiseReturnPickup, rescheduleReturnPickup, syncAllRefundDetails } from '../api'
import { formatDate, formatMoney } from '../lib'
import { Button, EmptyState, ErrorBox, FormField, Icon, LoadingState, Modal, PageIntro, Panel, PanelHeading, StatusBadge, useDocumentTitle, useToast } from '../components/UI'
import { ManualRefundModal, encodeFileBase64 } from '../components/ManualRefundModal'
import { isCodRefundPending, isCodReturn, isReturnRefundSettled, returnSegment, type ReturnSegment } from '../return-segments'
import type { ReturnRecord } from '../types'
import './Returns.css'

const SEGMENTS: Array<{ key: ReturnSegment; label: string; hint: string; icon: 'package' | 'check' | 'alert' }> = [
  { key: 'IN_TRANSIT', label: 'Return in Transit', hint: 'Pickup booked or moving, not at the warehouse yet', icon: 'package' },
  { key: 'RECEIVED', label: 'Return Received', hint: 'Scanned at the warehouse with no issue', icon: 'check' },
  { key: 'ISSUE', label: 'Received with Issue', hint: 'Wrong item, damaged or missing parts: owner decides', icon: 'alert' },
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
  const [search, setSearch] = useState('')
  const [searchParams, setSearchParams] = useSearchParams()
  const tabParam = searchParams.get('tab') as ReturnSegment | null
  const segment: ReturnSegment = tabParam && SEGMENTS.some((x) => x.key === tabParam) ? tabParam : 'IN_TRANSIT'
  const [codOnly, setCodOnly] = useState(false)

  const selectSegment = (key: ReturnSegment) => {
    const next = new URLSearchParams(searchParams)
    next.set('tab', key)
    setSearchParams(next, { replace: true })
    setCodOnly(false)
  }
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
      await invalidate()
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const refund = useMutation({
    mutationFn: async ({ id, orderName, approveQc }: { id: number; orderName?: string; approveQc?: boolean }) => {
      const confirmed = window.confirm(
        approveQc
          ? `Approve QC and refund the returned items of ${orderName || `Return #${id}`} via Shopify?`
          : `Refund the returned items of ${orderName || `Return #${id}`} via Shopify? Shopify calculates the amount from what the customer paid.`
      )
      if (!confirmed) throw new Error('USER_CANCELLED_REFUND')
      return (await api.post(`/api/returns/${id}/refund`, { approveQc })).data
    },
    onSuccess: async (data) => {
      if (data.moneyMoved === false) {
        toast.toast('error', 'Shopify recorded the refund, but this order has no online payment (COD). Pay the customer by UPI or bank transfer.')
      } else {
        toast.toast('success', `Shopify refund processed${typeof data.refundAmount === 'number' ? ` · ${formatMoney(data.refundAmount)}` : ''}.`)
      }
      await invalidate()
    },
    onError: (error) => {
      if (error instanceof Error && error.message === 'USER_CANCELLED_REFUND') return
      toast.toast('error', apiError(error))
    },
  })

  const copyLink = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link)
      toast.toast('success', 'Customer link copied. Send it on WhatsApp.')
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

  const returnsList = query.data ?? []

  const counts = useMemo(() => {
    const c = { IN_TRANSIT: 0, RECEIVED: 0, ISSUE: 0, codPending: 0, pickupIssues: 0 }
    for (const r of returnsList) {
      const seg = returnSegment(r)
      if (seg) c[seg] += 1
      if (isCodRefundPending(r)) c.codPending += 1
      if (seg === 'IN_TRANSIT' && r.pickupAction?.issue) c.pickupIssues += 1
    }
    return c
  }, [returnsList])

  const filtered = useMemo(() => {
    let items = returnsList.filter((r) => returnSegment(r) === segment)
    if (segment === 'RECEIVED' && codOnly) items = items.filter(isCodRefundPending)
    // Pickup issues first, so they are not missed in a long in-transit list.
    if (segment === 'IN_TRANSIT') items = [...items].sort((a, b) => Number(Boolean(b.pickupAction?.issue)) - Number(Boolean(a.pickupAction?.issue)))

    if (!search.trim()) return items
    const q = search.trim().toLowerCase()
    return items.filter((item) =>
      [
        item.order?.shopifyOrderName,
        item.returnWaybillNumber,
        item.returnReason,
        item.order?.customerName,
        item.refundRrn,
        item.refundArn,
        item.shopifyRefundId,
        item.refundSource,
        ...(item.reverseShipmentHistory || []).map((h) => h.waybill),
      ].some((v) => (v || '').toLowerCase().includes(q))
    )
  }, [returnsList, segment, codOnly, search])

  return (
    <div className="returns-workspace">
      <PageIntro
        eyebrow="Reverse Logistics & Settlements"
        title="Returns & Refunds"
        description="Warehouse barcode intake, QC inspection, courier tracking, COD manual payout verification, and single-refund settlements."
      />

      {/* ─── Three segments ──────────────────────────────────── */}
      <div className="returns-metrics-grid returns-segments">
        {SEGMENTS.map((seg) => (
          <button
            type="button"
            key={seg.key}
            className={`returns-metric-card ${seg.key === 'ISSUE' ? 'highlight-amber' : ''} ${segment === seg.key ? 'active' : ''}`}
            onClick={() => selectSegment(seg.key)}
            aria-pressed={segment === seg.key}
            title={seg.hint}
          >
            <div className="returns-metric-label">
              <span>{seg.label}</span>
              <Icon name={seg.icon} size={14} />
            </div>
            <strong className="returns-metric-value">{counts[seg.key]}</strong>
            <span className="returns-segment-hint">
              {seg.key === 'IN_TRANSIT' && counts.pickupIssues > 0
                ? `${counts.pickupIssues} with pickup issue`
                : seg.key === 'RECEIVED' && counts.codPending > 0
                  ? `${counts.codPending} COD refund pending`
                  : seg.hint}
            </span>
          </button>
        ))}
      </div>

      {/* ─── Warehouse Scan Box ──────────────────────────────── */}
      <div className="scan-panel-card">
        <div className="scan-header-section">
          <div className="scan-icon-bubble">
            <Icon name="package" size={22} />
          </div>
          <div>
            <div style={{ fontSize: '12px', fontWeight: 700, textTransform: 'uppercase', color: 'var(--muted)', letterSpacing: '0.04em' }}>
              Warehouse Intake
            </div>
            <div style={{ fontSize: '16px', fontWeight: 700, color: 'var(--ink)' }}>
              Scan Return Package
            </div>
            <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
              Scan barcode gun (Enter triggers submit) · Records QC arrival
            </div>
          </div>
        </div>

        <div className="scan-form-row">
          <div className="scan-input-waybill">
            <FormField label="Return Waybill">
              <input
                value={waybill}
                onChange={(event) => setWaybill(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    scan.mutate()
                  }
                }}
                placeholder="Scan or enter waybill (press Enter)"
                autoFocus
              />
            </FormField>
          </div>
          <div className="scan-select-outcome">
            <FormField label="QC Outcome">
              <select value={qcStatus} onChange={(event) => setQcStatus(event.target.value as typeof qcStatus)}>
                <option value="APPROVED">Approved (Pass)</option>
                <option value="PARTIAL">Partial (Minor issue)</option>
                <option value="REJECTED">Rejected (Damaged / Fake)</option>
              </select>
            </FormField>
          </div>
          <div className="scan-input-remark">
            <FormField label="QC Remark (optional)">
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
              className="button-primary"
              style={{ minHeight: '44px', padding: '0 18px', fontWeight: 650 }}
              loading={scan.isPending}
              onClick={() => scan.mutate()}
            >
              <Icon name="check" size={15} />
              Complete Scan
            </Button>
          </div>
        </div>
      </div>

      {/* ─── Returns Table & Filter Bar ────────────────────────── */}
      <Panel className="table-panel">
        <PanelHeading
          eyebrow="Reverse logistics queue"
          title={`Returns Queue (${filtered.length})`}
          action={
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <div className="search-field" style={{ width: '220px', maxWidth: '100%', height: '36px' }}>
                <Icon name="search" size={14} />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search order, waybill, customer…"
                  aria-label="Search returns by order, waybill, or customer"
                />
                {search && (
                  <button
                    type="button"
                    className="search-clear-btn"
                    onClick={() => setSearch('')}
                    aria-label="Clear search"
                  >
                    <Icon name="close" size={12} />
                  </button>
                )}
              </div>

              <Button
                className="button-secondary button-small"
                loading={syncRrn.isPending}
                onClick={() => syncRrn.mutate()}
                title="Fetch latest Refund RRN, ARN and refund sources from Shopify"
                style={{ height: '36px' }}
              >
                <Icon name="refresh" size={13} />
                Sync RRN Details
              </Button>
            </div>
          }
        />

        {segment === 'RECEIVED' && (
          <div className="returns-filter-nav">
            <button type="button" className={`returns-tab-btn ${!codOnly ? 'active' : ''}`} onClick={() => setCodOnly(false)}>
              All received
              <span className="returns-tab-count">{counts.RECEIVED}</span>
            </button>
            <button type="button" className={`returns-tab-btn ${codOnly ? 'active' : ''}`} onClick={() => setCodOnly(true)}>
              COD refund pending
              <span className="returns-tab-count" style={{ background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' }}>
                {counts.codPending}
              </span>
            </button>
          </div>
        )}

        {query.isError && <ErrorBox message={apiError(query.error)} />}
        {query.isLoading ? (
          <LoadingState label="Loading returns queue…" />
        ) : filtered.length ? (
          <div className="table-wrap">
            <table className="data-table returns-table">
              <thead>
                <tr>
                  <th>Order & Customer</th>
                  <th>Return Tracking</th>
                  <th>Reason & Remark</th>
                  <th>Return Status</th>
                  <th>QC</th>
                  <th>Refund Status</th>
                  <th className="num">Amount</th>
                  <th>Created</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => {
                  const isCod = isCodReturn(item)
                  const isRefunded = isReturnRefundSettled(item)
                  const seg = returnSegment(item)
                  const ownerRefund = item.issueDecision === 'FULL_REFUND' || item.issueDecision === 'PARTIAL_REFUND'
                  return (
                    <tr key={item.id}>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                          <Link className="order-link" to={`/orders/${item.orderId}`}>
                            {item.order?.shopifyOrderName ?? `Order #${item.orderId}`}
                          </Link>
                          {item.isExchange && (
                            <span className="badge-pill badge-exchange">
                              Exchange
                            </span>
                          )}
                          <span className={`badge-pill ${isCod ? 'badge-cod' : 'badge-prepaid'}`}>
                            {isCod ? 'COD' : 'Prepaid'}
                          </span>
                        </div>
                        <span className="cell-muted" style={{ display: 'block', marginTop: '3px' }}>
                          {item.order?.customerName ?? 'Customer'}
                        </span>
                        {item.portalLink && (seg === 'IN_TRANSIT' || isCod) && !isRefunded && (
                          <button type="button" className="link-button" style={{ fontSize: '12px', marginTop: '2px' }} onClick={() => copyLink(item.portalLink!)}>
                            Copy customer link
                          </button>
                        )}
                      </td>
                      <td>
                        {item.returnWaybillNumber ? (
                          <div
                            className="waybill-chip"
                            onClick={() => copyWaybill(item.returnWaybillNumber || '')}
                            title="Click to copy waybill"
                          >
                            <span>{item.returnWaybillNumber}</span>
                            <Icon name="copy" size={11} />
                          </div>
                        ) : (
                          <span className="cell-muted">Waybill pending</span>
                        )}
                        <span className="cell-muted" style={{ display: 'block', fontSize: '12px', marginTop: '2px' }}>
                          {item.carrier || 'Courier'}
                          {item.pickupAutomatic ? ' · Auto carrier pickup' : ''}
                        </span>
                        {seg === 'IN_TRANSIT' && item.pickupAction?.issue ? (
                          <span className="badge-pill badge-pickup-issue" title={item.pickupAction.issue} style={{ marginTop: '4px' }}>
                            <Icon name="alert" size={11} />
                            Pickup Issue
                          </span>
                        ) : null}
                        {item.trackingStatus ? (
                          <span className="cell-muted" style={{ display: 'block', fontSize: '12px' }}>
                            {item.trackingStatus}
                            {item.trackingLocation ? ` · ${item.trackingLocation}` : ''}
                          </span>
                        ) : null}
                        {item.trackingUpdatedAt ? (
                          <span className="cell-muted" style={{ display: 'block', fontSize: '11.5px' }}>
                            Updated {formatDate(item.trackingUpdatedAt)}
                          </span>
                        ) : null}
                        {item.forwardWaybill ? (
                          <div className="awb-forward-chip" title="Original forward AWB">
                            <Icon name="package" size={10} />
                            <span>Fwd {item.forwardWaybill}</span>
                          </div>
                        ) : null}
                      </td>
                      <td>
                        <span className="reason-cell" style={{ fontWeight: 650, color: 'var(--ink)' }}>
                          {item.returnReason}
                        </span>
                        {item.qcRemark && (
                          <span className="cell-muted" style={{ display: 'block', color: 'var(--muted)', marginTop: '2px', fontSize: '12px' }}>
                            QC Note: {item.qcRemark}
                          </span>
                        )}
                        {item.pickupAction?.issue && seg === 'IN_TRANSIT' && (
                          <span className="cell-muted" style={{ display: 'block', color: 'var(--tone-danger-fg)', marginTop: '2px', fontSize: '12px' }}>
                            {item.pickupAction.issue}
                          </span>
                        )}
                        {item.pickupCustomerResponse && seg === 'IN_TRANSIT' && (
                          <span className="badge-pill badge-customer-reply" style={{ marginTop: '4px', whiteSpace: 'normal' }} title={customerReplyText(item.pickupCustomerResponse)}>
                            Customer: {customerReplyText(item.pickupCustomerResponse)}
                          </span>
                        )}
                        {item.issueDecision && (
                          <span className="cell-muted" style={{ display: 'block', marginTop: '2px', fontSize: '12px' }}>
                            Owner: <strong>{DECISION_LABEL[item.issueDecision]}</strong>
                            {item.issueReason ? ` · ${item.issueReason}` : ''}
                          </span>
                        )}
                      </td>
                      <td>
                        <StatusBadge status={item.returnStatus} />
                      </td>
                      <td>
                        {item.qcStatus ? (
                          <StatusBadge status={item.qcStatus} />
                        ) : (
                          <span className="cell-muted">Pending QC</span>
                        )}
                      </td>
                      <td>
                        {item.isExchange ? (
                          <span className="badge-pill badge-exchange">Size Replacement (No Cash Refund)</span>
                        ) : isRefunded ? (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'flex-start' }}>
                            <span
                              className="badge-pill badge-settled"
                              style={
                                item.refundGatewayStatus === 'FAILED'
                                  ? { background: 'var(--tone-danger-bg)', color: 'var(--tone-danger-fg)' }
                                  : item.refundGatewayStatus === 'INITIATED'
                                    ? { background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' }
                                    : undefined
                              }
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
                              <span
                                className="waybill-chip"
                                onClick={() => copyWaybill(item.refundRrn || '')}
                                title="Click to copy Refund RRN"
                                style={{ fontSize: '11px', padding: '1px 6px' }}
                              >
                                <span>RRN: {item.refundRrn}</span>
                                <Icon name="copy" size={10} />
                              </span>
                            )}
                            {!item.refundRrn && item.refundArn && (
                              <span
                                className="waybill-chip"
                                onClick={() => copyWaybill(item.refundArn || '')}
                                title="Click to copy Gateway Refund ARN"
                                style={{ fontSize: '11px', padding: '1px 6px' }}
                              >
                                <span>ARN: {item.refundArn}</span>
                                <Icon name="copy" size={10} />
                              </span>
                            )}
                            {item.refundSource && (
                              <span className="cell-muted" style={{ fontSize: '11.5px' }}>
                                {item.refundSource}
                              </span>
                            )}
                          </div>
                        ) : seg === 'ISSUE' ? (
                          <span className="badge-pill badge-refund-due">
                            {item.issueDecision ? DECISION_LABEL[item.issueDecision] : 'Awaiting owner decision'}
                          </span>
                        ) : isCod && item.refundDetails && !item.refundDetails.purgedAt ? (
                          <span className="badge-pill badge-refund-due" title={item.refundDetails.masked}>
                            {item.refundDetails.method === 'UPI' ? 'UPI' : 'Bank'} details shared
                          </span>
                        ) : isCod && (item.qcStatus === 'APPROVED' || item.qcStatus === 'PARTIAL' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO' || Boolean(item.receivedAt)) ? (
                          <span className="badge-pill badge-refund-due">Manual Refund Due</span>
                        ) : !isCod && (item.refundStatus === 'NONE' || item.refundStatus === 'FAILED') && Boolean(item.receivedAt || item.returnStatus === 'RECEIVED' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO') ? (
                          <span className="badge-pill" style={{ background: 'var(--tone-danger-bg)', color: 'var(--tone-danger-fg)', fontWeight: 650 }}>Refund Pending Push</span>
                        ) : (
                          <StatusBadge status={item.refundStatus} />
                        )}
                      </td>
                      <td className="amount-cell">
                        <strong>{formatMoney(item.refundAmount)}</strong>
                      </td>
                      <td style={{ fontSize: '12px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                        {formatDate(item.createdAt)}
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        {seg === 'IN_TRANSIT' && !isRefunded ? (
                          <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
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
                            <span style={{ fontSize: '12px', color: 'var(--tone-danger-fg)', fontWeight: 650 }}>Return rejected</span>
                          ) : ownerRefund && isCod ? (
                            <Button
                              className="button-small button-primary"
                              style={{ background: 'var(--amber)', borderColor: 'var(--amber)', color: '#ffffff', fontSize: '12px', fontWeight: 650 }}
                              onClick={() => openCodRefund(item)}
                            >
                              <Icon name="dollar" size={12} />
                              Record COD Refund
                            </Button>
                          ) : ownerRefund ? (
                            <Button
                              className="button-small button-secondary"
                              loading={refund.isPending && refund.variables?.id === item.id}
                              disabled={refund.isPending}
                              onClick={() => refund.mutate({ id: item.id, orderName: item.order?.shopifyOrderName })}
                              title={item.errorMessage || 'Retry the owner-approved refund'}
                            >
                              <Icon name="dollar" size={12} />
                              Retry Refund
                            </Button>
                          ) : (
                            <Button className="button-small button-primary" onClick={() => setIssueTarget(item)}>
                              <Icon name="alert" size={12} />
                              {item.issueDecision === 'HOLD' ? 'On hold · Decide' : 'Decide'}
                            </Button>
                          )
                        ) : item.isExchange ? (
                          <span style={{ fontSize: '12px', color: 'var(--tone-purple-fg)', fontWeight: 650 }}>
                            Size Replacement
                          </span>
                        ) : isRefunded ? (
                          <span style={{ fontSize: '12px', color: 'var(--tone-success-fg)', fontWeight: 650 }}>
                            Settled
                          </span>
                        ) : isCod ? (
                          item.qcStatus === 'APPROVED' || item.qcStatus === 'PARTIAL' || Boolean(item.receivedAt || item.returnStatus === 'RECEIVED' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO') ? (
                            <Button
                              className="button-small button-primary"
                              style={{ background: 'var(--amber)', borderColor: 'var(--amber)', color: '#ffffff', fontSize: '12px', fontWeight: 650 }}
                              onClick={() => openCodRefund(item)}
                            >
                              <Icon name="dollar" size={12} />
                              Record COD Refund
                            </Button>
                          ) : (
                            <span className="cell-muted">In Transit</span>
                          )
                        ) : (item.refundStatus === 'NONE' || item.refundStatus === 'FAILED') &&
                          (item.qcStatus === 'APPROVED' || item.qcStatus === 'PARTIAL') ? (
                          <Button
                            className="button-small button-secondary"
                            style={{ borderColor: 'var(--tone-danger-border)', color: 'var(--tone-danger-fg)', fontSize: '12px' }}
                            loading={refund.isPending && refund.variables?.id === item.id}
                            onClick={() =>
                              refund.mutate({
                                id: item.id,
                                orderName: item.order?.shopifyOrderName,
                              })
                            }
                            disabled={refund.isPending}
                          >
                            <Icon name="dollar" size={12} />
                            Shopify Auto-Refund
                          </Button>
                        ) : (item.refundStatus === 'NONE' || item.refundStatus === 'FAILED') &&
                          Boolean(item.receivedAt || item.returnStatus === 'RECEIVED' || item.returnStatus === 'QC_PENDING' || item.trackingStatus === 'DTO') ? (
                          <Button
                            className="button-small button-primary"
                            style={{ background: 'var(--emerald-solid)', borderColor: 'var(--emerald-solid)', color: '#ffffff', fontSize: '12px', fontWeight: 650 }}
                            loading={refund.isPending && refund.variables?.id === item.id}
                            onClick={() =>
                              refund.mutate({
                                id: item.id,
                                orderName: item.order?.shopifyOrderName,
                                approveQc: true,
                              })
                            }
                            disabled={refund.isPending}
                            title="Package received at warehouse: approve QC and push refund to Shopify"
                          >
                            <Icon name="check" size={12} />
                            Approve QC & Refund
                          </Button>
                        ) : (
                          <span className="cell-muted">QC Required</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title={`No returns in ${SEGMENTS.find((x) => x.key === segment)?.label}`}
            description="Returns matching this segment and your search will appear here."
            icon="return"
          />
        )}
      </Panel>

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

/** Confirmation for Cancel & Re-raise / Reschedule. The button locks while the request runs. */
function PickupActionModal({
  target,
  onClose,
  onDone,
}: {
  target: { item: ReturnRecord; mode: 'reraise' | 'reschedule' }
  onClose: () => void
  onDone: () => void
}) {
  const toast = useToast()
  const [reason, setReason] = useState('')
  const reraise = target.mode === 'reraise'
  const item = target.item
  const mutation = useMutation({
    mutationFn: () => (reraise ? reraiseReturnPickup(item.id, reason.trim()) : rescheduleReturnPickup(item.id, reason.trim())),
    onSuccess: (res: any) => {
      toast.toast(
        'success',
        reraise ? `Pickup re-raised: new AWB ${res.newWaybill} (${res.oldWaybill} cancelled).` : `Pickup rescheduled for AWB ${res.waybill}.`
      )
      onDone()
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })
  const busy = mutation.isPending

  return (
    <Modal
      isOpen
      onClose={busy ? () => undefined : onClose}
      title={reraise ? 'Cancel and re-raise this pickup?' : 'Reschedule this pickup?'}
      description={`${item.order?.shopifyOrderName || `Return #${item.id}`} · ${item.carrier || 'Courier'} AWB ${item.returnWaybillNumber}`}
      footer={
        <>
          <Button className="button-secondary" onClick={onClose} disabled={busy}>
            Keep as is
          </Button>
          <Button className="button-primary" loading={busy} disabled={busy || !reason.trim()} onClick={() => mutation.mutate()}>
            {reraise ? 'Cancel & Re-raise' : 'Reschedule'}
          </Button>
        </>
      }
    >
      <p style={{ margin: '0 0 10px', fontSize: '13px' }}>
        <strong>Pickup issue:</strong> {item.pickupAction?.issue || 'Not recorded'}
      </p>
      {reraise ? (
        <ol style={{ margin: '0 0 12px', paddingLeft: '18px', fontSize: '13px', lineHeight: 1.6 }}>
          <li>Cancel AWB {item.returnWaybillNumber} with {item.carrier || 'the courier'}.</li>
          <li>Book a new reverse pickup and get the new AWB.</li>
          <li>Save the new AWB in Shopify and here; the old one stays in history as "Cancelled (Re-raised)".</li>
          <li>Write who did it, when and why to the audit log, and message the customer the new AWB.</li>
        </ol>
      ) : (
        <p style={{ margin: '0 0 12px', fontSize: '13px' }}>Delhivery will attempt the pickup again on the same AWB.</p>
      )}
      <FormField label="Reason (saved in the audit log)" required>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={500} placeholder="e.g. Customer confirmed availability on call" />
      </FormField>
    </Modal>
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
