import { useState, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import {
  apiError,
  distributeAnalyticsReport,
  downloadPack,
  downloadPackFile,
  getAnalyticsReport,
  getDistributionHistory,
  getPackChecks,
  PACK_FILE_NAMES,
  sendPack,
} from '../shared/api'
import { formatDate, formatMoney } from '../shared/lib'
import { Button, ErrorBox, FormField, Icon, LoadingState, PageIntro, Panel, PanelHeading, SortTh, useDocumentTitle, useTableSort, useToast } from '../components/UI'
import type { CustomerAccountItem } from '../shared/types'

type ActiveTab = 'monthly' | 'courier' | 'state' | 'accounts' | 'distribution' | 'account-team'

const PACK_FILE_LABELS = ['Sales (state-wise)', 'Returns (state-wise)', 'Net sales (state-wise)', 'Other charges', 'Order level', 'Reconciliation']

function defaultAccountReportMonth(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000)
  const year = ist.getUTCMonth() === 0 ? ist.getUTCFullYear() - 1 : ist.getUTCFullYear()
  const month = ist.getUTCMonth() === 0 ? 12 : ist.getUTCMonth()
  return `${year}-${String(month).padStart(2, '0')}`
}

export function Analytics() {
  useDocumentTitle('Reports & Analytics')
  const toast = useToast()
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState<ActiveTab>('monthly')
  const [stateSearch, setStateSearch] = useState('')

  // Account Strategist Filters
  const [accountSearch, setAccountSearch] = useState('')
  const [accountSegmentFilter, setAccountSegmentFilter] = useState<string>('ALL')

  // Account Team Report (Monthly Pack) State
  const [packMonth, setPackMonth] = useState<string>(defaultAccountReportMonth)
  const isValidPackMonth = /^\d{4}-\d{2}$/.test(packMonth)

  // Report Distribution Form State
  const [distRecipient, setDistRecipient] = useState('accounts@youthnic.com')
  const [distRecipientName, setDistRecipientName] = useState('Accounts & Finance')
  const [distReportType, setDistReportType] = useState<
    'EXECUTIVE_PL_DIGEST' | 'CUSTOMER_ACCOUNTS_DIGEST' | 'TERRITORY_LOGISTICS_DIGEST'
  >('EXECUTIVE_PL_DIGEST')
  const [distNotes, setDistNotes] = useState('')
  const [previewLogHtml, setPreviewLogHtml] = useState<string | null>(null)

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['analytics-report'],
    queryFn: getAnalyticsReport,
    staleTime: 60_000,
  })

  const { data: historyData, refetch: refetchHistory } = useQuery({
    queryKey: ['distribution-history'],
    queryFn: () => getDistributionHistory(20),
    enabled: activeTab === 'distribution',
    staleTime: 15_000,
  })

  const distributeMutation = useMutation({
    mutationFn: distributeAnalyticsReport,
    onSuccess: (res) => {
      toast.toast('success', res.message || 'Report distributed successfully!')
      queryClient.invalidateQueries({ queryKey: ['distribution-history'] })
      queryClient.invalidateQueries({ queryKey: ['analytics-report'] })
    },
    onError: (err: any) => {
      toast.toast('error', err.message || 'Failed to distribute report')
    },
  })

  const packChecksQuery = useQuery({
    queryKey: ['pack-checks', packMonth],
    queryFn: () => getPackChecks(packMonth),
    enabled: activeTab === 'account-team' && isValidPackMonth,
    staleTime: 60_000,
    retry: false,
  })

  const packZipMutation = useMutation({
    mutationFn: () => downloadPack(packMonth),
    onSuccess: () => toast.toast('success', `Downloaded Account Team Report ZIP for ${packMonth}.`),
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const packFileMutation = useMutation({
    mutationFn: (fileNumber: number) => downloadPackFile(packMonth, fileNumber),
    onSuccess: (_data, fileNumber) => {
      toast.toast('success', `Downloaded ${PACK_FILE_NAMES[fileNumber - 1]}-${packMonth}.xlsx`)
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const sendPackMutation = useMutation({
    mutationFn: (force: boolean) => sendPack(packMonth, force),
    onSuccess: (res) => {
      toast.toast(
        res.held ? 'error' : 'success',
        res.held
          ? `Checks failed: pack held and sent to ${res.sentTo.join(', ')} for review.`
          : `Account Team Report sent to ${res.sentTo.join(', ')}${res.ccTo.length ? ` (CC ${res.ccTo.join(', ')})` : ''}.`
      )
      queryClient.invalidateQueries({ queryKey: ['pack-checks', packMonth] })
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const confirmSendPack = () => {
    const packData = packChecksQuery.data
    if (!packData) return
    const failed = packData.checks.filter((c) => !c.passed).length
    const msg = failed
      ? `${failed} check(s) failed for ${packData.label}. Send to the accounts team anyway (marked "sent with failed checks")?`
      : `Send the ${packData.label} Account Team Report ZIP to ${packData.recipients.to.join(', ')}${packData.recipients.cc.length ? ` (CC ${packData.recipients.cc.join(', ')})` : ''}?`
    if (window.confirm(msg)) sendPackMutation.mutate(failed > 0)
  }

  // Filtered states for Geographic tab
  const filteredStates = useMemo(() => {
    const list = data?.stateReport ?? []
    if (!stateSearch.trim()) return list
    const q = stateSearch.toLowerCase().trim()
    return list.filter(
      (s) =>
        s.state.toLowerCase().includes(q) ||
        s.topCities.some((c) => c.toLowerCase().includes(q))
    )
  }, [data?.stateReport, stateSearch])

  // Filtered accounts for Account Strategist tab
  const filteredAccounts = useMemo(() => {
    const list = data?.accountStrategist?.topAccounts ?? []
    let result = list

    if (accountSegmentFilter !== 'ALL') {
      result = result.filter((a) => a.segment === accountSegmentFilter)
    }

    if (accountSearch.trim()) {
      const q = accountSearch.toLowerCase().trim()
      result = result.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          a.phone.includes(q) ||
          (a.email && a.email.toLowerCase().includes(q)) ||
          a.city.toLowerCase().includes(q) ||
          a.state.toLowerCase().includes(q)
      )
    }

    return result
  }, [data?.accountStrategist?.topAccounts, accountSegmentFilter, accountSearch])

  // Monthly summary row
  const monthlySummary = useMemo(() => {
    const list = data?.monthlyReport ?? []
    if (!list.length) return null

    const totalOrders = list.reduce((sum, m) => sum + m.noOfOrders, 0)
    const prepaidCount = list.reduce((sum, m) => sum + m.prepaidCount, 0)
    const grossAmount = list.reduce((sum, m) => sum + m.grossAmount, 0)
    const grossQty = list.reduce((sum, m) => sum + m.grossQty, 0)
    const rtoCancelAmount = list.reduce((sum, m) => sum + m.rtoCancelAmount, 0)
    const rtoCancelQty = list.reduce((sum, m) => sum + m.rtoCancelQty, 0)
    const sellerCancelAmount = list.reduce((sum, m) => sum + m.sellerCancelAmount, 0)
    const sellerCancelQty = list.reduce((sum, m) => sum + m.sellerCancelQty, 0)
    const forwardSalesAmount = list.reduce((sum, m) => sum + m.forwardSalesAmount, 0)
    const forwardSalesQty = list.reduce((sum, m) => sum + m.forwardSalesQty, 0)
    const shippingCostF = list.reduce((sum, m) => sum + m.shippingCostF, 0)
    const shippingCostR = list.reduce((sum, m) => sum + m.shippingCostR, 0)
    const codCollectionFee = list.reduce((sum, m) => sum + m.codCollectionFee, 0)
    const paymentGatewayFee = list.reduce((sum, m) => sum + m.paymentGatewayFee, 0)
    const receivedPayment = list.reduce((sum, m) => sum + m.receivedPayment, 0)

    return {
      month: 'TOTAL',
      monthKey: 'all',
      noOfOrders: totalOrders,
      prepaidCount,
      prepaidPercent: totalOrders > 0 ? Math.round((prepaidCount / totalOrders) * 1000) / 10 : 0,
      grossAmount,
      grossQty,
      rtoCancelAmount,
      rtoCancelQty,
      sellerCancelAmount,
      sellerCancelQty,
      forwardSalesAmount,
      forwardSalesQty,
      shippingCostF,
      shippingCostR,
      codCollectionFee,
      paymentGatewayFee,
      receivedPayment,
    }
  }, [data?.monthlyReport])

  // Courier summary row
  const courierSummary = useMemo(() => {
    const list = data?.courierReport ?? []
    if (!list.length) return null

    const totalOrders = list.reduce((sum, c) => sum + c.totalOrders, 0)
    const totalCost = list.reduce((sum, c) => sum + c.totalCost, 0)
    const totalRtoOrders = list.reduce((sum, c) => sum + c.totalRtoOrders, 0)
    const avgPerOrderAmount = totalOrders > 0 ? Math.round((totalCost / totalOrders) * 100) / 100 : 0
    const rtoPercent = totalOrders > 0 ? Math.round((totalRtoOrders / totalOrders) * 1000) / 10 : 0

    return {
      courierName: 'ALL COURIERS TOTAL',
      totalOrders,
      totalCost,
      totalRtoOrders,
      avgPerOrderAmount,
      rtoPercent,
    }
  }, [data?.courierReport])

  // CSV Exporters
  const exportMonthlyCsv = () => {
    const list = data?.monthlyReport ?? []
    if (!list.length) return

    const headers = [
      'Month',
      'No Of Orders',
      'Prepaid Order Count Only',
      'Prepaid %',
      'Gross (Amount)',
      'Gross (QTY)',
      'RTO, Cancel & RVP (Amount)',
      'RTO RVP (QTY)',
      'Cancel By Seller (Amount)',
      'Cancel By Seller (Qty)',
      'Forward Sales (Amount) [A]',
      'Forward Sales (Qty)',
      'Shipping Cost-(F) [B]',
      'Shipping Cost-(R) [C]',
      'COD-Collection Fees [D]',
      'Payment Gateway Fee Only For Prepaid Orders [E]',
      'Received Payment [F=A-E]',
    ]

    const rows = list.map((m) => [
      `"${m.month}"`,
      m.noOfOrders,
      m.prepaidCount,
      `${m.prepaidPercent}%`,
      m.grossAmount.toFixed(2),
      m.grossQty,
      m.rtoCancelAmount.toFixed(2),
      m.rtoCancelQty,
      m.sellerCancelAmount.toFixed(2),
      m.sellerCancelQty,
      m.forwardSalesAmount.toFixed(2),
      m.forwardSalesQty,
      m.shippingCostF.toFixed(2),
      m.shippingCostR.toFixed(2),
      m.codCollectionFee.toFixed(2),
      m.paymentGatewayFee.toFixed(2),
      m.receivedPayment.toFixed(2),
    ])

    if (monthlySummary) {
      rows.push([
        '"TOTAL"',
        monthlySummary.noOfOrders,
        monthlySummary.prepaidCount,
        `${monthlySummary.prepaidPercent}%`,
        monthlySummary.grossAmount.toFixed(2),
        monthlySummary.grossQty,
        monthlySummary.rtoCancelAmount.toFixed(2),
        monthlySummary.rtoCancelQty,
        monthlySummary.sellerCancelAmount.toFixed(2),
        monthlySummary.sellerCancelQty,
        monthlySummary.forwardSalesAmount.toFixed(2),
        monthlySummary.forwardSalesQty,
        monthlySummary.shippingCostF.toFixed(2),
        monthlySummary.shippingCostR.toFixed(2),
        monthlySummary.codCollectionFee.toFixed(2),
        monthlySummary.paymentGatewayFee.toFixed(2),
        monthlySummary.receivedPayment.toFixed(2),
      ])
    }

    const csvContent = '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `youthnic_monthly_financial_report_${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    toast.toast('success', 'Exported Monthly Financial Report to CSV!')
  }

  const exportCourierCsv = () => {
    const list = data?.courierReport ?? []
    if (!list.length) return

    const headers = ['Courier Name', 'Total Orders', 'Total Cost (INR)', 'Total RTO Orders', 'Average Per Order Amount', 'RTO %']
    const rows = list.map((c) => [
      `"${c.courierName}"`,
      c.totalOrders,
      c.totalCost.toFixed(2),
      c.totalRtoOrders,
      c.avgPerOrderAmount.toFixed(2),
      `${c.rtoPercent}%`,
    ])

    if (courierSummary) {
      rows.push([
        '"ALL COURIERS TOTAL"',
        courierSummary.totalOrders,
        courierSummary.totalCost.toFixed(2),
        courierSummary.totalRtoOrders,
        courierSummary.avgPerOrderAmount.toFixed(2),
        `${courierSummary.rtoPercent}%`,
      ])
    }

    const csvContent = '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `youthnic_courier_performance_report_${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    toast.toast('success', 'Exported Courier Performance Report to CSV!')
  }

  const exportStateCsv = () => {
    const list = data?.stateReport ?? []
    if (!list.length) return

    const headers = ['State', 'Total Orders', '% of Total', 'Gross Revenue (INR)', 'Prepaid Orders', 'COD Orders', 'Prepaid %', 'Cities Count', 'Top Cities', 'Delivered Orders', 'RTO Orders', 'RTO %']
    const rows = list.map((s) => [
      `"${s.state}"`,
      s.orderCount,
      `${s.percentage}%`,
      s.grossRevenue.toFixed(2),
      s.prepaidCount,
      s.codCount,
      `${s.prepaidPercent}%`,
      s.citiesCount,
      `"${s.topCities.join(', ')}"`,
      s.deliveredCount,
      s.rtoCount,
      `${s.rtoRate}%`,
    ])

    const csvContent = '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `youthnic_state_distribution_report_${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    toast.toast('success', 'Exported State Distribution Report to CSV!')
  }

  const exportAccountsCsv = () => {
    const list = data?.accountStrategist?.topAccounts ?? []
    if (!list.length) return

    const headers = ['Phone', 'Customer Name', 'Email', 'City', 'State', 'Orders', 'Delivered', 'RTO', 'Lifetime GMV', 'Health Score', 'RFM Cohort', 'Strategic Play']
    const rows = list.map((a) => [
      `"${a.phone}"`,
      `"${a.name}"`,
      `"${a.email || ''}"`,
      `"${a.city}"`,
      `"${a.state}"`,
      a.orderCount,
      a.deliveredCount,
      a.rtoCount,
      a.lifetimeGross.toFixed(2),
      a.healthScore,
      a.segment,
      `"${a.recommendedPlay}"`,
    ])

    const csvContent = '\uFEFF' + [headers.join(','), ...rows.map((r) => r.join(','))].join('\r\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `youthnic_customer_accounts_rfm_${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    toast.toast('success', 'Exported Customer Accounts to CSV!')
  }

  const courierSort = useTableSort(data?.courierReport ?? [])
  const stateSort = useTableSort(filteredStates)
  const accountSort = useTableSort(filteredAccounts)

  if (isLoading) {
    return <LoadingState label="Computing financial P&L, customer accounts LTV, and distribution matrices…" />
  }

  if (isError) {
    return <ErrorBox message={error instanceof Error ? error.message : 'Failed to load analytics reports'} />
  }

  const kpis = data?.kpis
  const insights = data?.executiveInsights
  const accounts = data?.accountStrategist
  const schedule = data?.distributionSchedule

  return (
    <div className="analytics-page">
      <PageIntro
        eyebrow="Intelligence & Executive Reporting"
        title="Executive Analytics, Account Strategy & Report Distribution"
        description="P&L net margin tracking, customer lifetime value (LTV) cohorts, geographic logistics, and automated report distribution."
        action={
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button
              type="button"
              className="btn-export"
              disabled={activeTab === 'account-team' && (!isValidPackMonth || packZipMutation.isPending)}
              onClick={() => {
                if (activeTab === 'monthly') exportMonthlyCsv()
                else if (activeTab === 'courier') exportCourierCsv()
                else if (activeTab === 'state') exportStateCsv()
                else if (activeTab === 'accounts') exportAccountsCsv()
                else if (activeTab === 'account-team') packZipMutation.mutate()
                else refetchHistory()
              }}
              title={activeTab === 'account-team' ? 'Download Account Team Report ZIP for the selected month' : 'Download active report as CSV'}
            >
              <Icon name="download" size={15} />
              <span>
                {activeTab === 'account-team'
                  ? (packZipMutation.isPending ? 'Preparing ZIP…' : 'Download Account Team ZIP')
                  : `Export ${activeTab === 'monthly' ? 'P&L' : activeTab === 'courier' ? 'Courier' : activeTab === 'state' ? 'State' : activeTab === 'accounts' ? 'Accounts' : 'Logs'} CSV`}
              </span>
            </button>
            <button
              type="button"
              className="btn-export"
              style={{ background: 'var(--emerald-solid)', color: '#ffffff', borderColor: 'var(--emerald-solid-hover)' }}
              onClick={() => {
                refetch()
                if (activeTab === 'distribution') refetchHistory()
                if (activeTab === 'account-team' && isValidPackMonth) packChecksQuery.refetch()
              }}
              disabled={isFetching || (activeTab === 'account-team' && packChecksQuery.isFetching)}
              title="Refresh live metrics from database"
            >
              <Icon name="refresh" size={15} />
              <span>{isFetching || (activeTab === 'account-team' && packChecksQuery.isFetching) ? 'Refreshing…' : 'Refresh'}</span>
            </button>
          </div>
        }
      />

      {/* KPI Cards Row */}
      {kpis && (
        <div className="kpi-grid" style={{ marginBottom: '24px' }}>
          <div className="kpi-card">
            <div className="kpi-label">Gross Order Volume</div>
            <div className="kpi-val">{kpis.totalOrders}</div>
            <span className="kpi-sub">{kpis.totalStatesCount} states delivery reach</span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Gross Revenue (GMV)</div>
            <div className="kpi-val" style={{ color: 'var(--tone-success-fg)' }}>{formatMoney(kpis.totalGrossRevenue, 'INR')}</div>
            <span className="kpi-sub">Across all payment channels</span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Realized Net Margin</div>
            <div className="kpi-val" style={{ color: 'var(--tone-success-fg)' }}>
              {insights ? formatMoney(insights.realizedNetMargin, 'INR') : '—'}
            </div>
            <span className="kpi-sub">
              {insights ? `${insights.netMarginPercent}% net margin after deductions` : 'Reconciled bank margin'}
            </span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Delivery Success Rate</div>
            <div className="kpi-val" style={{ color: 'var(--tone-info-fg)' }}>
              {insights ? `${insights.deliverySuccessRate}%` : `${kpis.prepaidRatio}%`}
            </div>
            <span className="kpi-sub">{kpis.totalPrepaidOrders} Prepaid · {kpis.totalCodOrders} COD</span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Customer Accounts LTV</div>
            <div className="kpi-val" style={{ color: 'var(--tone-purple-fg)' }}>
              {accounts ? formatMoney(accounts.avgCustomerLtv, 'INR') : '—'}
            </div>
            <span className="kpi-sub">
              {accounts ? `${accounts.repeatCustomerRate}% repeat buyer rate` : 'Customer lifetime value'}
            </span>
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="analytics-tabs-bar">
        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'monthly' ? 'active' : ''}`}
          onClick={() => setActiveTab('monthly')}
        >
          <Icon name="grid" size={16} />
          <span>Monthly Financial P&L & Strategy</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'courier' ? 'active' : ''}`}
          onClick={() => setActiveTab('courier')}
        >
          <Icon name="route" size={16} />
          <span>Courier Logistics & Performance</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'state' ? 'active' : ''}`}
          onClick={() => setActiveTab('state')}
        >
          <Icon name="pin" size={16} />
          <span>Geographic Volume ({data?.stateReport?.length ?? 0})</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'accounts' ? 'active' : ''}`}
          onClick={() => setActiveTab('accounts')}
        >
          <Icon name="users" size={16} />
          <span>Account Strategist & Customer LTV ({accounts?.totalCustomerAccounts ?? 0})</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'distribution' ? 'active' : ''}`}
          onClick={() => setActiveTab('distribution')}
        >
          <Icon name="mail" size={16} />
          <span>Report Distribution & Audit Trail</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'account-team' ? 'active' : ''}`}
          onClick={() => setActiveTab('account-team')}
        >
          <Icon name="package" size={16} />
          <span>Account Team Report</span>
        </button>
      </div>

      {/* TAB 1: Monthly Financial Analysis (with Analytics Reporter Strategy) */}
      {activeTab === 'monthly' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Executive Analytics Reporter Strategic Decision Card */}
          {insights && (
            <Panel>
              <PanelHeading
                title="Executive Business Intelligence & Strategy"
                eyebrow="Decision Support"
              />
              <div style={{ padding: '16px 20px', background: 'var(--surface-elevated)', borderBottom: '1px solid var(--line)', borderRadius: '0 0 10px 10px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '14px', marginBottom: '16px' }}>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 700 }}>AVERAGE ORDER VALUE</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--ink)', marginTop: '2px' }}>
                      {formatMoney(insights.averageOrderValue, 'INR')}
                    </div>
                  </div>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 700 }}>MOM REVENUE GROWTH</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: insights.momGrowthRate >= 0 ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)', marginTop: '2px' }}>
                      {insights.momGrowthRate >= 0 ? `+${insights.momGrowthRate}%` : `${insights.momGrowthRate}%`}
                    </div>
                  </div>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 700 }}>RTO LOSS RATIO</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-warning-fg)', marginTop: '2px' }}>
                      {insights.rtoLossRate}%
                    </div>
                  </div>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 700 }}>DATA QUALITY & AUDIT SCORE</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-info-fg)', marginTop: '2px' }}>
                      {insights.dataQualityScore}%
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {insights.strategicRecommendations.map((rec) => (
                    <div
                      key={rec.title}
                      style={{
                        background: 'var(--panel)',
                        border: '1px solid var(--line)',
                        borderLeft: `4px solid ${rec.priority === 'HIGH' ? 'var(--tone-danger-fg)' : rec.priority === 'MEDIUM' ? 'var(--tone-info-fg)' : 'var(--tone-success-fg)'}`,
                        padding: '12px 16px',
                        borderRadius: '0 8px 8px 0',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' }}>
                        <span
                          style={{
                            fontSize: '12px',
                            fontWeight: 800,
                            padding: '2px 6px',
                            borderRadius: '4px',
                            color: '#ffffff',
                            background: rec.priority === 'HIGH' ? '#b91c1c' : rec.priority === 'MEDIUM' ? '#1d4ed8' : '#047857',
                          }}
                        >
                          {rec.priority}
                        </span>
                        <strong style={{ fontSize: '13px', color: 'var(--ink)' }}>{rec.title}</strong>
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', lineHeight: 1.5 }}>
                        <strong>Action:</strong> {rec.action}
                      </div>
                      <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                        <em>Expected Impact:</em> {rec.impact}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </Panel>
          )}

          <Panel>
            <PanelHeading
              title="Monthly Financial & Operational P&L Analysis"
              eyebrow="Financial Breakdown"
              action={
                <button type="button" className="btn-table-action" onClick={exportMonthlyCsv}>
                  <Icon name="download" size={14} />
                  <span>Download Excel/CSV</span>
                </button>
              }
            />
            <div className="table-wrap report-table-wrap">
              <table className="data-table report-table">
                <thead>
                  <tr>
                    <th style={{ minWidth: '110px' }}>Month</th>
                    <th style={{ textAlign: 'right' }}>No Of Orders</th>
                    <th style={{ textAlign: 'right' }}>Prepaid Count</th>
                    <th style={{ textAlign: 'right' }}>Prepaid %</th>
                    <th style={{ textAlign: 'right' }}>Gross Amount</th>
                    <th style={{ textAlign: 'right' }}>Gross Qty</th>
                    <th style={{ textAlign: 'right' }}>RTO & Cancel (Amt)</th>
                    <th style={{ textAlign: 'right' }}>RTO Qty</th>
                    <th style={{ textAlign: 'right' }}>Seller Cancel (Amt)</th>
                    <th style={{ textAlign: 'right' }}>Seller Qty</th>
                    <th style={{ textAlign: 'right', background: 'rgba(37, 99, 235, 0.08)' }}>Forward Sales [A]</th>
                    <th style={{ textAlign: 'right' }}>Forward Qty</th>
                    <th style={{ textAlign: 'right' }}>Shipping Cost (F) [B]</th>
                    <th style={{ textAlign: 'right' }}>Shipping Cost (R) [C]</th>
                    <th style={{ textAlign: 'right' }}>COD Fee [D]</th>
                    <th style={{ textAlign: 'right' }}>Gateway Fee [E]</th>
                    <th style={{ textAlign: 'right', background: 'var(--tone-success-bg)', color: 'var(--tone-success-fg)' }}>
                      Received Payment [F=A-E]
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {!data?.monthlyReport?.length && <tr><td colSpan={17} className="table-empty">No monthly figures for this period yet.</td></tr>}
                  {data?.monthlyReport?.map((row) => (
                    <tr key={row.monthKey}>
                      <td><strong>{row.month}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}>{row.noOfOrders}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{row.prepaidCount}</td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-info-fg)', fontWeight: 700 }}>
                        {row.prepaidPercent}%
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(row.grossAmount, 'INR')}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{row.grossQty}</td>
                      <td className="mono" style={{ textAlign: 'right', color: row.rtoCancelAmount > 0 ? 'var(--tone-danger-fg)' : 'var(--muted)' }}>
                        {formatMoney(row.rtoCancelAmount, 'INR')}
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>{row.rtoCancelQty}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(row.sellerCancelAmount, 'INR')}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{row.sellerCancelQty}</td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 800, background: 'var(--tone-info-bg)' }}>
                        {formatMoney(row.forwardSalesAmount, 'INR')}
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>{row.forwardSalesQty}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(row.shippingCostF, 'INR')}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(row.shippingCostR, 'INR')}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(row.codCollectionFee, 'INR')}</td>
                      <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(row.paymentGatewayFee, 'INR')}</td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 850, color: 'var(--tone-success-fg)', background: 'var(--tone-success-bg)' }}>
                        {formatMoney(row.receivedPayment, 'INR')}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {monthlySummary && (
                  <tfoot>
                    <tr className="report-summary-row">
                      <td><strong>TOTAL</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.noOfOrders}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.prepaidCount}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.prepaidPercent}%</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.grossAmount, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.grossQty}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.rtoCancelAmount, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.rtoCancelQty}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.sellerCancelAmount, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.sellerCancelQty}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.forwardSalesAmount, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{monthlySummary.forwardSalesQty}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.shippingCostF, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.shippingCostR, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.codCollectionFee, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.paymentGatewayFee, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-success-fg)' }}>
                        <strong>{formatMoney(monthlySummary.receivedPayment, 'INR')}</strong>
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            <div className="report-formula-note">
              <span><strong>Formula Key:</strong> [A] Forward Sales = Gross Amount − RTO/Cancellations − Seller Cancellations · [B] Forward Shipping Cost · [C] Reverse/RTO Shipping · [D] COD Handling Fee · [E] Gateway MDR Fees · [F = A − E] Net Received Payout</span>
            </div>
          </Panel>
        </div>
      )}

      {/* TAB 2: Courier Performance Breakdown */}
      {activeTab === 'courier' && (
        <Panel>
          <PanelHeading
            title="Courier Logistics & RTO Performance"
            eyebrow="Logistics Audit"
            action={
              <button type="button" className="btn-table-action" onClick={exportCourierCsv}>
                <Icon name="download" size={14} />
                <span>Download Excel/CSV</span>
              </button>
            }
          />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <SortTh label="Courier Name" sortKey="courierName" sort={courierSort.sort} onSort={courierSort.toggle} />
                  <SortTh label="Total Orders" sortKey="totalOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Total Freight Cost" sortKey="totalCost" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Total RTO Orders" sortKey="totalRtoOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Average Per Order Amount" sortKey="avgPerOrderAmount" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="RTO %" sortKey="rtoPercent" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                </tr>
              </thead>
              <tbody>
                {!data?.courierReport?.length && <tr><td colSpan={6} className="table-empty">No courier shipments in this period yet.</td></tr>}
                {courierSort.sorted.map((c) => (
                  <tr key={c.courierName}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span className="courier-badge">{c.courierName}</span>
                      </div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 700 }}>{c.totalOrders}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(c.totalCost, 'INR')}</td>
                    <td className="mono" style={{ textAlign: 'right', color: c.totalRtoOrders > 0 ? 'var(--tone-danger-fg)' : 'var(--muted-light)' }}>
                      {c.totalRtoOrders}
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>{formatMoney(c.avgPerOrderAmount, 'INR')}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      <span className={`rto-rate-pill ${c.rtoPercent > 20 ? 'high' : c.rtoPercent > 10 ? 'medium' : 'low'}`}>
                        {c.rtoPercent}%
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
              {courierSummary && (
                <tfoot>
                  <tr className="report-summary-row">
                    <td><strong>TOTAL</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{courierSummary.totalOrders}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(courierSummary.totalCost, 'INR')}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{courierSummary.totalRtoOrders}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(courierSummary.avgPerOrderAmount, 'INR')}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{courierSummary.rtoPercent}%</strong></td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </Panel>
      )}

      {/* TAB 3: State-wise Geographic Volume Breakdown */}
      {activeTab === 'state' && (
        <Panel>
          <PanelHeading
            title="State-wise Geographic Volume & Demand Distribution"
            eyebrow="Geographic Heatmap"
            action={
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  aria-label="Search state or city"
                  placeholder="Search state or city…"
                  className="table-search-input"
                  value={stateSearch}
                  onChange={(e) => setStateSearch(e.target.value)}
                />
                <button type="button" className="btn-table-action" onClick={exportStateCsv}>
                  <Icon name="download" size={14} />
                  <span>Download CSV</span>
                </button>
              </div>
            }
          />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <SortTh label="State" sortKey="state" sort={stateSort.sort} onSort={stateSort.toggle} />
                  <SortTh label="Total Orders" sortKey="orderCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Volume Share" sortKey="percentage" sort={stateSort.sort} onSort={stateSort.toggle} style={{ minWidth: '140px' }} />
                  <SortTh label="Gross Revenue" sortKey="grossRevenue" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Prepaid Orders" sortKey="prepaidCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="COD Orders" sortKey="codCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Prepaid %" sortKey="prepaidPercent" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Unique Cities" sortKey="citiesCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <th>Top Destination Hubs</th>
                  <SortTh label="Delivered" sortKey="deliveredCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                </tr>
              </thead>
              <tbody>
                {filteredStates.length === 0 && <tr><td colSpan={10} className="table-empty">No states to show for this period or search.</td></tr>}
                {stateSort.sorted.map((s) => (
                  <tr key={s.state}>
                    <td>
                      <strong>{s.state}</strong>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 800 }}>
                      {s.orderCount}
                    </td>
                    <td>
                      <div className="volume-bar-container">
                        <div className="volume-bar" style={{ width: `${Math.min(100, s.percentage * 2.5)}%` }} />
                        <span className="volume-bar-label">{s.percentage}%</span>
                      </div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 700 }}>
                      {formatMoney(s.grossRevenue, 'INR')}
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-info-fg)' }}>
                      {s.prepaidCount}
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-warning-fg)' }}>
                      {s.codCount}
                    </td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 700 }}>
                      {s.prepaidPercent}%
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      {s.citiesCount}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {s.topCities.map((city) => (
                          <span key={city} className="city-pill">
                            {city}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-success-fg)', fontWeight: 700 }}>
                      {s.deliveredCount}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      {/* TAB 4: Account Strategist & Customer LTV (/agency-account-strategist) */}
      {activeTab === 'accounts' && accounts && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* RFM Cohort Summary Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '14px' }}>
            <div style={{ background: 'var(--tone-success-bg)', border: '1px solid var(--tone-success-border)', borderRadius: '10px', padding: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--tone-success-fg)', textTransform: 'uppercase' }}>Champions</span>
                <span style={{ background: '#047857', color: '#fff', fontSize: '12px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px' }}>
                  {accounts.rfmSummary.champions.count} ACCOUNTS
                </span>
              </div>
              <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-success-fg)', marginTop: '6px' }}>
                {formatMoney(accounts.rfmSummary.champions.totalRevenue, 'INR')}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                {accounts.rfmSummary.champions.description}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: 600, marginTop: '8px', borderTop: '1px dashed var(--tone-success-border)', paddingTop: '6px' }}>
                <em>Play:</em> {accounts.rfmSummary.champions.play}
              </div>
            </div>

            <div style={{ background: 'var(--tone-info-bg)', border: '1px solid var(--tone-info-border)', borderRadius: '10px', padding: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--tone-info-fg)', textTransform: 'uppercase' }}>Loyal Customers</span>
                <span style={{ background: '#1d4ed8', color: '#fff', fontSize: '12px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px' }}>
                  {accounts.rfmSummary.loyal.count} ACCOUNTS
                </span>
              </div>
              <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-info-fg)', marginTop: '6px' }}>
                {formatMoney(accounts.rfmSummary.loyal.totalRevenue, 'INR')}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                {accounts.rfmSummary.loyal.description}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: 600, marginTop: '8px', borderTop: '1px dashed var(--tone-info-border)', paddingTop: '6px' }}>
                <em>Play:</em> {accounts.rfmSummary.loyal.play}
              </div>
            </div>

            <div style={{ background: 'var(--tone-purple-bg)', border: '1px solid var(--tone-purple-border)', borderRadius: '10px', padding: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--tone-purple-fg)', textTransform: 'uppercase' }}>Potential Loyalists</span>
                <span style={{ background: '#6d28d9', color: '#fff', fontSize: '12px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px' }}>
                  {accounts.rfmSummary.potential.count} ACCOUNTS
                </span>
              </div>
              <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-purple-fg)', marginTop: '6px' }}>
                {formatMoney(accounts.rfmSummary.potential.totalRevenue, 'INR')}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                {accounts.rfmSummary.potential.description}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: 600, marginTop: '8px', borderTop: '1px dashed var(--tone-purple-border)', paddingTop: '6px' }}>
                <em>Play:</em> {accounts.rfmSummary.potential.play}
              </div>
            </div>

            <div style={{ background: 'var(--tone-danger-bg)', border: '1px solid var(--tone-danger-border)', borderRadius: '10px', padding: '14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--tone-danger-fg)', textTransform: 'uppercase' }}>At Risk (RTO Flagged)</span>
                <span style={{ background: '#b91c1c', color: '#fff', fontSize: '12px', fontWeight: 800, padding: '2px 6px', borderRadius: '4px' }}>
                  {accounts.rfmSummary.atRisk.count} ACCOUNTS
                </span>
              </div>
              <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-danger-fg)', marginTop: '6px' }}>
                {formatMoney(accounts.rfmSummary.atRisk.totalRevenue, 'INR')}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                {accounts.rfmSummary.atRisk.description}
              </div>
              <div style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: 600, marginTop: '8px', borderTop: '1px dashed var(--tone-danger-border)', paddingTop: '6px' }}>
                <em>Play:</em> {accounts.rfmSummary.atRisk.play}
              </div>
            </div>
          </div>

          {/* Top Accounts Table */}
          <Panel>
            <PanelHeading
              title="Customer Account Intelligence & Strategic Retention"
              eyebrow="Account Portfolio"
              action={
                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    aria-label="Filter customer cohorts"
                    className="table-search-input"
                    style={{ width: 'auto' }}
                    value={accountSegmentFilter}
                    onChange={(e) => setAccountSegmentFilter(e.target.value)}
                  >
                    <option value="ALL">All Cohorts ({accounts.topAccounts.length})</option>
                    <option value="CHAMPION">Champions</option>
                    <option value="LOYAL">Loyal Customers</option>
                    <option value="POTENTIAL">Potential Loyalists</option>
                    <option value="AT_RISK">At Risk (RTO)</option>
                    <option value="CANNOT_LOSE">Cannot Lose Them</option>
                    <option value="NEW">New Customers</option>
                  </select>
                  <input
                    type="text"
                    aria-label="Search customer accounts by name, phone, or city"
                    placeholder="Search name, phone, city…"
                    className="table-search-input"
                    value={accountSearch}
                    onChange={(e) => setAccountSearch(e.target.value)}
                  />
                  <button type="button" className="btn-table-action" onClick={exportAccountsCsv}>
                    <Icon name="download" size={14} />
                    <span>Download CSV</span>
                  </button>
                </div>
              }
            />
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <SortTh label="Customer Name & Contact" sortKey="name" sort={accountSort.sort} onSort={accountSort.toggle} />
                    <SortTh label="Location" sortKey="state" sort={accountSort.sort} onSort={accountSort.toggle} />
                    <SortTh label="Orders (Del / RTO)" sortKey="orderCount" sort={accountSort.sort} onSort={accountSort.toggle} style={{ textAlign: 'center' }} />
                    <SortTh label="Lifetime GMV" sortKey="lifetimeGross" sort={accountSort.sort} onSort={accountSort.toggle} numeric />
                    <th style={{ textAlign: 'center' }}>Health</th>
                    <SortTh label="Cohort" sortKey="segment" sort={accountSort.sort} onSort={accountSort.toggle} />
                    <th style={{ minWidth: '220px' }}>Account Strategy Play (/agency-account-strategist)</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAccounts.length === 0 && <tr><td colSpan={7} className="table-empty">No customer accounts match this view.</td></tr>}
                  {accountSort.sorted.map((a: CustomerAccountItem) => (
                    <tr key={a.accountKey ?? a.phone}>
                      <td>
                        <div style={{ fontWeight: 700, color: 'var(--ink)' }}>{a.name}</div>
                        <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
                          <code>{a.phone}</code>
                          {a.email ? ` · ${a.email}` : ''}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontSize: '12px', fontWeight: 600 }}>{a.city}</div>
                        <div style={{ fontSize: '12px', color: 'var(--muted)' }}>{a.state}</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'center' }}>
                        <strong>{a.orderCount}</strong>
                        <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                          {' '}(<span style={{ color: 'var(--tone-success-fg)' }}>{a.deliveredCount} del</span>
                          {a.rtoCount > 0 ? <span style={{ color: 'var(--tone-danger-fg)' }}>, {a.rtoCount} rto</span> : null})
                        </span>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 800, color: 'var(--ink)' }}>
                        {formatMoney(a.lifetimeGross, 'INR')}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 8px',
                            borderRadius: '12px',
                            fontSize: '12px',
                            fontWeight: 800,
                            background:
                              a.healthScore === 'GREEN' ? 'var(--tone-success-bg)' : a.healthScore === 'YELLOW' ? 'var(--tone-warning-bg)' : 'var(--tone-danger-bg)',
                            color:
                              a.healthScore === 'GREEN' ? 'var(--tone-success-fg)' : a.healthScore === 'YELLOW' ? 'var(--tone-warning-fg)' : 'var(--tone-danger-fg)',
                          }}
                        >
                          {a.healthScore}
                        </span>
                      </td>
                      <td>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '3px 8px',
                            borderRadius: '6px',
                            fontSize: '12px',
                            fontWeight: 700,
                            background: 'var(--surface-elevated)',
                            color: 'var(--ink-secondary)',
                          }}
                        >
                          {a.segment}
                        </span>
                      </td>
                      <td style={{ fontSize: '12px', color: 'var(--ink)' }}>
                        {a.recommendedPlay}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      )}

      {/* TAB 5: Report Distribution & Audit Trail (/agency-report-distribution-agent) */}
      {activeTab === 'distribution' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Automated Distribution Schedules */}
          {schedule && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '14px' }}>
              <div style={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '10px', padding: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--tone-info-fg)', textTransform: 'uppercase' }}>
                    DAILY TERRITORY SCHEDULE
                  </span>
                  <span className="tone-chip tone-chip--success">
                    {schedule.dailyReport.status}
                  </span>
                </div>
                <div style={{ fontSize: '16px', fontWeight: 800, color: 'var(--ink)', marginTop: '6px' }}>
                  {schedule.dailyReport.name}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
                  <strong>Cadence:</strong> {schedule.dailyReport.humanSchedule} (<code>{schedule.dailyReport.cron}</code>)
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                  <strong>Target Audience:</strong> {schedule.dailyReport.targetAudience}
                </div>
              </div>

              <div style={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '10px', padding: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '12px', fontWeight: 800, color: 'var(--tone-purple-fg)', textTransform: 'uppercase' }}>
                    WEEKLY EXECUTIVE SCHEDULE
                  </span>
                  <span className="tone-chip tone-chip--success">
                    {schedule.weeklyReport.status}
                  </span>
                </div>
                <div style={{ fontSize: '16px', fontWeight: 800, color: 'var(--ink)', marginTop: '6px' }}>
                  {schedule.weeklyReport.name}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
                  <strong>Cadence:</strong> {schedule.weeklyReport.humanSchedule} (<code>{schedule.weeklyReport.cron}</code>)
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '2px' }}>
                  <strong>Target Audience:</strong> {schedule.weeklyReport.targetAudience}
                </div>
              </div>

              <div style={{ background: 'var(--surface-elevated)', border: '1px solid var(--line)', borderRadius: '10px', padding: '16px' }}>
                <div style={{ fontSize: '12px', fontWeight: 800, color: 'var(--muted)', textTransform: 'uppercase' }}>
                  DISTRIBUTION AGENT AUDIT STATUS
                </div>
                <div style={{ fontSize: '20px', fontWeight: 900, color: 'var(--ink)', marginTop: '6px' }}>
                  {schedule.totalDistributionsCount} Dispatches Logged
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
                  Last run: {schedule.lastDistribution ? `${schedule.lastDistribution.recipient} (${new Date(schedule.lastDistribution.timestamp).toLocaleDateString()})` : 'Never'}
                </div>
              </div>
            </div>
          )}

          {/* On-Demand Report Distribution Form */}
          <Panel>
            <PanelHeading
              title="Manual & On-Demand Report Distribution"
              eyebrow="Instant Trigger"
            />
            <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px' }}>
                <div>
                  <label htmlFor="dist-recipient-email" style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: 'var(--ink-secondary)', marginBottom: '6px' }}>
                    Recipient Email Address
                  </label>
                  <input
                    id="dist-recipient-email"
                    type="email"
                    className="table-search-input"
                    style={{ width: '100%' }}
                    value={distRecipient}
                    onChange={(e) => setDistRecipient(e.target.value)}
                    placeholder="e.g. accounts@youthnic.com"
                  />
                  <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className="tool-pill-btn"
                      onClick={() => {
                        setDistRecipient('accounts@youthnic.com')
                        setDistRecipientName('Finance & Accounts')
                      }}
                    >
                      Accounts
                    </button>
                    <button
                      type="button"
                      className="tool-pill-btn"
                      onClick={() => {
                        setDistRecipient('management@youthnic.com')
                        setDistRecipientName('Executive Leadership')
                      }}
                    >
                      Leadership
                    </button>
                    <button
                      type="button"
                      className="tool-pill-btn"
                      onClick={() => {
                        setDistRecipient('ops@youthnic.com')
                        setDistRecipientName('Operations Lead')
                      }}
                    >
                      Operations
                    </button>
                  </div>
                </div>

                <div>
                  <label htmlFor="dist-recipient-name" style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: 'var(--ink-secondary)', marginBottom: '6px' }}>
                    Recipient Name / Department
                  </label>
                  <input
                    id="dist-recipient-name"
                    type="text"
                    className="table-search-input"
                    style={{ width: '100%' }}
                    value={distRecipientName}
                    onChange={(e) => setDistRecipientName(e.target.value)}
                    placeholder="e.g. Finance & Accounts Desk"
                  />
                </div>

                <div>
                  <label htmlFor="dist-report-package" style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: 'var(--ink-secondary)', marginBottom: '6px' }}>
                    Report Package
                  </label>
                  <select
                    id="dist-report-package"
                    className="table-search-input"
                    style={{ width: '100%' }}
                    value={distReportType}
                    onChange={(e: any) => setDistReportType(e.target.value)}
                  >
                    <option value="EXECUTIVE_PL_DIGEST">Executive Business Intelligence & P&L Digest</option>
                    <option value="CUSTOMER_ACCOUNTS_DIGEST">Customer Accounts & RFM Expansion Analysis</option>
                    <option value="TERRITORY_LOGISTICS_DIGEST">Territory Distribution & Courier Logistics</option>
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="dist-notes" style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: 'var(--ink-secondary)', marginBottom: '6px' }}>
                  Executive Context / Custom Notes (Optional)
                </label>
                <textarea
                  id="dist-notes"
                  className="table-search-input"
                  style={{ width: '100%', minHeight: '60px', resize: 'vertical' }}
                  value={distNotes}
                  onChange={(e) => setDistNotes(e.target.value)}
                  placeholder="Add any strategic guidance or highlights for this report distribution run…"
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="button button-primary"
                  disabled={distributeMutation.isPending || !distRecipient.trim()}
                  onClick={() => {
                    distributeMutation.mutate({
                      recipientEmail: distRecipient.trim(),
                      recipientName: distRecipientName.trim() || undefined,
                      reportType: distReportType,
                      notes: distNotes.trim() || undefined,
                    })
                  }}
                >
                  <Icon name="mail" size={15} />
                  <span>{distributeMutation.isPending ? 'Distributing Report…' : 'Send Report to Email Now'}</span>
                </button>

                <button
                  type="button"
                  className="button button-secondary"
                  disabled={distributeMutation.isPending}
                  onClick={() => {
                    distributeMutation.mutate({
                      recipientEmail: 'management@youthnic.com',
                      recipientName: 'Executive Team',
                      reportType: 'EXECUTIVE_PL_DIGEST',
                      notes: 'Manual trigger of scheduled weekly company-wide roll-up.',
                    })
                  }}
                >
                  <Icon name="refresh" size={14} />
                  <span>Trigger Scheduled Distribution Now</span>
                </button>
              </div>
            </div>
          </Panel>

          {/* Distribution History Audit Log Table */}
          <Panel>
            <PanelHeading
              title="Distribution Audit Trail & Compliance Log"
              eyebrow="Activity Ledger"
              action={
                <button type="button" className="btn-table-action" onClick={() => refetchHistory()}>
                  <Icon name="refresh" size={14} />
                  <span>Refresh Ledger</span>
                </button>
              }
            />
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date & Timestamp</th>
                    <th>Recipient</th>
                    <th>Report Subject</th>
                    <th style={{ textAlign: 'center' }}>Delivery Status</th>
                    <th>Scope / Mode</th>
                  </tr>
                </thead>
                <tbody>
                  {(!historyData?.history || historyData.history.length === 0) ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted)' }}>
                        No reports distributed yet. Click "Send Report to Email Now" above to trigger your first distribution.
                      </td>
                    </tr>
                  ) : (
                    historyData.history.map((log) => (
                      <tr key={log.id}>
                        <td className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                          {new Date(log.sentAt || log.createdAt).toLocaleString()}
                        </td>
                        <td>
                          <div style={{ fontWeight: 700, color: 'var(--ink)' }}>{log.recipientName}</div>
                          <div style={{ fontSize: '12px', color: 'var(--muted)' }}>{log.recipientEmail}</div>
                        </td>
                        <td style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink)' }}>
                          {log.subject}
                        </td>
                        <td style={{ textAlign: 'center' }}>
                          <span
                            className={`tone-chip ${log.status === 'SENT' ? 'tone-chip-success' : log.status === 'SIMULATED' ? 'tone-chip-info' : 'tone-chip-danger'}`}
                          >
                            {log.status}
                          </span>
                        </td>
                        <td style={{ fontSize: '12px', color: 'var(--muted)' }}>
                          <code>{log.metadata?.reportType || 'EXECUTIVE_DIGEST'}</code>
                          {log.metadata?.mode ? ` · ${log.metadata.mode}` : ''}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Panel>
        </div>
      )}

      {/* TAB 6: Account Team Report (Monthly Pack ZIP & Checks) */}
      {activeTab === 'account-team' && (() => {
        const packData = packChecksQuery.data
        const failedCount = packData ? packData.checks.filter((c) => !c.passed).length : 0
        const rollRows = packData
          ? ([
              ['Opening outstanding', packData.roll.opening],
              ['+ Sales (delivered)', packData.roll.sales],
              ['− Returns', packData.roll.returns],
              ['− Deductions from payouts', packData.roll.deductions],
              ['− Payments received (net of refunds)', packData.roll.receipts],
              ['= Closing outstanding', packData.roll.closing],
            ] as Array<[string, number]>)
          : []

        return (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
            <Panel>
              <PanelHeading
                eyebrow={`Account Team Report · Scheduled ${packData?.reportDay ?? 12}th of every month (09:00 IST)`}
                title={packData ? `Monthly Accounts Pack · ${packData.label}` : `Monthly Accounts Pack · ${packMonth || 'Select Month'}`}
                action={
                  <div style={{ display: 'flex', gap: '10px', alignItems: 'flex-end', flexWrap: 'wrap' }}>
                    <FormField label="Select month" htmlFor="account-team-report-month">
                      <input
                        id="account-team-report-month"
                        type="month"
                        placeholder="YYYY-MM"
                        value={packMonth}
                        onChange={(e) => setPackMonth(e.target.value)}
                      />
                    </FormField>
                    <Button
                      type="button"
                      className="button-primary"
                      loading={packZipMutation.isPending}
                      disabled={!isValidPackMonth}
                      onClick={() => packZipMutation.mutate()}
                    >
                      <Icon name="download" size={14} />
                      <span>Download ZIP</span>
                    </Button>
                    <Button
                      type="button"
                      className="button-secondary"
                      loading={sendPackMutation.isPending}
                      disabled={!isValidPackMonth || !packData}
                      onClick={confirmSendPack}
                    >
                      <Icon name="mail" size={14} />
                      <span>Send to Account Team</span>
                    </Button>
                  </div>
                }
              />

              {!isValidPackMonth && (
                <ErrorBox message="Select a valid month in YYYY-MM format to preview checks and download the Account Team Report ZIP." />
              )}
              {isValidPackMonth && packChecksQuery.isLoading && (
                <LoadingState label={`Building the six reports and running reconciliation checks for ${packMonth}…`} />
              )}
              {isValidPackMonth && packChecksQuery.isError && (
                <ErrorBox
                  message={apiError(packChecksQuery.error)}
                  onRetry={() => packChecksQuery.refetch()}
                />
              )}

              {packData && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          padding: '4px 10px',
                          borderRadius: '999px',
                          fontSize: '12px',
                          fontWeight: 700,
                          background: packData.passed ? 'var(--tone-success-bg)' : 'var(--tone-danger-bg)',
                          color: packData.passed ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)',
                        }}
                      >
                        {packData.passed ? 'All 7 checks passed' : `${failedCount} check(s) failed`}
                      </span>
                      <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                        {packData.counts.sales} sales · {packData.counts.returns} returns · {packData.counts.charges} charges
                      </span>
                    </div>
                    <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                      File: <code>Youthnic-Accounts-Pack-{packData.month}.zip</code>
                    </span>
                  </div>

                  <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: '6px', fontSize: '13px' }}>
                    {packData.checks.map((c) => (
                      <li key={c.id} style={{ display: 'flex', gap: '8px', alignItems: 'baseline' }}>
                        <strong style={{ color: c.passed ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)', minWidth: '40px' }}>
                          {c.passed ? 'PASS' : 'FAIL'}
                        </strong>
                        <span>
                          {c.name}
                          <span style={{ color: 'var(--muted)' }}> · {c.detail}</span>
                        </span>
                      </li>
                    ))}
                  </ul>

                  {packData.warnings.length > 0 && (
                    <ul style={{ margin: '4px 0 0', paddingLeft: '18px', fontSize: '12px', color: 'var(--muted)' }}>
                      {packData.warnings.map((w) => <li key={w}>{w}</li>)}
                    </ul>
                  )}

                  <p style={{ margin: 0, fontSize: '12px', color: 'var(--muted)' }}>
                    {packData.status.sent
                      ? `Sent to the accounts team on ${formatDate(packData.status.sent.sentAt)} (${packData.status.sent.to.join(', ')})${packData.status.sent.forced ? ', with failed checks' : ''}.`
                      : packData.status.held
                        ? `Held on ${formatDate(packData.status.held.heldAt)}: sent to ${packData.status.held.to.join(', ')} for review, not to the accounts team.`
                        : `Not sent yet. Goes out automatically on the ${packData.reportDay}th at 09:00 IST to ${packData.recipients.to.join(', ')}${packData.recipients.cc.length ? ` (CC ${packData.recipients.cc.join(', ')})` : ''}; if a check fails it is held and sent to ${packData.recipients.hold.join(', ')} only.`}
                  </p>
                </div>
              )}
            </Panel>

            {packData && packData.gapItems && packData.gapItems.length > 0 && (
              <Panel className="table-panel">
                <PanelHeading
                  eyebrow="Reconciliation Blockers"
                  title={`Actionable Data Gaps (${packData.gapItems.length})`}
                  action={
                    <Link to="/remittance" className="button button-secondary button-small">
                      <Icon name="external" size={13} />
                      <span>Upload Missing Reports on Payments &amp; Remittance</span>
                    </Link>
                  }
                />
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Area</th>
                        <th>Order No</th>
                        <th>Reference</th>
                        <th>Issue</th>
                        <th style={{ textAlign: 'right' }}>Amount (₹)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {packData.gapItems.map((g, idx) => (
                        <tr key={`${g.area}-${g.orderNo}-${g.reference}-${idx}`}>
                          <td><strong>{g.area}</strong></td>
                          <td className="mono">{g.orderNo}</td>
                          <td className="mono">{g.reference || '—'}</td>
                          <td>{g.issue}</td>
                          <td className="amount-cell">{g.amount === null ? '—' : formatMoney(g.amount, 'INR')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '16px' }}>
              <Panel>
                <PanelHeading eyebrow="Individual Reports" title="Download one Excel file (.xlsx)" />
                <div style={{ display: 'grid', gap: '10px' }}>
                  {PACK_FILE_NAMES.map((name, i) => (
                    <div key={name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '13px' }}>
                      <span>{String(i + 1).padStart(2, '0')} · {PACK_FILE_LABELS[i]}</span>
                      <Button
                        type="button"
                        className="button-secondary button-small"
                        disabled={!isValidPackMonth}
                        loading={packFileMutation.isPending && packFileMutation.variables === i + 1}
                        onClick={() => packFileMutation.mutate(i + 1)}
                      >
                        <Icon name="download" size={13} />
                        <span>.xlsx</span>
                      </Button>
                    </div>
                  ))}
                </div>
              </Panel>

              <Panel>
                <PanelHeading eyebrow="Reconciliation" title="Roll-forward summary" />
                {packData ? (
                  <table className="data-table">
                    <tbody>
                      {rollRows.map(([label, value]) => (
                        <tr key={label}>
                          <td style={{ fontWeight: label.startsWith('=') ? 700 : 400 }}>{label}</td>
                          <td className="amount-cell" style={{ fontWeight: label.startsWith('=') ? 700 : 400 }}>{formatMoney(value, 'INR')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p style={{ fontSize: '13px', color: 'var(--muted)', margin: 0 }}>
                    {isValidPackMonth ? 'Waiting for the monthly reconciliation checks…' : 'Select a valid month to view roll-forward totals.'}
                  </p>
                )}
              </Panel>
            </div>
          </div>
        )
      })()}

      {/* Modal to Preview Sent HTML if needed */}
      {previewLogHtml && (
        <div
          className="modal-backdrop"
          onClick={() => setPreviewLogHtml(null)}
        >
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="Report HTML Preview"
            style={{
              maxWidth: '750px',
              width: '100%',
              maxHeight: '90vh',
              overflowY: 'auto',
              padding: '24px',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', gap: '12px' }}>
              <h3 style={{ margin: 0, color: 'var(--ink)' }}>Report HTML Preview</h3>
              <button type="button" className="modal-close-btn" aria-label="Close modal" onClick={() => setPreviewLogHtml(null)}>
                <Icon name="close" size={18} />
              </button>
            </div>
            <div style={{ background: '#ffffff', color: '#0f172a', borderRadius: '8px', padding: '12px' }} dangerouslySetInnerHTML={{ __html: previewLogHtml }} />
          </div>
        </div>
      )}
    </div>
  )
}
