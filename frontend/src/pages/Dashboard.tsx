import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  api,
  apiError,
  bulkDispatchOrders,
  confirmOrder,
  confirmCodOrder,
  dispatchOrder,
  getDashboardStats,
  getGatewayBatchDetail,
  getLeakage,
  getOrders,
} from '../shared/api'
import { formatDate, formatMoney, carrierTrackingUrl, isVelocityCourier, FAULT_SIDE_LABEL } from '../shared/lib'
import { hasConfirmedTag, hasDispatchThisTag, isActiveNdrOrder, isApprovedForDispatch, isHighRtoCancel } from '../../../src/modules/orders/order-tabs'
import { NdrResolutionModal } from '../components/NdrResolutionModal'
import { useAuth } from '../context/AuthContext'
import {
  Button,
  CopyableBadge,
  EmptyState,
  ErrorBox,
  Icon,
  LoadingState,
  StatusBadge,
  useDocumentTitle,
  useToast,
} from '../components/UI'
import { BrandLogo } from '../components/BrandLogo'
import { DonutChartCard, SalesTrendChart, TopStatesBarCard } from '../components/SaleorOverviewCharts'
import type { DashboardStats, Order } from '../shared/types'
import './Dashboard.css'

type PeriodFilter = 'all' | 'today' | 'yesterday' | '7days' | 'month'
type QueueModalKind = 'dispatch' | 'prepaid' | 'ndr' | 'new' | null

const PERIOD_OPTIONS: Array<{ key: PeriodFilter; label: string; summaryText: string }> = [
  { key: 'all', label: 'All time', summaryText: 'all time' },
  { key: 'today', label: 'Today', summaryText: 'today' },
  { key: 'yesterday', label: 'Yesterday', summaryText: 'yesterday' },
  { key: '7days', label: '7 days', summaryText: 'in the last 7 days' },
  { key: 'month', label: 'Month', summaryText: 'this month' },
]

function compactInrShort(value: number): string {
  const abs = Math.abs(value)
  if (abs >= 10_000_000) return `₹${(value / 10_000_000).toFixed(2)}Cr`
  if (abs >= 100_000) return `₹${(value / 100_000).toFixed(2)}L`
  if (abs >= 1_000) return `₹${(value / 1_000).toFixed(1)}k`
  return `₹${Math.round(value).toLocaleString('en-IN')}`
}

function formatGatewayName(gateway: string | null | undefined): string {
  const key = (gateway || '').trim().toUpperCase()
  if (key === 'EASEBUZZ') return 'Easebuzz'
  if (key === 'PHONEPE') return 'PhonePe'
  if (key === 'GOKWIK') return 'GoKwik'
  if (key === 'RAZORPAY') return 'Razorpay'
  if (key === 'CASHFREE') return 'Cashfree'
  return gateway ? gateway.charAt(0).toUpperCase() + gateway.slice(1).toLowerCase() : 'Gateway'
}

export function Dashboard() {
  useDocumentTitle('Dashboard')
  const { user } = useAuth()
  const toast = useToast()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const [period, setPeriod] = useState<PeriodFilter>('all')
  const [queueModal, setQueueModal] = useState<QueueModalKind>(null)
  const [settlementModalBatchId, setSettlementModalBatchId] = useState<string | null>(null)
  const [rateModalOpen, setRateModalOpen] = useState(false)
  const [ndrModalOrder, setNdrModalOrder] = useState<Order | null>(null)

  // Modal in-flight tracking
  const [dispatchingOrderId, setDispatchingOrderId] = useState<number | null>(null)
  const [confirmingCodId, setConfirmingCodId] = useState<number | null>(null)
  const [isBulkDispatching, setIsBulkDispatching] = useState(false)

  // Rate calculator state inside pop-up
  const [calcPincode, setCalcPincode] = useState('400001')
  const [calcWeight, setCalcWeight] = useState(500)
  const [calcMode, setCalcMode] = useState<'Pre-paid' | 'COD'>('Pre-paid')
  const [calcResult, setCalcResult] = useState<any | null>(null)
  const [calcLoading, setCalcLoading] = useState(false)

  const { data: stats, isLoading, isError, error, refetch, isFetching } = useQuery<DashboardStats>({
    queryKey: ['dashboard-stats', period],
    queryFn: () => getDashboardStats({ period }),
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
  })

  const leakage = useQuery({ queryKey: ['leakage', period], queryFn: () => getLeakage(period), retry: false }).data?.summary

  // Queue modal query (only runs while queueModal is open)
  const queueQuery = useQuery<Order[]>({
    queryKey: ['dashboard-queue-modal', queueModal],
    enabled: queueModal !== null,
    queryFn: async () => {
      if (queueModal === 'dispatch') return getOrders({ tab: 'dispatch', limit: 50 })
      if (queueModal === 'prepaid') return getOrders({ filter: 'PREPAID_DISPATCH', limit: 50 })
      if (queueModal === 'ndr') return getOrders({ filter: 'NDR', limit: 50 })
      if (queueModal === 'new') return getOrders({ tab: 'new', limit: 50 })
      return []
    },
  })

  // Settlement batch detail query (only runs while settlement modal is open)
  const batchDetailQuery = useQuery<any>({
    queryKey: ['dashboard-settlement-batch', settlementModalBatchId],
    enabled: Boolean(settlementModalBatchId),
    queryFn: () => getGatewayBatchDetail(settlementModalBatchId!),
  })

  // Escape key & focus trap for open pop-up modals (deferred when NDR resolution modal sits on top)
  useEffect(() => {
    if (ndrModalOrder) return
    if (!queueModal && !settlementModalBatchId && !rateModalOpen) return
    const previous = document.activeElement as HTMLElement | null
    const dialog = document.querySelector<HTMLElement>('.dash-modal-card')
    const getControls = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]'
        ) || []
      )
    requestAnimationFrame(() => getControls()[0]?.focus())

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (!isBulkDispatching) setQueueModal(null)
        setSettlementModalBatchId(null)
        setRateModalOpen(false)
        return
      }
      if (e.key === 'Tab') {
        const items = getControls()
        if (!items.length) return
        const first = items[0]
        const last = items[items.length - 1]
        const outside = !dialog?.contains(document.activeElement)
        if (e.shiftKey && (document.activeElement === first || outside)) {
          e.preventDefault()
          last?.focus()
        } else if (!e.shiftKey && (document.activeElement === last || outside)) {
          e.preventDefault()
          first?.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previous?.focus()
    }
  }, [queueModal, settlementModalBatchId, rateModalOpen, isBulkDispatching, ndrModalOrder])

  const refreshAllOperationalQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] }),
      queryClient.invalidateQueries({ queryKey: ['dashboard-queue-modal'] }),
      queryClient.invalidateQueries({ queryKey: ['orders'] }),
      queryClient.invalidateQueries({ queryKey: ['pending-count'] }),
      queryClient.invalidateQueries({ queryKey: ['payment-summary'] }),
    ])
  }

  const syncMutation = useMutation({
    mutationFn: async (type: 'orders' | 'tracking' | 'webhooks') => {
      if (type === 'orders') return (await api.post('/api/orders/sync')).data
      if (type === 'tracking') return (await api.post('/api/tracking/sync')).data
      return (await api.post('/api/setup/webhooks')).data
    },
    onSuccess: async (data, type) => {
      const message =
        data?.message ??
        (type === 'orders'
          ? `Orders synced: ${data?.syncedCount ?? 0} updated, ${data?.dispatchedCount ?? 0} auto-dispatched.`
          : type === 'tracking'
          ? `Tracking synced: ${data?.updatedCount ?? 0} shipments updated.`
          : 'Shopify webhooks registered.')
      toast.toast('success', message)
      await refreshAllOperationalQueries()
    },
    onError: (err) => toast.toast('error', apiError(err)),
  })

  const handleDispatchOne = async (orderId: number) => {
    if (dispatchingOrderId !== null || isBulkDispatching) return
    setDispatchingOrderId(orderId)
    try {
      const res = await dispatchOrder(orderId)
      toast.toast('success', `Dispatched via ${res.courier} · AWB ${res.waybillNumber}`)
      await refreshAllOperationalQueries()
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setDispatchingOrderId(null)
    }
  }

  const handleConfirmCod = async (orderId: number, isCod = true) => {
    if (confirmingCodId !== null) return
    setConfirmingCodId(orderId)
    try {
      const res = isCod ? await confirmCodOrder(orderId) : await confirmOrder(orderId)
      toast.toast('success', res.message || 'Order confirmed (#CONFIRMED) and moved to Dispatch queue.')
      await refreshAllOperationalQueries()
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setConfirmingCodId(null)
    }
  }

  const handleBulkDispatchModal = async () => {
    const orders = queueQuery.data ?? []
    if (!orders.length || isBulkDispatching) return
    setIsBulkDispatching(true)
    try {
      const ids = orders.slice(0, 50).map((o) => o.id)
      const res = await bulkDispatchOrders(ids)
      toast.toast(
        res.failed > 0 ? 'error' : 'success',
        `Dispatched ${res.dispatched} of ${res.total} orders${res.failed > 0 ? ` (${res.failed} failed)` : ''}.`
      )
      await refreshAllOperationalQueries()
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setIsBulkDispatching(false)
    }
  }

  const handleEstimate = async () => {
    const cleanPin = calcPincode.trim()
    if (!/^\d{6}$/.test(cleanPin)) {
      toast.toast('error', 'Enter a valid 6-digit destination pincode.')
      return
    }
    setCalcLoading(true)
    try {
      const res = await api.get('/api/delhivery/shipping-cost', {
        params: {
          mode: 'S',
          chargeableWeightGrams: calcWeight,
          originPincode: stats?.delhiveryStatus?.originPincode || '395002',
          destinationPincode: cleanPin,
          shipmentStatus: 'Delivered',
          paymentType: calcMode,
        },
      })
      setCalcResult(res.data)
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setCalcLoading(false)
    }
  }

  const today = new Date()
  const hour = today.getHours()
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'
  const operatorName = user?.name ? user.name.split(' ')[0] : 'Operator'
  const dateLabel = today.toLocaleDateString('en-IN', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  })

  if (isLoading && !stats) {
    return <LoadingState label="Loading operations overview…" />
  }

  if (isError && !stats) {
    return (
      <div style={{ padding: '24px 0' }}>
        <ErrorBox message={apiError(error)} />
        <div style={{ marginTop: 12 }}>
          <Button className="button-primary" onClick={() => refetch()} disabled={isFetching}>
            {isFetching ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      </div>
    )
  }

  const kpis = stats?.kpis
  const recon = stats?.reconciliation
  const funnel = stats?.funnel
  const topStates = stats?.topStates ?? []
  const recentOrders = stats?.recentOrders ?? []
  const latestSettlement = stats?.latestSettlement
  const periodMeta = PERIOD_OPTIONS.find((p) => p.key === period) ?? PERIOD_OPTIONS[0]

  const readyToDispatch = kpis?.readyToDispatch ?? 0
  const prepaidPendingCount = kpis?.prepaidPendingDispatchCount ?? 0
  const ndrExceptions = kpis?.ndrExceptions ?? 0
  const totalOrders = kpis?.totalOrders ?? 0
  const fmtCount = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-IN')

  // Proportional payment channel mix (derived strictly from live reconciliation totals)
  const totalRev = kpis?.totalRevenue || 0
  const totalQty = kpis?.totalQty ?? 0
  const deliveredRev = kpis?.deliveredRevenue ?? 0
  const deliveredQty = kpis?.deliveredQty ?? 0
  const totalDiscounts = kpis?.totalDiscounts ?? 0
  const totalShippingCollected = kpis?.totalShippingCollected ?? 0
  const totalTax = kpis?.totalTax ?? 0
  const cancelledCount = kpis?.cancelledCount ?? 0
  const rtoCount = kpis?.rtoCount ?? 0
  const customerReturnCount = kpis?.customerReturnCount ?? 0
  const lossTotalCount = cancelledCount + rtoCount + customerReturnCount
  const lossPct = totalOrders > 0 ? (lossTotalCount / totalOrders) * 100 : 0
  const exchangeOrdersCount = stats?.excludedCounts?.exchanges ?? kpis?.exchangeOrdersCount ?? 0
  const exchangeQty = stats?.excludedCounts?.exchangeQty ?? kpis?.exchangeQty ?? 0
  const duplicateDraftsCount = stats?.excludedCounts?.duplicateDrafts ?? 0
  const expectedCollectible = kpis?.expectedCollectible ?? 0
  const bankReceivedAmount = kpis?.bankReceivedAmount ?? 0
  const bankReceivedPct = kpis?.bankReceivedPercent ?? (expectedCollectible > 0 ? (bankReceivedAmount / expectedCollectible) * 100 : 0)
  const pendingPaymentTotal = kpis?.pendingPaymentTotal ?? 0
  const pendingDeliveredUnremitted = kpis?.pendingDeliveredUnremitted ?? 0
  const pendingOpenInTransit = kpis?.pendingOpenInTransit ?? 0
  const pendingDelivShare = pendingPaymentTotal > 0 ? (pendingDeliveredUnremitted / pendingPaymentTotal) * 100 : 0
  const pendingOpenShare = pendingPaymentTotal > 0 ? (pendingOpenInTransit / pendingPaymentTotal) * 100 : 0

  const revDenom = totalRev > 0 ? totalRev : 1
  const delhiveryCodAmt = recon?.delhiveryCod.totalAmount ?? 0
  const velocityCodAmt = recon?.velocityCod?.totalAmount ?? 0
  const gokwikAmt = recon?.gokwikPrepaid.totalAmount ?? 0
  const phonepeAmt = recon?.phonepePrepaid.totalAmount ?? 0
  const manualAmt = recon?.manualPrepaid.totalAmount ?? 0
  const gokwikPct = (gokwikAmt / revDenom) * 100
  const delhiveryCodPct = (delhiveryCodAmt / revDenom) * 100
  const velocityCodPct = (velocityCodAmt / revDenom) * 100
  const phonepePct = (phonepeAmt / revDenom) * 100
  const prepaidMixPct = Math.round(kpis?.prepaidRatio ?? 0)
  const codMixPct = Math.round(kpis?.codRatio ?? 0)

  const deliveredCount = kpis?.deliveredCount ?? 0
  const deliveryRatePct = totalOrders > 0 ? (deliveredCount / totalOrders) * 100 : 0

  const lifecycle = stats?.lifecycle
  const lcDelivered = lifecycle?.delivered ?? { count: deliveredCount, qty: deliveredQty, amount: deliveredRev }
  const lcOpen = lifecycle?.open ?? { count: kpis?.openCount ?? 0, qty: kpis?.openQty ?? 0, amount: kpis?.openRevenue ?? 0 }
  const lcCancelled = lifecycle?.cancelled ?? { count: cancelledCount, qty: kpis?.cancelledQty ?? 0, amount: kpis?.cancelledRevenue ?? 0 }
  const lcRto = lifecycle?.rto ?? { count: rtoCount, qty: kpis?.rtoQty ?? 0, amount: kpis?.rtoRevenue ?? 0 }
  const lcReturn = lifecycle?.customerReturn ?? { count: customerReturnCount, qty: kpis?.customerReturnQty ?? 0, amount: kpis?.customerReturnRevenue ?? 0 }
  const lcTotal = lifecycle?.total ?? { count: totalOrders, qty: totalQty, amount: totalRev }
  const lcMatchedCount = lcDelivered.count + lcOpen.count + lcCancelled.count + lcRto.count + lcReturn.count
  const lcMatchedQty = lcDelivered.qty + lcOpen.qty + lcCancelled.qty + lcRto.qty + lcReturn.qty
  const lcShare = (count: number) => (lcTotal.count > 0 ? `${((count / lcTotal.count) * 100).toFixed(1)}%` : '0.0%')

  const stage1Total = funnel?.intake.total ?? 0
  const stage2Total = (funnel?.warehouse.dispatchPending ?? 0) + (funnel?.warehouse.dispatched ?? 0)
  const stage3Total =
    (funnel?.logistics.shipped ?? 0) +
    (funnel?.logistics.inTransit ?? 0) +
    (funnel?.logistics.outForDelivery ?? 0)
  const failedDeliveryCount = funnel?.finalMile.failedDelivery ?? 0
  const stage4Total = funnel?.finalMile.delivered ?? 0
  const totalRtoFunnel = (funnel?.finalMile.rtoInitiated ?? 0) + (funnel?.finalMile.rtoDelivered ?? 0)
  const totalReturnFunnel =
    (funnel?.returns.requested ?? 0) +
    (funnel?.returns.dispatched ?? 0) +
    (funnel?.returns.received ?? 0) +
    (funnel?.returns.refunded ?? 0)
  const stage5Total = failedDeliveryCount + totalRtoFunnel + totalReturnFunnel
  const stage6Cancelled = funnel?.finalMile.cancelled ?? 0
  const pipelineTotal = stage1Total + stage2Total + stage3Total + stage4Total + stage5Total + stage6Cancelled
  const pipelineShare = (count: number) => (pipelineTotal > 0 ? `${((count / pipelineTotal) * 100).toFixed(1)}%` : '0.0%')

  const delhiveryTotal = stats?.carriers?.delhivery.totalShipments ?? stats?.carriers?.delhivery.total ?? 0
  const velocityTotal = stats?.carriers?.velocity.totalShipments ?? stats?.carriers?.velocity.total ?? 0
  const carrierSum = delhiveryTotal + velocityTotal
  const delhiverySharePct = carrierSum > 0 ? (delhiveryTotal / carrierSum) * 100 : 0
  const velocitySharePct = carrierSum > 0 ? (velocityTotal / carrierSum) * 100 : 0
  const delhiveryDelRate = delhiveryTotal > 0 ? ((stats?.carriers?.delhivery.delivered ?? 0) / delhiveryTotal) * 100 : 0
  const velocityDelRate = velocityTotal > 0 ? ((stats?.carriers?.velocity.delivered ?? 0) / velocityTotal) * 100 : 0
  const dailyTrend = stats?.dailyTrend ?? []

  const queueModalMeta: Record<
    Exclude<QueueModalKind, null>,
    { title: string; desc: string; tone: 'amber' | 'blue' | 'red' | 'green'; fullPath: string }
  > = {
    dispatch: {
      title: 'Ready to dispatch queue',
      desc: 'Confirmed prepaid (#CONFIRMED) and approved COD orders ready for AWB generation.',
      tone: 'amber',
      fullPath: '/orders?tab=dispatch',
    },
    prepaid: {
      title: 'Priority prepaid dispatch',
      desc: 'Confirmed prepaid orders via GoKwik, UPI, or PhonePe waiting for carrier manifest.',
      tone: 'blue',
      fullPath: '/orders?filter=PREPAID_DISPATCH',
    },
    ndr: {
      title: 'NDR & delivery exceptions',
      desc: 'Active failed-delivery shipments waiting on courier re-attempt or RTO decision.',
      tone: 'red',
      fullPath: '/orders?filter=NDR',
    },
    new: {
      title: 'New intake & unconfirmed orders',
      desc: 'Recently synced Shopify orders awaiting manual #CONFIRMED approval or COD confirmation.',
      tone: 'green',
      fullPath: '/orders?tab=new',
    },
  }

  return (
    <div className="dash-wrap">
      {/* ─── 1. Executive Header (2 clean balanced rows) ────────── */}
      <header className="dash-header">
        <div className="dash-header-top">
          <div className="dash-header-identity">
            <div className="dash-meta-line">
              <span className="dash-live-dot" aria-hidden="true" />
              <span>{dateLabel}</span>
              <span>·</span>
              <span>{fmtCount(totalOrders)} orders ({periodMeta.summaryText})</span>
            </div>
            <h1 className="dash-title">{greeting}, {operatorName}.</h1>
          </div>

          <div
            className="dash-period-tabs"
            role="tablist"
            aria-label="Dashboard period filter"
            onKeyDown={(e) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
              e.preventDefault()
              const idx = PERIOD_OPTIONS.findIndex((p) => p.key === period)
              const next =
                e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                  ? PERIOD_OPTIONS.length - 1
                  : (idx + (e.key === 'ArrowRight' ? 1 : -1) + PERIOD_OPTIONS.length) % PERIOD_OPTIONS.length
              setPeriod(PERIOD_OPTIONS[next].key)
              const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
              btns[next]?.focus()
            }}
          >
            {PERIOD_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                id={`dash-period-tab-${opt.key}`}
                type="button"
                role="tab"
                tabIndex={period === opt.key ? 0 : -1}
                aria-selected={period === opt.key}
                aria-controls="dash-overview-panel"
                className={`dash-period-btn ${period === opt.key ? 'active' : ''}`}
                onClick={() => setPeriod(opt.key)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="dash-header-bar">
          <div className="dash-quick-links" role="group" aria-label="Operational shortcuts">
            <button
              type="button"
              className="dash-inline-stat"
              onClick={() => setQueueModal('dispatch')}
            >
              <span className={`dash-inline-dot ${readyToDispatch > 0 ? 'amber' : 'green'}`} aria-hidden="true" />
              <span><strong>{fmtCount(readyToDispatch)}</strong> ready to manifest</span>
            </button>
            <span className="dash-inline-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className="dash-inline-stat"
              onClick={() => setQueueModal('ndr')}
            >
              <span className={`dash-inline-dot ${ndrExceptions > 0 ? 'red' : 'green'}`} aria-hidden="true" />
              <span><strong>{fmtCount(ndrExceptions)}</strong> NDR exceptions</span>
            </button>
            {latestSettlement && (
              <>
                <span className="dash-inline-sep" aria-hidden="true">·</span>
                <button
                  type="button"
                  className="dash-inline-stat is-payout"
                  title={latestSettlement.bankUtr ? `UTR ${latestSettlement.bankUtr}` : `Batch ${latestSettlement.batchId}`}
                  onClick={() => setSettlementModalBatchId(latestSettlement.batchId)}
                >
                  <span className="dash-inline-dot green" aria-hidden="true" />
                  <span>{formatGatewayName(latestSettlement.gateway)} payout <strong>{formatMoney(latestSettlement.netAmount, 'INR')}</strong></span>
                </button>
              </>
            )}
          </div>

          <div className="dash-toolbar">
            <Button
              className="button-secondary button-small"
              onClick={() => {
                setCalcResult(null)
                setRateModalOpen(true)
              }}
            >
              <Icon name="tool" size={14} />
              Rate calculator
            </Button>
            <Button
              className="button-secondary button-small"
              loading={syncMutation.isPending && syncMutation.variables === 'tracking'}
              onClick={() => syncMutation.mutate('tracking')}
            >
              <Icon name="route" size={14} />
              Sync tracking
            </Button>
            <Button
              className="button-secondary button-small"
              loading={isFetching}
              onClick={() => refetch()}
            >
              <Icon name="zap" size={14} />
              Refresh
            </Button>
            <Button
              className="button-secondary button-small"
              loading={syncMutation.isPending && syncMutation.variables === 'webhooks'}
              onClick={() => syncMutation.mutate('webhooks')}
            >
              Webhooks
            </Button>
            <Button
              className="button-primary button-small"
              loading={syncMutation.isPending && syncMutation.variables === 'orders'}
              onClick={() => syncMutation.mutate('orders')}
            >
              <Icon name="refresh" size={14} />
              Sync orders
            </Button>
          </div>
        </div>
      </header>

      <div
        id="dash-overview-panel"
        role="tabpanel"
        aria-labelledby={`dash-period-tab-${period}`}
        style={{ display: 'contents' }}
      >
      {/* ─── 2. Urgency-Differentiated Operational Triage Strip ─── */}
      <section className="dash-triage-grid" aria-label="Immediate operational queues">
        <button
          type="button"
          className={`dash-triage-card ${readyToDispatch > 0 ? 'tone-amber' : 'tone-green'}`}
          onClick={() => setQueueModal('dispatch')}
        >
          <div className="dash-triage-left">
            <div className={`dash-triage-icon ${readyToDispatch > 0 ? 'amber' : 'green'}`}>
              <Icon name="truck" size={18} />
            </div>
            <div className="dash-triage-main">
              <span className="dash-triage-kicker">Dispatch queue</span>
              <div className="dash-triage-value-row">
                <span className="dash-triage-num">{fmtCount(readyToDispatch)}</span>
                <span className="dash-triage-title">Manifest pending</span>
              </div>
              <span className={`dash-triage-desc ${readyToDispatch === 0 ? 'is-urgent green' : ''}`}>
                {readyToDispatch === 0 ? 'All confirmed orders manifested' : 'Confirmed orders awaiting AWB'}
              </span>
            </div>
          </div>
          <span className="dash-triage-cta">Review</span>
        </button>

        <button
          type="button"
          className={`dash-triage-card ${prepaidPendingCount > 0 ? 'tone-blue' : 'tone-green'}`}
          onClick={() => setQueueModal('prepaid')}
        >
          <div className="dash-triage-left">
            <div className={`dash-triage-icon ${prepaidPendingCount > 0 ? 'blue' : 'green'}`}>
              <Icon name="zap" size={18} />
            </div>
            <div className="dash-triage-main">
              <span className="dash-triage-kicker">Priority SLA</span>
              <div className="dash-triage-value-row">
                <span className="dash-triage-num">{fmtCount(prepaidPendingCount)}</span>
                <span className="dash-triage-title">Prepaid unshipped</span>
              </div>
              <span className={`dash-triage-desc ${prepaidPendingCount > 0 ? 'is-urgent blue' : 'is-urgent green'}`}>
                {prepaidPendingCount > 0
                  ? 'Awaiting courier manifest'
                  : 'All confirmed prepaid cleared'}
              </span>
            </div>
          </div>
          <span className="dash-triage-cta">Inspect</span>
        </button>

        <button
          type="button"
          className={`dash-triage-card ${ndrExceptions > 0 ? 'tone-red' : 'tone-green'}`}
          onClick={() => setQueueModal('ndr')}
        >
          <div className="dash-triage-left">
            <div className={`dash-triage-icon ${ndrExceptions > 0 ? 'red' : 'green'}`}>
              <Icon name="alert" size={18} />
            </div>
            <div className="dash-triage-main">
              <span className="dash-triage-kicker">Delivery guard</span>
              <div className="dash-triage-value-row">
                <span className="dash-triage-num">{fmtCount(ndrExceptions)}</span>
                <span className="dash-triage-title">NDR & RTO alerts</span>
              </div>
              <span className={`dash-triage-desc ${ndrExceptions > 0 ? 'is-urgent red' : 'is-urgent green'}`}>
                {ndrExceptions > 0 ? 'Failed attempts & returns' : 'No active delivery exceptions'}
              </span>
            </div>
          </div>
          <span className="dash-triage-cta">Review</span>
        </button>
      </section>

      {kpis?.dispatchSla && (
        <section className="dash-sla" aria-label="Dispatch SLA">
          <div className="dash-sla-head">
            <strong>Dispatch SLA</strong>
            <span>Packed and with the courier, counted from order received. All open orders.</span>
          </div>
          {(['prepaid', 'cod'] as const).map((key) => {
            const sla = kpis.dispatchSla![key]
            return (
              <Link key={key} to="/orders?filter=DELAYED_DISPATCH" className={`dash-sla-item ${sla.late > 0 ? 'is-late' : ''}`}>
                <span>{key === 'prepaid' ? 'Prepaid' : 'COD confirmed'} · {sla.hours}h</span>
                <strong>{fmtCount(sla.late)} late</strong>
                <small>{fmtCount(sla.waiting)} not yet picked up</small>
              </Link>
            )
          })}
        </section>
      )}

      {/* ─── 3. Crisp 5-Card KPI Strip (Zero Truncation) ────────── */}
      <section className="dash-metrics-bar" aria-label="Key business metrics">
        <button type="button" className="dash-metric-cell is-primary" onClick={() => navigate('/orders?tab=delivered')}>
          <div className="dash-metric-head">
            <span>Net delivered sales</span>
            <Icon name="rupee" size={14} />
          </div>
          <span className="dash-metric-value">{formatMoney(deliveredRev, 'INR')}</span>
          <div className="dash-mini-track" aria-hidden="true">
            <span
              className="dash-mini-fill green"
              style={{ width: `${totalRev > 0 ? Math.min(100, (deliveredRev / totalRev) * 100) : 0}%` }}
            />
          </div>
          <span className="dash-metric-sub">
            <strong>{fmtCount(deliveredQty)}</strong> units · Gross {compactInrShort(totalRev)}
            {totalDiscounts > 0 ? ` · Disc ${compactInrShort(totalDiscounts)}` : ''}
            {totalShippingCollected > 0 ? ` · Ship ${compactInrShort(totalShippingCollected)}` : ''}
            {totalTax > 0 ? ` · Tax ${compactInrShort(totalTax)}` : ''}
          </span>
        </button>

        <button type="button" className="dash-metric-cell" onClick={() => navigate('/orders')}>
          <div className="dash-metric-head">
            <span>Total sale orders</span>
            <Icon name="box" size={14} />
          </div>
          <span className="dash-metric-value">{fmtCount(totalOrders)}</span>
          <div className="dash-mini-split" aria-hidden="true">
            <span className="dash-mini-seg indigo" style={{ width: `${prepaidMixPct}%` }} />
            <span className="dash-mini-seg amber" style={{ width: `${codMixPct}%` }} />
          </div>
          <span className="dash-metric-sub">
            <strong>{fmtCount(totalQty)}</strong> units · {prepaidMixPct}% Pre / {codMixPct}% COD
            {(exchangeOrdersCount > 0 || duplicateDraftsCount > 0) && (
              <> · Excl. {fmtCount(exchangeOrdersCount)} exch, {fmtCount(duplicateDraftsCount)} dup</>
            )}
          </span>
        </button>

        <button type="button" className="dash-metric-cell" onClick={() => navigate('/orders?tab=return')}>
          <div className="dash-metric-head">
            <span>Cancel · RTO · Return</span>
            <Icon name="return" size={14} />
          </div>
          <span className="dash-metric-value">
            {fmtCount(lossTotalCount)}{' '}
            <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--muted)' }}>
              ({lossPct.toFixed(1)}%)
            </span>
          </span>
          <div className="dash-mini-track" aria-hidden="true">
            <span
              className="dash-mini-fill red"
              style={{ width: `${Math.min(100, lossPct)}%` }}
            />
          </div>
          <span className="dash-metric-sub">
            Cancel <strong>{fmtCount(cancelledCount)}</strong> · RTO <strong>{fmtCount(rtoCount)}</strong> · Ret <strong>{fmtCount(customerReturnCount)}</strong>
            {' · '}Exchanges {fmtCount(exchangeOrdersCount)} ({fmtCount(exchangeQty)} qty)
          </span>
        </button>

        <button type="button" className="dash-metric-cell" onClick={() => navigate('/remittance')}>
          <div className="dash-metric-head">
            <span>Payment received</span>
            <Icon name="check" size={14} />
          </div>
          <span className="dash-metric-value" style={{ color: 'var(--tone-success-fg)' }}>
            {formatMoney(bankReceivedAmount, 'INR')}
          </span>
          <div className="dash-mini-track" aria-hidden="true">
            <span
              className="dash-mini-fill green"
              style={{ width: `${Math.min(100, bankReceivedPct)}%` }}
            />
          </div>
          <span className="dash-metric-sub">
            <strong>{bankReceivedPct.toFixed(1)}%</strong> collected of {compactInrShort(expectedCollectible)} collectible (UTR)
            {(kpis?.refundPendingOnLostAmount ?? 0) > 0 && (
              <> · {compactInrShort(kpis?.refundPendingOnLostAmount ?? 0)} refund pending</>
            )}
          </span>
        </button>

        <button type="button" className="dash-metric-cell" onClick={() => navigate('/remittance')}>
          <div className="dash-metric-head">
            <span>Pending payment</span>
            <Icon name="clock" size={14} />
          </div>
          <span className="dash-metric-value" style={{ color: pendingPaymentTotal > 0 ? 'var(--tone-warning-fg)' : 'var(--ink)' }}>
            {formatMoney(pendingPaymentTotal, 'INR')}
          </span>
          <div className="dash-mini-split" aria-hidden="true">
            <span className="dash-mini-seg amber" style={{ width: `${pendingDelivShare}%` }} />
            <span className="dash-mini-seg indigo" style={{ width: `${pendingOpenShare}%` }} />
          </div>
          <span className="dash-metric-sub">
            Deliv. unremitted <strong>{compactInrShort(pendingDeliveredUnremitted)}</strong> · Open <strong>{compactInrShort(pendingOpenInTransit)}</strong>
          </span>
        </button>
      </section>

      {/* ─── 3b. Interactive Overview Charts (Trend + Pie/Donuts) ─ */}
      <div className="dash-analytics-primary">
        <SalesTrendChart
          data={dailyTrend}
          periodLabel={periodMeta.summaryText}
          bucketUnit={period === 'today' || period === 'yesterday' ? '2h' : period === 'all' ? 'month' : 'day'}
        />

        <DonutChartCard
          title="Payment mix"
          subtitle="Gross order value by checkout method"
          centerValue={compactInrShort(totalRev)}
          centerLabel="Gross revenue"
          action={<Link to="/remittance" className="dash-link-btn">Remittances →</Link>}
          slices={[
            {
              key: 'gokwik',
              label: 'GoKwik Prepaid',
              sublabel: `${fmtCount(recon?.gokwikPrepaid.orderCount ?? 0)} orders`,
              value: gokwikAmt,
              displayValue: compactInrShort(gokwikAmt),
              color: 'var(--chart-indigo)',
              to: '/orders?gateway=gokwik',
            },
            {
              key: 'phonepe',
              label: 'PhonePe Prepaid',
              sublabel: `${fmtCount(recon?.phonepePrepaid.orderCount ?? 0)} orders`,
              value: phonepeAmt,
              displayValue: compactInrShort(phonepeAmt),
              color: 'var(--chart-emerald)',
              to: '/orders?gateway=phonepe',
            },
            {
              key: 'delhivery-cod',
              label: 'Delhivery COD',
              sublabel: `${fmtCount(recon?.delhiveryCod.orderCount ?? 0)} orders`,
              value: delhiveryCodAmt,
              displayValue: compactInrShort(delhiveryCodAmt),
              color: 'var(--chart-amber)',
              to: '/orders?gateway=cod',
            },
            {
              key: 'velocity-cod',
              label: 'Velocity COD',
              sublabel: `${fmtCount(recon?.velocityCod?.orderCount ?? 0)} orders`,
              value: velocityCodAmt,
              displayValue: compactInrShort(velocityCodAmt),
              color: 'var(--chart-crimson)',
              to: '/orders?gateway=cod',
            },
            ...(manualAmt > 0
              ? [
                  {
                    key: 'manual',
                    label: 'Direct / Manual',
                    sublabel: `${fmtCount(recon?.manualPrepaid.orderCount ?? 0)} orders`,
                    value: manualAmt,
                    displayValue: compactInrShort(manualAmt),
                    color: 'var(--chart-slate)',
                    to: '/orders',
                  },
                ]
              : []),
          ]}
          footer={
            <>
              <span>Pending bank payout</span>
              <strong>{formatMoney(pendingDeliveredUnremitted, 'INR')}</strong>
            </>
          }
        />
      </div>

      <div className="dash-analytics-secondary">
        <DonutChartCard
          title="Order lifecycle"
          subtitle="Active & completed orders by stage"
          centerValue={fmtCount(pipelineTotal)}
          centerLabel="Orders"
          slices={[
            { key: 'delivered', label: 'Delivered', value: stage4Total, displayValue: fmtCount(stage4Total), color: 'var(--chart-emerald)', to: '/orders?tab=delivered' },
            { key: 'intake', label: 'Intake', value: stage1Total, displayValue: fmtCount(stage1Total), color: 'var(--chart-slate)', to: '/orders?tab=new' },
            { key: 'manifest', label: 'Manifest', value: stage2Total, displayValue: fmtCount(stage2Total), color: 'var(--chart-amber)', to: '/orders?tab=dispatch' },
            { key: 'transit', label: 'In transit', value: stage3Total, displayValue: fmtCount(stage3Total), color: 'var(--chart-indigo)', to: '/orders?tab=transit' },
            { key: 'exceptions', label: 'NDR, RTO & Returns', value: stage5Total, displayValue: fmtCount(stage5Total), color: 'var(--chart-crimson)', to: '/orders?tab=return' },
            { key: 'cancelled', label: 'Cancelled', value: stage6Cancelled, displayValue: fmtCount(stage6Cancelled), color: 'var(--muted)', to: '/orders?tab=cancel' },
          ]}
        />

        <DonutChartCard
          title="Courier split"
          subtitle="Dispatched shipments by carrier"
          centerValue={fmtCount(carrierSum)}
          centerLabel="Shipments"
          action={<Link to="/settings" className="dash-link-btn">Routing →</Link>}
          slices={[
            {
              key: 'delhivery',
              label: 'Delhivery Express',
              sublabel: `${delhiveryDelRate.toFixed(1)}% delivered`,
              value: delhiveryTotal,
              displayValue: fmtCount(delhiveryTotal),
              color: 'var(--chart-crimson)',
            },
            {
              key: 'velocity',
              label: 'Velocity Shipping',
              sublabel: `${velocityDelRate.toFixed(1)}% delivered`,
              value: velocityTotal,
              displayValue: fmtCount(velocityTotal),
              color: 'var(--chart-indigo)',
            },
          ]}
          footer={
            <>
              <span>Primary priority</span>
              <strong>{(stats?.carriers?.activePriority || stats?.carriers?.priority) === 'VELOCITY_FIRST' ? 'Velocity First' : 'Delhivery First'}</strong>
            </>
          }
        />

        <TopStatesBarCard
          items={topStates}
          originLabel={`From ${stats?.delhiveryStatus?.originCity || 'Surat'}, ${stats?.delhiveryStatus?.originState || 'Gujarat'} (${stats?.delhiveryStatus?.originPincode || '395002'})`}
        />
      </div>

      {/* ─── 4. Order Lifecycle Reconciliation + Fulfillment Pipeline ─ */}
      <section className="dash-card" aria-label="Order lifecycle reconciliation and fulfillment pipeline">
        <div className="dash-card-head">
          <div>
            <h2 className="dash-card-title">Order lifecycle reconciliation</h2>
            <p className="dash-card-subtitle">
              Delivered + Open / Transit / NDR + Cancel + RTO + Customer Return = Total sale orders ({fmtCount(lcTotal.qty)} units)
              {exchangeOrdersCount > 0 ? ` · ${fmtCount(exchangeOrdersCount)} exchange replacement(s) tracked separately` : ''}
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <span className={`dash-badge ${lcMatchedCount === lcTotal.count && lcMatchedQty === lcTotal.qty ? 'green' : 'red'}`}>
              {fmtCount(lcMatchedCount)} / {fmtCount(lcTotal.count)} matched
            </span>
            <Link to="/orders" className="dash-link-btn">
              View all orders →
            </Link>
          </div>
        </div>

        <div
          className="dash-pipe-distribution"
          role="img"
          aria-label={`Reconciliation: Delivered ${lcShare(lcDelivered.count)}, Open and in transit ${lcShare(lcOpen.count)}, Cancel ${lcShare(lcCancelled.count)}, RTO ${lcShare(lcRto.count)}, Customer return ${lcShare(lcReturn.count)}`}
        >
          {lcDelivered.count > 0 && <span className="dash-pipe-seg green" style={{ flexGrow: lcDelivered.count }} title={`Delivered: ${fmtCount(lcDelivered.count)} orders · ${fmtCount(lcDelivered.qty)} qty (${lcShare(lcDelivered.count)})`} />}
          {lcOpen.count > 0 && <span className="dash-pipe-seg blue" style={{ flexGrow: lcOpen.count }} title={`Open / Transit / NDR: ${fmtCount(lcOpen.count)} orders · ${fmtCount(lcOpen.qty)} qty (${lcShare(lcOpen.count)})`} />}
          {lcCancelled.count > 0 && <span className="dash-pipe-seg slate" style={{ flexGrow: lcCancelled.count }} title={`Cancelled: ${fmtCount(lcCancelled.count)} orders · ${fmtCount(lcCancelled.qty)} qty (${lcShare(lcCancelled.count)})`} />}
          {lcRto.count > 0 && <span className="dash-pipe-seg amber" style={{ flexGrow: lcRto.count }} title={`RTO: ${fmtCount(lcRto.count)} orders · ${fmtCount(lcRto.qty)} qty (${lcShare(lcRto.count)})`} />}
          {lcReturn.count > 0 && <span className="dash-pipe-seg red" style={{ flexGrow: lcReturn.count }} title={`Customer Return: ${fmtCount(lcReturn.count)} orders · ${fmtCount(lcReturn.qty)} qty (${lcShare(lcReturn.count)})`} />}
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(155px, 1fr))',
            gap: '8px',
            marginBottom: '12px',
          }}
        >
          {[
            { label: 'Delivered', dot: 'green', metric: lcDelivered, to: '/orders?tab=delivered' },
            { label: 'Open / Transit / NDR', dot: 'blue', metric: lcOpen, to: '/orders?tab=transit' },
            { label: 'Cancelled', dot: 'slate', metric: lcCancelled, to: '/orders?tab=cancel' },
            { label: 'RTO', dot: 'amber', metric: lcRto, to: '/orders?tab=return' },
            { label: 'Customer Return', dot: 'red', metric: lcReturn, to: '/orders?tab=return' },
          ].map((b) => (
            <button
              key={b.label}
              type="button"
              className="dash-stage-btn"
              onClick={() => navigate(b.to)}
            >
              <div className="dash-stage-top">
                <span className="dash-stage-name">
                  <span className={`dash-stage-dot ${b.dot}`} aria-hidden="true" />
                  {b.label}
                </span>
                <span className="dash-stage-count">{fmtCount(b.metric.count)}</span>
              </div>
              <div className="dash-stage-lines">
                <span className="dash-stage-line">
                  <span>{fmtCount(b.metric.qty)} units · {lcShare(b.metric.count)}</span>
                  <strong>{compactInrShort(b.metric.amount)}</strong>
                </span>
              </div>
            </button>
          ))}
        </div>

        <div className="dash-pipeline-rail">
          <button
            type="button"
            className="dash-stage-btn"
            onClick={() => setQueueModal('new')}
          >
            <div className="dash-stage-top">
              <span className="dash-stage-name">
                <span className="dash-stage-dot slate" aria-hidden="true" />
                1. Intake
              </span>
              <span className="dash-stage-count">{fmtCount(stage1Total)}</span>
            </div>
            <div className="dash-stage-lines">
              <span className="dash-stage-line">
                <span>New orders</span>
                <strong>{fmtCount(stage1Total)}</strong>
              </span>
              <span className="dash-stage-line">
                <span>Unverified</span>
                <strong>{fmtCount(funnel?.intake.unverified ?? 0)}</strong>
              </span>
            </div>
          </button>

          <span className="dash-stage-sep" aria-hidden="true">›</span>

          <button
            type="button"
            className="dash-stage-btn"
            onClick={() => setQueueModal('dispatch')}
          >
            <div className="dash-stage-top">
              <span className="dash-stage-name">
                <span className="dash-stage-dot amber" aria-hidden="true" />
                2. Manifest
              </span>
              <span className="dash-stage-count">{fmtCount(stage2Total)}</span>
            </div>
            <div className="dash-stage-lines">
              <span className="dash-stage-line">
                <span>Pending manifest</span>
                <strong>{fmtCount(funnel?.warehouse.dispatchPending ?? 0)}</strong>
              </span>
              <span className="dash-stage-line">
                <span>Label printed</span>
                <strong>{fmtCount(funnel?.warehouse.dispatched ?? 0)}</strong>
              </span>
            </div>
          </button>

          <span className="dash-stage-sep" aria-hidden="true">›</span>

          <button
            type="button"
            className="dash-stage-btn"
            onClick={() => navigate('/orders?tab=transit')}
          >
            <div className="dash-stage-top">
              <span className="dash-stage-name">
                <span className="dash-stage-dot blue" aria-hidden="true" />
                3. In transit
              </span>
              <span className="dash-stage-count">{fmtCount(stage3Total)}</span>
            </div>
            <div className="dash-stage-lines">
              <span className="dash-stage-line">
                <span>Hub transit</span>
                <strong>{fmtCount((funnel?.logistics.shipped ?? 0) + (funnel?.logistics.inTransit ?? 0))}</strong>
              </span>
              <span className="dash-stage-line">
                <span>Out for delivery</span>
                <strong>{fmtCount(funnel?.logistics.outForDelivery ?? 0)}</strong>
              </span>
            </div>
          </button>

          <span className="dash-stage-sep" aria-hidden="true">›</span>

          <button
            type="button"
            className="dash-stage-btn"
            onClick={() => navigate('/orders?tab=delivered')}
          >
            <div className="dash-stage-top">
              <span className="dash-stage-name">
                <span className="dash-stage-dot green" aria-hidden="true" />
                4. Delivered
              </span>
              <span className="dash-stage-count">{fmtCount(stage4Total)}</span>
            </div>
            <div className="dash-stage-lines">
              <span className="dash-stage-line">
                <span>Completed</span>
                <strong>{fmtCount(stage4Total)}</strong>
              </span>
              <span className="dash-stage-line">
                <span>Delivery rate</span>
                <strong>{deliveryRatePct.toFixed(0)}%</strong>
              </span>
            </div>
          </button>

          <span className="dash-stage-sep" aria-hidden="true">›</span>

          <button
            type="button"
            className="dash-stage-btn"
            onClick={() => setQueueModal('ndr')}
          >
            <div className="dash-stage-top">
              <span className="dash-stage-name">
                <span className="dash-stage-dot red" aria-hidden="true" />
                5. NDR & Returns
              </span>
              <span className="dash-stage-count">{fmtCount(stage5Total)}</span>
            </div>
            <div className="dash-stage-lines">
              <span className="dash-stage-line">
                <span>NDR / Failed</span>
                <strong>{fmtCount(funnel?.finalMile.failedDelivery ?? 0)}</strong>
              </span>
              <span className="dash-stage-line">
                <span>RTO · Returns</span>
                <strong>{fmtCount(totalRtoFunnel)} · {fmtCount(totalReturnFunnel)}</strong>
              </span>
            </div>
          </button>
        </div>

        {leakage && (
          <Link className="dash-leak" to={period === 'all' ? '/leakage' : `/leakage?period=${period}`}>
            <span className="dash-leak-title">
              <strong>Leakage after dispatch</strong>
              <small>
                {leakage.byCause.length
                  ? leakage.byCause.slice(0, 3).map((c) => `${c.label} ${c.count}`).join(' · ')
                  : 'No failed or returned parcels'}
              </small>
            </span>
            <span><small>Failed + RTO</small><strong>{fmtCount(leakage.total)}</strong></span>
            <span><small>Value</small><strong>{formatMoney(leakage.value, 'INR')}</strong></span>
            {(['COURIER', 'OURS', 'CUSTOMER', 'UNKNOWN'] as const).map((side) => (
              <span key={side}><small>{FAULT_SIDE_LABEL[side]}</small><strong>{fmtCount(leakage.bySide[side].count)}</strong></span>
            ))}
            <span className="dash-leak-cta">Open report</span>
          </Link>
        )}
      </section>

      {/* ─── 5. Two-Column Split: Carriers & Money Reconciliation ─ */}
      <div className="dash-two-col">
        {/* Left: Carriers */}
        <section className="dash-card dash-card-fill" aria-label="Carrier status">
          <div className="dash-card-head">
            <div>
              <h2 className="dash-card-title">Courier partners</h2>
              <p className="dash-card-subtitle">Live shipment volume & delivery performance</p>
            </div>
            <Link to="/settings" className="dash-link-btn">
              Routing rules →
            </Link>
          </div>

          {stats?.carriers && (
            <div className="dash-carrier-section">
              <div className="dash-share-block">
                <div className="dash-split-bar" aria-hidden="true">
                  {delhiveryTotal > 0 && (
                    <div className="dash-split-seg red" style={{ flexGrow: delhiveryTotal }} />
                  )}
                  {velocityTotal > 0 && (
                    <div className="dash-split-seg blue" style={{ flexGrow: velocityTotal }} />
                  )}
                </div>
                <div className="dash-legend-row">
                  <span className="dash-legend-item">
                    <span className="dash-legend-dot red" aria-hidden="true" />
                    Delhivery {delhiverySharePct.toFixed(0)}% share
                  </span>
                  <span className="dash-legend-item">
                    <span className="dash-legend-dot blue" aria-hidden="true" />
                    Velocity {velocitySharePct.toFixed(0)}% share
                  </span>
                </div>
              </div>

              <div className="dash-carrier-list">
                <div className="dash-carrier-row">
                  <div className="dash-carrier-head">
                    <div className="dash-carrier-brand">
                      <div className="dash-carrier-logo">
                        <BrandLogo
                          brand="delhivery"
                          variant="logo"
                          preferCdn={false}
                          style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                        />
                      </div>
                      <div>
                        <div className="dash-carrier-title">Delhivery Express B2C</div>
                        <div className="dash-carrier-role">Surface & Air</div>
                      </div>
                    </div>
                    <div className="dash-badge-group">
                      {(stats.carriers.activePriority || stats.carriers.priority) === 'DELHIVERY_FIRST' && (
                        <span className="dash-badge blue">Primary</span>
                      )}
                      <span className="dash-badge green">{stats.carriers.delhivery.status || 'Active'}</span>
                    </div>
                  </div>
                  <div className="dash-carrier-stats">
                    <div className="dash-carrier-stat">
                      <span>Dispatched</span>
                      <strong>{fmtCount(delhiveryTotal)}</strong>
                    </div>
                    <div className="dash-carrier-stat">
                      <span>In transit</span>
                      <strong className="tone-blue">{fmtCount(stats.carriers.delhivery.inTransit)}</strong>
                    </div>
                    <div className="dash-carrier-stat">
                      <span>Delivered</span>
                      <strong className="tone-green">{fmtCount(stats.carriers.delhivery.delivered)}</strong>
                    </div>
                    <div className="dash-carrier-stat">
                      <span>NDR</span>
                      <strong className={stats.carriers.delhivery.ndr > 0 ? 'tone-red' : ''}>
                        {fmtCount(stats.carriers.delhivery.ndr)}
                      </strong>
                    </div>
                  </div>
                  <div className="dash-carrier-progress">
                    <div className="dash-mini-track" aria-hidden="true">
                      <span className="dash-mini-fill green" style={{ width: `${Math.min(100, delhiveryDelRate)}%` }} />
                    </div>
                    <span className="dash-carrier-rate">{delhiveryDelRate.toFixed(1)}% delivered</span>
                  </div>
                </div>

                <div className="dash-carrier-row">
                  <div className="dash-carrier-head">
                    <div className="dash-carrier-brand">
                      <div className="dash-carrier-logo">
                        <BrandLogo
                          brand="velocity"
                          variant="logo"
                          preferCdn={false}
                          style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
                        />
                      </div>
                      <div>
                        <div className="dash-carrier-title">Velocity Shipping Network</div>
                        <div className="dash-carrier-role">Aggregator failover</div>
                      </div>
                    </div>
                    <div className="dash-badge-group">
                      {(stats.carriers.activePriority || stats.carriers.priority) === 'VELOCITY_FIRST' && (
                        <span className="dash-badge blue">Primary</span>
                      )}
                      <span className={`dash-badge ${stats.carriers.velocity.configured ? 'green' : 'amber'}`}>
                        {stats.carriers.velocity.configured ? 'Connected' : 'Standby'}
                      </span>
                    </div>
                  </div>
                  <div className="dash-carrier-stats">
                    <div className="dash-carrier-stat">
                      <span>Dispatched</span>
                      <strong>{fmtCount(velocityTotal)}</strong>
                    </div>
                    <div className="dash-carrier-stat">
                      <span>In transit</span>
                      <strong className="tone-blue">{fmtCount(stats.carriers.velocity.inTransit)}</strong>
                    </div>
                    <div className="dash-carrier-stat">
                      <span>Delivered</span>
                      <strong className="tone-green">{fmtCount(stats.carriers.velocity.delivered)}</strong>
                    </div>
                    <div className="dash-carrier-stat">
                      <span>NDR</span>
                      <strong className={stats.carriers.velocity.ndr > 0 ? 'tone-red' : ''}>
                        {fmtCount(stats.carriers.velocity.ndr)}
                      </strong>
                    </div>
                  </div>
                  <div className="dash-carrier-progress">
                    <div className="dash-mini-track" aria-hidden="true">
                      <span className="dash-mini-fill green" style={{ width: `${Math.min(100, velocityDelRate)}%` }} />
                    </div>
                    <span className="dash-carrier-rate">{velocityDelRate.toFixed(1)}% delivered</span>
                  </div>
                </div>
              </div>

              <div className="dash-routing-note">
                Priority: <strong>{(stats.carriers.activePriority || stats.carriers.priority) === 'VELOCITY_FIRST' ? 'Velocity First' : 'Delhivery First'}</strong>
                {' · Auto-failover: '}
                <strong>{stats.carriers.autoFailover ? 'Enabled' : 'Disabled'}</strong>
              </div>
            </div>
          )}
        </section>

        {/* Right: Payments & Bank Settlements (4 Real Rails) */}
        <section className="dash-card dash-card-fill" aria-label="Payment and settlement summary">
          <div className="dash-card-head">
            <div>
              <h2 className="dash-card-title">Payments &amp; bank settlements</h2>
              <p className="dash-card-subtitle">
                Collectible {formatMoney(expectedCollectible, 'INR')} · <strong>{bankReceivedPct.toFixed(1)}%</strong> bank-verified ({formatMoney(bankReceivedAmount, 'INR')} received · {formatMoney(pendingPaymentTotal, 'INR')} pending)
              </p>
            </div>
            <Link to="/remittance" className="dash-link-btn">
              Remittances →
            </Link>
          </div>

          <div className="dash-pay-body">
            <div className="dash-share-block">
              <div
                className="dash-split-bar"
                title={`GoKwik ${gokwikPct.toFixed(1)}% · PhonePe ${phonepePct.toFixed(1)}% · Delhivery COD ${delhiveryCodPct.toFixed(1)}% · Velocity COD ${velocityCodPct.toFixed(1)}%`}
                aria-hidden="true"
              >
                {gokwikAmt > 0 && <div className="dash-split-seg blue" style={{ flexGrow: gokwikAmt }} />}
                {phonepeAmt > 0 && <div className="dash-split-seg green" style={{ flexGrow: phonepeAmt }} />}
                {delhiveryCodAmt > 0 && <div className="dash-split-seg amber" style={{ flexGrow: delhiveryCodAmt }} />}
                {velocityCodAmt > 0 && <div className="dash-split-seg red" style={{ flexGrow: velocityCodAmt }} />}
              </div>
              <div className="dash-legend-row">
                <span className="dash-legend-item">
                  <span className="dash-legend-dot blue" aria-hidden="true" />
                  GoKwik {gokwikPct.toFixed(1)}%
                </span>
                <span className="dash-legend-item">
                  <span className="dash-legend-dot green" aria-hidden="true" />
                  PhonePe {phonepePct.toFixed(1)}%
                </span>
                <span className="dash-legend-item">
                  <span className="dash-legend-dot amber" aria-hidden="true" />
                  Delhivery COD {delhiveryCodPct.toFixed(1)}%
                </span>
                <span className="dash-legend-item">
                  <span className="dash-legend-dot red" aria-hidden="true" />
                  Velocity COD {velocityCodPct.toFixed(1)}%
                </span>
              </div>
            </div>

            <div className="dash-recon-rows">
              <div className="dash-recon-row">
                <div className="dash-recon-row-left">
                  <span className="dash-recon-name">
                    <span className="dash-legend-dot blue" aria-hidden="true" />
                    <span>GoKwik Prepaid</span>
                    <span className="dash-badge blue">{fmtCount(recon?.gokwikPrepaid.orderCount ?? 0)} orders</span>
                  </span>
                  <span className="dash-recon-meta">
                    Received {formatMoney(recon?.gokwikPrepaid.receivedAmount ?? 0, 'INR')} · Pending{' '}
                    {formatMoney(recon?.gokwikPrepaid.pendingAmount ?? 0, 'INR')}
                  </span>
                </div>
                <div className="dash-recon-right">
                  <div className="dash-recon-amt">{formatMoney(gokwikAmt, 'INR')}</div>
                  <Link to="/orders?gateway=gokwik" className="dash-link-btn">
                    {gokwikPct.toFixed(1)}% · View orders →
                  </Link>
                </div>
              </div>

              <div className="dash-recon-row">
                <div className="dash-recon-row-left">
                  <span className="dash-recon-name">
                    <span className="dash-legend-dot green" aria-hidden="true" />
                    <span>PhonePe Prepaid</span>
                    <span className="dash-badge green">{fmtCount(recon?.phonepePrepaid.orderCount ?? 0)} orders</span>
                  </span>
                  <span className="dash-recon-meta">
                    Received {formatMoney(recon?.phonepePrepaid.receivedAmount ?? 0, 'INR')} · Pending{' '}
                    {formatMoney(recon?.phonepePrepaid.pendingAmount ?? 0, 'INR')}
                  </span>
                </div>
                <div className="dash-recon-right">
                  <div className="dash-recon-amt">{formatMoney(phonepeAmt, 'INR')}</div>
                  <Link to="/orders?gateway=phonepe" className="dash-link-btn">
                    {phonepePct.toFixed(1)}% · View orders →
                  </Link>
                </div>
              </div>

              <div className="dash-recon-row">
                <div className="dash-recon-row-left">
                  <span className="dash-recon-name">
                    <span className="dash-legend-dot amber" aria-hidden="true" />
                    <span>Delhivery COD</span>
                    <span className="dash-badge amber">{fmtCount(recon?.delhiveryCod.orderCount ?? 0)} orders</span>
                  </span>
                  <span className="dash-recon-meta">
                    Received {formatMoney(recon?.delhiveryCod.receivedAmount ?? recon?.delhiveryCod.remittedAmount ?? 0, 'INR')} · Pending{' '}
                    {formatMoney(recon?.delhiveryCod.pendingAmount ?? recon?.delhiveryCod.pendingRemittance ?? 0, 'INR')}
                  </span>
                </div>
                <div className="dash-recon-right">
                  <div className="dash-recon-amt">{formatMoney(delhiveryCodAmt, 'INR')}</div>
                  <Link to="/orders?gateway=cod" className="dash-link-btn">
                    {delhiveryCodPct.toFixed(1)}% · View orders →
                  </Link>
                </div>
              </div>

              <div className="dash-recon-row">
                <div className="dash-recon-row-left">
                  <span className="dash-recon-name">
                    <span className="dash-legend-dot red" aria-hidden="true" />
                    <span>Velocity COD</span>
                    <span className="dash-badge red">{fmtCount(recon?.velocityCod?.orderCount ?? 0)} orders</span>
                  </span>
                  <span className="dash-recon-meta">
                    Received {formatMoney(recon?.velocityCod?.receivedAmount ?? recon?.velocityCod?.remittedAmount ?? 0, 'INR')} · Pending{' '}
                    {formatMoney(recon?.velocityCod?.pendingAmount ?? recon?.velocityCod?.pendingRemittance ?? 0, 'INR')}
                  </span>
                </div>
                <div className="dash-recon-right">
                  <div className="dash-recon-amt">{formatMoney(velocityCodAmt, 'INR')}</div>
                  <Link to="/orders?gateway=cod" className="dash-link-btn">
                    {velocityCodPct.toFixed(1)}% · View orders →
                  </Link>
                </div>
              </div>

              {(recon?.manualPrepaid.orderCount ?? 0) > 0 && (
                <div className="dash-recon-row">
                  <div className="dash-recon-row-left">
                    <span className="dash-recon-name">
                      <span className="dash-legend-dot slate" aria-hidden="true" />
                      <span>Direct / Manual</span>
                      <span className="dash-badge">{fmtCount(recon?.manualPrepaid.orderCount ?? 0)} orders</span>
                    </span>
                    <span className="dash-recon-meta">
                      Received {formatMoney(recon?.manualPrepaid.receivedAmount ?? 0, 'INR')} · Pending{' '}
                      {formatMoney(recon?.manualPrepaid.pendingAmount ?? 0, 'INR')}
                    </span>
                  </div>
                  <div className="dash-recon-right">
                    <div className="dash-recon-amt">{formatMoney(manualAmt, 'INR')}</div>
                    <Link to="/orders" className="dash-link-btn">
                      {((manualAmt / revDenom) * 100).toFixed(1)}% · View orders →
                    </Link>
                  </div>
                </div>
              )}
            </div>

            {latestSettlement ? (
              <div className="dash-settlement-strip">
                <div className="dash-settlement-info">
                  <div className="dash-settlement-title">
                    <span>Latest {formatGatewayName(latestSettlement.gateway)} payout</span>
                    <span className="dash-settlement-amt">{formatMoney(latestSettlement.netAmount, 'INR')}</span>
                  </div>
                  <div className="dash-settlement-meta">
                    Batch <span className="dash-mono-code">{latestSettlement.batchId}</span>
                    {' · UTR '}
                    <span className="dash-mono-code">{latestSettlement.bankUtr || 'Pending'}</span>
                    {' · '}
                    {fmtCount(latestSettlement.orderCount)} orders, {fmtCount(latestSettlement.refundCount)} refund
                  </div>
                </div>
                <Button
                  className="button-secondary button-small"
                  onClick={() => setSettlementModalBatchId(latestSettlement.batchId)}
                >
                  Inspect batch
                </Button>
              </div>
            ) : (
              <div className="dash-routing-note dash-routing-empty">
                <span>No gateway settlement batch synced yet.</span>
                <Link to="/remittance" className="dash-link-btn">Open remittances →</Link>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* ─── 6. Recent Orders Table ─────────────────────────────── */}
      <section className="dash-card" aria-label="Recent orders">
        <div className="dash-card-head">
          <div>
            <h2 className="dash-card-title">Recent orders</h2>
            <p className="dash-card-subtitle">Latest {fmtCount(recentOrders.length)} orders matching selected window</p>
          </div>
          <Link to="/orders" className="dash-link-btn">
            View all orders →
          </Link>
        </div>

        {recentOrders.length > 0 ? (
          <div className="dash-table-wrap">
            <table className="dash-table">
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Destination</th>
                  <th>Channel</th>
                  <th style={{ textAlign: 'right' }}>Qty</th>
                  <th style={{ textAlign: 'right' }}>Amount</th>
                  <th style={{ textAlign: 'right' }}>Est. freight</th>
                  <th>Status</th>
                  <th>AWB</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((order) => (
                  <tr key={order.id} onClick={() => navigate(`/orders/${order.id}`)}>
                    <td>
                      <Link
                        to={`/orders/${order.id}`}
                        className="dash-order-num"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {order.shopifyOrderName}
                      </Link>
                      <span className="dash-cell-sub">{formatDate((order as any).shopifyCreatedAt || order.createdAt)}</span>
                    </td>
                    <td>
                      <strong>{order.customerName}</strong>
                      <span className="dash-cell-sub">{order.customerPhone}</span>
                    </td>
                    <td>
                      <span>{order.customerState || 'Other'}</span>
                      <span className="dash-cell-sub">{order.customerCity}</span>
                    </td>
                    <td>
                      <span>{order.salesChannel || 'Online Store'}</span>
                      <span className="dash-cell-sub" style={{ textTransform: 'capitalize' }}>
                        {order.isExchange ? 'Exchange (₹0)' : (order.paymentGateway || order.paymentMethod)}
                      </span>
                    </td>
                    <td className="dash-num-cell" style={{ textAlign: 'right' }}>
                      {fmtCount(order.totalQty ?? order.itemsCount)}
                    </td>
                    <td className="dash-num-cell" style={{ textAlign: 'right' }}>{formatMoney(order.totalAmount, order.currency)}</td>
                    <td className="dash-num-cell" style={{ textAlign: 'right' }}>
                      {formatMoney(order.estimatedShippingCost ?? 0, 'INR')}
                      <span className="dash-cell-sub">
                        {order.shippingZoneCode ? `Zone ${order.shippingZoneCode}` : 'Surface'}
                      </span>
                    </td>
                    <td>
                      <StatusBadge status={order.status} />
                    </td>
                    <td>
                      {order.waybillNumber ? (
                        <a
                          href={carrierTrackingUrl((order as any).courier || (order as any).shipment?.courier, order.waybillNumber)}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(e) => e.stopPropagation()}
                          className="dash-mono-code dash-awb-link"
                        >
                          {order.waybillNumber} ↗
                        </a>
                      ) : (
                        <span className="dash-cell-sub">Unassigned</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <Button
                        className="button-secondary button-small"
                        onClick={(e) => {
                          e.stopPropagation()
                          navigate(`/orders/${order.id}`)
                        }}
                      >
                        Inspect
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            title="No orders found in this period"
            description="Switch time filter at the top right or click Sync orders."
          />
        )}
      </section>
      </div>

      {/* ─── POP-UP 1: Dispatch & Operational Queue Modal ────────── */}
      {queueModal && (
        <div
          className="dash-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dash-queue-modal-title"
          onClick={() => !isBulkDispatching && setQueueModal(null)}
        >
          <div className="dash-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="dash-modal-header">
              <div className="dash-modal-title-group">
                <div className={`dash-modal-icon ${queueModalMeta[queueModal].tone}`}>
                  <Icon name={queueModal === 'ndr' ? 'alert' : queueModal === 'new' ? 'box' : 'truck'} size={18} />
                </div>
                <div>
                  <h3 id="dash-queue-modal-title" className="dash-modal-title">
                    {queueModalMeta[queueModal].title}
                    {(() => {
                      const shown = queueQuery.data?.length ?? 0
                      const totalForQueue =
                        queueModal === 'dispatch'
                          ? readyToDispatch
                          : queueModal === 'prepaid'
                          ? prepaidPendingCount
                          : queueModal === 'ndr'
                          ? ndrExceptions
                          : stage1Total
                      if (!queueQuery.data) return ''
                      return totalForQueue > shown ? ` (showing ${shown} of ${fmtCount(totalForQueue)})` : ` (${shown})`
                    })()}
                  </h3>
                  <p className="dash-modal-desc">{queueModalMeta[queueModal].desc}</p>
                </div>
              </div>
              <button
                type="button"
                className="dash-modal-close"
                aria-label="Close popup"
                disabled={isBulkDispatching}
                onClick={() => setQueueModal(null)}
              >
                <Icon name="close" size={18} />
              </button>
            </div>

            <div className="dash-modal-body">
              {queueQuery.isLoading ? (
                <LoadingState label="Loading queue orders…" />
              ) : queueQuery.isError ? (
                <ErrorBox message={apiError(queueQuery.error)} />
              ) : (queueQuery.data?.length ?? 0) === 0 ? (
                <EmptyState
                  title="Queue is clear"
                  description="No orders currently require action in this queue."
                  icon="check"
                />
              ) : (
                <div className="dash-modal-list">
                  {queueQuery.data!.map((order) => {
                    const isCod = order.paymentMethod === 'COD'
                    const needsDispatchAction = queueModal === 'dispatch' || queueModal === 'prepaid'
                    const needsOrderConfirm =
                      queueModal === 'new' &&
                      !isApprovedForDispatch(order) &&
                      !isHighRtoCancel(order) &&
                      !order.shipment?.waybillNumber
                    const confirmedTagged = hasConfirmedTag(order.tags)
                    const isVelocity = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber)

                    return (
                      <div className="dash-modal-item" key={order.id}>
                        <div className="dash-modal-item-left">
                          <div className="dash-modal-item-top">
                            <Link
                              to={`/orders/${order.id}`}
                              className="dash-order-num"
                              onClick={() => setQueueModal(null)}
                            >
                              {order.shopifyOrderName}
                            </Link>
                            <StatusBadge status={order.status} />
                            {confirmedTagged && (
                              <span className="dash-badge green" title="Confirmed on Shopify (#CONFIRMED)">
                                #CONFIRMED
                              </span>
                            )}
                            {hasDispatchThisTag(order.tags) && needsDispatchAction && (
                              <span className="dash-badge blue" title="Queued for dispatch (#DISPATCH_THIS on Shopify)">
                                #DISPATCH_THIS
                              </span>
                            )}
                            <span className={`dash-badge ${isCod ? 'amber' : 'blue'}`}>
                              {isCod ? 'COD' : 'Prepaid'} · {formatMoney(order.totalAmount, order.currency)}
                            </span>
                          </div>
                          <div className="dash-modal-item-sub">
                            {order.customerName} · {order.customerCity}, {order.customerState} {order.customerPincode}
                            {order.shipment?.trackingStatus ? ` · ${order.shipment.trackingStatus}` : ''}
                            {order.shipment?.waybillNumber ? ` · AWB ${order.shipment.waybillNumber}` : ''}
                            {isVelocity ? ' (Velocity)' : ''}
                          </div>
                        </div>

                        <div className="dash-modal-item-actions">
                          {queueModal === 'ndr' && isActiveNdrOrder(order) && (
                            <Button
                              className="button-danger button-small"
                              onClick={() => setNdrModalOrder(order)}
                            >
                              Resolve NDR
                            </Button>
                          )}
                          {needsDispatchAction && (
                            <Button
                              className="button-primary button-small"
                              loading={dispatchingOrderId === order.id}
                              disabled={isBulkDispatching || (dispatchingOrderId !== null && dispatchingOrderId !== order.id)}
                              onClick={() => handleDispatchOne(order.id)}
                            >
                              Dispatch AWB
                            </Button>
                          )}
                          {needsOrderConfirm && (
                            <Button
                              className="button-primary button-small"
                              loading={confirmingCodId === order.id}
                              disabled={confirmingCodId !== null && confirmingCodId !== order.id}
                              onClick={() => handleConfirmCod(order.id, isCod)}
                            >
                              {isCod ? 'Confirm COD' : 'Confirm order'}
                            </Button>
                          )}
                          <Button
                            className="button-secondary button-small"
                            onClick={() => {
                              setQueueModal(null)
                              navigate(`/orders/${order.id}`)
                            }}
                          >
                            View
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            <div className="dash-modal-footer">
              <Button
                className="button-secondary"
                disabled={isBulkDispatching}
                onClick={() => {
                  const target = queueModalMeta[queueModal].fullPath
                  setQueueModal(null)
                  navigate(target)
                }}
              >
                Open full orders view
              </Button>
              <div style={{ display: 'flex', gap: '8px' }}>
                <Button
                  className="button-secondary"
                  disabled={isBulkDispatching}
                  onClick={() => setQueueModal(null)}
                >
                  Close
                </Button>
                {(queueModal === 'dispatch' || queueModal === 'prepaid') && (queueQuery.data?.length ?? 0) > 0 && (
                  <Button
                    className="button-primary"
                    loading={isBulkDispatching}
                    disabled={dispatchingOrderId !== null}
                    onClick={handleBulkDispatchModal}
                  >
                    Dispatch all ({Math.min(50, queueQuery.data!.length)})
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ─── POP-UP 2: Gateway Settlement Batch Breakdown Modal ──── */}
      {settlementModalBatchId && (
        <div
          className="dash-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dash-settlement-modal-title"
          onClick={() => setSettlementModalBatchId(null)}
        >
          <div className="dash-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="dash-modal-header">
              <div className="dash-modal-title-group">
                <div className="dash-modal-icon green">
                  <Icon name="rupee" size={18} />
                </div>
                <div>
                  <h3 id="dash-settlement-modal-title" className="dash-modal-title">
                    Settlement Batch · {settlementModalBatchId}
                  </h3>
                  <p className="dash-modal-desc">
                    Verified payment gateway remittance details from Gmail ingestion
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="dash-modal-close"
                aria-label="Close settlement popup"
                onClick={() => setSettlementModalBatchId(null)}
              >
                <Icon name="close" size={18} />
              </button>
            </div>

            <div className="dash-modal-body">
              {batchDetailQuery.isLoading ? (
                <LoadingState label="Loading batch transactions…" />
              ) : batchDetailQuery.isError ? (
                <ErrorBox message={apiError(batchDetailQuery.error)} />
              ) : batchDetailQuery.data ? (
                <>
                  <div className="dash-modal-summary-grid">
                    <div className="dash-modal-stat">
                      <span>Net bank payout</span>
                      <strong className="tone-green">
                        {formatMoney(Number(batchDetailQuery.data.netAmount ?? 0), 'INR')}
                      </strong>
                    </div>
                    <div className="dash-modal-stat">
                      <span>Gross settled</span>
                      <strong>{formatMoney(Number(batchDetailQuery.data.grossAmount ?? 0), 'INR')}</strong>
                    </div>
                    <div className="dash-modal-stat">
                      <span>Fees + GST</span>
                      <strong>
                        {formatMoney(
                          Number(batchDetailQuery.data.feeAmount ?? 0) + Number(batchDetailQuery.data.gstAmount ?? 0),
                          'INR'
                        )}
                      </strong>
                    </div>
                    <div className="dash-modal-stat">
                      <span>Payout date</span>
                      <strong>{formatDate(batchDetailQuery.data.settlementDate)}</strong>
                    </div>
                  </div>

                  {batchDetailQuery.data.bankUtr && (
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                      <CopyableBadge label="Bank UTR" text={batchDetailQuery.data.bankUtr} />
                      <span className="dash-badge green">
                        {batchDetailQuery.data.settledOrders?.length ?? batchDetailQuery.data.orderCount ?? 0} settled orders ·{' '}
                        {batchDetailQuery.data.settledRefunds?.length ?? batchDetailQuery.data.refundCount ?? 0} refunds
                      </span>
                    </div>
                  )}

                  {(batchDetailQuery.data.settledOrders?.length ?? 0) > 0 && (
                    <div>
                      <h4 style={{ margin: '6px 0 8px', fontSize: '13px', fontWeight: 700, color: 'var(--ink)' }}>
                        Settled Orders ({batchDetailQuery.data.settledOrders.length})
                      </h4>
                      <div className="dash-modal-list">
                        {batchDetailQuery.data.settledOrders.map((row: any) => (
                          <div className="dash-modal-item" key={row.id}>
                            <div className="dash-modal-item-left">
                              <div className="dash-modal-item-top">
                                <strong>{row.shopifyOrderName || row.merchantTrxnId || `Txn #${row.id}`}</strong>
                                <span className={`dash-badge ${row.status === 'MATCHED' ? 'green' : 'amber'}`}>
                                  {row.status}
                                </span>
                              </div>
                              <div className="dash-modal-item-sub">
                                {batchDetailQuery.data.gateway === 'PHONEPE' ? 'PhonePe' : batchDetailQuery.data.gateway === 'GOKWIK' ? 'GoKwik' : 'Easebuzz'}{' '}
                                <span className="dash-mono-code">{row.easebuzzTrxnId || row.merchantTrxnId || '—'}</span>
                                {row.customerPhone ? ` · ${row.customerPhone}` : ''}
                              </div>
                            </div>
                            <div style={{ textAlign: 'right' }}>
                              <div className="dash-num-cell">{formatMoney(Number(row.netAmount ?? 0), 'INR')}</div>
                              <div className="dash-modal-item-sub">
                                Gross {formatMoney(Number(row.transactionAmount ?? 0), 'INR')}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {(batchDetailQuery.data.settledRefunds?.length ?? 0) > 0 && (
                    <div>
                      <h4 style={{ margin: '6px 0 8px', fontSize: '13px', fontWeight: 700, color: 'var(--ink)' }}>
                        Refund Debits ({batchDetailQuery.data.settledRefunds.length})
                      </h4>
                      <div className="dash-modal-list">
                        {batchDetailQuery.data.settledRefunds.map((refRow: any) => (
                          <div className="dash-modal-item" key={refRow.id}>
                            <div className="dash-modal-item-left">
                              <div className="dash-modal-item-top">
                                <strong>{refRow.shopifyOrderName || refRow.merchantTrxnId || `Refund #${refRow.id}`}</strong>
                                <span className="dash-badge red">{refRow.status}</span>
                              </div>
                              <div className="dash-modal-item-sub">
                                Refund ID <span className="dash-mono-code">{refRow.refundId || refRow.easebuzzTrxnId || '—'}</span>
                              </div>
                            </div>
                            <div className="dash-num-cell" style={{ color: 'var(--red)' }}>
                              -{formatMoney(Math.abs(Number(refRow.settlementAmount ?? refRow.refundAmount ?? 0)), 'INR')}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : null}
            </div>

            <div className="dash-modal-footer">
              <Button
                className="button-secondary"
                onClick={() => {
                  setSettlementModalBatchId(null)
                  navigate('/remittance')
                }}
              >
                Open payments & remittance
              </Button>
              <Button className="button-primary" onClick={() => setSettlementModalBatchId(null)}>
                Close
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ─── POP-UP 3: Quick Delhivery Freight Calculator Modal ───── */}
      {rateModalOpen && (
        <div
          className="dash-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dash-rate-modal-title"
          onClick={() => setRateModalOpen(false)}
        >
          <div className="dash-modal-card compact" onClick={(e) => e.stopPropagation()}>
            <div className="dash-modal-header">
              <div className="dash-modal-title-group">
                <div className="dash-modal-icon blue">
                  <Icon name="tool" size={18} />
                </div>
                <div>
                  <h3 id="dash-rate-modal-title" className="dash-modal-title">Delhivery rate estimator</h3>
                  <p className="dash-modal-desc">
                    From Surat hub ({stats?.delhiveryStatus?.originPincode || '395002'}) · Surface ground matrix
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="dash-modal-close"
                aria-label="Close rate estimator"
                onClick={() => setRateModalOpen(false)}
              >
                <Icon name="close" size={18} />
              </button>
            </div>

            <div className="dash-modal-body">
              <div className="dash-calc-grid">
                <div className="dash-calc-field">
                  <label htmlFor="dash-calc-pincode">Destination pincode</label>
                  <input
                    id="dash-calc-pincode"
                    type="text"
                    maxLength={6}
                    value={calcPincode}
                    onChange={(e) => setCalcPincode(e.target.value)}
                    placeholder="400001"
                  />
                </div>
                <div className="dash-calc-field">
                  <label htmlFor="dash-calc-weight">Weight (grams)</label>
                  <input
                    id="dash-calc-weight"
                    type="number"
                    min={100}
                    step={100}
                    value={calcWeight}
                    onChange={(e) => setCalcWeight(Number(e.target.value))}
                  />
                </div>
                <div className="dash-calc-field">
                  <label htmlFor="dash-calc-mode">Payment mode</label>
                  <select
                    id="dash-calc-mode"
                    value={calcMode}
                    onChange={(e) => setCalcMode(e.target.value as 'Pre-paid' | 'COD')}
                  >
                    <option value="Pre-paid">Pre-paid</option>
                    <option value="COD">COD</option>
                  </select>
                </div>
              </div>

              {calcResult && (() => {
                const c = calcResult.charges || {}
                const totalAmt = Number(calcResult.total_amount ?? calcResult.totalAmount ?? calcResult.rate ?? c.total_amount ?? 0)
                const baseAmt = c.charge_DL ?? c.baseCharge ?? c.base ?? null
                const codAmtEst = c.charge_COD ?? c.codCharge ?? (calcMode === 'COD' ? null : 0)
                const taxData = c.tax_data || {}
                const gstAmt =
                  c.gstAmount ??
                  (taxData.CGST != null || taxData.SGST != null || taxData.IGST != null
                    ? Number(taxData.CGST || 0) + Number(taxData.SGST || 0) + Number(taxData.IGST || 0)
                    : null)
                return (
                  <div className="dash-calc-result">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <span style={{ fontSize: '13px', fontWeight: 700, color: 'var(--ink)' }}>
                        Estimated Freight {calcResult.source === 'delhivery_live_api' ? '(Live API)' : '(Rate Matrix)'}
                      </span>
                      <span style={{ fontSize: '18px', fontWeight: 800, color: 'var(--blue)', fontVariantNumeric: 'tabular-nums' }}>
                        {formatMoney(totalAmt, 'INR')}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: 'var(--muted)', gap: '8px', flexWrap: 'wrap' }}>
                      <span>Base: <strong>{baseAmt != null ? formatMoney(Number(baseAmt), 'INR') : 'Included'}</strong></span>
                      <span>COD Fee: <strong>{codAmtEst != null ? formatMoney(Number(codAmtEst), 'INR') : 'N/A'}</strong></span>
                      <span>GST: <strong>{gstAmt != null ? formatMoney(Number(gstAmt), 'INR') : '18% incl.'}</strong></span>
                    </div>
                  </div>
                )
              })()}
            </div>

            <div className="dash-modal-footer">
              <Button
                className="button-secondary"
                onClick={() => {
                  setRateModalOpen(false)
                  navigate('/tools')
                }}
              >
                Full rate & serviceability
              </Button>
              <div style={{ display: 'flex', gap: '8px' }}>
                <Button className="button-secondary" onClick={() => setRateModalOpen(false)}>
                  Close
                </Button>
                <Button className="button-primary" loading={calcLoading} onClick={handleEstimate}>
                  Calculate freight
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}

      <NdrResolutionModal
        order={ndrModalOrder}
        onClose={() => setNdrModalOrder(null)}
        onSuccess={refreshAllOperationalQueries}
        toast={toast.toast}
      />
    </div>
  )
}
