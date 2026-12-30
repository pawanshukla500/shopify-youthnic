import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'
import {
  api,
  apiError,
  getOrder,
  getPayment,
  confirmOrder,
  confirmCodOrder,
  cancelOrder,
  deleteOrder,
  processRtoRefund,
  sendOrderWhatsAppTrigger,
  downloadSingleLabelPdf,
  openPrintableOrderLabel,
  openPrintableOrderInvoice,
  downloadOrderLabelFile,
  downloadSingleLabelAndInvoiceFile,
  openPrintableOrderLabelAndInvoice,
  refreshOrderLabel,
  syncOrderTrackingLive,
  downloadSingleInvoiceFile,
  downloadBulkPackZip,
  syncExternalOrderFulfillment,
  getOrderShippingOptions,
  searchExchangeSkus,
  provisionExchangeForwardOrder,
  type SkuListingOption,
} from '../shared/api'
import { ORDER_TABS, carrierTrackingUrl, formatDate, formatMoney, labelize, isVelocityCourier, normalizeCourierName, getCourierLogoUrl } from '../shared/lib'
import { BrandLogo, BrandLogoWell } from '../components/BrandLogo'
import { classifyOrderTab, hasConfirmedTag, hasDispatchThisTag, isActiveNdrOrder, isApprovedForDispatch, isCodConfirmed, isHighRtoCancel, isPrepaidOrder } from '../../../src/modules/orders/order-tabs'
import { NdrResolutionModal } from '../components/NdrResolutionModal'
import { Button, ButtonGroup, CopyableBadge, EmptyState, ErrorBox, FormField, Icon, InfoCard, LoadingState, PageIntro, Panel, PanelHeading, StatCard, StatusBadge, useDocumentTitle, useToast } from '../components/UI'
import { OrderNextStep } from '../components/OrderNextStep'
import { OrderMoneyCard } from '../components/OrderMoneyCard'
import { OrderFinancialSummary } from '../components/OrderFinancialSummary'
import { OrderTrackingHistory } from '../components/OrderTrackingHistory'
import { OrderActivityFeed } from '../components/OrderActivityFeed'
import { OrderPaymentEvidence } from '../components/OrderPaymentEvidence'
import { OrderPickupStatus } from '../components/OrderPickupStatus'
import { OrderOmsGuru } from '../components/OrderOmsGuru'
import { OrderPackingVideo } from '../components/OrderPackingVideo'
import { PickupActionButtons } from '../components/PickupActionModal'
import { RefundDetailsCard } from '../components/RefundDetailsCard'
import { ORDER_SECTIONS, contactPhone, hasCustomerDelivery, type OrderSection } from '../shared/order-workspace'
import type { AccountTrailEvent, Order, OrderItem, ReturnRecord } from '../shared/types'
import './OrderDetail.css'

export function OrderDetail() {
  useDocumentTitle('Order detail')
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const toast = useToast()
  const queryClient = useQueryClient()
  const orderQuery = useQuery({ queryKey: ['order', id], queryFn: () => getOrder(id), enabled: Boolean(id), retry: false })
  const paymentQuery = useQuery({ queryKey: ['payment', id], queryFn: () => getPayment(id), enabled: Boolean(id), retry: false })
  const [selected, setSelected] = useState<Record<number, number>>({})
  const [reason, setReason] = useState('')
  const [returnTracking, setReturnTracking] = useState('')
  const [carrier, setCarrier] = useState('Velocity')
  const [section, setSection] = useState<OrderSection>(() => window.location.hash === '#return-panel' ? 'returns' : 'overview')
  useEffect(() => {
    if (orderQuery.dataUpdatedAt) queryClient.invalidateQueries({ queryKey: ['order-activity', id] })
  }, [orderQuery.dataUpdatedAt, id, queryClient])
  const sectionRefs = useRef<Array<HTMLButtonElement | null>>([])

  // Cancel / Delete / Confirm COD States
  const [showCancelModal, setShowCancelModal] = useState(false)
  const [cancelReason, setCancelReason] = useState('customer')
  const [isCancelling, setIsCancelling] = useState(false)

  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isConfirmingCod, setIsConfirmingCod] = useState(false)

  // Live Delhivery Tracking Sync State
  const [isSyncingTracking, setIsSyncingTracking] = useState(false)
  const [isDownloadingLabel, setIsDownloadingLabel] = useState(false)
  const [isRefreshingLabel, setIsRefreshingLabel] = useState(false)
  const [isDownloadingLabelAndInvoice, setIsDownloadingLabelAndInvoice] = useState(false)
  const [isDownloadingInvoice, setIsDownloadingInvoice] = useState(false)
  const [isDownloadingPack, setIsDownloadingPack] = useState(false)
  const [isFetchingExternalAwb, setIsFetchingExternalAwb] = useState(false)

  // NDR Resolution State
  const [showNdrModal, setShowNdrModal] = useState(false)

  // Edit delivery details (Delhivery Edit Order API: phone/address while Manifested/In Transit/Pending)
  const [showEditDetails, setShowEditDetails] = useState(false)
  const [editPhone, setEditPhone] = useState('')
  const [editAddress, setEditAddress] = useState('')
  const [isSavingEdit, setIsSavingEdit] = useState(false)

  // RTO Refund State
  const [isRefundingRto, setIsRefundingRto] = useState(false)

  // KwikEngage WhatsApp Modal State
  const [moreOpen, setMoreOpen] = useState(false)
  const [morePos, setMorePos] = useState<{ top: number; left: number } | null>(null)
  const moreRef = useRef<HTMLDivElement>(null)
  const moreButtonRef = useRef<HTMLButtonElement>(null)
  const [showWhatsAppModal, setShowWhatsAppModal] = useState(false)
  const [whatsAppTrigger, setWhatsAppTrigger] = useState('COD_CONFIRMATION')
  const [whatsAppCustomText, setWhatsAppCustomText] = useState('')
  const [isSendingWhatsApp, setIsSendingWhatsApp] = useState(false)

  // Courier partner selection state
  const [showCarrierModal, setShowCarrierModal] = useState(false)
  const [shippingOptions, setShippingOptions] = useState<Array<{
    courier: string
    carrierId?: string
    carrierName: string
    serviceable: boolean
    rate: number
    freightCharge?: number
    codCharge?: number
    estimatedDays?: number
    description: string
    isRecommended?: boolean
  }>>([])
  const [loadingShippingOptions, setLoadingShippingOptions] = useState(false)
  const [selectedOptionIndex, setSelectedOptionIndex] = useState<number>(0)

  // Switch courier partner state
  const [showSwitchCourierModal, setShowSwitchCourierModal] = useState(false)
  const [showExchangeModal, setShowExchangeModal] = useState(false)
  const [switchCourierName, setSwitchCourierName] = useState('Velocity')
  const [switchWaybill, setSwitchWaybill] = useState('')

  const clearManifestReview = useMutation({
    mutationFn: () => api.post(`/api/orders/${id}/clear-manifest-review`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      toast.toast('success', 'Manifest review flag cleared.')
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const updateCourierMutation = useMutation({
    mutationFn: (data: { courier: string; waybillNumber?: string }) =>
      api.post(`/api/orders/${id}/update-courier`, data),
    onSuccess: async (res) => {
      setShowSwitchCourierModal(false)
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      toast.toast('success', `Courier partner updated to ${res.data.courier || 'selected courier'}.`)
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const order = orderQuery.data

  useEffect(() => {
    if (order?.shipment && isVelocityCourier(order.shipment.courier, order.shipment.waybillNumber)) {
      setCarrier('Velocity')
    } else {
      setCarrier('Delhivery')
    }
  }, [order?.shipment?.courier, order?.shipment?.waybillNumber])
  const refreshShopify = useMutation({
    mutationFn: () => api.post(`/api/orders/${id}/refresh-shopify`),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      toast.toast('success', 'Order details refreshed from Shopify.')
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const action = useMutation({
    mutationFn: async (kind: 'dispatch' | 'verify' | 'label' | 'cancel' | { kind: 'dispatch'; courier?: string; velocityCarrierId?: string }) => {
      const actionKind = typeof kind === 'object' ? kind.kind : kind
      if (actionKind === 'dispatch') {
        const body = typeof kind === 'object' ? { courier: kind.courier, velocityCarrierId: kind.velocityCarrierId } : undefined
        return (await api.post(`/api/orders/${id}/dispatch`, body)).data
      }
      if (actionKind === 'verify') return (await api.post(`/api/orders/${id}/payment/verify`)).data
      if (actionKind === 'label') return (await api.get(`/api/delhivery/label/${order?.shipment?.waybillNumber}`)).data
      return (await api.post(`/api/delhivery/shipment/${order?.shipment?.waybillNumber}/cancel`)).data
    },
    onSuccess: async (data, kind) => {
      const actionKind = typeof kind === 'object' ? kind.kind : kind
      if (actionKind === 'label') {
        if (order?.id) openPrintableOrderLabel(order.id)
        toast.toast('success', 'Printable label opened. Packing-slip links expire, so this stays inside Youthnic.')
      } else if (actionKind === 'verify') {
        toast.toast(data.verified ? 'success' : 'error', data.reason ?? (data.verified ? 'Payment verified.' : 'Payment could not be verified.'))
      } else if (actionKind === 'dispatch') {
        toast.toast('success', `Order dispatched${data.waybillNumber ? ` · Waybill ${data.waybillNumber}` : ''}${data.courier ? ` via ${data.courier}` : ''}.`)
      } else toast.toast('success', 'Shipment cancellation requested.')
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      await queryClient.invalidateQueries({ queryKey: ['payment', id] })
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  const refundMutation = useMutation({
    mutationFn: async () => {
      const confirmed = window.confirm(`Issue Shopify refund of ${formatMoney(order?.totalAmount || 0)} for order ${order?.shopifyOrderName}? This will process the refund directly through Shopify.`)
      if (!confirmed) throw new Error('USER_CANCELLED_REFUND')
      return (await api.post(`/api/orders/${id}/refund`, {
        amount: order?.totalAmount,
        reason: 'Customer return / Merchant refund',
      })).data
    },
    onSuccess: async (data) => {
      toast.toast('success', data.moneyMoved === false
        ? 'Refund recorded, but no online payment was available. Pay the customer manually and record it in Payments.'
        : `Shopify refund processed successfully · ID: ${data.refundId}`)
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      await queryClient.invalidateQueries({ queryKey: ['payment', id] })
      await queryClient.invalidateQueries({ queryKey: ['returns'] })
    },
    onError: (error) => {
      if (error instanceof Error && error.message === 'USER_CANCELLED_REFUND') return
      toast.toast('error', apiError(error))
    },
  })

  const returnMutation = useMutation({
    mutationFn: async () => {
      if (!reason.trim()) throw new Error('Add a reason before creating the return.')
      const items = Object.entries(selected).filter(([, quantity]) => quantity > 0).map(([orderItemId, quantity]) => ({ orderItemId: Number(orderItemId), quantity }))
      if (!items.length) throw new Error('Select at least one item to return.')
      return (await api.post(`/api/orders/${id}/returns`, {
        returnReason: reason.trim(),
        items,
        returnWaybillNumber: returnTracking.trim() || undefined,
        carrierName: carrier.trim() || 'Delhivery',
        triggerShopify: true,
      })).data
    },
    onSuccess: async (data) => {
      toast.toast(
        'success',
        data.shopifyReturnId
          ? `Reverse AWB ${data.returnWaybill} is live and Shopify return ${data.shopifyReturnId.split('/').pop()} is open.`
          : data.pickupAutomatic
          ? `Reverse AWB ${data.returnWaybill} is live. ${carrier === 'Velocity' ? 'Velocity' : 'Delhivery'} will pick up from the customer — status updates from carrier scans.`
          : `Return linked with waybill ${data.returnWaybill}${data.shopifyTriggered ? ' · Synced to Shopify' : ''}.`
      )
      setSelected({})
      setReason('')
      setReturnTracking('')
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['returns'] })
    },
    onError: (error) => toast.toast('error', apiError(error)),
  })

  useEffect(() => {
    const followHash = () => setSection(window.location.hash === '#return-panel' ? 'returns' : 'overview')
    followHash()
    window.addEventListener('hashchange', followHash)
    return () => window.removeEventListener('hashchange', followHash)
  }, [id])

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (moreOpen) {
        setMoreOpen(false)
        moreButtonRef.current?.focus()
      }
      if (!isCancelling) setShowCancelModal(false)
      if (!isDeleting) setShowDeleteModal(false)
      if (!isSendingWhatsApp) setShowWhatsAppModal(false)
      if (!action.isPending) setShowCarrierModal(false)
      if (!updateCourierMutation.isPending) setShowSwitchCourierModal(false)
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [moreOpen, isCancelling, isDeleting, isSendingWhatsApp, action.isPending, updateCourierMutation.isPending])

  useEffect(() => {
    if (!showCancelModal && !showDeleteModal && !showWhatsAppModal && !showCarrierModal && !showSwitchCourierModal && !showExchangeModal) return
    const previous = document.activeElement as HTMLElement | null
    const dialog = document.querySelector<HTMLElement>('.shopify-order-page .modal-card:not(.ndr-modal-card)')
    const controls = () => Array.from(dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]') || [])
    controls()[0]?.focus()
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const items = controls()
      if (!items.length) return
      const first = items[0]
      const last = items[items.length - 1]
      const outside = !dialog?.contains(document.activeElement)
      if (event.shiftKey && (document.activeElement === first || outside)) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && (document.activeElement === last || outside)) { event.preventDefault(); first?.focus() }
    }
    dialog?.addEventListener('keydown', trap)
    return () => { dialog?.removeEventListener('keydown', trap); previous?.focus() }
  }, [showCancelModal, showDeleteModal, showWhatsAppModal, showCarrierModal, showSwitchCourierModal, showExchangeModal])

  useEffect(() => {
    if (!moreOpen) return
    const close = (event: MouseEvent) => {
      const target = event.target as Node
      if (!moreRef.current?.contains(target) && !moreButtonRef.current?.contains(target)) setMoreOpen(false)
    }
    const dismiss = (event: Event) => {
      if (event.type === 'scroll' && event.target instanceof Node && moreRef.current?.contains(event.target)) return
      if (event.type === 'resize') { setMoreOpen(false); return }
      const rect = moreButtonRef.current?.getBoundingClientRect()
      if (!rect || rect.bottom < 0 || rect.top > window.innerHeight) { setMoreOpen(false); return }
      setMorePos({ top: rect.bottom + 6, left: Math.max(8, rect.right - 248) })
    }
    document.addEventListener('mousedown', close)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
    }
  }, [moreOpen])

  const canDispatch = order && ['NEW', 'DISPATCH_PENDING'].includes(order.status) && order.supportFlag !== 'MANIFEST_REVIEW'
  if (orderQuery.isLoading) return <LoadingState label="Loading order detail…" />
  if (orderQuery.isError || !order) return <><PageIntro eyebrow="Order detail" title="Order not found" /><ErrorBox message={orderQuery.error ? apiError(orderQuery.error) : 'The requested order could not be found.'} /></>
  const payment = paymentQuery.data

  const cleanPhone = contactPhone(order.customerPhone)

  const openSection = (value: OrderSection) => {
    setSection(value)
    requestAnimationFrame(() => document.getElementById(`order-section-${value}`)?.focus())
  }
  const editShipment = () => {
    setEditPhone(order.customerPhone || '')
    setEditAddress([order.customerAddress, order.customerCity, order.customerState, order.customerPincode].filter(Boolean).join(', '))
    setShowEditDetails(true)
    openSection('shipment')
  }

  const copyAddress = () => {
    const fullAddr = [order.customerAddress, order.customerCity, `${order.customerState} ${order.customerPincode}`, order.customerCountry].filter(Boolean).join(', ')
    navigator.clipboard.writeText(fullAddr)
    toast.toast('success', 'Full customer delivery address copied to clipboard!')
  }

  const copyWaybill = (awb: string) => {
    navigator.clipboard.writeText(awb)
    toast.toast('success', `${order.shipment?.courier || 'Tracking'} AWB ${awb} copied!`)
  }

  const isPrepaid = isPrepaidOrder(order)
  const isCodConf = isCodConfirmed(order)
  const isConfirmedForDispatch = isApprovedForDispatch(order)
  const hasConfirmedTagPill = hasConfirmedTag(order.tags)
  const hasDispatchThisTagPill = hasDispatchThisTag(order.tags)
  // Prepaid orders carry no COD return risk, so an unscored prepaid order is Low, not Medium
  const rtoLevel = order.rtoRiskLevel || (order.paymentMethod !== 'COD' ? 'LOW' : 'MEDIUM')
  const isDispatchNeeded = classifyOrderTab(order) === 'dispatch'

  const isNdrOrRtoShipment = Boolean(
    order.hasNdrException ||
    ['FAILED_DELIVERY', 'RTO_INITIATED', 'RTO_DELIVERED'].includes(order.status) ||
    ['FAILED', 'RTO', 'RTO_DELIVERED'].includes(order.shipment?.status || '') ||
    (order.shipment?.trackingStatus && /fail|attempt|undeliver|rto|return/i.test(order.shipment.trackingStatus))
  )

  // Single order confirmation handler (Prepaid -> /confirm + #CONFIRMED; COD -> /confirm-cod + #CONFIRMED)
  const handleConfirmCod = async () => {
    if (!order) return
    setIsConfirmingCod(true)
    try {
      const res = isPrepaid ? await confirmOrder(order.id) : await confirmCodOrder(order.id)
      toast.toast('success', res.message || 'Order confirmed and ready for dispatch!')
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsConfirmingCod(false)
    }
  }

  // Cancel order handler
  const handleConfirmCancel = async () => {
    if (!order) return
    setIsCancelling(true)
    try {
      const res = await cancelOrder(order.id, cancelReason)
      toast.toast(res.warning ? 'error' : 'success', res.warning || res.message || `Order ${order.shopifyOrderName} cancelled.`)
      setShowCancelModal(false)
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsCancelling(false)
    }
  }

  // Delete order handler
  const handleConfirmDelete = async () => {
    if (!order) return
    setIsDeleting(true)
    try {
      const res = await deleteOrder(order.id)
      toast.toast('success', res.message || `Order ${order.shopifyOrderName} deleted.`)
      setShowDeleteModal(false)
      navigate('/orders')
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsDeleting(false)
    }
  }

  // Removed inline NDR handler — handled by shared NdrResolutionModal

  // RTO Auto-Refund (Prepaid via Shopify to Easebuzz/PhonePe) or Restock (COD) Handler
  const handleProcessRtoRefund = async () => {
    if (!order) return
    if (order.paymentMethod === 'COD') {
      setIsRefundingRto(true)
      try {
        const res = await processRtoRefund(order.id)
        toast.toast('success', res.message || 'COD Order marked RTO Delivered & Restocked.')
        await queryClient.invalidateQueries({ queryKey: ['order', id] })
        await queryClient.invalidateQueries({ queryKey: ['orders'] })
      } catch (err: any) {
        toast.toast('error', apiError(err))
      } finally {
        setIsRefundingRto(false)
      }
      return
    }

    const confirmed = window.confirm(
      `Issue automated full refund of ₹${order.totalAmount} for ${order.shopifyOrderName}? Funds will route back through ${order.paymentProvider || order.paymentGateway || 'Easebuzz / PhonePe'}.`
    )
    if (!confirmed) return

    setIsRefundingRto(true)
    try {
      const res = await processRtoRefund(order.id)
      toast.toast('success', res.message || 'Auto-refund processed successfully!')
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsRefundingRto(false)
    }
  }

  // KwikEngage WhatsApp Trigger Handler
  const handleSendWhatsApp = async () => {
    if (!order) return
    setIsSendingWhatsApp(true)
    try {
      await sendOrderWhatsAppTrigger(order.id, {
        trigger: whatsAppTrigger,
        customText: whatsAppCustomText,
      })
      toast.toast('success', `WhatsApp notification sent to ${order.customerPhone} via KwikEngage!`)
      setShowWhatsAppModal(false)
      setWhatsAppCustomText('')
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSendingWhatsApp(false)
    }
  }

  // Carrier partner discovery and dispatch
  const handleOpenCarrierModal = async () => {
    if (!order?.id) return
    setShowCarrierModal(true)
    setLoadingShippingOptions(true)
    try {
      const res = await getOrderShippingOptions(order.id)
      let opts = res.options || []
      if (!opts.length) {
        opts = []
        if (res.delhivery) {
          opts.push({
            courier: 'Delhivery',
            carrierName: `Delhivery (${res.delhivery.shippingMode || 'Surface'})`,
            serviceable: res.delhivery.serviceable,
            rate: res.delhivery.estimatedCost || 0,
            estimatedDays: 4,
            description: res.delhivery.remark || 'Delhivery direct surface',
            isRecommended: res.recommendedCarrier === 'Delhivery',
          })
        }
        if (res.velocity?.rates?.length) {
          for (const r of res.velocity.rates) {
            opts.push({
              courier: 'Velocity',
              carrierId: r.carrierId,
              carrierName: `Velocity (${r.carrierName})`,
              serviceable: res.velocity.serviceable,
              rate: r.totalCharge || 0,
              freightCharge: r.freightCharge,
              codCharge: r.codCharge,
              estimatedDays: r.expectedDeliveryDays,
              description: r.zone ? `Zone: ${r.zone}` : 'Velocity Aggregator Partner',
              isRecommended: res.recommendedCarrier === 'Velocity',
            })
          }
        } else if (res.velocity) {
          opts.push({
            courier: 'Velocity',
            carrierName: 'Velocity (Best Available Partner)',
            serviceable: res.velocity.serviceable,
            rate: 0,
            description: res.velocity.remark || 'Velocity aggregator routing',
            isRecommended: res.recommendedCarrier === 'Velocity',
          })
        }
      }
      const normalized = opts.map((o: any) => ({
        ...o,
        carrierName: o.carrierName || o.courier,
      }))
      setShippingOptions(normalized)
      const recommendedIdx = normalized.findIndex((o: any) => o.isRecommended && o.serviceable)
      const firstServiceable = normalized.findIndex((o: any) => o.serviceable)
      setSelectedOptionIndex(recommendedIdx >= 0 ? recommendedIdx : (firstServiceable >= 0 ? firstServiceable : 0))
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setLoadingShippingOptions(false)
    }
  }

  const handleDispatchSelectedCarrier = () => {
    const selected = shippingOptions[selectedOptionIndex]
    if (!selected) return
    setShowCarrierModal(false)
    action.mutate({
      kind: 'dispatch',
      courier: selected.courier,
      velocityCarrierId: selected.carrierId,
    })
  }

  // EPOD viewer is used twice on this page (shipment actions + verified
  // banner); one shared loader keeps the empty/error toasts identical.
  const openEpod = async () => {
    if (!order) return
    try {
      const res = await api.get(`/api/orders/${order.id}/epod`)
      if (res.data?.epodUrl) {
        window.open(res.data.epodUrl, '_blank')
      } else {
        toast.toast('success', res.data?.message || 'EPOD is being generated by Delhivery')
      }
    } catch (err: any) {
      toast.toast('error', err.response?.data?.error || 'EPOD not available yet')
    }
  }

  // Live Delhivery Tracking sync handler
  const handleSyncTracking = async () => {
    if (!order) return
    setIsSyncingTracking(true)
    try {
      const res = await syncOrderTrackingLive(order.id)
      const scanCount = res.shipment?.trackingLogs?.length || res.tracking?.scans?.length || 0
      toast.toast('success', `Live tracking refreshed${scanCount ? ` · ${scanCount} scans recorded` : ''}!`)
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsSyncingTracking(false)
    }
  }

  // Direct Label download handler (saves file, does not open in new tab)
  const handleDownloadLabel = async () => {
    if (!order) return
    setIsDownloadingLabel(true)
    try {
      await downloadOrderLabelFile(order.id, order.shipment?.waybillNumber || order.shopifyOrderName)
      toast.toast('success', 'Shipping label downloaded.')
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsDownloadingLabel(false)
    }
  }

  // Force-refetch official carrier label (and regenerated AWB if changed) and archive in Firebase Storage
  const handleRefreshLabel = async () => {
    if (!order) return
    setIsRefreshingLabel(true)
    try {
      const res = await refreshOrderLabel(order.id)
      toast.toast(res.pdfReady ? 'success' : 'error', res.message || 'Shipping label synced.')
      await queryClient.invalidateQueries({ queryKey: ['order', id] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsRefreshingLabel(false)
    }
  }

  // Direct Combined Label + Invoice download handler (strictly alternating: Label then Invoice, saves file)
  const handleDownloadLabelAndInvoice = async () => {
    if (!order) return
    setIsDownloadingLabelAndInvoice(true)
    try {
      await downloadSingleLabelAndInvoiceFile(order.id, order.shipment?.waybillNumber || order.shopifyOrderName)
      toast.toast('success', 'Combined Shipping Label + Invoice downloaded directly.')
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsDownloadingLabelAndInvoice(false)
    }
  }

  // Direct GST Tax Invoice download handler (saves file, does not open in new tab)
  const handleDownloadInvoice = async () => {
    if (!order) return
    setIsDownloadingInvoice(true)
    try {
      await downloadSingleInvoiceFile(order.id, order.shopifyOrderName)
      toast.toast('success', `Downloaded GST Invoice for ${order.shopifyOrderName}`)
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsDownloadingInvoice(false)
    }
  }

  // Direct Order Pack (ZIP) download handler (contains Picklist + Collated Label & Invoice + Folders + Manifest)
  const handleDownloadOrderPack = async () => {
    if (!order) return
    setIsDownloadingPack(true)
    try {
      await downloadBulkPackZip([order.id])
      toast.toast('success', `Downloaded complete order pack (ZIP) for ${order.shopifyOrderName}!`)
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsDownloadingPack(false)
    }
  }

  // Fetch external fulfillment (Shopify OMS Guru / Delhivery ONE panel manifest)
  const handleFetchExternalFulfillment = async () => {
    if (!order) return
    setIsFetchingExternalAwb(true)
    try {
      const res = await syncExternalOrderFulfillment(order.id)
      if (res.found && res.waybillNumber) {
        toast.toast('success', `Found tracking ID: ${res.waybillNumber} (${res.courier || 'Delhivery'})! Synced to Shopify.`)
        await queryClient.invalidateQueries({ queryKey: ['order', id] })
        await queryClient.invalidateQueries({ queryKey: ['orders'] })
      } else {
        toast.toast('error', res.message || 'No external fulfillment found for this order on Shopify or Delhivery ONE.')
      }
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setIsFetchingExternalAwb(false)
    }
  }

  const paid =
    order.financialStatus === 'paid' ||
    (!order.financialStatus && Boolean(order.paymentVerified))
  const paymentPill =
    order.paymentMethod === 'EXCHANGE'
      ? { label: 'Exchange (₹0)', tone: 'shopify-pill-neutral' }
      : order.financialStatus === 'refunded'
      ? { label: 'Refunded', tone: 'shopify-pill-neutral' }
      : order.financialStatus === 'partially_refunded'
        ? { label: 'Partially refunded', tone: 'shopify-pill-pending' }
        : order.financialStatus === 'partially_paid'
          ? { label: 'Partially paid', tone: 'shopify-pill-pending' }
        : paid
          ? { label: 'Paid', tone: 'shopify-pill-neutral' }
          : { label: order.paymentMethod === 'COD' ? 'Payment pending' : 'Unpaid', tone: 'shopify-pill-pending' }
  const hasWaybill = Boolean(order.shipment?.waybillNumber && order.shipment.status !== 'CANCELLED')
  const fulfillmentPill = (() => {
    if (order.status === 'CANCELLED') return { label: 'Cancelled', tone: 'shopify-pill-alert' }
    if (order.status === 'DELIVERED') return { label: 'Delivered', tone: 'shopify-pill-paid' }
    if (order.status.startsWith('RETURN') || order.status === 'REFUNDED') return { label: labelize(order.status), tone: 'shopify-pill-progress' }
    if (order.status.startsWith('RTO') || order.status === 'FAILED_DELIVERY') return { label: labelize(order.status), tone: 'shopify-pill-alert' }
    if (hasWaybill || order.fulfillmentStatus === 'fulfilled' || ['DISPATCHED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'].includes(order.status)) {
      return { label: 'Fulfilled', tone: 'shopify-pill-progress' }
    }
    return { label: 'Unfulfilled', tone: 'shopify-pill-pending' }
  })()
  // Active return detection for reverse transit trail
  const returnTagMatch = (order.tags || '').match(/Return[-_]?AWB:?\s*([A-Za-z0-9]+)/i)
  const tagReturnAwb = returnTagMatch ? returnTagMatch[1] : null
  const activeReturnRecord = (order.returns || []).find((r: any) => !['CANCELLED'].includes(r.returnStatus))
  const returnAwb = activeReturnRecord?.returnWaybillNumber || tagReturnAwb || null
  const isReturnOrder = Boolean(
    returnAwb ||
    order.status?.toUpperCase().includes('RETURN') ||
    (order.tags || '').toLowerCase().includes('return')
  )

  // The Orders tab this order sits in, e.g. "Ready to Dispatch" or "Payment Received".
  const stageTab = ORDER_TABS.find((tab) => tab.key === classifyOrderTab(order))
  const parentTag = (order.tags || '').split(',').find((t) => t.trim().startsWith('Parent:'))?.replace('Parent:', '').trim() || null
  const isCodOrder = order.paymentMethod === 'COD' || /cash/i.test(order.paymentGateway || '')
  const isRefundedOrder = order.financialStatus === 'refunded' || order.status === 'REFUNDED'
  const canRefund = !isRefundedOrder && order.status !== 'CANCELLED'
  const itemCount = (order.items || []).reduce((sum, item) => sum + item.quantity, 0)
  const openMore = () => {
    if (moreOpen) {
      setMoreOpen(false)
      return
    }
    const rect = moreButtonRef.current?.getBoundingClientRect()
    if (!rect) return
    setMorePos({ top: rect.bottom + 6, left: Math.max(8, rect.right - 248) })
    setMoreOpen(true)
    requestAnimationFrame(() => moreRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true }))
  }
  const closeMore = () => setMoreOpen(false)

  const orderTab = classifyOrderTab(order)
  const isRtoOrReturn =
    ['RTO_INITIATED', 'RTO_DELIVERED'].includes(order.status) ||
    order.shipment?.status === 'RTO' ||
    orderTab === 'return'
  const lifecycleSteps = [
    'Order placed',
    'Ready to dispatch',
    'In transit',
    isRtoOrReturn ? 'Returned / RTO' : 'Delivered',
  ]
  const lifecycleStage =
    order.status === 'DELIVERED' ||
    order.status === 'RTO_DELIVERED' ||
    order.shipment?.status === 'DELIVERED' ||
    orderTab === 'closed'
      ? 3
      : isRtoOrReturn ||
          ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'SHIPPED'].includes(order.status) ||
          ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'PICKED_UP'].includes(order.shipment?.status || '')
        ? 2
        : isDispatchNeeded || order.status === 'DISPATCH_PENDING' || order.status === 'DISPATCHED' || Boolean(hasWaybill)
          ? 1
          : 0
  const tabIcons: Record<OrderSection, 'box' | 'truck' | 'creditCard' | 'return' | 'tag' | 'video'> = {
    overview: 'box',
    shipment: 'truck',
    payments: 'creditCard',
    returns: 'return',
    details: 'tag',
    'packing-video': 'video',
  }

  return <div className="shopify-order-page order-workspace">
    <div className="order-hero-card">
    <div className="shopify-order-top">
      <button type="button" className="shopify-back" onClick={() => navigate('/orders')}>
        <Icon name="arrow" size={16} />
        Orders
      </button>
      <div className="shopify-order-actions">
        <button type="button" className="shopify-btn" aria-label="Open GraphQL API Explorer" title="Open GraphQL API Explorer" onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: "'", ctrlKey: true }))}>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px' }}>&lt;/&gt;</span>
        </button>
        <button type="button" className="shopify-btn" disabled={refreshShopify.isPending} onClick={() => refreshShopify.mutate()}>
          <Icon name="refresh" size={14} />
          {refreshShopify.isPending ? 'Refreshing…' : 'Refresh from Shopify'}
        </button>
        {canRefund && (
          <button
            type="button"
            className="shopify-btn"
            disabled={refundMutation.isPending}
            onClick={() => refundMutation.mutate()}
          >
            {refundMutation.isPending ? 'Refunding…' : 'Refund'}
          </button>
        )}
        <div className="shopify-more" ref={moreRef}>
          <button type="button" className="shopify-btn" ref={moreButtonRef} aria-expanded={moreOpen} onClick={openMore}>
            More actions
            <Icon name="chevron" size={14} />
          </button>
          {moreOpen && morePos && (
            <div className="shopify-more-menu" role="menu" aria-label="Order actions" style={{ top: morePos.top, left: morePos.left }} onKeyDown={(event) => {
              const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'))
              const index = controls.indexOf(document.activeElement as HTMLElement)
              if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault()
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? controls.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + controls.length) % controls.length
                controls[next]?.focus()
              }
            }}>
              <div className="shopify-more-label">Documents</div>
              <button type="button" role="menuitem" disabled={!hasWaybill || isDownloadingLabel} onClick={() => { closeMore(); handleDownloadLabel() }}>Download label</button>
              <button type="button" role="menuitem" disabled={!hasWaybill} onClick={() => { closeMore(); openPrintableOrderLabel(order.id) }}>Print label</button>
              <button type="button" role="menuitem" disabled={!hasWaybill || isRefreshingLabel} onClick={() => { closeMore(); handleRefreshLabel() }}>
                {isRefreshingLabel ? 'Refetching label…' : 'Refetch label from carrier'}
              </button>
              <button type="button" role="menuitem" disabled={!hasWaybill || isDownloadingLabelAndInvoice} onClick={() => { closeMore(); handleDownloadLabelAndInvoice() }}>Download label + invoice</button>
              <button type="button" role="menuitem" disabled={!hasWaybill} onClick={() => { closeMore(); openPrintableOrderLabelAndInvoice(order.id) }}>Print label + invoice</button>
              <button type="button" role="menuitem" onClick={() => { closeMore(); openPrintableOrderInvoice(order.id) }}>GST tax invoice</button>
              <button type="button" role="menuitem" disabled={isDownloadingInvoice} onClick={() => { closeMore(); handleDownloadInvoice() }}>Download invoice</button>
              <button type="button" role="menuitem" disabled={isDownloadingPack} onClick={() => { closeMore(); handleDownloadOrderPack() }}>Order pack (ZIP)</button>
              {hasWaybill && order.shipment?.courier?.toLowerCase() === 'delhivery' && (
                <button type="button" role="menuitem" onClick={() => { closeMore(); action.mutate('label') }}>Delhivery packing slip</button>
              )}
              <div className="shopify-more-label">Customer</div>
              <button type="button" role="menuitem" onClick={() => { closeMore(); setShowWhatsAppModal(true) }}>WhatsApp alert</button>
              <button type="button" role="menuitem" onClick={() => { closeMore(); navigate(`/communications?orderId=${order.id}`) }}>Email customer</button>
              {hasWaybill && (
                <a role="menuitem" href={carrierTrackingUrl(order.shipment?.courier, order.shipment!.waybillNumber!)} target="_blank" rel="noreferrer" onClick={closeMore}>Track shipment</a>
              )}
              <div className="shopify-more-label">Order</div>
              {!isConfirmedForDispatch && !isHighRtoCancel(order) && !hasWaybill && ['NEW', 'DISPATCH_PENDING'].includes(order.status) && (
                <button type="button" role="menuitem" disabled={isConfirmingCod} onClick={() => { closeMore(); handleConfirmCod() }}>
                  {isPrepaid ? 'Confirm order (#CONFIRMED)' : 'Confirm COD'}
                </button>
              )}
              {hasCustomerDelivery(order) && !(order.returns || []).some((r) => !['REFUNDED', 'CANCELLED'].includes(r.returnStatus)) && (
                <button type="button" role="menuitem" onClick={() => { closeMore(); setShowExchangeModal(true) }}>Exchange order</button>
              )}
              <button type="button" role="menuitem" onClick={() => { closeMore(); setSwitchCourierName(order.shipment?.courier || 'Velocity'); setSwitchWaybill(order.shipment?.waybillNumber || ''); setShowSwitchCourierModal(true) }}>Switch courier partner</button>
              {order.supportFlag === 'MANIFEST_REVIEW' && (
                <button type="button" role="menuitem" disabled={clearManifestReview.isPending} onClick={() => { closeMore(); clearManifestReview.mutate() }}>Clear manifest review</button>
              )}
              {!hasWaybill && (
                <button type="button" role="menuitem" disabled={isFetchingExternalAwb} onClick={() => { closeMore(); handleFetchExternalFulfillment() }}>Fetch Delhivery AWB</button>
              )}
              {hasWaybill && !['DELIVERED', 'RTO_DELIVERED', 'CANCELLED'].includes(order.shipment?.status || '') && (
                <button type="button" role="menuitem" onClick={() => { closeMore(); editShipment() }}>Edit phone / address</button>
              )}
              {order.status === 'DELIVERED' && (
                <button type="button" role="menuitem" onClick={() => { closeMore(); openSection('returns') }}>Create reverse pickup</button>
              )}
              {isActiveNdrOrder(order) && (
                <button type="button" role="menuitem" onClick={() => { closeMore(); setShowNdrModal(true) }}>Resolve NDR</button>
              )}
              {order.status === 'RTO_DELIVERED' && order.paymentMethod !== 'COD' && order.financialStatus !== 'refunded' && (
                <button type="button" role="menuitem" disabled={isRefundingRto} onClick={() => { closeMore(); handleProcessRtoRefund() }}>Process RTO refund</button>
              )}
              {order.hasUrgentSupport && (
                <button type="button" role="menuitem" onClick={() => { closeMore(); navigate(`/support?search=${order.shopifyOrderName}`) }}>Open support ticket</button>
              )}
              {order.status !== 'CANCELLED' ? (
                <button type="button" role="menuitem" className="is-danger" onClick={() => { closeMore(); setShowCancelModal(true) }}>Cancel order</button>
              ) : (
                <button type="button" role="menuitem" className="is-danger" onClick={() => { closeMore(); setShowDeleteModal(true) }}>Delete order</button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>

    <div className="order-hero-main">
      <div className="order-hero-identity">
        <div className="shopify-order-title">
          <h1>{order.shopifyOrderName}</h1>
          <button
            type="button"
            className="order-copy-chip"
            title="Copy order name"
            aria-label="Copy order name"
            onClick={() => {
              navigator.clipboard.writeText(order.shopifyOrderName)
              toast.toast('success', `Order name ${order.shopifyOrderName} copied!`)
            }}
          >
            <Icon name="copy" size={13} />
          </button>
          <span className="shopify-pill-cluster">
            <span className={`shopify-pill ${paymentPill.tone}`}>{paymentPill.label}</span>
            <span className={`shopify-pill ${fulfillmentPill.tone}`}>{fulfillmentPill.label}</span>
            {hasConfirmedTagPill && (
              <span className="shopify-pill shopify-pill-paid" title="Manually confirmed (#CONFIRMED tag on Shopify)">#CONFIRMED</span>
            )}
            {hasDispatchThisTagPill && isDispatchNeeded && (
              <span className="shopify-pill shopify-pill-progress" title="Queued for dispatch (#DISPATCH_THIS tag on Shopify)">#DISPATCH_THIS</span>
            )}
            <span className="shopify-order-stage" title={stageTab?.hint}>{stageTab?.label || labelize(order.status)}</span>
            {(order.tags?.includes('EXCHANGE_FORWARD') || order.shopifyOrderName.includes('-EX-FWD')) && (
              <span className="shopify-pill shopify-pill-progress">
                Exchange replacement
              </span>
            )}
            {order.hasUrgentSupport && (
              <button type="button" className="shopify-pill shopify-pill-alert" onClick={() => navigate(`/support?search=${order.shopifyOrderName}`)}>
                Support
              </button>
            )}
          </span>
        </div>
        <div className="shopify-order-meta">
          <span>{formatDate(order.shopifyCreatedAt || order.createdAt)}</span>
          {parentTag && (
            <>
              <span className="meta-sep" aria-hidden="true">·</span>
              <span>
                Parent order: <Link to={`/orders?search=${encodeURIComponent(parentTag)}`} style={{ color: 'var(--tone-purple-fg)', fontWeight: 600 }}>{parentTag}</Link>
              </span>
            </>
          )}
          <span className="meta-sep" aria-hidden="true">·</span>
          <span>via {order.salesChannel || 'Online Store'}</span>
          {order.customerCity ? (
            <>
              <span className="meta-sep" aria-hidden="true">·</span>
              <span>{order.customerCity}, {order.customerState}</span>
            </>
          ) : ''}
        </div>
      </div>
      <div className="order-hero-total">
        <span className="order-hero-total-label">{order.paymentMethod === 'EXCHANGE' ? 'Replacement value' : `${order.paymentMethod || 'Order'} total`}</span>
        <strong className="order-hero-total-val">{formatMoney(order.totalAmount, order.currency)}</strong>
      </div>
    </div>

    <ol className="order-lifecycle-stepper" aria-label="Order progress">
      {lifecycleSteps.map((lbl, idx) => {
        const isCancelled = order.status === 'CANCELLED'
        const isDone = !isCancelled && idx < lifecycleStage
        const isCurrent = !isCancelled && idx === lifecycleStage
        const state = isCancelled ? 'is-muted' : isDone ? 'is-done' : isCurrent ? 'is-current' : 'is-upcoming'
        const stateText = isCancelled ? 'cancelled' : isDone ? 'completed' : isCurrent ? 'current' : 'upcoming'
        return (
          <li key={lbl} className={`order-step ${state}`} aria-current={isCurrent ? 'step' : undefined}>
            <span className="order-step-dot" aria-hidden="true">{isDone ? '✓' : idx + 1}</span>
            <span className="order-step-label">
              {lbl}
              <span className="sr-only"> ({stateText})</span>
            </span>
          </li>
        )
      })}
    </ol>
    </div>
    <OrderNextStep
      order={order}
      isPrepaid={isPrepaid}
      isCodConfirmed={isCodConf}
      isDispatchNeeded={isDispatchNeeded}
      canDispatch={Boolean(canDispatch)}
      dispatching={action.isPending && (action.variables === 'dispatch' || (typeof action.variables === 'object' && action.variables.kind === 'dispatch'))}
      confirmingCod={isConfirmingCod}
      refundingRto={isRefundingRto}
      onDispatch={() => action.mutate('dispatch')}
      onChooseCarrier={handleOpenCarrierModal}
      onConfirmCod={handleConfirmCod}
      onPrintLabel={() => openPrintableOrderLabel(order.id)}
      onResolveNdr={() => setShowNdrModal(true)}
      onRtoRefund={handleProcessRtoRefund}
      onClearManifestReview={() => clearManifestReview.mutate()}
      clearingManifestReview={clearManifestReview.isPending}
    />

    <div className="order-section-nav" role="tablist" aria-label="Order sections">
      {ORDER_SECTIONS.map((tab, index) => (
        <button type="button" role="tab" key={tab.key} id={`order-tab-${tab.key}`} aria-label={tab.label} aria-controls={`order-section-${tab.key}`}
          aria-selected={section === tab.key} tabIndex={section === tab.key ? 0 : -1}
          ref={(element) => { sectionRefs.current[index] = element }}
          onClick={() => setSection(tab.key)} onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? ORDER_SECTIONS.length - 1
              : (index + (event.key === 'ArrowRight' ? 1 : -1) + ORDER_SECTIONS.length) % ORDER_SECTIONS.length
            setSection(ORDER_SECTIONS[next].key)
            sectionRefs.current[next]?.focus()
          }}><Icon name={tabIcons[tab.key]} size={15} /><span>{tab.label}</span>
            {tab.key === 'overview' && itemCount ? <span className="order-tab-count">{itemCount}</span> : null}
            {tab.key === 'returns' && order.returns?.length ? <span className="order-tab-count">{order.returns.length}</span> : null}
            {tab.key === 'packing-video' && order.packingVideos?.length ? <span className="order-tab-count">{order.packingVideos.length}</span> : null}
          </button>
      ))}
    </div>
    <div className="detail-grid">
      <div className="detail-main">
        <section className="order-section" id="order-section-overview" role="tabpanel" aria-labelledby="order-tab-overview" tabIndex={-1} hidden={section !== 'overview'}>
        {(() => {
          const activeReturns = (order.returns || []).filter((r: any) => r.returnStatus !== 'CANCELLED')
          const hasReturnLevelRefund = activeReturns.some(
            (r: any) => r.refundStatus === 'PROCESSED' || r.returnStatus === 'REFUNDED'
          )
          const hasOrderRefund = Boolean(
            order.refundSummary?.isRefunded ||
            order.financialStatus === 'refunded' ||
            order.financialStatus === 'partially_refunded' ||
            order.status === 'REFUNDED' ||
            order.refundRrn ||
            order.refundArn
          )
          return (
            <>
              {activeReturns.length > 0 && (
                <OrderReturnRefundOverviewCard
                  order={order}
                  onOpenReturns={() => openSection('returns')}
                  onOpenPayments={() => openSection('payments')}
                />
              )}
              {hasOrderRefund && !hasReturnLevelRefund && (
                <RefundDetailsCard order={order} standalone />
              )}
            </>
          )
        })()}
        <Panel className="shopify-card" style={{ padding: 0 }}>
          <div className="shopify-card-head">
            <h2>Order items <span className="order-item-count">{itemCount}</span></h2>
            <span className={`shopify-pill ${fulfillmentPill.tone}`}>{fulfillmentPill.label}</span>
          </div>
          <div className="shopify-ship-line">
            {order.shipment?.courier || (hasWaybill ? 'Standard Shipping' : (order.shippingTitle || 'Shipping'))}
            {hasWaybill ? ` · AWB ${order.shipment?.waybillNumber}` : ' · Not yet fulfilled'}
          </div>
          <ItemsTable items={order.items ?? []} currency={order.currency} order={order} section="lines" />
        </Panel>
        <Panel className="shopify-card" style={{ padding: 0 }}>
          <div className="shopify-card-head">
            <h2>Payment summary</h2>
            <span className={`shopify-pill ${paymentPill.tone}`}>{paymentPill.label}</span>
          </div>
          <ItemsTable items={order.items ?? []} currency={order.currency} order={order} section="summary" />
        </Panel>
        {order.shipment?.waybillNumber && <Panel className="order-shipment-preview">
          <PanelHeading title="Shipment" action={<button type="button" className="order-text-action" onClick={() => openSection('shipment')}>Manage shipment <Icon name="arrow" size={14} /></button>} />
          <div className="order-preview-facts">
            <div><span>Tracking number</span><CopyableBadge text={order.shipment.waybillNumber} monospace /></div>
            <div><span>Carrier status</span><strong>{order.shipment.trackingStatus || labelize(order.shipment.status)}</strong></div>
            <div><span>Last location</span><strong>{order.shipment.trackingLocation || 'Awaiting carrier scan'}</strong></div>
          </div>
        </Panel>}
        <Panel className="order-activity-panel">
          <PanelHeading title="Recent carrier activity" />
          <OrderTrackingHistory logs={order.shipment?.trackingLogs} />
        </Panel>
        <OrderPaymentEvidence order={order} />
        <OrderActivityFeed orderId={order.id} currency={order.currency} />
        </section>


        <section className="order-section" id="order-section-payments" role="tabpanel" aria-labelledby="order-tab-payments" tabIndex={-1} hidden={section !== 'payments'}>
        <OrderMoneyCard
          order={order}
          onChanged={() => {
            queryClient.invalidateQueries({ queryKey: ['order', id] })
            queryClient.invalidateQueries({ queryKey: ['orders'] })
            queryClient.invalidateQueries({ queryKey: ['account-trail', order.id] })
            queryClient.invalidateQueries({ queryKey: ['order-activity', String(order.id)] })
          }}
        />
          <Panel>
            <PanelHeading
              eyebrow="Financials"
              title="Payment & Receipt"
              action={
                <span className={`payment-state ${payment?.paymentVerified ?? order.paymentVerified ? 'verified' : ''}`}>
                  <span />
                  {payment?.paymentVerified ?? order.paymentVerified ? 'Verified' : 'Unverified'}
                </span>
              }
            />
            {paymentQuery.isError ? (
              <ErrorBox compact message={apiError(paymentQuery.error)} />
            ) : (
              <div className="payment-detail">
                {/* ─── Aggregated / Gateway Partner Payment Card ─── */}
                {(() => {
                  const providerLower = (order.paymentProvider || '').toLowerCase()
                  const aggregatorLower = (order.paymentAggregator || '').toLowerCase()
                  const gatewayLower = (order.paymentGateway || '').toLowerCase()
                  const isPhonePe =
                    providerLower === 'phonepe' ||
                    aggregatorLower === 'phonepe' ||
                    gatewayLower.includes('phonepe')
                  const isGoKwik =
                    !isPhonePe &&
                    (aggregatorLower === 'gokwik' ||
                      gatewayLower.includes('kwik') ||
                      providerLower === 'easebuzz')
                  if (!isPhonePe && !isGoKwik && !order.paymentProvider) return null

                  const providerRefId = order.paymentProviderPaymentId || order.gatewayTransactionId
                  return (
                    <div className="payment-routing-box">
                      <div className="payment-routing-head">
                        <span>Payment routing & partner settlement</span>
                        <span className={`verified-badge ${order.paymentVerified ? 'verified' : 'unverified'}`}>
                          {order.paymentVerified ? 'Captured & verified' : 'Verification pending'}
                        </span>
                      </div>

                      <div className="payment-routing-flow">
                        {isPhonePe ? (
                          <div className="payment-routing-partner">
                            <BrandLogo brand="phonepe" variant="logo" preferCdn={false} />
                            <div>
                              <strong>PhonePe Payment Gateway</strong>
                              <span className="is-success">
                                Direct acquiring gateway{order.paymentInstrument ? ` · ${order.paymentInstrument}` : ''} · 1.85% MDR + 18% IGST
                              </span>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="payment-routing-partner">
                              <BrandLogo brand="gokwik" variant="symbol" preferCdn={false} />
                              <div>
                                <strong>GoKwik Checkout</strong>
                                <span>Order &amp; 1-click aggregator</span>
                              </div>
                            </div>
                            <Icon name="arrow" size={14} />
                            <div className="payment-routing-partner">
                              <BrandLogo brand={order.paymentProvider || 'easebuzz'} variant="logo" preferCdn={false} />
                              <div>
                                <strong>{order.paymentProvider || 'Easebuzz'}</strong>
                                <span className="is-success">Acquiring payment partner</span>
                              </div>
                            </div>
                          </>
                        )}
                      </div>

                      <dl className="payment-routing-facts">
                        {providerRefId && (
                          <div>
                            <dt>{isPhonePe ? 'Merchant reference ID' : 'Easebuzz payment ID'}</dt>
                            <dd>
                              <CopyableBadge text={providerRefId} monospace />
                            </dd>
                          </div>
                        )}
                        {order.gokwikPaymentId && (
                          <div>
                            <dt>GoKwik payment ID</dt>
                            <dd>
                              <CopyableBadge text={order.gokwikPaymentId} monospace />
                            </dd>
                          </div>
                        )}
                        {order.paymentReference && (
                          <div>
                            <dt>{isPhonePe ? 'PhonePe reference ID' : 'Customer checkout reference'}</dt>
                            <dd>
                              <CopyableBadge text={order.paymentReference} monospace />
                            </dd>
                          </div>
                        )}
                        {isPhonePe && order.paymentReceivedUtr && (
                          <div>
                            <dt>Bank settlement UTR</dt>
                            <dd>
                              <CopyableBadge text={order.paymentReceivedUtr} monospace />
                            </dd>
                          </div>
                        )}
                        {order.paymentAuthorizationKey && (
                          <div>
                            <dt>{isPhonePe ? 'PhonePe order ID' : 'Authorization key'}</dt>
                            <dd>
                              <CopyableBadge text={order.paymentAuthorizationKey} monospace />
                            </dd>
                          </div>
                        )}
                      </dl>
                    </div>
                  )
                })()}

                {/* Concise non-redundant receipt metadata strip */}
                {(() => {
                  const pLower = (order.paymentProvider || '').toLowerCase()
                  const aLower = (order.paymentAggregator || '').toLowerCase()
                  const gLower = (order.paymentGateway || '').toLowerCase()
                  const hasRoutingCard = Boolean(
                    pLower === 'phonepe' ||
                    aLower === 'phonepe' ||
                    gLower.includes('phonepe') ||
                    aLower === 'gokwik' ||
                    gLower.includes('kwik') ||
                    pLower === 'easebuzz' ||
                    order.paymentProvider
                  )
                  const txnVal = payment?.gatewayTransactionId ?? order.gatewayTransactionId
                  return (
                    <dl className="payment-meta-grid">
                      <div>
                        <dt>Order total</dt>
                        <dd><strong>{formatMoney(payment?.totalAmount ?? order.totalAmount, payment?.currency ?? order.currency)}</strong></dd>
                      </div>
                      <div>
                        <dt>Method</dt>
                        <dd>{payment?.paymentMethod ?? order.paymentMethod ?? '—'}</dd>
                      </div>
                      <div>
                        <dt>Financial status</dt>
                        <dd>{labelize(payment?.financialStatus ?? order.financialStatus)}</dd>
                      </div>
                      <div>
                        <dt>Channel</dt>
                        <dd>{order.salesChannel || 'Online Store'}</dd>
                      </div>
                      <div>
                        <dt>Verified at</dt>
                        <dd>{formatDate(payment?.paymentVerifiedAt ?? order.paymentVerifiedAt)}</dd>
                      </div>
                      {!hasRoutingCard && (
                        <div>
                          <dt>Gateway</dt>
                          <dd>{payment?.paymentGateway ?? order.paymentGateway ?? '—'}</dd>
                        </div>
                      )}
                      {!hasRoutingCard && txnVal && (
                        <div>
                          <dt>Transaction ID</dt>
                          <dd><CopyableBadge text={txnVal} monospace /></dd>
                        </div>
                      )}
                    </dl>
                  )
                })()}

                {!order.paymentVerified && (
                  <Button
                    className="button-primary full-button"
                    loading={action.isPending && action.variables === 'verify'}
                    onClick={() => action.mutate('verify')}
                  >
                    <Icon name="shield" size={16} />
                    Verify payment
                  </Button>
                )}

                {/* Direct Shopify Refund Option */}
                {canRefund && (
                  <div style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px dashed var(--line)', display: 'flex', flexDirection: 'column', gap: '7px' }}>
                    <Button
                      className="button-secondary full-button"
                      style={{ borderColor: 'var(--tone-danger-border)', color: 'var(--tone-danger-fg)', background: 'var(--tone-danger-bg)' }}
                      loading={refundMutation.isPending}
                      onClick={() => refundMutation.mutate()}
                    >
                      <Icon name="rupee" size={15} />
                      Issue Shopify Refund ({formatMoney(order.totalAmount, order.currency)})
                    </Button>
                    <span style={{ fontSize: '12px', color: 'var(--muted)', textAlign: 'center' }}>
                      {(() => {
                        const agg = order.paymentAggregator?.trim()
                        const prov = order.paymentProvider?.trim()
                        const via = agg && prov && agg.toLowerCase() !== prov.toLowerCase()
                          ? `${agg} / ${prov}`
                          : prov || agg || 'GoKwik'
                        return `Processes refund directly via Shopify API. Shopify automatically routes the refund back through ${via} to the customer.`
                      })()}
                    </span>
                  </div>
                )}
                {isCodOrder && !isRefundedOrder && (
                  <div style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px dashed var(--line)', display: 'flex', flexDirection: 'column', gap: '7px' }}>
                    <div style={{ background: 'var(--tone-warning-bg)', border: '1px solid var(--tone-warning-border)', borderRadius: 'var(--radius-sm)', padding: '10px 12px', fontSize: '12px', color: 'var(--tone-warning-fg)' }}>
                      <strong>COD Order:</strong> Refunds cannot be processed via Shopify online gateway. Send money manually via UPI/Bank transfer and log it in the Financial Audit panel below with payment proof (UTR / screenshot).
                    </div>
                  </div>
                )}
                {isRefundedOrder && (
                  <div style={{ marginTop: '14px', paddingTop: '14px', borderTop: '1px dashed var(--line)' }}>
                    <RefundDetailsCard
                      order={order}
                      returnRecord={
                        order.returns?.find((r) => r.refundStatus === 'PROCESSED' || r.returnStatus === 'REFUNDED') ||
                        null
                      }
                    />
                  </div>
                )}
              </div>
            )}
          </Panel>
        <AccountTrailPanel orderId={order.id} returns={order.returns ?? []} defaultAmount={order.totalAmount} currency={order.currency} isRefunded={isRefundedOrder} />
        </section>

        {/* ─── Live Delhivery Tracking & Parcel Journey ───────────────────────── */}
        <section className="order-section" id="order-section-shipment" role="tabpanel" aria-labelledby="order-tab-shipment" tabIndex={-1} hidden={section !== 'shipment'}>
        <Panel id="shipment-panel">
          <PanelHeading
            title={
              isVelocityCourier(order.shipment?.courier, order.shipment?.waybillNumber) ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <BrandLogo brand="velocity" variant="logo" preferCdn={false} style={{ height: '14px', objectFit: 'contain' }} />
                  <span>Velocity Aggregator Logistics</span>
                </span>
              ) : order.shipment?.courier ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <BrandLogo brand={order.shipment.courier} variant="logo" preferCdn={false} style={{ height: '14px', objectFit: 'contain' }} />
                  <span>{order.shipment.courier.toLowerCase().includes('delhivery') ? 'Shipment details' : `${order.shipment.courier} Shipment Tracking`}</span>
                </span>
              ) : (
                `${order.shipment?.courier || 'Carrier'} Shipment Tracking`
              )
            }
            action={
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                {order.shipment?.waybillNumber ? (
                  <Button
                    className="button-secondary button-small"
                    onClick={handleSyncTracking}
                    disabled={isSyncingTracking}
                    loading={isSyncingTracking}
                    title={isVelocityCourier(order.shipment?.courier, order.shipment?.waybillNumber) ? "Poll Velocity Aggregator in real-time for live tracking, freight debits & COD remittance" : "Poll Delhivery API in real-time for latest parcel tracking events"}
                    style={{ height: '28px', fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                  >
                    <Icon name="refresh" size={12} />
                    <span>{isSyncingTracking ? 'Syncing Tracking…' : isVelocityCourier(order.shipment?.courier, order.shipment?.waybillNumber) ? 'Sync Velocity Details' : 'Refresh Live Tracking'}</span>
                  </Button>
                ) : (
                  <Button
                    className="button-secondary button-small"
                    onClick={handleFetchExternalFulfillment}
                    disabled={isFetchingExternalAwb}
                    loading={isFetchingExternalAwb}
                    title="Check if order was manifested in Delhivery ONE panel or fulfilled in OMS Guru and retrieve AWB"
                    style={{ height: '28px', fontSize: '12px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                  >
                    <Icon name="zap" size={12} />
                    <span>{isFetchingExternalAwb ? 'Checking…' : 'Get External AWB'}</span>
                  </Button>
                )}
                {order.shipment?.status && <StatusBadge status={order.shipment.status} />}
              </div>
            }
          />

          {order.shipment ? (
            <>
              {/* 21st.dev Design Pro: Summary Telemetry Metric Cards */}
              <div className="order-shipment-facts">
                <StatCard
                  title={isReturnOrder && returnAwb ? 'Return Courier AWB' : `${order.shipment.courier || 'Carrier'} AWB`}
                  value={
                    isReturnOrder && returnAwb ? (
                      <CopyableBadge text={returnAwb} monospace={true} />
                    ) : order.shipment.waybillNumber ? (
                      <CopyableBadge text={order.shipment.waybillNumber} monospace={true} />
                    ) : (
                      <span style={{ fontSize: '13px', color: 'var(--muted-light)' }}>Not assigned</span>
                    )
                  }
                  icon={isReturnOrder ? 'refresh' : 'tag'}
                  accentColor={isReturnOrder ? '#7c3aed' : '#2563eb'}
                  subtext={
                    isReturnOrder && returnAwb && order.shipment.waybillNumber
                      ? `Forward AWB: ${order.shipment.waybillNumber} (Delivered)`
                      : (order.shipment.courier || 'Delhivery Express')
                  }
                />

                <StatCard
                  title={isReturnOrder ? 'Reverse Tracking Status' : 'Tracking Status'}
                  value={
                    <span style={{ fontSize: '14px', fontWeight: 700, color: 'var(--ink)' }}>
                      {isReturnOrder
                        ? (order.shipment.trackingStatus ?? labelize(order.status))
                        : (order.shipment.trackingStatus ?? (order.shipment?.status || order.status ? labelize(order.shipment?.status ?? order.status) : 'Awaiting carrier scan'))}
                    </span>
                  }
                  icon="truck"
                  accentColor={isNdrOrRtoShipment ? '#dc2626' : isReturnOrder ? '#7c3aed' : '#059669'}
                  subtext={order.shipment.trackingStatus && order.shipment.status ? `Status: ${labelize(order.shipment.status)}` : undefined}
                />

                <StatCard
                  title="Current Location"
                  value={<span>{order.shipment.trackingLocation ?? 'Awaiting carrier scan'}</span>}
                  icon="pin"
                  accentColor="#0284c7"
                  subtext={order.customerCity ? `Destination: ${order.customerCity}` : 'In Transit'}
                />

                {order.shipment.paymentMode === 'COD' && (
                  <StatCard
                    title="COD Ledger"
                    value={<span style={{ fontSize: '16px', fontWeight: 800, color: 'var(--tone-warning-fg)' }}>{formatMoney(order.shipment.codAmount, order.currency)}</span>}
                    icon="creditCard"
                    accentColor="#d97706"
                    subtext={
                      order.shipment.codRemitted
                        ? `Remitted by ${order.shipment.courier || 'Carrier'}${order.shipment.codRemittanceRef ? ` · Ref: ${order.shipment.codRemittanceRef}` : ''}`
                        : order.shipment.codCollected
                        ? 'Collected · Pending remittance'
                        : 'Cash pending delivery collection'
                    }
                  />
                )}

                <StatCard
                  title="Shipping Fee Ledger"
                  value={
                    <span
                      style={{
                        fontSize: '16px',
                        fontWeight: 800,
                        color:
                          order.shipment.shippingCostSource === 'ACTUAL'
                            ? (order.shipment.netBilledCost ?? 0) === 0
                              ? 'var(--tone-success-fg)'
                              : 'var(--ink)'
                            : 'var(--muted)',
                      }}
                    >
                      {formatMoney(
                        order.shipment.shippingCostSource === 'ACTUAL'
                          ? (order.shipment.netBilledCost ?? order.shipment.forwardCharge ?? 0)
                          : (order.shipment.forwardCharge ?? 0),
                        order.currency
                      )}
                    </span>
                  }
                  icon="rupee"
                  accentColor={
                    order.shipment.shippingCostSource === 'ACTUAL'
                      ? (order.shipment.netBilledCost ?? 0) === 0
                        ? '#10b981'
                        : '#2563eb'
                      : '#94a3b8'
                  }
                  subtext={
                    order.shipment.shippingCostSource === 'ACTUAL'
                      ? order.shipment.billingStatus === 'REFUNDED' || (order.shipment.netBilledCost ?? 0) === 0
                        ? `Refunded: +${formatMoney(order.shipment.totalCredited ?? 0)} · Full freight refund`
                        : `Debited: ${formatMoney(order.shipment.totalDebited ?? 0)} · Wallet reconciled`
                      : 'Estimated rate card cost · Wallet report pending'
                  }
                />
              </div>

              {/* Shipping Logistics Actions (Document downloads available in More Actions menu) */}
              <div className="shipment-actions" style={{ marginTop: '14px', flexWrap: 'wrap', gap: '8px' }}>
                {isReturnOrder && returnAwb ? (
                  <a
                    className="button button-secondary"
                    href={carrierTrackingUrl(order.returns?.[0]?.carrier || (order.returns?.[0]?.isExchange ? 'Velocity' : order.shipment.courier) || 'Velocity', returnAwb)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`Open Return tracking on ${order.returns?.[0]?.carrier || 'Velocity'}`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', color: 'var(--tone-purple-fg)', borderColor: 'var(--tone-purple-border)', background: 'var(--tone-purple-bg)', fontWeight: 600 }}
                  >
                    <Icon name="refresh" size={15} />
                    <span>Track Return AWB ({returnAwb.slice(-6)})</span>
                  </a>
                ) : null}

                {order.shipment.waybillNumber && (
                  <a
                    className="button button-secondary"
                    href={carrierTrackingUrl(order.shipment.courier, order.shipment.waybillNumber)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`Open tracking page on ${order.shipment.courier || 'Delhivery'}`}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                  >
                    <Icon name="route" size={15} />
                    <span>Track on {order.shipment.courier || 'Delhivery'}</span>
                  </a>
                )}

                {hasCustomerDelivery(order) && !(order.returns || []).some((r) => !['REFUNDED', 'CANCELLED'].includes(r.returnStatus)) && (
                  <Button
                    className="button-secondary"
                    style={{ borderColor: 'var(--tone-purple-border)', color: 'var(--tone-purple-fg)', background: 'var(--tone-purple-bg)', fontWeight: 600 }}
                    onClick={() => setShowExchangeModal(true)}
                    title="Create size exchange request for this delivered order"
                  >
                    <Icon name="refresh" size={15} />
                    <span>Exchange Size</span>
                  </Button>
                )}

                <Button
                  className="button-secondary"
                  onClick={() => {
                    setSwitchCourierName(order.shipment?.courier || 'Velocity')
                    setSwitchWaybill(order.shipment?.waybillNumber || '')
                    setShowSwitchCourierModal(true)
                  }}
                  title="Switch courier partner or update tracking details"
                >
                  <Icon name="truck" size={15} />
                  <span>Switch courier partner</span>
                </Button>

                {!['DELIVERED', 'RTO_DELIVERED', 'CANCELLED'].includes(order.shipment.status) && (
                  <Button
                    className="button-danger-ghost"
                    disabled={!order.shipment.waybillNumber || action.isPending || order.shipment.status === 'CANCELLED'}
                    loading={action.isPending && action.variables === 'cancel'}
                    onClick={() => {
                      if (window.confirm(`Cancel this ${order.shipment?.courier || 'carrier'} shipment?`)) {
                        action.mutate('cancel')
                      }
                    }}
                  >
                    <Icon name="close" size={15} />
                    <span>Cancel shipment</span>
                  </Button>
                )}

                {(order.shipment.epodStoragePath || order.shipment.status === 'DELIVERED') && (
                  <Button
                    className="button-secondary"
                    onClick={openEpod}
                  >
                    <Icon name="check" size={15} />
                    <span>View EPOD</span>
                  </Button>
                )}

                {order.shipment.waybillNumber && !['DELIVERED', 'RTO_DELIVERED', 'CANCELLED'].includes(order.shipment.status) && (
                  <Button
                    className="button-secondary"
                    onClick={() => {
                      setEditPhone(order.customerPhone || '')
                      setEditAddress(
                        [order.customerAddress, order.customerCity, order.customerState, order.customerPincode]
                          .filter(Boolean)
                          .join(', ')
                      )
                      setShowEditDetails((v) => !v)
                    }}
                  >
                    <Icon name="tool" size={15} />
                    <span>{showEditDetails ? 'Hide correction' : 'Correct phone / address'}</span>
                  </Button>
                )}
              </div>

              {(order.shipment.epodStoragePath || order.shipment.epodReceivedBy) && (
                <div style={{ background: 'var(--tone-success-bg)', border: '1px solid var(--tone-success-border)', borderRadius: 'var(--radius-md)', padding: '10px 14px', marginTop: '12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px', color: 'var(--tone-success-fg)' }}>
                    <Icon name="check" size={16} />
                    <div>
                      <strong>Electronic Proof of Delivery (EPOD) Verified</strong>
                      <div style={{ fontSize: '12px', color: 'var(--tone-success-fg)', marginTop: '1px' }}>
                        {order.shipment.epodReceivedBy ? `Received by: ${order.shipment.epodReceivedBy}` : 'Signed & Delivered'}
                        {order.shipment.epodReceivedAt && ` • ${new Date(order.shipment.epodReceivedAt).toLocaleString('en-IN')}`}
                      </div>
                    </div>
                  </div>
                  <Button
                    className="button-small button-secondary"
                    onClick={openEpod}
                  >
                    Open EPOD Image
                  </Button>
                </div>
              )}

              {showEditDetails && order.shipment?.waybillNumber && (
                <div style={{ background: 'var(--line-subtle)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '12px', marginTop: '10px', display: 'grid', gap: '8px' }}>
                  <span style={{ fontSize: '12px', color: 'var(--muted)' }}>
                    {isVelocityCourier(order.shipment?.courier, order.shipment?.waybillNumber)
                      ? 'Pushes corrected details to Velocity Shipping Network (Edit Order API).'
                      : 'Pushes corrected details to Delhivery (Edit Order API — allowed while Manifested / In Transit / Pending).'}
                  </span>
                  <label className="form-field"><span className="field-label">Corrected phone</span><input
                    type="text"
                    placeholder="Corrected 10-digit phone"
                    value={editPhone}
                    onChange={(e) => setEditPhone(e.target.value)}
                    style={{ width: '100%' }}
                  /></label>
                  <label className="form-field"><span className="field-label">Corrected address</span><input
                    type="text"
                    placeholder="Corrected address with pincode"
                    value={editAddress}
                    onChange={(e) => setEditAddress(e.target.value)}
                    style={{ width: '100%' }}
                  /></label>
                  <div>
                    <Button
                      className="button-primary"
                      disabled={isSavingEdit || (!editPhone.trim() && !editAddress.trim())}
                      loading={isSavingEdit}
                      onClick={async () => {
                        setIsSavingEdit(true)
                        try {
                          await api.patch(`/api/delhivery/shipment/${encodeURIComponent(order.shipment?.waybillNumber || '')}`, {
                            ...(editPhone.trim() ? { phone: [editPhone.trim()] } : {}),
                            ...(editAddress.trim() ? { address: editAddress.trim() } : {}),
                          })
                          toast.toast('success', 'Corrected details pushed to Delhivery!')
                          setShowEditDetails(false)
                          await queryClient.invalidateQueries({ queryKey: ['order', id] })
                        } catch (err: any) {
                          toast.toast('error', apiError(err))
                        } finally {
                          setIsSavingEdit(false)
                        }
                      }}
                    >
                      Push to Delhivery
                    </Button>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="order-shipment-empty-wrap">
              <ol className="order-carrier-mini-stepper" aria-label="Shipment milestones">
                <li className="is-done"><span aria-hidden="true">✓</span>Order confirmed<span className="sr-only"> (completed)</span></li>
                <li className="is-current" aria-current="step"><span aria-hidden="true">2</span>AWB pending</li>
                <li><span aria-hidden="true">3</span>In transit<span className="sr-only"> (upcoming)</span></li>
                <li><span aria-hidden="true">4</span>Delivered<span className="sr-only"> (upcoming)</span></li>
              </ol>
              <EmptyState
                title={order.fulfillmentStatus === 'fulfilled' ? 'Fulfilled externally' : 'Shipment not created'}
                description={
                  order.fulfillmentStatus === 'fulfilled'
                    ? 'This order has an external fulfillment record. Click "Get External AWB" to reconcile OMS Guru, Velocity, or Shopify tracking.'
                    : 'Click "Get External AWB" to check OMS Guru, Velocity, Shopify, and Delhivery ONE, or dispatch this order.'
                }
                icon="route"
              />
            </div>
          )}
        </Panel>

        <OrderPickupStatus order={order} />
        <OrderOmsGuru order={order} id="order-omsguru-shipment" />
        {/* ─── Carrier Tracking Timeline ────────────────────────── */}
        <Panel>
          <PanelHeading title="Tracking history" />
          <OrderTrackingHistory logs={order.shipment?.trackingLogs} limit={6} />
        </Panel>
        </section>
        <section className="order-section" id="order-section-returns" role="tabpanel" aria-labelledby="order-tab-returns" tabIndex={-1} hidden={section !== 'returns'}>
        <ReturnForm
          order={order}
          items={(order.items ?? []).filter((item) => item.returnable)}
          onOpenExchange={() => setShowExchangeModal(true)}
          selected={selected}
          setSelected={setSelected}
          reason={reason}
          setReason={setReason}
          returnTracking={returnTracking}
          setReturnTracking={setReturnTracking}
          carrier={carrier}
          setCarrier={setCarrier}
          loading={returnMutation.isPending}
          onSubmit={() => returnMutation.mutate()}
        />
        </section>
        <section className="order-section" id="order-section-details" role="tabpanel" aria-labelledby="order-tab-details" tabIndex={-1} hidden={section !== 'details'}>
          {/* ─── GoKwik Buyer Intelligence & RTO Risk Assessment ─── */}
          <Panel>
            <PanelHeading
              eyebrow="GoKwik Buyer Intelligence"
              title="RTO Risk Assessment"
              action={
                <span className={`rto-risk-pill ${rtoLevel.toLowerCase()}`} style={{ fontSize: '12px', padding: '2px 8px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  {rtoLevel === 'LOW'
                    ? '✓ Low RTO Risk'
                    : rtoLevel === 'HIGH'
                    ? <><Icon name="alert" size={11} /> High RTO Risk</>
                    : 'Medium RTO Risk'}
                </span>
              }
            />
            <div className="rto-assessment-body">
              <div className="rto-assessment-summary">
                <div className="rto-assessment-head">
                  <span className="detail-label">Delivery track record</span>
                  <span className={(order.deliverOrderCount || 0) >= 2 ? 'tone-ok' : 'tone-warn'}>
                    {order.deliverOrderCount ?? 0} prior deliveries
                  </span>
                </div>
                <div className={`rto-risk-gauge is-${rtoLevel.toLowerCase()}`} role="img" aria-label={`RTO risk level ${rtoLevel}`}>
                  <span className="rto-seg is-low" aria-current={rtoLevel === 'LOW' ? 'true' : undefined}>Low</span>
                  <span className="rto-seg is-medium" aria-current={rtoLevel === 'MEDIUM' ? 'true' : undefined}>Medium</span>
                  <span className="rto-seg is-high" aria-current={rtoLevel === 'HIGH' ? 'true' : undefined}>High</span>
                </div>
                <p>
                  {order.rtoRiskReason ||
                    (order.paymentMethod !== 'COD'
                      ? hasConfirmedTagPill
                        ? 'Prepaid order verified & manually confirmed (#CONFIRMED)'
                        : 'Prepaid order captured upfront · awaiting manual #CONFIRMED tag'
                      : isCodConf
                      ? 'Customer purchase intent verified via WhatsApp / manual confirmation'
                      : 'Awaiting customer COD confirmation before dispatch')}
                </p>
              </div>

              <dl className="rto-assessment-facts">
                <div>
                  <dt>Payment mode</dt>
                  <dd>{order.paymentMethod || 'Prepaid'}</dd>
                </div>
                <div>
                  <dt>Dispatch confirmation</dt>
                  <dd className={isConfirmedForDispatch ? 'tone-ok' : 'tone-warn'}>
                    {hasConfirmedTagPill && hasDispatchThisTagPill
                      ? '#CONFIRMED · #DISPATCH_THIS'
                      : hasConfirmedTagPill
                      ? '#CONFIRMED'
                      : hasDispatchThisTagPill
                      ? '#DISPATCH_THIS'
                      : isConfirmedForDispatch
                      ? 'Confirmed'
                      : order.paymentMethod === 'COD'
                      ? 'Pending COD approval'
                      : 'Pending #CONFIRMED'}
                  </dd>
                </div>
              </dl>
            </div>
          </Panel>

          {/* ─── UI UX Max Pro: Shopify Order Tags & Channel Sync ─── */}
          <Panel>
            <PanelHeading
              eyebrow="Shopify store metadata"
              title="Order tags & channel sync"
              action={
                <span className="shopify-channel-pill">
                  <Icon name="tag" size={11} /> Shopify synced
                </span>
              }
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <span className="detail-label" style={{ marginBottom: '6px', display: 'block' }}>
                  Store tags (payment & automation)
                </span>
                {order.tags ? (
                  <div className="shopify-tags-list">
                    {order.tags.split(',').map((t) => t.trim()).filter(Boolean).map((tag, index) => {
                      const lower = tag.toLowerCase()
                      let modifier = 'tag-default'
                      if (lower === '#confirmed') modifier = 'tag-confirmed'
                      else if (hasDispatchThisTag(tag)) modifier = 'tag-dispatch-this'
                      else if (lower.includes('weight-mismatch') || lower.includes('mismatch')) modifier = 'tag-mismatch'
                      else if (lower.includes('rebilled')) modifier = 'tag-rebilled'
                      else if (lower.includes('gokwik') || lower.includes('kwik')) modifier = 'tag-gokwik'
                      else if (lower.includes('prepaid')) modifier = 'tag-prepaid'
                      else if (lower.includes('upi')) modifier = 'tag-upi'
                      else if (lower.includes('cod')) modifier = 'tag-cod'
                      else if (lower.includes('dispatch') || lower.includes('awb')) modifier = 'tag-dispatched'
                      else if (lower.includes('refund')) modifier = 'tag-refund'

                      return (
                        <span key={`${tag}-${index}`} className={`shopify-tag-pill ${modifier}`} style={{ fontSize: '12px', padding: '3px 9px' }}>
                          {tag}
                        </span>
                      )
                    })}
                  </div>
                ) : (
                  <span style={{ fontSize: '12px', color: 'var(--muted-light)' }}>No tags assigned on Shopify</span>
                )}
              </div>
            </div>
          </Panel>

          <OrderOmsGuru order={order} id="order-omsguru-details" />

          {/* ─── Financials & 3-Way Money Reconciliation ─────────── */}


          {/* ─── Customer Notifications ───────────────────────────── */}
          <Panel>
            <PanelHeading eyebrow="Customer communication" title="Notifications" />
            {order.notifications?.length ? (
              <div className="notification-list">
                {order.notifications.map((notice, index) => (
                  <div className="notification-row" key={notice.id ?? index}>
                    <div className="notification-icon">
                      <Icon name="check" size={14} />
                    </div>
                    <div>
                      <strong>{notice.type ?? notice.channel ?? 'Notification'}</strong>
                      <span>{notice.message ?? notice.status ?? 'Sent'}</span>
                      <time dateTime={(notice.sentAt ?? notice.createdAt) ? String(notice.sentAt ?? notice.createdAt) : undefined}>{formatDate(notice.sentAt ?? notice.createdAt)}</time>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <EmptyState title="No notifications" description="Messages sent for this order will appear here." icon="box" />
            )}
          </Panel>
        </section>
        <section className="order-section" id="order-section-packing-video" role="tabpanel" aria-labelledby="order-tab-packing-video" tabIndex={-1} hidden={section !== 'packing-video'}>
          <OrderPackingVideo order={order} active={section === 'packing-video'} />
        </section>
      </div>

      <div className="detail-side">
        <Panel>
          <PanelHeading title="Customer" />
          <div className="customer-detail">
            <div className="customer-avatar">
              {order.customerName.split(' ').map((part) => part[0]).slice(0, 2).join('').toUpperCase()}
            </div>
            <div className="customer-meta-lines">
              <strong title={order.customerName}>{order.customerName}</strong>
              <span className="customer-phone-line">{order.customerPhone || 'No phone'}</span>
              <span className="customer-email-line" title={order.customerEmail || 'No email provided'}>
                {order.customerEmail ?? 'No email provided'}
              </span>
            </div>
          </div>
          <div className="address-card">
            <button
              type="button"
              className="address-copy-btn"
              title="Copy full delivery address"
              aria-label="Copy full delivery address"
              onClick={copyAddress}
            >
              <Icon name="copy" size={12} />
            </button>
            <Icon name="pin" size={16} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <strong style={{ fontSize: '13px', color: 'var(--ink)' }}>{order.customerAddress}</strong>
              <span style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '3px', display: 'block' }}>
                {order.customerCity}, {order.customerState} — <strong className="mono">{order.customerPincode}</strong>
              </span>
              <span style={{ fontSize: '12px', color: 'var(--muted)' }}>{order.customerCountry}</span>
            </div>
          </div>
          <div className="customer-quick-actions">
            {cleanPhone ? (
              <a className="quick-action-btn quick-action-wa" aria-label="WhatsApp Chat" href={`https://wa.me/${cleanPhone}?text=${encodeURIComponent(`Hi ${order.customerName}, this is regarding your order ${order.shopifyOrderName} from our store.`)}`} target="_blank" rel="noopener noreferrer">
                <Icon name="message" size={14} /> WhatsApp
              </a>
            ) : (
              <button className="quick-action-btn quick-action-wa" aria-label="WhatsApp Chat" disabled><Icon name="message" size={14} /> WhatsApp</button>
            )}
            {cleanPhone ? (
              <a className="quick-action-btn quick-action-call" aria-label="Call Customer" href={`tel:${cleanPhone}`}><Icon name="phone" size={14} /> Call</a>
            ) : (
              <button className="quick-action-btn quick-action-call" aria-label="Call Customer" disabled><Icon name="phone" size={14} /> Call</button>
            )}
            <button className="quick-action-btn quick-action-copy" aria-label="Copy Address" onClick={copyAddress}><Icon name="copy" size={14} /> Copy</button>
          </div>
        </Panel>


        {/* ─── Reverse Logistics & Return Management ─────────────── */}

        <Panel className="shopify-order-notes">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '6px' }}>
            <h2 style={{ margin: 0 }}>Support CRM</h2>
            {order.hasUrgentSupport && <span className="tone-chip tone-chip--danger">Flagged</span>}
          </div>
          <p style={{ margin: '0 0 10px', fontSize: '12.5px', lineHeight: 1.5, color: 'var(--muted)' }}>
            Customer emails &amp; AI replies map automatically onto the Order activity trail.
          </p>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <Link to={`/support?search=${encodeURIComponent(order.shopifyOrderName)}`} className="button button-secondary button-small">
              View tickets
            </Link>
            <Link to={`/communications?orderId=${order.id}`} className="button button-secondary button-small">
              Email customer
            </Link>
          </div>
        </Panel>

        <Panel className="shopify-order-notes">
          <h2>Notes</h2>
          {order.shopifyNote ? <p>{order.shopifyNote}</p> : (
            <p className="shopify-note-empty"><Icon name="box" size={14} /> No notes from Shopify.</p>
          )}
        </Panel>
        {Boolean(order.additionalDetails?.length) && (
          <Panel className="shopify-order-notes">
            <details>
              <summary>Additional details <span>{order.additionalDetails!.length}</span></summary>
              <dl className="shopify-additional-details">
                {order.additionalDetails!.map((attribute, index) => (
                  <div key={`${attribute.name}-${index}`}><dt>{attribute.name}</dt><dd>{attribute.value}</dd></div>
                ))}
              </dl>
            </details>
          </Panel>
        )}
      </div>
    </div>

    {/* ─── Cancel Order Confirmation Trigger Modal ─── */}
    {showCancelModal && order && (
      <div className="modal-backdrop" onClick={() => !isCancelling && setShowCancelModal(false)}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="Cancel order" onClick={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <div className="modal-header-left">
              <div className="modal-icon-badge danger">
                <Icon name="alert" size={20} />
              </div>
              <div>
                <h3 className="modal-title">Cancel Order {order.shopifyOrderName}</h3>
                <p className="modal-desc">Review cancellation details before proceeding.</p>
              </div>
            </div>
            <button
              type="button"
              className="modal-close-btn"
              disabled={isCancelling}
              onClick={() => setShowCancelModal(false)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="modal-body">
            <div className="modal-order-summary-box">
              <div className="modal-order-summary-left">
                <span className="modal-order-name">{order.shopifyOrderName} · {order.customerName}</span>
                <span className="modal-order-sub">
                  {order.customerCity}, {order.customerState} · {order.paymentMethod}
                </span>
              </div>
              <span className="modal-order-amount">{formatMoney(order.totalAmount, order.currency)}</span>
            </div>

            {order.shipment?.waybillNumber && (
              <div className="modal-warning-alert">
                <Icon name="alert" size={16} />
                <div>
                  <strong>{order.shipment.courier || 'Carrier'} Shipment Active (AWB: {order.shipment.waybillNumber})</strong>
                  <div style={{ marginTop: '2px' }}>
                    {order.shipment.courier?.toLowerCase() === 'delhivery'
                      ? 'Cancelling this order will automatically trigger a shipment cancellation request to Delhivery.'
                      : `This order is fulfilled via ${order.shipment.courier || 'an external carrier'}. Cancelling will update Shopify order status.`}
                  </div>
                </div>
              </div>
            )}

            <div style={{ background: 'var(--tone-success-bg)', border: '1px solid var(--tone-success-border)', borderRadius: 'var(--radius-md)', padding: '10px 12px', fontSize: '12px', color: 'var(--tone-success-fg)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Icon name="check" size={16} />
              <span>Shopify order will be marked cancelled and tagged with CANCELLED.</span>
            </div>

            <FormField label="Cancellation Reason">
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
              onClick={() => setShowCancelModal(false)}
            >
              Never Mind
            </button>
            <button
              type="button"
              className="modal-btn-danger"
              disabled={isCancelling}
              onClick={handleConfirmCancel}
            >
              <Icon name="close" size={14} />
              {isCancelling ? 'Cancelling Order…' : 'Confirm Order Cancellation'}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* ─── Delete Order Confirmation Trigger Modal ─── */}
    {showDeleteModal && order && (
      <div className="modal-backdrop" onClick={() => !isDeleting && setShowDeleteModal(false)}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="Delete order" onClick={(e) => e.stopPropagation()}>
          <div className="modal-header">
            <div className="modal-header-left">
              <div className="modal-icon-badge danger">
                <Icon name="alert" size={20} />
              </div>
              <div>
                <h3 className="modal-title">Delete Order {order.shopifyOrderName}</h3>
                <p className="modal-desc">Permanent deletion confirmation</p>
              </div>
            </div>
            <button
              type="button"
              className="modal-close-btn"
              disabled={isDeleting}
              onClick={() => setShowDeleteModal(false)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="modal-body">
            <div className="modal-order-summary-box">
              <div className="modal-order-summary-left">
                <span className="modal-order-name">{order.shopifyOrderName} · {order.customerName}</span>
                <span className="modal-order-sub">Status: {order.status}</span>
              </div>
              <span className="modal-order-amount">{formatMoney(order.totalAmount, order.currency)}</span>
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
              onClick={() => setShowDeleteModal(false)}
            >
              Keep Order
            </button>
            <button
              type="button"
              className="modal-btn-danger"
              disabled={isDeleting}
              onClick={handleConfirmDelete}
            >
              <Icon name="close" size={14} />
              {isDeleting ? 'Deleting Order…' : 'Permanently Delete'}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* ─── NDR Exception Resolution Modal ─── */}
    {showNdrModal && order && (
      <NdrResolutionModal
        order={order}
        onClose={() => setShowNdrModal(false)}
        onSendWhatsAppAlert={() => {
          setShowNdrModal(false)
          setWhatsAppTrigger('NDR_ALERT')
          setShowWhatsAppModal(true)
        }}
        onSuccess={async () => {
          await queryClient.invalidateQueries({ queryKey: ['order', id] })
          await queryClient.invalidateQueries({ queryKey: ['orders'] })
          await queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] })
        }}
        toast={toast.toast}
      />
    )}

    {/* ─── KwikEngage WhatsApp Trigger Modal ─── */}
    {showWhatsAppModal && order && (
      <div className="modal-backdrop" onClick={() => !isSendingWhatsApp && setShowWhatsAppModal(false)}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="Send WhatsApp message" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '540px' }}>
          <div className="modal-header">
            <div className="modal-header-left">
              <div className="modal-icon-badge" style={{ background: 'var(--tone-success-bg)', color: 'var(--tone-success-fg)' }}>
                <Icon name="message" size={20} />
              </div>
              <div>
                <h3 className="modal-title">Send WhatsApp via KwikEngage</h3>
                <p className="modal-desc">Trigger critical automated notification to customer</p>
              </div>
            </div>
            <button
              type="button"
              className="modal-close-btn"
              disabled={isSendingWhatsApp}
              onClick={() => setShowWhatsAppModal(false)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="modal-body">
            <div className="modal-order-summary-box">
              <div className="modal-order-summary-left">
                <span className="modal-order-name">{order.shopifyOrderName} · {order.customerName}</span>
                <span className="modal-order-sub">
                  Recipient Phone: <strong>{order.customerPhone || 'Not Available'}</strong>
                </span>
              </div>
              <span className="modal-order-amount">{formatMoney(order.totalAmount, order.currency)}</span>
            </div>

            <FormField label="Select WhatsApp Trigger Event">
              <select
                value={whatsAppTrigger}
                onChange={(e) => setWhatsAppTrigger(e.target.value)}
                disabled={isSendingWhatsApp}
                style={{ width: '100%' }}
              >
                <option value="COD_CONFIRMATION">1. COD Confirmation (Prompt customer to reply '1' to verify & tag)</option>
                <option value="ORDER_SHIPPED">2. Order Dispatched (Include live courier tracking link & AWB)</option>
                <option value="OUT_FOR_DELIVERY">3. Out For Delivery (Notify customer to keep cash/UPI QR ready)</option>
                <option value="NDR_ALERT">4. NDR Alert (Delivery exception notice & reschedule link)</option>
                <option value="DELIVERED">5. Order Delivered (Confirmation & exchange/support link)</option>
                <option value="CUSTOM">6. Custom Message (Send specific instruction to customer)</option>
              </select>
            </FormField>

            {whatsAppTrigger === 'CUSTOM' ? (
              <FormField label="Custom Message Text">
                <textarea
                  value={whatsAppCustomText}
                  onChange={(e) => setWhatsAppCustomText(e.target.value)}
                  placeholder="Enter custom message to send directly to customer's WhatsApp..."
                  rows={3}
                  disabled={isSendingWhatsApp}
                  style={{ width: '100%' }}
                />
              </FormField>
            ) : (
              <div style={{ background: 'var(--line-subtle)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '12px', fontSize: '12px', color: 'var(--ink-secondary)' }}>
                <strong style={{ color: 'var(--ink)', display: 'block', marginBottom: '4px' }}>
                  Template Preview
                </strong>
                {whatsAppTrigger === 'COD_CONFIRMATION' && (
                  <div>
                    "Namaste {order.customerName}! Your COD order {order.shopifyOrderName} for {formatMoney(order.totalAmount, order.currency)} has been received. Reply '1' or 'CONFIRM' to verify your delivery address."
                  </div>
                )}
                {whatsAppTrigger === 'ORDER_SHIPPED' && (() => {
                  const shipCourier = order.shipment?.courier || ''
                  const isVel = isVelocityCourier(shipCourier, order.shipment?.labelUrl, order.shipment?.waybillNumber)
                  const carrierLabel = isVel ? 'Velocity' : (shipCourier || 'Delhivery')
                  const trackUrl = carrierTrackingUrl(isVel ? 'Velocity' : shipCourier, order.shipment?.waybillNumber || 'AWB')
                  return (
                    <div>
                      "Namaste {order.customerName}! Good news! Your order {order.shopifyOrderName} has been handed over to {carrierLabel}. Track live: {trackUrl}."
                    </div>
                  )
                })()}
                {whatsAppTrigger === 'OUT_FOR_DELIVERY' && (
                  <div>
                    "Namaste {order.customerName}! Your parcel {order.shopifyOrderName} is Out For Delivery today. Please keep ₹{order.totalAmount} ready in Cash or UPI QR."
                  </div>
                )}
                {whatsAppTrigger === 'NDR_ALERT' && (
                  <div>
                    "Alert: We attempted to deliver your order {order.shopifyOrderName} today via {isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber) ? 'Velocity' : (order.shipment?.courier || 'Delhivery')}, but could not connect. Please update delivery instructions."
                  </div>
                )}
                {whatsAppTrigger === 'DELIVERED' && (
                  <div>
                    "Namaste {order.customerName}! Your package {order.shopifyOrderName} has been delivered successfully. Thank you for shopping with us!"
                  </div>
                )}
              </div>
            )}

            <div style={{ background: 'var(--tone-success-bg)', border: '1px solid var(--tone-success-border)', borderRadius: 'var(--radius-md)', padding: '10px 12px', fontSize: '12px', color: 'var(--tone-success-fg)', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Icon name="check" size={16} />
              <span>Sent via KwikEngage Official WhatsApp Cloud & synced with OMS Notification history.</span>
            </div>
          </div>

          <div className="modal-footer">
            <button
              type="button"
              className="modal-btn-cancel"
              disabled={isSendingWhatsApp}
              onClick={() => setShowWhatsAppModal(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button-primary"
              style={{ background: 'var(--emerald-solid)', borderColor: 'var(--emerald-solid)' }}
              disabled={isSendingWhatsApp || (!order.customerPhone && whatsAppTrigger !== 'CUSTOM')}
              onClick={handleSendWhatsApp}
            >
              <Icon name="message" size={14} />
              {isSendingWhatsApp ? 'Sending via KwikEngage…' : 'Send WhatsApp Message'}
            </button>
          </div>
        </div>
      </div>
    )}

    {/* ─── Courier Partner Selection Modal ─── */}
    {showCarrierModal && (
      <div className="modal-backdrop" onClick={() => !action.isPending && setShowCarrierModal(false)}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="Select courier partner" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '640px' }}>
          <div className="modal-header">
            <div className="modal-header-left">
              <div className="modal-icon-badge info">
                <Icon name="truck" size={20} />
              </div>
              <div>
                <h3 className="modal-title">Select Courier Partner</h3>
                <p className="modal-desc">Compare real-time shipping rate cards and delivery SLAs for {order?.shopifyOrderName}.</p>
              </div>
            </div>
            <button
              type="button"
              className="modal-close-btn"
              aria-label="Close modal"
              disabled={action.isPending}
              onClick={() => setShowCarrierModal(false)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="modal-body">
            {loadingShippingOptions ? (
              <div style={{ padding: '32px 16px', textAlign: 'center' }}>
                <LoadingState label="Discovering serviceability & carrier rate cards…" />
              </div>
            ) : shippingOptions.length === 0 ? (
              <EmptyState title="No couriers available" description="Could not discover serviceable courier partners for this pincode." icon="alert" />
            ) : (
              <div className="carrier-options-list" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                {shippingOptions.map((opt, idx) => {
                  const isSelected = selectedOptionIndex === idx
                  return (
                    <label
                      key={idx}
                      className={`carrier-choice-card ${isSelected ? 'selected' : ''}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexDirection: 'row',
                        padding: '12px 16px',
                        cursor: opt.serviceable ? 'pointer' : 'not-allowed',
                        opacity: opt.serviceable ? 1 : 0.6,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                        <input
                          type="radio"
                          name="carrier-choice"
                          checked={isSelected}
                          disabled={!opt.serviceable}
                          onChange={() => setSelectedOptionIndex(idx)}
                          style={{ margin: 0 }}
                        />
                        <BrandLogoWell brand={opt.carrierName || opt.courier} size="sm" />
                        <div>
                          <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                            {opt.carrierName || opt.courier}
                            {opt.isRecommended && (
                              <span className="tone-chip tone-chip-success">
                                Recommended
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: '12px', color: 'var(--muted)' }}>
                            {opt.description}
                            {opt.estimatedDays ? ` · SLA: ~${opt.estimatedDays} days` : ''}
                          </div>
                        </div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        {opt.serviceable ? (
                          <>
                            <div style={{ fontWeight: 700, fontSize: '15px', color: 'var(--ink)' }}>
                              {opt.rate > 0 ? formatMoney(opt.rate) : 'Live Rate'}
                            </div>
                            <span style={{ fontSize: '12px', color: 'var(--tone-success-fg)' }}>Serviceable</span>
                          </>
                        ) : (
                          <span style={{ fontSize: '12px', color: 'var(--tone-danger-fg)' }}>Unserviceable</span>
                        )}
                      </div>
                    </label>
                  )
                })}
              </div>
            )}
          </div>

          <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', padding: '16px 20px', borderTop: '1px solid var(--line)' }}>
            <button
              type="button"
              className="button-secondary"
              disabled={action.isPending}
              onClick={() => setShowCarrierModal(false)}
            >
              Cancel
            </button>
            <Button
              className="button-primary"
              loading={action.isPending}
              disabled={loadingShippingOptions || !shippingOptions[selectedOptionIndex]?.serviceable}
              onClick={handleDispatchSelectedCarrier}
            >
              <Icon name="package" size={15} />
              Dispatch with {shippingOptions[selectedOptionIndex]?.carrierName || 'Courier'}
            </Button>
          </div>
        </div>
      </div>
    )}

    {/* ─── Size Exchange Modal ─── */}
    {showExchangeModal && order && (
      <ExchangeModal
        order={order}
        isOpen={showExchangeModal}
        onClose={() => setShowExchangeModal(false)}
        onSuccess={async () => {
          await queryClient.invalidateQueries({ queryKey: ['order', id] })
          await queryClient.invalidateQueries({ queryKey: ['orders'] })
        }}
      />
    )}

    {/* ─── Switch Courier Partner Modal ─── */}
    {showSwitchCourierModal && order && (
      <div className="modal-backdrop" onClick={() => !updateCourierMutation.isPending && setShowSwitchCourierModal(false)}>
        <div className="modal-card" role="dialog" aria-modal="true" aria-label="Switch Courier Partner" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '520px' }}>
          <div className="modal-header">
            <div className="modal-header-left">
              <div className="modal-icon-badge info">
                <Icon name="truck" size={20} />
              </div>
              <div>
                <h3 className="modal-title">Switch Courier Partner</h3>
                <p className="modal-desc">Assign or override the shipping partner for {order.shopifyOrderName}.</p>
              </div>
            </div>
            <button
              type="button"
              className="modal-close-btn"
              disabled={updateCourierMutation.isPending}
              onClick={() => setShowSwitchCourierModal(false)}
            >
              <Icon name="close" size={16} />
            </button>
          </div>

          <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <FormField label="Courier Partner">
              <select
                className="input-select"
                value={switchCourierName}
                onChange={(e) => setSwitchCourierName(e.target.value)}
                disabled={updateCourierMutation.isPending}
                style={{ width: '100%' }}
              >
                <option value="Velocity">Velocity</option>
                <option value="Delhivery">Delhivery</option>
              </select>
            </FormField>

            <FormField label="AWB / Tracking Number">
              <input
                type="text"
                className="input-text"
                value={switchWaybill}
                onChange={(e) => setSwitchWaybill(e.target.value)}
                placeholder="Enter waybill / tracking number"
                disabled={updateCourierMutation.isPending}
                style={{ width: '100%', fontFamily: 'monospace' }}
              />
            </FormField>

            <div style={{ background: 'var(--line-subtle)', border: '1px solid var(--line)', borderRadius: 'var(--radius-md)', padding: '12px', fontSize: '12px', color: 'var(--ink-secondary)' }}>
              {switchCourierName.toLowerCase().includes('velocity') ? (
                <span>Switching to <strong>Velocity</strong> automatically links tracking at <code>velocityshipping.in</code>, clears any Delhivery manifest errors, and connects live financial reconciliation.</span>
              ) : (
                <span>Updating courier will refresh live tracking links and update customer notifications.</span>
              )}
            </div>
          </div>

          <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', padding: '16px 20px', borderTop: '1px solid var(--line)' }}>
            <button
              type="button"
              className="button-secondary"
              disabled={updateCourierMutation.isPending}
              onClick={() => setShowSwitchCourierModal(false)}
            >
              Cancel
            </button>
            <Button
              className="button-primary"
              loading={updateCourierMutation.isPending}
              disabled={updateCourierMutation.isPending}
              onClick={() => {
                updateCourierMutation.mutate({
                  courier: switchCourierName,
                  waybillNumber: switchWaybill,
                })
              }}
            >
              <Icon name="check" size={15} />
              Save Courier Partner
            </Button>
          </div>
        </div>
      </div>
    )}
  </div>
}


/* ─── UI UX Max Pro: Order Contents Table & Financial Breakdown ─ */
function ItemsTable({ items, currency, order, section = 'both' }: { items: OrderItem[]; currency: string; order: Order; section?: 'lines' | 'summary' | 'both' }) {
  const toast = useToast()

  const copySku = (sku: string) => {
    navigator.clipboard.writeText(sku)
    toast.toast('success', `SKU ${sku} copied!`)
  }

  if (!items.length && section === 'lines') {
    return <EmptyState title="No line items" description="This order has no item records." icon="box" />
  }


  const lines = (
    <div className="shopify-lines">
      {items.map((item) => (
        <div className="shopify-line" key={item.id}>
          {item.imageUrl ? (
            <img src={item.imageUrl} alt="" />
          ) : (
            <div className="product-thumb-fallback"><Icon name="box" size={16} /></div>
          )}
          <div>
            <div className="shopify-line-title">{item.title}</div>
            {item.variantTitle ? <span className="shopify-line-sku">{item.variantTitle}</span> : null}
            {item.sku ? (
              <button type="button" className="shopify-line-sku" onClick={() => copySku(item.sku || '')} title="Copy SKU">
                {item.sku}
              </button>
            ) : null}
          </div>
          <span className="shopify-line-unit">{formatMoney(item.price, currency)} <span aria-hidden="true">×</span> <span className="shopify-line-qty" aria-label={`Quantity ${item.quantity}`}>{item.quantity}</span></span>
          <div className="shopify-line-money">
            <strong>{formatMoney(item.price * item.quantity, currency)}</strong>
            {item.quantity > 1 ? <small>{formatMoney(item.price, currency)} each</small> : null}
          </div>
        </div>
      ))}
    </div>
  )

  const summary = <OrderFinancialSummary order={order} items={items} currency={currency} />

  if (section === 'lines') return lines
  if (section === 'summary') return summary
  return <>{lines}{summary}</>
}

async function encodeFileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return window.btoa(binary)
}

function AccountTrailPanel({
  orderId,
  returns,
  defaultAmount,
  currency,
  isRefunded,
}: {
  orderId: number
  returns: ReturnRecord[]
  defaultAmount: number
  currency: string
  isRefunded?: boolean
}) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [formOpen, setFormOpen] = useState(false)
  const [amount, setAmount] = useState(String(defaultAmount))
  const [returnId, setReturnId] = useState('')
  const [refundMode, setRefundMode] = useState('')
  const [accountUsed, setAccountUsed] = useState('')
  const [externalReference, setExternalReference] = useState('')
  const [note, setNote] = useState('')
  const [evidenceFile, setEvidenceFile] = useState<File | null>(null)
  const [proofPreview, setProofPreview] = useState<string | null>(null)

  const trailQuery = useQuery({
    queryKey: ['account-trail', orderId],
    queryFn: async () => (await api.get<{ events: AccountTrailEvent[] }>(`/api/orders/${orderId}/account-trail`)).data.events,
    retry: false,
  })

  useEffect(() => {
    if (!evidenceFile) {
      setProofPreview(null)
      return
    }
    const previewUrl = URL.createObjectURL(evidenceFile)
    setProofPreview(previewUrl)
    return () => URL.revokeObjectURL(previewUrl)
  }, [evidenceFile])

  const manualRefundMutation = useMutation({
    mutationFn: async () => {
      const numericAmount = Number(amount)
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) throw new Error('Enter a refund amount greater than zero.')
      if (!refundMode) throw new Error('Choose how the refund was sent.')
      if (!accountUsed.trim()) throw new Error('Enter the account or payment source used.')
      const hasUtr = Boolean(externalReference.trim())
      const hasEvidence = Boolean(evidenceFile)
      if (!hasUtr && !hasEvidence) {
        throw new Error('Payment proof is required. Please provide either a Payment Reference Number (Bank UTR / Txn ID) or upload a payout screenshot.')
      }
      if (evidenceFile && evidenceFile.size > 5 * 1024 * 1024) throw new Error('Screenshot must be smaller than 5 MB.')
      if (!window.confirm('Record this manual refund as already sent? This only saves the audit record; it will not transfer money or create another Shopify refund.')) {
        throw new Error('USER_CANCELLED_REFUND_RECORD')
      }
      const evidence = evidenceFile
        ? { fileName: evidenceFile.name, contentType: evidenceFile.type, contentBase64: await encodeFileBase64(evidenceFile) }
        : undefined
      return (await api.post(`/api/orders/${orderId}/refunds/manual`, {
        amount: numericAmount,
        returnId: returnId ? Number(returnId) : undefined,
        refundMode,
        accountUsed: accountUsed.trim(),
        externalReference: externalReference.trim() || undefined,
        note: note.trim() || undefined,
        evidence,
      })).data.event as AccountTrailEvent
    },
    onSuccess: async () => {
      toast.toast('success', 'Manual refund recorded in the account trail.')
      setFormOpen(false)
      setEvidenceFile(null)
      setExternalReference('')
      setNote('')
      await queryClient.invalidateQueries({ queryKey: ['account-trail', orderId] })
      await queryClient.invalidateQueries({ queryKey: ['order', String(orderId)] })
    },
    onError: (error) => {
      if (error instanceof Error && error.message === 'USER_CANCELLED_REFUND_RECORD') return
      toast.toast('error', apiError(error))
    },
  })

  return (
    <Panel className="account-trail-panel">
      <PanelHeading eyebrow="Financial audit" title="COD approval & refund trail" />
      <p className="panel-description">A permanent, user-attributed trail of COD approval, return creation, and refunds. Manual entries record a payout already sent; they never initiate a transfer.</p>
      {isRefunded ? (
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 12px', background: 'var(--tone-success-bg)', border: '1px solid var(--tone-success-border)', borderRadius: 'var(--radius-sm)', color: 'var(--tone-success-fg)', fontSize: '12px', fontWeight: 600 }}>
          <Icon name="check" size={15} />
          Order is fully refunded (Single-refund invariant satisfied)
        </div>
      ) : (
        <Button className="button-secondary" onClick={() => setFormOpen((open) => !open)}>
          <Icon name="plus" size={15} />
          {formOpen ? 'Close manual refund form' : 'Record manual refund'}
        </Button>
      )}

      {formOpen && (
        <div className="account-trail-form">
          <div className="account-trail-form-grid">
            <FormField label="Refund amount">
              <input type="number" min="0.01" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} />
            </FormField>
            <FormField label="Refund mode">
              <select value={refundMode} onChange={(event) => setRefundMode(event.target.value)}>
                <option value="">Choose refund mode</option>
                <option value="ORIGINAL_PAYMENT_METHOD">Original payment method</option>
                <option value="UPI">UPI</option>
                <option value="BANK_TRANSFER">Bank transfer</option>
                <option value="CASH">Cash</option>
                <option value="OTHER">Other</option>
              </select>
            </FormField>
            <FormField label="Account / source used">
              <input value={accountUsed} onChange={(event) => setAccountUsed(event.target.value)} placeholder="e.g. HDFC current account ··4821" maxLength={160} />
              <small className="field-hint">Use a safe label or masked suffix only—never enter a full card or bank number.</small>
            </FormField>
            <FormField label="Related return (optional)">
              <select value={returnId} onChange={(event) => setReturnId(event.target.value)}>
                <option value="">Order-level refund</option>
                {returns.map((record) => <option key={record.id} value={record.id}>Return #{record.id} · {record.returnStatus}{record.returnWaybillNumber ? ` · AWB ${record.returnWaybillNumber}` : ''}</option>)}
              </select>
            </FormField>
            <FormField label="Payment reference (optional)">
              <input value={externalReference} onChange={(event) => setExternalReference(event.target.value)} placeholder="UTR / transaction reference" maxLength={160} />
            </FormField>
            <FormField label="Note (optional)">
              <textarea value={note} onChange={(event) => setNote(event.target.value)} rows={2} placeholder="Reason or reconciliation note" maxLength={1000} />
            </FormField>
          </div>
          <FormField label="Payout screenshot (optional)">
            <input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" onChange={(event) => setEvidenceFile(event.target.files?.[0] ?? null)} />
            <small className="field-hint">PNG, JPEG, WebP, or PDF; up to 5 MB. Stored privately; the audit view uses a short-lived link.</small>
          </FormField>
          {proofPreview && evidenceFile ? (
            evidenceFile.type === 'application/pdf' ? (
              <div className="account-trail-proof-pdf-preview">
                <span>📄 {evidenceFile.name}</span>
                <iframe src={proofPreview} title={`Preview of ${evidenceFile.name}`} />
              </div>
            ) : (
              <img className="account-trail-proof-preview" src={proofPreview} alt={`Preview of ${evidenceFile.name}`} />
            )
          ) : null}
          <div className="account-trail-form-actions">
            <Button className="button-primary" loading={manualRefundMutation.isPending} onClick={() => manualRefundMutation.mutate()}>
              Save refund audit record
            </Button>
          </div>
        </div>
      )}

      <div className="account-trail-events">
        {trailQuery.isLoading ? <p className="field-hint">Loading account trail…</p> : null}
        {trailQuery.isError ? <ErrorBox message={apiError(trailQuery.error)} /> : null}
        {trailQuery.isSuccess && !trailQuery.data.length ? <EmptyState title="No account events yet" description="COD approvals, returns, and refunds will appear here." icon="box" /> : null}
        {trailQuery.data?.map((event) => (
          <article className="account-trail-event" key={event.id}>
            <div className="account-trail-event-heading">
              <div className="account-trail-title-group">
                <strong>{event.eventType.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (letter) => letter.toUpperCase())}</strong>
                {event.status ? <StatusBadge status={event.status} /> : null}
              </div>
              <div className="account-trail-right-group">
                {event.amount !== null ? <span className="account-trail-money">{formatMoney(event.amount, event.currency || currency)}</span> : null}
                <time dateTime={event.createdAt ? String(event.createdAt) : undefined}>
                  {formatDate(event.createdAt)}{event.source ? ` · ${event.source.replace(/_/g, ' ')}` : ''}
                </time>
              </div>
            </div>
            <p className="account-trail-actor">
              {event.actorName || event.actorEmail || (event.actorType === 'SYSTEM' ? 'System automation' : event.actorType)}
              {event.actorRole ? ` · ${event.actorRole}` : ''}
              {event.actorEmail && event.actorName ? ` · ${event.actorEmail}` : ''}
              {event.returnId ? ` · Return #${event.returnId}` : ''}
              {event.externalReference ? ` · Ref: ${event.externalReference}` : ''}
            </p>
            {event.refundMode || event.accountUsed ? (
              <div className="account-trail-meta">
                {event.refundMode ? <span>Mode: {event.refundMode.replace(/_/g, ' ').toLowerCase()}</span> : null}
                {event.accountUsed ? <span>Account: {event.accountUsed}</span> : null}
              </div>
            ) : null}
            {event.note ? <p className="account-trail-note">{event.note}</p> : null}
            {event.evidenceUrl ? (
              <a className="account-trail-evidence" href={event.evidenceUrl} target="_blank" rel="noreferrer">
                View {event.eventType === 'PAYMENT_PROOF' ? 'payment' : event.eventType === 'RETURN_ISSUE_DECISION' ? 'return' : 'payout'}{' '}
                {event.evidenceContentType === 'application/pdf' ? 'PDF' : event.eventType === 'RETURN_ISSUE_DECISION' ? 'photo' : 'screenshot'}
                {event.evidenceFileName ? ` · ${event.evidenceFileName}` : ''}
              </a>
            ) : null}
          </article>
        ))}
      </div>
    </Panel>
  )
}

const RETURN_REASONS = ['Damaged product', 'Quality is not good', 'Changed mind', 'Size mismatch', 'Wrong item', 'Others']


function OrderReturnRefundOverviewCard({
  order,
  onOpenReturns,
  onOpenPayments,
}: {
  order: Order
  onOpenReturns: () => void
  onOpenPayments: () => void
}) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const returns = (order.returns || []).filter((r: any) => r.returnStatus !== 'CANCELLED')
  if (!returns.length) return null

  const isCod = order.paymentMethod === 'COD' || /cash/i.test(order.paymentGateway || '')
  const [processingId, setProcessingId] = useState<number | null>(null)

  const handleProcessRefund = async (ret: ReturnRecord) => {
    if (isCod) {
      onOpenPayments()
      return
    }
    const confirmed = window.confirm(
      `Approve warehouse QC and issue Shopify automatic refund for Return AWB ${ret.returnWaybillNumber || '#' + ret.id}?\n\nThis will trigger the refund directly on Shopify to customer's original payment method via ${order.paymentAggregator || 'Easebuzz/GoKwik'}.`
    )
    if (!confirmed) return

    setProcessingId(ret.id)
    try {
      const res = await api.post(`/api/returns/${ret.id}/refund`, { approveQc: true })
      if (res.data.success) {
        toast.toast(
          'success',
          `Refund of ₹${res.data.refundAmount} issued successfully on Shopify! (Refund ID: ${res.data.shopifyRefundId || 'Confirmed'})`
        )
        await queryClient.invalidateQueries({ queryKey: ['order', String(order.id)] })
        await queryClient.invalidateQueries({ queryKey: ['orders'] })
        await queryClient.invalidateQueries({ queryKey: ['returns'] })
      } else {
        toast.toast('error', res.data.error || 'Refund could not be processed')
      }
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setProcessingId(null)
    }
  }

  return (
    <div className="order-return-refund-overview order-return-overview">
      <div className="order-return-overview-head">
        <div className="order-return-overview-title">
          <div className="order-return-overview-icon" aria-hidden="true">
            <Icon name="return" size={18} />
          </div>
          <div>
            <h3>Reverse Logistics & Refund Details</h3>
            <span>
              {returns.length === 1 ? '1 Return Record linked to this order' : `${returns.length} Return Records linked`}
            </span>
          </div>
        </div>
        <button type="button" className="button button-secondary button-small" onClick={onOpenReturns}>
          View in Returns Tab →
        </button>
      </div>

      {returns.map((ret) => {
        const isReceived = ret.returnStatus === 'RECEIVED' || ret.returnStatus === 'QC_APPROVED' || Boolean(ret.receivedAt)
        const isRefunded = ret.refundStatus === 'PROCESSED' || ret.returnStatus === 'REFUNDED'
        const returnedItems = ret.items || []
        const carrier = ret.carrier || (ret.isExchange ? 'Velocity' : 'Delhivery')

        return (
          <div key={ret.id} className="order-return-record">
            <div className="order-return-record-top">
              <div className="order-return-record-id">
                <div className="order-return-awb-row">
                  <span className="order-return-label">Reverse AWB ({carrier}):</span>
                  {ret.returnWaybillNumber ? (
                    <a
                      href={carrierTrackingUrl(carrier, ret.returnWaybillNumber)}
                      target="_blank"
                      rel="noreferrer"
                      className="mono order-return-awb"
                      title="Track reverse shipment with carrier"
                    >
                      {ret.returnWaybillNumber}
                    </a>
                  ) : (
                    <span className="mono order-return-meta">Waybill pending</span>
                  )}
                </div>
                <div className="order-return-meta">
                  Reason: <strong>{ret.returnReason || 'Customer return'}</strong>
                  {ret.receivedAt && ` · Arrived at Surat warehouse: ${formatDate(ret.receivedAt)}`}
                </div>
              </div>

              <div className="order-return-chips">
                <span
                  className={`tone-chip ${isCod ? 'tone-chip-warning' : 'tone-chip-success'}`}
                >
                  {isCod ? 'Cash on Delivery (COD)' : `Prepaid (${order.paymentProvider || order.paymentGateway || 'Easebuzz'})`}
                </span>
                {ret.pickupIssue && ['INITIATED', 'PICKUP_SCHEDULED'].includes(ret.returnStatus) && (
                  <Link to="/returns?tab=IN_TRANSIT" className="tone-chip tone-chip-danger" title={`${ret.pickupIssue}. Fix it on the Returns page.`}>
                    Pickup Issue
                  </Link>
                )}
                <StatusBadge status={ret.returnStatus} />
              </div>
            </div>

            {returnedItems.length > 0 && (
              <div className="order-return-items">
                <div className="order-return-label">Returned Item(s)</div>
                {returnedItems.map((item) => {
                  const orderItem = item.orderItem || (order.items || []).find((i) => i.id === item.orderItemId)
                  return (
                    <div key={item.id} className="order-return-item">
                      <div className="order-return-item-main">
                        {orderItem?.imageUrl && (
                          <img src={orderItem.imageUrl} alt={orderItem.title} />
                        )}
                        <div>
                          <div className="order-return-item-title">
                            {orderItem?.title || 'Returned Item'}
                          </div>
                          <div className="order-return-meta">
                            SKU: <span className="mono">{orderItem?.sku || 'N/A'}</span>
                            {orderItem?.variantTitle && ` · Size: ${orderItem.variantTitle}`}
                          </div>
                        </div>
                      </div>
                      <div className="order-return-item-qty">
                        <strong>
                          {item.quantity} pc{item.quantity > 1 ? 's' : ''}
                        </strong>
                        <span className="order-return-meta">
                          {orderItem?.price ? formatMoney(orderItem.price, order.currency) : ''}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {isRefunded ? (
              <RefundDetailsCard order={order} returnRecord={ret} />
            ) : (
              <div className={`order-return-status ${isReceived ? 'is-received' : ''}`}>
                <div>
                  <div className="order-return-status-title">
                    {isReceived ? 'Return Received at Warehouse · Refund Pending' : 'Return in Transit'}
                  </div>
                  <div className="order-return-status-desc">
                    {isCod
                      ? 'Cash on Delivery order: Collect customer bank/UPI details and transfer refund manually.'
                      : 'Prepaid order: When QC passes, refund is processed automatically via Shopify to customer’s original payment method.'}
                  </div>
                </div>

                {!isReceived && <PickupActionButtons item={ret} orderName={order.shopifyOrderName} />}

                {isReceived && (
                  <div>
                    {isCod ? (
                      <button type="button" className="button button-secondary button-small" onClick={onOpenPayments}>
                        Record Manual Bank Transfer
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="button button-primary button-small"
                        disabled={processingId === ret.id}
                        onClick={() => handleProcessRefund(ret)}
                      >
                        {processingId === ret.id ? 'Processing Refund…' : 'Approve QC & Issue Shopify Refund'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function ReturnForm({
  order,
  items,
  selected,
  setSelected,
  reason,
  setReason,
  returnTracking,
  setReturnTracking,
  carrier,
  setCarrier,
  loading,
  onSubmit,
  onOpenExchange,
}: {
  onOpenExchange?: () => void
  order: Order
  items: OrderItem[]
  selected: Record<number, number>
  setSelected: (value: Record<number, number>) => void
  reason: string
  setReason: (value: string) => void
  returnTracking: string
  setReturnTracking: (value: string) => void
  carrier: string
  setCarrier: (value: string) => void
  loading: boolean
  onSubmit: () => void
}) {
  const [linkExisting, setLinkExisting] = useState(false)
  const allReturns = (order.returns || []).filter((row) => row.returnStatus !== 'CANCELLED')
  const active = allReturns.find((row) => !['REFUNDED'].includes(row.returnStatus))
  const delivered = hasCustomerDelivery(order)
  const forwardAwb = order.shipment?.waybillNumber

  // Calculate remaining unreturned quantities
  const returnedQtyByItem = new Map<number, number>()
  for (const ret of allReturns) {
    for (const item of ret.items || []) {
      if (item.orderItemId) {
        returnedQtyByItem.set(item.orderItemId, (returnedQtyByItem.get(item.orderItemId) || 0) + (item.quantity || 1))
      }
    }
  }
  const availableItems = items.filter((item) => {
    const returnedCount = returnedQtyByItem.get(item.id) || 0
    return item.quantity > returnedCount
  })

  if (!allReturns.length && !delivered) return (
    <Panel className="order-return-eligibility" id="return-panel">
      <PanelHeading
        title="Returns & reverse pickup"
        action={<span className="shopify-pill shopify-pill-neutral">Locked until delivered</span>}
      />
      <div className="order-eligibility-message">
        <span className="order-eligibility-icon" aria-hidden="true"><Icon name="return" size={20} /></span>
        <div>
          <h3>Customer delivery required</h3>
          <p>A reverse pickup becomes available after the customer receives the parcel. In-transit and RTO shipments cannot start a customer return.</p>
          {forwardAwb && <p>Forward AWB: <strong className="mono">{forwardAwb}</strong></p>}
        </div>
        <ul className="order-eligibility-checklist" aria-label="Return eligibility steps">
          <li className="is-done"><span aria-hidden="true">✓</span>Order placed &amp; recorded</li>
          <li className="is-pending"><span aria-hidden="true">2</span>Customer delivery confirmed (required)</li>
          <li className="is-upcoming"><span aria-hidden="true">3</span>Within 7-day return window</li>
        </ul>
      </div>
    </Panel>
  )

  return (
    <Panel className="return-form-panel" id="return-panel">
      <PanelHeading
        eyebrow="Reverse logistics"
        title={allReturns.length ? 'Returns & reverse pickups' : 'Create reverse pickup'}
      />

      {allReturns.length > 0 && (
        <div className={`order-return-records ${!active && availableItems.length ? 'has-form' : ''}`}>
          {allReturns.map((ret) =>
            ret.isExchange ? (
              <ActiveExchangeCard key={ret.id} record={ret} orderName={order.shopifyOrderName} />
            ) : (
              <ActiveReturnCard key={ret.id} record={ret} order={order} />
            )
          )}
        </div>
      )}

      {active ? null : availableItems.length > 0 ? (
        <div className={allReturns.length ? 'order-return-new has-records' : 'order-return-new'}>
          {allReturns.length > 0 && (
            <div className="order-return-new-head">
              <h4>
                Initiate Return for Remaining Item(s)
              </h4>
              <span>
                {availableItems.length} item{availableItems.length > 1 ? 's' : ''} available to return
              </span>
            </div>
          )}

          <p className="panel-description">
            This opens a Shopify return on the order and books the reverse pickup the way Delhivery ONE “Initiate Return” does: same sale order id, the delivered forward AWB as the reference, and the return location set to the Surat warehouse. Delhivery assigns the reverse waybill. Pickup and transit update from carrier scans.
          </p>

          <div className="order-exchange-callout">
            <div>
              <strong>Customer wants to change size?</strong>
              <p>Schedule reverse pickup of old size & dispatch replacement size via Velocity.</p>
            </div>
            <button
              type="button"
              className="button button-secondary button-small"
              onClick={() => onOpenExchange?.()}
            >
              <Icon name="refresh" size={14} />
              <span>Exchange Size</span>
            </button>
          </div>

          {forwardAwb ? (
            <div className="reverse-forward-link">
              <span>Forward AWB</span>
              <strong className="mono">{forwardAwb}</strong>
              <span className={delivered ? 'is-ready' : 'is-wait'}>{delivered ? 'Delivered' : order.status.replace(/_/g, ' ').toLowerCase()}</span>
            </div>
          ) : (
            <p className="field-hint">This order has no forward Delhivery AWB yet, so a reverse pickup cannot be tied to it.</p>
          )}

          {availableItems.length ? (
            <div className="return-items">
              {availableItems.map((item) => {
                const maxQty = item.quantity - (returnedQtyByItem.get(item.id) || 0)
                const quantity = selected[item.id] ?? 0
                return (
                  <div className={`return-item ${quantity ? 'selected' : ''}`} key={item.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={quantity > 0}
                        onChange={(event) => setSelected({ ...selected, [item.id]: event.target.checked ? 1 : 0 })}
                      />
                      <span>
                        {item.title}
                        <small>
                          <span className="sku-badge">{item.sku || 'No SKU'}</span>
                          {' · '}{maxQty} available
                        </small>
                      </span>
                    </label>
                    {quantity > 0 && (
                      <input
                        className="quantity-input"
                        aria-label={`Quantity for ${item.title}`}
                        type="number"
                        min={1}
                        max={maxQty}
                        value={quantity}
                        onChange={(event) =>
                          setSelected({
                            ...selected,
                            [item.id]: Math.max(1, Math.min(maxQty, Number(event.target.value) || 1)),
                          })
                        }
                      />
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            <p className="field-hint">No returnable items remaining on this order.</p>
          )}

          <div className="reason-chips" role="group" aria-label="Return reason">
            {RETURN_REASONS.map((preset) => (
              <button
                type="button"
                key={preset}
                className={reason === preset ? 'is-selected' : ''}
                onClick={() => setReason(preset)}
              >
                {preset}
              </button>
            ))}
          </div>

          <FormField label="Return reason">
            <textarea
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="What should the pickup executive know?"
              rows={2}
            />
          </FormField>

          {linkExisting ? (
            <ol className="reverse-steps">
              <li>Links the manually provided reverse AWB to this order.</li>
              <li>Tracking updates will sync scans from the carrier.</li>
              <li>Refund still waits for warehouse QC upon delivery.</li>
            </ol>
          ) : (
            <ol className="reverse-steps">
              <li>{carrier === 'Velocity' ? 'Velocity' : 'Delhivery'} manifests a reverse AWB against {forwardAwb || 'this order'}.</li>
              <li>The customer pickup is scheduled by {carrier === 'Velocity' ? 'Velocity' : 'Delhivery'}. A warehouse pickup request is not used for returns.</li>
              <li>Scans move the return the same way a forward shipment moves. Refund still waits for warehouse QC.</li>
            </ol>
          )}

          <button type="button" className="reverse-link-toggle" onClick={() => {
            setLinkExisting((value) => !value)
            if (linkExisting) {
              setCarrier('Velocity')
              setReturnTracking('')
            } else {
              setCarrier('Other')
            }
          }}>
            {linkExisting ? 'Use automatic Velocity pickup' : 'Link an AWB that already exists'}
          </button>

          {!linkExisting ? (
            <div className="reverse-partner-select">
              <FormField label="Reverse Logistics Partner">
                <select value={carrier} onChange={(event) => setCarrier(event.target.value)}>
                  <option value="Velocity">Velocity (Primary Aggregator · Recommended)</option>
                  <option value="Delhivery">Delhivery Direct</option>
                  <option value="Other">Other Carrier</option>
                </select>
              </FormField>
            </div>
          ) : (
            <div className="reverse-manual">
              <FormField label="Carrier">
                <select value={carrier} onChange={(event) => setCarrier(event.target.value)}>
                  <option value="Velocity">Velocity</option>
                  <option value="Delhivery">Delhivery</option>
                  <option value="Other">Other carrier</option>
                </select>
              </FormField>
              <FormField label="Existing return AWB">
                <input
                  value={returnTracking}
                  onChange={(event) => setReturnTracking(event.target.value)}
                  placeholder="Return AWB Number"
                />
              </FormField>
            </div>
          )}

          <Button className="button-primary full-button" loading={loading} disabled={!availableItems.length || !delivered} onClick={onSubmit}>
            <Icon name="return" size={16} />
            Create reverse pickup
          </Button>
          {!delivered ? <p className="field-hint">Available once the forward shipment is delivered.</p> : null}
        </div>
      ) : allReturns.length > 0 ? (
        <div className="order-return-done">
          ✓ All eligible items from this order have been returned and processed.
        </div>
      ) : null}
    </Panel>
  )
}

function ActiveReturnCard({ record, order }: { record: ReturnRecord; order?: Order }) {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [reason, setReason] = useState(record.returnReason || 'Others')
  const [saving, setSaving] = useState(false)
  const [refunding, setRefunding] = useState(false)
  const editable = ['INITIATED', 'PICKUP_SCHEDULED'].includes(record.returnStatus)

  const isReceived = record.returnStatus === 'RECEIVED' || record.returnStatus === 'QC_APPROVED' || Boolean(record.receivedAt)
  const isRefunded = record.refundStatus === 'PROCESSED' || record.returnStatus === 'REFUNDED'
  const isCod = order ? (order.paymentMethod === 'COD' || /cash/i.test(order.paymentGateway || '')) : false
  const returnedItems = record.items || []

  const handleProcessRefund = async () => {
    if (isCod) {
      toast.toast('error', 'COD orders require manual bank transfer. Please record details under Financial Audit.')
      return
    }
    const confirmed = window.confirm(
      `Approve QC and issue Shopify automatic refund for Return AWB ${record.returnWaybillNumber || '#' + record.id}?`
    )
    if (!confirmed) return
    setRefunding(true)
    try {
      const res = await api.post(`/api/returns/${record.id}/refund`, { approveQc: true })
      if (res.data.success) {
        toast.toast('success', `Refund of ₹${res.data.refundAmount} issued successfully on Shopify! (ID: ${res.data.shopifyRefundId || 'Confirmed'})`)
        await queryClient.invalidateQueries({ queryKey: ['order', String(record.orderId)] })
        await queryClient.invalidateQueries({ queryKey: ['returns'] })
      } else {
        toast.toast('error', res.data.error || 'Refund failed')
      }
    } catch (err: any) {
      toast.toast('error', apiError(err))
    } finally {
      setRefunding(false)
    }
  }

  const saveReason = async () => {
    setSaving(true)
    try {
      const res = await api.patch(`/api/returns/${record.id}/reason`, { returnReason: reason })
      toast.toast(
        'success',
        res.data.delhiveryUpdated
          ? `Reason updated on Delhivery as ${res.data.delhiveryReason}.`
          : `Reason saved. ${res.data.delhiveryError || 'Delhivery keeps the reason from when the reverse pickup was created.'}`
      )
      await queryClient.invalidateQueries({ queryKey: ['order', String(record.orderId)] })
      await queryClient.invalidateQueries({ queryKey: ['returns'] })
    } catch (error) {
      toast.toast('error', apiError(error))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="active-return-card">
      <div className="order-return-record-top">
        <div className="order-return-record-id">
          <span className="eyebrow">{isRefunded ? "Return Settled & Refunded" : "Reverse in progress"}</span>
          <strong className="mono order-return-awb-strong">{record.returnWaybillNumber || 'Waybill pending'}</strong>
          <p className="order-return-meta">
            {record.pickupAutomatic
              ? `Customer pickup was scheduled by ${record.carrier || 'the carrier'}. Status follows carrier scans.`
              : 'This return is linked to an existing waybill.'}
            {record.forwardWaybill ? ` Forward AWB ${record.forwardWaybill}.` : ''}
            {record.shopifyReturnId ? ` Shopify return ${record.shopifyReturnId.split('/').pop()}.` : ''}
          </p>
          <p className="order-return-meta">
            Reason: <strong>{record.returnReason}</strong>
            {record.receivedAt && ` · Received at warehouse: ${formatDate(record.receivedAt)}`}
          </p>
          {editable ? (
            <div className="order-return-reason-edit">
              <select value={reason} onChange={(event) => setReason(event.target.value)} aria-label="Update return reason">
                {(RETURN_REASONS.includes(record.returnReason) ? RETURN_REASONS : [record.returnReason, ...RETURN_REASONS]).map((preset) => (
                  <option key={preset} value={preset}>{preset}</option>
                ))}
              </select>
              <button type="button" className="btn-pack" disabled={saving || reason === record.returnReason} onClick={saveReason}>
                {saving ? 'Saving…' : 'Update reason'}
              </button>
            </div>
          ) : null}
        </div>
        <div className="order-return-chips is-stacked">
          <StatusBadge status={record.returnStatus} />
          {record.trackingStatus ? <span className="order-return-meta">{record.trackingStatus}{record.trackingLocation ? ` · ${record.trackingLocation}` : ''}</span> : null}
        </div>
      </div>

      {returnedItems.length > 0 && (
        <div className="order-return-items">
          <div className="order-return-label">
            Returned Items ({returnedItems.length})
          </div>
          {returnedItems.map((item) => {
            const orderItem = item.orderItem || (order?.items || []).find((i) => i.id === item.orderItemId)
            return (
              <div key={item.id} className="order-return-item">
                <div className="order-return-item-main">
                  {orderItem?.imageUrl && (
                    <img src={orderItem.imageUrl} alt="" />
                  )}
                  <span className="order-return-item-title">{orderItem?.title || 'Returned Item'} {orderItem?.variantTitle && `(${orderItem.variantTitle})`}</span>
                </div>
                <strong className="mono order-return-item-qty">{item.quantity} pc{item.quantity > 1 ? 's' : ''}</strong>
              </div>
            )
          })}
        </div>
      )}

      {isRefunded && order ? (
        <RefundDetailsCard order={order} returnRecord={record} compact />
      ) : (
        <div className={`order-return-status ${isRefunded ? 'is-refunded' : isReceived ? 'is-received' : ''}`}>
          {isRefunded ? (
            <div>
              <div className="order-return-status-title">
                <Icon name="check" size={15} />
                <span>Refund Processed: {formatMoney(record.refundAmount || 0)}</span>
              </div>
              <div className="order-return-status-desc">
                {record.refundRrn && <span>RRN: <strong className="mono">{record.refundRrn}</strong> · </span>}
                {record.refundArn && <span>ARN: <strong className="mono">{record.refundArn}</strong> · </span>}
                {record.shopifyRefundId && <span>Shopify Refund ID: <strong className="mono">{record.shopifyRefundId}</strong> · </span>}
                {record.refundProcessedAt && <span>Date: {formatDate(record.refundProcessedAt)}</span>}
              </div>
            </div>
          ) : (
            <>
              <div>
                <div className="order-return-status-title">
                  {isReceived ? 'Return Received at Warehouse · Refund Pending' : 'Return in Transit'}
                </div>
                <div className="order-return-status-desc">
                  {isCod
                    ? 'COD Order: Transfer refund manually to customer UPI/Bank.'
                    : 'Prepaid Order: Automatic refund will credit customer payment source.'}
                </div>
              </div>
              {!isReceived && <PickupActionButtons item={record} orderName={order?.shopifyOrderName} />}
              {isReceived && !isCod && (
                <button
                  type="button"
                  className="button button-primary button-small"
                  disabled={refunding}
                  onClick={handleProcessRefund}
                >
                  {refunding ? 'Refunding…' : 'Approve QC & Issue Refund'}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

function ExchangeModal({
  order,
  isOpen,
  onClose,
  onSuccess,
}: {
  order: Order
  isOpen: boolean
  onClose: () => void
  onSuccess: () => void
}) {
  const toast = useToast()
  const [exchangeType, setExchangeType] = useState<'SIZE' | 'SKU'>('SIZE')
  const [selectedItemId, setSelectedItemId] = useState<number>(order.items?.[0]?.id || 0)
  const [selectedVariantId, setSelectedVariantId] = useState<string>('')
  const [reason, setReason] = useState<string>('Size mismatch')
  const [carrier, setCarrier] = useState<string>('Velocity')
  const [dispatchMode, setDispatchMode] = useState<'IMMEDIATE' | 'ON_PICKUP'>('ON_PICKUP')
  const [loadingOptions, setLoadingOptions] = useState(false)
  const [exchangeOptions, setExchangeOptions] = useState<any[]>([])
  const [submitting, setSubmitting] = useState(false)

  // SKU change search and dropdown state
  const [skuQuery, setSkuQuery] = useState('')
  const [skuResults, setSkuResults] = useState<SkuListingOption[]>([])
  const [loadingSkus, setLoadingSkus] = useState(false)
  const [selectedSkuOption, setSelectedSkuOption] = useState<SkuListingOption | null>(null)
  const [showDropdown, setShowDropdown] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowDropdown(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  useEffect(() => {
    if (!isOpen) return
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onClose()
    }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [isOpen, submitting, onClose])

  useEffect(() => {
    if (!isOpen) return
    let cancelled = false
    setLoadingOptions(true)
    api.get(`/api/orders/${order.id}/exchange-options`)
      .then((res) => {
        if (!cancelled && res.data?.items) {
          setExchangeOptions(res.data.items)
          const firstItem = res.data.items[0]
          if (firstItem) {
            setSelectedItemId(firstItem.orderItemId)
            const firstAvailable = firstItem.availableVariants?.[0]
            if (firstAvailable) setSelectedVariantId(firstAvailable.id)
          }
        }
      })
      .catch((err) => {
        if (!cancelled) toast.toast('error', apiError(err))
      })
      .finally(() => {
        if (!cancelled) setLoadingOptions(false)
      })
    return () => { cancelled = true }
  }, [isOpen, order.id])

  // Debounced search for SKU change autocomplete
  useEffect(() => {
    if (exchangeType !== 'SKU') {
      setLoadingSkus(false)
      return
    }
    const trimmed = skuQuery.trim()
    if (trimmed.length < 2) {
      setSkuResults([])
      setShowDropdown(false)
      setLoadingSkus(false)
      return
    }
    let active = true
    setLoadingSkus(true)
    const timer = setTimeout(async () => {
      try {
        const items = await searchExchangeSkus(trimmed)
        if (active) {
          setSkuResults(items)
          setShowDropdown(true)
        }
      } catch {
        if (active) setSkuResults([])
      } finally {
        if (active) setLoadingSkus(false)
      }
    }, 250)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [skuQuery, exchangeType])

  if (!isOpen) return null

  const isDelivered =
    order.status === 'DELIVERED' ||
    Boolean(order.deliveredAt) ||
    order.shipment?.status === 'DELIVERED' ||
    (/delivered/i.test(order.shipment?.trackingStatus || '') && !/undeliver/i.test(order.shipment?.trackingStatus || ''))

  const currentItemOptions = exchangeOptions.find((o) => o.orderItemId === selectedItemId) || exchangeOptions[0]
  const currentItem = order.items?.find((i) => i.id === selectedItemId) || order.items?.[0]
  const selectedVariant = currentItemOptions?.availableVariants?.find((v: any) => v.id === selectedVariantId)
  const isSkuExchange = exchangeType === 'SKU'
  const isFormValid = isDelivered && (isSkuExchange ? Boolean(selectedSkuOption?.sku) : Boolean(selectedVariantId && !loadingOptions))

  const handleSubmit = async () => {
    if (isSkuExchange) {
      if (!selectedSkuOption) {
        toast.toast('error', 'Please search and select a replacement SKU from listings.')
        return
      }
    } else {
      if (!selectedItemId || !selectedVariantId) {
        toast.toast('error', 'Please select the item and the replacement size.')
        return
      }
    }
    setSubmitting(true)
    try {
      const payload = {
        returnOrderItemId: selectedItemId,
        returnQuantity: 1,
        returnReason: reason,
        exchangeType,
        exchangeVariantId: isSkuExchange ? (selectedSkuOption?.variantId || undefined) : selectedVariantId,
        exchangeSku: isSkuExchange ? selectedSkuOption?.sku : (selectedVariant?.sku || currentItem?.sku),
        exchangeTitle: isSkuExchange
          ? `${selectedSkuOption?.title}${selectedSkuOption?.variantTitle && selectedSkuOption?.variantTitle !== 'Default Title' ? ` (${selectedSkuOption?.variantTitle})` : ''}`
          : (selectedVariant?.title || 'Replacement Size'),
        dispatchMode,
        carrierName: carrier,
      }
      const res = await api.post(`/api/orders/${order.id}/exchange`, payload)
      toast.toast('success', `Exchange created! Reverse AWB: ${res.data.returnWaybill}${res.data.exchangeForwardAwb ? ` · Forward AWB: ${res.data.exchangeForwardAwb}` : ''}`)
      onSuccess()
      onClose()
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => !submitting && onClose()}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={isSkuExchange ? 'Create SKU Exchange' : 'Create Size Exchange'} onClick={(e) => e.stopPropagation()} style={{ maxWidth: '580px' }}>
        <div className="modal-header">
          <div className="modal-header-left">
            <div className="modal-icon-badge info">
              <Icon name="refresh" size={20} />
            </div>
            <div>
              <h3 className="modal-title">{isSkuExchange ? 'Create SKU / Product Exchange' : 'Create Size Exchange'}</h3>
              <p className="modal-desc">
                {isSkuExchange
                  ? `Schedule reverse pickup & dispatch replacement SKU for ${order.shopifyOrderName}.`
                  : `Schedule reverse pickup & dispatch replacement size for ${order.shopifyOrderName}.`}
              </p>
            </div>
          </div>
          <button type="button" className="modal-close-btn" aria-label="Close modal" disabled={submitting} onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Exchange Mode Switcher */}
          <div className="exchange-mode-tabs" role="group" aria-label="Exchange mode">
            <button
              type="button"
              aria-pressed={exchangeType === 'SIZE'}
              className={`exchange-mode-tab ${exchangeType === 'SIZE' ? 'is-active' : ''}`}
              onClick={() => setExchangeType('SIZE')}
            >
              Size exchange (same product)
            </button>
            <button
              type="button"
              aria-pressed={exchangeType === 'SKU'}
              className={`exchange-mode-tab ${exchangeType === 'SKU' ? 'is-active' : ''}`}
              onClick={() => setExchangeType('SKU')}
            >
              SKU / product change
            </button>
          </div>

          {!isDelivered && (
            <div style={{ padding: '10px 14px', borderRadius: 'var(--radius-md)', background: 'var(--tone-warning-bg)', border: '1px solid var(--tone-warning-border)', color: 'var(--tone-warning-fg)', fontSize: '13px', lineHeight: 1.4 }}>
              <strong>Notice:</strong> Order status is currently <strong>{order.status}</strong>. Logistics courier exchange requires the parcel to be delivered to the customer first.
            </div>
          )}

          <FormField label="Item to Return (Old Item)">
            <select
              className="input-select"
              value={selectedItemId}
              onChange={(e) => {
                const id = Number(e.target.value)
                setSelectedItemId(id)
                const opt = exchangeOptions.find((o) => o.orderItemId === id)
                if (opt?.availableVariants?.[0]) setSelectedVariantId(opt.availableVariants[0].id)
              }}
              disabled={submitting || (order.items?.length || 0) <= 1}
              style={{ width: '100%' }}
            >
              {(order.items || []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title} {item.variantTitle ? `(${item.variantTitle})` : ''} — SKU: {item.sku || 'N/A'} (₹{item.price})
                </option>
              ))}
            </select>
          </FormField>

          {/* Mode 1: Size Exchange */}
          {exchangeType === 'SIZE' && (
            <FormField label="Replacement Size to Dispatch (New)">
              {loadingOptions ? (
                <p className="cell-muted" style={{ padding: '8px 0' }}>Loading available sizes from Shopify...</p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '4px' }}>
                  {(currentItemOptions?.availableVariants || []).map((v: any) => {
                    const isSelected = v.id === selectedVariantId
                    const isCurrent = currentItem?.variantTitle && (v.title.toLowerCase() === currentItem.variantTitle.toLowerCase() || v.sku === currentItem.sku)
                    return (
                      <button
                        type="button"
                        key={v.id}
                        onClick={() => setSelectedVariantId(v.id)}
                        className={`button ${isSelected ? 'button-primary' : 'button-secondary'}`}
                        style={{
                          padding: '6px 14px',
                          fontSize: '13px',
                          fontWeight: 600,
                          ...(isCurrent && !isSelected ? { opacity: 0.65 } : {})
                        }}
                        title={isCurrent ? 'Current size on order' : `Switch to size ${v.title}`}
                      >
                        {v.title} {isCurrent ? '(Current)' : ''}
                      </button>
                    )
                  })}
                </div>
              )}
            </FormField>
          )}

          {/* Mode 2: SKU / Product Change with Autocomplete */}
          {exchangeType === 'SKU' && (
            <FormField label="Replacement SKU / Product (Search Listings)">
              {selectedSkuOption ? (
                <div className="exchange-selected-sku">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span className="mono exchange-sku-chip">
                        {selectedSkuOption.sku}
                      </span>
                      {selectedSkuOption.price ? (
                        <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--tone-success-fg)' }}>
                          ₹{selectedSkuOption.price}
                        </span>
                      ) : null}
                      {typeof selectedSkuOption.inventoryQuantity === 'number' && (
                        <span style={{
                          fontSize: '12px',
                          padding: '1px 6px',
                          borderRadius: 'var(--radius-sm)',
                          background: selectedSkuOption.inventoryQuantity > 0 ? 'var(--tone-success-bg)' : 'var(--tone-danger-bg)',
                          color: selectedSkuOption.inventoryQuantity > 0 ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)',
                          fontWeight: 600
                        }}>
                          {selectedSkuOption.inventoryQuantity > 0 ? `In Stock (${selectedSkuOption.inventoryQuantity})` : 'Out of Stock'}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '13px', fontWeight: 600, color: 'var(--ink)', marginTop: '4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {selectedSkuOption.title} {selectedSkuOption.variantTitle && selectedSkuOption.variantTitle !== 'Default Title' ? `(${selectedSkuOption.variantTitle})` : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="button button-secondary button-small"
                    onClick={() => {
                      setSelectedSkuOption(null)
                      setSkuQuery('')
                    }}
                  >
                    Change SKU
                  </button>
                </div>
              ) : (
                <div ref={dropdownRef} style={{ position: 'relative' }}>
                  <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                    <input
                      type="text"
                      className="input-text"
                      placeholder="Type partial SKU (e.g. 26YOU, TEE) or title to search listings…"
                      value={skuQuery}
                      onChange={(e) => {
                        setSkuQuery(e.target.value)
                        setShowDropdown(true)
                      }}
                      onFocus={() => {
                        if (skuResults.length > 0) setShowDropdown(true)
                      }}
                      disabled={submitting}
                      style={{ width: '100%', paddingRight: '36px' }}
                      autoComplete="off"
                    />
                    {loadingSkus && (
                      <div style={{ position: 'absolute', right: '12px', top: '50%', transform: 'translateY(-50%)', color: 'var(--tone-info-fg)', fontSize: '12px', pointerEvents: 'none' }}>
                        <span className="spin" style={{ display: 'inline-flex' }}>
                          <Icon name="refresh" size={14} />
                        </span>
                      </div>
                    )}
                  </div>

                  {showDropdown && (
                    <div className="exchange-sku-dropdown">
                      {skuResults.length === 0 ? (
                        <div style={{ padding: '12px 14px', fontSize: '13px', color: 'var(--muted)', textAlign: 'center' }}>
                          {loadingSkus ? 'Searching product listings…' : skuQuery.trim().length < 2 ? 'Type at least 2 characters…' : 'No matching SKUs found in listings.'}
                        </div>
                      ) : (
                        skuResults.map((item) => (
                          <button
                            type="button"
                            key={`${item.variantId || ''}-${item.sku}`}
                            className="exchange-sku-option"
                            onClick={() => {
                              setSelectedSkuOption(item)
                              setShowDropdown(false)
                            }}
                          >
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                <span className="mono exchange-sku-chip-subtle">
                                  {item.sku}
                                </span>
                                {item.variantTitle && item.variantTitle !== 'Default Title' && (
                                  <span style={{ fontSize: '12px', color: 'var(--muted)', fontWeight: 600 }}>
                                    Size: {item.variantTitle}
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: '13px', color: 'var(--ink)', marginTop: '2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {item.title}
                              </div>
                            </div>
                            <div style={{ textAlign: 'right', flexShrink: 0 }}>
                              {item.price ? (
                                <div style={{ fontSize: '12px', fontWeight: 600, color: 'var(--tone-success-fg)' }}>
                                  ₹{item.price}
                                </div>
                              ) : null}
                              {typeof item.inventoryQuantity === 'number' && (
                                <div style={{ fontSize: '12px', color: item.inventoryQuantity > 0 ? 'var(--tone-success-fg)' : 'var(--tone-danger-fg)' }}>
                                  {item.inventoryQuantity > 0 ? `${item.inventoryQuantity} left` : 'Out of stock'}
                                </div>
                              )}
                            </div>
                          </button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </FormField>
          )}

          <FormField label="Exchange Reason">
            <select
              className="input-select"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              disabled={submitting}
              style={{ width: '100%' }}
            >
              <option value="Size mismatch">Size mismatch / Wrong size</option>
              <option value="Exchange with another design/SKU">Exchange with another design/SKU</option>
              <option value="Customer preferred different style">Customer preferred different style</option>
              <option value="Size too small">Size too small</option>
              <option value="Size too large">Size too large</option>
              <option value="Fit unsatisfactory">Fit unsatisfactory</option>
              <option value="Defective piece">Defective piece (Exchange)</option>
              <option value="Others">Other</option>
            </select>
          </FormField>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <FormField label="Logistics Carrier">
              <select
                className="input-select"
                value={carrier}
                onChange={(e) => setCarrier(e.target.value)}
                disabled={submitting}
                style={{ width: '100%' }}
              >
                <option value="Velocity">Velocity (Recommended)</option>
                <option value="Delhivery">Delhivery</option>
              </select>
            </FormField>

            <FormField label="Dispatch Strategy">
              <select
                className="input-select"
                value={dispatchMode}
                onChange={(e) => setDispatchMode(e.target.value as any)}
                disabled={submitting}
                style={{ width: '100%' }}
              >
                <option value="ON_PICKUP">After Return Pickup (Recommended)</option>
                <option value="IMMEDIATE">Immediate Dispatch</option>
              </select>
            </FormField>
          </div>

          <div style={{ padding: '10px 14px', borderRadius: 'var(--radius-md)', background: 'var(--surface-elevated)', border: '1px solid var(--line)', fontSize: '12px', color: 'var(--muted)', lineHeight: 1.5 }}>
            <strong style={{ color: 'var(--ink)', display: 'block', marginBottom: '2px' }}>How this exchange works:</strong>
            1. <strong>Reverse Leg:</strong> {carrier} books a doorstep pickup from the customer to Surat Warehouse.<br />
            2. <strong>Forward Order (&lt;OrderID&gt;-EX-FWD at ₹0):</strong> {dispatchMode === 'ON_PICKUP' ? 'Waits until original return pickup is scanned, then creates the ₹0 replacement order in Shopify and places it in the Dispatch tab.' : (isSkuExchange ? 'Creates the ₹0 replacement SKU order in Shopify and manifests a fresh shipping label immediately.' : 'Creates the ₹0 replacement size order in Shopify and manifests a fresh shipping label immediately.')}<br />
            3. <strong>Shopify &amp; Dispatch:</strong> Linked without refunding, with sale amount ₹0.
          </div>
        </div>

        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '16px' }}>
          <button type="button" className="button button-secondary" disabled={submitting} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button button-primary"
            disabled={submitting || !isFormValid}
            onClick={handleSubmit}
          >
            {submitting ? 'Creating Exchange…' : isSkuExchange ? 'Confirm SKU Exchange' : 'Confirm Size Exchange'}
          </button>
        </div>
      </div>
    </div>
  )
}

function ActiveExchangeCard({ record, orderName }: { record: ReturnRecord; orderName?: string }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [provisioning, setProvisioning] = useState(false)
  const forwardDelivered = record.exchangeForwardStatus === 'DELIVERED'
  const reversePickedUp = Boolean(record.pickedUpAt) || ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'QC_PENDING', 'QC_APPROVED'].includes(record.returnStatus)
  const reverseDelivered = record.returnStatus === 'RECEIVED' || record.returnStatus === 'QC_APPROVED'
  const exchangeOrderName = `${(orderName || '').replace(/^#/, '')}-EX-FWD`
  const isSkuExchange = record.exchangeType === 'SKU'
  const hasForwardOrderInDispatch = record.exchangeForwardStatus === 'READY_FOR_DISPATCH' || Boolean(record.exchangeForwardAwb)
  const handleManualProvision = async () => {
    setProvisioning(true)
    try {
      const res = await provisionExchangeForwardOrder(record.id)
      toast.toast('success', `Created ${res.exchangeOrderName || exchangeOrderName} in Shopify & Dispatch tab.`)
      await queryClient.invalidateQueries({ queryKey: ['order'] })
      await queryClient.invalidateQueries({ queryKey: ['orders'] })
      await queryClient.invalidateQueries({ queryKey: ['returns'] })
    } catch (err) {
      toast.toast('error', apiError(err))
    } finally {
      setProvisioning(false)
    }
  }
  return (
    <div className="active-return-card is-exchange">
      <div>
        <div className="order-return-chips">
          <span className="tone-chip tone-chip-purple">
            {isSkuExchange ? 'SKU Exchange in Progress' : 'Size Exchange in Progress'}
          </span>
          {record.exchangeTitle && (
            <span className="order-return-meta">
              Replacement: <strong>{record.exchangeTitle}</strong> {record.exchangeSku ? `(${record.exchangeSku})` : ''}
            </span>
          )}
        </div>

        <div className="split-layout-2 order-exchange-legs">
          <div>
            <div className="order-return-label">1. Reverse Pickup (Old Item)</div>
            <div style={{ marginTop: '4px' }}>
              <strong className="mono" style={{ fontSize: '13px', color: 'var(--ink)' }}>{record.returnWaybillNumber || 'Pending AWB'}</strong>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                Status: <span style={{ fontWeight: 600, color: reverseDelivered ? 'var(--tone-success-fg)' : 'var(--tone-warning-fg)' }}>{record.trackingStatus || record.returnShipmentStatus || record.returnStatus}</span>
              </div>
            </div>
            {record.returnWaybillNumber && (
              <a
                href={carrierTrackingUrl(record.carrier || 'Velocity', record.returnWaybillNumber)}
                target="_blank"
                rel="noopener noreferrer"
                className="button button-secondary"
                style={{ marginTop: '8px', fontSize: '12px', padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
              >
                <Icon name="route" size={13} />
                <span>Track Reverse</span>
              </a>
            )}
          </div>

          <div>
            <div className="order-return-label">2. Forward Dispatch (Replacement)</div>
            <div style={{ marginTop: '4px' }}>
              <strong className="mono" style={{ fontSize: '13px', color: 'var(--ink)' }}>
                {record.exchangeForwardAwb || (hasForwardOrderInDispatch ? `${exchangeOrderName} (In Dispatch tab)` : 'Awaiting Return Pickup')}
              </strong>
              <div style={{ fontSize: '12px', color: 'var(--ink-secondary)', marginTop: '2px' }}>
                Status: <span style={{ fontWeight: 600, color: forwardDelivered ? 'var(--tone-success-fg)' : hasForwardOrderInDispatch ? 'var(--tone-info-fg)' : 'var(--tone-warning-fg)' }}>
                  {record.exchangeForwardStatus === 'READY_FOR_DISPATCH' ? 'In Dispatch tab (₹0 Shopify order created)' : record.exchangeForwardStatus || 'PENDING'}
                </span>
              </div>
            </div>
            <div style={{ display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' }}>
              {record.exchangeForwardAwb && (
                <a
                  href={carrierTrackingUrl(record.carrier || 'Velocity', record.exchangeForwardAwb)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="button button-secondary"
                  style={{ fontSize: '12px', padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                >
                  <Icon name="route" size={13} />
                  <span>Track Forward</span>
                </a>
              )}
              {record.exchangeLabelUrl && (
                <a
                  href={record.exchangeLabelUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="button button-primary"
                  style={{ fontSize: '12px', padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                >
                  <Icon name="download" size={13} />
                  <span>Print Label</span>
                </a>
              )}
              {reversePickedUp && (!record.exchangeForwardStatus || record.exchangeForwardStatus === 'PENDING') && (
                <Button
                  type="button"
                  className="button-primary"
                  loading={provisioning}
                  disabled={provisioning}
                  onClick={handleManualProvision}
                  style={{ fontSize: '12px', padding: '4px 10px' }}
                >
                  <Icon name="package" size={13} />
                  <span>Create in Shopify & Dispatch</span>
                </Button>
              )}
            </div>
            {hasForwardOrderInDispatch && (
              <div style={{ marginTop: '8px', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span style={{ color: 'var(--muted)' }}>Exchange Order:</span>
                <Link
                  to={`/orders?search=${encodeURIComponent(exchangeOrderName)}`}
                  className="link-primary"
                  style={{ fontWeight: 600, color: 'var(--tone-purple-fg)', textDecoration: 'underline' }}
                >
                  {exchangeOrderName}
                </Link>
                <span
                  className={`micro-badge ${forwardDelivered ? 'micro-badge-emerald' : record.exchangeForwardStatus === 'IN_TRANSIT' ? 'micro-badge-purple' : 'micro-badge-emerald'}`}
                  style={{ fontSize: '12px' }}
                >
                  {forwardDelivered ? 'Delivered' : record.exchangeForwardStatus === 'IN_TRANSIT' ? 'In Transit' : record.exchangeForwardStatus === 'READY_FOR_DISPATCH' ? 'In Dispatch Tab' : 'Ready to Ship'}
                </span>
              </div>
            )}
          </div>
        </div>

        <p className="cell-muted" style={{ marginTop: '8px' }}>
          Carrier: <strong>{record.carrier || 'Velocity'}</strong> · Reason: {record.returnReason}
          {record.shopifyReturnId ? ` · Shopify Return: ${record.shopifyReturnId.split('/').pop()}` : ''}
        </p>
      </div>
    </div>
  )
}
