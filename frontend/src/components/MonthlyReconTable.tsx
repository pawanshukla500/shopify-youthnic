import { Fragment, useMemo, useState } from 'react'
import type { MonthlyReportItem } from '../shared/types'
import { downloadSafeCsv, formatMoney } from '../shared/lib'
import { buildMonthlyReconCsvData, computeMonthlyReconTotals } from '../shared/monthly-recon'
import { Icon } from './UI'
import './MonthlyReconTable.css'

type SecondaryMode = 'qty' | 'pct' | 'both'
type PrecisionMode = 'rounded' | 'exact'
type SortOrder = 'desc' | 'asc'

const fmtInt = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-IN')

const pctOf = (part: number, whole: number): number =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0

function formatInr(amount: number | null | undefined, precision: PrecisionMode): string {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return '—'
  const val = Number(amount)
  if (precision === 'exact') {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(val)
  }
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(Math.round(val))
}

function formatExactInr(amount: number | null | undefined): string {
  return formatInr(amount ?? 0, 'exact')
}

function shortMonthLabel(fullMonth: string, monthKey: string): string {
  const parts = fullMonth.trim().split(/\s+/)
  if (parts.length === 2 && parts[0].length > 3) {
    return `${parts[0].slice(0, 3)} ${parts[1]}`
  }
  return fullMonth || monthKey
}

function formatSecondaryCell(
  count: number,
  qty: number,
  totalOrders: number,
  mode: SecondaryMode
): string {
  const pct = `${pctOf(count, totalOrders).toFixed(1)}%`
  const q = `${fmtInt(qty)} qty`
  if (mode === 'qty') return q
  if (mode === 'pct') return pct
  return `${q} · ${pct}`
}

export function MonthlyReconTable({
  rows,
  todayStr,
  onExportSuccess,
}: {
  rows: MonthlyReportItem[]
  todayStr: string
  onExportSuccess?: () => void
}) {
  const [secondaryMode, setSecondaryMode] = useState<SecondaryMode>('qty')
  const [precision, setPrecision] = useState<PrecisionMode>('rounded')
  const [sortOrder, setSortOrder] = useState<SortOrder>('desc')
  const [expandedMonths, setExpandedMonths] = useState<Record<string, boolean>>({})

  const totals = useMemo(() => computeMonthlyReconTotals(rows), [rows])

  const sortedRows = useMemo(() => {
    const copy = [...rows]
    copy.sort((a, b) =>
      sortOrder === 'desc'
        ? b.monthKey.localeCompare(a.monthKey)
        : a.monthKey.localeCompare(b.monthKey)
    )
    return copy
  }, [rows, sortOrder])

  const allExpanded = useMemo(
    () => sortedRows.length > 0 && sortedRows.every((r) => Boolean(expandedMonths[r.monthKey])),
    [sortedRows, expandedMonths]
  )

  const toggleRow = (monthKey: string) => {
    setExpandedMonths((prev) => ({ ...prev, [monthKey]: !prev[monthKey] }))
  }

  const toggleAllRows = () => {
    if (allExpanded) {
      setExpandedMonths({})
    } else {
      const next: Record<string, boolean> = {}
      for (const r of sortedRows) next[r.monthKey] = true
      setExpandedMonths(next)
    }
  }

  const handleExportCsv = () => {
    if (!sortedRows.length) return
    const { headers, csvRows } = buildMonthlyReconCsvData(sortedRows)
    downloadSafeCsv(`youthnic_monthly_financial_report_${todayStr}.csv`, headers, csvRows)
    onExportSuccess?.()
  }

  const ordersExactMatch = totals ? totals.reconciledOrders === totals.noOfOrders && totals.reconciledQty === totals.grossQty : true
  const lostCount = totals ? totals.cancelledCount + totals.rtoCount + totals.customerReturnCount : 0
  const deliveredRate = totals ? pctOf(totals.deliveredCount, totals.noOfOrders) : 0
  const lostRate = totals ? pctOf(lostCount, totals.noOfOrders) : 0
  const freightPctOfNet = totals ? pctOf(totals.actualFreight, totals.deliveredAmount) : 0
  const discountPct = totals && totals.grossAmount + totals.discounts > 0
    ? pctOf(totals.discounts, totals.grossAmount + totals.discounts)
    : 0
  const hasAnyUnrefundedLost = (totals?.unrefundedOnLostAmount ?? 0) > 0

  return (
    <section className="mrecon-card" aria-label="Monthly Financial and Status Reconciliation">
      {/* Header bar */}
      <div className="mrecon-header">
        <div className="mrecon-title-group">
          <h2 className="mrecon-title">Monthly Financial &amp; Status Reconciliation</h2>
          {totals && (
            <div className="mrecon-pills">
              <span className={`mrecon-pill ${ordersExactMatch ? 'mrecon-pill--ok' : 'mrecon-pill--warn'}`}>
                {ordersExactMatch ? '✓' : '⚠'} {fmtInt(totals.reconciledOrders)} / {fmtInt(totals.noOfOrders)} orders · {fmtInt(totals.reconciledQty)} / {fmtInt(totals.grossQty)} qty matched
              </span>
              <span className="mrecon-pill mrecon-pill--info">
                {totals.actualFreightCoveragePct}% actual freight
              </span>
              {hasAnyUnrefundedLost && (
                <span
                  className="mrecon-pill mrecon-pill--warn"
                  title="Bank-verified receipts on Cancelled, RTO, or Customer Return orders not yet offset by a processed refund. Isolated from collectible receipts."
                >
                  ⚠ {formatMoney(totals.unrefundedOnLostAmount, 'INR')} unrefunded on lost
                </span>
              )}
            </div>
          )}
        </div>

        <div className="mrecon-controls">
          <div className="mrecon-seg" role="group" aria-label="Secondary row metric">
            {([
              ['qty', 'Qty'],
              ['pct', '%'],
              ['both', 'Qty · %'],
            ] as Array<[SecondaryMode, string]>).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className="mrecon-seg-btn"
                aria-pressed={secondaryMode === mode}
                onClick={() => setSecondaryMode(mode)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="mrecon-seg" role="group" aria-label="Rupee precision">
            <button
              type="button"
              className="mrecon-seg-btn"
              aria-pressed={precision === 'rounded'}
              onClick={() => setPrecision('rounded')}
            >
              ₹ Rounded
            </button>
            <button
              type="button"
              className="mrecon-seg-btn"
              aria-pressed={precision === 'exact'}
              onClick={() => setPrecision('exact')}
            >
              Exact .00
            </button>
          </div>

          <button
            type="button"
            className="mrecon-ctrl-btn"
            aria-label={sortOrder === 'desc' ? 'Sorted newest first. Switch to oldest first' : 'Sorted oldest first. Switch to newest first'}
            onClick={() => setSortOrder((prev) => (prev === 'desc' ? 'asc' : 'desc'))}
          >
            {sortOrder === 'desc' ? '↓ Newest first' : '↑ Oldest first'}
          </button>

          <button
            type="button"
            className="mrecon-ctrl-btn"
            disabled={!sortedRows.length}
            aria-expanded={allExpanded}
            onClick={toggleAllRows}
          >
            {allExpanded ? '▾ Collapse details' : '▸ Expand details'}
          </button>

          <button
            type="button"
            className="mrecon-ctrl-btn mrecon-ctrl-btn--primary"
            disabled={!sortedRows.length}
            onClick={handleExportCsv}
          >
            <Icon name="download" size={13} />
            <span>CSV</span>
          </button>
        </div>
      </div>

      {/* 6-metric top summary strip */}
      {totals && (
        <div className="mrecon-strip">
          <div className="mrecon-stat">
            <span className="mrecon-stat-label">Total Sale Orders</span>
            <span className="mrecon-stat-val">{fmtInt(totals.noOfOrders)}</span>
            <span className="mrecon-stat-sub">
              <strong>{fmtInt(totals.grossQty)}</strong> qty · Excl. {fmtInt(totals.exchangeCount)} exch.
            </span>
          </div>

          <div className="mrecon-stat">
            <span className="mrecon-stat-label">Delivered Rate</span>
            <span className="mrecon-stat-val mrecon-stat-val--green">{deliveredRate.toFixed(1)}%</span>
            <span className="mrecon-stat-sub">
              {fmtInt(totals.deliveredCount)} deliv · {fmtInt(totals.openCount)} open
            </span>
          </div>

          <div className="mrecon-stat">
            <span className="mrecon-stat-label">Lost (Cancel · RTO · Ret)</span>
            <span className={`mrecon-stat-val ${lostRate >= 20 ? 'mrecon-stat-val--red' : ''}`}>
              {lostRate.toFixed(1)}%
            </span>
            <span className="mrecon-stat-sub">
              {fmtInt(totals.cancelledCount)} C · {fmtInt(totals.rtoCount)} RTO · {fmtInt(totals.customerReturnCount)} Ret
            </span>
          </div>

          <div className="mrecon-stat">
            <span className="mrecon-stat-label">Net Delivered Revenue</span>
            <span className="mrecon-stat-val">{formatInr(totals.deliveredAmount, precision)}</span>
            <span className="mrecon-stat-sub">
              Disc. {formatInr(totals.discounts, precision)} ({discountPct.toFixed(1)}%)
            </span>
          </div>

          <div className="mrecon-stat">
            <span className="mrecon-stat-label">Freight (Actual)</span>
            <span className="mrecon-stat-val">{formatInr(totals.actualFreight, precision)}</span>
            <span className="mrecon-stat-sub">
              {freightPctOfNet.toFixed(1)}% of Net Deliv. · {totals.actualFreightCoveragePct}% actual
            </span>
          </div>

          <div className="mrecon-stat">
            <span className="mrecon-stat-label">Bank Received / Pending</span>
            <span className="mrecon-stat-val mrecon-stat-val--green">
              {formatInr(totals.receivedPayment, precision)}
            </span>
            <span className="mrecon-stat-sub">
              <strong style={{ color: 'var(--tone-warning-fg)' }}>
                Pending {formatInr(totals.pendingPayment, precision)}
              </strong>
              {hasAnyUnrefundedLost ? ` · ${formatInr(totals.unrefundedOnLostAmount, precision)} lost` : ''}
            </span>
          </div>
        </div>
      )}

      {/* Grouped-header table */}
      <div
        className="mrecon-tbl-wrap"
        tabIndex={0}
        role="region"
        aria-label="Monthly reconciliation table"
      >
        <table className="mrecon-table">
          <thead>
            <tr className="mrecon-group-row">
              <th rowSpan={2} scope="col" className="mrecon-th-left mrecon-sticky-col">Month (IST)</th>
              <th colSpan={2} scope="colgroup" className="mrecon-group-end">Total Sales</th>
              <th colSpan={5} scope="colgroup" className="mrecon-group-end">Order Lifecycle (Exact Partition)</th>
              <th colSpan={1} scope="colgroup" className="mrecon-group-end">Excl.</th>
              <th colSpan={2} scope="colgroup" className="mrecon-group-end">Revenue (₹)</th>
              <th rowSpan={2} scope="col" className="mrecon-group-end">Freight (Actual)</th>
              <th colSpan={2} scope="colgroup">Bank Payments (UTR)</th>
            </tr>
            <tr className="mrecon-col-row">
              <th scope="col">Orders</th>
              <th scope="col" className="mrecon-group-end">Pre / COD</th>
              <th scope="col">Delivered</th>
              <th scope="col">Open</th>
              <th scope="col">Cancel</th>
              <th scope="col">RTO</th>
              <th scope="col" className="mrecon-group-end">Return</th>
              <th scope="col" className="mrecon-group-end">Exch.</th>
              <th scope="col">Gross</th>
              <th scope="col" className="mrecon-col-net mrecon-group-end">Net Deliv.</th>
              <th scope="col" className="mrecon-col-rec" style={{ color: 'var(--tone-success-fg)' }}>Received</th>
              <th scope="col" className="mrecon-col-pend" style={{ color: 'var(--tone-warning-fg)' }}>Pending</th>
            </tr>
          </thead>

          <tbody>
            {!sortedRows.length && (
              <tr>
                <td colSpan={14} className="mrecon-empty">
                  No monthly reconciliation rows match this date filter.
                </td>
              </tr>
            )}

            {sortedRows.map((row) => {
              const isExpanded = Boolean(expandedMonths[row.monthKey])
              const drawerId = `mrecon-drawer-${row.monthKey}`
              const codCount = row.codCount ?? (row.noOfOrders - row.prepaidCount)
              const deliveredCount = row.deliveredCount ?? 0
              const deliveredQty = row.deliveredQty ?? 0
              const deliveredAmt = row.deliveredAmount ?? 0
              const openCount = row.openCount ?? 0
              const openQty = row.openQty ?? 0
              const openAmt = row.openAmount ?? 0
              const cancelCount = row.cancelledCount ?? 0
              const cancelQty = row.cancelQty ?? row.cancelledQty ?? 0
              const cancelAmt = row.cancelAmount ?? row.cancelledAmount ?? 0
              const rtoCount = row.rtoCount ?? 0
              const rtoQty = row.rtoQty ?? 0
              const rtoAmt = row.rtoAmount ?? 0
              const retCount = row.customerReturnCount ?? 0
              const retQty = row.customerReturnQty ?? 0
              const retAmt = row.customerReturnAmount ?? 0
              const exCount = row.exchangeCount ?? 0
              const exQty = row.exchangeQty ?? 0
              const discounts = row.discountAmount ?? row.discounts ?? 0
              const fwdF = row.forwardFreight ?? row.shippingCostF ?? 0
              const rtoF = row.rtoFreight ?? 0
              const retF = row.returnFreight ?? Math.max(0, (row.shippingCostR ?? 0) - rtoF)
              const totF = row.actualFreight ?? Math.round((fwdF + rtoF + retF) * 100) / 100
              const freightCovPct = row.actualFreightCoveragePct ?? (totF > 0 ? 100 : 0)
              const collectible = row.collectibleAmount ?? row.expectedCollectible ?? Math.round((deliveredAmt + openAmt) * 100) / 100
              const refundsOnColl = row.refundsOnCollectible ?? 0
              const gwFees = row.gatewayFeesDeducted ?? 0
              const pendingDel = row.pendingOnDelivered ?? row.pendingDeliveredUnremitted ?? 0
              const pendingOpen = row.pendingOnOpen ?? row.pendingOpenInTransit ?? 0
              const pending = row.pendingPayment ?? Math.round((pendingDel + pendingOpen) * 100) / 100
              const unrefLost = row.unrefundedOnLostAmount ?? 0
              const recPre = row.receivedPrepaid ?? 0
              const recCod = row.receivedCod ?? 0
              const hasPreCodSplit = recPre > 0 || recCod > 0
              const shippedCount = row.manifestedCount ?? (deliveredCount + openCount + rtoCount + retCount)
              const avgFreightPerShip = shippedCount > 0 ? totF / shippedCount : 0

              const beforeDiscounts = Math.round((row.grossAmount + discounts) * 100) / 100
              const rowPartitionSum = Math.round((deliveredAmt + openAmt + cancelAmt + rtoAmt + retAmt) * 100) / 100
              const rupeePartitionBalanced = Math.abs(rowPartitionSum - row.grossAmount) <= 0.02
              const bankBridgeSum = Math.round((row.receivedPayment + refundsOnColl + gwFees + pending) * 100) / 100
              const bankBridgeDiff = Math.round((bankBridgeSum - collectible) * 100) / 100
              const bankBalanced = Math.abs(bankBridgeDiff) <= 0.05
              const rowHasWarning = unrefLost > 0 || !rupeePartitionBalanced || !bankBalanced

              const warningTitle = unrefLost > 0
                ? `${formatExactInr(unrefLost)} bank-verified receipt on Cancelled/RTO/Return orders awaiting refund reconciliation`
                : !bankBalanced
                ? `Bank settlement bridge variance of ${formatExactInr(bankBridgeDiff)}`
                : !rupeePartitionBalanced
                ? 'Revenue partition rounding variance'
                : 'Reconciled'

              const barTotal = Math.max(1, row.noOfOrders)
              const netDelivMinusFreight = Math.round((deliveredAmt - totF) * 100) / 100
              const collectedPct = collectible > 0 ? pctOf(row.receivedPayment + refundsOnColl + gwFees, collectible) : 0
              const netPctOfGross = pctOf(deliveredAmt, row.grossAmount)
              const freightPctOfDeliv = pctOf(totF, deliveredAmt)
              const discPctOfOrig = beforeDiscounts > 0 ? pctOf(discounts, beforeDiscounts) : 0

              return (
                <Fragment key={row.monthKey}>
                  <tr className={`mrecon-row ${isExpanded ? 'is-expanded' : ''}`}>
                    <td className="mrecon-sticky-col">
                      <button
                        type="button"
                        className="mrecon-month-btn"
                        aria-expanded={isExpanded}
                        aria-controls={drawerId}
                        onClick={() => toggleRow(row.monthKey)}
                      >
                        <span className="mrecon-month-top">
                          <span className={`mrecon-chevron ${isExpanded ? 'is-open' : ''}`} aria-hidden="true">
                            ▸
                          </span>
                          <span className="mrecon-month-name">{shortMonthLabel(row.month, row.monthKey)}</span>
                          <span className={`mrecon-badge ${row.isMtd ? 'mrecon-badge--mtd' : ''}`}>
                            {row.isMtd ? 'MTD' : 'Closed'}
                          </span>
                          <span
                            className={`mrecon-check-mark ${rowHasWarning ? 'mrecon-check-mark--warn' : ''}`}
                            title={warningTitle}
                            aria-hidden="true"
                          >
                            {rowHasWarning ? '⚠' : '✓'}
                          </span>
                          <span className="sr-only"> — {warningTitle}</span>
                        </span>
                        <span className="mrecon-minibar" aria-hidden="true">
                          {deliveredCount > 0 && (
                            <span className="mrecon-minibar-seg" style={{ width: `${(deliveredCount / barTotal) * 100}%`, background: 'var(--chart-emerald)' }} />
                          )}
                          {openCount > 0 && (
                            <span className="mrecon-minibar-seg" style={{ width: `${(openCount / barTotal) * 100}%`, background: 'var(--chart-indigo)' }} />
                          )}
                          {cancelCount > 0 && (
                            <span className="mrecon-minibar-seg" style={{ width: `${(cancelCount / barTotal) * 100}%`, background: 'var(--chart-crimson)' }} />
                          )}
                          {rtoCount > 0 && (
                            <span className="mrecon-minibar-seg" style={{ width: `${(rtoCount / barTotal) * 100}%`, background: 'var(--chart-amber)' }} />
                          )}
                          {retCount > 0 && (
                            <span className="mrecon-minibar-seg" style={{ width: `${(retCount / barTotal) * 100}%`, background: 'var(--tone-purple-fg)' }} />
                          )}
                        </span>
                      </button>
                    </td>

                    <td>
                      <span className="mrecon-pri">{fmtInt(row.noOfOrders)}</span>
                      <span className="mrecon-sec">{fmtInt(row.grossQty)} qty</span>
                    </td>

                    <td className="mrecon-group-end">
                      <span className="mrecon-pri mrecon-pri--regular">
                        {fmtInt(row.prepaidCount)} / {fmtInt(codCount)}
                      </span>
                      <span className="mrecon-sec mrecon-sec--info">{row.prepaidPercent}% Pre</span>
                      <span className="mrecon-splitbar" aria-hidden="true">
                        {row.prepaidCount > 0 && (
                          <span className="mrecon-minibar-seg" style={{ width: `${row.prepaidPercent}%`, background: 'var(--chart-indigo)' }} />
                        )}
                        {codCount > 0 && (
                          <span className="mrecon-minibar-seg" style={{ width: `${Math.max(0, 100 - row.prepaidPercent)}%`, background: 'var(--chart-amber)' }} />
                        )}
                      </span>
                    </td>

                    <td>
                      <span className="mrecon-pri mrecon-pri--green">{fmtInt(deliveredCount)}</span>
                      <span className="mrecon-sec">{formatSecondaryCell(deliveredCount, deliveredQty, row.noOfOrders, secondaryMode)}</span>
                    </td>

                    <td>
                      <span className={`mrecon-pri ${openCount > 0 ? '' : 'mrecon-pri--muted'}`}>{fmtInt(openCount)}</span>
                      <span className="mrecon-sec">{formatSecondaryCell(openCount, openQty, row.noOfOrders, secondaryMode)}</span>
                    </td>

                    <td>
                      <span className={`mrecon-pri ${cancelCount > 0 ? 'mrecon-pri--red' : 'mrecon-pri--muted'}`}>{fmtInt(cancelCount)}</span>
                      <span className="mrecon-sec">{formatSecondaryCell(cancelCount, cancelQty, row.noOfOrders, secondaryMode)}</span>
                    </td>

                    <td>
                      <span className={`mrecon-pri ${rtoCount > 0 ? 'mrecon-pri--amber' : 'mrecon-pri--muted'}`}>{fmtInt(rtoCount)}</span>
                      <span className="mrecon-sec">{formatSecondaryCell(rtoCount, rtoQty, row.noOfOrders, secondaryMode)}</span>
                    </td>

                    <td className="mrecon-group-end">
                      <span className={`mrecon-pri ${retCount > 0 ? 'mrecon-pri--purple' : 'mrecon-pri--muted'}`}>{fmtInt(retCount)}</span>
                      <span className="mrecon-sec">{formatSecondaryCell(retCount, retQty, row.noOfOrders, secondaryMode)}</span>
                    </td>

                    <td className="mrecon-group-end">
                      <span className="mrecon-pri mrecon-pri--muted">{fmtInt(exCount)}</span>
                      <span className="mrecon-sec">{fmtInt(exQty)} qty · ₹0</span>
                    </td>

                    <td>
                      <span className="mrecon-pri mrecon-pri--regular">{formatInr(row.grossAmount, precision)}</span>
                      <span className="mrecon-sec">
                        {discounts > 0 ? `Disc ${formatInr(discounts, precision)}` : 'No disc.'}
                      </span>
                    </td>

                    <td className="mrecon-col-net mrecon-group-end">
                      <span className="mrecon-pri">{formatInr(deliveredAmt, precision)}</span>
                      <span className="mrecon-sec">{netPctOfGross.toFixed(1)}% of gross</span>
                    </td>

                    <td className="mrecon-group-end">
                      <span className="mrecon-pri mrecon-pri--regular">{formatInr(totF, precision)}</span>
                      <span className="mrecon-sec">
                        {deliveredAmt > 0 ? `${freightPctOfDeliv.toFixed(1)}% net` : `${freightCovPct}% actual`}
                      </span>
                    </td>

                    <td className="mrecon-col-rec">
                      <span className="mrecon-pri mrecon-pri--green">{formatInr(row.receivedPayment, precision)}</span>
                      <span className="mrecon-sec">{collectedPct.toFixed(1)}% coll.</span>
                    </td>

                    <td className="mrecon-col-pend">
                      <span className="mrecon-pri mrecon-pri--amber">{formatInr(pending, precision)}</span>
                      <span className="mrecon-sec">
                        {pending > 0 ? (pendingOpen > 0 ? `${formatInr(pendingOpen, precision)} open` : 'Unremitted') : 'Settled'}
                      </span>
                    </td>
                  </tr>

                  {isExpanded && (
                    <tr id={drawerId} className="mrecon-drawer-row">
                      <td colSpan={14}>
                        <div className="mrecon-drawer">
                          <div className="mrecon-drawer-head">
                            <span className="mrecon-drawer-title">
                              {row.month}
                              <span className={`mrecon-badge ${row.isMtd ? 'mrecon-badge--mtd' : ''}`}>
                                {row.isMtd ? 'Month-to-Date (IST)' : 'Closed Month (IST)'}
                              </span>
                            </span>
                            <span className="mrecon-drawer-note">
                              Exact paise reconciliation · {fmtInt(row.noOfOrders)} sale orders ({fmtInt(row.grossQty)} units)
                            </span>
                          </div>

                          <div className="mrecon-drawer-grid">
                            {/* Card 1: Revenue Bridge */}
                            <div className="mrecon-dcard">
                              <h3 className="mrecon-dcard-title">Revenue Bridge</h3>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Before Discounts</span>
                                <span className="mrecon-kv-v">{formatExactInr(beforeDiscounts)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">− Discounts Applied</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">
                                  −{formatExactInr(discounts)} ({discPctOfOrig.toFixed(1)}%)
                                </span>
                              </div>
                              <div className="mrecon-kv-divider" />
                              <div className="mrecon-kv mrecon-kv--total">
                                <span className="mrecon-kv-k">= Total Order Value (Post-Discount)</span>
                                <span className="mrecon-kv-v">{formatExactInr(row.grossAmount)}</span>
                              </div>
                              <div className="mrecon-kv-divider" />
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">
                                  <span className="mrecon-dot" style={{ background: 'var(--chart-emerald)' }} />
                                  Delivered ({fmtInt(deliveredCount)})
                                </span>
                                <span className="mrecon-kv-v mrecon-kv-v--green">{formatExactInr(deliveredAmt)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">
                                  <span className="mrecon-dot" style={{ background: 'var(--chart-indigo)' }} />
                                  Open / NDR ({fmtInt(openCount)})
                                </span>
                                <span className="mrecon-kv-v">{formatExactInr(openAmt)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">
                                  <span className="mrecon-dot" style={{ background: 'var(--chart-crimson)' }} />
                                  Cancel ({fmtInt(cancelCount)})
                                </span>
                                <span className="mrecon-kv-v mrecon-kv-v--red">{formatExactInr(cancelAmt)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">
                                  <span className="mrecon-dot" style={{ background: 'var(--chart-amber)' }} />
                                  RTO ({fmtInt(rtoCount)})
                                </span>
                                <span className="mrecon-kv-v mrecon-kv-v--amber">{formatExactInr(rtoAmt)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">
                                  <span className="mrecon-dot" style={{ background: 'var(--tone-purple-fg)' }} />
                                  Customer Return ({fmtInt(retCount)})
                                </span>
                                <span className="mrecon-kv-v mrecon-kv-v--purple">{formatExactInr(retAmt)}</span>
                              </div>
                              <div className="mrecon-kv-divider" />
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Partition Check</span>
                                <span className={`mrecon-kv-v ${rupeePartitionBalanced ? 'mrecon-kv-v--green' : 'mrecon-kv-v--amber'}`}>
                                  {rupeePartitionBalanced ? '✓ Matches Post-Discount Total' : `Δ ${formatExactInr(rowPartitionSum - row.grossAmount)}`}
                                </span>
                              </div>
                              <div className="mrecon-kv mrecon-kv--total">
                                <span className="mrecon-kv-k">Net Deliv. − Actual Freight</span>
                                <span className="mrecon-kv-v">{formatExactInr(netDelivMinusFreight)}</span>
                              </div>
                            </div>

                            {/* Card 2: Bank Settlement Check (UTR) */}
                            <div className="mrecon-dcard">
                              <h3 className="mrecon-dcard-title">Bank Settlement Check (UTR)</h3>
                              <div className="mrecon-kv mrecon-kv--total">
                                <span className="mrecon-kv-k">Collectible (Delivered + Open)</span>
                                <span className="mrecon-kv-v">{formatExactInr(collectible)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Bank Received (UTR)</span>
                                <span className="mrecon-kv-v mrecon-kv-v--green">{formatExactInr(row.receivedPayment)}</span>
                              </div>
                              {hasPreCodSplit && (
                                <>
                                  <div className="mrecon-kv">
                                    <span className="mrecon-kv-k mrecon-kv-k--sub">Prepaid UTR settled</span>
                                    <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(recPre)}</span>
                                  </div>
                                  <div className="mrecon-kv">
                                    <span className="mrecon-kv-k mrecon-kv-k--sub">COD remitted</span>
                                    <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(recCod)}</span>
                                  </div>
                                </>
                              )}
                              {refundsOnColl > 0 && (
                                <div className="mrecon-kv">
                                  <span className="mrecon-kv-k">Refunds Deducted (Collectible)</span>
                                  <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(refundsOnColl)}</span>
                                </div>
                              )}
                              {gwFees > 0 && (
                                <div className="mrecon-kv">
                                  <span className="mrecon-kv-k">Gateway Fees Deducted (MDR)</span>
                                  <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(gwFees)}</span>
                                </div>
                              )}
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Pending Due</span>
                                <span className="mrecon-kv-v mrecon-kv-v--amber">{formatExactInr(pending)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k mrecon-kv-k--sub">Delivered unremitted</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(pendingDel)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k mrecon-kv-k--sub">Open / In-Transit</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(pendingOpen)}</span>
                              </div>
                              <div className="mrecon-kv-divider" />
                              <div className="mrecon-kv mrecon-kv--total">
                                <span className="mrecon-kv-k">
                                  Received + Pending{refundsOnColl > 0 ? ' + Refunds' : ''}{gwFees > 0 ? ' + MDR' : ''}
                                </span>
                                <span className={`mrecon-kv-v ${bankBalanced ? 'mrecon-kv-v--green' : 'mrecon-kv-v--amber'}`}>
                                  {formatExactInr(bankBridgeSum)} {bankBalanced ? '✓' : `(Δ ${formatExactInr(bankBridgeDiff)})`}
                                </span>
                              </div>
                              {unrefLost > 0 && (
                                <div className="mrecon-alert" role="note">
                                  ⚠ <strong>{formatExactInr(unrefLost)}</strong> received in bank on Cancelled / RTO / Customer Return orders awaiting refund reconciliation (excluded from collectible receipts above).
                                </div>
                              )}
                            </div>

                            {/* Card 3: Status Quality & Freight */}
                            <div className="mrecon-dcard">
                              <h3 className="mrecon-dcard-title">Status Quality &amp; Freight</h3>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Delivered Rate</span>
                                <span className="mrecon-kv-v mrecon-kv-v--green">
                                  {pctOf(deliveredCount, row.noOfOrders).toFixed(1)}% ({fmtInt(deliveredCount)})
                                </span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Cancel · RTO · Return Rates</span>
                                <span className="mrecon-kv-v">
                                  {pctOf(cancelCount, row.noOfOrders).toFixed(1)}% · {pctOf(rtoCount, row.noOfOrders).toFixed(1)}% · {pctOf(retCount, row.noOfOrders).toFixed(1)}%
                                </span>
                              </div>
                              <div className="mrecon-kv-divider" />
                              <div className="mrecon-kv mrecon-kv--total">
                                <span className="mrecon-kv-k">Total Actual Freight ({freightCovPct}% actual)</span>
                                <span className="mrecon-kv-v">{formatExactInr(totF)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k mrecon-kv-k--sub">Forward freight</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(fwdF)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k mrecon-kv-k--sub">RTO freight</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(rtoF)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k mrecon-kv-k--sub">Customer return freight</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">{formatExactInr(retF)}</span>
                              </div>
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Avg Freight / Shipped Order</span>
                                <span className="mrecon-kv-v">
                                  {formatExactInr(avgFreightPerShip)} ({fmtInt(shippedCount)} shipped)
                                </span>
                              </div>
                              <div className="mrecon-kv-divider" />
                              <div className="mrecon-kv">
                                <span className="mrecon-kv-k">Exchanges (Isolated)</span>
                                <span className="mrecon-kv-v mrecon-kv-v--muted">
                                  {fmtInt(exCount)} orders · {fmtInt(exQty)} qty · ₹0 sale impact
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>

          {totals && (
            <tfoot>
              <tr className="mrecon-total-row">
                <td className="mrecon-sticky-col">
                  <span className="mrecon-pri">TOTAL</span>
                  <span className="mrecon-sec">{totals.monthCount} {totals.monthCount === 1 ? 'month' : 'months'}</span>
                </td>
                <td>
                  <span className="mrecon-pri">{fmtInt(totals.noOfOrders)}</span>
                  <span className="mrecon-sec">{fmtInt(totals.grossQty)} qty</span>
                </td>
                <td className="mrecon-group-end">
                  <span className="mrecon-pri">{fmtInt(totals.prepaidCount)} / {fmtInt(totals.codCount)}</span>
                  <span className="mrecon-sec mrecon-sec--info">{totals.prepaidPercent}% Pre</span>
                  <span className="mrecon-splitbar" aria-hidden="true">
                    {totals.prepaidCount > 0 && (
                      <span className="mrecon-minibar-seg" style={{ width: `${totals.prepaidPercent}%`, background: 'var(--chart-indigo)' }} />
                    )}
                    {totals.codCount > 0 && (
                      <span className="mrecon-minibar-seg" style={{ width: `${Math.max(0, 100 - totals.prepaidPercent)}%`, background: 'var(--chart-amber)' }} />
                    )}
                  </span>
                </td>
                <td>
                  <span className="mrecon-pri mrecon-pri--green">{fmtInt(totals.deliveredCount)}</span>
                  <span className="mrecon-sec">{formatSecondaryCell(totals.deliveredCount, totals.deliveredQty, totals.noOfOrders, secondaryMode)}</span>
                </td>
                <td>
                  <span className="mrecon-pri">{fmtInt(totals.openCount)}</span>
                  <span className="mrecon-sec">{formatSecondaryCell(totals.openCount, totals.openQty, totals.noOfOrders, secondaryMode)}</span>
                </td>
                <td>
                  <span className="mrecon-pri mrecon-pri--red">{fmtInt(totals.cancelledCount)}</span>
                  <span className="mrecon-sec">{formatSecondaryCell(totals.cancelledCount, totals.cancelledQty, totals.noOfOrders, secondaryMode)}</span>
                </td>
                <td>
                  <span className="mrecon-pri mrecon-pri--amber">{fmtInt(totals.rtoCount)}</span>
                  <span className="mrecon-sec">{formatSecondaryCell(totals.rtoCount, totals.rtoQty, totals.noOfOrders, secondaryMode)}</span>
                </td>
                <td className="mrecon-group-end">
                  <span className="mrecon-pri mrecon-pri--purple">{fmtInt(totals.customerReturnCount)}</span>
                  <span className="mrecon-sec">{formatSecondaryCell(totals.customerReturnCount, totals.customerReturnQty, totals.noOfOrders, secondaryMode)}</span>
                </td>
                <td className="mrecon-group-end">
                  <span className="mrecon-pri mrecon-pri--muted">{fmtInt(totals.exchangeCount)}</span>
                  <span className="mrecon-sec">{fmtInt(totals.exchangeQty)} qty · ₹0</span>
                </td>
                <td>
                  <span className="mrecon-pri">{formatInr(totals.grossAmount, precision)}</span>
                  <span className="mrecon-sec">Disc {formatInr(totals.discounts, precision)}</span>
                </td>
                <td className="mrecon-col-net mrecon-group-end">
                  <span className="mrecon-pri">{formatInr(totals.deliveredAmount, precision)}</span>
                  <span className="mrecon-sec">{pctOf(totals.deliveredAmount, totals.grossAmount).toFixed(1)}% of gross</span>
                </td>
                <td className="mrecon-group-end">
                  <span className="mrecon-pri">{formatInr(totals.actualFreight, precision)}</span>
                  <span className="mrecon-sec">{freightPctOfNet.toFixed(1)}% of net</span>
                </td>
                <td className="mrecon-col-rec">
                  <span className="mrecon-pri mrecon-pri--green">{formatInr(totals.receivedPayment, precision)}</span>
                  <span className="mrecon-sec">
                    {pctOf(totals.receivedPayment + totals.refundsOnCollectible + totals.gatewayFeesDeducted, totals.collectibleAmount).toFixed(1)}% collected
                  </span>
                </td>
                <td className="mrecon-col-pend">
                  <span className="mrecon-pri mrecon-pri--amber">{formatInr(totals.pendingPayment, precision)}</span>
                  <span className="mrecon-sec">Total due</span>
                </td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>

      {/* Compact Legend Footer */}
      <div className="mrecon-legend">
        <div className="mrecon-legend-dots">
          <span className="mrecon-legend-item"><span className="mrecon-dot" style={{ background: 'var(--chart-emerald)' }} />Delivered</span>
          <span className="mrecon-legend-item"><span className="mrecon-dot" style={{ background: 'var(--chart-indigo)' }} />Open / NDR · Prepaid</span>
          <span className="mrecon-legend-item"><span className="mrecon-dot" style={{ background: 'var(--chart-crimson)' }} />Cancel</span>
          <span className="mrecon-legend-item"><span className="mrecon-dot" style={{ background: 'var(--chart-amber)' }} />RTO · COD</span>
          <span className="mrecon-legend-item"><span className="mrecon-dot" style={{ background: 'var(--tone-purple-fg)' }} />Cust. Return</span>
        </div>
        <span>
          Expand any month to inspect exact paise ₹ bridge · Received + Pending{totals && totals.refundsOnCollectible > 0 ? ' + Refunds' : ''}{totals && totals.gatewayFeesDeducted > 0 ? ' + MDR' : ''} = Collectible (Deliv. + Open) · Exchanges isolated at ₹0
        </span>
      </div>
    </section>
  )
}
