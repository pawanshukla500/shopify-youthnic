import { useState, useMemo, useEffect, useRef } from 'react'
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
import { downloadSafeCsv, formatDate, formatMoney } from '../shared/lib'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { MonthlyFinancialBarChart } from '../components/SaleorOverviewCharts'
import { Button, ErrorBox, FormField, Icon, LoadingState, PageIntro, Panel, PanelHeading, SortTh, useDocumentTitle, useTableSort, useToast } from '../components/UI'
import type { CustomerAccountItem } from '../shared/types'

type ActiveTab = 'monthly' | 'courier' | 'state' | 'accounts' | 'distribution' | 'account-team'
type DatePreset = 'all' | 'this_month' | 'last_3m' | 'last_6m' | 'custom'

const PACK_FILE_LABELS = ['Sales (state-wise)', 'Returns (state-wise)', 'Net sales (state-wise)', 'Other charges', 'Order level', 'Reconciliation']

function istTodayStr(): string {
  return new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)
}

function defaultAccountReportMonth(): string {
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000)
  const year = ist.getUTCMonth() === 0 ? ist.getUTCFullYear() - 1 : ist.getUTCFullYear()
  const month = ist.getUTCMonth() === 0 ? 12 : ist.getUTCMonth()
  return `${year}-${String(month).padStart(2, '0')}`
}

function presetDates(preset: DatePreset): { startDate?: string; endDate?: string } {
  if (preset === 'all') return {}
  const today = istTodayStr()
  const [y, m] = today.split('-').map(Number)
  if (preset === 'this_month') {
    return { startDate: `${y}-${String(m).padStart(2, '0')}-01`, endDate: today }
  }
  const shift = preset === 'last_3m' ? -2 : -5
  const startD = new Date(Date.UTC(y, m - 1 + shift, 1))
  const startStr = `${startD.getUTCFullYear()}-${String(startD.getUTCMonth() + 1).padStart(2, '0')}-01`
  return { startDate: startStr, endDate: today }
}

const fmtInt = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-IN')

export function Analytics() {
  useDocumentTitle('Reports & Analytics')
  const toast = useToast()
  const queryClient = useQueryClient()
  const [activeTab, setActiveTab] = useState<ActiveTab>('monthly')
  const [stateSearch, setStateSearch] = useState('')

  // Global IST Date Filter + Date Basis + Empty Month Toggle (applies to Tabs 1-4)
  const [datePreset, setDatePreset] = useState<DatePreset>('all')
  const [customStart, setCustomStart] = useState(() => `${istTodayStr().slice(0, 7)}-01`)
  const [customEnd, setCustomEnd] = useState(istTodayStr)
  const [dateBasis, setDateBasis] = useState<'order' | 'delivery'>('order')
  const [includeEmptyMonths, setIncludeEmptyMonths] = useState(false)

  // Account Strategist Server-Side Filters & Pagination
  const [accountSearch, setAccountSearch] = useState('')
  const debouncedAccountSearch = useDebouncedValue(accountSearch, 250)
  const [accountSegmentFilter, setAccountSegmentFilter] = useState<string>('ALL')
  const [accountsPage, setAccountsPage] = useState(1)
  const [exportingAccounts, setExportingAccounts] = useState(false)

  useEffect(() => {
    setAccountsPage(1)
  }, [debouncedAccountSearch, accountSegmentFilter, datePreset, customStart, customEnd, dateBasis])

  // Account Team Report (Monthly Pack) State
  const [packMonth, setPackMonth] = useState<string>(defaultAccountReportMonth)
  const isValidPackMonth = /^\d{4}-\d{2}$/.test(packMonth)

  // Report Distribution Form State (on-demand only — no daily/weekly crons)
  const [distRecipient, setDistRecipient] = useState('accounts@youthnic.com')
  const [distRecipientName, setDistRecipientName] = useState('Accounts & Finance')
  const [distReportType, setDistReportType] = useState<
    'EXECUTIVE_PL_DIGEST' | 'CUSTOMER_ACCOUNTS_DIGEST' | 'TERRITORY_LOGISTICS_DIGEST'
  >('EXECUTIVE_PL_DIGEST')
  const [distNotes, setDistNotes] = useState('')
  const [previewLogHtml, setPreviewLogHtml] = useState<string | null>(null)
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null)
  const previewDialogRef = useRef<HTMLDivElement | null>(null)
  const previewCloseBtnRef = useRef<HTMLButtonElement | null>(null)
  const closePreviewModal = () => {
    setPreviewLogHtml(null)
    requestAnimationFrame(() => previewTriggerRef.current?.focus())
  }

  useEffect(() => {
    if (!previewLogHtml) return
    const dialog = previewDialogRef.current
    previewCloseBtnRef.current?.focus()
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closePreviewModal()
        return
      }
      if (e.key === 'Tab' && dialog) {
        const focusables = dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
        if (!focusables.length) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [previewLogHtml])

  const activeRange = useMemo(() => {
    if (datePreset === 'custom') {
      if (customStart && customEnd && customStart <= customEnd) {
        return { startDate: customStart, endDate: customEnd }
      }
      return {}
    }
    return presetDates(datePreset)
  }, [datePreset, customStart, customEnd])

  const customRangeInvalid = datePreset === 'custom' && Boolean(customStart && customEnd && customStart > customEnd)

  const analyticsParams = useMemo(
    () => ({
      ...activeRange,
      dateBasis,
      includeEmptyMonths,
      accountsSearch: debouncedAccountSearch || undefined,
      accountsSegment: accountSegmentFilter !== 'ALL' ? accountSegmentFilter : undefined,
      accountsPage,
      accountsLimit: 50,
    }),
    [activeRange, dateBasis, includeEmptyMonths, debouncedAccountSearch, accountSegmentFilter, accountsPage]
  )

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    queryKey: ['analytics-report', analyticsParams],
    queryFn: () => getAnalyticsReport(analyticsParams),
    enabled: !customRangeInvalid,
    staleTime: 60_000,
  })

  const { data: historyData, refetch: refetchHistory } = useQuery({
    queryKey: ['distribution-history'],
    queryFn: () => getDistributionHistory(50),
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
      toast.toast('error', apiError(err))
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

  const stateTotals = useMemo(() => {
    if (!filteredStates.length) return null
    const orderCount = filteredStates.reduce((s, r) => s + r.orderCount, 0)
    const totalQty = filteredStates.reduce((s, r) => s + (r.totalQty ?? 0), 0)
    const grossRevenue = filteredStates.reduce((s, r) => s + r.grossRevenue, 0)
    const prepaidCount = filteredStates.reduce((s, r) => s + r.prepaidCount, 0)
    const codCount = filteredStates.reduce((s, r) => s + r.codCount, 0)
    const deliveredCount = filteredStates.reduce((s, r) => s + r.deliveredCount, 0)
    const cancelledCount = filteredStates.reduce((s, r) => s + (r.cancelledCount ?? 0), 0)
    const rtoCount = filteredStates.reduce((s, r) => s + r.rtoCount, 0)
    const customerReturnCount = filteredStates.reduce((s, r) => s + (r.customerReturnCount ?? 0), 0)
    const citiesCount = filteredStates.reduce((s, r) => s + r.citiesCount, 0)
    return {
      orderCount,
      totalQty,
      grossRevenue,
      prepaidCount,
      codCount,
      prepaidPercent: orderCount > 0 ? Math.round((prepaidCount / orderCount) * 1000) / 10 : 0,
      deliveredCount,
      cancelledCount,
      rtoCount,
      customerReturnCount,
      rtoRate: orderCount > 0 ? Math.round((rtoCount / orderCount) * 1000) / 10 : 0,
      citiesCount,
    }
  }, [filteredStates])

  // Monthly summary row (verifies horizontal & vertical reconciliation)
  const monthlySummary = useMemo(() => {
    const list = data?.monthlyReport ?? []
    if (!list.length) return null

    const noOfOrders = list.reduce((s, m) => s + m.noOfOrders, 0)
    const prepaidCount = list.reduce((s, m) => s + m.prepaidCount, 0)
    const codCount = list.reduce((s, m) => s + (m.codCount ?? (m.noOfOrders - m.prepaidCount)), 0)
    const grossAmount = list.reduce((s, m) => s + m.grossAmount, 0)
    const grossQty = list.reduce((s, m) => s + m.grossQty, 0)
    const discounts = list.reduce((s, m) => s + (m.discounts ?? 0), 0)
    const shippingCollected = list.reduce((s, m) => s + (m.shippingCollected ?? 0), 0)
    const taxAmount = list.reduce((s, m) => s + (m.taxAmount ?? 0), 0)
    const deliveredCount = list.reduce((s, m) => s + (m.deliveredCount ?? 0), 0)
    const deliveredQty = list.reduce((s, m) => s + (m.deliveredQty ?? 0), 0)
    const deliveredAmount = list.reduce((s, m) => s + (m.deliveredAmount ?? 0), 0)
    const openCount = list.reduce((s, m) => s + (m.openCount ?? 0), 0)
    const openQty = list.reduce((s, m) => s + (m.openQty ?? 0), 0)
    const openAmount = list.reduce((s, m) => s + (m.openAmount ?? 0), 0)
    const cancelledCount = list.reduce((s, m) => s + (m.cancelledCount ?? 0), 0)
    const cancelledQty = list.reduce((s, m) => s + (m.cancelledQty ?? 0), 0)
    const cancelledAmount = list.reduce((s, m) => s + (m.cancelledAmount ?? 0), 0)
    const rtoCount = list.reduce((s, m) => s + (m.rtoCount ?? 0), 0)
    const rtoQty = list.reduce((s, m) => s + (m.rtoQty ?? 0), 0)
    const rtoAmount = list.reduce((s, m) => s + (m.rtoAmount ?? 0), 0)
    const customerReturnCount = list.reduce((s, m) => s + (m.customerReturnCount ?? 0), 0)
    const customerReturnQty = list.reduce((s, m) => s + (m.customerReturnQty ?? 0), 0)
    const customerReturnAmount = list.reduce((s, m) => s + (m.customerReturnAmount ?? 0), 0)
    const exchangeCount = list.reduce((s, m) => s + (m.exchangeCount ?? 0), 0)
    const exchangeQty = list.reduce((s, m) => s + (m.exchangeQty ?? 0), 0)
    const shippingCostF = list.reduce((s, m) => s + m.shippingCostF, 0)
    const shippingCostR = list.reduce((s, m) => s + m.shippingCostR, 0)
    const codCollectionFee = list.reduce((s, m) => s + m.codCollectionFee, 0)
    const paymentGatewayFee = list.reduce((s, m) => s + m.paymentGatewayFee, 0)
    const receivedPayment = list.reduce((s, m) => s + m.receivedPayment, 0)
    const pendingPayment = list.reduce((s, m) => s + (m.pendingPayment ?? 0), 0)
    const reconciledOrders = deliveredCount + openCount + cancelledCount + rtoCount + customerReturnCount
    const reconciledQty = deliveredQty + openQty + cancelledQty + rtoQty + customerReturnQty

    return {
      noOfOrders,
      prepaidCount,
      codCount,
      prepaidPercent: noOfOrders > 0 ? Math.round((prepaidCount / noOfOrders) * 1000) / 10 : 0,
      grossAmount,
      grossQty,
      discounts,
      shippingCollected,
      taxAmount,
      deliveredCount,
      deliveredQty,
      deliveredAmount,
      openCount,
      openQty,
      openAmount,
      cancelledCount,
      cancelledQty,
      cancelledAmount,
      rtoCount,
      rtoQty,
      rtoAmount,
      customerReturnCount,
      customerReturnQty,
      customerReturnAmount,
      exchangeCount,
      exchangeQty,
      shippingCostF,
      shippingCostR,
      codCollectionFee,
      paymentGatewayFee,
      receivedPayment,
      pendingPayment,
      reconciledOrders,
      reconciledQty,
    }
  }, [data?.monthlyReport])

  // Courier summary row
  const courierSummary = useMemo(() => {
    const list = data?.courierReport ?? []
    if (!list.length) return null

    const totalOrders = list.reduce((sum, c) => sum + c.totalOrders, 0)
    const totalQty = list.reduce((sum, c) => sum + (c.totalQty ?? 0), 0)
    const deliveredOrders = list.reduce((sum, c) => sum + (c.deliveredOrders ?? 0), 0)
    const inTransitOrders = list.reduce((sum, c) => sum + (c.inTransitOrders ?? 0), 0)
    const totalRtoOrders = list.reduce((sum, c) => sum + c.totalRtoOrders, 0)
    const customerReturnOrders = list.reduce((sum, c) => sum + (c.customerReturnOrders ?? 0), 0)
    const forwardFreight = list.reduce((sum, c) => sum + (c.forwardFreight ?? 0), 0)
    const rtoFreight = list.reduce((sum, c) => sum + (c.rtoFreight ?? 0), 0)
    const totalCost = list.reduce((sum, c) => sum + c.totalCost, 0)
    const avgPerOrderAmount = totalOrders > 0 ? Math.round((totalCost / totalOrders) * 100) / 100 : 0
    const rtoPercent = totalOrders > 0 ? Math.round((totalRtoOrders / totalOrders) * 1000) / 10 : 0

    return {
      totalOrders,
      totalQty,
      deliveredOrders,
      inTransitOrders,
      totalRtoOrders,
      customerReturnOrders,
      forwardFreight,
      rtoFreight,
      totalCost,
      avgPerOrderAmount,
      rtoPercent,
    }
  }, [data?.courierReport])

  // Safe RFC-4180 + formula-neutralized CSV Exporters
  const exportMonthlyCsv = () => {
    const list = data?.monthlyReport ?? []
    if (!list.length) return

    const headers = [
      'Month (IST)',
      'Period Status',
      'Total Orders',
      'Total Qty',
      'Prepaid Orders',
      'COD Orders',
      'Prepaid %',
      'Delivered Orders',
      'Delivered Qty',
      'Open / NDR Orders',
      'Open / NDR Qty',
      'Cancel Orders',
      'Cancel Qty',
      'RTO Orders',
      'RTO Qty',
      'Customer Return Orders',
      'Customer Return Qty',
      'Exchanges (Sep, ₹0)',
      'Exchange Qty',
      'Gross Sales (INR)',
      'Discounts (INR)',
      'Shipping Collected (INR)',
      'Tax (INR)',
      'Net Delivered Sales (INR)',
      'Forward Freight (INR)',
      'RTO / Reverse Freight (INR)',
      'Actual Freight %',
      'Gateway Fee (INR)',
      'Bank Received UTR (INR)',
      'Pending Payment (INR)',
    ]

    const rows: Array<Array<unknown>> = list.map((m) => [
      m.month,
      m.isMtd ? 'MTD' : 'Closed',
      m.noOfOrders,
      m.grossQty,
      m.prepaidCount,
      m.codCount ?? (m.noOfOrders - m.prepaidCount),
      `${m.prepaidPercent}%`,
      m.deliveredCount ?? 0,
      m.deliveredQty ?? 0,
      m.openCount ?? 0,
      m.openQty ?? 0,
      m.cancelledCount ?? 0,
      m.cancelledQty ?? 0,
      m.rtoCount ?? 0,
      m.rtoQty ?? 0,
      m.customerReturnCount ?? 0,
      m.customerReturnQty ?? 0,
      m.exchangeCount ?? 0,
      m.exchangeQty ?? 0,
      m.grossAmount.toFixed(2),
      (m.discounts ?? 0).toFixed(2),
      (m.shippingCollected ?? 0).toFixed(2),
      (m.taxAmount ?? 0).toFixed(2),
      (m.deliveredAmount ?? 0).toFixed(2),
      m.shippingCostF.toFixed(2),
      m.shippingCostR.toFixed(2),
      `${m.actualFreightCoveragePct ?? 0}%`,
      m.paymentGatewayFee.toFixed(2),
      m.receivedPayment.toFixed(2),
      (m.pendingPayment ?? 0).toFixed(2),
    ])

    if (monthlySummary) {
      rows.push([
        'TOTAL',
        '',
        monthlySummary.noOfOrders,
        monthlySummary.grossQty,
        monthlySummary.prepaidCount,
        monthlySummary.codCount,
        `${monthlySummary.prepaidPercent}%`,
        monthlySummary.deliveredCount,
        monthlySummary.deliveredQty,
        monthlySummary.openCount,
        monthlySummary.openQty,
        monthlySummary.cancelledCount,
        monthlySummary.cancelledQty,
        monthlySummary.rtoCount,
        monthlySummary.rtoQty,
        monthlySummary.customerReturnCount,
        monthlySummary.customerReturnQty,
        monthlySummary.exchangeCount,
        monthlySummary.exchangeQty,
        monthlySummary.grossAmount.toFixed(2),
        monthlySummary.discounts.toFixed(2),
        monthlySummary.shippingCollected.toFixed(2),
        monthlySummary.taxAmount.toFixed(2),
        monthlySummary.deliveredAmount.toFixed(2),
        monthlySummary.shippingCostF.toFixed(2),
        monthlySummary.shippingCostR.toFixed(2),
        '',
        monthlySummary.paymentGatewayFee.toFixed(2),
        monthlySummary.receivedPayment.toFixed(2),
        monthlySummary.pendingPayment.toFixed(2),
      ])
    }

    downloadSafeCsv(`youthnic_monthly_financial_report_${istTodayStr()}.csv`, headers, rows)
    toast.toast('success', 'Exported Monthly Financial Report to CSV!')
  }

  const exportCourierCsv = () => {
    const list = data?.courierReport ?? []
    if (!list.length) return

    const headers = [
      'Courier Name',
      'Shipped Orders',
      'Shipped Qty',
      'Delivered',
      'In-Transit / NDR',
      'RTO',
      'Customer Return',
      'RTO %',
      'Forward Freight (INR)',
      'RTO Freight (INR)',
      'Total Freight (INR)',
      'Avg / Shipment (INR)',
      'Actual Freight %',
    ]
    const rows: Array<Array<unknown>> = list.map((c) => [
      c.courierName,
      c.totalOrders,
      c.totalQty ?? 0,
      c.deliveredOrders ?? 0,
      c.inTransitOrders ?? 0,
      c.totalRtoOrders,
      c.customerReturnOrders ?? 0,
      `${c.rtoPercent}%`,
      (c.forwardFreight ?? 0).toFixed(2),
      (c.rtoFreight ?? 0).toFixed(2),
      c.totalCost.toFixed(2),
      c.avgPerOrderAmount.toFixed(2),
      `${c.actualFreightPct ?? 0}%`,
    ])

    if (courierSummary) {
      rows.push([
        'ALL COURIERS TOTAL',
        courierSummary.totalOrders,
        courierSummary.totalQty,
        courierSummary.deliveredOrders,
        courierSummary.inTransitOrders,
        courierSummary.totalRtoOrders,
        courierSummary.customerReturnOrders,
        `${courierSummary.rtoPercent}%`,
        courierSummary.forwardFreight.toFixed(2),
        courierSummary.rtoFreight.toFixed(2),
        courierSummary.totalCost.toFixed(2),
        courierSummary.avgPerOrderAmount.toFixed(2),
        '',
      ])
    }

    downloadSafeCsv(`youthnic_courier_performance_report_${istTodayStr()}.csv`, headers, rows)
    toast.toast('success', 'Exported Courier Performance Report to CSV!')
  }

  const exportStateCsv = () => {
    const list = filteredStates
    if (!list.length) return

    const headers = [
      'State',
      'Total Orders',
      'Unit Qty',
      '% of Total',
      'Gross Revenue (INR)',
      'Prepaid Orders',
      'COD Orders',
      'Prepaid %',
      'Delivered',
      'Cancel',
      'RTO',
      'RTO %',
      'Customer Return',
      'Cities Count',
      'Top Cities',
    ]
    const rows: Array<Array<unknown>> = list.map((s) => [
      s.state,
      s.orderCount,
      s.totalQty ?? 0,
      `${s.percentage}%`,
      s.grossRevenue.toFixed(2),
      s.prepaidCount,
      s.codCount,
      `${s.prepaidPercent}%`,
      s.deliveredCount,
      s.cancelledCount ?? 0,
      s.rtoCount,
      `${s.rtoRate}%`,
      s.customerReturnCount ?? 0,
      s.citiesCount,
      s.topCities.join(', '),
    ])

    downloadSafeCsv(`youthnic_state_distribution_report_${istTodayStr()}.csv`, headers, rows)
    toast.toast('success', 'Exported State Distribution Report to CSV!')
  }

  const exportAccountsCsv = async () => {
    if (exportingAccounts) return
    setExportingAccounts(true)
    try {
      const full = await getAnalyticsReport({
        ...analyticsParams,
        accountsAll: true,
        accountsPage: 1,
      })
      const list = full.accountStrategist?.topAccounts ?? []
      if (!list.length) {
        toast.toast('error', 'No customer accounts match the current filters.')
        return
      }
      const headers = [
        'Phone',
        'Customer Name',
        'Email',
        'City',
        'State',
        'Sale Orders',
        'Unit Qty',
        'Delivered',
        'RTO',
        'Cancelled',
        'Customer Return',
        'Lifetime LTV (INR)',
        'Health Score',
        'RFM Cohort',
        'Recommended Action',
      ]
      const rows: Array<Array<unknown>> = list.map((a) => [
        a.phone,
        a.name,
        a.email || '',
        a.city,
        a.state,
        a.saleOrderCount ?? a.orderCount,
        a.saleQty ?? 0,
        a.deliveredCount,
        a.rtoCount,
        a.cancelledCount ?? 0,
        a.customerReturnCount ?? 0,
        a.lifetimeGross.toFixed(2),
        a.healthScore,
        a.segment,
        a.recommendedPlay,
      ])
      downloadSafeCsv(`youthnic_customer_accounts_rfm_${istTodayStr()}.csv`, headers, rows)
      toast.toast('success', `Exported ${list.length} customer account(s) to CSV!`)
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setExportingAccounts(false)
    }
  }

  const exportDistributionLogsCsv = () => {
    const list = historyData?.history ?? []
    if (!list.length) {
      toast.toast('error', 'No distribution logs available to export.')
      return
    }
    const headers = ['ID', 'Timestamp', 'Recipient Name', 'Recipient Email', 'Subject', 'Status', 'Report Type', 'Triggered By', 'Mode']
    const rows: Array<Array<unknown>> = list.map((log) => [
      log.id,
      log.sentAt || log.createdAt,
      log.recipientName,
      log.recipientEmail,
      log.subject,
      log.status,
      log.metadata?.reportType || 'EXECUTIVE_DIGEST',
      log.metadata?.senderEmail || '',
      log.metadata?.mode || '',
    ])
    downloadSafeCsv(`youthnic_distribution_audit_logs_${istTodayStr()}.csv`, headers, rows)
    toast.toast('success', `Exported ${list.length} distribution audit log(s) to CSV!`)
  }

  const courierSort = useTableSort(data?.courierReport ?? [])
  const stateSort = useTableSort(filteredStates)
  const accountSort = useTableSort(data?.accountStrategist?.topAccounts ?? [])

  if (isLoading && !data) {
    return <LoadingState label="Computing financial P&L, customer accounts LTV, and logistics matrices…" />
  }

  if (isError && !data) {
    return <ErrorBox message={error instanceof Error ? error.message : 'Failed to load analytics reports'} />
  }

  const kpis = data?.kpis
  const insights = data?.executiveInsights
  const accounts = data?.accountStrategist
  const schedule = data?.distributionSchedule
  const excluded = data?.excludedCounts

  const monthlyChartData = (data?.monthlyReport ?? []).map((m) => ({
    monthKey: m.monthKey,
    month: m.month,
    grossAmount: m.grossAmount,
    receivedPayment: m.receivedPayment,
    pendingPayment: m.pendingPayment ?? 0,
    lossAmount: Math.round(((m.cancelledAmount ?? 0) + (m.rtoAmount ?? 0) + (m.customerReturnAmount ?? 0)) * 100) / 100,
    noOfOrders: m.noOfOrders,
    grossQty: m.grossQty,
  }))

  return (
    <div className="analytics-page">
      <PageIntro
        eyebrow="Finance & Reporting"
        title="Reports, P&L Reconciliation & Customer LTV"
        description="IST-aligned monthly P&L, reconciled status buckets, bank UTR receipts vs pending dues, actual freight, and customer cohorts."
        action={
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-export"
              disabled={
                (activeTab === 'account-team' && (!isValidPackMonth || packZipMutation.isPending)) ||
                (activeTab === 'accounts' && exportingAccounts)
              }
              onClick={() => {
                if (activeTab === 'monthly') exportMonthlyCsv()
                else if (activeTab === 'courier') exportCourierCsv()
                else if (activeTab === 'state') exportStateCsv()
                else if (activeTab === 'accounts') void exportAccountsCsv()
                else if (activeTab === 'account-team') packZipMutation.mutate()
                else exportDistributionLogsCsv()
              }}
              title={activeTab === 'account-team' ? 'Download Account Team Report ZIP for the selected month' : 'Download active report as CSV'}
            >
              <Icon name="download" size={15} />
              <span>
                {activeTab === 'account-team'
                  ? (packZipMutation.isPending ? 'Preparing ZIP…' : 'Download Account Team ZIP')
                  : activeTab === 'accounts' && exportingAccounts
                  ? 'Exporting all accounts…'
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

      {/* Global IST Filter Bar (for Tabs 1-4) */}
      {activeTab !== 'account-team' && activeTab !== 'distribution' && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
            background: 'var(--panel)',
            border: '1px solid var(--line)',
            borderRadius: '10px',
            padding: '10px 14px',
            marginBottom: '16px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <div role="group" aria-label="Date range preset" style={{ display: 'inline-flex', gap: '4px', flexWrap: 'wrap' }}>
              {([
                ['all', 'All time'],
                ['this_month', 'This month'],
                ['last_3m', 'Last 3M'],
                ['last_6m', 'Last 6M'],
                ['custom', 'Custom'],
              ] as Array<[DatePreset, string]>).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={datePreset === key}
                  onClick={() => setDatePreset(key)}
                  style={{
                    padding: '5px 10px',
                    borderRadius: '6px',
                    fontSize: '12px',
                    fontWeight: datePreset === key ? 700 : 500,
                    border: `1px solid ${datePreset === key ? 'var(--blue)' : 'var(--line)'}`,
                    background: datePreset === key ? 'var(--tone-info-bg)' : 'var(--surface-elevated)',
                    color: datePreset === key ? 'var(--tone-info-fg)' : 'var(--ink-secondary)',
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            {datePreset === 'custom' && (
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <input
                  type="date"
                  aria-label="Start date (IST)"
                  className="table-search-input"
                  style={{ width: 'auto', padding: '4px 8px' }}
                  value={customStart}
                  onChange={(e) => setCustomStart(e.target.value)}
                />
                <span style={{ fontSize: '12px', color: 'var(--muted)' }}>to</span>
                <input
                  type="date"
                  aria-label="End date (IST)"
                  className="table-search-input"
                  style={{ width: 'auto', padding: '4px 8px' }}
                  value={customEnd}
                  onChange={(e) => setCustomEnd(e.target.value)}
                />
              </div>
            )}

            <div role="group" aria-label="Date basis" style={{ display: 'inline-flex', gap: '4px', marginLeft: '4px' }}>
              <button
                type="button"
                aria-pressed={dateBasis === 'order'}
                onClick={() => setDateBasis('order')}
                style={{
                  padding: '5px 10px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  fontWeight: dateBasis === 'order' ? 700 : 500,
                  border: `1px solid ${dateBasis === 'order' ? 'var(--emerald-solid)' : 'var(--line)'}`,
                  background: dateBasis === 'order' ? 'var(--tone-success-bg)' : 'var(--surface-elevated)',
                  color: dateBasis === 'order' ? 'var(--tone-success-fg)' : 'var(--ink-secondary)',
                }}
              >
                Order Cohort
              </button>
              <button
                type="button"
                aria-pressed={dateBasis === 'delivery'}
                onClick={() => setDateBasis('delivery')}
                style={{
                  padding: '5px 10px',
                  borderRadius: '6px',
                  fontSize: '12px',
                  fontWeight: dateBasis === 'delivery' ? 700 : 500,
                  border: `1px solid ${dateBasis === 'delivery' ? 'var(--emerald-solid)' : 'var(--line)'}`,
                  background: dateBasis === 'delivery' ? 'var(--tone-success-bg)' : 'var(--surface-elevated)',
                  color: dateBasis === 'delivery' ? 'var(--tone-success-fg)' : 'var(--ink-secondary)',
                }}
              >
                Delivery Date
              </button>
            </div>

            {activeTab === 'monthly' && (
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--ink-secondary)', cursor: 'pointer', marginLeft: '4px' }}>
                <input
                  type="checkbox"
                  checked={includeEmptyMonths}
                  onChange={(e) => setIncludeEmptyMonths(e.target.checked)}
                />
                Show empty months
              </label>
            )}
          </div>

          {excluded && (
            <span className="tone-chip tone-chip--neutral" style={{ fontSize: '12px' }}>
              Excl. {fmtInt(excluded.exchanges)} exchange{excluded.exchanges === 1 ? '' : 's'} ({fmtInt(excluded.exchangeQty)} qty) · {fmtInt(excluded.duplicateDrafts)} dup. draft{excluded.duplicateDrafts === 1 ? '' : 's'}
            </span>
          )}
        </div>
      )}

      {customRangeInvalid && (
        <div style={{ marginBottom: '16px' }}>
          <ErrorBox message="End date must not be before start date." />
        </div>
      )}

      {/* KPI Cards Row */}
      {kpis && (
        <div className="kpi-grid" style={{ marginBottom: '20px' }}>
          <div className="kpi-card">
            <div className="kpi-label">Sale Orders &amp; Unit Qty</div>
            <div className="kpi-val">{fmtInt(kpis.totalOrders)}</div>
            <span className="kpi-sub">
              <strong>{fmtInt(kpis.totalQty)}</strong> units · {kpis.totalPrepaidOrders} Pre / {kpis.totalCodOrders} COD ({kpis.prepaidRatio}%)
            </span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Net Delivered Sales</div>
            <div className="kpi-val" style={{ color: 'var(--tone-success-fg)' }}>
              {formatMoney(kpis.totalDeliveredRevenue ?? 0, 'INR')}
            </div>
            <span className="kpi-sub">
              {fmtInt(kpis.totalDeliveredOrders)} deliv ({fmtInt(kpis.totalDeliveredQty)} qty) · Gross {formatMoney(kpis.totalGrossRevenue, 'INR')}
            </span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Realized Net Margin</div>
            <div className="kpi-val" style={{ color: (insights?.realizedNetMargin ?? 0) >= 0 ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)' }}>
              {insights ? formatMoney(insights.realizedNetMargin, 'INR') : '—'}
            </div>
            <span className="kpi-sub">
              {insights ? `${insights.netMarginPercent}% of delivered · Freight ${formatMoney(kpis.totalShippingSpend, 'INR')}` : 'After freight, fees & refunds'}
            </span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Bank Received vs Pending</div>
            <div className="kpi-val" style={{ color: 'var(--tone-info-fg)' }}>
              {formatMoney(kpis.totalBankReceived ?? 0, 'INR')}
            </div>
            <span className="kpi-sub">
              Pending <strong style={{ color: 'var(--tone-warning-fg)' }}>{formatMoney(kpis.totalPendingPayment ?? 0, 'INR')}</strong> · UTR verified
            </span>
          </div>

          <div className="kpi-card">
            <div className="kpi-label">Customer Accounts LTV</div>
            <div className="kpi-val" style={{ color: 'var(--tone-purple-fg)' }}>
              {accounts ? formatMoney(accounts.avgCustomerLtv, 'INR') : '—'}
            </div>
            <span className="kpi-sub">
              {accounts ? `${accounts.repeatCustomerRate}% repeat · ${fmtInt(accounts.totalCustomerAccounts)} customers` : 'Customer lifetime value'}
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
          <span>Monthly Financial P&amp;L</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'courier' ? 'active' : ''}`}
          onClick={() => setActiveTab('courier')}
        >
          <Icon name="route" size={16} />
          <span>Courier Logistics ({data?.courierReport?.length ?? 0})</span>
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
          <span>Customer LTV &amp; Cohorts ({accounts?.totalCustomerAccounts ?? 0})</span>
        </button>

        <button
          type="button"
          className={`analytics-tab-btn ${activeTab === 'distribution' ? 'active' : ''}`}
          onClick={() => setActiveTab('distribution')}
        >
          <Icon name="mail" size={16} />
          <span>Report Distribution</span>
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

      {/* TAB 1: Monthly Financial P&L */}
      {activeTab === 'monthly' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* Grouped Monthly Chart */}
          <Panel>
            <PanelHeading
              title="Monthly Cash Flow & Sales Reconciliation Chart"
              eyebrow={dateBasis === 'delivery' ? 'Delivery Date Basis (IST)' : 'Order Cohort Basis (IST)'}
            />
            <div style={{ padding: '12px 16px' }}>
              <MonthlyFinancialBarChart data={monthlyChartData} />
            </div>
          </Panel>

          {/* Executive BI Insights (100% live computed) */}
          {insights && (
            <Panel>
              <PanelHeading
                title="Executive Business Intelligence"
                eyebrow="Live Computed Metrics"
              />
              <div style={{ padding: '16px 20px', background: 'var(--surface-elevated)', borderRadius: '0 0 10px 10px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: '12px', marginBottom: '14px' }}>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 600 }}>Average order value</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--ink)', marginTop: '2px' }}>
                      {formatMoney(insights.averageOrderValue, 'INR')}
                    </div>
                  </div>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 600 }}>MoM revenue growth</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: insights.momGrowthRate >= 0 ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)', marginTop: '2px' }}>
                      {insights.momComparisonType === 'INSUFFICIENT_DATA'
                        ? '—'
                        : insights.momGrowthRate >= 0
                        ? `+${insights.momGrowthRate}%`
                        : `${insights.momGrowthRate}%`}
                    </div>
                    {insights.momComparisonLabel && (
                      <div style={{ fontSize: '11.5px', color: 'var(--muted)', marginTop: '2px' }}>{insights.momComparisonLabel}</div>
                    )}
                  </div>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 600 }}>Delivery vs RTO rate</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-info-fg)', marginTop: '2px' }}>
                      {insights.deliverySuccessRate}%{' '}
                      <span style={{ fontSize: '12px', color: 'var(--tone-warning-fg)' }}>({insights.rtoLossRate}% RTO)</span>
                    </div>
                  </div>
                  <div style={{ background: 'var(--panel)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--line)' }}>
                    <div style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 600 }}>Audit data quality</div>
                    <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--tone-info-fg)', marginTop: '2px' }}>
                      {insights.dataQualityScore}%
                    </div>
                    <div style={{ fontSize: '11.5px', color: 'var(--muted)', marginTop: '2px' }}>Geo, actual freight &amp; UTR coverage</div>
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {insights.strategicRecommendations.map((rec) => (
                    <div
                      key={rec.title}
                      style={{
                        background: 'var(--panel)',
                        border: '1px solid var(--line)',
                        borderLeft: `4px solid ${rec.priority === 'HIGH' ? 'var(--tone-danger-fg)' : rec.priority === 'MEDIUM' ? 'var(--tone-info-fg)' : 'var(--tone-success-fg)'}`,
                        padding: '10px 14px',
                        borderRadius: '0 8px 8px 0',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '2px' }}>
                        <span className={`tone-chip ${rec.priority === 'HIGH' ? 'tone-chip--danger' : rec.priority === 'MEDIUM' ? 'tone-chip--info' : 'tone-chip--success'}`} style={{ fontSize: '11px', padding: '2px 7px' }}>
                          {rec.priority}
                        </span>
                        <strong style={{ fontSize: '13px', color: 'var(--ink)' }}>{rec.title}</strong>
                      </div>
                      <div style={{ fontSize: '12.5px', color: 'var(--ink-secondary)' }}>{rec.action}</div>
                    </div>
                  ))}
                </div>
              </div>
            </Panel>
          )}

          {/* Grouped-Header Monthly Financial Reconciliation Table */}
          <Panel>
            <PanelHeading
              title="Monthly Financial & Status Reconciliation Table"
              eyebrow={
                monthlySummary
                  ? `Reconciled: ${fmtInt(monthlySummary.reconciledOrders)} / ${fmtInt(monthlySummary.noOfOrders)} orders · ${fmtInt(monthlySummary.reconciledQty)} / ${fmtInt(monthlySummary.grossQty)} qty`
                  : 'Financial Breakdown'
              }
              action={
                <button type="button" className="btn-table-action" onClick={exportMonthlyCsv}>
                  <Icon name="download" size={14} />
                  <span>Download CSV</span>
                </button>
              }
            />
            <div className="table-wrap report-table-wrap">
              <table className="data-table report-table">
                <thead>
                  <tr>
                    <th rowSpan={2} style={{ minWidth: '120px' }}>Month (IST)</th>
                    <th colSpan={2} style={{ textAlign: 'center', borderBottom: '1px solid var(--line)' }}>Total Sales</th>
                    <th colSpan={6} style={{ textAlign: 'center', borderBottom: '1px solid var(--line)' }}>Status Breakdown (Orders / Qty)</th>
                    <th colSpan={2} style={{ textAlign: 'center', borderBottom: '1px solid var(--line)' }}>Revenue Split</th>
                    <th rowSpan={2} style={{ textAlign: 'right' }}>Actual Freight</th>
                    <th colSpan={2} style={{ textAlign: 'center', borderBottom: '1px solid var(--line)' }}>Bank Payments (UTR)</th>
                  </tr>
                  <tr>
                    <th style={{ textAlign: 'right' }}>Orders / Qty</th>
                    <th style={{ textAlign: 'right' }}>Pre / COD</th>
                    <th style={{ textAlign: 'right' }}>Delivered</th>
                    <th style={{ textAlign: 'right' }}>Open / NDR</th>
                    <th style={{ textAlign: 'right' }}>Cancel</th>
                    <th style={{ textAlign: 'right' }}>RTO</th>
                    <th style={{ textAlign: 'right' }}>Cust. Return</th>
                    <th style={{ textAlign: 'right' }}>Exchanges</th>
                    <th style={{ textAlign: 'right' }}>Gross ₹</th>
                    <th style={{ textAlign: 'right', background: 'var(--tone-info-bg)' }}>Net Deliv. ₹</th>
                    <th style={{ textAlign: 'right', background: 'var(--tone-success-bg)', color: 'var(--tone-success-fg)' }}>Received ₹</th>
                    <th style={{ textAlign: 'right', background: 'var(--tone-warning-bg)', color: 'var(--tone-warning-fg)' }}>Pending ₹</th>
                  </tr>
                </thead>
                <tbody>
                  {!data?.monthlyReport?.length && (
                    <tr><td colSpan={14} className="table-empty">No monthly figures for this filter yet.</td></tr>
                  )}
                  {data?.monthlyReport?.map((row) => (
                    <tr key={row.monthKey}>
                      <td>
                        <strong>{row.month}</strong>
                        <div>
                          <span className={`tone-chip ${row.isMtd ? 'tone-chip--info' : 'tone-chip--neutral'}`} style={{ fontSize: '10.5px', padding: '1px 6px' }}>
                            {row.isMtd ? 'MTD' : 'Closed'}
                          </span>
                        </div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(row.noOfOrders)}</strong>
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{fmtInt(row.grossQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {fmtInt(row.prepaidCount)} / {fmtInt(row.codCount ?? (row.noOfOrders - row.prepaidCount))}
                        <div style={{ fontSize: '11.5px', color: 'var(--tone-info-fg)', fontWeight: 700 }}>{row.prepaidPercent}% Pre</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-success-fg)' }}>
                        <strong>{fmtInt(row.deliveredCount)}</strong>
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{fmtInt(row.deliveredQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {fmtInt(row.openCount)}
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{fmtInt(row.openQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', color: (row.cancelledCount ?? 0) > 0 ? 'var(--tone-danger-fg)' : 'var(--muted)' }}>
                        {fmtInt(row.cancelledCount)}
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{fmtInt(row.cancelledQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', color: (row.rtoCount ?? 0) > 0 ? 'var(--tone-warning-fg)' : 'var(--muted)' }}>
                        {fmtInt(row.rtoCount)}
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{fmtInt(row.rtoQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', color: (row.customerReturnCount ?? 0) > 0 ? 'var(--tone-purple-fg)' : 'var(--muted)' }}>
                        {fmtInt(row.customerReturnCount)}
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>{fmtInt(row.customerReturnQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--muted)' }}>
                        {fmtInt(row.exchangeCount)}
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(row.exchangeQty)} qty · ₹0</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {formatMoney(row.grossAmount, 'INR')}
                        {(row.discounts ?? 0) > 0 && (
                          <div style={{ fontSize: '11px', color: 'var(--muted)' }}>Disc {formatMoney(row.discounts ?? 0, 'INR')}</div>
                        )}
                      </td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 800, background: 'var(--tone-info-bg)' }}>
                        {formatMoney(row.deliveredAmount ?? 0, 'INR')}
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        {formatMoney(row.shippingCostF + row.shippingCostR, 'INR')}
                        <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {row.actualFreightCoveragePct ?? 0}% actual
                        </div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 800, color: 'var(--tone-success-fg)', background: 'var(--tone-success-bg)' }}>
                        {formatMoney(row.receivedPayment, 'INR')}
                      </td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 800, color: 'var(--tone-warning-fg)', background: 'var(--tone-warning-bg)' }}>
                        {formatMoney(row.pendingPayment ?? 0, 'INR')}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {monthlySummary && (
                  <tfoot>
                    <tr className="report-summary-row">
                      <td><strong>TOTAL</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.noOfOrders)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.grossQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.prepaidCount)} / {fmtInt(monthlySummary.codCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{monthlySummary.prepaidPercent}% Pre</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.deliveredCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.deliveredQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.openCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.openQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.cancelledCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.cancelledQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.rtoCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.rtoQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.customerReturnCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.customerReturnQty)} qty</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}>
                        <strong>{fmtInt(monthlySummary.exchangeCount)}</strong>
                        <div style={{ fontSize: '11.5px' }}>{fmtInt(monthlySummary.exchangeQty)} qty · ₹0</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.grossAmount, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.deliveredAmount, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(monthlySummary.shippingCostF + monthlySummary.shippingCostR, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-success-fg)' }}><strong>{formatMoney(monthlySummary.receivedPayment, 'INR')}</strong></td>
                      <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-warning-fg)' }}><strong>{formatMoney(monthlySummary.pendingPayment, 'INR')}</strong></td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
            <div className="report-formula-note">
              <span>
                <strong>Reconciliation:</strong> Delivered + Open/NDR + Cancel + RTO + Cust. Return = Total Sale Orders &amp; Qty (Exchanges &amp; duplicate drafts excluded from totals and shown separately). Bank Received requires verified UTR / COD remittance evidence; Pending covers unsettled Delivered + Open collectible orders.
              </span>
            </div>
          </Panel>
        </div>
      )}

      {/* TAB 2: Courier Performance Breakdown */}
      {activeTab === 'courier' && (
        <Panel>
          <PanelHeading
            title="Courier Logistics & RTO Performance (Manifested Shipments)"
            eyebrow="Actual Freight & Delivery Audit"
            action={
              <button type="button" className="btn-table-action" onClick={exportCourierCsv}>
                <Icon name="download" size={14} />
                <span>Download CSV</span>
              </button>
            }
          />
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <SortTh label="Courier" sortKey="courierName" sort={courierSort.sort} onSort={courierSort.toggle} />
                  <SortTh label="Shipped (+ qty)" sortKey="totalOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Delivered" sortKey="deliveredOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="In-Transit / NDR" sortKey="inTransitOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="RTO" sortKey="totalRtoOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Cust. Return" sortKey="customerReturnOrders" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="RTO %" sortKey="rtoPercent" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Fwd + RTO Freight" sortKey="totalCost" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                  <SortTh label="Avg / Ship" sortKey="avgPerOrderAmount" sort={courierSort.sort} onSort={courierSort.toggle} numeric />
                </tr>
              </thead>
              <tbody>
                {!data?.courierReport?.length && <tr><td colSpan={9} className="table-empty">No manifested courier shipments in this period yet.</td></tr>}
                {courierSort.sorted.map((c) => (
                  <tr key={c.courierName}>
                    <td>
                      <span className="courier-badge">{c.courierName}</span>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 700 }}>
                      {fmtInt(c.totalOrders)}
                      <div style={{ fontSize: '11.5px', color: 'var(--muted)', fontWeight: 500 }}>{fmtInt(c.totalQty)} qty</div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-success-fg)', fontWeight: 700 }}>
                      {fmtInt(c.deliveredOrders)}
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>{fmtInt(c.inTransitOrders)}</td>
                    <td className="mono" style={{ textAlign: 'right', color: c.totalRtoOrders > 0 ? 'var(--tone-danger-fg)' : 'var(--muted)' }}>
                      {fmtInt(c.totalRtoOrders)}
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>{fmtInt(c.customerReturnOrders)}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      <span className={`rto-rate-pill ${c.rtoPercent > 20 ? 'high' : c.rtoPercent > 10 ? 'medium' : 'low'}`}>
                        {c.rtoPercent}%
                      </span>
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      {formatMoney(c.totalCost, 'INR')}
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                        Fwd {formatMoney(c.forwardFreight ?? 0, 'INR')} · RTO {formatMoney(c.rtoFreight ?? 0, 'INR')}
                      </div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      {formatMoney(c.avgPerOrderAmount, 'INR')}
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>{c.actualFreightPct ?? 0}% actual</div>
                    </td>
                  </tr>
                ))}
              </tbody>
              {courierSummary && (
                <tfoot>
                  <tr className="report-summary-row">
                    <td><strong>TOTAL</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      <strong>{fmtInt(courierSummary.totalOrders)}</strong>
                      <div style={{ fontSize: '11.5px' }}>{fmtInt(courierSummary.totalQty)} qty</div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(courierSummary.deliveredOrders)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(courierSummary.inTransitOrders)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(courierSummary.totalRtoOrders)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(courierSummary.customerReturnOrders)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{courierSummary.rtoPercent}%</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(courierSummary.totalCost, 'INR')}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(courierSummary.avgPerOrderAmount, 'INR')}</strong></td>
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
            title="State-wise Geographic Volume, RTO & Demand Distribution"
            eyebrow="Normalized States & Top Volume Cities"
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
                  <SortTh label="Orders" sortKey="orderCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Qty" sortKey="totalQty" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Volume Share" sortKey="percentage" sort={stateSort.sort} onSort={stateSort.toggle} style={{ minWidth: '130px' }} />
                  <SortTh label="Gross ₹" sortKey="grossRevenue" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Pre / COD" sortKey="prepaidPercent" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Delivered" sortKey="deliveredCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Cancel" sortKey="cancelledCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="RTO (RTO %)" sortKey="rtoCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <SortTh label="Cust. Return" sortKey="customerReturnCount" sort={stateSort.sort} onSort={stateSort.toggle} numeric />
                  <th>Top Cities</th>
                </tr>
              </thead>
              <tbody>
                {filteredStates.length === 0 && <tr><td colSpan={11} className="table-empty">No states to show for this period or search.</td></tr>}
                {stateSort.sorted.map((s) => (
                  <tr key={s.state}>
                    <td><strong>{s.state}</strong></td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 800 }}>{fmtInt(s.orderCount)}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>{fmtInt(s.totalQty)}</td>
                    <td>
                      <div className="volume-bar-container">
                        <div className="volume-bar" style={{ width: `${Math.min(100, Math.max(0, s.percentage))}%` }} />
                        <span className="volume-bar-label">{s.percentage}%</span>
                      </div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', fontWeight: 700 }}>{formatMoney(s.grossRevenue, 'INR')}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      <span style={{ color: 'var(--tone-info-fg)' }}>{fmtInt(s.prepaidCount)}</span> /{' '}
                      <span style={{ color: 'var(--tone-warning-fg)' }}>{fmtInt(s.codCount)}</span>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>{s.prepaidPercent}% Pre</div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: 'var(--tone-success-fg)', fontWeight: 700 }}>{fmtInt(s.deliveredCount)}</td>
                    <td className="mono" style={{ textAlign: 'right', color: (s.cancelledCount ?? 0) > 0 ? 'var(--tone-danger-fg)' : 'var(--muted)' }}>{fmtInt(s.cancelledCount)}</td>
                    <td className="mono" style={{ textAlign: 'right' }}>
                      <span style={{ color: s.rtoCount > 0 ? 'var(--tone-warning-fg)' : 'var(--muted)', fontWeight: 700 }}>{fmtInt(s.rtoCount)}</span>
                      <div style={{ fontSize: '11px', color: s.rtoRate > 15 ? 'var(--tone-danger-fg)' : 'var(--muted)' }}>{s.rtoRate}%</div>
                    </td>
                    <td className="mono" style={{ textAlign: 'right', color: (s.customerReturnCount ?? 0) > 0 ? 'var(--tone-purple-fg)' : 'var(--muted)' }}>{fmtInt(s.customerReturnCount)}</td>
                    <td>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {s.topCities.map((city) => (
                          <span key={city} className="city-pill">{city}</span>
                        ))}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
              {stateTotals && (
                <tfoot>
                  <tr className="report-summary-row">
                    <td><strong>TOTAL ({filteredStates.length} states)</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.orderCount)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.totalQty)}</strong></td>
                    <td className="mono"><strong>100%</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{formatMoney(stateTotals.grossRevenue, 'INR')}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.prepaidCount)} / {fmtInt(stateTotals.codCount)} ({stateTotals.prepaidPercent}%)</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.deliveredCount)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.cancelledCount)}</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.rtoCount)} ({stateTotals.rtoRate}%)</strong></td>
                    <td className="mono" style={{ textAlign: 'right' }}><strong>{fmtInt(stateTotals.customerReturnCount)}</strong></td>
                    <td className="mono">{fmtInt(stateTotals.citiesCount)} cities</td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </Panel>
      )}

      {/* TAB 4: Customer LTV & RFM Cohorts (All 6 RFM cards + Server-side search/filter/pagination) */}
      {activeTab === 'accounts' && accounts && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {/* All 6 RFM Cohort Summary Cards */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
            {([
              { key: 'CHAMPION', title: 'Champions', data: accounts.rfmSummary.champions, bg: 'var(--tone-success-bg)', border: 'var(--tone-success-border)', fg: 'var(--tone-success-fg)' },
              { key: 'LOYAL', title: 'Loyal Customers', data: accounts.rfmSummary.loyal, bg: 'var(--tone-info-bg)', border: 'var(--tone-info-border)', fg: 'var(--tone-info-fg)' },
              { key: 'POTENTIAL', title: 'Potential Loyalists', data: accounts.rfmSummary.potential, bg: 'var(--tone-purple-bg)', border: 'var(--tone-purple-border)', fg: 'var(--tone-purple-fg)' },
              { key: 'AT_RISK', title: 'At Risk (RTO)', data: accounts.rfmSummary.atRisk, bg: 'var(--tone-danger-bg)', border: 'var(--tone-danger-border)', fg: 'var(--tone-danger-fg)' },
              { key: 'CANNOT_LOSE', title: 'Cannot Lose Them', data: accounts.rfmSummary.cannotLoseThem, bg: 'var(--tone-warning-bg)', border: 'var(--tone-warning-border)', fg: 'var(--tone-warning-fg)' },
              { key: 'NEW', title: 'New Customers', data: accounts.rfmSummary.newCustomers, bg: 'var(--tone-neutral-bg)', border: 'var(--line)', fg: 'var(--ink)' },
            ]).map((seg) => (
              <button
                key={seg.key}
                type="button"
                aria-pressed={accountSegmentFilter === seg.key}
                onClick={() => setAccountSegmentFilter((prev) => (prev === seg.key ? 'ALL' : seg.key))}
                style={{
                  textAlign: 'left',
                  background: seg.bg,
                  border: `1px solid ${accountSegmentFilter === seg.key ? seg.fg : seg.border}`,
                  borderRadius: '10px',
                  padding: '13px 14px',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 800, color: seg.fg }}>{seg.title}</span>
                  <span className="tone-chip tone-chip--neutral" style={{ fontSize: '11px', padding: '1px 7px' }}>
                    {fmtInt(seg.data.count)}
                  </span>
                </div>
                <div style={{ fontSize: '17px', fontWeight: 800, color: seg.fg, marginTop: '6px' }}>
                  {formatMoney(seg.data.totalRevenue, 'INR')}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '4px' }}>
                  {seg.data.description}
                </div>
              </button>
            ))}
          </div>

          <Panel>
            <PanelHeading
              title="Customer Account Intelligence & Lifetime Value"
              eyebrow={
                accounts.pagination
                  ? `Showing ${accounts.topAccounts.length} of ${fmtInt(accounts.pagination.totalFiltered)} matching accounts (Page ${accounts.pagination.page} of ${accounts.pagination.totalPages})`
                  : 'Account Portfolio'
              }
              action={
                <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    aria-label="Filter customer cohorts"
                    className="table-search-input"
                    style={{ width: 'auto' }}
                    value={accountSegmentFilter}
                    onChange={(e) => setAccountSegmentFilter(e.target.value)}
                  >
                    <option value="ALL">All Cohorts ({fmtInt(accounts.totalCustomerAccounts)})</option>
                    <option value="CHAMPION">Champions ({fmtInt(accounts.rfmSummary.champions.count)})</option>
                    <option value="LOYAL">Loyal Customers ({fmtInt(accounts.rfmSummary.loyal.count)})</option>
                    <option value="POTENTIAL">Potential Loyalists ({fmtInt(accounts.rfmSummary.potential.count)})</option>
                    <option value="AT_RISK">At Risk ({fmtInt(accounts.rfmSummary.atRisk.count)})</option>
                    <option value="CANNOT_LOSE">Cannot Lose Them ({fmtInt(accounts.rfmSummary.cannotLoseThem.count)})</option>
                    <option value="NEW">New Customers ({fmtInt(accounts.rfmSummary.newCustomers.count)})</option>
                  </select>
                  <input
                    type="text"
                    aria-label="Search customer accounts by name, phone, or city"
                    placeholder="Search all customers…"
                    className="table-search-input"
                    value={accountSearch}
                    onChange={(e) => setAccountSearch(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-table-action"
                    disabled={exportingAccounts}
                    onClick={() => void exportAccountsCsv()}
                  >
                    <Icon name="download" size={14} />
                    <span>{exportingAccounts ? 'Exporting…' : 'Export Full Cohort CSV'}</span>
                  </button>
                </div>
              }
            />
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <SortTh label="Customer & Contact" sortKey="name" sort={accountSort.sort} onSort={accountSort.toggle} />
                    <SortTh label="Location" sortKey="state" sort={accountSort.sort} onSort={accountSort.toggle} />
                    <SortTh label="Sale Orders / Qty" sortKey="saleOrderCount" sort={accountSort.sort} onSort={accountSort.toggle} style={{ textAlign: 'center' }} />
                    <SortTh label="Lifetime LTV" sortKey="lifetimeGross" sort={accountSort.sort} onSort={accountSort.toggle} numeric />
                    <th style={{ textAlign: 'center' }}>Health</th>
                    <SortTh label="Cohort" sortKey="segment" sort={accountSort.sort} onSort={accountSort.toggle} />
                    <th style={{ minWidth: '220px' }}>Recommended Action</th>
                  </tr>
                </thead>
                <tbody>
                  {accountSort.sorted.length === 0 && (
                    <tr><td colSpan={7} className="table-empty">No customer accounts match this filter.</td></tr>
                  )}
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
                        <strong>{fmtInt(a.saleOrderCount ?? a.orderCount)}</strong> ({fmtInt(a.saleQty)} qty)
                        <div style={{ fontSize: '11.5px', color: 'var(--muted)' }}>
                          <span style={{ color: 'var(--tone-success-fg)' }}>{a.deliveredCount} del</span>
                          {a.rtoCount > 0 ? <span style={{ color: 'var(--tone-danger-fg)' }}> · {a.rtoCount} rto</span> : null}
                          {(a.cancelledCount ?? 0) > 0 ? <span> · {a.cancelledCount} can</span> : null}
                          {(a.customerReturnCount ?? 0) > 0 ? <span> · {a.customerReturnCount} ret</span> : null}
                        </div>
                      </td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 800, color: 'var(--ink)' }}>
                        {formatMoney(a.lifetimeGross, 'INR')}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        <span
                          className={`tone-chip ${
                            a.healthScore === 'GREEN' ? 'tone-chip--success' : a.healthScore === 'YELLOW' ? 'tone-chip--warning' : 'tone-chip--danger'
                          }`}
                          style={{ fontSize: '11px', padding: '2px 8px' }}
                        >
                          {a.healthScore}
                        </span>
                      </td>
                      <td>
                        <span className="tone-chip tone-chip--neutral" style={{ fontSize: '11px', padding: '2px 8px' }}>
                          {a.segment}
                        </span>
                      </td>
                      <td style={{ fontSize: '12px', color: 'var(--ink)' }}>{a.recommendedPlay}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {accounts.pagination && accounts.pagination.totalPages > 1 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 16px', borderTop: '1px solid var(--line)' }}>
                <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                  Page {accounts.pagination.page} of {accounts.pagination.totalPages} ({fmtInt(accounts.pagination.totalFiltered)} accounts)
                </span>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <Button
                    type="button"
                    className="button-secondary button-small"
                    disabled={accounts.pagination.page <= 1}
                    onClick={() => setAccountsPage((p) => Math.max(1, p - 1))}
                  >
                    Previous
                  </Button>
                  <Button
                    type="button"
                    className="button-secondary button-small"
                    disabled={accounts.pagination.page >= accounts.pagination.totalPages}
                    onClick={() => setAccountsPage((p) => p + 1)}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </Panel>
        </div>
      )}

      {/* TAB 5: Report Distribution & Audit Trail (On-demand manual only — NO daily/weekly crons) */}
      {activeTab === 'distribution' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          {schedule && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '14px' }}>
              <div style={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '10px', padding: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted)' }}>Daily Territory Digest</span>
                  <span className="tone-chip tone-chip--neutral">{schedule.dailyReport.status}</span>
                </div>
                <div style={{ fontSize: '15px', fontWeight: 800, color: 'var(--ink)', marginTop: '6px' }}>
                  {schedule.dailyReport.name}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
                  {schedule.dailyReport.humanSchedule}
                </div>
              </div>

              <div style={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: '10px', padding: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted)' }}>Weekly Executive Summary</span>
                  <span className="tone-chip tone-chip--neutral">{schedule.weeklyReport.status}</span>
                </div>
                <div style={{ fontSize: '15px', fontWeight: 800, color: 'var(--ink)', marginTop: '6px' }}>
                  {schedule.weeklyReport.name}
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
                  {schedule.weeklyReport.humanSchedule}
                </div>
              </div>

              <div style={{ background: 'var(--surface-elevated)', border: '1px solid var(--line)', borderRadius: '10px', padding: '16px' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: 'var(--muted)' }}>On-Demand Dispatches Logged</div>
                <div style={{ fontSize: '20px', fontWeight: 900, color: 'var(--ink)', marginTop: '6px' }}>
                  {fmtInt(schedule.totalDistributionsCount)} sent
                </div>
                <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px' }}>
                  Last run: {schedule.lastDistribution ? `${schedule.lastDistribution.recipient} (${formatDate(schedule.lastDistribution.timestamp)})` : 'Never'}
                </div>
              </div>
            </div>
          )}

          <Panel>
            <PanelHeading title="On-Demand Report Distribution" eyebrow="Manual Email Trigger" />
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
                    <option value="EXECUTIVE_PL_DIGEST">Executive Business Intelligence &amp; P&amp;L Digest</option>
                    <option value="CUSTOMER_ACCOUNTS_DIGEST">Customer Accounts &amp; RFM Expansion Analysis</option>
                    <option value="TERRITORY_LOGISTICS_DIGEST">Territory Distribution &amp; Courier Logistics</option>
                  </select>
                </div>
              </div>

              <div>
                <label htmlFor="dist-notes" style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: 'var(--ink-secondary)', marginBottom: '6px' }}>
                  Executive Context / Notes (Optional)
                </label>
                <textarea
                  id="dist-notes"
                  className="table-search-input"
                  style={{ width: '100%', minHeight: '60px', resize: 'vertical' }}
                  value={distNotes}
                  onChange={(e) => setDistNotes(e.target.value)}
                  placeholder="Add context or highlights for this report email…"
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
                  <span>{distributeMutation.isPending ? 'Sending Report…' : 'Send Report Now'}</span>
                </button>
              </div>
            </div>
          </Panel>

          <Panel>
            <PanelHeading
              title="Distribution Audit Trail"
              eyebrow="Activity Ledger"
              action={
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button type="button" className="btn-table-action" onClick={exportDistributionLogsCsv}>
                    <Icon name="download" size={14} />
                    <span>Export CSV</span>
                  </button>
                  <button type="button" className="btn-table-action" onClick={() => refetchHistory()}>
                    <Icon name="refresh" size={14} />
                    <span>Refresh</span>
                  </button>
                </div>
              }
            />
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Timestamp</th>
                    <th>Recipient</th>
                    <th>Subject</th>
                    <th style={{ textAlign: 'center' }}>Status</th>
                    <th>Triggered By / Type</th>
                    <th style={{ textAlign: 'right' }}>Preview</th>
                  </tr>
                </thead>
                <tbody>
                  {(!historyData?.history || historyData.history.length === 0) ? (
                    <tr>
                      <td colSpan={6} style={{ textAlign: 'center', padding: '24px', color: 'var(--muted)' }}>
                        No reports distributed yet. Use &ldquo;Send Report Now&rdquo; above to trigger an on-demand email.
                      </td>
                    </tr>
                  ) : (
                    historyData.history.map((log) => (
                      <tr key={log.id}>
                        <td className="mono" style={{ fontSize: '12px', color: 'var(--ink-secondary)' }}>
                          {new Date(log.sentAt || log.createdAt).toLocaleString('en-IN')}
                        </td>
                        <td>
                          <div style={{ fontWeight: 700, color: 'var(--ink)' }}>{log.recipientName}</div>
                          <div style={{ fontSize: '12px', color: 'var(--muted)' }}>{log.recipientEmail}</div>
                        </td>
                        <td style={{ fontSize: '12px', fontWeight: 600, color: 'var(--ink)' }}>{log.subject}</td>
                        <td style={{ textAlign: 'center' }}>
                          <span
                            className={`tone-chip ${log.status === 'SENT' ? 'tone-chip--success' : log.status === 'SIMULATED' ? 'tone-chip--info' : 'tone-chip--danger'}`}
                          >
                            {log.status}
                          </span>
                        </td>
                        <td style={{ fontSize: '12px', color: 'var(--muted)' }}>
                          <code>{log.metadata?.reportType || 'EXECUTIVE_DIGEST'}</code>
                          {log.metadata?.senderEmail ? ` · ${log.metadata.senderEmail}` : ''}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {log.htmlPreview ? (
                            <Button
                              type="button"
                              className="button-secondary button-small"
                              onClick={(e) => {
                                previewTriggerRef.current = e.currentTarget
                                setPreviewLogHtml(log.htmlPreview || null)
                              }}
                            >
                              Preview
                            </Button>
                          ) : (
                            <span style={{ fontSize: '12px', color: 'var(--muted)' }}>—</span>
                          )}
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

      {/* TAB 6: Account Team Report (Monthly Pack ZIP & Checks — email flow unchanged) */}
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
                <LoadingState label={`Running monthly reconciliation checks for ${packMonth}…`} />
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
                        className={`tone-chip ${packData.passed ? 'tone-chip--success' : 'tone-chip--danger'}`}
                      >
                        {packData.passed ? 'All 7 checks passed' : `${failedCount} check(s) failed`}
                      </span>
                      <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                        <strong>{fmtInt(packData.counts.sales)}</strong> sales ({fmtInt(packData.counts.salesQty)} qty) ·{' '}
                        <strong>{fmtInt(packData.counts.returns)}</strong> cust. returns ({fmtInt(packData.counts.returnsQty)} qty) ·{' '}
                        <strong>{fmtInt(packData.counts.rto)}</strong> RTO ({fmtInt(packData.counts.rtoQty)} qty) ·{' '}
                        <strong>{fmtInt(packData.counts.exchanges)}</strong> exchanges ({fmtInt(packData.counts.exchangesQty)} qty) ·{' '}
                        <strong>{fmtInt(packData.counts.charges)}</strong> actual charges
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

      {/* Report HTML Preview Modal */}
      {previewLogHtml && (
        <div
          className="modal-backdrop"
          onClick={closePreviewModal}
        >
          <div
            ref={previewDialogRef}
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-label="Report HTML Preview"
            tabIndex={-1}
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
              <button ref={previewCloseBtnRef} type="button" className="modal-close-btn" aria-label="Close modal" onClick={closePreviewModal}>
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
