import { useState } from 'react'
import { Link } from 'react-router-dom'
import { formatMoney } from '../shared/lib'
import './SaleorOverviewCharts.css'

export interface TrendPoint {
  date: string
  label: string
  orders: number
  revenue: number
  codOrders: number
  prepaidOrders: number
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
  revenue: number
  citiesCount: number
  percentage: number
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

function smoothLinePath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return ''
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[Math.max(0, i - 1)]
    const p1 = points[i]
    const p2 = points[i + 1]
    const p3 = points[Math.min(points.length - 1, i + 2)]
    const cp1x = p1.x + (p2.x - p0.x) / 6
    const cp1y = p1.y + (p2.y - p0.y) / 6
    const cp2x = p2.x - (p3.x - p1.x) / 6
    const cp2y = p2.y - (p3.y - p1.y) / 6
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`
  }
  return d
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
  const [mode, setMode] = useState<'revenue' | 'orders'>('revenue')
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  const totalRevenue = data.reduce((s, p) => s + p.revenue, 0)
  const totalOrders = data.reduce((s, p) => s + p.orders, 0)
  const totalPrepaid = data.reduce((s, p) => s + p.prepaidOrders, 0)
  const totalCod = data.reduce((s, p) => s + p.codOrders, 0)
  const avgBucketRev = data.length > 0 ? totalRevenue / data.length : 0

  const W = 680
  const H = 228
  const padL = 52
  const padR = 16
  const padT = 18
  const padB = 30
  const plotW = W - padL - padR
  const plotH = H - padT - padB
  const baseY = padT + plotH

  const hasData = data.length > 0 && (totalRevenue > 0 || totalOrders > 0)
  const rawMax = Math.max(0, ...data.map((p) => (mode === 'revenue' ? p.revenue : p.orders)))
  const yMax = niceCeil(rawMax * 1.12)
  const yTicks = [0, 0.25, 0.5, 0.75, 1]

  const xOf = (idx: number) =>
    data.length <= 1 ? padL + plotW / 2 : padL + (idx / (data.length - 1)) * plotW
  const barSlot = data.length > 0 ? plotW / data.length : plotW
  const barW = Math.max(6, Math.min(26, barSlot * 0.62))
  const barCenterX = (idx: number) => padL + barSlot * idx + barSlot / 2
  const yOf = (val: number) => baseY - (val / yMax) * plotH

  const linePts = data.map((p, i) => ({ x: xOf(i), y: yOf(p.revenue) }))
  const lineD = smoothLinePath(linePts)
  const areaD =
    linePts.length > 1
      ? `${lineD} L ${linePts[linePts.length - 1].x.toFixed(1)} ${baseY} L ${linePts[0].x.toFixed(1)} ${baseY} Z`
      : ''

  // Keep X labels sparse so 30-day charts stay crisp
  const maxLabels = 7
  const step = data.length > maxLabels ? Math.ceil(data.length / maxLabels) : 1
  const hovered = hoverIdx !== null ? data[hoverIdx] : null
  const activeX = hoverIdx !== null ? (mode === 'revenue' ? xOf(hoverIdx) : barCenterX(hoverIdx)) : 0
  const activePct = (activeX / W) * 100

  return (
    <section className="dash-card dash-chart-card" aria-label="Sales and orders trend">
      <div className="dash-card-head dash-chart-head">
        <div>
          <h2 className="dash-card-title">Sales & orders trend</h2>
          <p className="dash-card-subtitle">
            {mode === 'revenue' ? (
              <>
                <strong className="chart-inline-strong">{formatMoney(totalRevenue, 'INR')}</strong>
                {' '}in {periodLabel} · avg {compactInr(avgBucketRev)}/{bucketUnit}
              </>
            ) : (
              <>
                <strong className="chart-inline-strong">{totalOrders.toLocaleString('en-IN')}</strong>
                {' '}orders · {totalPrepaid.toLocaleString('en-IN')} prepaid · {totalCod.toLocaleString('en-IN')} COD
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
            aria-label={`${mode === 'revenue' ? 'Revenue' : 'Orders'} trend chart for ${periodLabel}`}
          >
            <defs>
              <linearGradient id="youthnicRevArea" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--chart-indigo)" stopOpacity="0.22" />
                <stop offset="100%" stopColor="var(--chart-indigo)" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {/* Horizontal gridlines + Y labels */}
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

            {mode === 'revenue' ? (
              <>
                {areaD && <path d={areaD} fill="url(#youthnicRevArea)" />}
                <path
                  d={lineD}
                  fill="none"
                  stroke="var(--chart-indigo)"
                  strokeWidth="2.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {hoverIdx !== null && (
                  <line
                    x1={activeX}
                    x2={activeX}
                    y1={padT}
                    y2={baseY}
                    stroke="var(--border-strong)"
                    strokeWidth="1"
                    strokeDasharray="3 3"
                  />
                )}
                {linePts.map((pt, i) => {
                  const isActive = hoverIdx === i
                  return isActive || data.length <= 12 ? (
                    <circle
                      key={data[i].date}
                      cx={pt.x}
                      cy={pt.y}
                      r={isActive ? 5 : 2.5}
                      fill="var(--panel)"
                      stroke="var(--chart-indigo)"
                      strokeWidth={isActive ? 2.5 : 1.75}
                    />
                  ) : null
                })}
              </>
            ) : (
              data.map((pt, i) => {
                const cx = barCenterX(i)
                const x = cx - barW / 2
                const prepaidH = (pt.prepaidOrders / yMax) * plotH
                const codH = (pt.codOrders / yMax) * plotH
                const isActive = hoverIdx === i
                return (
                  <g key={pt.date} opacity={hoverIdx === null || isActive ? 1 : 0.45}>
                    {pt.codOrders > 0 && (
                      <rect
                        x={x}
                        y={baseY - codH}
                        width={barW}
                        height={Math.max(1, codH)}
                        rx={pt.prepaidOrders > 0 ? 0 : 3}
                        fill="var(--chart-amber)"
                      />
                    )}
                    {pt.prepaidOrders > 0 && (
                      <rect
                        x={x}
                        y={baseY - codH - prepaidH}
                        width={barW}
                        height={Math.max(1, prepaidH)}
                        rx={3}
                        fill="var(--chart-indigo)"
                      />
                    )}
                  </g>
                )
              })
            )}

            {/* X-axis labels */}
            {data.map((pt, i) => {
              const show = i === 0 || i === data.length - 1 || i % step === 0
              if (!show) return null
              const x = mode === 'revenue' ? xOf(i) : barCenterX(i)
              return (
                <text
                  key={`x-${pt.date}`}
                  x={x}
                  y={H - 8}
                  textAnchor={i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle'}
                  className="chart-axis-text"
                >
                  {pt.label}
                </text>
              )
            })}

            {/* Pointer-only hover hit zones (kept non-focusable inside role="img") */}
            {data.map((pt, i) => {
              const x = mode === 'revenue' ? xOf(i) - barSlot / 2 : barCenterX(i) - barSlot / 2
              return (
                <rect
                  key={`hit-${pt.date}`}
                  x={Math.max(padL, x)}
                  y={padT}
                  width={barSlot}
                  height={plotH}
                  fill="transparent"
                  onMouseEnter={() => setHoverIdx(i)}
                />
              )
            })}
          </svg>

          {hovered && (
            <div
              className="chart-tooltip"
              style={{
                left: activePct > 70 ? undefined : `${Math.max(6, activePct + 2)}%`,
                right: activePct > 70 ? `${Math.max(4, 100 - activePct + 2)}%` : undefined,
              }}
            >
              <div className="chart-tooltip-title">{hovered.label}</div>
              <div className="chart-tooltip-row">
                <span>Revenue</span>
                <strong>{formatMoney(hovered.revenue, 'INR')}</strong>
              </div>
              <div className="chart-tooltip-row">
                <span>Orders</span>
                <strong>{hovered.orders.toLocaleString('en-IN')}</strong>
              </div>
              <div className="chart-tooltip-split">
                <span><i style={{ background: 'var(--chart-indigo)' }} />{hovered.prepaidOrders} Prepaid</span>
                <span><i style={{ background: 'var(--chart-amber)' }} />{hovered.codOrders} COD</span>
              </div>
            </div>
          )}

          {mode === 'orders' && (
            <div className="chart-bottom-legend">
              <span><i style={{ background: 'var(--chart-indigo)' }} />Prepaid</span>
              <span><i style={{ background: 'var(--chart-amber)' }} />COD</span>
            </div>
          )}
        </div>
      )}
    </section>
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
                  <strong>{item.orders.toLocaleString('en-IN')}</strong>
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
