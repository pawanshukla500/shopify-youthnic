import type { Order, TrackingLog } from './types'
import { isVelocityCourier } from './lib'
import { resolveBrandKey, type BrandKey } from './brands'

export const ORDER_SECTIONS = [
  { key: 'overview', label: 'Overview' },
  { key: 'shipment', label: 'Shipment' },
  { key: 'payments', label: 'Payments' },
  { key: 'returns', label: 'Returns' },
  { key: 'details', label: 'Details' },
  { key: 'packing-video', label: 'Packing Video' },
] as const
export type OrderSection = typeof ORDER_SECTIONS[number]['key']

export function compactOrderDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })
    .format(date)
    .replace(/\s*(am|pm)$/i, (_, m) => m[0].toLowerCase())
}

/**
 * Resolves the bank-settlement brand for an order:
 * COD collections remit through the courier (Velocity/Delhivery), not checkout aggregators (GoKwik).
 */
export function resolveOrderSettlementBrand(
  order: Pick<Order, 'paymentMethod' | 'paymentProvider' | 'paymentAggregator' | 'paymentGateway' | 'paymentReceivedSource'> & {
    shipment?: Pick<NonNullable<Order['shipment']>, 'paymentMode' | 'courier' | 'labelUrl' | 'waybillNumber'> | null
  }
): BrandKey | null {
  const isCod =
    order.paymentMethod === 'COD' ||
    /cod|cash/i.test(order.paymentMethod || '') ||
    order.shipment?.paymentMode === 'COD' ||
    /cod|cash/i.test(order.shipment?.paymentMode || '')

  const isVelocityShipment = Boolean(
    isVelocityCourier(order.shipment?.courier, order.shipment?.labelUrl, order.shipment?.waybillNumber) ||
    order.shipment?.labelUrl?.includes('velocity') ||
    order.paymentReceivedSource === 'Velocity' ||
    order.paymentReceivedSource === 'VELOCITY_REMITTANCE' ||
    order.paymentReceivedSource === 'VELOCITY_API' ||
    (order.paymentReceivedSource || '').toLowerCase().includes('velocity')
  )

  if (isCod) {
    const carrierFallback = isVelocityShipment ? 'Velocity' : order.shipment?.courier || 'Delhivery'
    return resolveBrandKey(order.paymentReceivedSource) || resolveBrandKey(carrierFallback)
  }

  const paymentBrand = resolveBrandKey(
    `${order.paymentProvider || ''} ${order.paymentAggregator || ''} ${order.paymentGateway || ''} ${order.paymentMethod || ''}`
  )
  return resolveBrandKey(order.paymentReceivedSource) || paymentBrand
}

export function contactPhone(phone: string | null | undefined): string {
  const digits = (phone || '').replace(/\D/g, '')
  return digits.length === 10 ? `91${digits}` : digits
}

/** UI eligibility only; the server remains authoritative. RTO is not delivery to the buyer. */
export function hasCustomerDelivery(order: Order): boolean {
  if (['CANCELLED', 'RTO_INITIATED', 'RTO_DELIVERED', 'REFUNDED'].includes(order.status)) return false
  return Boolean(order.deliveredAt) || order.status === 'DELIVERED' || order.shipment?.status === 'DELIVERED'
}

/** Merge equivalent webhook/poll display scans only. Stored carrier history is untouched. */
export function displayTrackingEvents(logs: TrackingLog[] = []): TrackingLog[] {
  const normalize = (value: string | null | undefined) => (value || '').trim().replace(/\s+/g, ' ').toLowerCase()
  const seen = new Set<string>()
  return [...logs].sort((a, b) => (Date.parse(b.scannedAt) || 0) - (Date.parse(a.scannedAt) || 0))
    .filter((log) => {
      const parsed = Date.parse(log.scannedAt)
      const status = normalize(log.status).replace(/^ud\s*:\s*/, '')
      const key = JSON.stringify([Number.isFinite(parsed) ? parsed : log.scannedAt, status, normalize(log.location), normalize(log.remark)])
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}
