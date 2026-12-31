import { PrismaClient } from '@prisma/client';
import { clearDataCache } from './data-cache';

const prisma = new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['query', 'info', 'warn', 'error'] : ['warn', 'error'],
});

const WRITES = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
// Log tables that no cached report reads; crons write them all day.
// TrackingLog is not one: the leakage report takes RTO reasons from it.
const LOG_ONLY = new Set(['SyncLog', 'Notification', 'InboundEmail']);

prisma.$use(async (params, next) => {
  const result = await next(params);
  if (WRITES.has(params.action) && !LOG_ONLY.has(params.model ?? '')) clearDataCache();
  return result;
});

// A transaction commits after its last query has returned, so clear once more when it settles.
const transaction = prisma.$transaction.bind(prisma) as (...args: any[]) => Promise<any>;
prisma.$transaction = ((...args: any[]) => transaction(...args).finally(clearDataCache)) as typeof prisma.$transaction;

export default prisma;
