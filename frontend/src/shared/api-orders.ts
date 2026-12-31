import { api } from './api-client'
import type { OrderListMetrics } from '../../../src/modules/orders/order-list'
import type {
  CarrierPriority,
  CodSummary,
  Order,
  OrderStatus,
  PackingVideo,
  PaymentDetails,
  PaymentSummary,
  ReturnRecord,
} from './types'
export interface GetOrdersParams {
  status?: OrderStatus | ''
  tab?: string
  gateway?: string
  paymentMethod?: string
  search?: string
  filter?: string
  limit?: number
  offset?: number
}

export async function getOrders(paramsOrStatus?: OrderStatus | '' | GetOrdersParams): Promise<Order[]> {
  const params: Record<string, string> = {}
  if (typeof paramsOrStatus === 'string') {
    if (paramsOrStatus) params.status = paramsOrStatus
  } else if (paramsOrStatus) {
    if (paramsOrStatus.status) params.status = paramsOrStatus.status
    if (paramsOrStatus.tab) params.tab = paramsOrStatus.tab
    if (paramsOrStatus.gateway) params.gateway = paramsOrStatus.gateway
    if (paramsOrStatus.paymentMethod) params.paymentMethod = paramsOrStatus.paymentMethod
    if (paramsOrStatus.search) params.search = paramsOrStatus.search
    if (paramsOrStatus.filter) params.filter = paramsOrStatus.filter
    if (paramsOrStatus.limit) params.limit = String(paramsOrStatus.limit)
    if (paramsOrStatus.offset) params.offset = String(paramsOrStatus.offset)
  }

  const response = await api.get<{ orders: Order[] }>('/api/orders', {
    params: Object.keys(params).length ? params : undefined,
  })
  return response.data.orders
}

export interface OrderPageParams {
  tab: string
  channel: string
  state: string
  search: string
  page: number
  /** 0 returns every matching order. */
  pageSize: number
}

export interface OrderPage {
  orders: Order[]
  total: number
  page: number
  states: string[]
  metrics: OrderListMetrics
}

export async function getOrderPage(params: OrderPageParams): Promise<OrderPage> {
  const response = await api.get<OrderPage>('/api/orders/page', { params })
  return response.data
}

export async function getOrdersCount(params?: { status?: string }): Promise<number> {
  const response = await api.get<{ count: number }>('/api/orders/count', {
    params,
  })
  return response.data.count
}

export async function getOrderTabCounts(): Promise<Record<string, number> & { byStatus?: Record<string, number> }> {
  const response = await api.get<{ success: boolean; counts: Record<string, number> }>('/api/orders/tab-counts')
  return response.data.counts
}

export async function getOrder(id: string): Promise<Order> {
  const response = await api.get<{ order: Order }>(`/api/orders/${id}`)
  return response.data.order
}

export async function getPayment(id: string): Promise<PaymentDetails> {
  const response = await api.get<{ payment: PaymentDetails }>(`/api/orders/${id}/payment`)
  return response.data.payment
}

export async function getShippingEstimate(id: string, weight?: number): Promise<import('./types').ShippingEstimate> {
  const response = await api.get<import('./types').ShippingEstimate>(`/api/orders/${id}/shipping-estimate`, {
    params: weight ? { weight } : undefined,
  })
  return response.data
}

export async function getReturns(status?: string): Promise<{ returns: ReturnRecord[]; cashfreePayouts?: boolean }> {
  const response = await api.get<{ returns: ReturnRecord[]; cashfreePayouts?: boolean }>('/api/returns', {
    params: status ? { status } : undefined,
  })
  return response.data
}

export async function getPaymentSummary(): Promise<PaymentSummary> {
  const response = await api.get<PaymentSummary>('/api/payments/summary')
  return response.data
}

export async function getHealth(): Promise<{ status: string; timestamp: string }> {
  const response = await api.get<{ status: string; timestamp: string }>('/api/health')
  return response.data
}

export async function getCodSummary(): Promise<CodSummary> {
  const response = await api.get<CodSummary>('/api/cod/summary')
  return response.data
}

export async function recordCodRemittance(payload: {
  remittanceRef: string
  remittedAt?: string
  waybills: string[]
  amounts?: Record<string, number>
}): Promise<{ success: boolean; updated: number; notFound: string[] }> {
  const response = await api.post('/api/cod/remittance', payload)
  return response.data
}

export async function importCodRemittanceCsv(payload: {
  csvContent: string
}): Promise<{
  success: boolean
  message: string
  updated: number
  notFound: string[]
  totalAmount: number
}> {
  const response = await api.post('/api/cod/remittance/import', payload)
  return response.data
}

export async function markCodCollected(payload: {
  waybillNumber: string
  collectedAt?: string
}): Promise<{
  success: boolean
  waybillNumber: string
  orderName?: string
  codAmount: number
  codCollected: boolean
}> {
  const response = await api.post('/api/cod/mark-collected', payload)
  return response.data
}

export async function getDashboardStats(params?: { period?: string; fresh?: boolean }): Promise<import('./types').DashboardStats> {
  const response = await api.get<import('./types').DashboardStats>('/api/dashboard/stats', { params })
  return response.data
}

// NOTE: Delhivery wallet/ledger helpers removed 2026-09-28 — no wallet API
// exists (manual CSV removed as not useful). Wallet lives in the ONE panel:
// Finances > Wallet. Per-AWB estimates still come from the live rate API.

export async function confirmOrder(orderId: number): Promise<{
  success: boolean
  tagAdded?: string
  tagsAdded?: string[]
  message: string
  order: import('./types').Order
}> {
  const response = await api.post(`/api/orders/${orderId}/confirm`)
  return response.data
}

export async function confirmCodOrder(orderId: number): Promise<{
  success: boolean
  tagAdded?: string
  tagsAdded?: string[]
  message: string
  order: import('./types').Order
}> {
  const response = await api.post(`/api/orders/${orderId}/confirm-cod`)
  return response.data
}

export async function syncDispatchTags(limit: number = 250): Promise<{
  success: boolean
  scanned: number
  updated: number
  shopifySynced: number
  tag: string
  message: string
}> {
  const response = await api.post('/api/orders/sync-dispatch-tags', { limit })
  return response.data
}

export async function dispatchOrder(orderId: number, courier?: 'Delhivery' | 'Velocity' | 'auto'): Promise<{
  success: boolean
  waybillNumber: string
  courier: string
}> {
  const response = await api.post(`/api/orders/${orderId}/dispatch`, { courier })
  return response.data
}

export async function bulkDispatchOrders(orderIds: number[]): Promise<{
  success: boolean
  total: number
  dispatched: number
  failed: number
  results: Array<{ orderId: number; success: boolean; waybillNumber?: string; courier?: string; error?: string }>
}> {
  const response = await api.post('/api/orders/bulk-dispatch', { orderIds })
  return response.data
}

export async function cancelOrder(
  orderId: number,
  reason?: string
): Promise<{
  success: boolean
  message: string
  /** Set when Delhivery refused to cancel the AWB: the parcel may still move. */
  warning?: string
  delhiveryCancel?: 'none' | 'cancelled' | 'refused'
  order: import('./types').Order
}> {
  const response = await api.post(`/api/orders/${orderId}/cancel`, { reason })
  return response.data
}

export async function deleteOrder(orderId: number): Promise<{
  success: boolean
  message: string
}> {
  const response = await api.delete(`/api/orders/${orderId}`)
  return response.data
}

export async function processRtoRefund(orderId: number): Promise<{
  success: boolean
  refundId?: string
  message: string
}> {
  const response = await api.post(`/api/orders/${orderId}/rto-refund`)
  return response.data
}

export async function syncOrderRefundDetails(
  orderId: number,
  sendEmail: boolean = true
): Promise<{
  success: boolean
  updated: boolean
  newReferenceFound: boolean
  emailSent: boolean
  refundSummary: Order['refundSummary']
  order: Order
}> {
  const response = await api.post(`/api/orders/${orderId}/refund-details/sync`, { sendEmail })
  return response.data
}

export async function sendOrderRefundEmail(
  orderId: number,
  returnId?: number
): Promise<{
  success: boolean
  emailDispatched: boolean
  recipient: string
  refundRrn: string | null
  refundArn: string | null
  refundSource: string | null
  order: Order
}> {
  const response = await api.post(`/api/orders/${orderId}/refund-email`, {
    ...(returnId ? { returnId } : {}),
  })
  return response.data
}

export async function reraiseReturnPickup(returnId: number, reason: string): Promise<{ oldWaybill: string; newWaybill: string; carrier: string }> {
  return (await api.post(`/api/returns/${returnId}/reraise-pickup`, { reason })).data
}

export async function rescheduleReturnPickup(returnId: number, reason: string): Promise<{ waybill: string }> {
  return (await api.post(`/api/returns/${returnId}/reschedule-pickup`, { reason })).data
}

export async function decideReturnIssue(
  returnId: number,
  body: {
    decision: 'FULL_REFUND' | 'PARTIAL_REFUND' | 'HOLD' | 'REJECT'
    reason: string
    note?: string
    amount?: number
    photos?: Array<{ fileName: string; contentType: string; contentBase64: string }>
  }
): Promise<{ decision: string; codPayoutDue: boolean; refund: { success: boolean; refundAmount: number; error?: string } | null }> {
  return (await api.post(`/api/returns/${returnId}/issue-decision`, body)).data
}

export async function revealReturnRefundDetails(returnId: number): Promise<{
  method: 'UPI' | 'BANK'
  masked: string
  holder: string
  upiId?: string
  accountNumber?: string
  ifsc?: string
}> {
  return (await api.post(`/api/returns/${returnId}/refund-details/reveal`)).data.details
}

export async function syncAllRefundDetails(limit = 30): Promise<{
  success: boolean
  backfill: { ordersUpdated: number; returnsUpdated: number }
  synced: { checked: number; updated: number; emailed: number }
}> {
  const response = await api.post('/api/returns/sync-refund-details', { limit })
  return response.data
}

export type NdrActionInput =
  | string
  | {
      notes?: string
      deferredDate?: string
      phone?: string
      address?: string
      landmark?: string
    }

export async function handleNdrAction(
  orderId: number,
  action: 'RE-ATTEMPT' | 'DEFER_DLV' | 'EDIT_DETAILS' | 'RTO',
  optionsOrNotes?: NdrActionInput
): Promise<{
  success: boolean
  courier?: string
  uplId?: string
  message: string
}> {
  const payload =
    typeof optionsOrNotes === 'string'
      ? { action, notes: optionsOrNotes }
      : { action, ...(optionsOrNotes || {}) }
  const response = await api.post(`/api/orders/${orderId}/ndr-action`, payload)
  return response.data
}

export async function getOrderNdrDetails(orderId: number, refresh = false) {
  const response = await api.get(`/api/orders/${orderId}/ndr-details`, {
    params: refresh ? { refresh: '1' } : undefined,
  })
  return response.data.details
}

export async function syncNdrStatuses(): Promise<{
  success: boolean
  checked: number
  updated: number
  activeNdrs: number
  velocityOpenNdrs: number | null
  delhiveryChecked: number
  byCourier: { velocity: number; delhivery: number }
  warning?: string
}> {
  const response = await api.post('/api/orders/sync-ndr')
  return response.data
}

export type DelhiveryNdrAction = 'RE-ATTEMPT' | 'PICKUP_RESCHEDULE' | 'DEFER_DLV' | 'EDIT_DETAILS'

export async function submitDelhiveryNdr(payload: {
  waybill: string
  action: DelhiveryNdrAction
  deferredDate?: string
  name?: string
  phone?: string
  address?: string
}): Promise<{ success: boolean; uplId?: string; message?: string }> {
  const response = await api.post('/api/delhivery/ndr', payload)
  return response.data
}

export async function getDelhiveryNdrStatus(uplId: string): Promise<any> {
  const response = await api.get(`/api/delhivery/ndr/${encodeURIComponent(uplId)}`)
  return response.data
}

export async function createDelhiveryWarehouse(payload: Record<string, string>): Promise<any> {
  const response = await api.post('/api/delhivery/warehouse', payload)
  return response.data
}

export async function updateDelhiveryWarehouse(payload: Record<string, string>): Promise<any> {
  const response = await api.put('/api/delhivery/warehouse', payload)
  return response.data
}

export async function editDelhiveryShipment(
  waybill: string,
  updates: Partial<{ name: string; phone: string[]; address: string; codAmount: number; weightGrams: number }>
): Promise<any> {
  const response = await api.patch(`/api/delhivery/shipment/${encodeURIComponent(waybill)}`, updates)
  return response.data
}

export interface AnalyticsQueryParams {
  startDate?: string
  endDate?: string
  dateBasis?: 'order' | 'delivery'
  includeEmptyMonths?: boolean
  accountsSearch?: string
  accountsSegment?: string
  accountsPage?: number
  accountsLimit?: number
  accountsAll?: boolean
}

export async function getAnalyticsReport(params?: AnalyticsQueryParams): Promise<import('./types').AnalyticsData> {
  const response = await api.get('/api/reports/analytics', { params })
  return response.data
}

export async function distributeAnalyticsReport(
  payload: import('./types').DistributeReportPayload
): Promise<{ success: boolean; message: string; logId?: number; recipient?: string }> {
  const response = await api.post('/api/reports/distribute', payload)
  return response.data
}

export async function getDistributionHistory(
  limit = 20
): Promise<{ success: boolean; history: import('./types').DistributionHistoryItem[] }> {
  const response = await api.get('/api/reports/distribution-history', { params: { limit } })
  return response.data
}

export async function getSystemStatus(): Promise<import('./types').SystemStatusData> {
  const response = await api.get<import('./types').SystemStatusData>('/api/settings/system-status')
  return response.data
}

export async function pingIntegrations(): Promise<import('./types').PingResults> {
  const response = await api.post<import('./types').PingResults>('/api/settings/ping')
  return response.data
}

export async function getShippingPriority(): Promise<{ success: boolean; priority: import('./types').CarrierPriority }> {
  const response = await api.get('/api/settings/shipping-priority')
  return response.data
}

export async function setShippingPriority(priority: import('./types').CarrierPriority): Promise<{ success: boolean; priority: import('./types').CarrierPriority }> {
  const response = await api.put('/api/settings/shipping-priority', { priority })
  return response.data
}

/** Order lookup for the workflow designer: exact order name / AWB first, then partial matches. */
export async function lookupOrders(q: string): Promise<Order[]> {
  const response = await api.get<{ orders: Order[] }>('/api/orders/lookup', { params: { q } })
  return response.data.orders
}

export async function getWorkflowDesign(): Promise<{ definition: import('./workflow-map').WorkflowDefinition | null; updatedAt: string | null }> {
  const response = await api.get('/api/workflows/design')
  return response.data
}

export async function saveWorkflowDesign(definition: import('./workflow-map').WorkflowDefinition): Promise<{ success: boolean; updatedAt: string }> {
  const response = await api.put('/api/workflows/design', { definition })
  return response.data
}

export async function getVelocityStatus(): Promise<{
  success: boolean
  priority: import('./types').CarrierPriority
  configured: boolean
  baseUrl: string
  warehouseId: string
  enabled: boolean
  hasWebhookSecret: boolean
  maskedToken: string | null
}> {
  const response = await api.get('/api/settings/velocity/status')
  return response.data
}

export async function testVelocityConnection(): Promise<{
  success: boolean
  ok: boolean
  message: string
  latencyMs: number
}> {
  const response = await api.post('/api/settings/velocity/test')
  return response.data
}

export async function checkVelocityServiceability(pincode: string, paymentMode: 'cod' | 'prepaid' = 'cod'): Promise<any> {
  const response = await api.get(`/api/velocity/serviceability/${encodeURIComponent(pincode)}`, {
    params: { paymentMode },
  })
  return response.data
}

export async function getShippingPreferences(): Promise<import('./types').ShippingPreferences> {
  const response = await api.get('/api/settings/shipping-preferences')
  return response.data
}

export async function saveShippingPreferences(payload: Partial<import('./types').ShippingPreferences>): Promise<{ success: boolean; message: string }> {
  const response = await api.post('/api/settings/shipping-preferences', payload)
  return response.data
}

export async function syncVelocityRemittance(payload?: any): Promise<{ success: boolean; message: string; result: any }> {
  const response = await api.post('/api/velocity/remittance/sync', payload || {})
  return response.data
}

export async function getVelocityRemittanceStatus(): Promise<{
  success: boolean
  configured: boolean
  lastSync: string | null
  matchedCount: number
  totalRemittance: number | null
  totalBilledCharges: number | null
  latestBatch: string | null
  summaryReport?: {
    ready_to_ship?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    in_transit?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    out_for_delivery?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    delivered?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    ndr?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    rto_in_transit?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    rto_delivered?: { count: number; sum_of_prepaid_orders: number; sum_of_cod_orders: number }
    total_shipments?: number
  } | null
}> {
  const response = await api.get('/api/velocity/remittance/status')
  return response.data
}

export async function getVelocityWarehouses(): Promise<{ success: boolean; warehouses: any[] }> {
  const response = await api.get('/api/velocity/warehouses')
  return response.data
}

export async function getVelocityStores(): Promise<{ success: boolean; stores: any[] }> {
  const response = await api.get('/api/velocity/stores')
  return response.data
}

export async function getSystemUsers(): Promise<import('./types').SystemUser[]> {
  const response = await api.get<{ success: boolean; users: import('./types').SystemUser[] }>('/api/settings/users')
  return response.data.users
}

export async function createSystemUser(payload: Partial<import('./types').SystemUser>): Promise<{
  success: boolean
  user: import('./types').SystemUser
  users: import('./types').SystemUser[]
}> {
  const response = await api.post('/api/settings/users', payload)
  return response.data
}

export async function updateSystemUser(
  id: string,
  payload: Partial<import('./types').SystemUser>
): Promise<{
  success: boolean
  user: import('./types').SystemUser
  users: import('./types').SystemUser[]
}> {
  const response = await api.put(`/api/settings/users/${id}`, payload)
  return response.data
}

export async function deleteSystemUser(id: string): Promise<{
  success: boolean
  users: import('./types').SystemUser[]
}> {
  const response = await api.delete(`/api/settings/users/${id}`)
  return response.data
}

export async function setSystemUserPassword(id: string, newPassword: string): Promise<{ success: boolean; message: string }> {
  const response = await api.post(`/api/settings/users/${id}/set-password`, { newPassword })
  return response.data
}

export async function getSystemUserResetLink(id: string): Promise<{ success: boolean; email: string; resetLink: string }> {
  const response = await api.post(`/api/settings/users/${id}/reset-link`)
  return response.data
}

export async function getWebhookSetupStatus(): Promise<any> {
  const response = await api.get('/api/setup/webhooks/status')
  return response.data
}

export async function registerShopifyWebhooks(): Promise<any> {
  const response = await api.post('/api/setup/webhooks')
  return response.data
}

export async function testWhatsAppNotification(payload: {
  phone: string
  trigger?: string
  customMessage?: string
}): Promise<{
  success: boolean
  result: any
  error?: string
  diagnosticAdvice?: string
}> {
  const response = await api.post('/api/settings/whatsapp/test', payload)
  return response.data
}

export async function sendOrderWhatsAppTrigger(
  orderId: number,
  payload: { trigger?: string; customText?: string }
): Promise<{
  success: boolean
  result: any
  orderId: number
  trigger: string
}> {
  const response = await api.post(`/api/orders/${orderId}/whatsapp-trigger`, payload)
  return response.data
}

// ─── KwikEngage WhatsApp Configuration & Status ────────────
export async function getKwikEngageStatus(): Promise<import('./types').KwikEngageStatusData> {
  const response = await api.get<import('./types').KwikEngageStatusData>('/api/settings/whatsapp/status')
  return response.data
}

export async function updateKwikEngageConfig(payload: {
  apiKey: string
  merchantId?: string
  senderPhone?: string
  wabaId?: string
}): Promise<{
  success: boolean
  message: string
  ping: import('./types').KwikEngageStatusData
}> {
  const response = await api.post('/api/settings/whatsapp/config', payload)
  return response.data
}

export interface OrderPackingVideosResponse {
  success: boolean
  configured: boolean
  syncedCount?: number
  videos: PackingVideo[]
  syncError?: string
}

export async function getOrderPackingVideos(
  orderId: string | number,
  refresh = false
): Promise<OrderPackingVideosResponse> {
  const response = await api.get<OrderPackingVideosResponse>(`/api/orders/${orderId}/packing-videos`, {
    params: refresh ? { refresh: 'true' } : undefined,
  })
  return response.data
}

export async function syncOrderPackingVideos(orderId: string | number): Promise<OrderPackingVideosResponse> {
  const response = await api.post<OrderPackingVideosResponse>(`/api/orders/${orderId}/packing-videos/sync`)
  return response.data
}

export async function refreshOrderPackingVideoPlayback(
  orderId: string | number,
  videoId: number
): Promise<{ success: boolean; video: PackingVideo }> {
  const response = await api.post<{ success: boolean; video: PackingVideo }>(
    `/api/orders/${orderId}/packing-videos/${videoId}/playback`
  )
  return response.data
}

export async function provisionExchangeForwardOrder(returnId: number): Promise<{
  success: boolean
  created: boolean
  exchangeOrderId?: number | null
  exchangeOrderName?: string | null
  shopifyOrderId?: string | null
  reason?: string
}> {
  const response = await api.post(`/api/returns/${returnId}/provision-exchange-order`)
  return response.data
}

export interface ExchangeCandidate {
  id: number
  orderName: string
  status: string
  createdAt: string
}

/** Earlier orders of the same customer that a replacement parcel could stand in for. */
export async function getExchangeCandidates(orderId: number): Promise<ExchangeCandidate[]> {
  const response = await api.get(`/api/orders/${orderId}/exchange-link`)
  return response.data.candidates
}

export async function linkExchange(
  orderId: number,
  parentOrderName: string
): Promise<{ orderName: string; parentOrderName: string; warning: string | null }> {
  const response = await api.post(`/api/orders/${orderId}/exchange-link`, { parentOrderName })
  return response.data
}
