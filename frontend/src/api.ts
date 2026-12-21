import axios from 'axios'
import type {
  CodSummary,
  Order,
  OrderStatus,
  PaymentDetails,
  PaymentSummary,
  ReturnRecord,
} from './types'

import { auth } from './firebase'

export const api = axios.create({ baseURL: '/', headers: { 'Content-Type': 'application/json' } })

const TOKEN_KEY = 'youthnic_firebase_token'

/**
 * A current Firebase ID token. Firebase ID tokens expire after an hour;
 * getIdToken() returns the cached one and refreshes it shortly before expiry,
 * so a long shift never sends an expired token (which used to bounce the
 * operator to the login page mid-way through a bulk action). The stored copy
 * is only used while Firebase is still restoring the session on page load.
 */
async function currentIdToken(forceRefresh = false): Promise<string | null> {
  const user = auth.currentUser
  if (user) {
    try {
      const token = await user.getIdToken(forceRefresh)
      localStorage.setItem(TOKEN_KEY, token)
      return token
    } catch {
      // fall through to the stored token
    }
  }
  return typeof window !== 'undefined' ? localStorage.getItem(TOKEN_KEY) : null
}

api.interceptors.request.use(async (config) => {
  const token = await currentIdToken()
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    // One retry with a freshly minted token before treating the session as over.
    const original = error.config
    if (error.response?.status === 401 && original && !original._authRetried && auth.currentUser) {
      original._authRetried = true
      const token = await currentIdToken(true)
      if (token) {
        original.headers.Authorization = `Bearer ${token}`
        return api(original)
      }
    }
    if (error.response?.status === 401 && typeof window !== 'undefined') {
      // Clear expired credentials and route to login
      localStorage.removeItem('youthnic_firebase_token')
      localStorage.removeItem('youthnic_auth_user')
      if (window.location.pathname !== '/login') {
        window.location.href = '/login'
      }
    }
    return Promise.reject(error)
  }
)

export function apiError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const d = error.response?.data
    if (typeof d?.error === 'string') return d.error
    if (typeof d?.message === 'string') return d.message
    if (typeof d?.detail === 'string') return d.detail
    if (d?.errors) {
      if (Array.isArray(d.errors)) return d.errors.join(', ')
      if (typeof d.errors === 'object') {
        const parts = Object.entries(d.errors).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        if (parts.length > 0) return parts.join('; ')
      }
    }
    if (typeof d?.error === 'object' && d?.error !== null) {
      return JSON.stringify(d.error)
    }
    if (error.message) return error.message
  }
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}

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

export async function getReturns(status?: string): Promise<ReturnRecord[]> {
  const response = await api.get<{ returns: ReturnRecord[] }>('/api/returns', {
    params: status ? { status } : undefined,
  })
  return response.data.returns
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

export async function getAnalyticsReport(): Promise<import('./types').AnalyticsData> {
  const response = await api.get('/api/reports/analytics')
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


// ─── Exchange SKU Listings Autocomplete ─────────────────────

/**
 * Item option returned by the exchange SKU search endpoint representing
 * an active Shopify listing or catalog product variant.
 */
export interface SkuListingOption {
  variantId: string
  gid: string
  sku: string
  title: string
  variantTitle?: string
  price: number
  inventoryQuantity?: number
  availableForSale?: boolean
  imageUrl?: string | null
}

/**
 * Query active Shopify listings and recent order item catalog by partial SKU or title
 * for exchange replacement selection.
 *
 * @param query - Partial SKU string or product title entered by the user
 * @returns Array of matching SKU listing options for the dropdown autocomplete
 */
export async function searchExchangeSkus(query: string): Promise<SkuListingOption[]> {
  const response = await api.get('/api/orders/exchange-sku-search', { params: { q: query } })
  return response.data?.items || []
}

// ─── Shopify Products & Listings API (A-to-Z Management) ─
export async function getProducts(params?: {
  status?: string
  title?: string
  product_type?: string
  vendor?: string
  limit?: number
  page_info?: string
}): Promise<{
  success: boolean
  products: import('./types').ShopifyProduct[]
  total: number
}> {
  const response = await api.get('/api/products', { params })
  return response.data
}

export async function getProductSummary(): Promise<{
  success: boolean
  summary: import('./types').ProductSummaryData
}> {
  const response = await api.get('/api/products/summary')
  return response.data
}

export async function getProduct(id: string | number): Promise<{
  success: boolean
  product: import('./types').ShopifyProduct
}> {
  const response = await api.get(`/api/products/${id}`)
  return response.data
}

export async function createProduct(payload: import('./types').CreateProductInput): Promise<{
  success: boolean
  product: import('./types').ShopifyProduct
  message: string
}> {
  const response = await api.post('/api/products', payload)
  return response.data
}

export async function updateProduct(
  id: string | number,
  payload: import('./types').UpdateProductInput
): Promise<{
  success: boolean
  product: import('./types').ShopifyProduct
  message: string
}> {
  const response = await api.put(`/api/products/${id}`, payload)
  return response.data
}

export async function deleteProduct(id: string | number): Promise<{
  success: boolean
  message: string
}> {
  const response = await api.delete(`/api/products/${id}`)
  return response.data
}

export async function setProductStatus(
  id: string | number,
  status: 'active' | 'draft' | 'archived'
): Promise<{
  success: boolean
  product: import('./types').ShopifyProduct
  message: string
}> {
  const response = await api.post(`/api/products/${id}/status`, { status })
  return response.data
}

export async function setVariantInventory(payload: {
  inventoryItemId: number
  available: number
  locationId?: number
}): Promise<{
  success: boolean
  available: number
}> {
  const response = await api.post('/api/products/inventory/set', payload)
  return response.data
}

export async function addProductImage(
  productId: string | number,
  src: string,
  alt?: string
): Promise<{
  success: boolean
  image: import('./types').ShopifyProductImage
}> {
  const response = await api.post(`/api/products/${productId}/images`, { src, alt })
  return response.data
}

export async function deleteProductImage(
  productId: string | number,
  imageId: string | number
): Promise<{
  success: boolean
}> {
  const response = await api.delete(`/api/products/${productId}/images/${imageId}`)
  return response.data
}

// ─── Consumer Email Communications & Resend ─────────────

export async function getEmailLogs(params?: {
  page?: number
  limit?: number
  orderId?: number
  templateType?: string
  status?: string
  converted?: boolean
  search?: string
}): Promise<{
  success: boolean
  logs: import('./types').EmailLog[]
  total: number
  page: number
  limit: number
  totalPages: number
}> {
  const response = await api.get('/api/communications/logs', { params })
  return response.data
}

export async function getCommunicationStats(): Promise<{
  success: boolean
  stats: import('./types').CommunicationStats
}> {
  const response = await api.get('/api/communications/stats')
  return response.data
}

export async function getEmailLog(id: number | string): Promise<{
  success: boolean
  log: import('./types').EmailLog
}> {
  const response = await api.get(`/api/communications/logs/${id}`)
  return response.data
}

export async function sendEmailNotification(payload: import('./types').SendEmailPayload): Promise<{
  success: boolean
  mode: string
  logId?: number
  resendId?: string
  recipient: string
  subject: string
  htmlPreview?: string
  message?: string
  error?: string
}> {
  const response = await api.post('/api/communications/send', payload)
  return response.data
}

export async function recordCommunicationConversion(
  id: number | string,
  action?: string
): Promise<{
  success: boolean
  log: import('./types').EmailLog
}> {
  const response = await api.post(`/api/communications/${id}/convert`, { action })
  return response.data
}

export async function getDelayedInTransitShipments(days?: number): Promise<{
  success: boolean
  totalDelayed: number
  unnotifiedCount: number
  thresholdDays: number
  shipments: import('./types').DelayedInTransitShipment[]
}> {
  const response = await api.get('/api/communications/delayed-in-transit', {
    params: days ? { days } : undefined,
  })
  return response.data
}

export async function notifyDelayedInTransit(payload: {
  orderId?: number
  orderIds?: number[]
  revisedDelivery?: string
  delayReason?: string
  customMessage?: string
}): Promise<{
  success: boolean
  totalProcessed: number
  successfulCount: number
  results: any[]
}> {
  const response = await api.post('/api/communications/notify-delayed-transit', payload)
  return response.data
}

export async function getResendStatus(): Promise<import('./types').ResendStatusData> {
  const response = await api.get('/api/settings/resend/status')
  return response.data
}

export async function updateResendConfig(payload: {
  apiKey?: string
  fromEmail?: string
}): Promise<{
  success: boolean
  message: string
  ping: import('./types').ResendStatusData
}> {
  const response = await api.post('/api/settings/resend/config', payload)
  return response.data
}

export async function testResendEmail(payload: {
  to: string
  templateType?: string
}): Promise<{
  success: boolean
  mode: string
  recipient: string
  subject: string
  message?: string
  error?: string
}> {
  const response = await api.post('/api/settings/resend/test', payload)
  return response.data
}

// ─── Customer Support, Inbound Email & Knowledge Base APIs ───────

export async function getSupportDiagnostics(): Promise<import('./types').SupportDiagnosticsData> {
  const response = await api.get('/api/support/diagnostics')
  return response.data
}

export async function getSupportEmails(params?: {
  page?: number
  limit?: number
  urgency?: string
  category?: string
  status?: string
  search?: string
}): Promise<{
  success: boolean
  total: number
  urgentCount: number
  openCount: number
  returnCount: number
  emails: import('./types').InboundEmail[]
}> {
  const response = await api.get('/api/support/emails', { params })
  return response.data
}

export async function ingestInboundEmail(payload: {
  fromEmail: string
  fromName?: string
  subject: string
  bodyText: string
  toEmail?: string
  orderNumber?: string
}): Promise<{
  success: boolean
  ticket: import('./types').InboundEmail
  analysis: any
  message: string
}> {
  const response = await api.post('/api/support/inbound', payload)
  return response.data
}

export async function getSupportEmail(id: number | string): Promise<{
  success: boolean
  email: import('./types').InboundEmail
  customerHistory: import('./types').CustomerHistoryEvent[]
}> {
  const response = await api.get(`/api/support/emails/${id}`)
  return response.data
}

export async function replySupportEmail(
  id: number | string,
  payload: {
    replyText: string
    customSubject?: string
    fromEmail?: string
    resolved?: boolean
    learnPattern?: boolean
    patternKey?: string
  }
): Promise<{
  success: boolean
  ticket: import('./types').InboundEmail
  resendResult: any
  learnedPattern?: any
  message: string
}> {
  const response = await api.post(`/api/support/emails/${id}/reply`, payload)
  return response.data
}

export async function learnKnowledgePattern(
  id: number | string,
  payload: {
    patternKey?: string
    intent?: string
    keywords?: string
    approvedReply?: string
    recommendedUrgency?: string
    suggestedAction?: string
  }
): Promise<{
  success: boolean
  pattern: import('./types').SupportKnowledgePattern
  message: string
}> {
  const response = await api.post(`/api/support/emails/${id}/learn`, payload)
  return response.data
}

export async function getCustomerSupportHistory(key: string): Promise<{
  success: boolean
  key: string
  firebaseEvents: import('./types').CustomerHistoryEvent[]
  localInboundEmails: import('./types').InboundEmail[]
  localOrders: any[]
}> {
  const response = await api.get(`/api/support/customer-history/${encodeURIComponent(key)}`)
  return response.data
}

export async function getKnowledgePatterns(): Promise<{
  success: boolean
  patterns: import('./types').SupportKnowledgePattern[]
}> {
  const response = await api.get('/api/support/knowledge-patterns')
  return response.data
}

// ─── Meta LLM Agent Harness & Memory ──────────────────

export async function analyzeConversationAgent(payload: {
  customerIdentifier: string
  text: string
  channel?: 'EMAIL' | 'WHATSAPP' | 'CHAT'
  subject?: string
  orderNumberHint?: string
  autoExecuteActions?: boolean
}): Promise<{
  success: boolean
  analysis: any
  triggeredActions: any[]
  customerMemory: any
  matchedOrder: any
  message: string
}> {
  const response = await api.post('/api/support/conversation/analyze', payload)
  return response.data
}

export async function getCustomerAgentMemory(customerKey: string): Promise<{
  success: boolean
  memory: any
}> {
  const response = await api.get(`/api/support/agent/memory/${encodeURIComponent(customerKey)}`)
  return response.data
}

export async function getMetaAgentConfig(): Promise<{
  success: boolean
  config: { apiKeySet: boolean; maskedKey: string; model: string; baseUrl: string }
}> {
  const response = await api.get('/api/support/agent/config')
  return response.data
}

export async function updateMetaAgentConfig(payload: {
  apiKey?: string
  model?: string
  baseUrl?: string
}): Promise<{
  success: boolean
  config: { apiKeySet: boolean; maskedKey: string; model: string; baseUrl: string }
  message: string
}> {
  const response = await api.post('/api/support/agent/config', payload)
  return response.data
}

export async function executeAgentAction(payload: {
  customerIdentifier: string
  actionType: string
  orderId?: number
  params?: any
}): Promise<{
  success: boolean
  actionType: string
  result: any
}> {
  const response = await api.post('/api/support/agent/actions/execute', payload)
  return response.data
}

export async function syncOrders(): Promise<{ success: boolean; syncedCount: number; dispatchedCount: number }> {
  const response = await api.post('/api/orders/sync')
  return response.data
}

export async function syncChannelOrders(): Promise<{ success: boolean; syncedCount: number; message?: string }> {
  const response = await api.post('/api/orders/sync-channel')
  return response.data
}

export async function getDelhiveryChannelStatus(): Promise<{
  success: boolean
  channel: {
    name: string
    platform: string
    shopDomain: string
    status: string
    syncStartDate: string
    autoPaymentStatusUpdate: boolean
  }
  stats: {
    totalChannelOrders: number
    pendingAwb: number
    manifested: number
    inTransit: number
  }
}> {
  const response = await api.get('/api/delhivery/channel-status')
  return response.data
}

export function getAuthToken(): string {
  return typeof window !== 'undefined' ? (localStorage.getItem('youthnic_firebase_token') || '') : ''
}

export function getAuthenticatedUrl(path: string): string {
  const token = getAuthToken()
  if (!token) return path
  const separator = path.includes('?') ? '&' : '?'
  return `${path}${separator}token=${encodeURIComponent(token)}`
}

export async function downloadBulkLabels(orderIds: number[]): Promise<void> {
  const response = await api.post('/api/orders/bulk-labels', { orderIds }, { responseType: 'text' })
  const html = response.data
  const printWindow = window.open('', '_blank')
  if (printWindow) {
    printWindow.document.write(html)
    printWindow.document.close()
  } else {
    const blob = new Blob([html], { type: 'text/html' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank')
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function filenameFromDisposition(header: string | undefined, fallback: string): string {
  if (header) {
    const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header)
    if (match?.[1]) return decodeURIComponent(match[1].trim())
  }
  return fallback
}

/**
 * Download GST invoices ONE BY ONE in download mode — one file per order ID,
 * in the order selected. Sequential (not parallel) with a short pause so the
 * browser queues each download instead of blocking them, and with zero
 * window.open calls so pop-up blockers can never swallow them.
 *
 * NOTE: invoice files are print-optimized HTML (the backend has no PDF
 * renderer). Each downloaded file opens in the browser → Ctrl/Cmd+P →
 * "Save as PDF". Filenames come from the server (Invoice-<orderName>.html).
 */
export async function downloadBulkInvoices(
  orderIds: number[],
  onProgress?: (done: number, total: number) => void
): Promise<{ downloaded: number; failed: number[] }> {
  const failed: number[] = []
  let downloaded = 0
  for (let i = 0; i < orderIds.length; i++) {
    const id = orderIds[i]
    try {
      const response = await api.get(`/api/orders/${id}/invoice/download`, {
        responseType: 'blob',
      })
      const blob = new Blob([response.data], { type: 'text/html;charset=utf-8' })
      const url = window.URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.setAttribute(
        'download',
        filenameFromDisposition(response.headers?.['content-disposition'], `Invoice-${id}.html`)
      )
      document.body.appendChild(link)
      link.click()
      link.remove()
      // Let the browser finish queuing this download before starting the next.
      await sleep(300)
      window.URL.revokeObjectURL(url)
      downloaded++
    } catch {
      failed.push(id)
    } finally {
      onProgress?.(i + 1, orderIds.length)
    }
    // Stagger files so multi-download permission prompts trigger once, not per file.
    if (i < orderIds.length - 1) await sleep(600)
  }
  return { downloaded, failed }
}

export async function downloadSingleLabelPdf(waybillNumber: string): Promise<void> {
  const response = await api.get(`/api/delhivery/label/${waybillNumber}/download`, {
    responseType: 'blob',
  })
  const rawContentType = response.headers?.['content-type']
  const contentType = typeof rawContentType === 'string' ? rawContentType : 'application/pdf'
  const isPdf = contentType.includes('pdf')
  const ext = isPdf ? 'pdf' : 'html'
  const blob = new Blob([response.data], { type: contentType })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', `delhivery-label-${waybillNumber}.${ext}`)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

export function openPrintableOrderLabel(orderId: number): void {
  window.open(getAuthenticatedUrl(`/api/orders/${orderId}/label`), '_blank')
}

export function openPrintableOrderInvoice(orderId: number): void {
  window.open(getAuthenticatedUrl(`/api/orders/${orderId}/invoice`), '_blank')
}

/**
 * Directly download an order's shipping label as a file (PDF or HTML)
 * WITHOUT opening in a new tab.
 */
export async function downloadOrderLabelFile(orderId: number, waybillNumber?: string): Promise<void> {
  const response = await api.get(`/api/orders/${orderId}/label/download`, {
    responseType: 'blob',
  })
  const rawContentType = response.headers?.['content-type']
  const contentType = typeof rawContentType === 'string' ? rawContentType : 'application/octet-stream'
  const isPdf = contentType.includes('pdf')
  const ext = isPdf ? 'pdf' : 'html'
  const fallbackFilename = waybillNumber
    ? `delhivery-label-${waybillNumber}.${ext}`
    : `delhivery-label-order-${orderId}.${ext}`
  const rawDisposition = response.headers?.['content-disposition']
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    fallbackFilename
  )

  const blob = new Blob([response.data], { type: contentType })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Directly download bulk shipping labels as a single consolidated HTML file
 * WITHOUT opening in a new tab.
 */
export async function downloadBulkLabelsDirectFile(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/bulk-labels/download',
    { orderIds },
    { responseType: 'blob' }
  )
  const rawDisposition = response.headers?.['content-disposition']
  const contentType = (response.headers?.['content-type'] as string) || ''
  const isPdf =
    contentType.includes('application/pdf') ||
    (typeof rawDisposition === 'string' && /.pdf/i.test(rawDisposition))
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Bulk-Labels-${orderIds.length}-Orders.pdf`
  )
  const blob = new Blob([response.data], {
    type: isPdf ? 'application/pdf' : 'text/html;charset=utf-8',
  })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Open single order's combined Label + Invoice in preview / print tab (label then invoice)
 */
export function openPrintableOrderLabelAndInvoice(orderId: number): void {
  window.open(getAuthenticatedUrl(`/api/orders/${orderId}/label-and-invoice`), '_blank')
}

/**
 * Directly download single order's combined Label + Invoice as a file (label then invoice)
 * WITHOUT opening in a new tab.
 */
export async function downloadSingleLabelAndInvoiceFile(orderId: number, orderName?: string): Promise<void> {
  const response = await api.get(`/api/orders/${orderId}/label-and-invoice/download`, {
    responseType: 'blob',
  })
  const rawDisposition = response.headers?.['content-disposition']
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Label-Invoice-${orderName ? orderName.replace('#', '') : orderId}.pdf`
  )
  const blob = new Blob([response.data], { type: 'application/pdf' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Open multi-order combined Labels + Invoices in preview / print tab
 * (strictly alternating: Order 1 Label -> Order 1 Invoice -> Order 2 Label -> Order 2 Invoice...)
 */
export async function openPrintableBulkLabelsAndInvoices(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/bulk-labels-and-invoices',
    { orderIds },
    { responseType: 'text' }
  )
  const html = response.data
  const printWindow = window.open('', '_blank')
  if (printWindow) {
    printWindow.document.write(html)
    printWindow.document.close()
  } else {
    const blob = new Blob([html], { type: 'text/html' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank')
  }
}

/**
 * Directly download multi-order combined Labels + Invoices as a file
 * (strictly alternating: Order 1 Label -> Order 1 Invoice -> Order 2 Label -> Order 2 Invoice...)
 * WITHOUT opening in a new tab.
 */
export async function downloadBulkLabelsAndInvoicesDirectFile(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/bulk-labels-and-invoices/download',
    { orderIds },
    { responseType: 'blob' }
  )
  const rawDisposition = response.headers?.['content-disposition']
  const contentType = (response.headers?.['content-type'] as string) || ''
  const isPdf =
    contentType.includes('application/pdf') ||
    (typeof rawDisposition === 'string' && /.pdf/i.test(rawDisposition))
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Bulk-Labels-And-Invoices-${orderIds.length}-Orders.${isPdf ? 'pdf' : 'html'}`
  )
  const blob = new Blob([response.data], {
    type: isPdf ? 'application/pdf' : 'text/html;charset=utf-8',
  })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Directly download single order's GST Invoice as an HTML file without opening a new tab.
 */
export async function downloadSingleInvoiceFile(orderId: number, orderName?: string): Promise<void> {
  const response = await api.get(`/api/orders/${orderId}/invoice/download`, {
    responseType: 'blob',
  })
  const rawDisposition = response.headers?.['content-disposition']
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Invoice-${orderName ? orderName.replace('#', '') : orderId}.html`
  )
  const blob = new Blob([response.data], { type: 'text/html;charset=utf-8' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Directly download consolidated multi-order GST Invoices as a single HTML file without opening a new tab.
 */
export async function downloadBulkInvoicesDirectFile(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/bulk-invoices/download',
    { orderIds },
    { responseType: 'blob' }
  )
  const rawDisposition = response.headers?.['content-disposition']
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Bulk-Invoices-${orderIds.length}-Orders.html`
  )
  const blob = new Blob([response.data], { type: 'text/html;charset=utf-8' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Open multi-order consolidated Picklist in preview / print window.
 */
export async function openPrintableBulkPicklist(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/picklist',
    { orderIds },
    { responseType: 'text' }
  )
  const html = response.data
  const printWindow = window.open('', '_blank')
  if (printWindow) {
    printWindow.document.write(html)
    printWindow.document.close()
  } else {
    const blob = new Blob([html], { type: 'text/html' })
    const url = URL.createObjectURL(blob)
    window.open(url, '_blank')
  }
}

/**
 * Directly download multi-order consolidated Picklist as an HTML file without opening a new tab.
 */
export async function downloadBulkPicklist(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/picklist/download',
    { orderIds },
    { responseType: 'blob' }
  )
  const rawDisposition = response.headers?.['content-disposition']
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Picklist-${orderIds.length}-Orders.html`
  )
  const blob = new Blob([response.data], { type: 'text/html;charset=utf-8' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Directly download complete bulk pack as a ZIP archive containing:
 * - Picklist (00_Picklist_Summary.html)
 * - Collated Labels and Invoices (01_Labels_and_Invoices_Collated.html)
 * - All Labels (02_All_Shipping_Labels_4R.html)
 * - All Invoices (03_All_GST_Invoices.html)
 * - Manifest CSV (04_Manifest_Summary.csv)
 * - Individual Labels & Invoices folders
 */
export async function downloadBulkPackZip(orderIds: number[]): Promise<void> {
  const response = await api.post(
    '/api/orders/bulk-pack/download',
    { orderIds },
    { responseType: 'blob' }
  )
  const rawDisposition = response.headers?.['content-disposition']
  const dateStr = new Date().toISOString().slice(0, 10)
  const filename = filenameFromDisposition(
    typeof rawDisposition === 'string' ? rawDisposition : undefined,
    `Youthnic-Bulk-Pack-${orderIds.length}-Orders-${dateStr}.zip`
  )
  const blob = new Blob([response.data], { type: 'application/zip' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/**
 * Directly trigger live Delhivery tracking for an order and return fresh tracking & shipment data
 */
export async function syncOrderTrackingLive(orderId: number): Promise<{
  success: boolean
  tracking: any
  shipment: any
}> {
  const response = await api.post(`/api/orders/${orderId}/track`)
  return response.data
}

/**
 * Directly trigger live Delhivery tracking for a waybill number
 */
export async function syncWaybillTrackingLive(waybillNumber: string): Promise<{
  success: boolean
  tracking: any
  shipment: any
}> {
  const response = await api.post(`/api/tracking/${encodeURIComponent(waybillNumber)}/sync`)
  return response.data
}


/**
 * Synchronize live Velocity tracking, itemized shipping charges, and COD remittance for a single order.
 */
export async function syncOrderVelocityDetails(orderId: number): Promise<{
  success: boolean
  orderId: number
  waybillNumber: string
  courier: string
  trackingStatus?: string
  deliveredDate?: string | null
  pickupDate?: string | null
  shippingCharges?: any
  codRemittance?: any
  message?: string
}> {
  const response = await api.post(`/api/orders/${orderId}/velocity/sync`)
  return response.data
}

/**
 * Discover rate cards, SLA delivery times, and serviceability for an order across Delhivery and Velocity aggregators.
 */
export async function getOrderShippingOptions(orderId: number): Promise<{
  success: boolean
  orderId: number
  recommendedCarrier?: string
  recommendedReason?: string
  delhivery?: {
    serviceable: boolean
    estimatedCost: number
    shippingMode: string
    remark?: string
  }
  velocity?: {
    serviceable: boolean
    couriers: any[]
    rates?: any[]
    remark?: string
  }
  options?: Array<{
    courier: string
    carrierId?: string
    carrierName?: string
    serviceable: boolean
    rate: number
    freightCharge?: number
    codCharge?: number
    estimatedDays?: number
    description: string
    isRecommended?: boolean
  }>
}> {
  const response = await api.get(`/api/orders/${orderId}/shipping-options`)
  return response.data
}

/**
 * Automatically fetch and synchronize fulfillment details for an order
 * from external sources (Shopify / OMS Guru or Delhivery ONE portal manifest).
 */
export async function syncExternalOrderFulfillment(orderId: number): Promise<{
  success: boolean
  found: boolean
  source?: 'shopify' | 'omsguru_velocity' | 'omsguru' | 'delhivery_one' | 'velocity' | 'existing'
  waybillNumber?: string
  courier?: string
  order?: Order
  shipment?: any
  omsGuru?: any
  message?: string
}> {
  const response = await api.post(`/api/orders/${orderId}/sync-external`)
  return response.data
}

export interface OmsGuruOrderSyncState {
  matched?: boolean
  lastOutcome?: string | null
  lastTransition?: string | null
  observedStatus?: string | null
  observedStatusCode?: number | null
  channelOrderId?: string | null
  lastId?: string | null
  warehouse?: string | null
  shippingCompany?: string | null
  shipmentTracker?: string | null
  pendingReason?: string | null
  lastError?: string | null
  updatedAt?: string | null
}

export async function getOrderOmsGuruStatus(orderId: number): Promise<{
  success: boolean
  enabled: boolean
  velocityEnabled?: boolean
  shopifyOrderNumber?: number | string | null
  shopifyFulfillmentStatus?: string
  awbGenerated?: boolean
  omsGuru: OmsGuruOrderSyncState | null
}> {
  const response = await api.get(`/api/orders/${orderId}/omsguru`)
  return response.data
}

export async function syncOrderOmsGuru(orderId: number): Promise<{
  success: boolean
  trigger: string
  omsGuru: OmsGuruOrderSyncState
  externalReconcile?: {
    found: boolean
    source?: string
    waybillNumber?: string
    courier?: string
    message?: string
  }
}> {
  const response = await api.post(`/api/orders/${orderId}/omsguru/sync`)
  return response.data
}

/**
 * Reconcile external fulfillments across all pending channel orders or selected order IDs.
 */
export async function syncBulkExternalFulfillments(orderIds?: number[]): Promise<{
  success: boolean
  reconciledCount: number
  message?: string
  results?: any[]
}> {
  const response = await api.post('/api/orders/sync-external', { orderIds })
  return response.data
}

export type AccountsImportKind =
  | 'DELHIVERY_REMITTANCE'
  | 'DELHIVERY_CHARGES'
  | 'PG_SETTLEMENT'
  | 'GOKWIK_SETTLEMENT'
  | 'PHONEPE_SETTLEMENT'
  | 'AMAZON_SHIPPING'
  | 'EKART_SHIPPING'
  | 'GENERIC_CARRIER'
  | 'VELOCITY_REMITTANCE'

export interface MatchedOrderSummary {
  orderId?: number
  shopifyOrderName?: string
  waybillNumber?: string
  amount?: number
  utr?: string | null
  status?: string
  city?: string
}

export interface AccountsImportResult {
  importId?: number
  kind: AccountsImportKind
  fileName: string
  rowCount: number
  matchedCount: number
  unmatched: string[]
  skippedDuplicates?: string[]
  remittanceNumber?: string | null
  remittanceDate?: string | null
  bankTransactionId?: string | null
  state?: 'Completed' | 'Pending'
  totalRemittance?: number
  matchedOrders?: MatchedOrderSummary[]
  columns: Record<string, string | undefined>
  notes: string[]
  closedNow?: number
}

export interface AccountsImportRecord {
  id: number
  kind: AccountsImportKind
  fileName: string
  rowCount: number
  matchedCount: number
  unmatched: string[] | null
  summary: {
    columns?: Record<string, string | undefined>
    notes?: string[]
    skippedDuplicates?: string[]
    alreadyRemittedCount?: number
    remittanceNumber?: string | null
    remittanceDate?: string | null
    bankTransactionId?: string | null
    state?: 'Completed' | 'Pending'
    totalRemittance?: number | null
    matchedOrders?: MatchedOrderSummary[]
  } | null
  uploadedBy: string | null
  createdAt: string
}

export interface AccountsOverview {
  month: string
  label: string
  summary: Array<{ label: string; value: number | string; note?: string }>
  openOrders: Array<{ orderNo: string; paymentMode: 'COD' | 'Prepaid'; orderValue: number; pending: string }>
  recipients: string[]
  reportSentAt: { sentAt: string; to: string[] } | null
  reportDay: number
  imports: AccountsImportRecord[]
  connectors: {
    delhiveryRateApi: boolean
    phonepeSettlementApi: boolean
    easebuzzPayoutApi: boolean
    email: boolean
  }
}

export async function getAccountsOverview(params?: string | { month?: string; startDate?: string; endDate?: string }): Promise<AccountsOverview> {
  const queryParams = typeof params === 'string' ? { month: params } : params || {}
  const response = await api.get('/api/accounts/overview', { params: queryParams })
  return response.data
}

/** Download the closing & reconciliation report (.xlsx) with date-range filter straight to downloads. */
export async function downloadAccountsReport(params?: string | { month?: string; startDate?: string; endDate?: string }): Promise<void> {
  const queryParams = typeof params === 'string' ? { month: params } : params || {}
  const response = await api.get('/api/accounts/report', { params: queryParams, responseType: 'blob' })
  const url = window.URL.createObjectURL(new Blob([response.data]))
  const link = document.createElement('a')
  link.href = url
  const nameSuffix = queryParams.startDate && queryParams.endDate ? `${queryParams.startDate}_to_${queryParams.endDate}` : queryParams.month || 'report'
  link.download = `Youthnic-Reconciliation-Report-${nameSuffix}.xlsx`
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

/** Download a sample template file for Delhivery Remittance, Charges, GoKwik, PhonePe, or partner carriers. */
export async function downloadAccountsTemplate(
  type: 'delhivery-remittance' | 'delhivery-charges' | 'gokwik-settlement' | 'phonepe-settlement' | 'carrier-remittance'
): Promise<void> {
  const response = await api.get(`/api/accounts/template/${type}`, { responseType: 'blob' })
  const url = window.URL.createObjectURL(new Blob([response.data]))
  const link = document.createElement('a')
  link.href = url
  link.download = `${type.replace(/-/g, '_')}_sample_template.csv`
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.URL.revokeObjectURL(url)
}

export async function emailAccountsReport(month: string, recipients?: string, ccRecipients?: string): Promise<{ success: boolean; sentTo: string[]; ccTo?: string[]; fileName: string }> {
  const response = await api.post('/api/accounts/report/email', { month, recipients, ccRecipients })
  return response.data
}

export interface StateAccountingRow {
  state: string
  gstStateCode?: string
  orderCount: number
  openingBalance?: number
  grossSales: number
  taxableSales?: number
  gstAmount?: number
  returnsDeducted: number
  netSales: number
  paymentReceived: number
  periodMovement?: number
  closingBalance?: number
  outstanding: number
  delhivery: number
  easebuzz: number
  phonepe: number
  velocity: number
  notes?: string

  openingOutstanding?: number
  grossOrderSales?: number
  cancelledOrders?: number
  rtoAdjustments?: number
  customerReturns?: number
  expectedGrossSettlement?: number
  gokwikEasebuzzFeeDeducted?: number
  phonepeFeeDeducted?: number
  codSettlementDeductions?: number
  netExpectedBankSettlement?: number
  verifiedPaymentReceived?: number
  outstandingSettlement?: number
  actualFreightExpenses?: number
  exchangeFreightExpenses?: number
  estimatedFreightNotBilled?: number
}

export interface StateAccountingTotals {
  totalOrders: number
  openingBalance?: number
  grossSales: number
  taxableSales?: number
  gstAmount?: number
  returnsDeducted: number
  netSales: number
  paymentReceived: number
  periodMovement?: number
  closingBalance?: number
  outstanding: number
  delhivery: number
  easebuzz: number
  phonepe: number
  velocity: number

  openingOutstanding?: number
  grossOrderSales?: number
  cancelledOrders?: number
  rtoAdjustments?: number
  customerReturns?: number
  expectedGrossSettlement?: number
  gokwikEasebuzzFeeDeducted?: number
  phonepeFeeDeducted?: number
  codSettlementDeductions?: number
  netExpectedBankSettlement?: number
  verifiedPaymentReceived?: number
  outstandingSettlement?: number
  actualFreightExpenses?: number
  exchangeFreightExpenses?: number
  estimatedFreightNotBilled?: number
}

export interface MonthlyExpenseReport {
  period: string
  gokwikFees: { mdr: number; platform: number; gst: number; total: number }
  easebuzzFees: { mdr: number; gst: number; total: number }
  phonepeFees: { mdr: number; gst: number; total: number }
  delhiveryFreight: {
    forward: number
    rto: number
    reverse: number
    cod: number
    weight: number
    gst: number
    total: number
    walletDeducted: number
  }
  velocityFreight: {
    forward: number
    rto: number
    reverse: number
    cod: number
    weight: number
    gst: number
    total: number
    billed: number
  }
  exchangeFreight: {
    reverseFreight: number
    forwardFreight: number
    extraPaidByCustomer: number
    netFreightExpense: number
    exchangeCount: number
  }
  totalOperatingExpenses: number
  totalInputGstEligible: number
}

export interface MonthlyContributionReport {
  period: string
  grossBookings: number
  cancelledOrders: number
  rtoAdjustments: number
  customerReturns: number
  netRecognizedRevenue: number
  taxableRevenue: number
  totalOutputGst: number
  gatewayExpenses: number
  freightExpenses: number
  exchangeExpenses: number
  totalVariableExpenses: number
  contributionBeforeCogs: number
  contributionMarginPercent: number
  cogsAvailable: boolean
  notes: string
}

export interface StateMonthlyAccountingData {
  month: string
  label: string
  formula: string
  timingRule: string
  carryForwardRule?: string
  totals: StateAccountingTotals
  states: StateAccountingRow[]
  settlementBridge?: any
  monthlyExpenses?: MonthlyExpenseReport
  monthlyContribution?: MonthlyContributionReport
  crossMonthReturnsCount: number
  recipients: { to: string[]; cc: string[] }
  reportDay: number
  reportSentAt: { sentAt: string; to: string[] } | null
}


export async function getSettlementBridge(month?: string): Promise<any> {
  const response = await api.get('/api/accounts/settlement-bridge', { params: { month } });
  return response.data;
}

export async function getMonthlyExpenses(month?: string): Promise<MonthlyExpenseReport> {
  const response = await api.get('/api/accounts/monthly-expenses', { params: { month } });
  return response.data;
}

export async function getMonthlyContribution(month?: string): Promise<MonthlyContributionReport> {
  const response = await api.get('/api/accounts/monthly-contribution', { params: { month } });
  return response.data;
}

export async function syncFinancialEvents(period?: string): Promise<{ created: number; updated: number }> {
  const response = await api.post('/api/accounts/events/sync', { period });
  return response.data;
}

export async function getStateMonthlyAccounting(month?: string): Promise<StateMonthlyAccountingData> {
  const response = await api.get('/api/accounts/state-monthly', { params: { month } })
  return response.data
}

export async function saveAccountsRecipients(recipients: string, ccRecipients?: string): Promise<{ recipients: string[]; ccRecipients?: string[] }> {
  const response = await api.put('/api/accounts/settings', { recipients, ccRecipients })
  return response.data
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''))
    reader.onerror = () => reject(reader.error || new Error('Could not read the file'))
    reader.readAsDataURL(file)
  })
}

export async function importAccountsFile(
  kind: AccountsImportKind,
  file: File,
  defaults?: { utr?: string; remittanceRef?: string; remittedAt?: string },
  force?: boolean
): Promise<AccountsImportResult> {
  const contentBase64 = await fileToBase64(file)
  const response = await api.post('/api/accounts/import', { kind, fileName: file.name, contentBase64, defaults, force })
  return response.data
}

export async function markPaymentReceived(
  orderId: number,
  payload: { utr: string; amount?: number; receivedAt?: string; ref?: string }
): Promise<{ success: boolean; closedNow: number }> {
  const response = await api.post(`/api/accounts/orders/${orderId}/payment-received`, payload)
  return response.data
}

export async function runAccountsNow(): Promise<{ deliveredBackfilled: number; closed: number; shippingEstimates: number }> {
  const response = await api.post('/api/accounts/run')
  return response.data
}

export async function updateRemittanceUtr(
  importId: number,
  utr: string,
  orderId?: number
): Promise<{ success: boolean; closedNow: number }> {
  const response = await api.patch(`/api/accounts/remittance/${importId}/utr`, { utr, orderId })
  return response.data
}

// ─── Double-Entry Ledger, Bank Reconciliation & Tally Exports ───

export async function getTrialBalance(period?: string): Promise<{
  rows: Array<{
    accountCode: string
    accountName: string
    accountType: string
    subType: string | null
    openingDebit: number
    openingCredit: number
    periodDebit: number
    periodCredit: number
    closingDebit: number
    closingCredit: number
  }>
  totalDebit: number
  totalCredit: number
  isBalanced: boolean
}> {
  const response = await api.get('/api/accounts/ledger/trial-balance', { params: { period } })
  return response.data
}

export async function getJournalVouchers(period?: string, limit: number = 50): Promise<any[]> {
  const response = await api.get('/api/accounts/ledger/vouchers', { params: { period, limit } })
  return response.data
}

export async function downloadTallyXml(period?: string, includeMasters?: boolean): Promise<void> {
  const response = await api.get('/api/accounts/tally/xml', {
    params: { period, includeMasters: includeMasters ? 'true' : undefined },
    responseType: 'blob',
  })
  const blob = new Blob([response.data], { type: 'application/xml' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', `Youthnic-Tally-${period || 'latest'}${includeMasters ? '-with-masters' : ''}.xml`)
  document.body.appendChild(link)
  link.click()
  link.parentNode?.removeChild(link)
  window.URL.revokeObjectURL(url)
}

export async function downloadTallyMastersXml(): Promise<void> {
  const response = await api.get('/api/accounts/tally/masters', {
    responseType: 'blob',
  })
  const blob = new Blob([response.data], { type: 'application/xml' })
  const url = window.URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', 'Youthnic-Tally-Masters.xml')
  document.body.appendChild(link)
  link.click()
  link.parentNode?.removeChild(link)
  window.URL.revokeObjectURL(url)
}

export async function getClosingHistory(): Promise<any[]> {
  const response = await api.get('/api/accounts/closing/history')
  return response.data
}

export async function closeMonthNow(period: string, isProvisional: boolean = false): Promise<any> {
  const response = await api.post('/api/accounts/closing/close', { period, isProvisional })
  return response.data
}

export async function getBankStatementLines(arg?: { status?: string; limit?: number } | number): Promise<any[]> {
  const status = typeof arg === 'object' ? arg?.status : undefined
  const limit = typeof arg === 'number' ? arg : (typeof arg === 'object' ? arg?.limit : 50)
  const response = await api.get('/api/accounts/bank-statement/lines', { params: { status, limit } })
  return response.data
}

export async function uploadFreightBill(payload: {
  carrier: 'DELHIVERY' | 'VELOCITY'
  invoiceNumber?: string
  invoiceDate?: string
  fileName?: string
  contentBase64?: string
  rows?: any[]
}): Promise<any> {
  const response = await api.post('/api/accounts/freight/upload', payload)
  return response.data
}

export async function getGatewayBatches(): Promise<any[]> {
  const response = await api.get('/api/accounts/gateway/batches')
  return response.data
}

export interface GmailSettlementStatus {
  configured: boolean
  userEmail: string
  query: string
  cron: string
  startDate?: string
  enabled: boolean
  batchCount?: number
  lastSync?: {
    syncedAt: string
    success: boolean
    emailsScanned: number
    emailsProcessed: number
    settlementsImported: number
    matchedOrdersCount: number
    threadsExpanded?: number
    siblingMessagesFound?: number
    errorsCount?: number
    errors?: string[]
  } | null
}

export interface GmailSettlementAuditReport {
  generatedAt: string
  configured: boolean
  startDate: string
  query: string
  gmail: {
    messagesChecked: number
    threadsChecked: number
    multiMessageThreads: number
    totalAttachments: number
    importedCount: number
    missingCount: number
    missingFromDb: Array<{
      messageId: string
      threadId: string
      subject: string
      emailDate: string
      payoutIds: string[]
      fileNames: string[]
      reason: string
    }>
    errors: string[]
  }
  oms: {
    unsettledPrepaidOrdersCount: number
    unsettledPrepaidOrders: Array<{
      orderId: number
      shopifyOrderName: string
      customerName: string
      totalAmount: number
      status: string
      paymentGateway: string | null
      shopifyCreatedAt: string | null
      deliveredAt: string | null
    }>
    batchesMissingUtrCount: number
  }
  lastSync: GmailSettlementStatus['lastSync']
  healthy: boolean
}

export async function getGmailSettlementStatus(): Promise<GmailSettlementStatus> {
  const response = await api.get('/api/accounts/gmail/status')
  return response.data
}

export async function syncGmailSettlements(payload?: {
  query?: string
  maxMessages?: number
  forceReimport?: boolean
  auditMissed?: boolean
}): Promise<any> {
  const response = await api.post('/api/accounts/gmail/sync', { auditMissed: true, ...payload })
  return response.data
}

export async function auditGmailSettlements(): Promise<GmailSettlementAuditReport> {
  const response = await api.get('/api/accounts/gmail/audit')
  return response.data
}

export function summarizeGmailSyncResult(res: any): { kind: 'success' | 'error'; message: string } {
  if (!res?.configured) return { kind: 'error', message: 'Gmail API is not configured.' }
  const errCount = Array.isArray(res.errors) ? res.errors.length : 0
  const base = `Easebuzz Gmail sync: ${res.emailsScanned ?? 0} email(s) scanned (${res.siblingMessagesFound || 0} in shared threads), ${res.settlementsImported ?? 0} new batch(es), ${res.matchedOrdersCount ?? 0} matched orders`
  if (errCount > 0) {
    return { kind: 'error', message: `${base} · ${errCount} error(s): ${res.errors[0]}` }
  }
  return { kind: 'success', message: `${base}.` }
}

export async function getGatewayBatchDetail(batchId: string): Promise<any> {
  const response = await api.get(`/api/accounts/gateway/batches/${encodeURIComponent(batchId)}`)
  return response.data
}

export async function getFreightBills(): Promise<any[]> {
  const response = await api.get('/api/accounts/freight/bills')
  return response.data
}

export type ProviderCode = 'EASEBUZZ' | 'PHONEPE' | 'VELOCITY' | 'DELHIVERY'

export interface ProviderBillInput {
  provider: ProviderCode
  period: string
  invoiceNumber: string
  invoiceDate: string
  taxableAmount: number
  igst: number
  cgst: number
  sgst: number
  totalAmount: number
  note?: string
}

export interface ProviderBillRow {
  provider: ProviderCode
  label: string
  kind: 'GATEWAY' | 'FREIGHT'
  period: string
  invoices: Array<Omit<ProviderBillInput, 'provider' | 'period'> & { id: number }>
  invoiceTaxable: number
  invoiceGst: number
  invoiceTotal: number
  consumption: { taxable: number; gst: number; total: number; lines: number; estimated: number; basis: string }
  variance: number | null
  status: 'MATCHED' | 'VARIANCE' | 'INVOICE_PENDING'
  ledgers: { partyLedger: string; expenseLedger: string; consumedFromLedger: string }
}

/** Each provider's monthly bill vs the charges it already deducted (our books). */
export async function getProviderBills(month: string): Promise<{ month: string; rows: ProviderBillRow[] }> {
  const response = await api.get('/api/accounts/provider-bills', { params: { month } })
  return response.data
}

export async function saveProviderBill(payload: ProviderBillInput): Promise<unknown> {
  const response = await api.post('/api/accounts/provider-bills', payload)
  return response.data
}

export async function deleteProviderBill(id: number): Promise<unknown> {
  const response = await api.delete(`/api/accounts/provider-bills/${id}`)
  return response.data
}

export interface ProviderBillSyncResponse {
  month: string
  rows: ProviderBillRow[]
  sync: {
    success: boolean
    configured: boolean
    scanned: number
    imported: number
    updated: number
    skippedClosed: number
    velocityChargesSynced?: number
    bills: Array<{ provider: ProviderCode; period: string; invoiceNumber: string; totalAmount: number; status: string }>
    errors: string[]
  }
}

export async function syncProviderBills(payload?: { month?: string; syncVelocityApiCharges?: boolean }): Promise<ProviderBillSyncResponse> {
  const response = await api.post('/api/accounts/provider-bills/sync', payload || {})
  return response.data
}

export interface PackCheck { id: number; name: string; passed: boolean; detail: string }
export interface PackGapItem { area: string; orderNo: string; reference: string; issue: string; amount: number | null }
export interface PackChecks {
  month: string
  label: string
  passed: boolean
  checks: PackCheck[]
  warnings: string[]
  gaps: number
  gapItems?: PackGapItem[]
  roll: { opening: number; sales: number; returns: number; deductions: number; receipts: number; closing: number; walletFreight: number }
  counts: { sales: number; returns: number; charges: number }
  status: { sent: { sentAt: string; to: string[]; cc: string[]; forced?: boolean } | null; held: { heldAt: string; to: string[]; failed: string[] } | null }
  recipients: { to: string[]; cc: string[]; hold: string[] }
  reportDay: number
}

/** Monthly accounts pack: checks, roll-forward and send status (builds the pack, so it takes a few seconds). */
export async function getPackChecks(month: string): Promise<PackChecks> {
  const response = await api.get('/api/accounts/pack/checks', { params: { month } })
  return response.data
}

function saveBlob(data: BlobPart, fileName: string) {
  const url = window.URL.createObjectURL(new Blob([data]))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  // Revoked later: some browsers read the blob URL after click() returns.
  setTimeout(() => window.URL.revokeObjectURL(url), 1000)
}

export const PACK_FILE_NAMES = ['01-Sales-Statewise', '02-Returns-Statewise', '03-Net-Sales-Statewise', '04-Other-Charges', '05-Order-Level', '06-Reconciliation'] as const

/** The whole pack as a ZIP: exactly what the 12th email carries. */
export async function downloadPack(month: string): Promise<void> {
  const response = await api.get('/api/accounts/pack', { params: { month }, responseType: 'blob' })
  saveBlob(response.data, `Youthnic-Accounts-Pack-${month}.zip`)
}

/** One report of the pack (file 1-6). */
export async function downloadPackFile(month: string, file: number): Promise<void> {
  const response = await api.get('/api/accounts/pack/file', { params: { month, file }, responseType: 'blob' })
  saveBlob(response.data, `${PACK_FILE_NAMES[file - 1]}-${month}.xlsx`)
}

/** Email the pack: held for the hold address when checks fail, unless force. */
export async function sendPack(month: string, force = false): Promise<{ held: boolean; sentTo: string[]; ccTo: string[]; failed: string[] }> {
  const response = await api.post('/api/accounts/pack/email', { month, force })
  return response.data
}

/** State-wise Sales & Returns register per channel, in the accounts team's Tally upload format. */
export async function downloadGstRegister(month: string): Promise<void> {
  const response = await api.get('/api/accounts/gst-register', { params: { month }, responseType: 'blob' })
  saveBlob(response.data, `Youthnic-Sales-Returns-Register-${month}.xlsx`)
}

export async function getReturnScanStatus(): Promise<{
  configured: boolean
  connected: boolean
  latencyMs: number
  totalScans?: number
  error?: string
}> {
  const response = await api.get('/api/returns/scan-status')
  return response.data
}

export async function syncReturnScans(lookbackDays = 30): Promise<{
  success: boolean
  scansChecked: number
  matchedOrders: number
  prepaidRefunded: number
  codQueued: number
  alreadyProcessed: number
  issuesSkipped: number
  errors: string[]
}> {
  const response = await api.post('/api/returns/scan-sync', { lookbackDays })
  return response.data
}

export async function sendCodRefundDigest(): Promise<{
  sent: boolean
  ordersCount: number
  recipient: string
  message: string
}> {
  const response = await api.post('/api/returns/cod-refund-digest')
  return response.data
}

