import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { apiError, getLeakage, refreshLeakageReasons, setFaultSide } from '../shared/api'
import { carrierTrackingUrl, downloadSafeCsv, FAULT_SIDE_LABEL, formatMoney, shortDate } from '../shared/lib'
import type { FaultSide, LeakageReport } from '../shared/types'
import { Button, EmptyState, ErrorBox, Icon, LoadingState, PageIntro, Panel, useDocumentTitle, useToast } from '../components/UI'
import './Leakage.css'

type Row = LeakageReport['rows'][number]

const PERIODS = [
  ['all', 'All time'],
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['7days', '7 days'],
  ['month', 'This month'],
] as const

const SIDES = Object.keys(FAULT_SIDE_LABEL) as FaultSide[]

const OUTCOME_LABEL = { NDR: 'Delivery failed', RTO_IN_TRANSIT: 'RTO coming back', RTO_RECEIVED: 'RTO received' } as const

function exportCsv(rows: Row[]) {
  downloadSafeCsv(
    'delivery-leakage.csv',
    ['Order', 'Order date', 'Dispatched', 'Courier', 'AWB', 'Status', 'Cause', 'Courier reason', 'Side', 'Set by', 'Shipped late', 'Payment', 'Amount', 'Freight', 'Customer', 'City', 'Pincode'],
    rows.map((r) => [
      r.orderName, shortDate(r.orderDate), shortDate(r.dispatchedAt), r.courier, r.awb, OUTCOME_LABEL[r.outcome], r.causeLabel, r.reason,
      FAULT_SIDE_LABEL[r.side], r.sideSource === 'MANUAL' ? 'Team' : 'Automatic', r.dispatchedLate ? 'Yes' : 'No', r.payment, r.amount, r.freight,
      r.customerName, r.city, r.pincode,
    ]),
  )
}

export function Leakage() {
  useDocumentTitle('Delivery leakage')
  const toast = useToast()
  const queryClient = useQueryClient()
  const [params, setParams] = useSearchParams()
  const period = params.get('period') || 'all'
  const [side, setSide] = useState<FaultSide | 'ALL'>('ALL')

  const query = useQuery({ queryKey: ['leakage', period], queryFn: () => getLeakage(period), retry: false })
  const reload = () => queryClient.invalidateQueries({ queryKey: ['leakage'] })

  const refresh = useMutation({
    mutationFn: () => refreshLeakageReasons(period),
    onSuccess: (r) => {
      const note = [
        `Velocity parcels checked: ${r.checked}. New reasons saved: ${r.updated}.`,
        r.remaining ? `${r.remaining} left: refresh again.` : '',
        r.warnings.length ? 'Some Velocity requests failed.' : '',
      ].filter(Boolean).join(' ')
      toast.toast(r.warnings.length ? 'error' : 'success', note)
      reload()
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const override = useMutation({
    mutationFn: (v: { orderId: number; side: FaultSide | null }) => setFaultSide(v.orderId, v.side),
    onSuccess: reload,
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const summary = query.data?.summary
  const rows = (query.data?.rows ?? []).filter((r) => side === 'ALL' || r.side === side)
  // Draw the table 100 rows at a time; the export still has every row.
  const [visible, setVisible] = useState(100)
  const rtoCount = summary ? summary.outcomes.RTO_IN_TRANSIT + summary.outcomes.RTO_RECEIVED : 0
  const rtoRate = query.data?.dispatched ? (rtoCount / query.data.dispatched) * 100 : 0

  return (
    <div>
      <PageIntro
        eyebrow="Fulfillment"
        title="Delivery leakage"
        description="Shipped orders that failed delivery or came back, why, and whose side the miss is on."
      >
        <div className="leak-actions">
          <label>
            <span className="sr-only">Order date</span>
            <select value={period} onChange={(e) => { setVisible(100); setParams(e.target.value === 'all' ? {} : { period: e.target.value }) }}>
              {PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          <Button className="button-secondary" disabled={!rows.length} onClick={() => exportCsv(rows)}>
            <Icon name="download" size={14} />
            Export CSV
          </Button>
          <Button className="button-primary" loading={refresh.isPending} onClick={() => refresh.mutate()}>
            <Icon name="refresh" size={14} />
            Refresh reasons from Velocity
          </Button>
        </div>
      </PageIntro>

      {query.isLoading && <Panel><LoadingState label="Building the leakage report…" /></Panel>}
      {query.isError && <ErrorBox message={apiError(query.error)} onRetry={() => query.refetch()} />}

      {summary && (
        <>
          <div className="kpi-grid leak-kpis">
            <div className="kpi-card">
              <div className="kpi-label">Failed or returned</div>
              <div className="kpi-val">{summary.total}</div>
              <span className="kpi-sub">
                {summary.outcomes.NDR} failed · {summary.outcomes.RTO_IN_TRANSIT} coming back · {summary.outcomes.RTO_RECEIVED} received
              </span>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Order value affected</div>
              <div className="kpi-val">{formatMoney(summary.value)}</div>
              <span className="kpi-sub">Freight billed {formatMoney(summary.freight)}</span>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">RTO rate</div>
              <div className="kpi-val">{rtoRate.toFixed(1)}%</div>
              <span className="kpi-sub">{rtoCount} of {query.data!.dispatched} booked shipments</span>
            </div>
            <div className="kpi-card">
              <div className="kpi-label">Shipped late</div>
              <div className="kpi-val">{summary.lateDispatch}</div>
              <span className="kpi-sub">Handed over after 24h (prepaid) or 48h (COD)</span>
            </div>
          </div>

          <div className="leak-sides" role="group" aria-label="Filter by side">
            <button type="button" aria-pressed={side === 'ALL'} onClick={() => { setVisible(100); setSide('ALL') }}>
              <span>All</span><strong>{summary.total}</strong>
            </button>
            {SIDES.map((key) => (
              <button key={key} type="button" aria-pressed={side === key} onClick={() => { setVisible(100); setSide(key) }}>
                <span>{FAULT_SIDE_LABEL[key]}</span>
                <strong>{summary.bySide[key].count}</strong>
                <small>{formatMoney(summary.bySide[key].value)}</small>
              </button>
            ))}
          </div>

          {summary.byCause.length > 0 && (
            <p className="leak-causes">
              <strong>Why:</strong> {summary.byCause.map((c) => `${c.label} ${c.count}`).join(' · ')}
            </p>
          )}

          <Panel>
            {rows.length === 0 ? (
              <EmptyState icon="check" title="Nothing here" description="No failed or returned parcels match this view." />
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Order</th>
                      <th>Shipment</th>
                      <th>Status</th>
                      <th>Why</th>
                      <th>Side</th>
                      <th className="num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, visible).map((row) => (
                      <tr key={row.orderId}>
                        <td>
                          <Link className="order-link" to={`/orders/${row.orderId}`}>{row.orderName}</Link>
                          <div className="cell-muted">{shortDate(row.orderDate)} · {row.city}</div>
                        </td>
                        <td>
                          <span>{row.courier || 'Courier'}</span>
                          <a className="mono order-link" href={carrierTrackingUrl(row.courier ?? undefined, row.awb)} target="_blank" rel="noopener noreferrer">{row.awb}</a>
                        </td>
                        <td>
                          <span>{OUTCOME_LABEL[row.outcome]}</span>
                          <div className="cell-muted">
                            {[row.attempts ? `${row.attempts} failed ${row.attempts === 1 ? 'attempt' : 'attempts'}` : '', row.dispatchedLate ? 'shipped late' : ''].filter(Boolean).join(' · ')}
                          </div>
                        </td>
                        <td className="leak-why">
                          <strong>{row.causeLabel}</strong>
                          {row.reason && <div className="cell-muted">{row.reason}</div>}
                        </td>
                        <td className="leak-why">
                          <select
                            aria-label={`Side for ${row.orderName}`}
                            value={row.sideSource === 'MANUAL' ? row.side : 'AUTO'}
                            disabled={override.isPending && override.variables?.orderId === row.orderId}
                            onChange={(e) => override.mutate({ orderId: row.orderId, side: e.target.value === 'AUTO' ? null : (e.target.value as FaultSide) })}
                          >
                            <option value="AUTO">{row.sideSource === 'MANUAL' ? 'Automatic' : `Auto: ${FAULT_SIDE_LABEL[row.side]}`}</option>
                            {SIDES.map((key) => <option key={key} value={key}>{FAULT_SIDE_LABEL[key]}</option>)}
                          </select>
                          <div className="cell-muted">{row.explanation}</div>
                        </td>
                        <td className="amount-cell">
                          {formatMoney(row.amount)}
                          <div className="cell-muted">{row.payment === 'EXCHANGE' ? 'Exchange' : row.payment === 'COD' ? 'COD' : 'Prepaid'}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {rows.length > visible && (
                  <div className="leak-more">
                    <Button className="button-secondary" onClick={() => setVisible((n) => n + 100)}>
                      Show 100 more ({rows.length - visible} left)
                    </Button>
                  </div>
                )}
              </div>
            )}
          </Panel>
        </>
      )}
    </div>
  )
}
