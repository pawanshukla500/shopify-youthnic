import { useMemo, useState, useRef, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getOrders,
  apiError,
  api,
  confirmOrder,
  confirmCodOrder,
  cancelOrder,
  deleteOrder,
  processRtoRefund,
  syncOrders,
  syncChannelOrders,
  getDelhiveryChannelStatus,
  downloadBulkLabelsDirectFile,
  downloadBulkLabelsAndInvoicesDirectFile,
  downloadBulkInvoicesDirectFile,
  syncBulkExternalFulfillments,
  syncDispatchTags,
  syncNdrStatuses,
} from '../shared/api'
import { ORDER_TABS, tabForStatus, formatDate, formatMoney, labelize, isVelocityCourier, type OrderTabKey } from '../shared/lib'
import { classifyOrderTab, hasConfirmedTag, hasDispatchThisTag, isActiveNdrOrder, isApprovedForDispatch, isCodConfirmed as codConfirmedTag, isHighRtoCancel, isManifestRejected, isExchangeForward, exchangeParentName, isPrepaidOrder as prepaidOrder, prioritizeOrdersForDispatch } from '../../../src/modules/orders/order-tabs'
import { getOrderTabCounts } from '../shared/api'
import { Button, EmptyState, ErrorBox, FormField, Icon, LoadingState, PageIntro, Panel, StatusBadge, useDocumentTitle, useToast } from '../components/UI'
import { OrderLogisticsActions } from '../components/OrderLogisticsActions'
import { NdrResolutionModal } from '../components/NdrResolutionModal'
import { BrandLogo } from '../components/BrandLogo'
import { resolveBrandKey } from '../shared/brands'
import { compactOrderDate } from '../shared/order-workspace'
import type { NdrActionType, Order, OrderStatus } from '../shared/types'
import { useNavigate, useSearchParams } from 'react-router-dom'
import './Orders.css'

export type PaymentChannelFilter = 'ALL' | 'DELHIVERY_PENDING_AWB' | 'NEEDS_DISPATCH' | 'DELAYED_DISPATCH' | 'NDR' | 'EXCHANGE' | 'PREPAID_PENDING' | 'COD' | 'GOKWIK' | 'PHONEPE'

export function renderRtoRiskBadge(order: Order) {
  if (order.paymentMethod !== 'COD') {
    return null
  }
  const level = order.rtoRiskLevel || 'MEDIUM'
  if (level === 'LOW') {
    return (
      <span className="micro-badge micro-badge-emerald" title={order.rtoRiskReason || 'Low risk COD order'}>
        ✓ Low RTO
      </span>
    )
  }
  if (level === 'HIGH') {
    return (
      <span className="micro-badge micro-badge-red" title={order.rtoRiskReason || 'High risk COD order'}>
        High RTO
      </span>
    )
  }
  return (
    <span className="micro-badge micro-badge-amber" title={order.rtoRiskReason || 'Medium risk · Unconfirmed COD'}>
      Med RTO
    </span>
  )
}

export function isPrepaidOrder(order: Order): boolean {
  return prepaidOrder(order)
}

export function isCodConfirmed(order: Order): boolean {
  return codConfirmedTag(order)
}

/** Same queue as the Ready to Dispatch tab: approved, no label, no Delhivery update. */
export function isDispatchNeeded(order: Order): boolean {
  return classifyOrderTab(order) === 'dispatch'
}

export function ShopifyTagList({ tags, hideDispatchThis = false }: { tags?: string | null; hideDispatchThis?: boolean }) {
  if (!tags) return null
  const tagList = tags
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    // Filter out tags that duplicate badges already shown in column 1
    .filter((t) => {
      const lower = t.toLowerCase()
      if (lower.includes('-awb:') || lower.includes('~awb:') || lower.startsWith('delhivery-awb') || lower.startsWith('velocity-awb')) return false
      if (lower === 'dispatched' || lower === 'shipped') return false
      if (lower === 'cod' || lower === 'prepaid' || lower === 'pre-paid') return false
      if (lower === 'cod_confirmed' || lower === 'cod confirmed' || lower === 'confirmed') return false
      if (lower === 'kc_abc') return false
      if (hideDispatchThis && hasDispatchThisTag(t)) return false
      return true
    })
  if (!tagList.length) return null

  return (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
      {tagList.slice(0, 3).map((tag) => {
        const lower = tag.toLowerCase()
        let modifier = 'tag-default'
        if (lower === '#confirmed') modifier = 'tag-confirmed'
        else if (hasDispatchThisTag(tag)) modifier = 'tag-dispatch-this'
        else if (lower.includes('weight-mismatch') || lower.includes('mismatch')) modifier = 'tag-mismatch'
        else if (lower.includes('rebilled')) modifier = 'tag-rebilled'
        else if (lower.includes('gokwik') || lower.includes('kwik')) modifier = 'tag-gokwik'
        else if (lower.includes('upi')) modifier = 'tag-upi'
        else if (lower.includes('refund') || lower.includes('cancelled')) modifier = 'tag-refund'

        return (
          <span key={tag} className={`shopify-tag-pill ${modifier}`} title={`Shopify Tag: ${tag}`}>
            {tag}
          </span>
        )
      })}
      {tagList.length > 3 && (
        <span className="shopify-tag-pill tag-default" title={tagList.slice(3).join(', ')}>
          +{tagList.length - 3}
        </span>
      )}
    </div>
  )
}

function resolveGatewayFilter(param: string | null): PaymentChannelFilter | null {
  const key = (param || '').trim().toLowerCase()
  if (key === 'cod') return 'COD'
  if (key === 'gokwik' || key === 'easebuzz') return 'GOKWIK'
  if (key === 'phonepe' || key === 'phone_pe') return 'PHONEPE'
  return null
}

export function Orders() {
  useDocumentTitle('Orders')
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const toast = useToast()
  const queryClient = useQueryClient()
  const searchInputRef = useRef<HTMLInputElement>(null)

  const initialFilter: PaymentChannelFilter =
    searchParams.get('filter') === 'PREPAID_DISPATCH' || searchParams.get('filter') === 'NEEDS_DISPATCH'
      ? 'NEEDS_DISPATCH'
      : searchParams.get('filter') === 'DELAYED_DISPATCH'
      ? 'DELAYED_DISPATCH'
      : searchParams.get('filter') === 'NDR'
      ? 'NDR'
      : searchParams.get('filter') === 'EXCHANGE'
      ? 'EXCHANGE'
      : resolveGatewayFilter(searchParams.get('gateway')) ?? 'ALL'
  const initialTab: OrderTabKey = (searchParams.get('tab') as OrderTabKey) ||
    tabForStatus(searchParams.get('status') as OrderStatus | null)
  const [channelFilter, setChannelFilter] = useState<PaymentChannelFilter>(initialFilter)
  const [activeTab, setActiveTab] = useState<OrderTabKey>(initialTab)
  const [selectedState, setSelectedState] = useState<string>('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState<number>(50)
  // Slim SLA strip — dismissed by the user until the next reload / count change
  const [slaDismissed, setSlaDismissed] = useState(false)
  // Every order with a dispatch request in flight. One shared id let a click on
  // row B re-enable row A's button while A was still manifesting.
  const [dispatchingIds, setDispatchingIds] = useState<Set<number>>(() => new Set())
  const [confirmingCodId, setConfirmingCodId] = useState<number | null>(null)

  // Trigger Modals for Cancel / Delete
  const [orderToCancel, setOrderToCancel] = useState<Order | null>(null)
  const [cancelReason, setCancelReason] = useState<string>('customer')
  const [isCancelling, setIsCancelling] = useState(false)

  const [orderToDelete, setOrderToDelete] = useState<Order | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)

  // NDR Resolution Modal State (shared Velocity + Delhivery popup)
  const [ndrTarget, setNdrTarget] = useState<{ order: Order; initialAction?: NdrActionType } | null>(null)
  const [isSyncingNdr, setIsSyncingNdr] = useState(false)

  // RTO Auto-Refund action state
  const [refundingOrderId, setRefundingOrderId] = useState<number | null>(null)

  // Multi-select row checkboxes
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<number>>(new Set())
  const [isBulkDispatching, setIsBulkDispatching] = useState(false)
  const [bulkDispatchProgress, setBulkDispatchProgress] = useState<{
    current: number
    total: number
    orderName: string
    completed: number
    failed: number
  } | null>(null)
  const [isBulkVerifying, setIsBulkVerifying] = useState(false)
  const [isBulkConfirmingCod, setIsBulkConfirmingCod] = useState(false)

  const [showPickupModal, setShowPickupModal] = useState(false)
  const [isSubmittingPickup, setIsSubmittingPickup] = useState(false)

  const query = useQuery({
    queryKey: ['orders', activeTab],
    queryFn: () => getOrders(activeTab === 'all' ? '' : { tab: activeTab }),
    retry: false,
  })

  const tabCountsQuery = useQuery({
    queryKey: ['orders', 'tab-counts'],
    queryFn: getOrderTabCounts,
    retry: false,
    staleTime: 15_000,
  })
  const tabCounts = tabCountsQuery.data ?? {}

  const setTabAndUrl = (tab: OrderTabKey) => {
    setActiveTab(tab)
    setSelectedOrderIds(new Set())
    const next = new URLSearchParams(searchParams)
    if (tab === 'all') next.delete('tab')
    else next.set('tab', tab)
    next.delete('status')
    navigate(`/orders${next.toString() ? `?${next.toString()}` : ''}`, { replace: true })
  }

  useEffect(() => {
    const f = searchParams.get('filter')
    const gw = resolveGatewayFilter(searchParams.get('gateway'))
    if (f === 'PREPAID_DISPATCH' || f === 'NEEDS_DISPATCH') {
      setChannelFilter('NEEDS_DISPATCH')
    } else if (f === 'DELAYED_DISPATCH') {
      setChannelFilter('DELAYED_DISPATCH')
    } else if (f === 'NDR') {
      setChannelFilter('NDR')
    } else if (f === 'EXCHANGE') {
      setChannelFilter('EXCHANGE')
    } else if (gw) {
      setChannelFilter(gw)
    }
    const tabParam = searchParams.get('tab') as OrderTabKey | null
    if (tabParam && ORDER_TABS.some((t) => t.key === tabParam)) {
      setActiveTab(tabParam)
    } else {
      const st = searchParams.get('status') as OrderStatus | null
      if (st) setActiveTab(tabForStatus(st))
    }
  }, [searchParams])

  // Single order dispatch action
  const handleSingleDispatch = async (orderId: number, courier?: 'Delhivery' | 'Velocity' | 'auto') => {
    if (dispatchingIds.has(orderId)) return
    setDispatchingIds((prev) => new Set(prev).add(orderId))
    try {
      const res = await api.post(`/api/orders/${orderId}/dispatch`, { courier })
      const courierName = res.data.courier || (courier && courier !== 'auto' ? courier : 'Delhivery')
      const waybillNumber = res.data.waybillNumber || 'Assigned'
      toast.toast('success', `Order dispatched · ${courierName} AWB: ${waybillNumber}`)
      // Real-time optimistic update: order immediately moves from Dispatch to Ready to Ship
      queryClient.setQueriesData<Order[]>({ queryKey: ['orders'] }, (old) => {
        if (!Array.isArray(old)) return old
        return old.map((item) =>
          item.id === orderId
            ? {
                ...item,
                status: 'DISPATCHED',
                dispatchedAt: new Date().toISOString(),
                shipment: {
                  ...(item.shipment || {}),
                  id: item.shipment?.id || 0,
                  orderId: item.id,
                  status: 'CREATED',
                  waybillNumber,
                  courier: courierName,
                  trackingStatus: 'Label generated',
                  errorMessage: null,
                },
              }
            : item
        ) as Order[]
      })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setDispatchingIds((prev) => {
        const next = new Set(prev)
        next.delete(orderId)
        return next
      })
    }
  }

  // Confirm order action (Prepaid -> /confirm + #CONFIRMED; COD -> /confirm-cod + #CONFIRMED)
  const handleConfirmCod = async (orderId: number, isPrepaid = false) => {
    setConfirmingCodId(orderId)
    try {
      const res = isPrepaid ? await confirmOrder(orderId) : await confirmCodOrder(orderId)
      toast.toast('success', res.message || 'Order confirmed and ready for dispatch!')
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setConfirmingCodId(null)
    }
  }

  // Cancel order action (triggered from confirmation modal)
  const handleConfirmCancel = async () => {
    if (!orderToCancel) return
    setIsCancelling(true)
    try {
      const res = await cancelOrder(orderToCancel.id, cancelReason)
      toast.toast(res.warning ? 'error' : 'success', res.warning || res.message || `Order ${orderToCancel.shopifyOrderName} cancelled.`)
      setOrderToCancel(null)
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsCancelling(false)
    }
  }

  // Delete order action (triggered from confirmation modal)
  const handleConfirmDelete = async () => {
    if (!orderToDelete) return
    setIsDeleting(true)
    try {
      const res = await deleteOrder(orderToDelete.id)
      toast.toast('success', res.message || `Order ${orderToDelete.shopifyOrderName} deleted.`)
      setOrderToDelete(null)
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsDeleting(false)
    }
  }

  // Reconcile active Velocity (`ndr_raised`) & Delhivery NDR queue against live courier status
  const handleSyncNdr = async () => {
    setIsSyncingNdr(true)
    try {
      const res = await syncNdrStatuses()
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      await queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] })
      const summary = `${res.activeNdrs} active NDR${res.activeNdrs === 1 ? '' : 's'} (${res.byCourier.velocity} Velocity, ${res.byCourier.delhivery} Delhivery)`
      toast.toast(
        res.warning ? 'error' : 'success',
        res.warning ? `${res.warning} · ${summary}` : `NDR queue synced: ${summary} · ${res.updated} order${res.updated === 1 ? '' : 's'} updated.`
      )
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSyncingNdr(false)
    }
  }

  // Handle RTO Auto-Refund (Prepaid via Shopify to Easebuzz/PhonePe) or Restock (COD)
  const handleProcessRtoRefund = async (order: Order) => {
    if (order.paymentMethod === 'COD') {
      try {
        setRefundingOrderId(order.id)
        const res = await processRtoRefund(order.id)
        toast.toast('success', res.message || 'COD Order marked RTO Delivered & Restocked.')
        await queryClient.invalidateQueries({ queryKey: ['orders'] })
      } catch (err: any) {
        toast.toast('error', apiError(err))
      } finally {
        setRefundingOrderId(null)
      }
      return
    }

    const confirmed = window.confirm(
      `Issue automated full refund of ₹${order.totalAmount} for ${order.shopifyOrderName}? Funds will route back through ${order.paymentProvider || order.paymentGateway || 'Easebuzz / PhonePe'}.`
    )
    if (!confirmed) return

    setRefundingOrderId(order.id)
    try {
      const res = await processRtoRefund(order.id)
      toast.toast('success', res.message || 'Auto-refund processed successfully!')
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setRefundingOrderId(null)
    }
  }

  // Shopify manual sync action
  const [isSyncingShopify, setIsSyncingShopify] = useState(false)
  const handleSyncShopify = async () => {
    setIsSyncingShopify(true)
    try {
      const res: any = await api.post('/api/orders/sync')
      const count = res.data?.syncedCount ?? res.syncedCount ?? 0
      // Sync also auto-dispatches approved orders from the last 48 hours; say so.
      const dispatched = res.data?.dispatchedCount ?? 0
      toast.toast(
        'success',
        `Synced ${count} orders from Shopify${dispatched > 0 ? ` and auto-dispatched ${dispatched} ready order${dispatched === 1 ? '' : 's'} to Delhivery` : ''}.`
      )
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSyncingShopify(false)
    }
  }

  // Delhivery One Channel Sync action
  const [isSyncingChannel, setIsSyncingChannel] = useState(false)
  const handleSyncChannel = async () => {
    setIsSyncingChannel(true)
    try {
      const res = await syncChannelOrders()
      toast.toast('success', res.message || `Synced ${res.syncedCount} order(s) from Shopify and ran external reconciliation.`)
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSyncingChannel(false)
    }
  }

  // External Fulfillment & Delhivery ONE Panel AWB Reconciliation action
  const [isSyncingExternal, setIsSyncingExternal] = useState(false)
  const handleSyncExternalFulfillments = async () => {
    setIsSyncingExternal(true)
    try {
      const ids = selectedOrderIds.size ? Array.from(selectedOrderIds) : undefined
      const res = await syncBulkExternalFulfillments(ids)
      toast.toast(
        'success',
        `Reconciled ${res.reconciledCount} external fulfillment(s) across Velocity, OMS Guru & Delhivery ONE!`
      )
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSyncingExternal(false)
    }
  }

  // Sync / backfill #DISPATCH_THIS onto Ready to Dispatch orders (Shopify + DB)
  const [isSyncingDispatchTags, setIsSyncingDispatchTags] = useState(false)
  const handleSyncDispatchTags = async () => {
    setIsSyncingDispatchTags(true)
    try {
      const res = await syncDispatchTags(1000)
      toast.toast('success', res.message)
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSyncingDispatchTags(false)
    }
  }

  // Keyboard shortcut: '/' focuses the search input
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        document.activeElement !== searchInputRef.current &&
        !(document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault()
        searchInputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // Escape key & focus trap for Orders dialogs (NDR modal owns its own trap/Escape)
  useEffect(() => {
    const anyModalOpen = Boolean(showPickupModal || orderToCancel || orderToDelete)
    if (!anyModalOpen) return
    const previous = document.activeElement as HTMLElement | null
    const dialog = document.querySelector<HTMLElement>('.orders-page .modal-card:not(.ndr-modal-card)')
    const getControls = () =>
      Array.from(
        dialog?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]'
        ) || []
      )
    requestAnimationFrame(() => getControls()[0]?.focus())

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        if (!isSubmittingPickup) setShowPickupModal(false)
        if (!isCancelling) setOrderToCancel(null)
        if (!isDeleting) setOrderToDelete(null)
        return
      }
      if (event.key === 'Tab') {
        const items = getControls()
        if (!items.length) return
        const first = items[0]
        const last = items[items.length - 1]
        const outside = !dialog?.contains(document.activeElement)
        if (event.shiftKey && (document.activeElement === first || outside)) {
          event.preventDefault()
          last?.focus()
        } else if (!event.shiftKey && (document.activeElement === last || outside)) {
          event.preventDefault()
          first?.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previous?.focus()
    }
  }, [showPickupModal, orderToCancel, orderToDelete, isSubmittingPickup, isCancelling, isDeleting])

  // Extract unique customer states for the State dropdown filter
  const uniqueStates = useMemo(() => {
    const states = new Set<string>()
    for (const o of query.data ?? []) {
      if (o.customerState) states.add(o.customerState.trim())
    }
    return Array.from(states).sort()
  }, [query.data])

  // Filter logic across search (order #, customer, state, city, pincode, waybill, tags, SKU, item title), status, state, and payment streams
  const filtered = useMemo(() => {
    let list = query.data ?? []

    // 1. Channel Filter (Delhivery One Pending AWB + 3-way payment receiving + prepaid urgent dispatch + needs dispatch + SLA delayed + NDR)
    if (channelFilter === 'DELHIVERY_PENDING_AWB') {
      list = list.filter(
        (o) =>
          (!o.shipment?.waybillNumber || isManifestRejected(o)) &&
          o.fulfillmentStatus !== 'fulfilled' &&
          o.status !== 'CANCELLED'
      )
    } else if (channelFilter === 'PREPAID_PENDING' || channelFilter === 'NEEDS_DISPATCH') {
      list = list.filter((o) => isDispatchNeeded(o))
    } else if (channelFilter === 'DELAYED_DISPATCH') {
      list = list.filter((o) => o.isDispatchOverdue)
    } else if (channelFilter === 'NDR') {
      list = list.filter((o) => isActiveNdrOrder(o))
    } else if (channelFilter === 'EXCHANGE') {
      list = list.filter((o) => isExchangeForward(o))
    } else if (channelFilter === 'COD') {
      list = list.filter((o) => !isPrepaidOrder(o) && !isExchangeForward(o))
    } else if (channelFilter === 'GOKWIK') {
      list = list.filter((o) => {
        if (!isPrepaidOrder(o) || isExchangeForward(o)) return false
        const gw = (o.paymentGateway || '').toLowerCase()
        const sc = (o.salesChannel || '').toLowerCase()
        const tags = (o.tags || '').toLowerCase()
        const prov = (o.paymentProvider || '').toLowerCase()
        const agg = (o.paymentAggregator || '').toLowerCase()
        if (gw.includes('phonepe') || gw.includes('phone_pe') || prov.includes('phonepe')) return false
        return gw.includes('gokwik') || gw.includes('kwik') || gw.includes('easebuzz') || sc.includes('gokwik') || tags.includes('gokwik') || prov.includes('gokwik') || prov.includes('easebuzz') || agg.includes('gokwik')
      })
    } else if (channelFilter === 'PHONEPE') {
      list = list.filter((o) => {
        if (!isPrepaidOrder(o) || isExchangeForward(o)) return false
        const gw = (o.paymentGateway || '').toLowerCase()
        const tags = (o.tags || '').toLowerCase()
        const agg = (o.paymentAggregator || '').toLowerCase()
        const prov = (o.paymentProvider || '').toLowerCase()
        return gw.includes('phonepe') || gw.includes('phone_pe') || tags.includes('phonepe') || agg.includes('phonepe') || prov.includes('phonepe')
      })
    }

    // 2. State Filter
    if (selectedState) {
      list = list.filter(
        (o) => (o.customerState || '').trim().toLowerCase() === selectedState.toLowerCase()
      )
    }

    // 3. Search filter across all order and SKU / product details / tags
    const needle = search.trim().toLowerCase()
    if (!needle) return list

    return list.filter((order) => {
      const topFields = [
        order.shopifyOrderName,
        order.shopifyOrderId,
        order.customerName,
        order.customerPhone,
        order.customerEmail,
        order.customerCity,
        order.customerState,
        order.customerPincode,
        order.salesChannel,
        order.paymentGateway,
        order.tags,
        order.shipment?.waybillNumber,
      ].some((value) => value?.toLowerCase().includes(needle))

      if (topFields) return true

      // Match item SKU, title, variant
      const itemMatch = (order.items || []).some(
        (item) =>
          item.sku?.toLowerCase().includes(needle) ||
          item.title?.toLowerCase().includes(needle) ||
          item.variantTitle?.toLowerCase().includes(needle)
      )

      return itemMatch
    })
  }, [query.data, channelFilter, selectedState, search])

  useEffect(() => {
    setPage(1)
  }, [activeTab, channelFilter, selectedState, search, pageSize])

  const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(filtered.length / pageSize)) : 1
  const currentPage = Math.min(page, totalPages)
  const displayedOrders = useMemo(
    () => (pageSize > 0 ? filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize) : filtered),
    [filtered, currentPage, pageSize]
  )

  // Checkbox selection state (operates on currently visible page rows)
  const isAllSelected = displayedOrders.length > 0 && displayedOrders.every((o) => selectedOrderIds.has(o.id))
  const isSomeSelected = displayedOrders.some((o) => selectedOrderIds.has(o.id))

  const handleSelectAll = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.checked) {
      setSelectedOrderIds(new Set(displayedOrders.map((o) => o.id)))
    } else {
      setSelectedOrderIds(new Set())
    }
  }

  const toggleSelectOne = (id: number, e: React.MouseEvent | React.ChangeEvent) => {
    e.stopPropagation()
    const next = new Set(selectedOrderIds)
    if (next.has(id)) {
      next.delete(id)
    } else {
      next.add(id)
    }
    setSelectedOrderIds(next)
  }

  // Summary counts and amounts
  const metrics = useMemo(() => {
    const all = query.data ?? []
    let totalAmt = 0
    let codAmt = 0
    let codCount = 0
    let gokwikAmt = 0
    let gokwikCount = 0
    let phonepeAmt = 0
    let phonepeCount = 0
    let totalShippingCost = 0
    let needsDispatchCount = 0
    let delayedDispatchCount = 0
    let ndrCount = 0
    let ndrVelocityCount = 0
    let ndrDelhiveryCount = 0
    let pendingAwbCount = 0
    let exchangeCount = 0

    for (const o of all) {
      if (
        (!o.shipment?.waybillNumber || isManifestRejected(o)) &&
        o.fulfillmentStatus !== 'fulfilled' &&
        o.status !== 'CANCELLED'
      ) {
        pendingAwbCount++
      }
      if (isDispatchNeeded(o)) {
        needsDispatchCount++
      }
      if (o.isDispatchOverdue) {
        delayedDispatchCount++
      }
      if (isActiveNdrOrder(o)) {
        ndrCount++
        if (isVelocityCourier(o.shipment?.courier, o.shipment?.labelUrl, o.shipment?.waybillNumber)) {
          ndrVelocityCount++
        } else {
          ndrDelhiveryCount++
        }
      }

      totalShippingCost += o.estimatedShippingCost || 106.44
      // A free replacement costs freight but is not a sale.
      if (isExchangeForward(o)) {
        exchangeCount++
        continue
      }
      totalAmt += o.totalAmount || 0
      const isCod = o.paymentMethod === 'COD' || o.shipment?.paymentMode === 'COD'
      const gw = (o.paymentGateway || '').toLowerCase()
      const sc = (o.salesChannel || '').toLowerCase()
      const tags = (o.tags || '').toLowerCase()
      const agg = (o.paymentAggregator || '').toLowerCase()
      const prov = (o.paymentProvider || '').toLowerCase()

      if (isCod) {
        codCount++
        codAmt += o.totalAmount || 0
      } else if (gw.includes('phonepe') || gw.includes('phone_pe') || tags.includes('phonepe') || agg.includes('phonepe') || prov.includes('phonepe')) {
        phonepeCount++
        phonepeAmt += o.totalAmount || 0
      } else if (
        gw.includes('gokwik') ||
        gw.includes('kwik') ||
        gw.includes('easebuzz') ||
        sc.includes('gokwik') ||
        tags.includes('gokwik') ||
        (o.paymentProvider || '').toLowerCase().includes('gokwik') ||
        (o.paymentProvider || '').toLowerCase().includes('easebuzz') ||
        (o.paymentAggregator || '').toLowerCase().includes('gokwik')
      ) {
        gokwikCount++
        gokwikAmt += o.totalAmount || 0
      }
    }

    const avgShippingCost = all.length > 0 ? totalShippingCost / all.length : 0

    return {
      totalCount: all.length,
      totalAmt,
      codCount,
      codAmt,
      gokwikCount,
      gokwikAmt,
      phonepeCount,
      phonepeAmt,
      prepaidPendingCount: needsDispatchCount,
      needsDispatchCount,
      delayedDispatchCount,
      ndrCount,
      ndrVelocityCount,
      ndrDelhiveryCount,
      pendingAwbCount,
      exchangeCount,
      totalShippingCost,
      avgShippingCost,
    }
  }, [query.data])

  // CSV Report Generator with full details & UTF-8 BOM
  const exportCsv = (ordersToExport: Order[]) => {
    if (!ordersToExport.length) {
      toast.toast('error', 'No orders to export.')
      return
    }

    const headers = [
      'Order Name',
      'Shopify Order ID',
      'Shopify Tags',
      'Order Date',
      'Customer Name',
      'Phone',
      'Email',
      'Address',
      'City',
      'State',
      'Pincode',
      'SKUs',
      'Line Items Details',
      'Items Count',
      'Total Amount (INR)',
      'Payment Method',
      'Payment Gateway',
      'Payment Verified',
      'Sales Channel',
      'Delhivery Waybill',
      'Shipping Zone',
      'AWB Freight Cost (INR)',
      'Order Status',
    ]

    const escapeCsv = (val: any) => {
      if (val === null || val === undefined) return '""'
      const str = String(val).replace(/"/g, '""')
      return `"${str}"`
    }

    const rows = ordersToExport.map((o) => {
      const skus = (o.items || []).map((i) => i.sku || 'N/A').join(', ')
      const itemsDetail = (o.items || [])
        .map((i) => `${i.title} (${i.sku || 'No SKU'}) x${i.quantity}`)
        .join(' | ')
      const itemsCount = (o.items || []).reduce((sum, i) => sum + (i.quantity || 1), 0)

      return [
        escapeCsv(o.shopifyOrderName),
        escapeCsv(o.shopifyOrderId),
        escapeCsv(o.tags || ''),
        escapeCsv(formatDate(o.shopifyCreatedAt || o.createdAt)),
        escapeCsv(o.customerName),
        escapeCsv(o.customerPhone),
        escapeCsv(o.customerEmail || ''),
        escapeCsv(o.customerAddress),
        escapeCsv(o.customerCity),
        escapeCsv(o.customerState),
        escapeCsv(o.customerPincode),
        escapeCsv(skus),
        escapeCsv(itemsDetail),
        escapeCsv(itemsCount),
        escapeCsv(o.totalAmount.toFixed(2)),
        escapeCsv(o.paymentMethod || 'Prepaid'),
        escapeCsv(o.paymentGateway || 'Manual'),
        escapeCsv(o.paymentVerified ? 'Verified' : 'Pending'),
        escapeCsv(o.salesChannel || 'Shopify'),
        escapeCsv(o.shipment?.waybillNumber || 'Unassigned'),
        escapeCsv(o.shippingZoneCode ? `Zone ${o.shippingZoneCode}` : 'Surface Ground'),
        escapeCsv((o.estimatedShippingCost || 106.44).toFixed(2)),
        escapeCsv(o.status),
      ].join(',')
    })

    const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n')
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.setAttribute('download', `atlas_orders_report_${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)

    toast.toast('success', `Exported ${ordersToExport.length} orders report to CSV.`)
  }

  // Bulk Dispatch action: Processes orders sequentially one-by-one in real-time,
  // moving each successfully manifested order into Ready to Ship immediately,
  // while surfacing individual carrier/Velocity error responses without blocking.
  const handleBulkDispatch = async (courierChoice?: 'Delhivery' | 'Velocity' | 'auto') => {
    const selected = filtered.filter((o) => selectedOrderIds.has(o.id))
    const hasLiveAwb = (o: Order) =>
      Boolean(o.shipment?.waybillNumber) && !['ERROR', 'CANCELLED'].includes(o.shipment?.status || '')
    const candidateOrders = selected.filter(
      (o) => ['NEW', 'DISPATCH_PENDING'].includes(o.status) && isApprovedForDispatch(o) && !hasLiveAwb(o)
    )
    const notEligible = selected.length - candidateOrders.length
    if (!candidateOrders.length) {
      toast.toast(
        'error',
        'None of the selected orders can be dispatched. Only confirmed prepaid (#CONFIRMED) or confirmed COD orders without an AWB can be dispatched; confirm orders first.'
      )
      return
    }

    setIsBulkDispatching(true)
    // Prioritize: Prepaid orders ALWAYS dispatched first (FIFO), then COD (FIFO)
    const prioritizedCandidates = prioritizeOrdersForDispatch(candidateOrders)
    let completedCount = 0
    let failedCount = 0
    let prepaidDispatched = 0
    let codDispatched = 0
    const failures: Array<{ orderId: number; orderName: string; error: string }> = []

    try {
      for (let i = 0; i < prioritizedCandidates.length; i++) {
        const order = prioritizedCandidates[i]
        setBulkDispatchProgress({
          current: i + 1,
          total: prioritizedCandidates.length,
          orderName: order.shopifyOrderName,
          completed: completedCount,
          failed: failedCount,
        })
        setDispatchingIds((prev) => new Set(prev).add(order.id))

        try {
          const res = await api.post(`/api/orders/${order.id}/dispatch`, { courier: courierChoice })
          completedCount++
          const isPrepaid = prepaidOrder(order)
          if (isPrepaid) prepaidDispatched++
          else codDispatched++

          const waybillNumber = res.data.waybillNumber || 'Assigned'
          const courierName = res.data.courier || (courierChoice && courierChoice !== 'auto' ? courierChoice : 'Delhivery')

          // Immediately remove the successfully dispatched order from selected IDs
          setSelectedOrderIds((prev) => {
            const next = new Set(prev)
            next.delete(order.id)
            return next
          })

          // Real-time optimistic update of React Query order cache so the order
          // immediately leaves Dispatch and appears in Ready to Ship!
          queryClient.setQueriesData<Order[]>({ queryKey: ['orders'] }, (old) => {
            if (!Array.isArray(old)) return old
            return old.map((item) =>
              item.id === order.id
                ? {
                    ...item,
                    status: 'DISPATCHED',
                    dispatchedAt: new Date().toISOString(),
                    shipment: {
                      ...(item.shipment || {}),
                      id: item.shipment?.id || 0,
                      orderId: item.id,
                      status: 'CREATED',
                      waybillNumber,
                      courier: courierName,
                      trackingStatus: 'Label generated',
                      errorMessage: null,
                    },
                  }
                : item
            ) as Order[]
          })
        } catch (err: any) {
          failedCount++
          const errorMsg = apiError(err)
          failures.push({ orderId: order.id, orderName: order.shopifyOrderName, error: errorMsg })
          // Surface individual Velocity / carrier error response immediately so user sees what failed in real time
          toast.toast('error', `${order.shopifyOrderName}: ${errorMsg}`)
        } finally {
          setDispatchingIds((prev) => {
            const next = new Set(prev)
            next.delete(order.id)
            return next
          })
        }
      }

      // Re-sync with server state after the full queue has completed
      await queryClient.invalidateQueries({ queryKey: ['orders'] })

      const prioritySummary = completedCount > 0 ? ` (${prepaidDispatched} Prepaid prioritized, ${codDispatched} COD on FIFO)` : ''
      const parts = [`Dispatched ${completedCount} order${completedCount === 1 ? '' : 's'}${prioritySummary} to Ready to Ship.`]
      if (notEligible > 0) parts.push(`${notEligible} not eligible (unconfirmed COD or already manifested) were skipped.`)
      if (failures.length > 0) {
        const shown = failures.slice(0, 3).map((f) => `${f.orderName}: ${f.error}`)
        parts.push(`${failures.length} failed: ${shown.join(' | ')}${failures.length > 3 ? ' …' : ''}`)
      }
      toast.toast(failures.length > 0 ? 'error' : 'success', parts.join(' '))

      // Keep only failed orders selected so they can be fixed and retried
      setSelectedOrderIds(new Set(failures.map((f) => f.orderId)))
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setBulkDispatchProgress(null)
      setIsBulkDispatching(false)
    }
  }

  // Bulk Confirm Orders action (confirms both Prepaid and COD orders with #CONFIRMED tag)
  const handleBulkConfirmCod = async () => {
    const candidateOrders = filtered.filter((o) => {
      const hasLiveAwb =
        Boolean(o.shipment?.waybillNumber) && !['ERROR', 'CANCELLED'].includes(o.shipment?.status || '')
      return (
        selectedOrderIds.has(o.id) &&
        !isApprovedForDispatch(o) &&
        !isHighRtoCancel(o) &&
        ['NEW', 'DISPATCH_PENDING'].includes(o.status) &&
        !hasLiveAwb
      )
    })
    if (!candidateOrders.length) {
      toast.toast('error', 'None of the selected orders are unconfirmed orders awaiting #CONFIRMED approval.')
      return
    }

    setIsBulkConfirmingCod(true)
    let confirmedCount = 0
    let failedCount = 0

    for (const order of candidateOrders) {
      try {
        await (prepaidOrder(order) ? confirmOrder(order.id) : confirmCodOrder(order.id))
        confirmedCount++
      } catch (err) {
        failedCount++
      }
    }

    setIsBulkConfirmingCod(false)
    toast.toast('success', `Confirmed ${confirmedCount} order${confirmedCount === 1 ? '' : 's'} (#CONFIRMED) for dispatch.${failedCount > 0 ? ` (${failedCount} failed)` : ''}`)
    setSelectedOrderIds(new Set())
    await queryClient.invalidateQueries({ queryKey: ['orders'] })
  }

  // Bulk Payment Verification action
  const handleBulkVerify = async () => {
    const candidateOrders = filtered.filter((o) => selectedOrderIds.has(o.id) && !o.paymentVerified)
    if (!candidateOrders.length) {
      toast.toast('success', 'All selected orders are already verified.')
      return
    }

    setIsBulkVerifying(true)
    let verifiedCount = 0

    for (const order of candidateOrders) {
      try {
        await api.post(`/api/orders/${order.id}/payment/verify`)
        verifiedCount++
      } catch (err) {
        // ignore
      }
    }

    setIsBulkVerifying(false)
    toast.toast('success', `Verified payments for ${verifiedCount} orders.`)
    await queryClient.invalidateQueries({ queryKey: ['orders'] })
  }

  // Bulk Download Shipping Labels (Direct File Download - No new tab)
  const [isBulkDownloadingLabelsDirect, setIsBulkDownloadingLabelsDirect] = useState(false)
  const handleBulkDownloadLabelsDirect = async () => {
    const ids = Array.from(selectedOrderIds)
    if (!ids.length) return
    setIsBulkDownloadingLabelsDirect(true)
    try {
      await downloadBulkLabelsDirectFile(ids)
      toast.toast('success', `Downloaded consolidated shipping labels & invoices PDF for ${ids.length} orders!`)
    } catch (err: any) {
      toast.toast('error', err.message || 'Failed to download bulk shipping labels')
    } finally {
      setIsBulkDownloadingLabelsDirect(false)
    }
  }

  // Bulk Download Labels + Invoices (Direct File Download - Strictly alternating: Label then Invoice - No new tab)
  const [isBulkDownloadingLabelsAndInvoicesDirect, setIsBulkDownloadingLabelsAndInvoicesDirect] = useState(false)
  const handleBulkDownloadLabelsAndInvoicesDirect = async () => {
    const ids = Array.from(selectedOrderIds)
    if (!ids.length) return
    setIsBulkDownloadingLabelsAndInvoicesDirect(true)
    try {
      await downloadBulkLabelsAndInvoicesDirectFile(ids)
      toast.toast('success', `Downloaded combined Labels + Invoices for ${ids.length} orders (sequenced: Label then Invoice)!`)
    } catch (err: any) {
      toast.toast('error', err.message || 'Failed to download bulk labels and invoices')
    } finally {
      setIsBulkDownloadingLabelsAndInvoicesDirect(false)
    }
  }

  // Bulk Download GST Invoices (Single Consolidated File - Direct Download)
  const [isBulkDownloadingInvoicesDirect, setIsBulkDownloadingInvoicesDirect] = useState(false)
  const handleBulkDownloadInvoicesDirect = async () => {
    const ids = Array.from(selectedOrderIds)
    if (!ids.length) return
    setIsBulkDownloadingInvoicesDirect(true)
    try {
      await downloadBulkInvoicesDirectFile(ids)
      toast.toast('success', `Downloaded consolidated GST invoices for ${ids.length} orders!`)
    } catch (err: any) {
      toast.toast('error', err.message || 'Failed to download consolidated invoices')
    } finally {
      setIsBulkDownloadingInvoicesDirect(false)
    }
  }

  // Submit Delhivery Pickup
  const handleSchedulePickup = async () => {
    setIsSubmittingPickup(true)
    try {
      const res = await api.post('/api/delhivery/pickup', {})
      if (res.data?.success) {
        toast.toast('success', res.data.message || 'Pickup scheduled successfully!')
        setShowPickupModal(false)
      } else {
        toast.toast('error', res.data?.message || 'Failed to schedule pickup')
      }
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSubmittingPickup(false)
    }
  }

  const renderPaymentBadge = (order: Order) => {
    const isCod = order.paymentMethod === 'COD' || order.shipment?.paymentMode === 'COD'
    const gw = (order.paymentGateway || '').toLowerCase()
    const sc = (order.salesChannel || '').toLowerCase()
    const agg = (order.paymentAggregator || '').toLowerCase()
    const provider = order.paymentProvider || ''

    if (isExchangeForward(order)) {
      const parent = exchangeParentName(order)
      return (
        <div className="pay-cell">
          <span className="pay-pill is-cod" title="Exchange replacement: a free parcel, not a sale">
            <span>Exchange</span>
          </span>
          <span className="pay-sub is-ok">{parent ? `Replaces ${parent}` : 'Replacement'} · nothing to collect</span>
        </div>
      )
    }

    if (isCod) {
      const isRemitted = order.shipment?.codRemitted
      const isCollected = order.shipment?.codCollected
      const isVel = isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber)
      const courier = isVel ? 'Velocity' : ((order.shipment?.courier || '').toLowerCase().includes('delhivery') ? 'Delhivery' : (order.shipment?.courier || 'Delhivery'))
      const courierLogoVariant = courier.toLowerCase() === 'delhivery' || courier.toLowerCase() === 'velocity' ? 'logo' : 'icon'

      return (
        <div className="pay-cell">
          <span className="pay-pill is-cod" title={`Cash on Delivery (${courier})`}>
            <BrandLogo
              brand={courier}
              variant={courierLogoVariant}
              preferCdn={false}
              style={{ height: courierLogoVariant === 'logo' ? '10px' : '13px', maxWidth: '56px', width: courierLogoVariant === 'logo' ? 'auto' : '13px', objectFit: 'contain' }}
            />
            <span>COD</span>
          </span>
          <span className={`pay-sub ${isRemitted ? 'is-ok' : isCollected ? 'is-ok' : 'is-warn'}`}>
            {isRemitted
              ? order.paymentReceivedUtr
                ? 'Remitted · UTR recorded'
                : 'Remitted · UTR missing'
              : isCollected
                ? 'Collected at door'
                : order.status === 'DELIVERED' && !(Number(order.shipment?.codAmount) > 0)
                  ? 'Parcel carried no cash · check order'
                  : 'Collection pending'}
          </span>
        </div>
      )
    }

    if (gw.includes('phonepe') || gw.includes('phone_pe') || agg.includes('phonepe') || provider.toLowerCase().includes('phonepe') || (order.tags || '').toLowerCase().includes('phonepe')) {
      const ppRef = order.paymentProviderPaymentId || order.gatewayTransactionId
      return (
        <div className="pay-cell">
          <span className="pay-pill is-phonepe" title="PhonePe payment gateway">
            <BrandLogo brand="phonepe" variant="logo" preferCdn={false} style={{ height: '12px', width: 'auto', maxWidth: '58px', objectFit: 'contain' }} />
            <span>PG</span>
          </span>
          <span className={`pay-sub ${order.paymentVerified ? 'is-ok' : 'is-warn'}`}>
            {order.paymentVerified ? 'Captured & verified' : 'Verification pending'}
            {ppRef && (
              <span className="pay-ref" title={`PhonePe Merchant Ref: ${ppRef}`}>
                {ppRef.length > 10 ? `${ppRef.slice(0, 10)}…` : ppRef}
              </span>
            )}
          </span>
        </div>
      )
    }

    if (agg.includes('gokwik') || gw.includes('gokwik') || gw.includes('kwik') || sc.includes('gokwik') || (order.tags || '').toLowerCase().includes('gokwik') || provider.toLowerCase().includes('gokwik') || provider.toLowerCase().includes('easebuzz') || gw.toLowerCase().includes('easebuzz')) {
      return (
        <div className="pay-cell">
          <span className="pay-pill is-gokwik" title="GoKwik 1-click checkout via Easebuzz">
            <BrandLogo brand="gokwik" variant="logo" preferCdn={false} style={{ height: '13px', width: 'auto', maxWidth: '60px', objectFit: 'contain' }} />
          </span>
          <span className={`pay-sub ${order.paymentVerified ? 'is-ok' : 'is-warn'}`}>
            {order.paymentVerified ? 'Captured & verified' : 'Verification pending'}
            {order.paymentProviderPaymentId && (
              <span className="pay-ref" title={`Easebuzz Payment ID: ${order.paymentProviderPaymentId}`}>
                {order.paymentProviderPaymentId.length > 10
                  ? `${order.paymentProviderPaymentId.slice(0, 10)}…`
                  : order.paymentProviderPaymentId}
              </span>
            )}
          </span>
        </div>
      )
    }

    const fallbackBrand = resolveBrandKey(`${provider} ${gw} ${agg}`)
    return (
      <div className="pay-cell">
        <span className="pay-pill">
          {fallbackBrand && <BrandLogo brand={fallbackBrand} variant="icon" preferCdn={false} style={{ width: '12px', height: '12px', objectFit: 'contain' }} />}
          {order.paymentMethod || 'Prepaid'}
        </span>
        <span className="pay-sub">{order.paymentGateway || 'Standard gateway'}</span>
      </div>
    )
  }

  return (
    <div className="orders-page">
      <div className="orders-command-header">
        <div className="orders-command-title">
          <p className="eyebrow">Order management</p>
          <h1>Orders</h1>
          <p className="page-description">Order lifecycle, carrier dispatch, SKUs, and 3-way payment reconciliation.</p>
        </div>

        {/* Action controls sit right in the page header — one primary action, rest clean neutral */}
        <div className="orders-header-actions" role="group" aria-label="Order sync and export actions">
          <button
            type="button"
            className="btn-export btn-export-primary"
            onClick={handleSyncShopify}
            disabled={isSyncingShopify}
            title="Fetch new and historical orders directly from Shopify"
          >
            <Icon name="refresh" size={14} />
            <span>{isSyncingShopify ? 'Syncing Shopify…' : 'Sync Shopify'}</span>
          </button>

          <button
            type="button"
            className="btn-export"
            onClick={handleSyncChannel}
            disabled={isSyncingChannel}
            title="Synchronize all unfulfilled orders with Delhivery One Shopify channel"
          >
            <Icon name="truck" size={14} />
            <span>{isSyncingChannel ? 'Syncing channel…' : 'Sync Delhivery channel'}</span>
          </button>

          <button
            type="button"
            className="btn-export"
            onClick={handleSyncExternalFulfillments}
            disabled={isSyncingExternal}
            title="Reconcile fulfillment tracking & carrier details for orders processed via OMS Guru, Velocity API, or Delhivery ONE"
          >
            <Icon name="zap" size={14} />
            <span>{isSyncingExternal ? 'Fetching AWBs…' : 'Fetch external AWBs'}</span>
          </button>

          {(metrics.ndrCount > 0 || channelFilter === 'NDR') && (
            <button
              type="button"
              className="btn-export"
              onClick={handleSyncNdr}
              disabled={isSyncingNdr}
              title="Reconcile open NDRs from Velocity and Delhivery tracking and clear resolved RTO/Delivered orders"
            >
              <Icon name="refresh" size={14} />
              <span>{isSyncingNdr ? 'Syncing NDRs…' : 'Sync NDRs'}</span>
            </button>
          )}

          {activeTab === 'dispatch' && (
            <button
              type="button"
              className="btn-export"
              onClick={handleSyncDispatchTags}
              disabled={isSyncingDispatchTags}
              title="Tag up to 1,000 Ready to Dispatch orders with #DISPATCH_THIS on Shopify and database"
            >
              <Icon name="tag" size={14} />
              <span>{isSyncingDispatchTags ? 'Tagging dispatch…' : 'Sync #DISPATCH_THIS'}</span>
            </button>
          )}

          <button
            type="button"
            className="btn-export"
            onClick={() => exportCsv(selectedOrderIds.size > 0 ? filtered.filter((o) => selectedOrderIds.has(o.id)) : filtered)}
            title="Download CSV report of orders"
          >
            <Icon name="download" size={14} />
            <span>
              {selectedOrderIds.size > 0
                ? `Export selected (${selectedOrderIds.size})`
                : `Export report (${filtered.length})`}
            </span>
          </button>
        </div>
      </div>

      {/* Bento revenue cards with icon wells, share chips & prepaid/COD split bar */}
      {(() => {
        const revDenom = metrics.totalAmt > 0 ? metrics.totalAmt : 1
        const codShare = Math.round((metrics.codAmt / revDenom) * 100)
        const gokwikShare = Math.round((metrics.gokwikAmt / revDenom) * 100)
        const phonepeShare = Math.round((metrics.phonepeAmt / revDenom) * 100)
        const prepaidShare = Math.max(0, Math.min(100, 100 - codShare))
        return (
          <section className="orders-bento-grid" aria-labelledby="kpi-sales">
            <span id="kpi-sales" className="orders-sr-only">Sales by payment</span>
            <button
              type="button"
              className={`orders-bento-card is-hero ${channelFilter === 'ALL' ? 'is-active' : ''}`}
              aria-pressed={channelFilter === 'ALL'}
              onClick={() => setChannelFilter('ALL')}
              title="Show all orders"
            >
              <span className="orders-bento-top">
                <span className="orders-bento-label">All orders</span>
                <span className="orders-bento-icon is-info" aria-hidden="true"><Icon name="box" size={15} /></span>
              </span>
              <span className="orders-bento-value" title={formatMoney(metrics.totalAmt)}>{formatMoney(metrics.totalAmt)}</span>
              <span className="orders-bento-bar" aria-hidden="true">
                <span className="is-prepaid" style={{ width: `${prepaidShare}%` }} />
                <span className="is-cod" style={{ width: `${codShare}%` }} />
              </span>
              <span className="orders-bento-sub">{metrics.totalCount.toLocaleString('en-IN')} orders · {prepaidShare}% prepaid · {codShare}% COD</span>
            </button>

            <button
              type="button"
              className={`orders-bento-card ${channelFilter === 'COD' ? 'is-active' : ''}`}
              aria-pressed={channelFilter === 'COD'}
              onClick={() => setChannelFilter(channelFilter === 'COD' ? 'ALL' : 'COD')}
              title="Cash on Delivery orders"
            >
              <span className="orders-bento-top">
                <span className="orders-bento-label">Cash on delivery</span>
                <span className="orders-bento-icon is-amber" aria-hidden="true"><Icon name="truck" size={15} /></span>
              </span>
              <span className="orders-bento-value" title={formatMoney(metrics.codAmt)}>{formatMoney(metrics.codAmt)}</span>
              <span className="orders-bento-foot">
                <span className="orders-share-chip is-amber">{codShare}%</span>
                <span className="orders-bento-sub">{metrics.codCount.toLocaleString('en-IN')} COD orders</span>
              </span>
            </button>

            <button
              type="button"
              className={`orders-bento-card ${channelFilter === 'GOKWIK' ? 'is-active' : ''}`}
              aria-pressed={channelFilter === 'GOKWIK'}
              onClick={() => setChannelFilter(channelFilter === 'GOKWIK' ? 'ALL' : 'GOKWIK')}
              title="GoKwik 1-click prepaid orders"
            >
              <span className="orders-bento-top">
                <span className="orders-bento-label">GoKwik prepaid</span>
                <span className="orders-bento-icon is-info" aria-hidden="true"><Icon name="zap" size={15} /></span>
              </span>
              <span className="orders-bento-value" title={formatMoney(metrics.gokwikAmt)}>{formatMoney(metrics.gokwikAmt)}</span>
              <span className="orders-bento-foot">
                <span className="orders-share-chip is-info">{gokwikShare}%</span>
                <span className="orders-bento-sub">{metrics.gokwikCount.toLocaleString('en-IN')} 1-click orders</span>
              </span>
            </button>

            <button
              type="button"
              className={`orders-bento-card ${channelFilter === 'PHONEPE' ? 'is-active' : ''}`}
              aria-pressed={channelFilter === 'PHONEPE'}
              onClick={() => setChannelFilter(channelFilter === 'PHONEPE' ? 'ALL' : 'PHONEPE')}
              title="PhonePe payment gateway orders"
            >
              <span className="orders-bento-top">
                <span className="orders-bento-label">PhonePe prepaid</span>
                <span className="orders-bento-icon is-purple" aria-hidden="true"><Icon name="creditCard" size={15} /></span>
              </span>
              <span className="orders-bento-value" title={formatMoney(metrics.phonepeAmt)}>{formatMoney(metrics.phonepeAmt)}</span>
              <span className="orders-bento-foot">
                <span className="orders-share-chip is-purple">{phonepeShare}%</span>
                <span className="orders-bento-sub">{metrics.phonepeCount.toLocaleString('en-IN')} PG orders</span>
              </span>
            </button>

            <div className="orders-bento-card is-static" title="Total estimated AWB freight across the current order set">
              <div className="orders-bento-top">
                <span className="orders-bento-label">AWB logistics cost</span>
                <span className="orders-bento-icon" aria-hidden="true"><Icon name="rupee" size={15} /></span>
              </div>
              <span className="orders-bento-value" title={formatMoney(metrics.totalShippingCost, 'INR')}>{formatMoney(metrics.totalShippingCost, 'INR')}</span>
              <div className="orders-bento-foot">
                <span className="orders-bento-sub">avg {formatMoney(metrics.avgShippingCost, 'INR')} / AWB</span>
              </div>
            </div>
          </section>
        )
      })()}

      {/* Operational triage row with Dashboard-style inset 3px vertical accent rails */}
      <div className="orders-triage-row" role="group" aria-labelledby="kpi-action">
        <span id="kpi-action" className="orders-sr-only">Needs action</span>
        <button
          type="button"
          className={`orders-triage-card is-danger ${channelFilter === 'NEEDS_DISPATCH' || channelFilter === 'PREPAID_PENDING' ? 'is-active' : ''}`}
          aria-pressed={channelFilter === 'NEEDS_DISPATCH' || channelFilter === 'PREPAID_PENDING'}
          onClick={() => setChannelFilter((channelFilter === 'NEEDS_DISPATCH' || channelFilter === 'PREPAID_PENDING') ? 'ALL' : 'NEEDS_DISPATCH')}
          title="Confirmed prepaid (#CONFIRMED) & confirmed COD orders awaiting AWB generation"
        >
          <span className="orders-triage-icon is-danger" aria-hidden="true"><Icon name="package" size={14} /></span>
          <span className="orders-triage-body">
            <span className="orders-triage-head">
              <span className="orders-triage-label">Needs dispatch</span>
              <strong>{metrics.needsDispatchCount} pending</strong>
            </span>
            <small>Confirmed prepaid &amp; COD</small>
          </span>
        </button>

        <button
          type="button"
          className={`orders-triage-card is-amber ${channelFilter === 'DELHIVERY_PENDING_AWB' ? 'is-active' : ''}`}
          aria-pressed={channelFilter === 'DELHIVERY_PENDING_AWB'}
          onClick={() => setChannelFilter(channelFilter === 'DELHIVERY_PENDING_AWB' ? 'ALL' : 'DELHIVERY_PENDING_AWB')}
          title="Shopify channel orders still awaiting a carrier AWB"
        >
          <span className="orders-triage-icon is-amber" aria-hidden="true"><Icon name="truck" size={14} /></span>
          <span className="orders-triage-body">
            <span className="orders-triage-head">
              <span className="orders-triage-label">Delhivery channel</span>
              <strong>{metrics.pendingAwbCount} pending AWB</strong>
            </span>
            <small>Shopify: youthnic2024</small>
          </span>
        </button>

        {metrics.delayedDispatchCount > 0 && (
          <button
            type="button"
            className={`orders-triage-card is-danger ${channelFilter === 'DELAYED_DISPATCH' ? 'is-active' : ''}`}
            aria-pressed={channelFilter === 'DELAYED_DISPATCH'}
            onClick={() => setChannelFilter(channelFilter === 'DELAYED_DISPATCH' ? 'ALL' : 'DELAYED_DISPATCH')}
            title="Orders past the dispatch SLA: prepaid 24h, confirmed COD 48h"
          >
            <span className="orders-triage-icon is-danger" aria-hidden="true"><Icon name="clock" size={14} /></span>
            <span className="orders-triage-body">
              <span className="orders-triage-head">
                <span className="orders-triage-label">SLA overdue</span>
                <strong>{metrics.delayedDispatchCount} {metrics.delayedDispatchCount === 1 ? 'order' : 'orders'}</strong>
              </span>
              <small>Prepaid 24h · COD 48h</small>
            </span>
          </button>
        )}

        {metrics.ndrCount > 0 && (
          <button
            type="button"
            className={`orders-triage-card is-amber ${channelFilter === 'NDR' ? 'is-active' : ''}`}
            aria-pressed={channelFilter === 'NDR'}
            onClick={() => setChannelFilter(channelFilter === 'NDR' ? 'ALL' : 'NDR')}
            title="Non-delivery reports needing action"
          >
            <span className="orders-triage-icon is-amber" aria-hidden="true"><Icon name="alert" size={14} /></span>
            <span className="orders-triage-body">
              <span className="orders-triage-head">
                <span className="orders-triage-label">NDR exceptions</span>
                <strong>{metrics.ndrCount} open</strong>
              </span>
              <small>{metrics.ndrVelocityCount} Velocity · {metrics.ndrDelhiveryCount} Delhivery</small>
            </span>
          </button>
        )}

        {(metrics.exchangeCount > 0 || channelFilter === 'EXCHANGE') && (
          <button
            type="button"
            className={`orders-triage-card ${channelFilter === 'EXCHANGE' ? 'is-active' : ''}`}
            aria-pressed={channelFilter === 'EXCHANGE'}
            onClick={() => setChannelFilter(channelFilter === 'EXCHANGE' ? 'ALL' : 'EXCHANGE')}
            title="Free replacement parcels sent for an exchange"
          >
            <span className="orders-triage-icon is-info" aria-hidden="true"><Icon name="refresh" size={14} /></span>
            <span className="orders-triage-body">
              <span className="orders-triage-head">
                <span className="orders-triage-label">Exchange orders</span>
                <strong>{metrics.exchangeCount} {metrics.exchangeCount === 1 ? 'order' : 'orders'}</strong>
              </span>
              <small>Replacements · not counted as sales</small>
            </span>
          </button>
        )}
      </div>

      {/* Slim dismissible SLA strip — replaces the old heavy red banner */}
      {metrics.delayedDispatchCount > 0 && !slaDismissed && channelFilter !== 'DELAYED_DISPATCH' && (
        <div className="sla-strip" role="alert">
          <span className="sla-strip-icon">
            <Icon name="alert" size={15} />
          </span>
          <span className="sla-strip-text">
            <strong>{metrics.delayedDispatchCount} order{metrics.delayedDispatchCount > 1 ? 's' : ''} overdue for dispatch</strong>
            {' '}: not with the courier within 24h (prepaid) or 48h (COD). Expedite to protect delivery timelines.
          </span>
          <button
            type="button"
            className="sla-strip-action"
            onClick={() => setChannelFilter('DELAYED_DISPATCH')}
          >
            View {metrics.delayedDispatchCount} overdue
          </button>
          <button
            type="button"
            className="sla-strip-dismiss"
            onClick={() => setSlaDismissed(true)}
            title="Dismiss warning"
            aria-label="Dismiss SLA warning"
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      {channelFilter === 'NDR' && (
        <div className="sla-strip" role="status">
          <span className="sla-strip-icon">
            <Icon name="alert" size={15} />
          </span>
          <span className="sla-strip-text">
            <strong>{metrics.ndrCount} open NDR exception{metrics.ndrCount === 1 ? '' : 's'}</strong>
            {' '}({metrics.ndrVelocityCount} Velocity · {metrics.ndrDelhiveryCount} Delhivery) — RTO Initiated and delivered shipments are excluded.
          </span>
          <button
            type="button"
            className="sla-strip-action"
            onClick={handleSyncNdr}
            disabled={isSyncingNdr}
          >
            {isSyncingNdr ? 'Syncing NDRs…' : 'Sync live NDRs'}
          </button>
          <button
            type="button"
            className="sla-strip-dismiss"
            onClick={() => setChannelFilter('ALL')}
            title="Clear NDR filter"
            aria-label="Clear NDR filter"
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}

      {/* Operational stage tabs — one unified Taste Skill ink pill marks the active tab */}
      <div
        className="analytics-tabs-bar orders-tabs-bar"
        role="tablist"
        aria-label="Order stages"
        onKeyDown={(e) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
          e.preventDefault()
          const idx = ORDER_TABS.findIndex((t) => t.key === activeTab)
          const next =
            e.key === 'Home'
              ? 0
              : e.key === 'End'
              ? ORDER_TABS.length - 1
              : (idx + (e.key === 'ArrowRight' ? 1 : -1) + ORDER_TABS.length) % ORDER_TABS.length
          setTabAndUrl(ORDER_TABS[next].key)
          const btns = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')
          btns[next]?.focus()
        }}
      >
        {ORDER_TABS.map((tab) => {
          const count = tabCounts[tab.key]
          const isActive = activeTab === tab.key
          return (
            <button
              key={tab.key}
              id={`orders-stage-tab-${tab.key}`}
              type="button"
              role="tab"
              tabIndex={isActive ? 0 : -1}
              aria-selected={isActive}
              aria-controls="orders-stage-panel"
              className={`analytics-tab-btn ${isActive ? 'active' : ''}`}
              onClick={() => setTabAndUrl(tab.key)}
              title={tab.hint}
            >
              <span>{tab.label}</span>
              <span className="tab-badge">
                {count ?? '…'}
              </span>
            </button>
          )
        })}
      </div>
      <p className="orders-tab-hint">
        {ORDER_TABS.find((tab) => tab.key === activeTab)?.hint}
      </p>

      {query.isError && <ErrorBox message={apiError(query.error)} />}

      <div id="orders-stage-panel" role="tabpanel" aria-labelledby={`orders-stage-tab-${activeTab}`}>
      <Panel className="table-panel orders-table-card">
        {/* Search & filter bar fused cleanly as the table card header */}
        <div className="orders-table-toolbar">
          <label className="search-field orders-search-field">
            <Icon name="search" size={16} />
            <input
              ref={searchInputRef}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search order #, SKU, product, customer, phone, or AWB…"
            />
            {search ? (
              <button
                type="button"
                className="search-clear-btn"
                onClick={() => setSearch('')}
                title="Clear search"
              >
                ✕
              </button>
            ) : (
              <span className="search-shortcut" title="Press / to search">/</span>
            )}
          </label>

          <div className="orders-toolbar-controls">
            <select
              className="orders-toolbar-select"
              aria-label="Customer state"
              value={selectedState}
              onChange={(event) => setSelectedState(event.target.value)}
            >
              <option value="">All states ({uniqueStates.length})</option>
              {uniqueStates.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>

            <select
              className="orders-toolbar-select"
              aria-label="Stage"
              value={activeTab}
              onChange={(event) => setTabAndUrl(event.target.value as OrderTabKey)}
              title="Order stage — same as tabs above"
            >
              {ORDER_TABS.map((tab) => (
                <option key={tab.key} value={tab.key}>
                  {tab.label}{tabCounts[tab.key] !== undefined ? ` (${tabCounts[tab.key]})` : ''}
                </option>
              ))}
            </select>

            <div className="filter-count" aria-live="polite">
              <strong>{filtered.length}</strong>
              <span>orders</span>
            </div>
          </div>
        </div>
        {query.isLoading ? (
          <LoadingState label="Loading orders with SKUs and images…" />
        ) : filtered.length ? (
          <>
          <div className="table-wrap orders-table-wrap">
            <table className="data-table orders-table">
              <thead>
                <tr>
                  <th className="checkbox-cell">
                    <input
                      type="checkbox"
                      className="custom-checkbox"
                      aria-label="Select all orders"
                      checked={isAllSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = isSomeSelected && !isAllSelected
                      }}
                      onChange={handleSelectAll}
                      title="Select / Deselect all"
                    />
                  </th>
                  <th className="col-order">Order</th>
                  <th className="col-product">Product</th>
                  <th className="col-customer">Customer</th>
                  <th className="col-value">Value & freight</th>
                  <th className="col-pay">Payment</th>
                  <th className="col-status">Status</th>
                  <th className="col-logistics">Logistics & actions</th>
                </tr>
              </thead>
              <tbody>
                {displayedOrders.map((order) => {
                  const isChecked = selectedOrderIds.has(order.id)
                  const primaryItem = order.items && order.items.length > 0 ? order.items[0] : null
                  const isCodConf = isCodConfirmed(order)
                  const needsDispatch = isDispatchNeeded(order)

                  return (
                    <tr
                      key={order.id}
                      className={`clickable-row ${isChecked ? 'row-selected' : ''}`}
                      onClick={() => navigate(`/orders/${order.id}`)}
                    >
                      <td
                        className="checkbox-cell"
                        onClick={(e) => toggleSelectOne(order.id, e)}
                      >
                        <input
                          type="checkbox"
                          className="custom-checkbox"
                          aria-label={`Select order ${order.shopifyOrderName}`}
                          checked={isChecked}
                          onChange={(e) => toggleSelectOne(order.id, e)}
                        />
                      </td>

                      {/* 1. Order — strict 2-line layout: order # + state/alert, date + compact tags */}
                      <td>
                        <div className="order-cell">
                          <div className="order-cell-top">
                            <a className="order-name">{order.shopifyOrderName}</a>
                            {order.shipment?.status === 'CANCELLED' ? (
                              <span className="order-state-pill is-cancelled" title="Shipment cancelled">
                                <span className="state-dot" /> Cancelled
                              </span>
                            ) : order.shipment?.status === 'ERROR' ? (
                              <span className="order-state-pill is-failed" title={order.shipment.errorMessage || 'Manifest failed'}>
                                <span className="state-dot" /> Failed
                              </span>
                            ) : order.shipment?.waybillNumber ? (
                              <span className="order-state-pill is-manifested" title={`AWB: ${order.shipment.waybillNumber}`}>
                                <span className="state-dot" /> AWB
                              </span>
                            ) : order.fulfillmentStatus !== 'fulfilled' && order.status !== 'CANCELLED' ? (
                              <span className="order-state-pill is-pending" title="Pending AWB assignment">
                                <span className="state-dot" /> Pending
                              </span>
                            ) : null}
                            {isActiveNdrOrder(order) && (
                              <button
                                type="button"
                                className="flag-chip is-danger"
                                style={{ cursor: 'pointer' }}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setNdrTarget({ order })
                                }}
                                aria-label={`Resolve NDR for ${order.shopifyOrderName}: ${order.ndrReason || order.shipment?.trackingStatus || 'Delivery attempt failed'}`}
                                title={`${order.ndrReason || order.shipment?.trackingStatus || 'Delivery attempt failed'} — click to resolve NDR`}
                              >
                                NDR{order.ndrAttempts && order.ndrAttempts > 1 ? ` · ${order.ndrAttempts}x` : ''}
                              </button>
                            )}
                            {order.isDispatchOverdue && (
                              <span className="flag-chip is-warning" title={`Overdue for dispatch by ${order.dispatchOverdueHours}h (${order.dispatchSlaHours}h SLA). Expedite shipping.`}>
                                +{order.dispatchOverdueHours}h
                              </span>
                            )}
                            {order.hasUrgentSupport && (
                              <span
                                className="flag-chip is-support"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  navigate(`/support?search=${order.shopifyOrderName}`)
                                }}
                                title={`Urgent customer support inquiry: ${order.supportFlag || 'Action needed'}. Click to view in Support Desk.`}
                              >
                                Support
                              </span>
                            )}
                          </div>
                          <div
                            className="order-cell-meta-line"
                            title={`${formatDate(order.shopifyCreatedAt || order.createdAt)} · #${order.shopifyOrderId} · ${order.salesChannel || 'Shopify'}${order.tags ? ` · Tags: ${order.tags}` : ''}`}
                          >
                            <span className="order-cell-sub">
                              {compactOrderDate(order.shopifyCreatedAt || order.createdAt)}
                            </span>
                            {order.shipment?.status === 'CANCELLED' ? (
                              <span className="order-state-pill is-cancelled" title="Shipment cancelled by seller">
                                <span className="state-dot" /> Cancelled
                              </span>
                            ) : order.shipment?.status === 'ERROR' ? (
                              <span className="order-state-pill is-failed" title={order.shipment.errorMessage || 'Manifest failed'}>
                                <span className="state-dot" /> Manifest failed
                              </span>
                            ) : isActiveNdrOrder(order) ? (
                              <span className="order-state-pill is-failed is-ndr-reason" title={order.ndrReason || order.shipment?.trackingStatus || 'Delivery attempt failed'}>
                                <span className="state-dot" /> <span className="order-state-text">{order.ndrReason || 'Delivery failed (NDR)'}</span>
                              </span>
                            ) : order.status === 'RTO_INITIATED' || order.shipment?.status === 'RTO' ? (
                              <span className="order-state-pill is-cancelled" title={`AWB: ${order.shipment?.waybillNumber || ''}`}>
                                <span className="state-dot" /> RTO initiated
                              </span>
                            ) : null}
                          </div>
                          <div className="order-cell-extras">
                            {hasDispatchThisTag(order.tags) && needsDispatch && (
                              <span className="flag-chip is-dispatch-tag" title="Queued for dispatch (#DISPATCH_THIS)">
                                #DISPATCH
                              </span>
                            )}
                            {hasConfirmedTag(order.tags) && (
                              <span className="flag-chip is-confirmed" title="Confirmed order (#CONFIRMED)">
                                #CONF
                              </span>
                            )}
                            {renderRtoRiskBadge(order)}
                          </div>
                        </div>
                      </td>

                      {/* 2. Product Preview & SKU Column */}
                      <td>
                        {primaryItem ? (
                          <div className="order-product-cell">
                            {primaryItem.imageUrl ? (
                              <img
                                src={primaryItem.imageUrl}
                                alt={primaryItem.title}
                                className="product-thumb"
                                loading="lazy"
                              />
                            ) : (
                              <div className="product-thumb-fallback">
                                <Icon name="box" size={16} />
                              </div>
                            )}
                            <div className="product-meta">
                              <span className="product-title" title={primaryItem.title}>
                                {primaryItem.title}
                              </span>
                              <div className="product-sub-row">
                                <span className="sku-badge" title={`SKU: ${primaryItem.sku || 'N/A'}`}>
                                  {primaryItem.sku || 'No SKU'}
                                </span>
                                <span className="qty-tag">×{primaryItem.quantity}</span>
                                {order.items && order.items.length > 1 && (
                                  <span className="more-items-badge" title={`${order.items.length} total line items in this order`}>
                                    +{order.items.length - 1}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <span className="cell-muted">No items</span>
                        )}
                      </td>

                      {/* 3. Customer & Destination (strict 2 lines) */}
                      <td>
                        <div className="customer-cell-compact" title={`${order.customerName}${order.customerPhone ? ` · ${order.customerPhone}` : ''} · ${order.customerCity ? `${order.customerCity}, ` : ''}${order.customerState || 'Other'} (${order.customerPincode})`}>
                          <div className="customer-top-line">
                            <span className="customer-name">{order.customerName}</span>
                            {order.customerPincode && <span className="pincode">{order.customerPincode}</span>}
                          </div>
                          <span className="customer-loc">
                            <span>{order.customerPhone || 'No phone'}</span>
                            {(order.customerCity || order.customerState) && (
                              <span> · {order.customerCity || order.customerState}</span>
                            )}
                          </span>
                        </div>
                      </td>

                      {/* 4. Order Value & Freight */}
                      <td>
                        <div className="order-value-head">
                          <span className="order-value">{formatMoney(order.totalAmount, order.currency)}</span>
                          <span className="zone-tag">
                            {order.shipment?.chargedZone ? `Z${order.shipment.chargedZone}` : order.shippingZoneCode ? `Z${order.shippingZoneCode}` : 'Surf'}
                          </span>
                        </div>
                        <div className="order-value-sub">
                          {(order.actualShippingCost && order.actualShippingCost > 0) || (order.shipment?.netBilledCost && order.shipment.netBilledCost > 0) ? (
                            <span
                              className={`billed ${(order.weightDiscrepancy || order.shipment?.weightMismatch) ? 'is-mismatch' : ''}`}
                              title={(order.weightDiscrepancy || order.shipment?.weightMismatch) ? 'Billed freight differs from estimate — weight mismatch flagged' : `Est. ${formatMoney(order.estimatedShippingCost || 106.44, 'INR')} · Final billed freight`}
                            >
                              Billed {formatMoney(order.actualShippingCost ?? order.shipment?.netBilledCost ?? 0, 'INR')}
                            </span>
                          ) : (
                            <span>Est. {formatMoney(order.estimatedShippingCost || 106.44, 'INR')}</span>
                          )}
                        </div>
                      </td>

                      {/* 5. Payment */}
                      <td>{renderPaymentBadge(order)}</td>

                      {/* 6. Status + pickup state (Ready tab: label generated → awaiting pickup vs picked) */}
                      <td>
                        <div className="status-cell">
                          <StatusBadge status={order.status} />
                          {(activeTab === 'ready' || activeTab === 'transit' || activeTab === 'all') && order.shipment?.waybillNumber && (
                            order.shipment?.status === 'CREATED' || /manifest/i.test(order.shipment?.trackingStatus || '') ? (
                              <span className="status-sub" title={`Label generated ${order.shipment?.waybillNumber} — courier has not picked up yet (Delhivery: ${order.shipment?.trackingStatus || 'Manifested'}). Hand over the parcel + refresh tracking.`}>
                                <span className="status-dot is-amber" /> Awaiting pickup
                              </span>
                            ) : ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.shipment?.status || '') ? (
                              <span className="status-sub" title={`Courier picked up ${order.shipment?.waybillNumber}${order.shipment?.trackingLocation ? ` — ${order.shipment.trackingLocation}` : ''}.`}>
                                <span className="status-dot is-green" /> Picked up
                              </span>
                            ) : null
                          )}
                        </div>
                      </td>

                      {/* 7. Logistics — compact pack actions. Extra documents live in More. */}
                      <td>
                        <OrderLogisticsActions
                          order={order}
                          needsDispatch={needsDispatch}
                          isCodConfirmed={isCodConf}
                          dispatching={dispatchingIds.has(order.id)}
                          confirmingCod={confirmingCodId === order.id}
                          refunding={refundingOrderId === order.id}
                          onDispatch={() => handleSingleDispatch(order.id)}
                          onConfirmCod={() => handleConfirmCod(order.id, prepaidOrder(order))}
                          onCancel={() => setOrderToCancel(order)}
                          onDelete={() => setOrderToDelete(order)}
                          onNdr={() => setNdrTarget({ order })}
                          onNdrQuickAction={(action) => setNdrTarget({ order, initialAction: action })}
                          onRefund={() => handleProcessRtoRefund(order)}
                          onEmail={() => navigate(`/communications?orderId=${order.id}`)}
                          onChanged={() => queryClient.invalidateQueries({ queryKey: ['orders'] })}
                          toast={toast.toast}
                        />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {filtered.length > 25 && (
            <div className="orders-pagination-bar">
              <span className="orders-pagination-info">
                Showing {pageSize > 0 ? `${(currentPage - 1) * pageSize + 1}–${Math.min(currentPage * pageSize, filtered.length)}` : `1–${filtered.length}`} of {filtered.length} orders
              </span>
              <div className="orders-pagination-controls">
                <div className="orders-page-size-group" role="group" aria-label="Rows per page">
                  {[50, 100, 0].map((size) => (
                    <button
                      key={size}
                      type="button"
                      className={`orders-page-btn ${pageSize === size ? 'is-active' : ''}`}
                      aria-pressed={pageSize === size}
                      onClick={() => setPageSize(size)}
                    >
                      {size === 0 ? 'All' : size}
                    </button>
                  ))}
                </div>
                {pageSize > 0 && totalPages > 1 && (
                  <div className="orders-page-nav">
                    <button
                      type="button"
                      className="orders-page-btn"
                      disabled={currentPage <= 1}
                      onClick={() => setPage((p) => Math.max(1, p - 1))}
                    >
                      Prev
                    </button>
                    <span className="orders-page-indicator">{currentPage} / {totalPages}</span>
                    <button
                      type="button"
                      className="orders-page-btn"
                      disabled={currentPage >= totalPages}
                      onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    >
                      Next
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
        ) : (
          <EmptyState
            title="No matching orders"
            description={
              search || selectedState || channelFilter !== 'ALL'
                ? 'Try a different search term or clear your state/stage filters.'
                : activeTab === 'all'
                  ? 'Orders from Shopify will appear here after your first sync.'
                  : `No orders in “${ORDER_TABS.find((t) => t.key === activeTab)?.label}” stage yet.`
            }
            icon="box"
          />
        )}
        {selectedOrderIds.size > 0 && <div className="bulk-spacer" />}
      </Panel>
      </div>

      {/* Real-time Bulk Dispatch Floating Progress Banner */}
      {bulkDispatchProgress && (
        <div className="bulk-progress-card" role="status" aria-live="polite">
          <div className="bulk-progress-head">
            <span className="bulk-progress-title">
              <span className="kpi-dot is-green" />
              Dispatching {bulkDispatchProgress.orderName}
            </span>
            <span className="bulk-progress-count">
              {bulkDispatchProgress.current} / {bulkDispatchProgress.total}
            </span>
          </div>
          <div className="bulk-progress-track">
            <div
              className="bulk-progress-fill"
              style={{
                width: `${Math.round((bulkDispatchProgress.current / bulkDispatchProgress.total) * 100)}%`,
              }}
            />
          </div>
          <div className="bulk-progress-meta">
            <span>Moving to Ready to ship</span>
            <span>{bulkDispatchProgress.completed} ready{bulkDispatchProgress.failed > 0 ? ` · ${bulkDispatchProgress.failed} failed` : ''}</span>
          </div>
        </div>
      )}

      {/* Floating Bulk Action Toolbar */}
      {selectedOrderIds.size > 0 && (
        <div className="bulk-action-bar" role="toolbar" aria-label="Bulk actions">
          <span className="bulk-count-badge">{selectedOrderIds.size}</span>
          <span className="bulk-count-label">
            {selectedOrderIds.size === 1 ? 'order' : 'orders'} selected
          </span>

          <span className="bulk-divider" aria-hidden="true" />

          <button
            type="button"
            className="bulk-btn bulk-btn-primary"
            onClick={() => handleBulkDispatch()}
            disabled={isBulkDispatching}
            title="Dispatch selected orders sequentially in real time using carrier priority and automatic routing"
          >
            <Icon name="package" size={15} />
            <span className="bulk-btn-label">
              {bulkDispatchProgress
                ? `Dispatching ${bulkDispatchProgress.current}/${bulkDispatchProgress.total}…`
                : isBulkDispatching
                ? 'Dispatching…'
                : 'Dispatch'}
            </span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-secondary"
            onClick={handleBulkDownloadLabelsDirect}
            disabled={isBulkDownloadingLabelsDirect}
            title="Directly download consolidated shipping labels and GST invoices as a PDF file"
          >
            <Icon name="download" size={15} />
            <span className="bulk-btn-label">{isBulkDownloadingLabelsDirect ? 'Downloading…' : 'Download labels'}</span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-secondary"
            onClick={handleBulkDownloadInvoicesDirect}
            disabled={isBulkDownloadingInvoicesDirect}
            title="Directly download consolidated GST invoices for all selected orders"
          >
            <Icon name="download" size={15} />
            <span className="bulk-btn-label">{isBulkDownloadingInvoicesDirect ? 'Downloading…' : 'Download invoices'}</span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-secondary"
            onClick={() => setShowPickupModal(true)}
            title="Submit the next-day warehouse pickup batch to Delhivery"
          >
            <Icon name="truck" size={15} />
            <span className="bulk-btn-label">Schedule pickup</span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-secondary"
            onClick={handleBulkConfirmCod}
            disabled={isBulkConfirmingCod}
            title="Confirm selected unconfirmed Prepaid and COD orders (#CONFIRMED tag)"
          >
            <Icon name="check" size={15} />
            <span className="bulk-btn-label">{isBulkConfirmingCod ? 'Confirming…' : 'Confirm orders'}</span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-secondary"
            onClick={() => exportCsv(filtered.filter((o) => selectedOrderIds.has(o.id)))}
            title="Export selected orders as CSV"
          >
            <Icon name="download" size={15} />
            <span className="bulk-btn-label">Export CSV</span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-secondary"
            onClick={handleBulkVerify}
            disabled={isBulkVerifying}
            title="Verify payments for selected orders"
          >
            <Icon name="shield" size={15} />
            <span className="bulk-btn-label">{isBulkVerifying ? 'Verifying…' : 'Verify payments'}</span>
          </button>

          <button
            type="button"
            className="bulk-btn bulk-btn-ghost bulk-btn-icon-only"
            onClick={() => setSelectedOrderIds(new Set())}
            title="Clear selection"
            aria-label="Clear selection"
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      )}

      {/* ─── Delhivery Pickup Scheduling Modal ─── */}
      {showPickupModal && (
        <div className="modal-backdrop" onClick={() => !isSubmittingPickup && setShowPickupModal(false)}>
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="orders-pickup-modal-title"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: '500px' }}
          >
            <div className="modal-header">
              <div className="modal-header-left">
                <div className="modal-icon-badge info">
                  <Icon name="truck" size={20} />
                </div>
                <div>
                  <h3 id="orders-pickup-modal-title" className="modal-title">Schedule Delhivery pickup</h3>
                  <p className="modal-desc">Forward warehouse pickup. Delhivery allows one open request per location.</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Close pickup dialog"
                disabled={isSubmittingPickup}
                onClick={() => setShowPickupModal(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="modal-body">
              <p>Accepted OMS labels are automatically grouped for the next calendar day in Asia/Kolkata. The registered warehouse and slot come from server configuration.</p>
              <p>This submits the warehouse batch of live manifested parcels, not the selected-order count. Picked-up, cancelled, reverse and external shipments are excluded. An existing confirmed batch is reused.</p>
              <p>A response without a confirmed pickup ID is shown for review, never treated as a scheduled pickup.</p>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="modal-btn-cancel"
                disabled={isSubmittingPickup}
                onClick={() => setShowPickupModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="button button-primary"
                disabled={isSubmittingPickup}
                onClick={handleSchedulePickup}
              >
                {isSubmittingPickup ? 'Scheduling…' : 'Schedule pickup'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Cancel Order Confirmation Trigger Modal ─── */}
      {orderToCancel && (
        <div className="modal-backdrop" onClick={() => !isCancelling && setOrderToCancel(null)}>
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="orders-cancel-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-header-left">
                <div className="modal-icon-badge danger">
                  <Icon name="alert" size={20} />
                </div>
                <div>
                  <h3 id="orders-cancel-modal-title" className="modal-title">Cancel order {orderToCancel.shopifyOrderName}</h3>
                  <p className="modal-desc">Review cancellation details before proceeding.</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Close cancel dialog"
                disabled={isCancelling}
                onClick={() => setOrderToCancel(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div className="modal-order-summary-box">
                <div className="modal-order-summary-left">
                  <span className="modal-order-name">{orderToCancel.shopifyOrderName} · {orderToCancel.customerName}</span>
                  <span className="modal-order-sub">
                    {orderToCancel.customerCity}, {orderToCancel.customerState} · {orderToCancel.paymentMethod}
                  </span>
                </div>
                <span className="modal-order-amount">{formatMoney(orderToCancel.totalAmount, orderToCancel.currency)}</span>
              </div>

              {orderToCancel.shipment?.waybillNumber && (
                <div className="modal-warning-alert">
                  <Icon name="alert" size={16} />
                  <div>
                    <strong>{orderToCancel.shipment.courier || 'Carrier'} shipment active (AWB: {orderToCancel.shipment.waybillNumber})</strong>
                    <div style={{ marginTop: '2px' }}>
                      {orderToCancel.shipment.courier?.toLowerCase() === 'delhivery'
                        ? 'Cancelling this order will automatically trigger a shipment cancellation request to Delhivery.'
                        : `This order is fulfilled via ${orderToCancel.shipment.courier || 'an external carrier'}. Cancelling will update Shopify order status.`}
                    </div>
                  </div>
                </div>
              )}

              <div className="orders-modal-note is-success">
                <Icon name="check" size={16} />
                <span>Shopify order will be marked cancelled and tagged with CANCELLED.</span>
              </div>

              <FormField label="Cancellation reason">
                <select
                  value={cancelReason}
                  onChange={(e) => setCancelReason(e.target.value)}
                  disabled={isCancelling}
                  style={{ width: '100%' }}
                >
                  <option value="customer">Customer changed mind / requested cancellation</option>
                  <option value="customer_unreachable">Customer unreachable for COD confirmation</option>
                  <option value="fraud">Fraudulent / suspicious order</option>
                  <option value="inventory">Inventory unavailable / out of stock</option>
                  <option value="declined">Incomplete address / undeliverable location</option>
                  <option value="other">Other reason</option>
                </select>
              </FormField>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="modal-btn-cancel"
                disabled={isCancelling}
                onClick={() => setOrderToCancel(null)}
              >
                Keep order
              </button>
              <button
                type="button"
                className="modal-btn-danger"
                disabled={isCancelling}
                onClick={handleConfirmCancel}
              >
                <Icon name="close" size={14} />
                {isCancelling ? 'Cancelling order…' : 'Confirm Order Cancellation'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Delete Order Confirmation Trigger Modal ─── */}
      {orderToDelete && (
        <div className="modal-backdrop" onClick={() => !isDeleting && setOrderToDelete(null)}>
          <div
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="orders-delete-modal-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <div className="modal-header-left">
                <div className="modal-icon-badge danger">
                  <Icon name="alert" size={20} />
                </div>
                <div>
                  <h3 id="orders-delete-modal-title" className="modal-title">Delete order {orderToDelete.shopifyOrderName}</h3>
                  <p className="modal-desc">Permanent deletion confirmation</p>
                </div>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                aria-label="Close delete dialog"
                disabled={isDeleting}
                onClick={() => setOrderToDelete(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="modal-body">
              <div className="modal-order-summary-box">
                <div className="modal-order-summary-left">
                  <span className="modal-order-name">{orderToDelete.shopifyOrderName} · {orderToDelete.customerName}</span>
                  <span className="modal-order-sub">Status: {orderToDelete.status}</span>
                </div>
                <span className="modal-order-amount">{formatMoney(orderToDelete.totalAmount, orderToDelete.currency)}</span>
              </div>

              <div className="modal-danger-alert">
                <Icon name="alert" size={18} />
                <div>
                  <strong>Warning: This action cannot be undone.</strong>
                  <div style={{ marginTop: '2px' }}>
                    This order, including its items, shipments, and payment records, will be permanently removed from the system database.
                  </div>
                </div>
              </div>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="modal-btn-cancel"
                disabled={isDeleting}
                onClick={() => setOrderToDelete(null)}
              >
                Keep order
              </button>
              <button
                type="button"
                className="modal-btn-danger"
                disabled={isDeleting}
                onClick={handleConfirmDelete}
              >
                <Icon name="close" size={14} />
                {isDeleting ? 'Deleting order…' : 'Permanently Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── NDR Exception Resolution Modal ─── */}
      <NdrResolutionModal
        order={ndrTarget?.order ?? null}
        initialAction={ndrTarget?.initialAction}
        onClose={() => setNdrTarget(null)}
        onSuccess={async () => {
          await queryClient.invalidateQueries({ queryKey: ['orders'] })
          await queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] })
        }}
        toast={toast.toast}
      />
    </div>
  )
}


