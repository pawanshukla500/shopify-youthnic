import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../../config';

/**
 * Signed links to the customer return portal: /r/<returnId>.<expiry>.<hmac>.
 * The link only reads a masked view; every change also needs the last 4
 * digits of the order phone (return-portal.ts).
 */

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function signPortalToken(returnId: number, now = Date.now(), secret = config.returnPortal.secret): string | null {
  if (!secret || !Number.isInteger(returnId) || returnId <= 0) return null;
  const expiry = Math.floor(now / 1000) + config.returnPortal.linkDays * 86400;
  const payload = `${returnId}.${expiry}`;
  return `${payload}.${sign(payload, secret)}`;
}

/** Return id for a valid, unexpired token, else null. */
export function verifyPortalToken(token: string, now = Date.now(), secret = config.returnPortal.secret): number | null {
  if (!secret) return null;
  const match = /^(\d{1,10})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ''));
  if (!match) return null;
  const expected = Buffer.from(sign(`${match[1]}.${match[2]}`, secret));
  const given = Buffer.from(match[3]);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  if (Number(match[2]) * 1000 < now) return null;
  return Number(match[1]);
}

/** Mask ?secret=/?token=/?auth= values and portal link tokens before a URL is logged. */
export function redactLoggedUrl(value: unknown): string {
  return String(value || '')
    .replace(/([?&](?:secret|token|auth)=)[^&]*/gi, '$1[REDACTED]')
    .replace(/(\/r\/|\/api\/portal\/returns\/)[^/?#\s"]+/g, '$1[REDACTED]');
}

/** Portal URL for a return, or null when RETURN_PORTAL_SECRET is not set. */
export function returnPortalLink(returnId: number): string | null {
  const token = signPortalToken(returnId);
  return token ? `${config.appBaseUrl.replace(/\/+$/, '')}/r/${token}` : null;
}
