export type OrderStatus =
  | 'NEW'
  | 'DISPATCH_PENDING'
  | 'DISPATCHED'
  | 'SHIPPED'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'FAILED_DELIVERY'
  | 'RTO_INITIATED'
  | 'RTO_DELIVERED'
  | 'RETURN_REQUESTED'
  | 'EXCHANGE_REQUESTED'
  | 'RETURN_DISPATCHED'
  | 'RETURN_RECEIVED'
  | 'REFUNDED'
  | 'CANCELLED'

export type ShipmentStatus =
  | 'PENDING'
  | 'CREATED'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'DELIVERED'
  | 'FAILED'
  | 'RTO'
  | 'RTO_DELIVERED'
  | 'CANCELLED'
  | 'ERROR'

export type ReturnStatus =
  | 'INITIATED'
  | 'PICKUP_SCHEDULED'
  | 'PICKED_UP'
  | 'IN_TRANSIT'
  | 'RECEIVED'
  | 'QC_PENDING'
  | 'QC_APPROVED'
  | 'QC_REJECTED'
  | 'REFUND_PENDING'
  | 'REFUNDED'
  | 'CANCELLED'

export type QcStatus = 'APPROVED' | 'REJECTED' | 'PARTIAL'
export type RefundStatus = 'NONE' | 'PENDING' | 'PROCESSED' | 'FAILED'
export type CarrierPriority = 'DELHIVERY_FIRST' | 'VELOCITY_FIRST'
export type CourierChoice = 'Delhivery' | 'Velocity'

export interface OrderItem {
  id: number
  orderId: number
  shopifyVariantId: string | null
  sku: string | null
  title: string
  variantTitle?: string | null
  imageUrl?: string | null
  quantity: number
  price: number
  returnable: boolean
}

export interface TrackingLog {
  id: number
  shipmentId: number
  status: string
  location: string | null
  remark: string | null
  scannedAt: string
}

export interface Shipment {
  manifestedByOms?: boolean
  pickupBatch?: {
    key: string; pickupLocation: string; pickupDate: string; pickupTime: string; status: string;
    pickupId: string | null; submittedPackageCount: number; message: string | null;
  } | null
  id: number
  orderId: number
  waybillNumber: string | null
  orderIdDelhivery: string | null
  courier: string | null
  paymentMode: string | null
  codAmount: number | null
  declaredValue: number | null
  codCollected: boolean
  codCollectedAt: string | null
  codRemitted: boolean
  codRemittedAt: string | null
  codRemittanceRef: string | null
  codRemittedAmount: number | null
  status: ShipmentStatus
  trackingStatus: string | null
  trackingLocation: string | null
  trackingUpdatedAt: string | null
  trackingHistory: unknown
  labelUrl: string | null
  labelStoragePath?: string | null
  epodStoragePath?: string | null
  epodReceivedBy?: string | null
  epodReceivedAt?: string | null
  signatureStoragePath?: string | null
  declaredWeightGrams?: number | null
  billedWeightGrams?: number | null
  chargedZone?: string | null
  initialCost?: number | null
  reversalAmount?: number | null
  revisedCost?: number | null
  hasReversal?: boolean | null
  reversalReason?: string | null
  totalDebited?: number | null
  totalCredited?: number | null
  netBilledCost?: number | null
  weightMismatch?: boolean
  mismatchDetails?: string | null
  billingStatus?: string | null
  walletTransactions?: WalletTransactionEntry[] | null
  /** Shipping cost per leg incl. GST; ESTIMATE until the Delhivery ledger is uploaded (ACTUAL). */
  forwardCharge?: number | null
  rtoCharge?: number | null
  shippingCostSource?: 'ESTIMATE' | 'ACTUAL' | null
  rtoChargeSource?: 'ESTIMATE' | 'ACTUAL' | null
  shippingCostUpdatedAt?: string | null
  errorMessage: string | null
  retryCount: number
  trackingLogs?: TrackingLog[]
}

export interface WalletTransactionEntry {
  txnId: string
  date: string
  type: 'debit' | 'credit'
  amount: number
  description: string
  status: string
  zone?: string
  weight?: number
  closureDate?: string
  orderRef?: string
}

export interface AwbChargesAudit {
  waybill: string
  hasLedgerRecords: boolean
}

export interface ReturnItem {
  id: number
  returnId: number
  orderItemId: number
  quantity: number
  orderItem?: OrderItem
}

export interface Notification {
  id?: number
  orderId?: number
  type?: string
  channel?: string
  status?: string
  message?: string
  sentAt?: string | null
  createdAt?: string
  [key: string]: unknown
}

export interface Order {
  id: number
  shopifyOrderId: string
  shopifyOrderName: string
  shopifyOrderNumber: number
  customerName: string
  customerPhone: string
  customerEmail: string | null
  customerAddress: string
  customerCity: string
  customerState: string
  customerPincode: string
  customerCountry: string
  totalAmount: number
  totalShipping?: number | null
  totalDiscounts?: number | null
  totalTax?: number | null
  totalOutstanding?: number | null
  taxesIncluded?: boolean | null
  taxLines?: Array<{ title: string; rate: number; price: string }> | null
  discountCodes?: Array<{ code: string; amount: string; type: string }> | null
  shippingTitle?: string | null
  shopifyNote?: string | null
  additionalDetails?: Array<{ name: string; value: string }> | null
  currency: string
  paymentMethod: string | null
  financialStatus: string | null
  fulfillmentStatus: string | null
  tags?: string | null
  sourceName: string | null
  salesChannel: string | null
  paymentGateway: string | null
  paymentAggregator?: string | null
  paymentProvider?: string | null
  paymentProviderPaymentId?: string | null
  gokwikPaymentId?: string | null
  gatewayTransactionId: string | null
  paymentAuthorizationKey?: string | null
  paymentVerified: boolean
  paymentVerifiedAt: string | null
  paymentVerificationSource: string | null
  paymentReference: string | null
  paymentInstrument?: string | null
  refundRrn?: string | null
  refundArn?: string | null
  refundSource?: string | null
  refundGatewayStatus?: 'INITIATED' | 'CREDITED' | 'SETTLED' | 'MANUAL_RECORDED' | 'FAILED' | string | null
  refundReferenceUpdatedAt?: string | null
  refundSummary?: OrderRefundSummary | null
  status: OrderStatus
  shopifyCreatedAt: string
  shopifyUpdatedAt: string | null
  deliveredAt?: string | null
  /** Money credited to Youthnic's bank (prepaid settlement or COD remittance). */
  paymentReceivedAt?: string | null
  paymentReceivedAmount?: number | null
  paymentReceivedUtr?: string | null
  paymentReceivedRef?: string | null
  paymentReceivedSource?: string | null
  gatewayFee?: number | null
  accountsClosedAt?: string | null
  createdAt: string
  updatedAt: string
  items?: OrderItem[]
  shipment?: Shipment | null
  returns?: ReturnRecord[]
  notifications?: Notification[]
  gatewaySettlementOrders?: Array<{
    id: number
    transactionAmount: number
    serviceCharge: number
    gst: number
    netAmount: number
    easebuzzTrxnId?: string | null
    merchantTrxnId?: string | null
    transactionDate?: string | null
    bankUtr?: string | null
    status: string
    batch?: {
      batchId: string
      gateway: string
      settlementDate: string
      bankUtr?: string | null
      verificationStatus?: string | null
    } | null
  }>
  estimatedShippingCost?: number
  actualShippingCost?: number | null
  shippingAudited?: boolean | null
  weightDiscrepancy?: boolean | null
  weightDiscrepancyNote?: string | null
  shippingZone?: string
  shippingZoneCode?: string
  packingVideos?: PackingVideo[]
  deliverOrderCount?: number | null
  rtoRiskLevel?: 'LOW' | 'MEDIUM' | 'HIGH' | null
  rtoRiskReason?: string | null
  rtoRiskLabel?: string | null
  expectedDispatchAt?: string | null
  dispatchDelayed?: boolean
  isDispatchOverdue?: boolean
  dispatchOverdueHours?: number
  dispatchSlaHours?: number
  deliveryFailure?: DeliveryFailure | null
  hasNdrException?: boolean
  ndrReason?: string | null
  ndrAttempts?: number | null
  /** Orders page queue from classifyOrderTab (new, dispatch, ready, transit, delivered, closed, return, cancel). */
  operationalTab?: string | null
  hasUrgentSupport?: boolean
  supportFlag?: string | null
}

export type NdrActionType = 'RE-ATTEMPT' | 'DEFER_DLV' | 'EDIT_DETAILS' | 'RTO'

export interface OrderNdrDetails {
  orderId: number
  shopifyOrderName: string
  orderStatus: OrderStatus | string
  isActiveNdr: boolean
  courier: 'Velocity' | 'Delhivery'
  subCarrier?: string | null
  waybillNumber?: string | null
  shipmentStatus?: ShipmentStatus | string | null
  trackingStatus?: string | null
  trackingLocation?: string | null
  trackingUpdatedAt?: string | null
  ndrReason?: string | null
  attemptsCount: number
  maxReattempts: number
  supportedActions: NdrActionType[]
  liveRefreshed?: boolean
  customer: {
    name: string
    phone?: string | null
    address?: string | null
    city?: string | null
    state?: string | null
    pincode?: string | null
  }
  payment: {
    method: string
    amount: number
    currency: string
    gateway?: string | null
  }
  recentScans: Array<{
    status: string
    location?: string | null
    remark?: string | null
    scannedAt?: string | null
  }>
  ndrNotificationsCount: number
  lastNdrNotifiedAt?: string | null
  previousActions: Array<{
    id: number
    message: string
    createdAt: string
  }>
}


export interface OrderRefundSummary {
  isRefunded: boolean
  isPartial: boolean
  isManualCod: boolean
  refundAmount: number | null
  shopifyRefundId: string | null
  refundTransactionId: string | null
  refundRrn: string | null
  refundArn: string | null
  settlementBatchUtr: string | null
  refundSource: string | null
  customerRefundSource: string | null
  paymentInstrument: string | null
  paymentProvider: string | null
  refundGatewayStatus: 'INITIATED' | 'CREDITED' | 'SETTLED' | 'MANUAL_RECORDED' | 'FAILED' | null
  refundProcessedAt: string | null
  refundCreditedAt: string | null
  checkoutReference: string | null
  manualAccountUsed: string | null
  manualRefundMode: string | null
  emailSentAt: string | null
  emailTemplateType: string | null
  rrnEmailSentAt: string | null
  evidenceUrl: string | null
}

export interface ReturnRecord {
  id: number
  orderId: number
  shopifyReturnId: string | null
  returnReason: string
  returnStatus: ReturnStatus
  returnWaybillNumber: string | null
  returnShipmentStatus: string | null
  forwardWaybill?: string | null
  carrier?: string | null
  pickupAutomatic?: boolean
  trackingStatus?: string | null
  trackingLocation?: string | null
  labelUrl?: string | null
  pickedUpAt?: string | null
  receivedAt?: string | null
  trackingUpdatedAt?: string | null
  // Reverse pickup issue (failed attempt, courier exception, or SLA exceeded)
  pickupScheduledAt?: string | null
  pickupIssue?: string | null
  pickupIssueAt?: string | null
  reverseShipmentHistory?: Array<{ waybill: string; carrier: string; status: string; cancelledAt: string; reason?: string; replacedBy?: string; by?: string }> | null
  /** Computed by GET /api/returns: whether pickup actions are allowed, and why not. */
  pickupAction?: {
    issue: string | null
    reraise: { enabled: boolean; reason: string }
    reschedule: { enabled: boolean; reason: string }
  }
  // Owner decision for a return received with an issue
  issueDecision?: 'FULL_REFUND' | 'PARTIAL_REFUND' | 'HOLD' | 'REJECT' | null
  issueReason?: string | null
  issueDecisionAt?: string | null
  // Customer return portal
  pickupCustomerResponse?: {
    action: 'CONFIRM_AVAILABLE' | 'UPDATE_CONTACT' | 'RESCHEDULE'
    phone?: string
    address?: string
    pincode?: string
    preferredDate?: string
    note?: string
    at: string
  } | null
  /** Masked bank/UPI details the COD customer shared; full details only via reveal. */
  refundDetails?: { method: 'UPI' | 'BANK'; masked: string; purgedAt: string | null; updatedAt: string } | null
  /** Latest Cashfree transfer of a COD refund, if one was sent. */
  payouts?: Array<{
    transferId: string
    status: 'SENDING' | 'PENDING' | 'PAID' | 'FAILED' | 'REVERSED'
    amount: number
    masked: string
    utr: string | null
    error: string | null
    createdAt: string
  }>
  /** Signed customer portal link (null when RETURN_PORTAL_SECRET is unset). */
  portalLink?: string | null
  refundStatus: RefundStatus
  refundAmount: number | null
  shopifyRefundId: string | null
  refundTransactionId?: string | null
  refundRrn?: string | null
  refundArn?: string | null
  refundSource?: string | null
  refundGatewayStatus?: 'INITIATED' | 'CREDITED' | 'SETTLED' | 'MANUAL_RECORDED' | 'FAILED' | string | null
  refundProcessedAt: string | null
  refundCreditedAt?: string | null
  refundEmailSentAt?: string | null
  qcStatus: QcStatus | null
  qcRemark: string | null
  qcCheckedAt: string | null
  customerNotified: boolean
  /** Reverse-pickup shipping cost incl. GST. */
  shippingCharge?: number | null
  shippingCostSource?: 'ESTIMATE' | 'ACTUAL' | null
  // Exchange fields
  isExchange?: boolean
  exchangeType?: 'SIZE' | 'SKU' | string | null
  exchangeVariantId?: string | null
  exchangeSku?: string | null
  exchangeTitle?: string | null
  exchangeForwardAwb?: string | null
  exchangeForwardShipmentId?: string | null
  exchangeForwardStatus?: string | null
  exchangeDispatchMode?: 'IMMEDIATE' | 'ON_PICKUP' | 'ON_RECEIVED' | null
  exchangeLabelUrl?: string | null

  errorMessage: string | null
  createdAt: string
  updatedAt: string
  items?: ReturnItem[]
  order?: Order
}

export interface PackingVideo {
  id: number
  orderId: number
  vmsVideoId: string
  vmsOrderId: string
  trackingId: string | null
  marketplace: string | null
  stationId: string | null
  startedAt: string | null
  endedAt: string | null
  recordedAt: string | null
  durationMs: number | null
  sizeBytes: number | null
  mimeType: string | null
  width: number | null
  height: number | null
  fps: number | null
  uploadStatus: string
  uploadedAt: string | null
  reviewStatus: string | null
  playbackUrl: string | null
  playbackExpiresAt: string | null
  playbackFetchedAt: string | null
  syncedAt: string
  createdAt: string
  updatedAt: string
}

export interface AccountTrailEvent {
  id: number
  orderId: number
  returnId: number | null
  eventType: string
  actorType: 'USER' | 'SYSTEM' | 'EXTERNAL'
  actorUid: string | null
  actorEmail: string | null
  actorName: string | null
  actorRole: string | null
  source: string | null
  status: string | null
  amount: number | null
  currency: string | null
  refundMode: string | null
  accountUsed: string | null
  externalReference: string | null
  note: string | null
  evidenceFileName: string | null
  evidenceContentType: string | null
  evidenceUrl: string | null
  metadata?: Record<string, unknown> | null
  createdAt: string
}

export interface PaymentDetails {
  paymentGateway: string | null
  gatewayTransactionId: string | null
  paymentMethod: string | null
  paymentVerified: boolean
  paymentVerifiedAt: string | null
  paymentVerificationSource: string | null
  paymentReference: string | null
  totalAmount: number
  currency: string
  financialStatus: string | null
}

export interface PaymentSummaryGroup {
  paymentGateway: string | null
  _count: { _all: number }
  _sum: { totalAmount: number | null }
}

export interface PaymentSummary {
  byGateway: PaymentSummaryGroup[]
  unverifiedPrepaidOrders: number
  threeWaySummary?: {
    delhiveryCod: {
      channel: string
      source: string
      orderCount: number
      totalAmount: number
      collectedAmount: number
      remittedAmount: number
      outstandingAmount: number
    }
    velocityCod?: {
      channel: string
      source: string
      orderCount: number
      totalAmount: number
      collectedAmount: number
      remittedAmount: number
      outstandingAmount: number
    }
    gokwikPrepaid: {
      channel: string
      source: string
      orderCount: number
      totalAmount: number
      verifiedCount: number
      unverifiedCount: number
    }
    phonepePrepaid: {
      channel: string
      source: string
      orderCount: number
      totalAmount: number
      verifiedCount: number
      unverifiedCount: number
    }
  }
}

export interface ShippingEstimate {
  success: boolean
  orderId: number
  shopifyOrderName: string
  waybillNumber: string | null
  originPincode: string
  destinationPincode: string
  paymentMode: string
  chargeableWeightGrams: number
  charges: any
  actualAudit?: AwbChargesAudit | null
  note: string
}

export interface AuthUser {
  id: string
  name: string
  email: string
  role: string
  avatar: string
}

export interface CodOutstandingEntry {
  shipmentId?: number
  orderId?: number
  waybillNumber: string | null
  orderName: string
  customerName: string
  customerCity?: string | null
  codAmount: number | null
  collectedAt: string | null
}

export interface CodRemittedEntry {
  shipmentId?: number
  orderId?: number
  waybillNumber: string | null
  orderName: string
  customerName: string
  customerCity?: string | null
  codAmount: number | null
  codRemittedAmount: number | null
  remittanceRef: string | null
  remittedAt: string | null
}

export interface CodPendingDeliveryEntry {
  shipmentId?: number
  orderId?: number
  waybillNumber: string | null
  orderName: string
  customerName: string
  customerCity?: string | null
  codAmount: number | null
  status: string
}

export interface CodSummary {
  collectedCount: number
  collectedAmount: number
  remittedCount: number
  remittedAmount: number
  outstandingCount: number
  outstandingAmount: number
  pendingDeliveryCount?: number
  pendingDeliveryAmount?: number
  outstanding: CodOutstandingEntry[]
  remitted?: CodRemittedEntry[]
  pendingDelivery?: CodPendingDeliveryEntry[]
}

export interface CarrierBreakdown {
  name: string
  total: number
  totalShipments?: number
  inTransit: number
  delivered: number
  ndr: number
  configured: boolean
  status?: string
}

export interface ShippingCarriersStats {
  priority: CarrierPriority
  activePriority?: CarrierPriority
  autoFailover?: boolean
  delhivery: CarrierBreakdown
  velocity: CarrierBreakdown
}

export interface ShippingPreferences {
  priority: CarrierPriority
  autoFailover: boolean
  codCourier: 'AUTO' | 'DELHIVERY' | 'VELOCITY'
  prepaidCourier: 'AUTO' | 'DELHIVERY' | 'VELOCITY'
  velocityWarehouseId: string
  velocityAutoRemittance: boolean
  velocityConfigured: boolean
}

export interface RailReconSummary {
  orderCount: number
  totalAmount: number
  collectibleAmount?: number
  receivedAmount?: number
  pendingAmount?: number
  collectedAmount?: number
  remittedAmount?: number
  pendingRemittance?: number
  inTransitAmount?: number
  verifiedCount?: number
  unverifiedCount?: number
  estimatedFees?: number
  estimatedPayout?: number
  estimatedCodFee?: number
  settlementChannel: string
  payoutSchedule: string
}

export interface LifecycleBucketMetric {
  count: number
  qty: number
  amount: number
}

export interface DashboardStats {
  success: boolean
  timestamp: string
  period?: string
  excludedCounts?: {
    exchanges: number
    exchangeQty: number
    exchangeReturns?: number
    duplicateDrafts: number
  }
  latestSettlement?: {
    batchId: string
    gateway: string
    settlementDate: string
    netAmount: number
    grossAmount: number
    feeAmount: number
    gstAmount: number
    bankUtr?: string | null
    orderCount: number
    refundCount: number
    refundAmount: number
    verificationStatus: string
  } | null
  carriers?: ShippingCarriersStats
  kpis: {
    totalRevenue: number
    totalOrders: number
    totalQty?: number
    averageOrderValue: number
    deliveredRevenue?: number
    deliveredQty?: number
    totalDiscounts?: number
    totalShippingCollected?: number
    totalTax?: number
    openCount?: number
    openQty?: number
    openRevenue?: number
    cancelledCount?: number
    cancelledQty?: number
    cancelledRevenue?: number
    rtoCount?: number
    rtoQty?: number
    rtoRevenue?: number
    customerReturnCount?: number
    customerReturnQty?: number
    customerReturnRevenue?: number
    exchangeOrdersCount?: number
    exchangeQty?: number
    exchangeReturnsCount?: number
    expectedCollectible?: number
    gatewayFeesDeducted?: number
    bankReceivedAmount?: number
    bankReceivedPercent?: number
    refundPendingOnLostAmount?: number
    pendingDeliveredUnremitted?: number
    pendingOpenInTransit?: number
    pendingPaymentTotal?: number
    prepaidCount: number
    prepaidRevenue: number
    prepaidRatio: number
    codCount: number
    codRevenue: number
    codRatio: number
    readyToDispatch: number
    prepaidPendingDispatchCount?: number
    delayedDispatchCount?: number
    /** Orders not yet with the courier; `waiting` includes `late`. */
    dispatchSla?: Record<'prepaid' | 'cod', { hours: number; waiting: number; late: number }>
    activeShipments: number
    deliveredCount: number
    ndrExceptions: number
    totalReturnsCount: number
    returnRate: number
    totalEstimatedLogisticsCost?: number
  }
  lifecycle?: {
    delivered: LifecycleBucketMetric
    open: LifecycleBucketMetric
    cancelled: LifecycleBucketMetric
    rto: LifecycleBucketMetric
    customerReturn: LifecycleBucketMetric
    total: LifecycleBucketMetric
  }
  reconciliation: {
    delhiveryCod: RailReconSummary
    velocityCod?: RailReconSummary
    gokwikPrepaid: RailReconSummary
    phonepePrepaid: RailReconSummary
    manualPrepaid: RailReconSummary
  }
  funnel: {
    intake: { total: number; unverified: number }
    warehouse: { dispatchPending: number; dispatched: number }
    logistics: { shipped: number; inTransit: number; outForDelivery: number }
    finalMile: { delivered: number; failedDelivery: number; rtoInitiated: number; rtoDelivered: number; cancelled?: number }
    returns: { requested: number; dispatched: number; received: number; refunded: number }
  }
  dailyTrend?: Array<{
    date: string
    label: string
    orders: number
    revenue: number
    qty?: number
    codOrders: number
    prepaidOrders: number
    deliveredOrders?: number
    deliveredRevenue?: number
    deliveredQty?: number
    openOrders?: number
    openRevenue?: number
    openQty?: number
    excludedOrders?: number
    excludedRevenue?: number
    excludedQty?: number
  }>
  topStates: Array<{
    state: string
    orders: number
    qty?: number
    revenue: number
    citiesCount: number
    percentage: number
  }>
  actionItems: Array<{
    id: string
    priority: 'critical' | 'high' | 'medium' | 'info'
    category: string
    title: string
    description: string
    actionText: string
    filterParam: string
  }>
  recentOrders: Array<{
    id: number
    shopifyOrderId: string
    shopifyOrderName: string
    customerName: string
    customerCity: string
    customerState: string
    customerPhone: string
    totalAmount: number
    currency: string
    status: OrderStatus
    paymentGateway: string | null
    paymentMethod: string | null
    paymentVerified: boolean
    salesChannel: string | null
    itemsCount: number
    totalQty?: number
    isExchange?: boolean
    waybillNumber: string | null
    estimatedShippingCost?: number
    shippingZone?: string
    shippingZoneCode?: string
    createdAt: string
  }>

  delhiveryStatus: {
    tokenConfigured: boolean
    originPincode: string
    originCity: string
    originState: string
  }
}

export interface SupportNeedsAttentionItem {
  id: number
  orderId: number | null
  shopifyOrderName: string | null
  fromName: string
  fromEmail: string
  subject: string
  preview: string
  category: string
  urgency: string
  reason: string | null
  createdAt: string
}

export interface SupportNeedsAttentionResponse {
  success: boolean
  dateKey: string
  total: number
  urgentCount: number
  humanCount: number
  items: SupportNeedsAttentionItem[]
}

export interface MonthlyReportItem {
  month: string
  monthKey: string
  isMtd?: boolean
  noOfOrders: number
  prepaidCount: number
  codCount?: number
  prepaidPercent: number
  grossAmount: number
  grossQty: number
  discounts?: number
  discountAmount?: number
  shippingCollected?: number
  taxAmount?: number
  deliveredCount?: number
  deliveredQty?: number
  deliveredAmount?: number
  netDeliveredAmount?: number
  openCount?: number
  openQty?: number
  openAmount?: number
  cancelledCount?: number
  cancelledQty?: number
  cancelQty?: number
  cancelledAmount?: number
  cancelAmount?: number
  sellerCancelCount?: number
  rtoCount?: number
  rtoQty?: number
  rtoAmount?: number
  customerReturnCount?: number
  customerReturnQty?: number
  customerReturnAmount?: number
  exchangeCount?: number
  exchangeQty?: number
  rtoCancelAmount: number
  rtoCancelQty: number
  sellerCancelAmount: number
  sellerCancelQty: number
  forwardSalesAmount: number
  forwardSalesQty: number
  manifestedCount?: number
  shippingCostF: number
  shippingCostR: number
  forwardFreight?: number
  rtoFreight?: number
  returnFreight?: number
  actualFreight?: number
  actualFreightCoveragePct?: number
  codCollectionFee: number
  paymentGatewayFee: number
  refundsOnCollectible?: number
  gatewayFeesDeducted?: number
  collectibleAmount?: number
  expectedCollectible?: number
  receivedPayment: number
  receivedPrepaid?: number
  receivedCod?: number
  pendingPayment?: number
  pendingOnDelivered?: number
  pendingOnOpen?: number
  pendingDeliveredUnremitted?: number
  pendingOpenInTransit?: number
  unrefundedOnLostAmount?: number
}

export interface CourierReportItem {
  courierName: string
  totalOrders: number
  totalQty?: number
  deliveredOrders?: number
  inTransitOrders?: number
  totalCost: number
  forwardFreight?: number
  rtoFreight?: number
  totalRtoOrders: number
  customerReturnOrders?: number
  avgPerOrderAmount: number
  rtoPercent: number
  actualFreightPct?: number
}

export interface StateReportItem {
  state: string
  orderCount: number
  totalQty?: number
  percentage: number
  grossRevenue: number
  netDeliveredRevenue?: number
  prepaidCount: number
  codCount: number
  prepaidPercent: number
  citiesCount: number
  topCities: string[]
  deliveredCount: number
  openCount?: number
  cancelledCount?: number
  rtoCount: number
  customerReturnCount?: number
  rtoRate: number
}

export interface AnalyticsData {
  success: boolean
  timestamp: string
  filters?: {
    startDate: string | null
    endDate: string | null
    dateBasis: 'order' | 'delivery'
    includeEmptyMonths: boolean
  }
  excludedCounts?: {
    exchanges: number
    exchangeQty: number
    exchangeReturns?: number
    duplicateDrafts: number
  }
  kpis: {
    totalOrders: number
    totalQty?: number
    totalGrossRevenue: number
    totalDiscounts?: number
    totalDeliveredOrders?: number
    totalDeliveredQty?: number
    totalDeliveredRevenue?: number
    totalOpenAmount?: number
    totalCollectibleAmount?: number
    totalBankReceived?: number
    totalReceivedPrepaid?: number
    totalReceivedCod?: number
    totalRefundsOnCollectible?: number
    totalGatewayFeesDeducted?: number
    totalPendingPayment?: number
    totalUnrefundedOnLostAmount?: number
    totalPrepaidOrders: number
    totalCodOrders: number
    prepaidRatio: number
    totalShippingSpend: number
    totalForwardFreight?: number
    totalRtoFreight?: number
    totalReturnFreight?: number
    totalStatesCount: number
  }
  executiveInsights?: ExecutiveInsights
  accountStrategist?: AccountStrategistData
  distributionSchedule?: DistributionSchedule
  monthlyReport: MonthlyReportItem[]
  courierReport: CourierReportItem[]
  stateReport: StateReportItem[]
}

export interface StrategicRecommendation {
  priority: 'HIGH' | 'MEDIUM' | 'GROWTH'
  title: string
  action: string
  impact: string
}

export interface ExecutiveInsights {
  realizedNetMargin: number
  netMarginPercent: number
  averageOrderValue: number
  deliverySuccessRate: number
  rtoLossRate: number
  momGrowthRate: number
  momComparisonType?: 'FULL_MONTH' | 'MTD_VS_PRIOR_MTD' | 'INSUFFICIENT_DATA'
  momComparisonLabel?: string
  dataQualityScore: number
  totalRefundsDebited: number
  totalGatewayFeeDeducted: number
  strategicRecommendations: StrategicRecommendation[]
}

export interface CustomerAccountItem {
  accountKey?: string // unique per account; phone is 'N/A' for every customer without one
  phone: string
  name: string
  email: string | null
  city: string
  state: string
  orderCount: number
  saleOrderCount?: number
  saleQty?: number
  deliveredCount: number
  rtoCount: number
  cancelledCount?: number
  customerReturnCount?: number
  lifetimeGross: number
  lastOrderDate: string
  healthScore: 'GREEN' | 'YELLOW' | 'RED'
  segment: 'CHAMPION' | 'LOYAL' | 'POTENTIAL' | 'AT_RISK' | 'CANNOT_LOSE' | 'NEW'
  recommendedPlay: string
}

export interface RfmSegmentDetail {
  count: number
  totalRevenue: number
  description: string
  play: string
}

export interface RfmSummary {
  champions: RfmSegmentDetail
  loyal: RfmSegmentDetail
  potential: RfmSegmentDetail
  atRisk: RfmSegmentDetail
  cannotLoseThem: RfmSegmentDetail
  newCustomers: RfmSegmentDetail
}

export interface AccountStrategistData {
  totalCustomerAccounts: number
  repeatCustomerAccounts: number
  repeatCustomerRate: number
  avgCustomerLtv: number
  repeatRevenueShare: number
  rfmSummary: RfmSummary
  topAccounts: CustomerAccountItem[]
  pagination?: {
    page: number
    limit: number
    totalFiltered: number
    totalPages: number
  }
}

export interface DistributionScheduleItem {
  name: string
  cron: string
  humanSchedule: string
  targetAudience: string
  status: string
}

export interface DistributionSchedule {
  dailyReport: DistributionScheduleItem
  weeklyReport: DistributionScheduleItem
  lastDistribution: {
    id: number
    recipient: string
    name: string | null
    subject: string
    status: string
    timestamp: string
  } | null
  totalDistributionsCount: number
}

export interface DistributionHistoryItem {
  id: number
  recipientEmail: string
  recipientName: string
  subject: string
  status: string
  resendId: string | null
  errorMessage: string | null
  htmlPreview?: string | null
  metadata: any
  createdAt: string
  sentAt: string | null
}

export interface DistributeReportPayload {
  recipientEmail: string
  recipientName?: string
  reportType: 'EXECUTIVE_PL_DIGEST' | 'CUSTOMER_ACCOUNTS_DIGEST' | 'TERRITORY_LOGISTICS_DIGEST'
  scope?: string
  notes?: string
}

export interface SystemUser {
  id: string
  name: string
  email: string
  role: string
  department: string
  phone: string
  status: 'ACTIVE' | 'INACTIVE'
  avatar: string
  createdAt: string
  lastActive: string
  firebaseUid?: string | null
  loginEnabled?: boolean
}

export interface WebhookEndpoint {
  name: string
  path: string
  method: string
  active: boolean
  latency?: string
}

export interface SystemStatusData {
  success: boolean
  timestamp: string
  stack: {
    nodeVersion: string
    platform: string
    architecture: string
    uptimeSeconds: number
    memoryRssMb: number
    memoryHeapUsedMb: number
    env: string
    port: number
  }
  database: {
    status: string
    provider: string
    host: string
    databaseName: string
    connectionPool: string
    totalOrders: number
    totalShipments: number
    totalReturns: number
    latestOrderName: string
    latestOrderDate: string | null
  }
  shopify: {
    status: string
    shopDomain: string
    apiVersion: string
    authMode: string
    syncStartDate: string
    webhooksConfigured: boolean
    endpointUrl: string
  }
  delhivery: {
    status: string
    environment: string
    originHub: string
    originPincode: string
    city: string
    state: string
    shippingMode: string
    labelSize: string
    baseUrl: string
  }
  velocity?: {
    status: string
    baseUrl: string
    warehouseId: string
    enabled: boolean
    hasToken: boolean
  }
  shipping?: {
    priority: CarrierPriority
    delhiveryConfigured: boolean
    velocityConfigured: boolean
  }
  payments: {
    gokwik: {
      name: string
      role: string
      status: string
      features: string[]
    }
    easebuzz: {
      name: string
      role: string
      status: string
      features: string[]
    }
    phonepe: {
      name: string
      role: string
      status: string
      features: string[]
    }
    codEngine: {
      name: string
      role: string
      status: string
      features: string[]
    }
  }
  whatsapp: {
    provider: string
    status: string
    senderPhone: string
    activeTemplates: string[]
  }
  kwikengage?: {
    status: string
    apiEndpoint?: string
    merchantId?: string
    authHeader: string
    senderNumber: string
    wabaId?: string
    criticalTriggers: Array<{ name: string; code: string; action: string }>
  }
  webhooks: WebhookEndpoint[]
}

export interface PingResults {
  success: boolean
  timestamp: string
  results: Record<string, { status: 'ok' | 'error'; latencyMs: number; message?: string }>
}

export interface KwikEngageStatusData {
  success: boolean
  status: 'ok' | 'unauthorized' | 'error'
  latencyMs: number
  apiUrl?: string
  merchantId?: string
  senderPhone: string
  wabaId?: string
  apiKeyConfigured: boolean
  merchantIdConfigured: boolean
  message?: string
}

export interface ShopifyProductImage {
  id?: number
  product_id?: number
  position?: number
  created_at?: string
  updated_at?: string
  alt?: string | null
  width?: number
  height?: number
  src: string
  variant_ids?: number[]
  admin_graphql_api_id?: string
}

export interface ShopifyProductOption {
  id?: number
  product_id?: number
  name: string
  position?: number
  values: string[]
}

export interface ShopifyProductVariant {
  id?: number
  product_id?: number
  title: string
  price: string
  sku?: string | null
  position?: number
  inventory_policy?: string
  compare_at_price?: string | null
  fulfillment_service?: string
  inventory_management?: string | null
  option1?: string | null
  option2?: string | null
  option3?: string | null
  created_at?: string
  updated_at?: string
  taxable?: boolean
  barcode?: string | null
  grams?: number
  weight?: number
  weight_unit?: string
  inventory_item_id?: number
  inventory_quantity?: number
  old_inventory_quantity?: number
  requires_shipping?: boolean
  admin_graphql_api_id?: string
}

export interface ShopifyProduct {
  id: number
  title: string
  body_html?: string | null
  vendor: string
  product_type?: string
  created_at?: string
  handle?: string
  updated_at?: string
  published_at?: string | null
  template_suffix?: string | null
  status: 'active' | 'draft' | 'archived'
  published_scope?: string
  tags?: string
  admin_graphql_api_id?: string
  variants: ShopifyProductVariant[]
  options: ShopifyProductOption[]
  images: ShopifyProductImage[]
  image?: ShopifyProductImage | null
  total_inventory?: number
}

export interface ProductSummaryData {
  total: number
  active: number
  draft: number
  archived: number
  outOfStock: number
  lowStock: number
  totalInventory: number
}

export interface CreateProductInput {
  title: string
  body_html?: string
  vendor?: string
  product_type?: string
  status?: 'active' | 'draft' | 'archived'
  tags?: string
  price?: string | number
  compare_at_price?: string | number
  sku?: string
  barcode?: string
  inventory_quantity?: number
  images?: Array<{ src: string; alt?: string; position?: number }>
  options?: Array<{ name: string; values: string[] }>
  variants?: Array<{
    title?: string
    price: string | number
    compare_at_price?: string | number | null
    sku?: string
    barcode?: string
    inventory_quantity?: number
    option1?: string
    option2?: string
    option3?: string
    weight?: number
    weight_unit?: string
    requires_shipping?: boolean
  }>
}

export interface UpdateProductInput {
  title?: string
  body_html?: string
  vendor?: string
  product_type?: string
  status?: 'active' | 'draft' | 'archived'
  tags?: string
  images?: Array<{ id?: number; src: string; alt?: string; position?: number }>
  variants?: Array<{
    id?: number
    title?: string
    price?: string | number
    compare_at_price?: string | number | null
    sku?: string
    barcode?: string
    inventory_quantity?: number
    option1?: string
    option2?: string
    option3?: string
    weight?: number
    weight_unit?: string
  }>
}

// ─── Consumer Email Communications & Resend ─────────────
export type EmailTemplateType =
  | 'TRANSIT_DELAY'
  | 'DISPATCH_DELAY'
  | 'IN_TRANSIT'
  | 'OUT_FOR_DELIVERY'
  | 'NDR_ALERT'
  | 'DELIVERED'
  | 'ORDER_CONFIRMED'
  | 'RETURN_INITIATED'
  | 'RETURN_RECEIVED'
  | 'RETURN_REFUND'
  | 'SUPPORT_REPLY'
  | 'CUSTOM'

export interface DelayedInTransitShipment {
  orderId: number
  shopifyOrderId: string
  shopifyOrderName: string
  customerName: string
  customerEmail: string | null
  customerPhone: string
  totalAmount: number
  waybillNumber: string | null
  courier: string
  currentLocation: string
  status: string
  latestRemark: string | null
  latestScanStatus: string | null
  latestScanAt: string | null
  flaggedReason: string
  expectedDeliveryDate: string | null
  dispatchedAt: string
  daysInTransit: number
  daysOverdue: number
  isPastExpectedDate: boolean
  alreadyNotified: boolean
  lastNotifiedAt: string | null
  itemCount: number
  items: Array<{ title: string; quantity: number; price: number }>
}

export interface EmailLog {
  id: number
  orderId?: number | null
  shopifyOrderName?: string | null
  recipientEmail: string
  recipientName?: string | null
  subject: string
  templateType: EmailTemplateType
  status: 'SENT' | 'DELIVERED' | 'FAILED' | 'SIMULATED' | 'PENDING'
  resendId?: string | null
  waybillNumber?: string | null
  courier?: string | null
  currentLocation?: string | null
  delayReason?: string | null
  expectedDeliveryDate?: string | null
  htmlPreview?: string | null
  errorMessage?: string | null
  converted: boolean
  conversionAction?: string | null
  conversionAt?: string | null
  openCount: number
  clickCount: number
  lastEngagedAt?: string | null
  metadata?: any
  createdAt: string
  sentAt?: string | null
  order?: {
    id: number
    shopifyOrderName: string
    status: string
    totalAmount: number
    paymentMethod: string | null
  } | null
}

export interface CommunicationStats {
  totalSent: number
  deliveredCount: number
  convertedCount: number
  conversionRatePercent: number
  deliveryRatePercent: number
  transitDelaysCount: number
  dispatchDelaysCount: number
  byTemplate: Record<string, number>
}

export interface SendEmailPayload {
  orderId?: number
  recipientEmail?: string
  recipientName?: string
  templateType: EmailTemplateType
  subject?: string
  delayReason?: string
  newEstimatedDelivery?: string
  currentLocation?: string
  customMessage?: string
}

export interface ResendStatusData {
  success: boolean
  status: 'ok' | 'unauthorized' | 'not_configured'
  latencyMs: number
  apiKeyConfigured: boolean
  fromEmail: string
  message?: string
}


// ─── Customer Support, Inbound Emails & Self-Learning Types ───────

export type SupportActionType = 'RESHIP' | 'RETURN' | 'EXCHANGE'

/** Verified order, courier and payment records for one ticket (server: support-case.ts). */
export interface SupportCaseFile {
  facts: {
    orderName: string
    stage:
      | 'NOT_DISPATCHED'
      | 'IN_TRANSIT'
      | 'OUT_FOR_DELIVERY'
      | 'DELIVERY_FAILED'
      | 'DELIVERED'
      | 'RTO_IN_TRANSIT'
      | 'RTO_RECEIVED'
      | 'CANCELLED'
    lastScan: { text: string; location: string | null; at: string | null } | null
    nonDelivery: { reason: 'UNREACHABLE' | 'ADDRESS' | 'REFUSED' | 'PAYMENT' | 'UNSERVICEABLE' | null }
    customerReturn: { status: string; exchange: boolean } | null
    payment: { method: 'COD' | 'PREPAID' | 'EXCHANGE'; financialStatus: string | null; amount: number }
    refund: { status: string; reference: string | null } | null
    replacement: { orderName: string; status: string } | null
    discrepancies: string[]
  }
  pendingAction: SupportActionType | null
  reshipStage: 'OFFERED' | 'CONFIRMED' | 'DECLINED' | 'NEEDS_AGENT' | 'CREATED' | null
  blockers: Record<SupportActionType, string | null>
  actions: Array<{ type: SupportActionType; at: string; by: string; detail: string }>
  actionBlocked: string | null
}

export interface InboundEmail {
  id: number
  ticketNumber?: string
  caseFile?: SupportCaseFile | null
  orderId?: number | null
  shopifyOrderId?: string | null
  shopifyOrderName?: string | null
  fromEmail: string
  fromName?: string | null
  toEmail: string
  subject: string
  bodyText?: string | null
  bodyHtml?: string | null
  category: 'RETURN_REQUEST' | 'EXCHANGE_REQUEST' | 'TRANSIT_DELAY' | 'DAMAGED_ITEM' | 'CANCELLATION' | 'GENERAL_INQUIRY' | 'ORDER_STATUS' | 'REFUND_STATUS'
  urgency: 'URGENT' | 'HIGH' | 'NORMAL' | 'LOW'
  sentiment: 'FRUSTRATED' | 'URGENT' | 'NEUTRAL' | 'POSITIVE'
  flagReason?: string | null
  aiAnalysis?: {
    reasoning?: string
    confidence?: number
    isLearnedMatch?: boolean
    suggestedAction?: string
    orderGrounded?: boolean
    matchedBy?: 'ORDER_NUMBER' | 'CUSTOMER_EMAIL' | 'THREAD' | 'KEYWORD'
    filterReason?: string
    gmailMessageId?: string
    gmailThreadId?: string
    rfcMessageId?: string
    returnFlow?: {
      stage: 'ASKED_REASON' | 'OFFERED_EXCHANGE' | 'ASKED_PHOTOS' | 'CONFIRMED_EXCHANGE' | 'ARRANGING_RETURN'
      at?: string
    }
    codRefundNeeded?: boolean
    codReturnId?: number | null
    exchangeAlert?: {
      isCritical: boolean
      parentOrderName?: string
      exchangeOrderId?: number
      exchangeOrderName?: string
      exchangeStatus?: string
      reason: string
    } | null
    relatedOrders?: Array<{
      id: number
      shopifyOrderName: string
      status: string
      paymentMethod?: string | null
      totalAmount: number
      waybillNumber?: string | null
      courier?: string | null
      isExchangeForward: boolean
      undispatched: boolean
    }>
  } | null
  suggestedReply?: string | null
  status: 'OPEN' | 'IN_REVIEW' | 'REPLIED' | 'RESOLVED' | 'CLOSED'
  replyText?: string | null
  repliedAt?: string | null
  resolvedBy?: string | null
  channel: string
  firebaseRtdbPath?: string | null
  codPortalLink?: string | null
  cleanLatestText?: string | null
  hasQuotedHistory?: boolean
  lastYouthnicNote?: string | null
  needsHuman?: boolean
  needsHumanReason?: string | null
  llmHandled?: boolean
  displaySubject?: string
  issueSummary?: string
  ticketType?: string
  assignee?: string | null
  tags?: string[]
  sla?: {
    firstResponseTargetMinutes: number
    resolutionTargetMinutes: number
    firstResponseDueAt: string
    resolutionDueAt: string
    firstResponseMet: boolean
    firstResponseDurationMinutes: number | null
    resolutionMet: boolean
    resolutionDurationMinutes: number | null
    firstResponseState: 'FULFILLED' | 'ON_TRACK' | 'OVERDUE'
    resolutionState: 'FULFILLED' | 'ON_TRACK' | 'OVERDUE'
  }
  threadMessages?: Array<{
    id: string
    direction: 'INBOUND' | 'OUTBOUND'
    authorName: string
    authorEmail: string
    subject: string
    body: string
    quoted?: string | null
    createdAt: string
    via?: string
  }>
  comments?: Array<{
    id: string
    authorName: string
    authorEmail?: string
    body: string
    createdAt: string
  }>
  agentTrace?: {
    traceId: string
    modelUsed: string
    fallbackUsed: boolean
    circuitState: string
    injectionFlagged: boolean
    groundingWarnings: string[]
    hitlGate: { required: boolean; reason: string | null }
    spans: Array<{ agent: string; status: string; latencyMs: number; note?: string }>
    totalLatencyMs: number
  } | null
  createdAt: string
  updatedAt: string
  order?: {
    id: number
    shopifyOrderName: string
    status: string
    totalAmount: number
    customerPhone: string
    customerEmail?: string | null
    hasUrgentSupport?: boolean
    supportFlag?: string | null
    paymentMethod?: string | null
    refundRrn?: string | null
    refundArn?: string | null
    refundSource?: string | null
    refundGatewayStatus?: string | null
    shipment?: {
      waybillNumber?: string | null
      status?: string
      courier?: string | null
      trackingLocation?: string | null
      trackingStatus?: string | null
    } | null
    items?: Array<{
      id: number
      title: string
      variantTitle?: string | null
      sku?: string | null
      imageUrl?: string | null
      price?: number | null
      quantity: number
    }>
    returns?: Array<{
      id: number
      returnStatus: string
      refundStatus?: string | null
      returnWaybillNumber?: string | null
      carrier?: string | null
      isExchange?: boolean
      exchangeForwardAwb?: string | null
      exchangeForwardStatus?: string | null
      refundRrn?: string | null
      refundArn?: string | null
      refundAmount?: number | null
      refundDetails?: {
        id: number
        method: string
        masked: string
        updatedAt: string
        purgedAt?: string | null
      } | null
    }>
  } | null
}

export interface SupportKnowledgePattern {
  id: number
  patternKey: string
  intent: string
  keywords: string
  recommendedUrgency: string
  suggestedAction: string
  autoReplyTemplate: string
  confidence: number
  usageCount: number
  isLearned: boolean
  createdAt: string
  updatedAt: string
}

export interface CustomerHistoryEvent {
  id?: string
  type: 'INBOUND_EMAIL' | 'OUTBOUND_EMAIL' | 'WHATSAPP' | 'DELHIVERY_TRACKING' | 'ORDER_EVENT'
  channel: 'EMAIL' | 'WHATSAPP' | 'SYSTEM' | 'DELHIVERY'
  title: string
  description: string
  timestamp: string
  sender?: string
  recipient?: string
  orderId?: number
  shopifyOrderName?: string
  urgency?: string
  status?: string
}

export interface SupportDiagnosticsData {
  timestamp: string
  delhivery: {
    status: 'ok' | 'error'
    latencyMs: number
    tokenConfigured: boolean
    message: string
  }
  kwikengage?: {
    status: 'ok' | 'error' | 'unauthorized'
    latencyMs: number
    apiUrl?: string
    merchantId?: string
    senderPhone: string
    wabaId?: string
    apiKeyConfigured: boolean
    merchantIdConfigured?: boolean
    message?: string
  }
  whatsapp?: {
    status: 'ok' | 'error' | 'unauthorized'
    latencyMs: number
    message?: string
  }
  firebase: {
    status: 'ok' | 'error' | 'auth_required'
    latencyMs: number
    project: string
    databaseUrl: string
    error?: string
  }
  resend: {
    status: 'ok' | 'unauthorized' | 'not_configured'
    latencyMs: number
    apiKeyConfigured: boolean
    fromEmail: string
    message?: string
    senderDefault: string
  }
  supportGmail?: SupportGmailStatus
}

export interface SupportGmailSyncSummary {
  ranAt: string
  scanned: number
  ingested: number
  filteredNonShopify: number
  skipped: number
  autoReplied: number
  errorsCount: number
  lookbackDays?: number
}

export interface SupportGmailStatus {
  configured: boolean
  enabled: boolean
  oauthConfigured: boolean
  connectedEmail: string | null
  canSend?: boolean
  scopes?: string[]
  source: 'db' | 'env' | 'none'
  lastWatermarkEpoch: number | null
  lastSyncSummary?: SupportGmailSyncSummary | null
  redirectUri: string
}

export interface SupportAutomationConfig {
  shopifyOnlyFilter: boolean
  skipNewsletters: boolean
  autoReplyOrderStatus: boolean
  autoReplyTransitDelay: boolean
  autoReplyRefundStatus: boolean
  autoFlagUrgentDamage: boolean
  minConfidence: number
  autoAcknowledge: boolean
  aiReturnAssistant: boolean
  autoCreateOrders: boolean
}

import type { DeliveryFailure, FaultSide, LeakageRow, summarizeLeakage } from '../../../src/modules/tracking/delivery-failure'
export type { DeliveryFailure, FaultSide, LeakageRow }

/** GET /api/leakage: dates arrive as ISO strings. */
export interface LeakageReport {
  period: string
  dispatched: number
  summary: ReturnType<typeof summarizeLeakage>
  rows: Array<Omit<LeakageRow, 'orderDate' | 'dispatchedAt'> & { orderDate: string; dispatchedAt: string | null }>
}
