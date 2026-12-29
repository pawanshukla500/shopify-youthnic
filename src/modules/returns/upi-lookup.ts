import { createHash } from 'node:crypto';
import axios from 'axios';
import { config } from '../../config';
import logger from '../../utils/logger';

/**
 * Who a UPI ID is registered to, from Easebuzz's verification API
 * (POST /verify/v1/vpa/, Authorization = SHA-512 of key|vpa|salt).
 * Null when the lookup is not set up or gave no clear answer.
 */
export type UpiLookup = { valid: boolean; name: string | null } | null;

export const upiLookupConfigured = () => Boolean(config.easebuzz.verifyKey && config.easebuzz.verifySalt);

export async function lookupUpiId(vpa: string): Promise<UpiLookup> {
  const { verifyKey: key, verifySalt: salt, verifyUrl } = config.easebuzz;
  if (!key || !salt) return null;
  try {
    const { data } = await axios.post(
      `${verifyUrl.replace(/\/+$/, '')}/verify/v1/vpa/`,
      { key, vpa },
      { headers: { Authorization: createHash('sha512').update(`${key}|${vpa}|${salt}`).digest('hex') }, timeout: 8000 }
    );
    const result = data?.data;
    if (!data?.success || result?.status !== 'success') return null;
    if (result.is_valid === false) return { valid: false, name: null };
    if (result.is_valid !== true) return null;
    return { valid: true, name: String(result.vpa_holder_name || '').replace(/\s+/g, ' ').trim().slice(0, 100) || null };
  } catch (error: any) {
    // Only the status and message: the request carries the key and the customer's UPI ID.
    logger.warn('UPI ID lookup failed', { status: error.response?.status, error: error.message });
    return null;
  }
}
