import prisma from '../../database/prisma';
import firebaseService from '../firebase/firebase.service';
import logger from '../../utils/logger';

import {
  REFUND_MODES,
  recordAccountTrailEvent,
  type AccountTrailActor,
  type AccountTrailEventInput,
  type RefundMode,
} from './account-trail.writer';

export {
  REFUND_MODES,
  recordAccountTrailEvent,
  type AccountTrailActor,
  type AccountTrailEventInput,
  type RefundMode,
};

export interface ManualRefundInput {
  orderId: number;
  returnId?: number;
  amount: number;
  refundMode: RefundMode;
  accountUsed: string;
  externalReference?: string;
  note?: string;
  actor: AccountTrailActor;
  evidence?: {
    fileName: string;
    contentType: string;
    contentBase64: string;
  };
  /** Set when a Cashfree payout books itself: that transfer must not block its own record. */
  payout?: { transferId: string };
}

export type AccountTrailEvidenceInput = NonNullable<ManualRefundInput['evidence']>;

const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;
export const ALLOWED_EVIDENCE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
} as const;

/**
 * Recreate REFUND_AUTOMATIC trail events for refunds Shopify accepted but
 * whose original trail write was lost. Runs inside the hourly retry cron, so
 * a PROCESSED return can never permanently lack its audit entry. The refund
 * dedupe key keeps this idempotent: an event created between the check and
 * the write is adopted instead of duplicated.
 */
export async function backfillMissingRefundTrailEvents(limit = 50): Promise<number> {
  const processed = await prisma.return.findMany({
    where: { refundStatus: 'PROCESSED', shopifyRefundId: { not: null } },
    select: { id: true, orderId: true, refundAmount: true, shopifyRefundId: true },
    orderBy: { id: 'asc' },
    take: Math.max(1, Math.min(limit, 200)),
  });

  let created = 0;
  for (const ret of processed) {
    const refundId = ret.shopifyRefundId as string | null;
    if (!refundId) continue;
    try {
      const existing = await prisma.accountTrailEvent.findFirst({
        where: { orderId: ret.orderId, eventType: 'REFUND_AUTOMATIC', externalReference: refundId },
      });
      if (existing) continue;
      await recordAccountTrailEvent({
        orderId: ret.orderId,
        returnId: ret.id,
        eventType: 'REFUND_AUTOMATIC',
        actorType: 'SYSTEM',
        actor: { name: 'OMS automation', role: 'SYSTEM' },
        source: 'RETURN_QC_BACKFILL',
        status: 'COMPLETED',
        amount: ret.refundAmount ?? 0,
        currency: 'INR',
        refundMode: 'ORIGINAL_PAYMENT_METHOD',
        accountUsed: 'Shopify original payment method',
        externalReference: refundId,
        note: 'Backfilled: the refund succeeded on Shopify but the original trail write was lost.',
        metadata: { backfilled: true },
      });
      created++;
    } catch (itemError: any) {
      // One bad row queues its own backfill record inside
      // recordAccountTrailEvent; the rest of the batch still runs.
      logger.error('Refund trail backfill failed for return', {
        returnId: ret.id,
        orderId: ret.orderId,
        error: itemError.message,
      });
    }
  }
  return created;
}

export function decodeEvidence(evidence: AccountTrailEvidenceInput, label = 'Refund proof'): {
  buffer: Buffer;
  extension: string;
  fileName: string;
} {
  const extension = ALLOWED_EVIDENCE_TYPES[evidence.contentType as keyof typeof ALLOWED_EVIDENCE_TYPES];
  if (!extension) throw new Error(label + ' must be a PNG, JPEG, WebP image, or PDF document.');
  // Bound check base64 length first to prevent ReDoS stack overflow
  const maxBase64Chars = Math.ceil((MAX_EVIDENCE_BYTES * 4) / 3) + 8;
  if (!evidence.contentBase64 || evidence.contentBase64.length > maxBase64Chars) {
    throw new Error(label + ' must be smaller than 5 MB.');
  }
  if (evidence.contentBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(evidence.contentBase64)) {
    throw new Error(label + ' is not valid base64 data.');
  }

  const buffer = Buffer.from(evidence.contentBase64, 'base64');
  if (!buffer.length || buffer.length > MAX_EVIDENCE_BYTES) {
    throw new Error(label + ' must be smaller than 5 MB.');
  }

  const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isWebp = buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  const isPdf = buffer.length >= 5 && buffer.subarray(0, 5).equals(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d])); // %PDF-
  if (
    (evidence.contentType === 'image/png' && !isPng) ||
    (evidence.contentType === 'image/jpeg' && !isJpeg) ||
    (evidence.contentType === 'image/webp' && !isWebp) ||
    (evidence.contentType === 'application/pdf' && !isPdf)
  ) {
    throw new Error(label + ' content does not match its file type.');
  }

  const fileName = evidence.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || `refund-proof.${extension}`;
  return { buffer, extension, fileName };
}

export async function presentAccountTrailEvent(event: any) {
  const { evidenceStoragePath, ...publicEvent } = event;
  let evidenceUrl: string | null = null;
  if (evidenceStoragePath) {
    try {
      evidenceUrl = await firebaseService.createPrivateDownloadUrl(evidenceStoragePath);
    } catch (error: any) {
      logger.warn('Could not create short-lived refund evidence link', {
        orderId: event.orderId,
        eventId: event.id,
        error: error.message,
      });
    }
  }
  return { ...publicEvent, evidenceUrl };
}

export async function getOrderAccountTrail(orderId: number) {
  const events = await prisma.accountTrailEvent.findMany({
    where: { orderId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  return Promise.all(events.map(presentAccountTrailEvent));
}
