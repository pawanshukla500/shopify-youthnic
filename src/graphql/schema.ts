/**
 * Youthnic OMS GraphQL Schema (Saleor-style typed API over existing Prisma models).
 *
 * Strictly authenticated at the Express mount (`/graphql` via `requireAuth`),
 * caps list queries at 100 items, and never exposes encrypted payout blobs.
 */
import { buildSchema, graphql } from 'graphql';
import prisma from '../database/prisma';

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

function periodCutoff(period?: string | null): Date | null {
  const now = Date.now();
  if (period === 'today') return new Date(now - 24 * 3600_000);
  if (period === '7days') return new Date(now - 7 * 86400_000);
  if (period === 'month') return new Date(now - 30 * 86400_000);
  return null;
}

export const rootResolvers = {
  async dashboardSummary({ period }: { period?: string }) {
    const cutoff = periodCutoff(period);
    const whereOrder = cutoff ? { shopifyCreatedAt: { gte: cutoff } } : {};
    const [
      totalOrders,
      pendingDispatch,
      inTransit,
      delivered,
      openReturns,
      openTickets,
      urgentTickets,
      revenueAgg,
      codOrders,
    ] = await Promise.all([
      prisma.order.count({ where: whereOrder }),
      prisma.order.count({ where: { ...whereOrder, status: { in: ['NEW', 'DISPATCH_PENDING'] } } }),
      prisma.order.count({ where: { ...whereOrder, status: { in: ['DISPATCHED', 'SHIPPED', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'] } } }),
      prisma.order.count({ where: { ...whereOrder, status: 'DELIVERED' } }),
      prisma.return.count({ where: { returnStatus: { notIn: ['REFUNDED', 'CANCELLED'] } } }),
      prisma.inboundEmail.count({ where: { status: 'OPEN' } }),
      prisma.inboundEmail.count({ where: { status: 'OPEN', urgency: 'URGENT' } }),
      prisma.order.aggregate({ where: whereOrder, _sum: { totalAmount: true } }),
      prisma.order.count({
        where: {
          ...whereOrder,
          OR: [
            { paymentMethod: { equals: 'COD', mode: 'insensitive' } },
            { paymentGateway: { contains: 'cash', mode: 'insensitive' } },
          ],
        },
      }),
    ]);

    return {
      totalOrders,
      pendingDispatch,
      inTransit,
      delivered,
      openReturns,
      openTickets,
      urgentTickets,
      totalRevenue: Number(revenueAgg._sum.totalAmount || 0),
      codOrders,
      prepaidOrders: Math.max(0, totalOrders - codOrders),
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
