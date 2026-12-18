import 'dotenv/config';
import orderService from '../src/modules/orders/order.service';
import prisma from '../src/database/prisma';

async function main() {
  const limit = Math.min(Math.max(parseInt(process.argv[2] || '500', 10) || 500, 1), 2000);
  const result = await orderService.backfillDispatchThisTags(limit, { reconcileShopify: true });
  console.log(JSON.stringify({ success: true, tag: '#DISPATCH_THIS', ...result }, null, 2));
}

main()
  .catch((err) => {
    console.error('Failed to backfill #DISPATCH_THIS tags:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
