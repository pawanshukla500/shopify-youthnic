import { config } from '../src/config';
import client from '../src/modules/omsguru/omsguru.client';
import { maskAwb, normalizeOrderName } from '../src/modules/omsguru/omsguru.types';

/** Read endpoints only: no database writes, packing, fulfillment or carrier bookings. */
export async function checkOmsGuruAccess(orderName: string): Promise<boolean> {
  const orderId = normalizeOrderName(orderName);
  if (!/^[A-Z0-9-]+$/.test(orderId)) {
    throw new Error('Usage: npm run omsguru:check -- <Shopify order name>');
  }
  if (!client.isConfigured()) throw new Error('OMSGURU_TOKEN / OMSGURU_CID are required');

  let passed = true;
  let channelId: string | undefined;
  const check = async (name: string, fn: () => Promise<unknown>) => {
    try {
      console.log(JSON.stringify({ check: name, ok: true, result: await fn() }));
    } catch (error: any) {
      passed = false;
      // Never print Axios errors: they contain authorization headers and order data.
      console.log(JSON.stringify({
        check: name,
        ok: false,
        httpStatus: error?.response?.status,
        vendorError: typeof error?.omsGuruError === 'number' ? error.omsGuruError : undefined,
      }));
    }
  };

  await check('Shopify channel', async () => {
    const channels = await client.listChannels();
    const matches = channels.filter((c) =>
      /shopify/i.test(c.channel_name || c.name) && /vb\s*export/i.test(c.company_name || c.name)
    );
    if (matches.length !== 1 || (config.omsguru.channelId && matches[0].id !== config.omsguru.channelId)) {
      throw new Error('Expected one matching Shopify channel');
    }
    channelId = matches[0].id;
    return { id: matches[0].id, name: matches[0].name };
  });
  await check('Warehouse', async () => {
    const warehouses = await client.listWarehouses();
    const match = warehouses.find((w) =>
      w.name.trim().toLowerCase() === config.omsguru.warehouseName.trim().toLowerCase() &&
      (!config.omsguru.warehouseId || w.id === config.omsguru.warehouseId)
    );
    if (!match) throw new Error('Configured warehouse not found');
    return { id: match.id, name: match.name };
  });
  await check('Order lookup', async () => {
    const order = await client.orderDetails({ orderId });
    if (!order?.order_items?.length ||
        order.order_items.some((i) => normalizeOrderName(i.channel_order_id) !== orderId)) {
      throw new Error('Order identity not confirmed');
    }
    return {
      order: orderId,
      channel: order.channel,
      warehouse: order.warehouse,
      statuses: order.order_items.map((i) => i.status_id ?? i.status ?? 'unknown'),
      awbMasked: maskAwb(order.shipment_tracker),
      stageSynchronization: 'NOT_VERIFIED_BY_READ_ACCESS',
    };
  });
  await check('Packing evidence', async () => {
    if (!channelId) throw new Error('Shopify channel was not verified');
    return { count: (await client.packLogs(undefined, undefined, channelId)).length, windowDays: 7, channelId, firstPageOnly: true };
  });
  return passed;
}

if (require.main === module) {
  checkOmsGuruAccess(process.argv[2] || '')
    .then((passed) => { process.exitCode = passed ? 0 : 1; })
    .catch(() => {
      console.error('OMS Guru check failed. Supply an order name and configure the required environment variables.');
      process.exitCode = 1;
    });
}
