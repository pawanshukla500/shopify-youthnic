import { Prisma, SyncType } from '@prisma/client';
import prisma from '../../database/prisma';
import logger from '../../utils/logger';

export const REFUND_MODES = ['ORIGINAL_PAYMENT_METHOD', 'UPI', 'BANK_TRANSFER', 'CASH', 'OTHER'] as const;
export type RefundMode = (typeof REFUND_MODES)[number];

export interface AccountTrailActor {
  uid?: string | null;
  email?: string | null;
  name?: string | null;
  role?: string | null;
}

export interface AccountTrailEventInput {
  orderId: number;
  returnId?: number | null;
  eventType: string;
  actorType: 'USER' | 'SYSTEM' | 'EXTERNAL';
  actor?: AccountTrailActor | null;
  source?: string | null;
  status?: string | null;
  amount?: number | null;
  currency?: string | null;
  refundMode?: RefundMode | null;
  accountUsed?: string | null;
  externalReference?: string | null;
  note?: string | null;
  metadata?: Prisma.InputJsonValue | null;
  evidenceStoragePath?: string | null;
  evidenceFileName?: string | null;
  evidenceContentType?: string | null;
}

function actorSnapshot(actor: AccountTrailActor | null | undefined) {
  return {
    actorUid: actor?.uid || null,
    actorEmail: actor?.email || null,
    actorName: actor?.name || null,
    actorRole: actor?.role || null,
  };
}

/**
 * A failed trail write must never be silent: the money move already happened,
 * so queue a reconstructible backfill record. The hourly refund cron replays
 * these via backfillMissingRefundTrailEvents; the rest are visible in the
 * support queue instead of vanishing into a log line.
 */
async function queueTrailBackfill(input: AccountTrailEventInput, error: any) {
  // Typed (no cast): tsc rejects any syncType the database enum will not
  // accept, so a bad value can never again fail silently at runtime.
  try {
    await prisma.syncLog.create({
      data: {
        orderId: input.orderId,
        syncType: SyncType.ACCOUNT_TRAIL_BACKFILL,
        status: 'FAILED',
        message:
          `Account-trail ${input.eventType} for order ${input.orderId}` +
          `${input.returnId ? ` return ${input.returnId}` : ''} was not written and needs backfill` +
          `${input.externalReference ? ` (ref ${input.externalReference})` : ''}.`,
        errorMessage: String(error?.message || error).slice(0, 1000),
      },
    });
  } catch (logError: any) {
    // Backfill logging must never break the money path.
    logger.warn('Failed to queue account-trail backfill log', { orderId: input.orderId, error: logError?.message });
  }
}

export async function recordAccountTrailEvent(
  input: AccountTrailEventInput,
  client: Pick<Prisma.TransactionClient, 'accountTrailEvent'> = prisma
) {
  const data = {
    orderId: input.orderId,
    returnId: input.returnId ?? null,
    eventType: input.eventType,
    actorType: input.actorType,
    ...actorSnapshot(input.actor),
    source: input.source ?? null,
    status: input.status ?? null,
    amount: input.amount ?? null,
    currency: input.currency ?? 'INR',
    refundMode: input.refundMode ?? null,
    accountUsed: input.accountUsed ?? null,
    externalReference: input.externalReference ?? null,
    note: input.note ?? null,
    evidenceStoragePath: input.evidenceStoragePath ?? null,
    evidenceFileName: input.evidenceFileName ?? null,
    evidenceContentType: input.evidenceContentType ?? null,
    metadata: input.metadata ?? undefined,
  };
  try {
    return await client.accountTrailEvent.create({ data });
  } catch (error: any) {
    if (client !== prisma) throw error; // The caller's transaction rolls back both bookkeeping and audit.
    if (error?.code === 'P2002' && input.externalReference) {
      const existing = await client.accountTrailEvent.findFirst({
        where: {
          orderId: input.orderId,
          eventType: input.eventType,
          externalReference: input.externalReference,
        },
      });
      if (existing) return existing;
    }
    await queueTrailBackfill(input, error);
    throw error;
  }
}
