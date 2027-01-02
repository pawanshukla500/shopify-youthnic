// One-off, idempotent: an exchange replacement whose UTR reads "<utr> (via #SOURCE)" has the
// bank receipt on the source order but no paymentReceivedAt, so Remittances lists it as unpaid.
// Copies the source order's receipt date onto it. Usage: node - <orderName> < this-file  (env: DATABASE_URL)
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const name = process.argv[2] || process.env.ORDER_NAME;

(async () => {
  if (!/^#?\w+$/.test(name || '')) throw new Error('order name required');
  const order = await prisma.order.findFirst({ where: { shopifyOrderName: name.startsWith('#') ? name : `#${name}` } });
  if (!order) throw new Error(`order ${name} not found`);
  if (order.paymentReceivedAt) return console.log('already has paymentReceivedAt, nothing to do');
  const via = /\(via (#\w+)\)/.exec(order.paymentReceivedUtr || '');
  if (!via) throw new Error('UTR has no "(via #order)" reference, refusing to guess');
  const src = await prisma.order.findFirst({ where: { shopifyOrderName: via[1] } });
  if (!src || !src.paymentReceivedAt) throw new Error(`source ${via[1]} has no recorded receipt`);
  const tags = String(order.tags || '');
  await prisma.order.update({
    where: { id: order.id },
    data: { paymentReceivedAt: src.paymentReceivedAt, tags: tags.includes('Payment_Received') ? tags : `${tags}, Payment_Received`.replace(/^, /, '') },
  });
  console.log(`updated ${order.shopifyOrderName}: paymentReceivedAt=${src.paymentReceivedAt.toISOString()} (from ${via[1]})`);
})().catch((e) => { console.error(e.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
