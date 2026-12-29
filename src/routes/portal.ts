import { Router, Request, Response, NextFunction } from 'express';
import logger from '../utils/logger';
import { getPortalView, PortalError, previewUpiName, submitPickupResponse, submitRefundDetails } from '../modules/returns/return-portal';

/**
 * Public customer return portal API (no login). Access is the signed token in
 * the path.
 */
const router = Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

const handle =
  (fn: (req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response, _next: NextFunction): Promise<void> => {
    try {
      res.json(await fn(req));
    } catch (error: any) {
      if (error instanceof PortalError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      // Route pattern, not req.path: the path carries the customer's link token.
      logger.error('Return portal request failed', { route: req.route?.path, error: error.message });
      res.status(500).json({ error: 'Something went wrong. Please try again or reply to our WhatsApp message.' });
    }
  };

router.get('/returns/:token', handle((req) => getPortalView(req.params.token)));
router.post('/returns/:token/pickup', handle((req) => submitPickupResponse(req.params.token, req.body)));
router.post('/returns/:token/upi-name', handle((req) => previewUpiName(req.params.token, req.body)));
router.post('/returns/:token/refund-details', handle((req) => submitRefundDetails(req.params.token, req.body)));

export default router;
