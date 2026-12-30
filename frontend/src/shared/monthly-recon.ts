import type { MonthlyReportItem } from './types'

export interface MonthlyReconTotals {
  monthCount: number
  noOfOrders: number
  prepaidCount: number
  codCount: number
  prepaidPercent: number
  grossAmount: number
  grossQty: number
  discounts: number
  shippingCollected: number
  taxAmount: number
  deliveredCount: number
  deliveredQty: number
  deliveredAmount: number
  openCount: number
  openQty: number
  openAmount: number
  cancelledCount: number
  cancelledQty: number
  cancelledAmount: number
  rtoCount: number
  rtoQty: number
  rtoAmount: number
  customerReturnCount: number
  customerReturnQty: number
  customerReturnAmount: number
  exchangeCount: number
  exchangeQty: number
  manifestedCount: number
  forwardFreight: number
  rtoFreight: number
  returnFreight: number
  actualFreight: number
  actualFreightCoveragePct: number
  paymentGatewayFee: number
  refundsOnCollectible: number
  gatewayFeesDeducted: number
  collectibleAmount: number
  receivedPayment: number
  receivedPrepaid: number
  receivedCod: number
  pendingPayment: number
  pendingOnDelivered: number
  pendingOnOpen: number
  unrefundedOnLostAmount: number
  reconciledOrders: number
  reconciledQty: number
}

const pctOf = (part: number, whole: number): number =>
  whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0

const resolveFreightCoveragePct = (m: MonthlyReportItem, totalFreight: number): number =>
  m.actualFreightCoveragePct ?? (totalFreight > 0 ? 100 : 0)

export function computeMonthlyReconTotals(rows: MonthlyReportItem[]): MonthlyReconTotals | null {
  if (!rows.length) return null

  const round2 = (v: number) => Math.round(v * 100) / 100
  let noOfOrders = 0
  let prepaidCount = 0
  let codCount = 0
  let grossAmount = 0
  let grossQty = 0
  let discounts = 0
  let shippingCollected = 0
  let taxAmount = 0
  let deliveredCount = 0
  let deliveredQty = 0
  let deliveredAmount = 0
  let openCount = 0
  let openQty = 0
  let openAmount = 0
  let cancelledCount = 0
  let cancelledQty = 0
  let cancelledAmount = 0
  let rtoCount = 0
  let rtoQty = 0
  let rtoAmount = 0
  let customerReturnCount = 0
  let customerReturnQty = 0
  let customerReturnAmount = 0
  let exchangeCount = 0
  let exchangeQty = 0
  let manifestedCount = 0
  let weightedActualFreight = 0
  let forwardFreight = 0
  let rtoFreight = 0
  let returnFreight = 0
  let paymentGatewayFee = 0
  let refundsOnCollectible = 0
  let gatewayFeesDeducted = 0
  let collectibleAmount = 0
  let receivedPayment = 0
  let receivedPrepaid = 0
  let receivedCod = 0
  let pendingPayment = 0
  let pendingOnDelivered = 0
  let pendingOnOpen = 0
  let unrefundedOnLostAmount = 0

  for (const m of rows) {
    noOfOrders += m.noOfOrders
    prepaidCount += m.prepaidCount
    codCount += m.codCount ?? (m.noOfOrders - m.prepaidCount)
    grossAmount = round2(grossAmount + m.grossAmount)
    grossQty += m.grossQty
    discounts = round2(discounts + (m.discountAmount ?? m.discounts ?? 0))
    shippingCollected = round2(shippingCollected + (m.shippingCollected ?? 0))
    taxAmount = round2(taxAmount + (m.taxAmount ?? 0))
    deliveredCount += m.deliveredCount ?? 0
    deliveredQty += m.deliveredQty ?? 0
    deliveredAmount = round2(deliveredAmount + (m.deliveredAmount ?? 0))
    openCount += m.openCount ?? 0
    openQty += m.openQty ?? 0
    openAmount = round2(openAmount + (m.openAmount ?? 0))
    cancelledCount += m.cancelledCount ?? 0
    cancelledQty += m.cancelQty ?? m.cancelledQty ?? 0
    cancelledAmount = round2(cancelledAmount + (m.cancelAmount ?? m.cancelledAmount ?? 0))
    rtoCount += m.rtoCount ?? 0
    rtoQty += m.rtoQty ?? 0
    rtoAmount = round2(rtoAmount + (m.rtoAmount ?? 0))
    customerReturnCount += m.customerReturnCount ?? 0
    customerReturnQty += m.customerReturnQty ?? 0
    customerReturnAmount = round2(customerReturnAmount + (m.customerReturnAmount ?? 0))
    exchangeCount += m.exchangeCount ?? 0
    exchangeQty += m.exchangeQty ?? 0

    const fwd = m.forwardFreight ?? m.shippingCostF ?? 0
    const rtoF = m.rtoFreight ?? 0
    const retF = m.returnFreight ?? Math.max(0, (m.shippingCostR ?? 0) - rtoF)
    const rowFreight = m.actualFreight ?? round2(fwd + rtoF + retF)
    forwardFreight = round2(forwardFreight + fwd)
    rtoFreight = round2(rtoFreight + rtoF)
    returnFreight = round2(returnFreight + retF)

    const mMan = m.manifestedCount ?? 0
    manifestedCount += mMan
    weightedActualFreight += mMan * resolveFreightCoveragePct(m, rowFreight)

    paymentGatewayFee = round2(paymentGatewayFee + (m.paymentGatewayFee ?? 0))
    refundsOnCollectible = round2(refundsOnCollectible + (m.refundsOnCollectible ?? 0))
    gatewayFeesDeducted = round2(gatewayFeesDeducted + (m.gatewayFeesDeducted ?? 0))
    collectibleAmount = round2(
      collectibleAmount +
        (m.collectibleAmount ?? m.expectedCollectible ?? ((m.deliveredAmount ?? 0) + (m.openAmount ?? 0)))
    )
    receivedPayment = round2(receivedPayment + m.receivedPayment)
    receivedPrepaid = round2(receivedPrepaid + (m.receivedPrepaid ?? 0))
    receivedCod = round2(receivedCod + (m.receivedCod ?? 0))
    const pDel = m.pendingOnDelivered ?? m.pendingDeliveredUnremitted ?? 0
    const pOpen = m.pendingOnOpen ?? m.pendingOpenInTransit ?? 0
    pendingOnDelivered = round2(pendingOnDelivered + pDel)
    pendingOnOpen = round2(pendingOnOpen + pOpen)
    pendingPayment = round2(pendingPayment + (m.pendingPayment ?? (pDel + pOpen)))
    unrefundedOnLostAmount = round2(unrefundedOnLostAmount + (m.unrefundedOnLostAmount ?? 0))
  }

  const actualFreight = round2(forwardFreight + rtoFreight + returnFreight)
  const actualFreightCoveragePct =
    manifestedCount > 0
      ? Math.round((weightedActualFreight / manifestedCount) * 10) / 10
      : rows.length > 0
      ? Math.round(
          (rows.reduce((s, m) => {
            const fwd = m.forwardFreight ?? m.shippingCostF ?? 0
            const rtoF = m.rtoFreight ?? 0
            const retF = m.returnFreight ?? Math.max(0, (m.shippingCostR ?? 0) - rtoF)
            const rowFreight = m.actualFreight ?? round2(fwd + rtoF + retF)
            return s + resolveFreightCoveragePct(m, rowFreight)
          }, 0) /
            rows.length) *
            10
        ) / 10
      : 0

  return {
    monthCount: rows.length,
    noOfOrders,
    prepaidCount,
    codCount,
    prepaidPercent: pctOf(prepaidCount, noOfOrders),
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
    manifestedCount,
    forwardFreight,
    rtoFreight,
    returnFreight,
    actualFreight,
    actualFreightCoveragePct,
    paymentGatewayFee,
    refundsOnCollectible,
    gatewayFeesDeducted,
    collectibleAmount,
    receivedPayment,
    receivedPrepaid,
    receivedCod,
    pendingPayment,
    pendingOnDelivered,
    pendingOnOpen,
    unrefundedOnLostAmount,
    reconciledOrders: deliveredCount + openCount + cancelledCount + rtoCount + customerReturnCount,
    reconciledQty: deliveredQty + openQty + cancelledQty + rtoQty + customerReturnQty,
  }
}

export function buildMonthlyReconCsvData(rows: MonthlyReportItem[]): {
  headers: string[]
  csvRows: Array<Array<unknown>>
} {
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
    'Delivered Amount (INR)',
    'Open / NDR Orders',
    'Open / NDR Qty',
    'Open / NDR Amount (INR)',
    'Cancel Orders',
    'Cancel Qty',
    'Cancel Amount (INR)',
    'RTO Orders',
    'RTO Qty',
    'RTO Amount (INR)',
    'Customer Return Orders',
    'Customer Return Qty',
    'Customer Return Amount (INR)',
    'Exchanges (Sep, ₹0)',
    'Exchange Qty',
    'Gross Sales (INR)',
    'Discounts (INR)',
    'Shipping Collected (INR)',
    'Tax (INR)',
    'Collectible Amount (INR)',
    'Forward Freight (INR)',
    'RTO Freight (INR)',
    'Return Freight (INR)',
    'Total Actual Freight (INR)',
    'Actual Freight %',
    'Refunds on Collectible (INR)',
    'Gateway Fees Deducted (INR)',
    'Bank Received UTR (INR)',
    'Received Prepaid (INR)',
    'Received COD (INR)',
    'Pending Payment (INR)',
    'Pending on Delivered (INR)',
    'Pending on Open (INR)',
    'Unrefunded on Lost Orders (INR)',
  ]

  const csvRows: Array<Array<unknown>> = rows.map((m) => {
    const fwd = m.forwardFreight ?? m.shippingCostF ?? 0
    const rtoF = m.rtoFreight ?? 0
    const retF = m.returnFreight ?? Math.max(0, (m.shippingCostR ?? 0) - rtoF)
    const totF = m.actualFreight ?? Math.round((fwd + rtoF + retF) * 100) / 100
    const coll =
      m.collectibleAmount ??
      m.expectedCollectible ??
      Math.round(((m.deliveredAmount ?? 0) + (m.openAmount ?? 0)) * 100) / 100
    const pDel = m.pendingOnDelivered ?? m.pendingDeliveredUnremitted ?? 0
    const pOpen = m.pendingOnOpen ?? m.pendingOpenInTransit ?? 0
    const pendingTotal = m.pendingPayment ?? Math.round((pDel + pOpen) * 100) / 100
    const freightCovPct = resolveFreightCoveragePct(m, totF)

    return [
      m.month,
      m.isMtd ? 'MTD' : 'Closed',
      m.noOfOrders,
      m.grossQty,
      m.prepaidCount,
      m.codCount ?? (m.noOfOrders - m.prepaidCount),
      `${m.prepaidPercent}%`,
      m.deliveredCount ?? 0,
      m.deliveredQty ?? 0,
      (m.deliveredAmount ?? 0).toFixed(2),
      m.openCount ?? 0,
      m.openQty ?? 0,
      (m.openAmount ?? 0).toFixed(2),
      m.cancelledCount ?? 0,
      m.cancelQty ?? m.cancelledQty ?? 0,
      (m.cancelAmount ?? m.cancelledAmount ?? 0).toFixed(2),
      m.rtoCount ?? 0,
      m.rtoQty ?? 0,
      (m.rtoAmount ?? 0).toFixed(2),
      m.customerReturnCount ?? 0,
      m.customerReturnQty ?? 0,
      (m.customerReturnAmount ?? 0).toFixed(2),
      m.exchangeCount ?? 0,
      m.exchangeQty ?? 0,
      m.grossAmount.toFixed(2),
      (m.discountAmount ?? m.discounts ?? 0).toFixed(2),
      (m.shippingCollected ?? 0).toFixed(2),
      (m.taxAmount ?? 0).toFixed(2),
      coll.toFixed(2),
      fwd.toFixed(2),
      rtoF.toFixed(2),
      retF.toFixed(2),
      totF.toFixed(2),
      `${freightCovPct}%`,
      (m.refundsOnCollectible ?? 0).toFixed(2),
      (m.gatewayFeesDeducted ?? 0).toFixed(2),
      m.receivedPayment.toFixed(2),
      (m.receivedPrepaid ?? 0).toFixed(2),
      (m.receivedCod ?? 0).toFixed(2),
      pendingTotal.toFixed(2),
      pDel.toFixed(2),
      pOpen.toFixed(2),
      (m.unrefundedOnLostAmount ?? 0).toFixed(2),
    ]
  })

  const totals = computeMonthlyReconTotals(rows)
  if (totals) {
    csvRows.push([
      'TOTAL',
      '',
      totals.noOfOrders,
      totals.grossQty,
      totals.prepaidCount,
      totals.codCount,
      `${totals.prepaidPercent}%`,
      totals.deliveredCount,
      totals.deliveredQty,
      totals.deliveredAmount.toFixed(2),
      totals.openCount,
      totals.openQty,
      totals.openAmount.toFixed(2),
      totals.cancelledCount,
      totals.cancelledQty,
      totals.cancelledAmount.toFixed(2),
      totals.rtoCount,
      totals.rtoQty,
      totals.rtoAmount.toFixed(2),
      totals.customerReturnCount,
      totals.customerReturnQty,
      totals.customerReturnAmount.toFixed(2),
      totals.exchangeCount,
      totals.exchangeQty,
      totals.grossAmount.toFixed(2),
      totals.discounts.toFixed(2),
      totals.shippingCollected.toFixed(2),
      totals.taxAmount.toFixed(2),
      totals.collectibleAmount.toFixed(2),
      totals.forwardFreight.toFixed(2),
      totals.rtoFreight.toFixed(2),
      totals.returnFreight.toFixed(2),
      totals.actualFreight.toFixed(2),
      `${totals.actualFreightCoveragePct}%`,
      totals.refundsOnCollectible.toFixed(2),
      totals.gatewayFeesDeducted.toFixed(2),
      totals.receivedPayment.toFixed(2),
      totals.receivedPrepaid.toFixed(2),
      totals.receivedCod.toFixed(2),
      totals.pendingPayment.toFixed(2),
      totals.pendingOnDelivered.toFixed(2),
      totals.pendingOnOpen.toFixed(2),
      totals.unrefundedOnLostAmount.toFixed(2),
    ])
  }

  return { headers, csvRows }
}
