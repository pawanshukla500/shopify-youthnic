import { Router } from 'express';
import { registerDashboardRoutes, invalidateDashboardStatsCache } from './api-dashboard';
import { registerOrdersCoreRoutes } from './api-orders-core';
import { registerOrdersFulfillmentRoutes } from './api-orders-fulfillment';
import { registerReturnsPaymentsRoutes } from './api-returns-payments';
import { registerDelhiveryRoutes } from './api-delhivery';
import { registerSettingsRoutes } from './api-settings';
import { registerProductsCommsRoutes } from './api-products-comms';
import { registerSupportWebhooksRoutes } from './api-support-webhooks';
import { registerLeakageRoutes } from './api-leakage';
import { databaseId } from './request-guards';

const router = Router();

export { invalidateDashboardStatsCache };

router.param('id', databaseId);

registerDashboardRoutes(router);
registerOrdersCoreRoutes(router);
registerOrdersFulfillmentRoutes(router);
registerReturnsPaymentsRoutes(router);
registerDelhiveryRoutes(router);
registerSettingsRoutes(router);
registerProductsCommsRoutes(router);
registerSupportWebhooksRoutes(router);
registerLeakageRoutes(router);

export default router;
