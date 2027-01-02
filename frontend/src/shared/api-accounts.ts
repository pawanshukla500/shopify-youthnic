import { api } from './api-client'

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

export interface DeliveredUnremittedItem {
  orderId: number
  shopifyOrderName: string
  customerName: string
  paymentMode: 'COD' | 'Prepaid'
  provider: string
  courier: string
  waybillNumber: string | null
  amount: number
  deliveredAt: string | null
  daysPending: number
  hasOpenReturn: boolean
}

export interface AccountsOverview {
  month: string
  label: string
  summary: Array<{ label: string; value: number | string; note?: string }>
  deliveredUnremitted?: DeliveredUnremittedItem[]
  deliveredUnremittedSummary?: {
    count: number
    totalAmount: number
    overdueCount: number
    truncated?: boolean
    byProvider?: Record<string, { count: number; totalAmount: number; overdueCount: number }>
  }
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
  totalQty?: number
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
  totalQty?: number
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

export function fileToBase64(file: File): Promise<string> {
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
  payload: { utr: string; amount?: number; receivedAt?: string; ref?: string; evidence?: { fileName: string; contentType: string; contentBase64: string } }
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
  invoices: Array<Omit<ProviderBillInput, 'provider' | 'period'> & { id: number; files?: string[] }>
  invoiceTaxable: number
  invoiceGst: number
  invoiceTotal: number
  consumption: { taxable: number; gst: number; total: number; lines: number; estimated: number; basis: string }
  variance: number | null
  status: 'MATCHED' | 'VARIANCE' | 'INVOICE_PENDING' | 'NOT_USED'
  orderCheck?: {
    matched: number
    notFound: Array<{ reference: string; ref: string; total: number }>
    differs: Array<{ reference: string; orderNo: string; billed: number; recorded: number }>
  }
  orders?: Array<{ orderNo: string; reference: string; category: string; total: number; actual: boolean }>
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

/** Read and record an uploaded PhonePe, Easebuzz, or Velocity invoice PDF or Velocity itemised .xlsx. */
export async function uploadProviderBill(file: File, period?: string): Promise<{ provider: ProviderCode; period: string; invoiceNumber: string; totalAmount: number; linesCount?: number; warning: string | null }> {
  const contentBase64 = await fileToBase64(file)
  const response = await api.post('/api/accounts/provider-bills/upload', { fileName: file.name, contentBase64, period })
  return response.data
}

export async function getProviderBillFileUrl(id: number, index: number): Promise<string> {
  const response = await api.get(`/api/accounts/provider-bills/${id}/documents/${index}`)
  return response.data.url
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
  counts: {
    sales: number
    salesQty?: number
    returns: number
    returnsQty?: number
    rto?: number
    rtoQty?: number
    exchanges?: number
    exchangesQty?: number
    cancellations?: number
    charges: number
  }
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

export interface OtherExpense { label: string; amount: number }

export interface StatementRow {
  month: string
  opening: number
  collected: number
  gatewayFees: number
  codShortfall: number
  refunds: number
  forward: number
  rto: number
  returnFreight: number
  otherFreight: number
  otherExpenses: number
  otherItems: OtherExpense[]
  expenses: number
  net: number
  closing: number
  unbilledFreight: number
  outstanding: number
}

/** Every month from the first order: opening, money collected, expenses, net carried forward. */
export async function getMonthStatement(): Promise<StatementRow[]> {
  const response = await api.get('/api/accounts/month-statement')
  return response.data.rows
}

export async function saveOtherExpenses(month: string, items: OtherExpense[]): Promise<OtherExpense[]> {
  const response = await api.put('/api/accounts/month-statement/expenses', { month, items })
  return response.data.items
}
