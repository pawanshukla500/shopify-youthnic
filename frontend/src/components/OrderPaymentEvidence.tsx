import { Link } from 'react-router-dom'
import { formatDate, formatMoney, labelize, isVelocityCourier } from '../shared/lib'
import { resolveBrandKey } from '../shared/brands'
import { resolveOrderSettlementBrand } from '../shared/order-workspace'
import { BrandLogo } from './BrandLogo'
import { orderFinancialSummary } from '../../../src/modules/orders/order-financials'
import type { Order } from '../shared/types'
import { CopyableBadge, Panel, PanelHeading } from './UI'

export function OrderPaymentEvidence({ order }: { order: Order }) {
  const paid = orderFinancialSummary(order, order.items || []).paid
  const isExchangeOrder =
    order.paymentMethod === 'EXCHANGE' ||
    /^EX-FWD-/.test(order.shopifyOrderId || '') ||
    /-EX-FWD$/i.test((order.shopifyOrderName || '').replace(/^#+/, '').trim()) ||
    (order.tags || '').toUpperCase().includes('EXCHANGE_FORWARD')
  const isCod =
    !isExchangeOrder &&
    (order.paymentMethod === 'COD' ||
      /cod|cash/i.test(order.paymentMethod || '') ||
      order.shipment?.paymentMode === 'COD' ||
      /cod|cash/i.test(order.shipment?.paymentMode || ''))

  const isVelocityShipment = Boolean(
    isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber) ||
    order.shipment?.labelUrl?.includes('velocity') ||
    order.paymentReceivedSource === 'Velocity' ||
    order.paymentReceivedSource === 'VELOCITY_REMITTANCE' ||
    order.paymentReceivedSource === 'VELOCITY_API' ||
    (order.paymentReceivedSource || '').toLowerCase().includes('velocity')
  )

  const paymentBrand = resolveBrandKey(
    `${order.paymentProvider || ''} ${order.paymentAggregator || ''} ${order.paymentGateway || ''} ${order.paymentMethod || ''}`
  )
  // COD cash collection is remitted by the carrier (Velocity/Delhivery), never by the checkout aggregator
  const codCarrierBrand = isVelocityShipment
    ? 'Velocity'
    : order.shipment?.courier || 'Delhivery'
  const settlementBrand = resolveOrderSettlementBrand(order)

  const paymentSourceText = `${order.paymentProvider || ''} ${order.paymentGateway || ''} ${order.paymentAggregator || ''}`.toLowerCase()
  const providerDisplay = isExchangeOrder
    ? 'Exchange replacement (₹0)'
    : isCod
    ? isVelocityShipment
      ? 'Velocity COD'
      : order.shipment?.courier
        ? /delhivery/i.test(order.shipment.courier)
          ? 'Delhivery COD'
          : `${order.shipment.courier} COD`
        : order.paymentReceivedSource && (order.paymentReceivedSource === 'DELHIVERY_REMITTANCE' || /delhivery/i.test(order.paymentReceivedSource))
          ? 'Delhivery COD'
          : 'Cash on Delivery'
    : paymentSourceText.includes('phonepe') || paymentSourceText.includes('phone_pe') || (order.tags || '').toLowerCase().includes('phonepe')
      ? 'PhonePe'
      : paymentSourceText.includes('gokwik') || paymentSourceText.includes('easebuzz') || (order.tags || '').toLowerCase().includes('gokwik')
        ? `GoKwik${order.paymentProvider ? ` (${order.paymentProvider})` : ' (Easebuzz)'}`
        : order.paymentProvider || order.paymentGateway || 'Prepaid'

  const remittanceStatusText = isExchangeOrder
    ? 'No payment expected — original order carries the sale'
    : isCod && isVelocityShipment && order.shipment?.codRemitted
    ? (order.paymentReceivedUtr || (order.shipment?.codRemittanceRef && order.shipment.codRemittanceRef !== 'VELOCITY_REMITTANCE'))
      ? 'Remitted by Velocity via Bank UTR'
      : 'Remitted · UTR in transit'
    : isCod && isVelocityShipment && order.shipment?.codCollected
      ? 'Cash collected · Awaiting remittance'
      : !order.paymentReceivedAt
        ? isCod
          ? 'Awaiting delivery & collection'
          : 'Awaiting gateway settlement'
        : !order.paymentReceivedUtr
          ? 'Receipt recorded · UTR missing'
          : 'Settled with Bank UTR'

  const netBankCredit = order.paymentReceivedAt
    ? formatMoney(order.paymentReceivedAmount, order.currency)
    : order.shipment?.codRemittedAmount
      ? formatMoney(order.shipment.codRemittedAmount, order.currency)
      : null

  const bankUtr = order.paymentReceivedUtr || (
    order.shipment?.codRemittanceRef && order.shipment.codRemittanceRef !== 'VELOCITY_REMITTANCE'
      ? order.shipment.codRemittanceRef
      : null
  )
  const settlementRef = order.paymentReceivedRef || order.shipment?.codRemittanceRef || null
  const settledAt = order.paymentReceivedAt || order.shipment?.codRemittedAt || null
  const txnId = order.gatewayTransactionId || order.paymentProviderPaymentId || null
  const refundRrn = order.refundSummary?.refundRrn || order.refundRrn
  const refundArn = order.refundSummary?.refundArn || order.refundArn
  const refundSource = order.refundSummary?.refundSource || order.refundSource

  const feeBreakdown = order.gatewaySettlementOrders?.length
    ? (() => {
        const mdr = order.gatewaySettlementOrders.reduce((s, r) => s + Number(r.serviceCharge || 0), 0)
        const gst = order.gatewaySettlementOrders.reduce((s, r) => s + Number(r.gst || 0), 0)
        return `MDR ${formatMoney(mdr, order.currency)} + GST ${formatMoney(gst, order.currency)}`
      })()
    : null

  return (
    <Panel className="order-payment-evidence">
      <PanelHeading title="Payment & bank evidence" />
      <div className="order-evidence-columns">
        {/* Left: Customer Payment */}
        <div className="order-evidence-card">
          <div className="order-evidence-head">
            <div>
              <h3>Customer payment</h3>
              <span className="order-evidence-sub">
                {isExchangeOrder
                  ? 'Exchange replacement · Not a sale'
                  : `${isCod ? 'Cash on Delivery (COD)' : 'Pre-paid (Online)'} · ${labelize(order.financialStatus)}`}
              </span>
            </div>
            {paymentBrand && (
              <BrandLogo
                brand={paymentBrand}
                variant="logo"
                preferCdn={false}
                style={{ height: '18px', maxWidth: '88px', objectFit: 'contain' }}
              />
            )}
          </div>

          <div className="order-evidence-headline">
            <strong>{isExchangeOrder ? '₹0.00' : paid === null ? '₹0.00' : formatMoney(paid, order.currency)}</strong>
            <span className={`shopify-pill ${isExchangeOrder ? 'shopify-pill-neutral' : paid && paid > 0 ? 'shopify-pill-paid' : 'shopify-pill-pending'}`}>
              {isExchangeOrder ? 'Not a sale' : paid && paid > 0 ? 'Recorded' : labelize(order.financialStatus)}
            </span>
          </div>

          <dl className="order-evidence-grid">
            <div>
              <dt>Provider / Gateway</dt>
              <dd>{providerDisplay}</dd>
            </div>
            {order.paymentInstrument && (
              <div>
                <dt>Payment instrument</dt>
                <dd>{order.paymentInstrument}</dd>
              </div>
            )}
            {txnId && (
              <div>
                <dt>Transaction ID</dt>
                <dd><CopyableBadge text={txnId} monospace /></dd>
              </div>
            )}
            {order.paymentReference && (
              <div>
                <dt>Checkout reference</dt>
                <dd><CopyableBadge text={order.paymentReference} monospace /></dd>
              </div>
            )}
            {!isExchangeOrder && (order.refundSummary?.isRefunded || refundRrn || refundArn || refundSource) && (
              <>
                <div>
                  <dt>Refund RRN (Bank / UPI)</dt>
                  <dd>{refundRrn ? <CopyableBadge text={refundRrn} monospace /> : 'Awaiting bank RRN'}</dd>
                </div>
                {refundArn && (
                  <div>
                    <dt>Gateway refund ARN</dt>
                    <dd><CopyableBadge text={refundArn} monospace /></dd>
                  </div>
                )}
                {refundSource && (
                  <div>
                    <dt>Refund source</dt>
                    <dd><strong>{refundSource}</strong></dd>
                  </div>
                )}
              </>
            )}
          </dl>

          <p className="order-evidence-note">
            {isExchangeOrder
              ? 'No payment is collected or remitted for an exchange replacement. Revenue and settlement stay on the parent order.'
              : isCod
              ? isVelocityShipment
                ? 'COD handled by Velocity — cash collected at doorstep and remitted directly.'
                : 'Doorstep COD collection by the courier partner upon delivery.'
              : `Prepaid payment captured via ${order.paymentProvider || order.paymentGateway || 'online gateway'}.`}
          </p>
        </div>

        {/* Right: Bank Settlement & Remittance */}
        <div className="order-evidence-card">
          <div className="order-evidence-head">
            <div>
              <h3>Bank settlement &amp; Remittance</h3>
              <span className="order-evidence-sub">{remittanceStatusText}</span>
            </div>
            {settlementBrand && (
              <BrandLogo
                brand={settlementBrand}
                variant="logo"
                preferCdn={false}
                style={{ height: '18px', maxWidth: '88px', objectFit: 'contain' }}
              />
            )}
          </div>

          <div className="order-evidence-headline">
            <strong>{isExchangeOrder ? 'No payout due' : netBankCredit ?? 'Not received yet'}</strong>
            <span className={`shopify-pill ${isExchangeOrder ? 'shopify-pill-neutral' : netBankCredit ? (bankUtr ? 'shopify-pill-paid' : 'shopify-pill-progress') : 'shopify-pill-neutral'}`}>
              {isExchangeOrder ? 'Not a sale' : netBankCredit ? (bankUtr ? 'UTR Recorded' : 'Credited') : 'Pending'}
            </span>
          </div>

          <dl className="order-evidence-grid">
            <div>
              <dt>Settlement source</dt>
              <dd>
                {isCod && isVelocityShipment
                  ? 'Velocity COD Remittance'
                  : labelize(order.paymentReceivedSource) || (isCod ? `${codCarrierBrand} COD` : 'Payment Gateway')}
              </dd>
            </div>
            {settledAt && (
              <div>
                <dt>Recorded on</dt>
                <dd>{formatDate(settledAt)}</dd>
              </div>
            )}
            {bankUtr && (
              <div>
                <dt>Bank UTR</dt>
                <dd><CopyableBadge text={bankUtr} monospace /></dd>
              </div>
            )}
            {settlementRef && settlementRef !== bankUtr && (
              <div>
                <dt>Settlement reference</dt>
                <dd><CopyableBadge text={settlementRef} monospace /></dd>
              </div>
            )}
            {(Number(order.gatewayFee || 0) > 0 || (!isCod && !isExchangeOrder)) && (
              <div>
                <dt>Gateway fee</dt>
                <dd>
                  {Number(order.gatewayFee || 0) > 0
                    ? `${formatMoney(order.gatewayFee, order.currency)}${feeBreakdown ? ` (${feeBreakdown})` : ''}`
                    : '—'}
                </dd>
              </div>
            )}
          </dl>

          <div className="order-evidence-footer">
            <Link to="/remittance">Review remittance reports</Link>
          </div>
        </div>
      </div>
    </Panel>
  )
}
