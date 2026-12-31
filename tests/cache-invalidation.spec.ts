import { describe, it, expect, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ middleware: null as any }));

vi.mock('@prisma/client', () => ({
  PrismaClient: class {
    $use(middleware: unknown) { hooks.middleware = middleware; }
    $transaction(work: () => Promise<unknown>) { return work(); }
  },
}));

import prisma from '../src/database/prisma';
import { cached } from '../src/database/data-cache';

const query = (model: string, action: string) => hooks.middleware({ model, action }, async () => null);

describe('cached reports follow database writes', () => {
  it('drops them after a write or a transaction, not after a read or a log row', async () => {
    const build = vi.fn(async () => 'report');
    const read = () => cached('report', 60_000, build);
    await read();

    await query('Order', 'findMany');
    await query('SyncLog', 'create');
    await read();
    expect(build).toHaveBeenCalledTimes(1);

    for (const [model, action] of [['Order', 'update'], ['TrackingLog', 'createMany']]) {
      await query(model, action);
      await read();
    }
    expect(build).toHaveBeenCalledTimes(3);

    await (prisma as any).$transaction(async () => null);
    await read();
    expect(build).toHaveBeenCalledTimes(4);
  });
});
