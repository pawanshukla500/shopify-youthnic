import { api } from './api-client'
import type {
  CarrierPriority,
  CodSummary,
  Order,
  OrderStatus,
  PaymentDetails,
  PaymentSummary,
  ReturnRecord,
} from './types'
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

export async function getSupportGmailStatus(): Promise<import('./types').SupportGmailStatus> {
  const response = await api.get('/api/support/gmail/status')
  return response.data
}

export async function getSupportGmailOAuthUrl(loginHint?: string): Promise<{
  success: boolean
  authUrl: string
  redirectUri: string
}> {
  const response = await api.get('/api/support/gmail/oauth/url', {
    params: loginHint ? { loginHint } : undefined,
  })
  return response.data
}

export async function syncSupportGmailNow(lookbackDays?: number): Promise<{
  success: boolean
  configured: boolean
  initialized?: boolean
  scanned: number
  ingested: number
  filteredNonShopify?: number
  skipped: number
  autoReplied?: number
  errors: string[]
}> {
  const response = await api.post(
    '/api/support/gmail/sync',
    lookbackDays ? { lookbackDays } : undefined
  )
  return response.data
}

export async function getSupportAutomationConfig(): Promise<{
  success: boolean
  config: import('./types').SupportAutomationConfig
}> {
  const response = await api.get('/api/support/automation')
  return response.data
}

export async function updateSupportAutomationConfig(
  patch: Partial<import('./types').SupportAutomationConfig>
): Promise<{
  success: boolean
  config: import('./types').SupportAutomationConfig
}> {
  const response = await api.post('/api/support/automation', patch)
  return response.data
}

export async function regenerateSupportDraft(id: number | string): Promise<{
  success: boolean
  draft: string
}> {
  const response = await api.post(`/api/support/emails/${id}/draft`)
  return response.data
}

export async function retriageOpenSupportEmails(): Promise<{
  success: boolean
  updated: number
  refundDetected: number
  exchangeCritical: number
  flagged: number
}> {
  const response = await api.post('/api/support/emails/retriage')
  return response.data
}

/** Only call after the person confirmed the dialog; the server requires it for a reshipment. */
export async function runSupportTicketAction(
  id: number | string,
  type: import('./types').SupportActionType
): Promise<{ success: boolean; result: { message: string; alreadyDone?: boolean }; draft: string }> {
  const response = await api.post(`/api/support/emails/${id}/actions`, { type, confirmed: true })
  return response.data
}

export async function sendCodRefundFormLink(
  ticketId: number | string,
  returnId?: number,
  closeTicket = true
): Promise<{
  success: boolean
  returnId: number
  sent: boolean
  closed?: boolean
  sentToOrderContact?: boolean
  alreadyShared?: boolean
  masked?: string | null
  link: string | null
  reason?: string
}> {
  const response = await api.post(
    `/api/support/emails/${ticketId}/send-cod-refund-link`,
    { ...(returnId ? { returnId } : {}), closeTicket }
  )
  return response.data
}

export async function disconnectSupportGmail(): Promise<{
  disconnected: boolean
  source: 'db' | 'env' | 'none'
  note?: string
}> {
  const response = await api.post('/api/support/gmail/disconnect')
  return response.data
}

export async function getSupportEmails(params?: {
  page?: number
  limit?: number
  urgency?: string
  category?: string
  status?: string
  search?: string
  scope?: 'master' | 'all' | 'archive'
}): Promise<{
  success: boolean
  total: number
  cutoverAt?: string
  urgentCount: number
  openCount: number
  returnCount: number
  resolvedCount?: number
  llmHandledCount?: number
  humanQueueCount?: number
  emails: import('./types').InboundEmail[]
}> {
  const response = await api.get('/api/support/emails', { params })
  return response.data
}

export async function getSupportNeedsAttention(): Promise<import('./types').SupportNeedsAttentionResponse> {
  const response = await api.get('/api/support/needs-attention')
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
  customerMemory30d?: any
  ticketMemory30d?: any
  recentCustomerTickets?: Array<{
    id: number
    subject: string
    displaySubject?: string
    shopifyOrderName?: string | null
    status: string
    urgency: string
    category: string
    createdAt: string
  }>
}> {
  const response = await api.get(`/api/support/emails/${id}`)
  return response.data
}

export async function updateSupportTicket(
  id: number | string,
  payload: {
    status?: string
    urgency?: string
    assignee?: string | null
    ticketType?: string
    tags?: string[]
    orderNumber?: string
    orderId?: number
    category?: string
  }
): Promise<{ success: boolean; email: import('./types').InboundEmail }> {
  const response = await api.patch(`/api/support/emails/${id}`, payload)
  return response.data
}

export async function addSupportTicketComment(
  id: number | string,
  body: string
): Promise<{ success: boolean; comment: any; comments: any[]; email: import('./types').InboundEmail }> {
  const response = await api.post(`/api/support/emails/${id}/comment`, { body })
  return response.data
}

export async function reanalyzeSupportTicket(
  id: number | string
): Promise<{ success: boolean; email: import('./types').InboundEmail; pipeline?: any }> {
  const response = await api.post(`/api/support/emails/${id}/reanalyze`)
  return response.data
}

export async function setSupportCutover(cutoverAt?: string): Promise<{ success: boolean; cutoverAt: string }> {
  const response = await api.post('/api/support/cutover', cutoverAt ? { cutoverAt } : {})
  return response.data
}

export async function pruneSupportMemories(): Promise<{ success: boolean; deletedFirestore: number; deletedRtdb: number }> {
  const response = await api.post('/api/support/memory/prune')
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
  gmailResult?: any
  resendResult?: any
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

export function openPrintableOrderLabel(orderId: number, refresh = false): void {
  const qs = refresh ? '?refresh=true' : ''
  window.open(getAuthenticatedUrl(`/api/orders/${orderId}/label${qs}`), '_blank')
}

export function openPrintableOrderInvoice(orderId: number): void {
  window.open(getAuthenticatedUrl(`/api/orders/${orderId}/invoice`), '_blank')
}

/**
 * Force-refetch the official shipping label (including regenerated Velocity AWBs)
 * and archive the PDF against the order in Firebase Storage.
 */
export async function refreshOrderLabel(orderId: number): Promise<{
  success: boolean
  orderId: number
  waybillNumber: string | null
  regeneratedAwb: boolean
  courier: string | null
  pdfReady: boolean
  stored: boolean
  labelStoragePath: string | null
  labelUrl: string | null
  message: string
}> {
  const response = await api.post(`/api/orders/${orderId}/label/refresh`)
  return response.data
}

/**
 * Directly download an order's shipping label as a file (PDF or HTML)
 * WITHOUT opening in a new tab.
 */
export async function downloadOrderLabelFile(
  orderId: number,
  waybillNumber?: string,
  refresh = false
): Promise<void> {
  const response = await api.get(`/api/orders/${orderId}/label/download`, {
    params: refresh ? { refresh: 'true' } : undefined,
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

