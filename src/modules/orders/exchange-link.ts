/**
 * Link a replacement parcel that was booked outside the exchange flow (a plain
 * `#26YOU…` order instead of `…-EX-FWD`) to the order it replaces, so it stops
 * counting as a sale waiting for COD money.
 */
import prisma from '../../database/prisma';
import logger from '../../utils/logger';
import shopifyService from '../shopify/shopify.service';
import { isExchangeReplacement } from '../accounts/accounts-helpers';
import { recordAccountTrailEvent, type AccountTrailActor } from '../accounts/account-trail.writer';

const phone10 = (value?: string | null) => String(value || '').replace(/\D/g, '').slice(-10);
const bare = (name?: string | null) => String(name || '').replace(/^#+/, '').trim();

interface LinkOrder {
  id: number;
  status: string;
  shopifyOrderId: string;
  shopifyOrderName: string;
  shopifyCreatedAt: Date;
  paymentMethod?: string | null;
  financialStatus?: string | null;
  totalAmount: number;
  tags?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  paymentReceivedAt?: Date | null;
  shipment?: { codCollected?: boolean | null; codRemitted?: boolean | null; codAmount?: number | null } | null;
}

/** Why `order` cannot be recorded as the replacement for `parent`, or null. Pure. */
export function exchangeLinkBlocker(order: LinkOrder, parent: LinkOrder): string | null {
  if (order.id === parent.id) return 'An order cannot replace itself.';
  if (isExchangeReplacement(order)) return `${order.shopifyOrderName} is already an exchange replacement.`;
  if (['CANCELLED', 'REFUNDED'].includes(order.status)) return `${order.shopifyOrderName} is ${order.status.toLowerCase()}.`;
  const collected = order.shipment?.codRemitted || (order.shipment?.codCollected && (order.shipment.codAmount || 0) > 0);
  if (order.paymentReceivedAt || collected) {
    return `Money was already collected on ${order.shopifyOrderName}, so it is a sale, not a free replacement.`;
  }
  if (order.paymentMethod !== 'COD' && order.financialStatus === 'paid' && order.totalAmount > 0) {
    return `${order.shopifyOrderName} was paid online, so it is a sale, not a free replacement.`;
  }
  const samePhone = phone10(order.customerPhone).length === 10 && phone10(order.customerPhone) === phone10(parent.customerPhone);
  const email = (order.customerEmail || '').trim().toLowerCase();
  if (!samePhone && !(email && email === (parent.customerEmail || '').trim().toLowerCase())) {
    return `${parent.shopifyOrderName} belongs to a different customer.`;
  }
  if (parent.shopifyCreatedAt >= order.shopifyCreatedAt) return 'The original order must be older than its replacement.';
  return null;
}

const include = { shipment: true, returns: { orderBy: { createdAt: 'desc' as const } } };

/** Earlier orders of the same customer that had something come back: the likely originals. */
export async function findExchangeCandidates(orderId: number) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw new Error('Order not found.');
  const phone = phone10(order.customerPhone);
  if (phone.length !== 10) return [];
  const earlier = await prisma.order.findMany({
    where: {
      id: { not: order.id },
      customerPhone: { endsWith: phone },
      shopifyCreatedAt: { lt: order.shopifyCreatedAt },
    },
    include,
    orderBy: { shopifyCreatedAt: 'desc' },
    take: 20,
  });
  return earlier
    .filter((o) => o.returns.some((r) => r.returnStatus !== 'CANCELLED') || /^(RETURN|EXCHANGE|RTO)/.test(o.status))
    .slice(0, 5)
    .map((o) => ({ id: o.id, orderName: o.shopifyOrderName, status: o.status, createdAt: o.shopifyCreatedAt }));
}

export async function linkExchangeReplacement(orderId: number, parentOrderName: string, actor?: AccountTrailActor | null) {
  const parentBare = bare(parentOrderName);
  if (!parentBare) throw new Error('Enter the original order number.');
  const [order, parent] = await Promise.all([
    prisma.order.findUnique({ where: { id: orderId }, include }),
    prisma.order.findFirst({
      where: { shopifyOrderName: { in: [parentBare, `#${parentBare}`], mode: 'insensitive' } },
      include,
    }),
  ]);
  if (!order) throw new Error('Order not found.');
  if (!parent) throw new Error(`Order #${parentBare} was not found.`);
  const blocker = exchangeLinkBlocker(order, parent);
  if (blocker) throw new Error(blocker);

  const newTags = ['EXCHANGE_FORWARD', `Parent:${bare(parent.shopifyOrderName)}`];
  // Shopify first: the next sync overwrites our tags with Shopify's, which would undo a local-only link.
  const tagged = await shopifyService.addOrderTags(order.shopifyOrderId, newTags);
  if (!tagged.success) throw new Error('Shopify did not accept the exchange tags, so nothing was changed. Try again.');

  const tags = Array.from(new Set([...(order.tags || '').split(',').map((t) => t.trim()).filter(Boolean), ...newTags]));
  await prisma.order.update({
    where: { id: order.id },
    data: {
      tags: tags.join(', '),
      paymentMethod: 'EXCHANGE',
      paymentGateway: 'exchange_replacement',
      paymentVerified: true,
      paymentVerificationSource: 'exchange_zero_order',
    },
  });

  // Treat the original's open return as this exchange, so it is not refunded as well.
  // It is never left PENDING, otherwise the exchange job would book a second replacement.
  const openReturn = parent.returns.find((r) => r.returnStatus !== 'CANCELLED' && r.refundStatus !== 'PROCESSED');
  if (openReturn && (!openReturn.isExchange || openReturn.exchangeForwardStatus === 'PENDING')) {
    await prisma.return.update({
      where: { id: openReturn.id },
      data: {
        isExchange: true,
        exchangeForwardStatus: order.status === 'DELIVERED' ? 'DELIVERED' : order.shipment?.waybillNumber ? 'IN_TRANSIT' : 'READY_FOR_DISPATCH',
        exchangeForwardAwb: order.shipment?.waybillNumber || null,
      },
    });
  }
  const alreadyRefunded = parent.returns.some((r) => r.refundStatus === 'PROCESSED');

  await recordAccountTrailEvent({
    orderId: order.id,
    eventType: 'EXCHANGE_LINKED',
    actorType: 'USER',
    actor,
    source: 'OMS_UI',
    status: 'COMPLETED',
    note: `Recorded as the exchange replacement for ${parent.shopifyOrderName}. No money is due on this order.`,
    externalReference: parent.shopifyOrderName,
  }).catch((err: any) => logger.warn('Exchange link was not written to the account trail', { orderId, error: err?.message }));

  return {
    orderName: order.shopifyOrderName,
    parentOrderName: parent.shopifyOrderName,
    warning: alreadyRefunded ? `${parent.shopifyOrderName} already has a refund. Check the customer did not get both.` : null,
  };
}
