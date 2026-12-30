import { api } from './api-client'
import type { FaultSide, LeakageReport } from './types'

export async function getLeakage(period: string): Promise<LeakageReport> {
  return (await api.get<LeakageReport>('/api/leakage', { params: { period } })).data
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
