import { constants, createHmac, publicEncrypt, timingSafeEqual } from 'node:crypto';
import axios from 'axios';
import { config } from '../../config';
import logger from '../../utils/logger';

/**
 * Cashfree Payouts V2 (https://www.cashfree.com/docs/api-reference/payouts/overview.md):
 * create a transfer, read its status, check a UPI ID, verify a webhook.
 *
 * A transfer call has three outcomes, and only two are safe to act on:
 *   ACCEPTED  Cashfree has it; read `transfer.status`
 *   REFUSED   Cashfree rejected the request, so no money can move
 *   UNKNOWN   timeout, 5xx, 409, 429: it may or may not exist. Never send it
 *             again under a new transfer_id; read its status instead.
 */

export interface CashfreeTransfer {
  transfer_id?: string;
  cf_transfer_id?: string;
  status?: string;
  status_code?: string;
  status_description?: string;
  transfer_utr?: string;
}

export type TransferResult =
  | { kind: 'ACCEPTED'; transfer: CashfreeTransfer }
  | { kind: 'REFUSED'; code: string; message: string }
  | { kind: 'UNKNOWN'; message: string };

export type TransferLookup =
  | { kind: 'FOUND'; transfer: CashfreeTransfer }
  | { kind: 'NOT_FOUND' }
  | { kind: 'UNKNOWN'; message: string };

export interface TransferRequest {
  transferId: string;
  amount: number;
  mode: 'upi' | 'imps';
  name: string;
  vpa?: string;
  accountNumber?: string;
  ifsc?: string;
  remarks: string;
}

const HOSTS = { sandbox: 'https://sandbox.cashfree.com/payout', production: 'https://api.cashfree.com/payout' };

export const cashfreeConfigured = () => Boolean(config.cashfree.clientId && config.cashfree.clientSecret);

/**
 * Production keys work only on a production server, and sandbox answers are only
 * believed off one: a laptop with pulled keys cannot pay, and a sandbox "success"
 * cannot mark a real refund as paid.
 */
export const cashfreeUsable = () => cashfreeConfigured() && (config.cashfree.env === 'production') === (config.nodeEnv === 'production');

/** Whether new transfers may be sent. Following up sent ones only needs cashfreeUsable(). */
export const payoutsEnabled = () => config.cashfree.payoutsEnabled && cashfreeUsable();

/** Cashfree's 2FA for servers without a whitelisted IP: RSA-OAEP(SHA-1) of "clientId.unixSeconds". */
export function cashfreeSignature(clientId: string, publicKey: string, now = Date.now()): string {
  return publicEncrypt(
    { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    Buffer.from(`${clientId}.${Math.floor(now / 1000)}`)
  ).toString('base64');
}

function request() {
  const { clientId, clientSecret, publicKey, env } = config.cashfree;
  return {
    base: HOSTS[env],
    options: {
      headers: {
        'x-client-id': clientId,
        'x-client-secret': clientSecret,
        'x-api-version': '2024-01-01',
        ...(publicKey ? { 'x-cf-signature': cashfreeSignature(clientId, publicKey.replace(/\\n/g, '\n')) } : {}),
      },
      timeout: 20_000,
    },
  };
}

/** Only status, code and message are logged: the request carries keys and the customer's account. */
function describe(error: any): { status?: number; code: string; message: string } {
  return {
    status: error?.response?.status,
    code: String(error?.response?.data?.code || ''),
    message: String(error?.response?.data?.message || error?.message || 'Cashfree request failed').slice(0, 300),
  };
}

export async function createTransfer(input: TransferRequest): Promise<TransferResult> {
  let api: ReturnType<typeof request>;
  try {
    api = request();
  } catch (error: any) {
    // A bad public key fails here, before anything leaves the server.
    return { kind: 'REFUSED', code: 'auth_setup', message: `Cashfree signing failed: ${error.message}` };
  }
  const { base, options } = api;
  try {
    const { data } = await axios.post(
      `${base}/transfers`,
      {
        transfer_id: input.transferId,
        transfer_amount: input.amount,
        transfer_currency: 'INR',
        transfer_mode: input.mode,
        transfer_remarks: input.remarks,
        beneficiary_details: {
          beneficiary_name: input.name,
          beneficiary_instrument_details: input.vpa
            ? { vpa: input.vpa }
            : { bank_account_number: input.accountNumber, bank_ifsc: input.ifsc },
        },
        ...(config.cashfree.fundSourceId ? { fundsource_id: config.cashfree.fundSourceId } : {}),
      },
      options
    );
    return { kind: 'ACCEPTED', transfer: data || {} };
  } catch (error: any) {
    const { status, code, message } = describe(error);
    logger.warn('Cashfree transfer call failed', { transferId: input.transferId, status, code, message });
    // Validation, auth and "not enabled" answers mean the transfer was never created.
    // A complaint about the transfer_id may mean it already exists, so that one stays unknown.
    const alreadyThere = /transfer_id|duplicate|exist/i.test(code);
    if (status && [400, 401, 403, 404, 422].includes(status) && !alreadyThere) return { kind: 'REFUSED', code: code || String(status), message };
    return { kind: 'UNKNOWN', message };
  }
}

export async function getTransfer(transferId: string): Promise<TransferLookup> {
  try {
    const { base, options } = request();
    const { data } = await axios.get(`${base}/transfers`, { ...options, params: { transfer_id: transferId } });
    return { kind: 'FOUND', transfer: data || {} };
  } catch (error: any) {
    const { status, code, message } = describe(error);
    if (status === 404 && code === 'transfer_id_not_found') return { kind: 'NOT_FOUND' };
    logger.warn('Cashfree status check failed', { transferId, status, code, message });
    return { kind: 'UNKNOWN', message };
  }
}

/** Is this UPI ID real, and in whose name? Null when Cashfree gave no clear answer. */
export async function validateVpa(vpa: string, requestId: string): Promise<{ valid: boolean; name: string | null } | null> {
  try {
    const { base, options } = request();
    const { data } = await axios.post(`${base}/validatePayout`, { transfer_id: requestId, vpa }, { ...options, timeout: 8000 });
    const state = String(data?.account_status || '').toUpperCase();
    if (state === 'INVALID') return { valid: false, name: null };
    if (state !== 'VALID') return null;
    return { valid: true, name: String(data?.name_at_bank || '').replace(/\s+/g, ' ').trim().slice(0, 100) || null };
  } catch (error: any) {
    const { status, code, message } = describe(error);
    logger.warn('Cashfree UPI check failed', { status, code, message });
    return null;
  }
}

/** Webhook signature: base64(HMAC-SHA256(client secret, timestamp + raw body)). */
export function verifyWebhookSignature(rawBody: string, timestamp: string, signature: string): boolean {
  const secret = config.cashfree.clientSecret;
  if (!secret || !rawBody || !timestamp || !signature) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(timestamp + rawBody).digest('base64'));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
