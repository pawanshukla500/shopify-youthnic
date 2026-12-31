import { api } from './api-client'
import type { FaultSide, LeakageReport } from './types'

/** `summaryOnly` leaves out the parcel rows. */
export async function getLeakage(period: string, summaryOnly = false): Promise<LeakageReport> {
  return (await api.get<LeakageReport>('/api/leakage', { params: { period, summary: summaryOnly || undefined } })).data
}

/** `null` returns the order to the automatic reading. */
export async function setFaultSide(orderId: number, side: FaultSide | null): Promise<void> {
  await api.patch(`/api/leakage/${orderId}`, { side })
}

export async function refreshLeakageReasons(period: string) {
  return (await api.post<{ checked: number; updated: number; remaining: number; warnings: string[] }>(
    '/api/leakage/refresh',
    { period },
    { timeout: 180_000 }
  )).data
}
