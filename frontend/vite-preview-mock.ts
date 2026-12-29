import type { Plugin } from 'vite'

/**
 * Opt-in dev-only middleware (activated ONLY when VITE_PREVIEW_MOCK=1).
 * Lets reviewers browse http://127.0.0.1:5173 with realistic Youthnic data
 * when local PostgreSQL / port-3000 API server is stopped. Zero production impact.
 */
function buildMockTrend(totalOrders: number, totalRev: number, days: number, prepaidRatio: number) {
  const weights = Array.from({ length: days }, (_, i) => 16 + Math.round(14 * Math.abs(Math.sin(i * 0.65 + 0.4))))
  const wSum = weights.reduce((a, b) => a + b, 0)
  const orders = weights.map((w) => Math.round((w / wSum) * totalOrders))
  orders[orders.length - 1] += totalOrders - orders.reduce((a, b) => a + b, 0)
  const revs = weights.map((w) => Math.round((w / wSum) * totalRev * 100) / 100)
  revs[revs.length - 1] = Math.round((revs[revs.length - 1] + (totalRev - revs.reduce((a, b) => a + b, 0))) * 100) / 100
  const targetPre = Math.round((totalOrders * prepaidRatio) / 100)
  const pre = orders.map((o) => Math.round((o * prepaidRatio) / 100))
  pre[pre.length - 1] += targetPre - pre.reduce((a, b) => a + b, 0)
  const now = new Date()
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return orders.map((o, i) => {
    const d = new Date(now.getTime() - (days - 1 - i) * 24 * 3600 * 1000)
    const iso = d.toISOString().slice(0, 10)
    return {
      date: iso,
      label: days <= 12 && days === 12 ? `${String(i * 2).padStart(2, '0')}:00` : `${d.getUTCDate()} ${months[d.getUTCMonth()]}`,
      orders: Math.max(0, o),
      revenue: Math.max(0, revs[i]),
      prepaidOrders: Math.max(0, Math.min(o, pre[i])),
      codOrders: Math.max(0, o - Math.max(0, Math.min(o, pre[i]))),
    }
  })
}

export function previewMockPlugin(): Plugin {
  const sampleOrders: any[] = [
    {
      id: 6808, shopifyOrderId: '18968329156808', shopifyOrderName: '#26YOU6808', shopifyOrderNumber: 6808,
      customerName: 'Naina Tomar', customerPhone: '919878412263', customerEmail: 'nainatomar802@gmail.com',
      customerAddress: 'Vijay Nagar, Near Brilliant Convention', customerCity: 'Indore', customerState: 'Madhya Pradesh', customerPincode: '452010', customerCountry: 'India',
      totalAmount: 769, totalShipping: 0, totalDiscounts: 0, totalTax: 36.62, taxesIncluded: true, currency: 'INR',
      paymentMethod: 'COD', paymentGateway: 'Cash on Delivery', financialStatus: 'pending', fulfillmentStatus: 'fulfilled',
      status: 'RETURN_DISPATCHED', paymentVerified: false, salesChannel: 'Online Store',
      hasUrgentSupport: true, supportFlag: 'HIGH_RETURN_REQUEST',
      shopifyCreatedAt: '2026-12-20T11:13:00Z', createdAt: '2026-12-20T11:13:00Z', tags: 'COD, RETURN_DISPATCHED',
      shipment: { waybillNumber: '376312623641', courier: 'Velocity', status: 'DELIVERED', trackingLocation: 'Indore Hub', trackingStatus: 'Delivered' },
      items: [{ id: 1, title: 'Maroon Cotton Blend Block Print Straight Kurta with Farshi Salwar Set', variantTitle: 'S', sku: 'YN-MAR-S', price: 769, quantity: 1, returnable: true, imageUrl: null }],
      returns: [{ id: 41, orderId: 6808, returnWaybillNumber: 'VELR6808001', carrier: 'Velocity', returnStatus: 'RETURN_DISPATCHED', refundStatus: 'NONE', refundAmount: 769, isExchange: false, returnReason: 'Size issue', createdAt: '2026-12-23T09:00:00Z', items: [] }],
      additionalDetails: [],
    },
    {
      id: 6924, shopifyOrderId: '18968329156924', shopifyOrderName: '#26YOU6924', shopifyOrderNumber: 6924,
      customerName: 'Nikita Prajapati', customerPhone: '919999999999', customerEmail: 'niki.p9ka@gmail.com',
      customerAddress: 'Adajan Gam, Near LP Savani', customerCity: 'Surat', customerState: 'Gujarat', customerPincode: '395009', customerCountry: 'India',
      totalAmount: 1499, totalShipping: 0, totalDiscounts: 0, totalTax: 71.38, taxesIncluded: true, currency: 'INR',
      paymentMethod: 'Pre-paid', paymentGateway: 'gokwik', financialStatus: 'paid', fulfillmentStatus: 'fulfilled',
      status: 'DELIVERED', paymentVerified: true, salesChannel: 'Youthnic <> GoKwik',
      hasUrgentSupport: true, supportFlag: 'CRITICAL_EXCHANGE_DISPATCH_PENDING',
      shopifyCreatedAt: '2026-12-18T09:10:00Z', createdAt: '2026-12-18T09:10:00Z', tags: 'GoKwik, #CONFIRMED',
      shipment: { waybillNumber: '1234567890123', courier: 'Delhivery', status: 'DELIVERED', trackingLocation: 'Surat Hub', trackingStatus: 'Delivered' },
      items: [{ id: 2, title: 'Rust Cotton Blend Ajrak Print A-Line Long Kurta', variantTitle: 'L', sku: 'B170-Jodha-Rust_L', price: 1499, quantity: 1, returnable: true, imageUrl: null }],
      returns: [{ id: 42, orderId: 6924, returnWaybillNumber: 'DELR6924001', carrier: 'Delhivery', returnStatus: 'PICKED_UP', refundStatus: 'NONE', refundAmount: 0, isExchange: true, exchangeForwardStatus: 'PENDING_DISPATCH', returnReason: 'Wrong size', createdAt: '2026-12-19T12:00:00Z', items: [] }],
      additionalDetails: [],
    },
    {
      id: 6925, shopifyOrderId: '18968329156925', shopifyOrderName: '#26YOU6924-EX-FWD', shopifyOrderNumber: 6924,
      customerName: 'Nikita Prajapati', customerPhone: '919999999999', customerEmail: 'niki.p9ka@gmail.com',
      customerAddress: 'Adajan Gam, Near LP Savani', customerCity: 'Surat', customerState: 'Gujarat', customerPincode: '395009', customerCountry: 'India',
      totalAmount: 0, totalShipping: 0, totalDiscounts: 0, totalTax: 0, taxesIncluded: true, currency: 'INR',
      paymentMethod: 'Pre-paid', paymentGateway: 'exchange', financialStatus: 'paid', fulfillmentStatus: null,
      status: 'NEW', paymentVerified: true, salesChannel: 'Youthnic Exchange',
      hasUrgentSupport: true, supportFlag: 'CRITICAL_EXCHANGE_DISPATCH_PENDING',
      shopifyCreatedAt: '2026-12-19T14:20:00Z', createdAt: '2026-12-19T14:20:00Z', tags: 'EXCHANGE_FORWARD, #CONFIRMED',
      shipment: null,
      items: [{ id: 3, title: 'Rust Cotton Blend Ajrak Print A-Line Long Kurta', variantTitle: 'XL', sku: 'B170-Jodha-Rust_XL', price: 0, quantity: 1, returnable: true, imageUrl: null }],
      returns: [],
      additionalDetails: [],
    },
    {
      id: 1884, shopifyOrderId: '18968329158855', shopifyOrderName: '#26YOU6197', shopifyOrderNumber: 6197,
      customerName: 'Tanisha Aggarwal', customerPhone: '919878412263', customerEmail: 'aggarwaltanisha42@gmail.com',
      customerAddress: 'Pazo premium ladies pg, Vinayak nagar', customerCity: 'BANGALORE', customerState: 'Karnataka', customerPincode: '560063', customerCountry: 'India',
      totalAmount: 1273.02, totalShipping: 0, totalDiscounts: 225.98, totalTax: 60.62, taxesIncluded: true, currency: 'INR',
      paymentMethod: 'Pre-paid', paymentGateway: 'Gokwik UPI', paymentProvider: 'Easebuzz', paymentInstrument: 'UPI (@ptaxis)', paymentReference: '630059793263',
      financialStatus: 'refunded', fulfillmentStatus: 'fulfilled', status: 'REFUNDED', paymentVerified: true, salesChannel: 'Youthnic <> GoKwik',
      refundRrn: '104519502377', refundArn: 'RVL9Z7IJ39', refundSource: 'UPI (@ptaxis) · Easebuzz', refundGatewayStatus: 'CREDITED',
      refundSummary: {
        isRefunded: true, isPartial: false, isManualCod: false, refundAmount: 1273.02,
        shopifyRefundId: '1118855626951', refundTransactionId: '#26YOU6197.2',
        refundRrn: '104519502377', refundArn: 'RVL9Z7IJ39', settlementBatchUtr: 'HDFCH01421070008',
        refundSource: 'UPI (@ptaxis) · Easebuzz', customerRefundSource: 'Original UPI (@ptaxis) via Easebuzz',
        paymentInstrument: 'UPI (@ptaxis)', paymentProvider: 'Easebuzz', refundGatewayStatus: 'CREDITED',
        refundProcessedAt: '2026-11-23T07:20:39Z', refundCreditedAt: '2026-11-23T08:15:00Z',
        emailSentAt: null, rrnEmailSentAt: null, checkoutReference: '630059793263',
      },
      shopifyCreatedAt: '2026-11-18T11:13:00Z', createdAt: '2026-11-18T11:13:00Z', tags: 'GoKwik, Refunded, UPI',
      shipment: null,
      items: [{ id: 4, title: 'Dusty Blue Linen Floral Print Straight Short Kurti With Farshi Set', variantTitle: 'M', sku: 'BT165-Nishi-Dusty-Blue_M', price: 1499, quantity: 1, returnable: true, imageUrl: null }],
      returns: [{ id: 24, orderId: 1884, returnWaybillNumber: 'VELR1494131364', carrier: 'Velocity', returnStatus: 'REFUNDED', qcStatus: 'APPROVED', refundStatus: 'PROCESSED', refundAmount: 1273.02, refundRrn: '104519502377', refundArn: 'RVL9Z7IJ39', refundSource: 'UPI (@ptaxis) · Easebuzz', refundGatewayStatus: 'CREDITED', refundProcessedAt: '2026-11-23T07:20:39Z', refundCreditedAt: '2026-11-23T08:15:00Z', returnReason: 'Not suiting', createdAt: '2026-11-20T09:00:00Z', items: [] }],
      additionalDetails: [{ name: 'Refund RRN', value: '104519502377' }, { name: 'Refund ARN', value: 'RVL9Z7IJ39' }],
    },
  ]

  const tickets: any[] = [
    {
      id: 12, orderId: 6924, shopifyOrderName: '#26YOU6924',
      fromEmail: 'niki.p9ka@gmail.com', fromName: 'Nikita Prajapati', toEmail: 'contact@youthnic.com',
      subject: 'Urgent Follow-Up: Exchange Product Delivery Pending',
      displaySubject: 'Exchange replacement pending dispatch (#26YOU6924-EX-FWD)',
      issueSummary: 'CRITICAL: Replacement order #26YOU6924-EX-FWD (size XL) for #26YOU6924 is created (NEW) but NOT dispatched yet — reverse pickup already collected.',
      ticketType: 'Exchange',
      assignee: 'Surat Dispatch',
      tags: ['Exchange', 'EX-FWD Critical', 'Delhivery'],
      bodyText: 'The incorrect size product has already been picked up; however I have not yet received the replacement product (XL).',
      cleanLatestText: 'The incorrect size product has already been picked up; however I have not yet received the replacement product (XL).',
      category: 'EXCHANGE_REQUEST', urgency: 'URGENT', sentiment: 'FRUSTRATED', status: 'OPEN',
      needsHuman: true, needsHumanReason: 'Critical exchange replacement dispatch pending (-EX-FWD)', llmHandled: false,
      suggestedReply: 'Hi Nikita, we checked our system and see that your replacement order (#26YOU6924-EX-FWD, size XL) has not been dispatched yet. I have escalated it as CRITICAL with our Surat dispatch team and will share the live tracking number as soon as it ships.',
      aiAnalysis: { confidence: 0.96, matchedBy: 'ORDER_NUMBER', exchangeAlert: { isCritical: true, parentOrderName: '#26YOU6924', exchangeOrderName: '#26YOU6924-EX-FWD', reason: 'CRITICAL: Exchange replacement order #26YOU6924-EX-FWD for #26YOU6924 is raised (NEW) but NOT dispatched yet (no AWB).' } },
      sla: { firstResponseTargetMinutes: 60, resolutionTargetMinutes: 360, firstResponseDueAt: '2026-12-28T15:30:00Z', resolutionDueAt: '2026-12-28T20:00:00Z', firstResponseMet: false, firstResponseDurationMinutes: null, resolutionMet: false, resolutionDurationMinutes: null, firstResponseState: 'ON_TRACK', resolutionState: 'ON_TRACK' },
      threadMessages: [
        { id: 'm12-1', direction: 'INBOUND', authorName: 'Nikita Prajapati', authorEmail: 'niki.p9ka@gmail.com', subject: 'Urgent Follow-Up: Exchange Product Delivery Pending', body: 'The incorrect size product has already been picked up; however I have not yet received the replacement product (XL). Could you please provide the dispatch date and tracking number?', quoted: 'On 18 Dec 2026, Youthnic Returns <contact@youthnic.com> wrote:\n> Reverse pickup is booked for order #26YOU6924.', createdAt: '2026-12-28T12:10:00Z', via: 'GMAIL' },
      ],
      comments: [
        { id: 'c12-1', authorName: 'Pawan Shukla', body: 'Flagged #26YOU6924-EX-FWD to Surat warehouse rack team — check XL stock before manifest.', createdAt: '2026-12-28T12:40:00Z' },
      ],
      agentTrace: {
        traceId: 'tr_94f1a2c8e0b31d77',
        modelUsed: 'muse-spark-1.3-contributor',
        fallbackUsed: false,
        circuitState: 'CLOSED',
        injectionFlagged: false,
        groundingWarnings: [],
        hitlGate: { required: true, reason: 'Critical exchange replacement dispatch pending (-EX-FWD)' },
        spans: [
          { agent: 'sanitizer_hydrator', status: 'ok', latencyMs: 6, note: 'Cleaned quotes & matched sibling -EX-FWD order' },
          { agent: 'muse_analyst', status: 'ok', latencyMs: 412, note: 'Model: muse-spark-1.3-contributor' },
          { agent: 'grounding_guard', status: 'ok', latencyMs: 4, note: 'All order facts, courier & refs verified' },
        ],
        totalLatencyMs: 422,
      },
      createdAt: '2026-12-28T12:10:00Z', updatedAt: '2026-12-28T12:40:00Z', channel: 'EMAIL',
      order: sampleOrders[1],
    },
    {
      id: 11, orderId: 6808, shopifyOrderName: '#26YOU6808',
      fromEmail: 'nainatomar802@gmail.com', fromName: 'Naina Tomar', toEmail: 'contact@youthnic.com',
      subject: 'Re: ⭐ Naina, what did you think about Maroon Cotton Blend Kurta',
      displaySubject: 'Follow-up on #26YOU6808 · Maroon Cotton Blend Kurta',
      issueSummary: 'COD refund payout pending for #26YOU6808 — customer says details were sent earlier, needs permanent secure UPI/bank form link.',
      ticketType: 'Refund',
      assignee: null,
      tags: ['Refund', 'COD Refund', 'Velocity'],
      bodyText: 'I have already sent it. Mera refund abhi tak nhi aaya hai order no 26YOU6808.',
      cleanLatestText: 'I have already sent it. Mera refund abhi tak nhi aaya hai order no 26YOU6808.',
      lastYouthnicNote: 'Your return is currently in transit. Please share your UPI ID or bank account details.',
      category: 'REFUND_STATUS', urgency: 'HIGH', sentiment: 'NEUTRAL', status: 'OPEN',
      needsHuman: true, needsHumanReason: 'COD refund payout link needs confirmation', llmHandled: false,
      codPortalLink: '/r/preview-naina',
      suggestedReply: 'Hi Naina, thank you for letting us know you already shared your details for order #26YOU6808. We do not see them saved in our secure payout portal yet. Please submit your UPI ID or bank account once using the permanent link below (verified with the last 4 digits of your phone):\nhttps://shopify.youthnic.shop/r/preview-naina',
      aiAnalysis: { confidence: 0.94, matchedBy: 'ORDER_NUMBER', codRefundNeeded: true, codReturnId: 41 },
      sla: { firstResponseTargetMinutes: 240, resolutionTargetMinutes: 1440, firstResponseDueAt: '2026-12-28T17:00:00Z', resolutionDueAt: '2026-12-29T12:00:00Z', firstResponseMet: false, firstResponseDurationMinutes: null, resolutionMet: false, resolutionDurationMinutes: null, firstResponseState: 'ON_TRACK', resolutionState: 'ON_TRACK' },
      threadMessages: [
        { id: 'm11-1', direction: 'INBOUND', authorName: 'Naina Tomar', authorEmail: 'nainatomar802@gmail.com', subject: 'Re: Refund status #26YOU6808', body: 'Mera refund abhi tak nhi aaya hai order no 26YOU6808.', createdAt: '2026-12-28T10:15:00Z', via: 'GMAIL' },
        { id: 'm11-2', direction: 'OUTBOUND', authorName: 'Youthnic Care', authorEmail: 'contact@youthnic.com', subject: 'Re: Refund status #26YOU6808', body: 'Hi Naina, your return is currently in transit. To help us initiate your refund quickly, please submit your UPI ID or bank details via the secure link.', createdAt: '2026-12-28T10:42:00Z', via: 'GMAIL' },
        { id: 'm11-3', direction: 'INBOUND', authorName: 'Naina Tomar', authorEmail: 'nainatomar802@gmail.com', subject: 'Re: Refund status #26YOU6808', body: 'I have already sent it.', quoted: 'On Mon, 28 Dec 2026, Youthnic Care wrote:\n> Please submit your UPI ID or bank details.', createdAt: '2026-12-28T11:26:00Z', via: 'GMAIL' },
      ],
      comments: [],
      agentTrace: {
        traceId: 'tr_62ac91d3f40812ab',
        modelUsed: 'muse-spark-1.3-contributor',
        fallbackUsed: false,
        circuitState: 'CLOSED',
        injectionFlagged: false,
        groundingWarnings: [],
        hitlGate: { required: true, reason: 'COD refund payout link needs confirmation' },
        spans: [
          { agent: 'sanitizer_hydrator', status: 'ok', latencyMs: 5, note: 'Cleaned Judge.me subject & quoted history' },
          { agent: 'muse_analyst', status: 'ok', latencyMs: 365, note: 'Model: muse-spark-1.3-contributor' },
          { agent: 'grounding_guard', status: 'ok', latencyMs: 3, note: 'Verified Velocity AWB VELR6808001 & COD link' },
        ],
        totalLatencyMs: 373,
      },
      createdAt: '2026-12-28T10:15:00Z', updatedAt: '2026-12-28T11:26:00Z', channel: 'EMAIL',
      order: sampleOrders[0],
    },
    {
      id: 10, orderId: 1884, shopifyOrderName: '#26YOU6197',
      fromEmail: 'aggarwaltanisha42@gmail.com', fromName: 'Tanisha Aggarwal', toEmail: 'contact@youthnic.com',
      subject: 'Where is my refund update?',
      bodyText: 'Hi, can you share my refund update for #26YOU6197?',
      cleanLatestText: 'Hi, can you share my refund update for #26YOU6197?',
      category: 'REFUND_STATUS', urgency: 'NORMAL', sentiment: 'NEUTRAL', status: 'REPLIED',
      resolvedBy: 'Auto-Reply', needsHuman: false, needsHumanReason: null, llmHandled: true,
      replyText: 'Hi Tanisha, your refund of ₹1,273.02 has been credited via Easebuzz (RRN 104519502377).',
      repliedAt: '2026-12-27T08:11:00Z',
      aiAnalysis: { confidence: 0.97, matchedBy: 'ORDER_NUMBER' },
      createdAt: '2026-12-27T08:10:00Z', updatedAt: '2026-12-27T08:11:00Z', channel: 'EMAIL',
      order: sampleOrders[3],
    },
  ]

  const extState: Record<string, any> = {
    'meta-ads': {
      key: 'meta-ads', name: 'Meta Ads',
      description: 'Connect your Meta Marketing API ad account to track spend, CTR, purchases, and ROAS against Shopify revenue.',
      configured: false, status: 'NOT_CONFIGURED', fields: { adAccountId: '', pixelId: '' },
      secretStatus: { accessToken: { set: false, masked: null } },
      accountName: null, currency: 'INR', lastTestedAt: null, lastError: null, updatedAt: null,
    },
    'google-ads': {
      key: 'google-ads', name: 'Google Ads',
      description: 'Connect your Google Ads account to track Search & Shopping spend, clicks, conversions, and ROAS.',
      configured: false, status: 'NOT_CONFIGURED', fields: { customerId: '', loginCustomerId: '', clientId: '' },
      secretStatus: { developerToken: { set: false, masked: null }, clientSecret: { set: false, masked: null }, refreshToken: { set: false, masked: null } },
      accountName: null, currency: 'INR', lastTestedAt: null, lastError: null, updatedAt: null,
    },
    'search-console': {
      key: 'search-console', name: 'Search Console',
      description: 'Connect Google Search Console to monitor organic clicks, impressions, CTR, average position, and top queries.',
      configured: false, status: 'NOT_CONFIGURED', fields: { siteUrl: '', clientId: '' },
      secretStatus: { clientSecret: { set: false, masked: null }, refreshToken: { set: false, masked: null } },
      accountName: null, currency: null, lastTestedAt: null, lastError: null, updatedAt: null,
    },
  }

  function statsForPeriod(period: string) {
    const scale = period === 'today' ? { o: 14, r: 15800, d: 12 }
      : period === 'yesterday' ? { o: 29, r: 31240, d: 12 }
      : period === '7days' ? { o: 186, r: 194520, d: 7 }
      : period === 'month' ? { o: 612, r: 628490, d: 28 }
      : { o: 805, r: 815636.86, d: 30 }
    const prepaidRev = Math.round(scale.r * 0.4414 * 100) / 100
    const codRev = Math.round((scale.r - prepaidRev) * 100) / 100
    const prepaidCount = Math.round(scale.o * 0.4286)
    const codCount = scale.o - prepaidCount
    return {
      success: true,
      timestamp: new Date().toISOString(),
      period,
      latestSettlement: {
        batchId: 'PTQXJM2TN3', gateway: 'EASEBUZZ', settlementDate: '2026-12-27T00:00:00.000Z',
        netAmount: 7448.84, grossAmount: 7676.3, feeAmount: 191.91, gstAmount: 34.55,
        bankUtr: 'HDFCH01411242767', orderCount: 6, refundCount: 1, refundAmount: 1, verificationStatus: 'UNVERIFIED',
      },
      carriers: {
        priority: 'DELHIVERY_FIRST', activePriority: 'DELHIVERY_FIRST', autoFailover: true,
        delhivery: { name: 'Delhivery Express', total: Math.round(scale.o * 0.42), totalShipments: Math.round(scale.o * 0.42), inTransit: 8, delivered: Math.round(scale.o * 0.35), ndr: 4, configured: true, status: 'CONNECTED' },
        velocity: { name: 'Velocity Shipping', total: Math.round(scale.o * 0.4), totalShipments: Math.round(scale.o * 0.4), inTransit: 14, delivered: Math.round(scale.o * 0.27), ndr: 3, configured: true, status: 'CONNECTED' },
      },
      kpis: {
        totalRevenue: scale.r, totalOrders: scale.o, averageOrderValue: Math.round((scale.r / Math.max(1, scale.o)) * 100) / 100,
        prepaidCount, prepaidRevenue: prepaidRev, prepaidRatio: 42.9,
        codCount, codRevenue: codRev, codRatio: 57.1,
        readyToDispatch: 3, prepaidPendingDispatchCount: 2, delayedDispatchCount: 1,
        activeShipments: 38, deliveredCount: Math.round(scale.o * 0.58), ndrExceptions: 19,
        totalReturnsCount: Math.round(scale.o * 0.051), returnRate: 5.09,
        totalEstimatedLogisticsCost: Math.round(scale.o * 119.44 * 100) / 100,
      },
      reconciliation: {
        delhiveryCod: { orderCount: codCount, totalAmount: codRev, collectedAmount: Math.round(codRev * 0.7), remittedAmount: Math.round(codRev * 0.64), pendingRemittance: Math.round(codRev * 0.06), inTransitAmount: Math.round(codRev * 0.3), settlementChannel: 'Delhivery COD', payoutSchedule: 'Weekly (T+4)', estimatedCodFee: codCount * 38 },
        gokwikPrepaid: { orderCount: prepaidCount, totalAmount: prepaidRev, verifiedCount: Math.max(0, prepaidCount - 2), unverifiedCount: Math.min(2, prepaidCount), estimatedFees: Math.round(prepaidRev * 0.02), estimatedPayout: Math.round(prepaidRev * 0.98), settlementChannel: 'GoKwik', payoutSchedule: 'T+1' },
        phonepePrepaid: { orderCount: 0, totalAmount: 0, verifiedCount: 0, unverifiedCount: 0, estimatedFees: 0, estimatedPayout: 0, settlementChannel: 'PhonePe', payoutSchedule: 'T+1' },
        manualPrepaid: { orderCount: 0, totalAmount: 0, settlementChannel: 'Direct', payoutSchedule: 'Offline' },
      },
      funnel: {
        intake: { total: Math.max(2, Math.round(scale.o * 0.08)), unverified: Math.max(1, Math.round(scale.o * 0.04)) },
        warehouse: { dispatchPending: 3, dispatched: Math.max(1, Math.round(scale.o * 0.04)) },
        logistics: { shipped: 12, inTransit: 18, outForDelivery: 8 },
        finalMile: { delivered: Math.round(scale.o * 0.58), failedDelivery: 6, rtoInitiated: 13, rtoDelivered: 22 },
        returns: { requested: 1, dispatched: 1, received: 0, refunded: 40 },
      },
      dailyTrend: buildMockTrend(scale.o, scale.r, scale.d, 42.9),
      topStates: [
        { state: 'Maharashtra', orders: Math.max(1, Math.round(scale.o * 0.184)), revenue: Math.round(scale.r * 0.187), citiesCount: 24, percentage: 18.4 },
        { state: 'Karnataka', orders: Math.max(1, Math.round(scale.o * 0.139)), revenue: Math.round(scale.r * 0.146), citiesCount: 14, percentage: 13.9 },
        { state: 'Gujarat', orders: Math.max(1, Math.round(scale.o * 0.117)), revenue: Math.round(scale.r * 0.118), citiesCount: 16, percentage: 11.7 },
        { state: 'Uttar Pradesh', orders: Math.max(1, Math.round(scale.o * 0.101)), revenue: Math.round(scale.r * 0.098), citiesCount: 19, percentage: 10.1 },
        { state: 'Delhi', orders: Math.max(1, Math.round(scale.o * 0.08)), revenue: Math.round(scale.r * 0.084), citiesCount: 4, percentage: 8.0 },
      ],
      actionItems: [],
      recentOrders: sampleOrders,
      delhiveryStatus: { tokenConfigured: true, originPincode: '395002', originCity: 'Surat', originState: 'Gujarat' },
    }
  }

  return {
    name: 'youthnic-preview-mock',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url || ''
        if (!rawUrl.startsWith('/api/') && rawUrl !== '/graphql') return next()
        if (rawUrl.startsWith('/src/') || rawUrl.endsWith('.ts') || rawUrl.endsWith('.tsx')) return next()

        const parsed = new URL(rawUrl, 'http://localhost')
        const path = parsed.pathname
        const method = (req.method || 'GET').toUpperCase()

        const sendJson = (obj: unknown, status = 200) => {
          res.statusCode = status
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(obj))
        }

        const readBody = (cb: (body: any) => void) => {
          let buf = ''
          req.on('data', (c) => (buf += c))
          req.on('end', () => {
            try { cb(buf ? JSON.parse(buf) : {}) } catch { cb({}) }
          })
        }

        if (path === '/graphql' && method === 'POST') {
          return readBody((b) => {
            const q = String(b?.query || '')
            if (q.includes('dashboardSummary')) {
              return sendJson({ data: { dashboardSummary: { totalOrders: 805, pendingDispatch: 6, inTransit: 38, delivered: 466, openReturns: 12, openTickets: tickets.filter((t) => t.status === 'OPEN').length, urgentTickets: tickets.filter((t) => t.urgency === 'URGENT' && t.status === 'OPEN').length, totalRevenue: 815636.86, codOrders: 460, prepaidOrders: 345 } } })
            }
            return sendJson({ data: { orders: sampleOrders } })
          })
        }

        if (path === '/api/health') return sendJson({ status: 'ok', mode: 'preview-mock', timestamp: new Date().toISOString() })
        if (path === '/api/dashboard/stats') return sendJson(statsForPeriod(parsed.searchParams.get('period') || 'all'))
        if (path === '/api/orders/pending-count' || path === '/api/orders/count') return sendJson({ success: true, count: 6 })
        if (path === '/api/orders/counts' || path === '/api/orders/tab-counts') {
          return sendJson({ success: true, count: 6, counts: { all: 805, new: 6, dispatch: 3, in_transit: 38, ndr: 5, delivered: 466, returns: 12, cancelled: 8, rto: 14, refunded: 40, manifest_rejected: 0 } })
        }

        const activityMatch = path.match(/^\/api\/orders\/(\d+)\/activity$/)
        if (activityMatch) {
          const oid = Number(activityMatch[1])
          const related = tickets.filter((t) => t.orderId === oid).flatMap((t) => {
            const out: any[] = [{
              id: `ticket-in-${t.id}`, type: 'SUPPORT_TICKET_RECEIVED', title: t.subject, at: t.createdAt,
              actor: t.fromName, actorEmail: t.fromEmail, actorRole: t.needsHuman ? 'Needs human' : t.category.replace(/_/g, ' ').toLowerCase(),
              source: 'SUPPORT_CRM', status: t.status, note: t.needsHumanReason || t.cleanLatestText, amount: null, reference: `TICKET-${t.id}`,
            }]
            if (t.repliedAt && t.replyText) {
              out.push({
                id: `ticket-out-${t.id}`, type: t.llmHandled ? 'SUPPORT_AUTO_REPLY' : 'SUPPORT_TICKET_REPLIED',
                title: `Re: ${t.subject}`, at: t.repliedAt, actor: t.resolvedBy || 'Youthnic Care',
                actorEmail: 'contact@youthnic.com', actorRole: t.llmHandled ? 'LLM Auto-Reply' : 'Support CRM',
                source: 'SUPPORT_CRM', status: t.status, note: t.replyText, amount: null, reference: `TICKET-${t.id}`,
              })
            }
            return out
          })
          return sendJson({ events: related })
        }

        const payMatch = path.match(/^\/api\/orders\/(\d+)\/payment$/)
        if (payMatch) {
          const o = sampleOrders.find((x) => x.id === Number(payMatch[1])) || sampleOrders[0]
          return sendJson({ success: true, payment: o })
        }
        const orderMatch = path.match(/^\/api\/orders\/(\d+)$/)
        if (orderMatch) {
          const o = sampleOrders.find((x) => x.id === Number(orderMatch[1])) || sampleOrders[0]
          return sendJson({ success: true, order: o })
        }
        if (path === '/api/orders') return sendJson({ success: true, orders: sampleOrders, total: sampleOrders.length, page: 1, limit: 50 })

        if (path === '/api/support/needs-attention') {
          const items = tickets.filter((t) => t.status === 'OPEN' && t.needsHuman).map((t) => ({
            id: t.id, orderId: t.orderId, shopifyOrderName: t.shopifyOrderName, fromName: t.fromName,
            fromEmail: t.fromEmail, subject: t.subject, preview: t.cleanLatestText,
            category: t.category, urgency: t.urgency, reason: t.needsHumanReason, createdAt: t.createdAt,
          }))
          return sendJson({ success: true, dateKey: new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10), total: items.length, urgentCount: items.filter((i) => i.urgency === 'URGENT').length, humanCount: items.length, items })
        }

        const replyMatch = path.match(/^\/api\/support\/emails\/(\d+)\/reply$/)
        if (replyMatch && method === 'POST') {
          return readBody((b) => {
            const t = tickets.find((x) => x.id === Number(replyMatch[1]))
            const nowIso = new Date().toISOString()
            const msgId = `gm-${Date.now()}`
            if (t) {
              t.status = b.resolved ? 'RESOLVED' : 'REPLIED'
              t.replyText = b.replyText
              t.repliedAt = nowIso
              t.resolvedBy = 'Pawan Shukla'
              t.needsHuman = false
              t.needsHumanReason = null
              t.threadMessages = [
                ...(t.threadMessages || []),
                { id: msgId, direction: 'OUTBOUND', authorName: 'Pawan Shukla', authorEmail: 'contact@youthnic.com', subject: b.customSubject || `Re: ${t.subject}`, body: String(b.replyText || ''), createdAt: nowIso, gmailMessageId: msgId, via: 'GMAIL' },
              ]
            }
            return sendJson({ success: true, ticket: t || tickets[0], gmailResult: { success: true, fromEmail: 'contact@youthnic.com', gmailMessageId: msgId, mode: 'GMAIL' } })
          })
        }
        const codMatch = path.match(/^\/api\/support\/emails\/(\d+)\/send-cod-refund-link$/)
        if (codMatch && method === 'POST') {
          const t = tickets.find((x) => x.id === Number(codMatch[1])) || tickets[0]
          const nowIso = new Date().toISOString()
          const link = t.codPortalLink || 'https://shopify.youthnic.shop/r/o.6808.preview'
          const body = `Hi ${t.fromName || 'Customer'}, please share your UPI ID or bank account once using this permanent secure link:\n\n${link}`
          t.status = 'REPLIED'
          t.threadMessages = [
            ...(t.threadMessages || []),
            { id: `cod-${Date.now()}`, direction: 'OUTBOUND', authorName: 'Pawan Shukla', authorEmail: 'contact@youthnic.com', subject: `Re: ${t.subject}`, body, createdAt: nowIso, gmailMessageId: `gm-cod-${Date.now()}`, via: 'GMAIL' },
          ]
          return sendJson({ success: true, returnId: t.order?.returns?.[0]?.id || 1, sent: true, link, gmailResult: { success: true, fromEmail: 'contact@youthnic.com', mode: 'GMAIL' } })
        }
        const commentMatch = path.match(/^\/api\/support\/emails\/(\d+)\/comment$/)
        if (commentMatch && method === 'POST') {
          return readBody((b) => {
            const t = tickets.find((x) => x.id === Number(commentMatch[1])) || tickets[0]
            const c = { id: `c-${Date.now()}`, authorName: 'Pawan Shukla', body: String(b.body || ''), createdAt: new Date().toISOString() }
            t.comments = [...(t.comments || []), c]
            return sendJson({ success: true, comment: c, comments: t.comments, email: t })
          })
        }
        const reanalyzeMatch = path.match(/^\/api\/support\/emails\/(\d+)\/reanalyze$/)
        if (reanalyzeMatch && method === 'POST') {
          const t = tickets.find((x) => x.id === Number(reanalyzeMatch[1])) || tickets[0]
          return sendJson({ success: true, email: t, pipeline: t.agentTrace || { modelUsed: 'muse-spark-1.3-contributor' } })
        }
        const ticketMatch = path.match(/^\/api\/support\/emails\/(\d+)$/)
        if (ticketMatch && method === 'PATCH') {
          return readBody((b) => {
            const t = tickets.find((x) => x.id === Number(ticketMatch[1])) || tickets[0]
            Object.assign(t, {
              ...(b.status ? { status: b.status } : {}),
              ...(b.urgency ? { urgency: b.urgency } : {}),
              ...(b.assignee !== undefined ? { assignee: b.assignee } : {}),
              ...(b.ticketType ? { ticketType: b.ticketType } : {}),
              ...(Array.isArray(b.tags) ? { tags: b.tags } : {}),
            })
            return sendJson({ success: true, email: t })
          })
        }
        if (ticketMatch) {
          const t = tickets.find((x) => x.id === Number(ticketMatch[1])) || tickets[0]
          return sendJson({
            success: true,
            email: t,
            customerHistory: [],
            customerMemory30d: {
              expiresAt: '2027-01-27T00:00:00.000Z',
              learnedFacts: [
                { fact: 'Follow-up customer prefers WhatsApp/email status confirmation', source: 'muse_llm' },
                { fact: t.order?.paymentMethod === 'COD' ? 'COD return requires permanent /r/... UPI/bank portal link' : 'Exchange forward order (-EX-FWD) must be flagged critical until AWB assigned', source: 'operator' },
              ],
            },
            ticketMemory30d: {
              expiresAt: '2027-01-27T00:00:00.000Z',
              learnedLessons: ['Ground reply strictly in live Velocity/Delhivery AWB & status'],
            },
            recentCustomerTickets: tickets.filter((x) => x.id !== t.id).slice(0, 3).map((x) => ({
              id: x.id, subject: x.subject, displaySubject: x.displaySubject, shopifyOrderName: x.shopifyOrderName, status: x.status, urgency: x.urgency, createdAt: x.createdAt,
            })),
          })
        }
        const portalMatch = path.match(/^\/api\/portal\/returns\/([^/]+)$/)
        if (portalMatch && method === 'GET') {
          return sendJson({
            orderName: '#26YOU6808',
            customerFirstName: 'Naina',
            status: 'On the way to our warehouse',
            returnStatusCode: 'IN_TRANSIT',
            returnAwb: 'VELR0691758492',
            carrier: 'Velocity',
            isExchange: false,
            orderTotal: 769,
            items: [{ title: 'Maroon Cotton Blend Block Print Straight Kurta with Farshi Salwar Set', variantTitle: 'S', quantity: 1, imageUrl: null }],
            locked: false,
            pickup: { canRespond: false, issue: null, response: null },
            refund: { cod: true, refunded: false, detailsLocked: false, canShareDetails: true, shared: null, amount: 769, rrn: null },
          })
        }
        if (path === '/api/support/emails') {
          const open = tickets.filter((t) => t.status === 'OPEN')
          return sendJson({
            success: true, total: tickets.length,
            urgentCount: open.filter((t) => t.urgency === 'URGENT').length,
            openCount: open.length,
            returnCount: open.filter((t) => t.category === 'RETURN_REQUEST').length,
            resolvedCount: tickets.filter((t) => t.status !== 'OPEN').length,
            llmHandledCount: tickets.filter((t) => t.llmHandled).length,
            humanQueueCount: open.filter((t) => t.needsHuman).length,
            emails: tickets,
          })
        }
        if (path === '/api/support/diagnostics') return sendJson({ delhivery: { status: 'ok', latencyMs: 48 }, kwikengage: { status: 'ok' }, resend: { status: 'ok' }, metaLlm: { status: 'ok' } })
        if (path === '/api/support/gmail/status') return sendJson({ configured: true, connectedEmail: 'contact@youthnic.com', canSend: true, scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/userinfo.email'] })
        if (path === '/api/support/automation') return sendJson({ success: true, config: { shopifyOnlyFilter: true, skipNewsletters: true, autoReplyOrderStatus: false, autoReplyTransitDelay: false, autoReplyRefundStatus: false, autoFlagUrgentDamage: true, minConfidence: 0.9 } })

        if (path === '/api/accounts/overview') {
          return sendJson({
            month: parsed.searchParams.get('month') || '2026-12',
            label: 'December 2026',
            summary: [
              { label: 'Orders placed', value: 805 },
              { label: 'Closed (delivered, paid, return window over)', value: 412 },
              { label: 'Received in bank (₹)', value: 518420.5 },
              { label: 'Shipping cost total (₹)', value: 96149.62 },
            ],
            deliveredUnremitted: [
              { orderId: 6924, shopifyOrderName: '#26YOU6924', customerName: 'Nikita Prajapati', paymentMode: 'Prepaid', provider: 'GoKwik', courier: 'Delhivery', waybillNumber: '1234567890123', amount: 1499, deliveredAt: '2026-12-18T12:15:00Z', daysPending: 10, hasOpenReturn: true },
              { orderId: 6808, shopifyOrderName: '#26YOU6808', customerName: 'Naina Tomar', paymentMode: 'COD', provider: 'Velocity', courier: 'Velocity', waybillNumber: '376312623641', amount: 769, deliveredAt: '2026-12-20T14:20:00Z', daysPending: 8, hasOpenReturn: true },
              { orderId: 7011, shopifyOrderName: '#26YOU7011', customerName: 'Meera Joshi', paymentMode: 'COD', provider: 'Delhivery', courier: 'Delhivery', waybillNumber: '3010081007011', amount: 1299, deliveredAt: '2026-12-23T11:00:00Z', daysPending: 5, hasOpenReturn: false },
              { orderId: 7045, shopifyOrderName: '#26YOU7045', customerName: 'Priya Nair', paymentMode: 'Prepaid', provider: 'PhonePe', courier: 'Delhivery', waybillNumber: '3010081007045', amount: 1899, deliveredAt: '2026-12-26T09:40:00Z', daysPending: 2, hasOpenReturn: false },
            ],
            deliveredUnremittedSummary: { count: 4, totalAmount: 5466, overdueCount: 2 },
            openOrders: [],
            recipients: ['returnorders@vbexports.co.in'],
            reportSentAt: null,
            reportDay: 12,
            imports: [],
            connectors: { delhiveryRateApi: true, phonepeSettlementApi: false, easebuzzPayoutApi: true, email: true },
          })
        }

        // Extensions interactive mock (honest setup state — lets you test Save & Disconnect locally)
        if (path === '/api/extensions') return sendJson({ success: true, extensions: Object.values(extState) })
        const extMetricsMatch = path.match(/^\/api\/extensions\/(meta-ads|google-ads|search-console)\/metrics$/)
        if (extMetricsMatch) {
          return sendJson({ success: true, connected: false, days: Number(parsed.searchParams.get('days')) === 7 ? 7 : 30, summary: null, rows: [] })
        }
        const extTestMatch = path.match(/^\/api\/extensions\/(meta-ads|google-ads|search-console)\/test$/)
        if (extTestMatch && method === 'POST') {
          const item = extState[extTestMatch[1]]
          item.lastStatus = 'ERROR'
          item.status = 'ERROR'
          item.lastError = 'Local preview mode: connect against the live backend server to verify real Meta/Google API tokens.'
          return sendJson({ success: false, extension: item })
        }
        const extKeyMatch = path.match(/^\/api\/extensions\/(meta-ads|google-ads|search-console)$/)
        if (extKeyMatch) {
          const k = extKeyMatch[1]
          if (method === 'PUT') {
            return readBody((b) => {
              const item = extState[k]
              item.fields = { ...item.fields, ...(b.fields || {}) }
              for (const [sk, sv] of Object.entries(b.secrets || {})) {
                if (typeof sv === 'string' && sv.trim()) {
                  item.secretStatus[sk] = { set: true, masked: `••••${sv.trim().slice(-4)}` }
                }
              }
              item.configured = true
              item.updatedAt = new Date().toISOString()
              return sendJson({ success: true, extension: item })
            })
          }
          if (method === 'DELETE') {
            const item = extState[k]
            item.configured = false
            item.status = 'NOT_CONFIGURED'
            item.lastError = null
            for (const fk of Object.keys(item.fields)) item.fields[fk] = ''
            for (const sk of Object.keys(item.secretStatus)) item.secretStatus[sk] = { set: false, masked: null }
            return sendJson({ success: true })
          }
          return sendJson({ success: true, extension: extState[k] })
        }

        return sendJson({ success: true, items: [], events: [], orders: [], returns: [], patterns: [], products: [], workflows: [], batches: [], history: [] })
      })
    },
  }
}
