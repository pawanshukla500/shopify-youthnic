import { useState } from 'react'
import { Link } from 'react-router-dom'
import { formatMoney } from '../shared/lib'
import './SaleorOverviewCharts.css'

export interface TrendPoint {
  date: string
  label: string
  orders: number
  revenue: number
  qty?: number
  codOrders: number
  prepaidOrders: number
  deliveredOrders?: number
  deliveredRevenue?: number
  deliveredQty?: number
  openOrders?: number
  openRevenue?: number
  openQty?: number
  excludedOrders?: number
  excludedRevenue?: number
  excludedQty?: number
}

export interface DonutSlice {
  key: string
  label: string
  value: number
  displayValue: string
  color: string
  sublabel?: string
  to?: string
}

export interface StateBarItem {
  state: string
  orders: number
  qty?: number
  revenue: number
  citiesCount: number
  percentage: number
}

export interface MonthlyChartPoint {
  monthKey: string
  month: string
  grossAmount: number
  receivedPayment: number
  pendingPayment: number
  lossAmount: number
  noOfOrders: number
  grossQty: number
}

function compactInr(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 10_000_000) return `₹${(value / 10_000_000).toFixed(2)}Cr`
  if (abs >= 100_000) return `₹${(value / 100_000).toFixed(abs >= 1_000_000 ? 1 : 2)}L`
  if (abs >= 1_000) return `₹${(value / 1_000).toFixed(abs >= 10_000 ? 0 : 1)}k`
  return `₹${Math.round(value)}`
}

function niceCeil(maxVal: number): number {
  if (maxVal <= 0) return 10
  const mag = Math.pow(10, Math.floor(Math.log10(maxVal)))
  const norm = maxVal / mag
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  return step * mag
}

export function SalesTrendChart({
  data,
  periodLabel,
  bucketUnit = 'day',
}: {
  data: TrendPoint[]
  periodLabel: string
  bucketUnit?: 'day' | '2h' | 'month'
}) {
  const [mode, setMode] = useState<'revenue' | 'orders' | 'qty'>('revenue')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const totalRevenue = data.reduce((s, p) => s + p.revenue, 0)
  const totalOrders = data.reduce((s, p) => s + p.orders, 0)
  const totalQty = data.reduce((s, p) => s + (p.qty ?? 0), 0)
  const totalPrepaid = data.reduce((s, p) => s + p.prepaidOrders, 0)
  const totalCod = data.reduce((s, p) => s + p.codOrders, 0)
  const avgBucketRev = data.length > 0 ? totalRevenue / data.length : 0

  const W = 680
  const H = 228
  const padL = 54
  const padR = 16
  const padT = 18
  const padB = 30
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const baseY = padT + plotH

  const valueOf = (p: TrendPoint) =>
    mode === 'revenue' ? p.revenue : mode === 'orders' ? p.orders : (p.qty ?? 0)

  const segmentsOf = (p: TrendPoint) => {
    const hasSplit =
      p.deliveredOrders !== undefined || p.openOrders !== undefined || p.excludedOrders !== undefined
    if (!hasSplit) {
      return { delivered: valueOf(p), open: 0, excluded: 0 }
    }
    if (mode === 'revenue') {
      return {
        delivered: p.deliveredRevenue ?? 0,
        open: p.openRevenue ?? 0,
        excluded: p.excludedRevenue ?? 0,
      }
    }
    if (mode === 'orders') {
      return {
        delivered: p.deliveredOrders ?? 0,
        open: p.openOrders ?? 0,
        excluded: p.excludedOrders ?? 0,
      }
    }
    return {
      delivered: p.deliveredQty ?? 0,
      open: p.openQty ?? 0,
      excluded: p.excludedQty ?? 0,
    }
  }

  const hasData = data.length > 0 && (totalRevenue > 0 || totalOrders > 0 || totalQty > 0)
  const rawMax = Math.max(0, ...data.map(valueOf))
  const yMax = niceCeil(rawMax * 1.12)
  const yTicks = [0, 0.25, 0.5, 0.75, 1]

  const barSlot = data.length > 0 ? plotW / data.length : plotW
  const barW = Math.max(8, Math.min(34, barSlot * 0.62))
  const barCenterX = (idx: number) => padL + barSlot * idx + barSlot / 2

  const maxLabels = 7
  const step = data.length > maxLabels ? Math.ceil(data.length / maxLabels) : 1
  const hovered = hoverIdx !== null ? data[hoverIdx] : null
  const activeX = hoverIdx !== null ? barCenterX(hoverIdx) : 0
  const activePct = (activeX / W) * 100

  return (
    <section className="dash-card dash-chart-card" aria-label="Sales, orders and unit quantity trend">
      <div className="dash-card-head dash-chart-head">
        <div>
          <h2 className="dash-card-title">Sales, orders &amp; quantity trend</h2>
          <p className="dash-card-subtitle">
            {mode === 'revenue' ? (
              <>
                <strong className="chart-inline-strong">{formatMoney(totalRevenue, 'INR')}</strong>
                {' '}in {periodLabel} · avg {compactInr(avgBucketRev)}/{bucketUnit}
              </>
            ) : mode === 'orders' ? (
              <>
                <strong className="chart-inline-strong">{totalOrders.toLocaleString('en-IN')}</strong>
                {' '}sale orders · {totalPrepaid.toLocaleString('en-IN')} prepaid · {totalCod.toLocaleString('en-IN')} COD
              </>
            ) : (
              <>
                <strong className="chart-inline-strong">{totalQty.toLocaleString('en-IN')}</strong>
                {' '}units sold in {periodLabel} across {totalOrders.toLocaleString('en-IN')} orders
              </>
            )}
          </p>
        </div>

        <div className="chart-seg" role="group" aria-label="Chart metric">
          <button
            type="button"
            aria-pressed={mode === 'revenue'}
            className={`chart-seg-btn ${mode === 'revenue' ? 'active' : ''}`}
            onClick={() => setMode('revenue')}
          >
            Revenue (₹)
          </button>
          <button
            type="button"
            aria-pressed={mode === 'orders'}
            className={`chart-seg-btn ${mode === 'orders' ? 'active' : ''}`}
            onClick={() => setMode('orders')}
          >
            Orders
          </button>
          <button
            type="button"
            aria-pressed={mode === 'qty'}
            className={`chart-seg-btn ${mode === 'qty' ? 'active' : ''}`}
            onClick={() => setMode('qty')}
          >
            Unit Qty
          </button>
        </div>
      </div>

      {!hasData ? (
        <div className="chart-empty">
          <span>No order trend recorded for this window yet.</span>
        </div>
      ) : (
        <div className="chart-canvas-wrap" onMouseLeave={() => setHoverIdx(null)}>
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="chart-svg"
            role="img"
            aria-label={`${mode === 'revenue' ? 'Revenue' : mode === 'orders' ? 'Orders' : 'Unit quantity'} trend chart for ${periodLabel}`}
          >
            {yTicks.map((t) => {
              const val = yMax * t
              const y = baseY - t * plotH
              return (
                <g key={t}>
                  <line
                    x1={padL}
                    x2={W - padR}
                    y1={y}
                    y2={y}
                    stroke="var(--chart-grid)"
                    strokeWidth="1"
                    strokeDasharray={t === 0 ? undefined : '3 3'}
                  />
                  <text
                    x={padL - 8}
                    y={y + 4}
                    textAnchor="end"
                    className="chart-axis-text"
                  >
                    {mode === 'revenue' ? compactInr(val) : Math.round(val)}
                  </text>
                </g>
              )
            })}

            {data.map((pt, i) => {
              const cx = barCenterX(i)
              const x = cx - barW / 2
              const seg = segmentsOf(pt)
              const delH = (seg.delivered / yMax) * plotH
              const openH = (seg.open / yMax) * plotH
              const exclH = (seg.excluded / yMax) * plotH
              const isActive = hoverIdx === i
              return (
                <g key={pt.date} opacity={hoverIdx === null || isActive ? 1 : 0.45}>
                  {seg.delivered > 0 && (
                    <rect
                      x={x}
                      y={baseY - delH}
                      width={barW}
                      height={Math.max(1.5, delH)}
                      rx={seg.open > 0 || seg.excluded > 0 ? 0 : 3}
                      fill="var(--chart-emerald)"
                    />
                  )}
                  {seg.open > 0 && (
                    <rect
                      x={x}
                      y={baseY - delH - openH}
                      width={barW}
                      height={Math.max(1.5, openH)}
                      rx={seg.excluded > 0 ? 0 : 3}
                      fill="var(--chart-indigo)"
                    />
                  )}
                  {seg.excluded > 0 && (
                    <rect
                      x={x}
                      y={baseY - delH - openH - exclH}
                      width={barW}
                      height={Math.max(1.5, exclH)}
                      rx={3}
                      fill="var(--chart-crimson)"
                    />
                  )}
                </g>
              )
            })}

            {data.map((pt, i) => {
              const show = i === 0 || i === data.length - 1 || i % step === 0
              if (!show) return null
              return (
                <text
                  key={`x-${pt.date}`}
                  x={barCenterX(i)}
                  y={H - 8}
                  textAnchor={i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle'}
                  className="chart-axis-text"
                >
                  {pt.label}
                </text>
              )
            })}

            {data.map((pt, i) => {
              const seg = segmentsOf(pt)
              const fmtVal = (v: number) =>
                mode === 'revenue' ? formatMoney(v, 'INR') : v.toLocaleString('en-IN')
              return (
                <rect
                  key={`hit-${pt.date}`}
                  x={Math.max(padL, barCenterX(i) - barSlot / 2)}
                  y={padT}
                  width={barSlot}
                  height={plotH}
                  fill="transparent"
                  tabIndex={0}
                  role="button"
                  style={{ cursor: 'pointer', outline: 'none' }}
                  aria-label={`${pt.label}: Gross ${formatMoney(pt.revenue, 'INR')}, ${pt.orders} orders, ${pt.qty ?? 0} units, Net delivered ${fmtVal(seg.delivered)}, Open ${fmtVal(seg.open)}, Cancel/RTO/Return ${fmtVal(seg.excluded)}`}
                  onMouseEnter={() => setHoverIdx(i)}
                  onFocus={() => setHoverIdx(i)}
                  onBlur={() => setHoverIdx((prev) => (prev === i ? null : prev))}
                  onClick={() => setHoverIdx((prev) => (prev === i ? null : i))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      setHoverIdx((prev) => (prev === i ? null : i))
                    } else if (e.key === 'Escape') {
                      setHoverIdx(null)
                    }
                  }}
                />
              )
            })}
          </svg>

          {hovered && (() => {
            const seg = segmentsOf(hovered)
            const fmtVal = (v: number) =>
              mode === 'revenue' ? formatMoney(v, 'INR') : v.toLocaleString('en-IN')
            return (
              <div
                className="chart-tooltip"
                style={{
                  left: activePct > 68 ? undefined : `${Math.max(6, activePct + 2)}%`,
                  right: activePct > 68 ? `${Math.max(4, 100 - activePct + 2)}%` : undefined,
                }}
              >
                <div className="chart-tooltip-title">{hovered.label}</div>
                <div className="chart-tooltip-row">
                  <span>Gross sales</span>
                  <strong>{formatMoney(hovered.revenue, 'INR')}</strong>
                </div>
                <div className="chart-tooltip-row">
                  <span>Orders · Qty</span>
                  <strong>{hovered.orders.toLocaleString('en-IN')} · {(hovered.qty ?? 0).toLocaleString('en-IN')} units</strong>
                </div>
                <div className="chart-tooltip-row">
                  <span>Net delivered</span>
                  <strong style={{ color: 'var(--tone-success-fg)' }}>{fmtVal(seg.delivered)}</strong>
                </div>
                <div className="chart-tooltip-row">
                  <span>Open / In-transit</span>
                  <strong style={{ color: 'var(--tone-info-fg)' }}>{fmtVal(seg.open)}</strong>
                </div>
                <div className="chart-tooltip-row">
                  <span>Cancel + RTO + Return</span>
                  <strong style={{ color: 'var(--tone-danger-fg)' }}>{fmtVal(seg.excluded)}</strong>
                </div>
                <div className="chart-tooltip-split">
                  <span><i style={{ background: 'var(--chart-indigo)' }} />{hovered.prepaidOrders} Prepaid</span>
                  <span><i style={{ background: 'var(--chart-amber)' }} />{hovered.codOrders} COD</span>
                </div>
              </div>
            )
          })()}

          <div className="chart-bottom-legend">
            <span><i style={{ background: 'var(--chart-emerald)' }} />Net delivered</span>
            <span><i style={{ background: 'var(--chart-indigo)' }} />Open / In-transit</span>
            <span><i style={{ background: 'var(--chart-crimson)' }} />Cancel + RTO + Return</span>
          </div>

          <table className="sr-only">
            <caption>Sales trend data ({periodLabel})</caption>
            <thead>
              <tr>
                <th>Bucket</th>
                <th>Gross sales</th>
                <th>Orders</th>
                <th>Unit qty</th>
                <th>Net delivered</th>
                <th>Open / In-transit</th>
                <th>Cancel + RTO + Return</th>
              </tr>
            </thead>
            <tbody>
              {data.map((pt) => {
                const seg = segmentsOf(pt)
                return (
                  <tr key={`sr-${pt.date}`}>
                    <td>{pt.label}</td>
                    <td>{formatMoney(pt.revenue, 'INR')}</td>
                    <td>{pt.orders}</td>
                    <td>{pt.qty ?? 0}</td>
                    <td>{mode === 'revenue' ? formatMoney(seg.delivered, 'INR') : seg.delivered}</td>
                    <td>{mode === 'revenue' ? formatMoney(seg.open, 'INR') : seg.open}</td>
                    <td>{mode === 'revenue' ? formatMoney(seg.excluded, 'INR') : seg.excluded}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

export function MonthlyFinancialBarChart({ data }: { data: MonthlyChartPoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  if (!data.length) {
    return (
      <div className="chart-empty chart-empty-compact">
        <span>No monthly financial data for the selected filter.</span>
      </div>
    )
  }

  const W = 760
  const H = 236
  const padL = 56
  const padR = 16
  const padT = 18
  const padB = 34
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const baseY = padT + plotH

  const rawMax = Math.max(
    0,
    ...data.flatMap((d) => [d.grossAmount, d.receivedPayment, d.pendingPayment, d.lossAmount])
  )
  const yMax = niceCeil(rawMax * 1.12)
  const yTicks = [0, 0.25, 0.5, 0.75, 1]

  const slotW = plotW / data.length
  const groupW = Math.min(64, slotW * 0.74)
  const barW = Math.max(4, (groupW - 6) / 4)
  const slotCenterX = (idx: number) => padL + slotW * idx + slotW / 2
  const hOf = (v: number) => (Math.max(0, v) / yMax) * plotH
  const hovered = hoverIdx !== null ? data[hoverIdx] : null
  const activePct = hoverIdx !== null ? (slotCenterX(hoverIdx) / W) * 100 : 0

  const shortMonth = (monthKey: string, label: string) => {
    const parts = label.split(' ')
    if (parts.length === 2) return `${parts[0].slice(0, 3)} ${parts[1].slice(2)}`
    return monthKey
  }

  return (
    <div className="chart-canvas-wrap" onMouseLeave={() => setHoverIdx(null)}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="chart-svg"
        role="img"
        aria-label="Monthly Gross Sales, Bank Received, Pending Payment, and Cancel/RTO/Return comparison chart"
      >
        {yTicks.map((t) => {
          const val = yMax * t
          const y = baseY - t * plotH
          return (
            <g key={t}>
              <line
                x1={padL}
                x2={W - padR}
                y1={y}
                y2={y}
                stroke="var(--chart-grid)"
                strokeWidth="1"
                strokeDasharray={t === 0 ? undefined : '3 3'}
              />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                {compactInr(val)}
              </text>
            </g>
          )
        })}

        {data.map((pt, i) => {
          const cx = slotCenterX(i)
          const gx = cx - groupW / 2
          const isActive = hoverIdx === i
          const bars = [
            { key: 'gross', val: pt.grossAmount, color: 'var(--chart-indigo)' },
            { key: 'received', val: pt.receivedPayment, color: 'var(--chart-emerald)' },
            { key: 'pending', val: pt.pendingPayment, color: 'var(--chart-amber)' },
            { key: 'loss', val: pt.lossAmount, color: 'var(--chart-crimson)' },
          ]
          return (
            <g key={pt.monthKey} opacity={hoverIdx === null || isActive ? 1 : 0.45}>
              {bars.map((b, bi) => {
                const bh = hOf(b.val)
                return b.val > 0 ? (
                  <rect
                    key={b.key}
                    x={gx + bi * (barW + 2)}
                    y={baseY - bh}
                    width={barW}
                    height={Math.max(1.5, bh)}
                    rx={2}
                    fill={b.color}
                  />
                ) : null
              })}
              <text x={cx} y={H - 10} textAnchor="middle" className="chart-axis-text">
                {shortMonth(pt.monthKey, pt.month)}
              </text>
              <rect
                x={padL + i * slotW}
                y={padT}
                width={slotW}
                height={plotH}
                fill="transparent"
                tabIndex={0}
                role="button"
                style={{ cursor: 'pointer', outline: 'none' }}
                aria-label={`${pt.month}: ${pt.noOfOrders} orders, ${pt.grossQty} units, Gross ${formatMoney(pt.grossAmount, 'INR')}, Bank received ${formatMoney(pt.receivedPayment, 'INR')}, Pending ${formatMoney(pt.pendingPayment, 'INR')}, Cancel/RTO/Return ${formatMoney(pt.lossAmount, 'INR')}`}
                onMouseEnter={() => setHoverIdx(i)}
                onFocus={() => setHoverIdx(i)}
                onBlur={() => setHoverIdx((prev) => (prev === i ? null : prev))}
                onClick={() => setHoverIdx((prev) => (prev === i ? null : i))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setHoverIdx((prev) => (prev === i ? null : i))
                  } else if (e.key === 'Escape') {
                    setHoverIdx(null)
                  }
                }}
              />
            </g>
          )
        })}
      </svg>

      {hovered && (
        <div
          className="chart-tooltip"
          style={{
            left: activePct > 68 ? undefined : `${Math.max(6, activePct + 2)}%`,
            right: activePct > 68 ? `${Math.max(4, 100 - activePct + 2)}%` : undefined,
          }}
        >
          <div className="chart-tooltip-title">
            {hovered.month} · {hovered.noOfOrders.toLocaleString('en-IN')} orders ({hovered.grossQty.toLocaleString('en-IN')} qty)
          </div>
          <div className="chart-tooltip-row">
            <span>Gross sales</span>
            <strong>{formatMoney(hovered.grossAmount, 'INR')}</strong>
          </div>
          <div className="chart-tooltip-row">
            <span>Bank received (UTR)</span>
            <strong style={{ color: 'var(--tone-success-fg)' }}>{formatMoney(hovered.receivedPayment, 'INR')}</strong>
          </div>
          <div className="chart-tooltip-row">
            <span>Pending payment</span>
            <strong style={{ color: 'var(--tone-warning-fg)' }}>{formatMoney(hovered.pendingPayment, 'INR')}</strong>
          </div>
          <div className="chart-tooltip-row">
            <span>Cancel + RTO + Return</span>
            <strong style={{ color: 'var(--tone-danger-fg)' }}>{formatMoney(hovered.lossAmount, 'INR')}</strong>
          </div>
        </div>
      )}

      <div className="chart-bottom-legend">
        <span><i style={{ background: 'var(--chart-indigo)' }} />Gross sales (₹)</span>
        <span><i style={{ background: 'var(--chart-emerald)' }} />Bank received (₹)</span>
        <span><i style={{ background: 'var(--chart-amber)' }} />Pending payment (₹)</span>
        <span><i style={{ background: 'var(--chart-crimson)' }} />Cancel + RTO + Return (₹)</span>
      </div>

      <table className="sr-only">
        <caption>Monthly financial breakdown</caption>
        <thead>
          <tr>
            <th>Month</th>
            <th>Orders</th>
            <th>Qty</th>
            <th>Gross sales</th>
            <th>Bank received</th>
            <th>Pending payment</th>
            <th>Cancel + RTO + Return</th>
          </tr>
        </thead>
        <tbody>
          {data.map((pt) => (
            <tr key={`sr-${pt.monthKey}`}>
              <td>{pt.month}</td>
              <td>{pt.noOfOrders}</td>
              <td>{pt.grossQty}</td>
              <td>{formatMoney(pt.grossAmount, 'INR')}</td>
              <td>{formatMoney(pt.receivedPayment, 'INR')}</td>
              <td>{formatMoney(pt.pendingPayment, 'INR')}</td>
              <td>{formatMoney(pt.lossAmount, 'INR')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function DonutChartCard({
  title,
  subtitle,
  slices,
  centerValue,
  centerLabel,
  action,
  footer,
}: {
  title: string
  subtitle: string
  slices: DonutSlice[]
  centerValue: string
  centerLabel: string
  action?: React.ReactNode
  footer?: React.ReactNode
}) {
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const total = slices.reduce((sum, s) => sum + Math.max(0, s.value), 0)
  const positive = slices.filter((s) => s.value > 0)

  const size = 148
  const stroke = 20
  const r = (size - stroke) / 2
  const circumference = 2 * Math.PI * r
  const activeSlice = activeKey ? slices.find((s) => s.key === activeKey) ?? null : null
  const activePct = activeSlice && total > 0 ? ((activeSlice.value / total) * 100).toFixed(1) : null

  let offset = 0
  const arcs = positive.map((slice) => {
    const frac = slice.value / total
    const len = frac * circumference
    const arc = {
      ...slice,
      dashArray: `${Math.max(1.5, len - (positive.length > 1 ? 2 : 0))} ${circumference}`,
      dashOffset: -offset,
    }
    offset += len
    return arc
  })

  return (
    <section className="dash-card dash-donut-card" aria-label={title}>
      <div className="dash-card-head">
        <div>
          <h2 className="dash-card-title">{title}</h2>
          <p className="dash-card-subtitle">{subtitle}</p>
        </div>
        {action}
      </div>

      <div className="donut-layout">
        <div className="donut-svg-wrap" onMouseLeave={() => setActiveKey(null)}>
          <svg
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            role="img"
            aria-label={`${title} distribution chart`}
          >
            <circle
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke="var(--chart-track)"
              strokeWidth={stroke}
            />
            <g transform={`rotate(-90 ${size / 2} ${size / 2})`}>
              {arcs.map((arc) => {
                const isActive = activeKey === arc.key
                return (
                  <circle
                    key={arc.key}
                    cx={size / 2}
                    cy={size / 2}
                    r={r}
                    fill="none"
                    stroke={arc.color}
                    strokeWidth={isActive ? stroke + 4 : stroke}
                    strokeDasharray={arc.dashArray}
                    strokeDashoffset={arc.dashOffset}
                    opacity={activeKey === null || isActive ? 1 : 0.35}
                    className="donut-arc"
                    onMouseEnter={() => setActiveKey(arc.key)}
                  />
                )
              })}
            </g>
          </svg>
          <div className="donut-center">
            <span className="donut-center-val">
              {activeSlice ? activeSlice.displayValue : centerValue}
            </span>
            <span className="donut-center-lbl">
              {activeSlice ? `${activeSlice.label} (${activePct}%)` : centerLabel}
            </span>
          </div>
        </div>

        <ul className="donut-legend" onMouseLeave={() => setActiveKey(null)}>
          {slices.map((s) => {
            const pct = total > 0 ? ((s.value / total) * 100).toFixed(1) : '0.0'
            const isDim = activeKey !== null && activeKey !== s.key
            const content = (
              <>
                <span className="donut-swatch" style={{ background: s.color }} aria-hidden="true" />
                <span className="donut-leg-main">
                  <span className="donut-leg-label">{s.label}</span>
                  {s.sublabel && <span className="donut-leg-sub">{s.sublabel}</span>}
                </span>
                <span className="donut-leg-vals">
                  <strong>{s.displayValue}</strong>
                  <span>{pct}%</span>
                </span>
              </>
            )
            return (
              <li
                key={s.key}
                className={`donut-leg-item ${isDim ? 'is-dim' : ''} ${activeKey === s.key ? 'is-active' : ''}`}
                onMouseEnter={() => setActiveKey(s.key)}
                onFocus={() => setActiveKey(s.key)}
                onBlur={() => setActiveKey(null)}
              >
                {s.to ? (
                  <Link to={s.to} className="donut-leg-link">{content}</Link>
                ) : (
                  <button
                    type="button"
                    className="donut-leg-link"
                    style={{ width: '100%', background: 'none', border: 0, textAlign: 'left', cursor: 'pointer' }}
                    onClick={() => setActiveKey((prev) => (prev === s.key ? null : s.key))}
                  >
                    {content}
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      </div>

      {footer && <div className="donut-footer">{footer}</div>}
    </section>
  )
}

export function TopStatesBarCard({
  items,
  originLabel,
}: {
  items: StateBarItem[]
  originLabel: string
}) {
  const maxOrders = Math.max(1, ...items.map((i) => i.orders))
  return (
    <section className="dash-card dash-donut-card" aria-label="Top shipping destinations">
      <div className="dash-card-head">
        <div>
          <h2 className="dash-card-title">Top states</h2>
          <p className="dash-card-subtitle">{originLabel}</p>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="chart-empty chart-empty-compact">
          <span>No destination data for this period.</span>
        </div>
      ) : (
        <div className="state-bars-list">
          {items.map((item, idx) => (
            <div key={item.state} className="state-bar-row">
              <div className="state-bar-top">
                <span className="state-bar-name">
                  <span className="state-bar-rank">{idx + 1}</span>
                  <span>{item.state}</span>
                  <span className="state-bar-cities">{item.citiesCount} cities</span>
                </span>
                <span className="state-bar-metric">
                  <strong>
                    {item.orders.toLocaleString('en-IN')}
                    {item.qty != null ? ` (${item.qty.toLocaleString('en-IN')} qty)` : ''}
                  </strong>
                  <span>{formatMoney(item.revenue, 'INR')} · {item.percentage.toFixed(0)}%</span>
                </span>
              </div>
              <div className="state-bar-track" aria-hidden="true">
                <div
                  className="state-bar-fill"
                  style={{ width: `${Math.max(4, Math.round((item.orders / maxOrders) * 100))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
