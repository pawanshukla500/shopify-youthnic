import type { OrderStatus, ReturnStatus, ShipmentStatus } from './types'

export const ORDER_STATUSES: OrderStatus[] = [
  'NEW',
  'DISPATCH_PENDING',
  'DISPATCHED',
  'SHIPPED',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'FAILED_DELIVERY',
  'RTO_INITIATED',
  'RTO_DELIVERED',
  'RETURN_REQUESTED',
  'RETURN_DISPATCHED',
  'RETURN_RECEIVED',
  'REFUNDED',
  'CANCELLED',
]

export type OrderTabKey = 'all' | 'new' | 'dispatch' | 'ready' | 'transit' | 'delivered' | 'closed' | 'return' | 'cancel'

export interface OrderTabDef {
  key: OrderTabKey
  label: string
  hint: string
  statuses: OrderStatus[]
  hasWaybill?: boolean
  color: string
}

/**
 * Orders-page queues. Membership is decided on the server by classifyOrderTab
 * (Shopify tags + Delhivery live tracking). The status lists are only a
 * deep-link hint for ?status= URLs.
 */
export const ORDER_TABS: OrderTabDef[] = [
  { key: 'all', label: 'All', hint: 'Every order received into the OMS.', statuses: [], color: '#2563eb' },
  {
    key: 'new',
    label: 'New Order',
    hint: 'Received, not confirmed, and not shipped. Unconfirmed Prepaid (awaiting #CONFIRMED) and unconfirmed COD stay here.',
    statuses: ['NEW'],
    color: '#2563eb',
  },
  {
    key: 'dispatch',
    label: 'Ready to Dispatch',
    hint: 'Confirmed Prepaid (#CONFIRMED) or COD approved via Low RTO / COD_CONFIRMED. No label yet and awaiting courier booking.',
    statuses: ['DISPATCH_PENDING'],
    hasWaybill: false,
    color: '#dc2626',
  },
  {
    key: 'ready',
    label: 'Ready to Ship',
    hint: 'Label generated with the courier. Still at the seller — Manifested or Not Picked, waiting for pickup.',
    statuses: ['DISPATCHED'],
    hasWaybill: true,
    color: '#059669',
  },
  {
    key: 'transit',
    label: 'In Transit',
    hint: 'Picked up from the seller and moving until it is delivered. Includes out-for-delivery and NDR attempts.',
    statuses: ['SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'FAILED_DELIVERY'],
    color: '#7c3aed',
  },
  {
    key: 'delivered',
    label: 'Delivered',
    hint: 'Delivered to the customer. Moves to Payment Received once the money is in the bank and the 7-day return window is over.',
    statuses: ['DELIVERED'],
    color: '#059669',
  },
  {
    key: 'closed',
    label: 'Payment Received',
    hint: 'Delivered, payment received in the bank (UTR recorded) and the 7-day return window closed. Done for accounts.',
    // No status of its own: the server moves delivered orders here.
    statuses: [],
    color: '#0f766e',
  },
  {
    key: 'return',
    label: 'Return',
    hint: 'RTO and customer return orders.',
    statuses: ['RTO_INITIATED', 'RTO_DELIVERED', 'RETURN_REQUESTED', 'RETURN_DISPATCHED', 'RETURN_RECEIVED', 'REFUNDED'],
    color: '#9333ea',
  },
  {
    key: 'cancel',
    label: 'Cancel',
    hint: 'Cancelled before pickup, including COD_CANCELLED and High RTO cancels.',
    statuses: ['CANCELLED'],
    color: '#64748b',
  },
]

/** Map a legacy ?status= value to its tab (deep-link compat). AWB decides dispatch vs ready. */
export function tabForStatus(status: string | null | undefined, hasWaybill?: boolean | null): OrderTabKey {
  if (!status) return 'all'
  const upper = status.toUpperCase()
  if (upper === 'DISPATCHED' || ((upper === 'DISPATCH_PENDING' || upper === 'NEW') && hasWaybill)) return 'ready'
  if (upper === 'DISPATCH_PENDING') return 'dispatch'
  const found = ORDER_TABS.find((t) => t.statuses.includes(upper as OrderStatus))
  if (!found) return 'all'
  return found.key
}

export const RETURN_STATUSES: ReturnStatus[] = [
  'INITIATED',
  'PICKUP_SCHEDULED',
  'PICKED_UP',
  'IN_TRANSIT',
  'RECEIVED',
  'QC_PENDING',
  'QC_APPROVED',
  'QC_REJECTED',
  'REFUND_PENDING',
  'REFUNDED',
  'CANCELLED',
]

export function labelize(value: string | null | undefined): string {
  if (!value) return '—'
  return value
    .toLowerCase()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function formatMoney(amount: number | null | undefined, currency = 'INR'): string {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return '—'
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: currency || 'INR',
      maximumFractionDigits: 2,
    }).format(Number(amount))
  } catch {
    return `₹${Number(amount).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
  }
}

export function isVelocityCourier(courier?: string | null, labelUrlOrWaybill?: string | null, waybill?: string | null): boolean {
  const c = (courier || '').toLowerCase()
  const second = (labelUrlOrWaybill || '').trim()
  const third = (waybill || '').trim()

  const isUrl = second.startsWith('http://') || second.startsWith('https://') || second.includes('/')
  const l = isUrl ? second.toLowerCase() : ''
  const w = isUrl ? third : second || third

  // If the label URL is from Velocity's domain, it is always a Velocity-aggregated shipment
  if (l.includes('velocity') || l.includes('velocity-shazam') || l.includes('shipfast')) {
    return true
  }

  // If courier name explicitly includes Velocity or Shipfast, it is Velocity (even if partner courier mentions Delhivery)
  if (c.includes('velocity') || c.includes('shipfast') || c.includes('shazam')) {
    return true
  }

  // Explicit Delhivery courier or Delhivery label URL is never Velocity
  if (c.includes('delhivery') || l.includes('delhivery')) {
    return false
  }

  return (
    c.includes('velocity') ||
    c.includes('shipfast') ||
    c.includes('shazam') ||
    c.includes('amazon') ||
    c.includes('ats') ||
    c.includes('ekart') ||
    l.includes('velocity') ||
    l.includes('velocity-shazam') ||
    l.includes('shipfast') ||
    (Boolean(w) && (/^(pd|vehr|vel|sf\d+.*ve|r\d+.*ve)[0-9a-z]*$/i.test(w) || /^r\d{6,}[0-9a-z]*$/i.test(w)))
  )
}

export function normalizeCourierName(
  courier?: string | null,
  labelUrlOrWaybill?: string | null,
  waybill?: string | null
): string {
  if (isVelocityCourier(courier, labelUrlOrWaybill, waybill)) {
    return 'Velocity'
  }
  const c = (courier || '').toLowerCase()
  if (c.includes('delhivery')) {
    return 'Delhivery'
  }
  return courier || 'Delhivery'
}

/** Official brand logo URL for couriers and logistics partners (Brandfetch) */
export function getCourierLogoUrl(courier?: string | null, theme?: 'light' | 'dark'): string {
  const c = (courier || '').toLowerCase()
  const suffix = theme ? `-${theme}.svg` : '.svg'
  if (c.includes('amazon') || c.includes('ats')) return `/logos/amazon${suffix}`
  if (c.includes('bluedart') || c.includes('blue dart')) return '/logos/bluedart.png'
  if (c.includes('dtdc')) return '/logos/dtdc.png'
  if (c.includes('xpressbee')) return '/logos/xpressbees.png'
  if (c.includes('ekart') || c.includes('proship')) return '/logos/ekart.png'
  if (c.includes('shadowfax')) return theme === 'light' ? '/logos/shadowfax.png' : '/logos/shadowfax.svg'
  if (c.includes('ecom')) return `/logos/ecomexpress${suffix}`
  if (c.includes('velocity') || c.includes('shipfastt') || c.includes('shazam')) return `/logos/velocity${suffix}`
  return `/logos/delhivery${suffix}`
}

/** Official brand logo URL for payment gateways and remittance providers (Brandfetch) */
export function getPaymentLogoUrl(
  provider?: string | null,
  gateway?: string | null,
  method?: string | null,
  source?: string | null,
  theme?: 'light' | 'dark'
): string | null {
  const p = `${provider || ''} ${gateway || ''} ${method || ''} ${source || ''}`.toLowerCase()
  const suffix = theme ? `-${theme}.svg` : '.svg'
  if (p.includes('velocity')) return `/logos/velocity${suffix}`
  if (p.includes('gokwik') || p.includes('kwik')) return `/logos/gokwik${suffix}`
  if (p.includes('phonepe') || p.includes('phone_pe')) return `/logos/phonepe${suffix}`
  if (p.includes('easebuzz')) return `/logos/easebuzz${suffix}`
  if (p.includes('razorpay')) return `/logos/razorpay${suffix}`
  if (p.includes('cashfree')) return `/logos/cashfree${suffix}`
  if (p.includes('delhivery')) return `/logos/delhivery${suffix}`
  return null
}

/** Public carrier tracking page. Never use a packing-slip URL here — those S3 links expire. */
export function carrierTrackingUrl(courier: string | null | undefined, waybill: string): string {
  const name = (courier || '').toLowerCase()
  const wb = (waybill || '').trim()
  if (
    name.includes('velocity') ||
    name.includes('shipfastt') ||
    name.includes('shazam') ||
    name.includes('amazon') ||
    name.includes('ats') ||
    (name.includes('ekart') && (name.includes('velocity') || name.includes('shipfastt'))) ||
    /^(pd|vehr|vel|sf\d+.*ve|r\d+.*ve)/i.test(wb) ||
    /^r\d{6,}/i.test(wb)
  ) {
    return `https://www.velocityshipping.in/track/${encodeURIComponent(wb)}`
  }
  if (name.includes('ekart') || name.includes('proship')) return `https://t.proship.in/${encodeURIComponent(wb)}`
  if (name.includes('bluedart')) return `https://www.bluedart.com/tracking?trackNumber=${encodeURIComponent(wb)}`
  if (name.includes('dtdc')) return `https://www.dtdc.in/tracking/shipment-tracking.asp?trackingNo=${encodeURIComponent(wb)}`
  return `https://www.delhivery.com/track/package/${encodeURIComponent(wb)}`
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

export function shortDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }).format(date)
}

export function statusTone(status: string | null | undefined): string {
  const normalized = status ?? ''
  if (['DELIVERED', 'RTO_DELIVERED', 'REFUNDED', 'PROCESSED', 'QC_APPROVED', 'APPROVED'].includes(normalized)) {
    return 'status-success'
  }
  if (['IN_TRANSIT', 'SHIPPED', 'DISPATCHED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'CREATED'].includes(normalized)) {
    return 'status-info'
  }
  if (['FAILED', 'FAILED_DELIVERY', 'CANCELLED', 'QC_REJECTED', 'REJECTED', 'ERROR'].includes(normalized)) {
    return 'status-danger'
  }
  if (['RETURN_REQUESTED', 'EXCHANGE_REQUESTED', 'RETURN_DISPATCHED', 'RETURN_RECEIVED', 'QC_PENDING', 'REFUND_PENDING', 'PARTIAL'].includes(normalized)) {
    return 'status-purple'
  }
  return 'status-warning'
}

export function shipmentTone(status: ShipmentStatus | null | undefined): string {
  return statusTone(status)
}

export type SortDir = 'asc' | 'desc'

// Sort table rows by one field: numbers numerically, everything else as natural text; missing values (incl. NaN) sink to the end
export function sortRows<T>(rows: readonly T[], key: keyof T, dir: SortDir): T[] {
  const sign = dir === 'asc' ? 1 : -1
  const missing = (v: unknown) => v == null || v === '' || (typeof v === 'number' && Number.isNaN(v))
  return [...rows].sort((a, b) => {
    const x = a[key], y = b[key]
    if (missing(x)) return missing(y) ? 0 : 1
    if (missing(y)) return -1
    const xNum = typeof x === 'number', yNum = typeof y === 'number'
    // Mixed columns: numbers form one group ahead of text so the comparison stays consistent
    if (xNum !== yNum) return (xNum ? -1 : 1) * sign
    const c = xNum
      ? (x as number) - (y as number)
      : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' })
    return c * sign
  })
}

/**
 * RFC-4180 CSV cell escaping with spreadsheet formula-injection neutralization.
 * Prefixes leading =, +, -, @, \t, \r with a single quote before quoting.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text = String(value)
  if (typeof value !== 'number' && /^\s*[=+\-@\t\r]/.test(text)) {
    text = `'${text}`
  }
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

export function buildSafeCsv(headers: string[], rows: Array<Array<unknown>>): string {
  return '\uFEFF' + [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n')
}

export function downloadSafeCsv(fileName: string, headers: string[], rows: Array<Array<unknown>>): void {
  const csvContent = buildSafeCsv(headers, rows)
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', fileName)
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** Whose miss a failed delivery was. */
export const FAULT_SIDE_LABEL = { COURIER: 'Courier', OURS: 'Our side', CUSTOMER: 'Customer', UNKNOWN: 'Not clear' } as const

// Real Indian UPI handles are 3+ chars (ybl, ibl, axl, upi, paytm, okaxis, okhdfcbank, ...) and end with a letter/digit.
export const UPI_PATTERN = /^[a-z0-9._-]{2,64}@[a-z](?:[a-z0-9]|[.-](?=[a-z0-9])){1,62}[a-z0-9]$/

const GPAY_UPI_HANDLES = ['okaxis', 'okhdfcbank', 'okicici', 'oksbi'] as const

/** Avoid burning Easebuzz preview quota on obvious partial GPay prefixes like @okh or @okhdfc while typing. */
export function isUpiReadyForPreview(upiId: string): boolean {
  if (!UPI_PATTERN.test(upiId)) return false
  const handle = upiId.slice(upiId.indexOf('@') + 1)
  return !GPAY_UPI_HANDLES.some((full) => full.startsWith(handle) && full !== handle)
}

/** Client-side UPI validation message shown on blur/submit; empty when complete or blank. */
export function upiFormatError(upiId: string): string {
  if (!upiId || isUpiReadyForPreview(upiId)) return ''
  return UPI_PATTERN.test(upiId)
    ? 'Finish the Google Pay handle, like @okhdfcbank or @okaxis.'
    : 'Enter a valid UPI ID, like name@okaxis.'
}
