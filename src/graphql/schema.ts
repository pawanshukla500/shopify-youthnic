/**
 * Youthnic OMS GraphQL Schema (Saleor-style typed API over existing Prisma models).
 *
 * Strictly authenticated at the Express mount (`/graphql` via `requireAuth`),
 * caps list queries at 100 items, and never exposes encrypted payout blobs.
 */
import { buildSchema, graphql } from 'graphql';
import prisma from '../database/prisma';
import { dashboardPeriodRange } from '../modules/accounts/settlement-summary';
import { isRealSaleOrder } from '../modules/accounts/accounts-helpers';
import { classifyOrderTab, isPrepaidOrder } from '../modules/orders/order-tabs';

export const youthnicSchema = buildSchema(`
  type OrderItemGql {
    id: Int!
    sku: String
    title: String!
    variantTitle: String
    imageUrl: String
    quantity: Int!
    price: Float!
  }

  type ShipmentGql {
    waybillNumber: String
    courier: String
    status: String
    trackingStatus: String
    trackingLocation: String
  }

  type RefundDetailsMaskedGql {
    method: String!
    masked: String!
    updatedAt: String!
  }

  type ReturnGql {
    id: Int!
    returnStatus: String!
    refundStatus: String!
    isExchange: Boolean!
    returnWaybillNumber: String
    carrier: String
    refundAmount: Float
    refundRrn: String
    refundArn: String
    refundDetails: RefundDetailsMaskedGql
  }

  type OrderGql {
    id: Int!
    shopifyOrderId: String!
    shopifyOrderName: String!
    shopifyOrderNumber: Int!
    customerName: String!
    customerEmail: String
    customerPhone: String!
    customerAddress: String!
    customerCity: String!
    customerState: String!
    customerPincode: String!
    totalAmount: Float!
    totalShipping: Float
    totalDiscounts: Float
    totalTax: Float
    currency: String!
    paymentMethod: String
    financialStatus: String
    fulfillmentStatus: String
    status: String!
    tags: String
    hasUrgentSupport: Boolean!
    supportFlag: String
    refundRrn: String
    refundArn: String
    createdAt: String!
    items: [OrderItemGql!]!
    shipment: ShipmentGql
    returns: [ReturnGql!]!
  }

  type SupportTicketGql {
    id: Int!
    orderId: Int
    shopifyOrderName: String
    fromEmail: String!
    fromName: String
    subject: String!
    category: String!
    urgency: String!
    sentiment: String!
    status: String!
    createdAt: String!
  }

  type DashboardSummaryGql {
    totalOrders: Int!
    pendingDispatch: Int!
    inTransit: Int!
    delivered: Int!
    openReturns: Int!
    openTickets: Int!
    urgentTickets: Int!
    totalRevenue: Float!
    codOrders: Int!
    prepaidOrders: Int!
  }

  type Query {
    dashboardSummary(period: String): DashboardSummaryGql!
    orders(search: String, status: String, first: Int, skip: Int): [OrderGql!]!
    order(id: Int!): OrderGql
    supportTickets(status: String, first: Int): [SupportTicketGql!]!
  }

  type Mutation {
    flagOrder(id: Int!, hasUrgentSupport: Boolean!, supportFlag: String): OrderGql
  }
`);

const clamp = (val: number | undefined | null, min: number, max: number, fallback: number) => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

function mapOrder(o: any) {
  if (!o) return null;
  return {
    ...o,
    createdAt: o.createdAt instanceof Date ? o.createdAt.toISOString() : String(o.createdAt || ''),
    items: Array.isArray(o.items) ? o.items : [],
    shipment: o.shipment || null,
    returns: Array.isArray(o.returns)
      ? o.returns.map((r: any) => ({
          ...r,
          refundDetails:
            r.refundDetails && !r.refundDetails.purgedAt
              ? {
                  method: r.refundDetails.method,
                  masked: r.refundDetails.masked,
                  updatedAt:
                    r.refundDetails.updatedAt instanceof Date
                      ? r.refundDetails.updatedAt.toISOString()
                      : String(r.refundDetails.updatedAt || ''),
                }
              : null,
        }))
      : [],
  };
}

const orderInclude = {
  items: true,
  shipment: true,
  returns: {
    orderBy: { createdAt: 'desc' as const },
    include: {
      refundDetails: {
        select: { method: true, masked: true, updatedAt: true, purgedAt: true },
      },
    },
  },
};

export const rootResolvers = {
  async dashboardSummary({ period }: { period?: string }) {
    const range = dashboardPeriodRange(period || 'all');
    const whereOrder = range.gte || range.lt ? { shopifyCreatedAt: range } : {};
    const [allOrders, openReturns, openTickets, urgentTickets] = await Promise.all([
      prisma.order.findMany({
        where: whereOrder,
        select: {
          status: true,
          shopifyOrderId: true,
          shopifyOrderName: true,
          totalAmount: true,
          paymentMethod: true,
          paymentGateway: true,
          financialStatus: true,
          paymentVerified: true,
          paymentVerificationSource: true,
          tags: true,
          deliveredAt: true,
          paymentReceivedAt: true,
          paymentReceivedUtr: true,
          shipment: {
            select: {
              status: true,
              waybillNumber: true,
              trackingStatus: true,
              trackingUpdatedAt: true,
              courier: true,
              codRemitted: true,
            },
          },
          returns: { select: { returnStatus: true, isExchange: true } },
        },
      }),
      prisma.return.count({
        where: {
          isExchange: false,
          returnStatus: { notIn: ['REFUNDED', 'CANCELLED'] },
          ...(range.gte || range.lt ? { order: whereOrder } : {}),
        },
      }),
      prisma.inboundEmail.count({ where: { status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { status: 'OPEN', urgency: 'URGENT' } }),
    ]);

    const saleOrders = allOrders.filter((o) => isRealSaleOrder(o));
    let pendingDispatch = 0;
    let inTransit = 0;
    let delivered = 0;
    let codOrders = 0;
    let prepaidOrders = 0;
    let totalRevenue = 0;

    for (const o of saleOrders) {
      totalRevenue += Number(o.totalAmount || 0);
      if (isPrepaidOrder(o)) prepaidOrders += 1;
      else codOrders += 1;
      const tab = classifyOrderTab(o);
      if (tab === 'new' || tab === 'dispatch' || tab === 'ready') pendingDispatch += 1;
      else if (tab === 'transit') inTransit += 1;
      else if (tab === 'delivered' || tab === 'closed') delivered += 1;
    }

    return {
      totalOrders: saleOrders.length,
      pendingDispatch,
      inTransit,
      delivered,
      openReturns,
      openTickets,
      urgentTickets,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      codOrders,
      prepaidOrders,
    };
  },

  async orders({
    search,
    status,
    first,
    skip,
  }: {
    search?: string;
    status?: string;
    first?: number;
    skip?: number;
  }) {
    const where: any = {};
    if (status && status !== 'ALL') {
      where.status = status;
    }
    if (search && search.trim()) {
      const q = search.trim();
      where.OR = [
        { shopifyOrderName: { contains: q, mode: 'insensitive' } },
        { customerName: { contains: q, mode: 'insensitive' } },
        { customerEmail: { contains: q, mode: 'insensitive' } },
        { customerPhone: { contains: q } },
      ];
    }
    const rows = await prisma.order.findMany({
      where,
      take: clamp(first, 1, 100, 25),
      skip: clamp(skip, 0, 10_000, 0),
      orderBy: { shopifyCreatedAt: 'desc' },
      include: orderInclude,
    });
    return rows.map(mapOrder);
  },

  async order({ id }: { id: number }) {
    const row = await prisma.order.findUnique({ where: { id }, include: orderInclude });
    return mapOrder(row);
  },

  async supportTickets({ status, first }: { status?: string; first?: number }) {
    const where: any = status && status !== 'ALL' ? { status } : {};
    const rows = await prisma.inboundEmail.findMany({
      where,
      take: clamp(first, 1, 100, 25),
      orderBy: { createdAt: 'desc' },
    });
    return rows.map((t: any) => ({
      ...t,
      createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : String(t.createdAt || ''),
    }));
  },

  async flagOrder({
    id,
    hasUrgentSupport,
    supportFlag,
  }: {
    id: number;
    hasUrgentSupport: boolean;
    supportFlag?: string | null;
  }) {
    const updated = await prisma.order.update({
      where: { id },
      data: {
        hasUrgentSupport,
        supportFlag: hasUrgentSupport ? (supportFlag || 'URGENT_FLAGGED') : null,
      },
      include: orderInclude,
    });
    return mapOrder(updated);
  },
};

export async function executeGraphql(params: {
  query: string;
  variables?: Record<string, any>;
  operationName?: string;
}) {
  return graphql({
    schema: youthnicSchema,
    source: params.query,
    rootValue: rootResolvers,
    variableValues: params.variables,
    operationName: params.operationName,
  });
}
