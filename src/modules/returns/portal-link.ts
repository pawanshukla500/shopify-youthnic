import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../../config';

/**
 * Signed links to the customer return & COD refund portal:
 *  - Permanent order-wise link (preferred): /r/o.<orderId>.<hmac>
 *    Deterministic (same URL every time it is resent for an order) and long-lived.
 *  - Legacy expiring return link (still accepted): /r/<returnId>.<expiry>.<hmac>
 *
 * Whoever holds the link can send in payout details, so it goes to the order's
 * own phone and email only (codPortalLinkFor).
 */

export type PortalTokenTarget =
  | { kind: 'order'; id: number }
  | { kind: 'return'; id: number };

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function safeEqual(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Permanent deterministic token per order (same URL every time it is sent/resent). */
export function signOrderPortalToken(orderId: number, secret = config.returnPortal?.secret): string | null {
  if (!secret || !Number.isInteger(orderId) || orderId <= 0) return null;
  const payload = `o.${orderId}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** Legacy expiring return token kept for backward compatibility. */
export function signPortalToken(returnId: number, now = Date.now(), secret = config.returnPortal?.secret): string | null {
  if (!secret || !Number.isInteger(returnId) || returnId <= 0) return null;
  const expiry = Math.floor(now / 1000) + config.returnPortal.linkDays * 86400;
  const payload = `${returnId}.${expiry}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** Parse and verify either an order-wise link token or a legacy return token. */
export function verifyPortalTarget(token: string, now = Date.now(), secret = config.returnPortal.secret): PortalTokenTarget | null {
  if (!secret) return null;
  const raw = String(token || '');
  const orderMatch = /^o\.(\d{1,10})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (orderMatch) {
    if (!safeEqual(sign(`o.${orderMatch[1]}`, secret), orderMatch[2])) return null;
    return { kind: 'order', id: Number(orderMatch[1]) };
  }
  const match = /^(\d{1,10})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!match) return null;
  if (!safeEqual(sign(`${match[1]}.${match[2]}`, secret), match[3])) return null;
  if (Number(match[2]) * 1000 < now) return null;
  return { kind: 'return', id: Number(match[1]) };
}

/** Return id for a valid, unexpired legacy token, else null. */
export function verifyPortalToken(token: string, now = Date.now(), secret = config.returnPortal.secret): number | null {
  const target = verifyPortalTarget(token, now, secret);
  return target?.kind === 'return' ? target.id : null;
}

/** Mask ?secret=/?token=/?auth= values and portal link tokens before a URL is logged. */
export function redactLoggedUrl(value: unknown): string {
  return String(value || '')
    .replace(/([?&](?:secret|token|auth)=)[^&]*/gi, '$1[REDACTED]')
    .replace(/(\/r\/|\/api\/portal\/returns\/)[^/?#\s"]+/g, '$1[REDACTED]');
}

/** Permanent order-wise portal URL (same URL every time for ORDER123), or null if secret unset. */
export function orderPortalLink(orderId: number): string | null {
  const token = signOrderPortalToken(orderId);
  return token ? `${config.appBaseUrl.replace(/\/+$/, '')}/r/${token}` : null;
}

/** Legacy return-scoped portal URL, or null when RETURN_PORTAL_SECRET is not set. */
export function returnPortalLink(returnId: number): string | null {
  const token = signPortalToken(returnId);
  return token ? `${config.appBaseUrl.replace(/\/+$/, '')}/r/${token}` : null;
}

/** True when `recipient` is the email or the phone number on the order. */
export function isOrderContact(
  order: { customerEmail?: string | null; customerPhone?: string | null } | null | undefined,
  recipient: string | null | undefined
): boolean {
  const to = String(recipient || '').trim().toLowerCase();
  if (to.includes('@')) return to === String(order?.customerEmail || '').trim().toLowerCase();
  const digits = (value: unknown) => String(value || '').replace(/\D/g, '').slice(-10);
  return digits(to).length === 10 && digits(to) === digits(order?.customerPhone);
}

/** The refund form link for a message to `recipient`, or null unless that is the order's own contact. */
export function codPortalLinkFor(
  order: { id: number; customerEmail?: string | null; customerPhone?: string | null } | null | undefined,
  returnId: number | null | undefined,
  recipient: string | null | undefined
): string | null {
  if (!order || !returnId || !isOrderContact(order, recipient)) return null;
  return orderPortalLink(order.id) || returnPortalLink(returnId);
}
