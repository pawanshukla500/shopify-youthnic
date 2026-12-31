import { Router, Request, Response } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth.middleware';
import prisma from '../database/prisma';
import { cached } from '../database/data-cache';
import { dashboardPeriodKey } from '../modules/accounts/settlement-summary';
import { config } from '../config';
import logger from '../utils/logger';
import { FAULT_SIDES } from '../modules/tracking/delivery-failure';
import { loadLeakage, refreshVelocityReasons } from '../modules/tracking/leakage.service';

// GET /api/leakage?period=all|today|yesterday|7days|month (order date, as on Home).
// summary=true leaves out the parcel rows, which Home does not show.
const handle_get_leakage = async (req: Request, res: Response): Promise<void> => {
  try {
    const period = dashboardPeriodKey(req.query.period);
    const report = await cached(`leakage:${period}`, 30_000, () => loadLeakage(period));
    res.json(req.query.summary === 'true' ? { ...report, rows: [] } : report);
  } catch (error: any) {
    logger.error('Failed to build leakage report', { error: error.message });
    res.status(500).json({ error: 'Could not build the leakage report.' });
  }
};

// PATCH /api/leakage/:orderId { side: FaultSide | null } (null returns to the automatic reading).
const handle_patch_leakage = async (req: Request, res: Response): Promise<void> => {
  const orderId = Number(req.params.orderId);
  const side = req.body?.side;
  if (!Number.isInteger(orderId) || orderId <= 0 || (side !== null && !FAULT_SIDES.includes(side))) {
    res.status(400).json({ error: `Send side as one of ${FAULT_SIDES.join(', ')}, or null.` });
    return;
  }
  try {
    const result = await prisma.shipment.updateMany({ where: { orderId }, data: { faultSide: side } });
    if (!result.count) {
      res.status(404).json({ error: 'This order has no shipment.' });
      return;
    }
    logger.info('Delivery failure side set', { orderId, side, by: (req as AuthenticatedRequest).user?.email });
    res.json({ success: true });
  } catch (error: any) {
    logger.error('Failed to set delivery failure side', { orderId, error: error.message });
    res.status(500).json({ error: 'Could not save the side.' });
  }
};

// POST /api/leakage/refresh { period } — pull NDR/RTO reasons from Velocity onto the orders.
const handle_post_leakage_refresh = async (req: Request, res: Response): Promise<void> => {
  if (!config.velocity.apiToken) {
    res.status(400).json({ error: 'Velocity is not connected. Add its API token in Settings.' });
    return;
  }
  try {
    const result = await refreshVelocityReasons(String(req.body?.period || 'all'));
    if (result.failed) {
      res.status(502).json({ error: `Velocity did not answer. ${result.warnings[0] || ''}`.trim() });
      return;
    }
    res.json(result);
  } catch (error: any) {
    logger.error('Failed to refresh delivery failure reasons', { error: error.message });
    res.status(500).json({ error: 'Could not refresh reasons from Velocity.' });
  }
};

export function registerLeakageRoutes(router: Router): void {
  router.get('/leakage', handle_get_leakage);
  router.post('/leakage/refresh', handle_post_leakage_refresh);
  router.patch('/leakage/:orderId', handle_patch_leakage);
}
