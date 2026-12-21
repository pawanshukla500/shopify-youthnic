import axios from 'axios'
import type {
  CodSummary,
  Order,
  OrderStatus,
  PaymentDetails,
  PaymentSummary,
  ReturnRecord,
} from './types'

import { auth } from './firebase'

export const api = axios.create({ baseURL: '/', headers: { 'Content-Type': 'application/json' } })

const TOKEN_KEY = 'youthnic_firebase_token'

/**
 * A current Firebase ID token. Firebase ID tokens expire after an hour;
 * getIdToken() returns the cached one and refreshes it shortly before expiry,
 * so a long shift never sends an expired token (which used to bounce the
 * operator to the login page mid-way through a bulk action). The stored copy
 * is only used while Firebase is still restoring the session on page load.
 */
async function currentIdToken(forceRefresh = false): Promise<string | null> {
  const user = auth.currentUser
  if (user) {
    try {
      const token = await user.getIdToken(forceRefresh)
      localStorage.setItem(TOKEN_KEY, token)
      return token
    } catch {
      // fall through to the stored token
    }
  }
  return typeof window !== 'undefined' ? localStorage.getItem(TOKEN_KEY) : null
}

api.interceptors.request.use(async (config) => {
  const token = await currentIdToken()
  if (token && config.headers) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    // One retry with a freshly minted token before treating the session as over.
    const original = error.config
    if (error.response?.status === 401 && original && !original._authRetried && auth.currentUser) {
      original._authRetried = true
      const token = await currentIdToken(true)
      if (token) {
        original.headers.Authorization = `Bearer ${token}`
        return api(original)
      }
    }
    if (error.response?.status === 401 && typeof window !== 'undefined') {
      // Clear expired credentials and route to login
      localStorage.removeItem('youthnic_firebase_token')
      localStorage.removeItem('youthnic_auth_user')
      if (window.location.pathname !== '/login') {
        window.location.href = '/login'
      }
    }
    return Promise.reject(error)
  }
)

export function apiError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const d = error.response?.data
    if (typeof d?.error === 'string') return d.error
    if (typeof d?.message === 'string') return d.message
    if (typeof d?.detail === 'string') return d.detail
    if (d?.errors) {
      if (Array.isArray(d.errors)) return d.errors.join(', ')
      if (typeof d.errors === 'object') {
        const parts = Object.entries(d.errors).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        if (parts.length > 0) return parts.join('; ')
      }
    }
    if (typeof d?.error === 'object' && d?.error !== null) {
      return JSON.stringify(d.error)
    }
    if (error.message) return error.message
  }
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.'
}

