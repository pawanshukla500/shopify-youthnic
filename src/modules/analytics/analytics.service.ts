import prisma from '../../database/prisma';
import { omitHeavy } from '../../database/report-columns';
import logger from '../../utils/logger';
import { isVelocityCourier } from '../../utils/courier';
import { resendService } from '../email/resend.service';
import {
  IST_OFFSET_MS,
  isDuplicateDraft,
  isExchangeReplacement,
  isRealSaleOrder,
  monthLabel,
  monthOf,
} from '../accounts/accounts-helpers';
import { istDateRange } from '../accounts/settlement-summary';
import { isPrepaidOrder } from '../orders/order-tabs';
import {
  classifyAnalyticsOutcome,
  orderUnitQty,
  hasBankReceiptEvidence,
  orderPaymentReceipt,
  actualForwardShippingCost,
  actualRtoShippingCost,
  actualReturnShippingCost,
  normalizeIndianState,
  normalizeCustomerPhone,
  type AnalyticsOrderOutcome,
} from './order-metrics';

export { classifyAnalyticsOutcome, type AnalyticsOrderOutcome };

export interface AnalyticsReportOptions {
  startDate?: string;
  endDate?: string;
  dateBasis?: 'order' | 'delivery';
  includeEmptyMonths?: boolean;
  accountsSearch?: string;
  accountsSegment?: string;
  accountsPage?: number;
  accountsLimit?: number;
  accountsAll?: boolean;
}

export interface DistributeReportOptions {
  recipientEmail: string;
  recipientName?: string;
  reportType: 'EXECUTIVE_PL_DIGEST' | 'CUSTOMER_ACCOUNTS_DIGEST' | 'TERRITORY_LOGISTICS_DIGEST';
  scope?: string;
  notes?: string;
  senderEmail?: string;
}

const round2 = (v: number) => Math.round(v * 100) / 100;
const round1 = (v: number) => Math.round(v * 10) / 10;

function escapeHtml(raw: string): string {
  return String(raw || '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c] || c));
}

function nextMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(y, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function prevMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function istDayOfMonth(d: Date): number {
  return new Date(d.getTime() + IST_OFFSET_MS).getUTCDate();
}

function parseFilterBounds(startDate?: string, endDate?: string): { start?: Date; end?: Date } {
  if (!startDate && !endDate) return {};
  if (startDate && endDate) return istDateRange(startDate, endDate);
  if (startDate) return { start: istDateRange(startDate, startDate).start };
  return { end: istDateRange(endDate!, endDate!).end };
}

export class AnalyticsService {
  /**
   * Generates complete executive analytics report across all tabs:
   * - Monthly Financial P&L (IST, order or delivery basis, zero-fill option, fair MTD MoM)
   * - Courier Logistics (manifested shipments only, actual freight)
   * - Geographic Volume (normalized states, volume-ranked top cities, RTO/Cancel/Return/Qty)
   * - Customer Accounts LTV & RFM (phone normalization, 6 segments, server-side search/filter/pagination)
   * - Report Distribution audit metadata (honest NOT_SCHEDULED status — no daily/weekly crons)
   */
  async computeComprehensiveAnalyticsReport(options: AnalyticsReportOptions = {}, now: Date = new Date()) {
    const dateBasis: 'order' | 'delivery' = options.dateBasis === 'delivery' ? 'delivery' : 'order';
    const includeEmptyMonths = Boolean(options.includeEmptyMonths);
    const bounds = parseFilterBounds(options.startDate, options.endDate);

    const prismaWhere: any = {};
    if (bounds.start || bounds.end) {
      const rangeFilter: any = {};
      if (bounds.start) rangeFilter.gte = bounds.start;
      if (bounds.end) rangeFilter.lt = bounds.end;
      if (dateBasis === 'order') {
        prismaWhere.shopifyCreatedAt = rangeFilter;
      }
      // For delivery basis, also load orders whose deliveredAt OR fallback createdAt falls in range
      // by applying exact basis-date filtering in memory below so late deliveries are never missed.
    }

    const allOrdersFetched = await prisma.order.findMany({
      ...(Object.keys(prismaWhere).length ? { where: prismaWhere } : {}),
      omit: omitHeavy.order,
      include: { items: true, shipment: { omit: omitHeavy.shipment }, returns: { omit: omitHeavy.return } },
      orderBy: { shopifyCreatedAt: 'asc' },
    });

    const basisDateOf = (o: (typeof allOrdersFetched)[number]): Date => {
      if (dateBasis === 'delivery' && o.deliveredAt) return new Date(o.deliveredAt);
      return new Date(o.shopifyCreatedAt || o.createdAt);
    };

    const inDateWindow = (o: (typeof allOrdersFetched)[number]): boolean => {
      if (!bounds.start && !bounds.end) return true;
      const dt = basisDateOf(o);
      if (Number.isNaN(dt.getTime())) return false;
      if (bounds.start && dt < bounds.start) return false;
      if (bounds.end && dt >= bounds.end) return false;
      return true;
    };

    const allOrdersWindow = allOrdersFetched.filter(inDateWindow);

    // Separate real sales from ₹0 exchange replacements & duplicate drafts (visible counts, zero pollution)
    const exchangeOrders = allOrdersWindow.filter((o) => isExchangeReplacement(o));
    const duplicateDraftOrders = allOrdersWindow.filter((o) => !isExchangeReplacement(o) && isDuplicateDraft(o));
    const allOrders = allOrdersWindow.filter((o) => isRealSaleOrder(o));
    const realOrderIds = new Set(allOrders.map((o) => o.id));
    const outcomeByOrderId = new Map(allOrders.map((o) => [o.id, classifyAnalyticsOutcome(o)]));

    const processedRefundsRaw = await prisma.return.findMany({
      where: { refundStatus: 'PROCESSED' },
      select: { orderId: true, refundAmount: true },
    });
    const processedRefunds = processedRefundsRaw.filter(
      (r) => r.orderId == null || realOrderIds.has(r.orderId)
    );
    const totalProcessedRefunds = round2(
      processedRefunds.reduce((sum, r) => sum + (r.refundAmount || 0), 0)
    );

    const totalAllOrders = allOrders.length;
    const totalUnitsQty = allOrders.reduce((sum, o) => sum + orderUnitQty(o), 0);
    const exchangeOrdersCount = exchangeOrders.length;
    const exchangeUnitsQty = exchangeOrders.reduce((sum, o) => sum + orderUnitQty(o), 0);
    const exchangeReturnsCount = allOrders.reduce(
      (sum, o) => sum + (o.returns || []).filter((r) => Boolean(r.isExchange) && r.returnStatus !== 'CANCELLED').length,
      0
    );

    // Map exchange replacement orders by IST month for visible zero-sale-impact Exchange tracking
    const exchangesByMonth = new Map<string, { count: number; qty: number }>();
    for (const ex of exchangeOrders) {
      const mk = monthOf(basisDateOf(ex));
      if (!mk) continue;
      const cur = exchangesByMonth.get(mk) || { count: 0, qty: 0 };
      cur.count += 1;
      cur.qty += orderUnitQty(ex);
      exchangesByMonth.set(mk, cur);
    }

    // ─────────────────────────────────────────────────────────────
    // 1. Monthly Financial P&L Breakdown (IST +05:30)
    // ─────────────────────────────────────────────────────────────
    const monthMap: Record<
      string,
      {
        monthKey: string;
        label: string;
        orders: typeof allOrders;
      }
    > = {};

    for (const order of allOrders) {
      const monthKey = monthOf(basisDateOf(order));
      if (!monthKey) continue;

      if (!monthMap[monthKey]) {
        monthMap[monthKey] = {
          monthKey,
          label: monthLabel(monthKey),
          orders: [],
        };
      }
      monthMap[monthKey].orders.push(order);
    }

    // Optional zero-fill of empty months between earliest and latest month (or filter bounds)
    const presentKeys = Object.keys(monthMap).sort();
    if (includeEmptyMonths && (presentKeys.length > 0 || (bounds.start && bounds.end))) {
      const startKey = bounds.start ? monthOf(bounds.start) : presentKeys[0];
      const endKey = bounds.end
        ? monthOf(new Date(bounds.end.getTime() - 1))
        : presentKeys[presentKeys.length - 1];
      if (startKey && endKey && startKey <= endKey) {
        let cursor = startKey;
        while (cursor <= endKey) {
          if (!monthMap[cursor]) {
            monthMap[cursor] = { monthKey: cursor, label: monthLabel(cursor), orders: [] };
          }
          cursor = nextMonthKey(cursor);
        }
      }
    }

    const sortedMonths = Object.values(monthMap).sort((a, b) => a.monthKey.localeCompare(b.monthKey));
    const currentIstMonthKey = monthOf(now);
    const currentIstDay = istDayOfMonth(now);

    const monthlyReport = sortedMonths.map((m) => {
      const mOrders = m.orders;
      const noOfOrders = mOrders.length;
      const prepaidOrders = mOrders.filter((o) => isPrepaidOrder(o));
      const prepaidCount = prepaidOrders.length;
      const codCount = noOfOrders - prepaidCount;
      const prepaidPercent = noOfOrders > 0 ? round1((prepaidCount / noOfOrders) * 100) : 0;

      const grossAmount = round2(mOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0));
      const grossQty = mOrders.reduce((sum, o) => sum + orderUnitQty(o), 0);
      const discounts = round2(mOrders.reduce((sum, o) => sum + (o.totalDiscounts || 0), 0));
      const shippingCollected = round2(mOrders.reduce((sum, o) => sum + (o.totalShipping || 0), 0));
      const taxAmount = round2(mOrders.reduce((sum, o) => sum + (o.totalTax || 0), 0));

      // Mutually exclusive outcome buckets (Delivered + Open + Cancelled + RTO + Customer Return === noOfOrders & grossQty)
      let deliveredCount = 0;
      let deliveredQty = 0;
      let deliveredAmount = 0;
      let openCount = 0;
      let openQty = 0;
      let openAmount = 0;
      let cancelledCount = 0;
      let cancelledQty = 0;
      let cancelledAmount = 0;
      let sellerCancelCount = 0;
      let sellerCancelQty = 0;
      let sellerCancelAmount = 0;
      let rtoCount = 0;
      let rtoQty = 0;
      let rtoAmount = 0;
      let customerReturnCount = 0;
      let customerReturnQty = 0;
      let customerReturnAmount = 0;
      let rtoCancelAmount = 0;
      let rtoCancelQty = 0;

      let receivedPrepaid = 0;
      let receivedCod = 0;
      let refundsOnCollectible = 0;
      let gatewayFeesDeducted = 0;
      let unrefundedOnLostAmount = 0;
      let pendingDeliveredUnremitted = 0;
      let pendingOpenInTransit = 0;
      let manifestedCount = 0;
      let actualFreightCount = 0;
      let forwardFreight = 0;
      let rtoFreight = 0;
      let returnFreight = 0;

      for (const o of mOrders) {
        const c = outcomeByOrderId.get(o.id)!;
        const amt = Number(o.totalAmount || 0);
        const qty = orderUnitQty(o);

        if (o.shipment?.waybillNumber && o.shipment.status !== 'CANCELLED') {
          manifestedCount += 1;
          if (o.shipment.shippingCostSource === 'ACTUAL' || o.shippingAudited) {
            actualFreightCount += 1;
          }
        }

        forwardFreight = round2(forwardFreight + actualForwardShippingCost(o));
        rtoFreight = round2(rtoFreight + actualRtoShippingCost(o));
        returnFreight = round2(returnFreight + actualReturnShippingCost(o));

        if (c.outcome === 'DELIVERED') {
          deliveredCount += 1;
          deliveredQty += qty;
          deliveredAmount = round2(deliveredAmount + amt);
        } else if (c.outcome === 'IN_TRANSIT') {
          openCount += 1;
          openQty += qty;
          openAmount = round2(openAmount + amt);
        } else if (c.outcome === 'CANCELLED') {
          cancelledCount += 1;
          cancelledQty += qty;
          cancelledAmount = round2(cancelledAmount + amt);
          if (c.isSellerCancel) {
            sellerCancelCount += 1;
            sellerCancelQty += qty;
            sellerCancelAmount = round2(sellerCancelAmount + amt);
          } else {
            rtoCancelAmount = round2(rtoCancelAmount + amt);
            rtoCancelQty += qty;
          }
        } else if (c.outcome === 'RTO') {
          rtoCount += 1;
          rtoQty += qty;
          rtoAmount = round2(rtoAmount + amt);
          rtoCancelAmount = round2(rtoCancelAmount + amt);
          rtoCancelQty += qty;
        } else {
          customerReturnCount += 1;
          customerReturnQty += qty;
          customerReturnAmount = round2(customerReturnAmount + amt);
          rtoCancelAmount = round2(rtoCancelAmount + amt);
          rtoCancelQty += qty;
        }

        // Align bank receipts & pending dues to the exact collectible population (DELIVERED + IN_TRANSIT),
        // matching Overview's api-dashboard.ts so unrefunded Cancel/RTO/Return receipts stay visible separately.
        const receipt = orderPaymentReceipt(o);
        if (c.outcome === 'DELIVERED' || c.outcome === 'IN_TRANSIT') {
          if (isPrepaidOrder(o)) {
            receivedPrepaid = round2(receivedPrepaid + receipt.netReceived);
          } else {
            receivedCod = round2(receivedCod + receipt.netReceived);
          }
          // Refund amount actually deducted from settled bank receipt on collectible orders (keeps bridge exact)
          const refundDeductedFromReceipt = round2(Math.max(0, receipt.received - receipt.netReceived));
          refundsOnCollectible = round2(refundsOnCollectible + refundDeductedFromReceipt);
          gatewayFeesDeducted = round2(gatewayFeesDeducted + receipt.feeDeducted);
          if (c.outcome === 'DELIVERED') {
            pendingDeliveredUnremitted = round2(pendingDeliveredUnremitted + receipt.pendingForCollectible);
          } else {
            pendingOpenInTransit = round2(pendingOpenInTransit + receipt.pendingForCollectible);
          }
        } else if (receipt.netReceived > 0) {
          unrefundedOnLostAmount = round2(unrefundedOnLostAmount + receipt.netReceived);
        }
      }

      // forwardSalesAmount equals collectible sales (Delivered + Open = Gross - Cancel - RTO - Customer Return)
      const forwardSalesAmount = Math.max(0, round2(grossAmount - rtoCancelAmount - sellerCancelAmount));
      const forwardSalesQty = Math.max(0, grossQty - rtoCancelQty - sellerCancelQty);

      const shippingCostF = forwardFreight;
      const shippingCostR = round2(rtoFreight + returnFreight);
      const actualFreight = round2(shippingCostF + shippingCostR);
      const actualFreightCoveragePct =
        manifestedCount > 0 ? round1((actualFreightCount / manifestedCount) * 100) : 100;

      const collectedCodOrders = mOrders.filter((o) => {
        if (isPrepaidOrder(o)) return false;
        const c = outcomeByOrderId.get(o.id)!;
        return c.outcome === 'DELIVERED' || c.outcome === 'CUSTOMER_RETURN';
      });
      const codCollectionFee = round2(collectedCodOrders.length * 38.0);

      const paymentGatewayFee = round2(
        mOrders.reduce((sum, o) => {
          if (!isPrepaidOrder(o)) return sum;
          if (o.gatewayFee != null) return sum + o.gatewayFee;
          const c = outcomeByOrderId.get(o.id)!;
          if (c.outcome === 'CANCELLED') return sum;
          const paid = o.paymentVerified || (o.financialStatus || '').toLowerCase() === 'paid';
          return paid ? sum + (o.totalAmount || 0) * 0.02 : sum;
        }, 0)
      );

      const receivedPayment = round2(receivedPrepaid + receivedCod);
      const pendingPayment = round2(pendingDeliveredUnremitted + pendingOpenInTransit);
      const collectibleAmount = round2(deliveredAmount + openAmount);
      const expectedCollectible = collectibleAmount;
      const monthEx = exchangesByMonth.get(m.monthKey) || { count: 0, qty: 0 };

      return {
        month: m.label,
        monthKey: m.monthKey,
        isMtd: m.monthKey === currentIstMonthKey,
        noOfOrders,
        prepaidCount,
        codCount,
        prepaidPercent,
        grossAmount,
        grossQty,
        discounts,
        discountAmount: discounts,
        shippingCollected,
        taxAmount,
        deliveredCount,
        deliveredQty,
        deliveredAmount,
        netDeliveredAmount: deliveredAmount,
        openCount,
        openQty,
        openAmount,
        cancelledCount,
        cancelledQty,
        cancelQty: cancelledQty,
        cancelledAmount,
        cancelAmount: cancelledAmount,
        sellerCancelCount,
        sellerCancelAmount,
        sellerCancelQty,
        rtoCount,
        rtoQty,
        rtoAmount,
        customerReturnCount,
        customerReturnQty,
        customerReturnAmount,
        exchangeCount: monthEx.count,
        exchangeQty: monthEx.qty,
        rtoCancelAmount,
        rtoCancelQty,
        forwardSalesAmount,
        forwardSalesQty,
        manifestedCount,
        shippingCostF,
        shippingCostR,
        forwardFreight,
        rtoFreight,
        returnFreight,
        actualFreight,
        actualFreightCoveragePct,
        codCollectionFee,
        paymentGatewayFee,
        refundsOnCollectible,
        gatewayFeesDeducted,
        collectibleAmount,
        expectedCollectible,
        receivedPayment,
        receivedPrepaid,
        receivedCod,
        pendingPayment,
        pendingOnDelivered: pendingDeliveredUnremitted,
        pendingOnOpen: pendingOpenInTransit,
        pendingDeliveredUnremitted,
        pendingOpenInTransit,
        unrefundedOnLostAmount,
      };
    });

    // Fair MoM Growth: compare MTD vs same day-of-month window in prior month; never MTD vs full prior month
    let latestMonthGrowthRate = 0;
    let momComparisonType: 'FULL_MONTH' | 'MTD_VS_PRIOR_MTD' | 'INSUFFICIENT_DATA' = 'INSUFFICIENT_DATA';
    let momComparisonLabel = 'Need 2 months for MoM comparison';

    if (sortedMonths.length >= 2) {
      const latest = sortedMonths[sortedMonths.length - 1];
      const expectedPriorKey = prevMonthKey(latest.monthKey);
      const prior = sortedMonths.find((m) => m.monthKey === expectedPriorKey) || sortedMonths[sortedMonths.length - 2];

      if (latest.monthKey === currentIstMonthKey) {
        const currentMtdGross = latest.orders
          .filter((o) => istDayOfMonth(basisDateOf(o)) <= currentIstDay)
          .reduce((s, o) => s + (o.totalAmount || 0), 0);
        const priorSameWindowGross = prior.orders
          .filter((o) => istDayOfMonth(basisDateOf(o)) <= currentIstDay)
          .reduce((s, o) => s + (o.totalAmount || 0), 0);
        if (priorSameWindowGross > 0) {
          latestMonthGrowthRate = round1(((currentMtdGross - priorSameWindowGross) / priorSameWindowGross) * 100);
          momComparisonType = 'MTD_VS_PRIOR_MTD';
          momComparisonLabel = `${latest.label} (days 1–${currentIstDay}) vs ${prior.label} (days 1–${currentIstDay})`;
        }
      } else {
        const curGross = latest.orders.reduce((s, o) => s + (o.totalAmount || 0), 0);
        const prevGross = prior.orders.reduce((s, o) => s + (o.totalAmount || 0), 0);
        if (prevGross > 0) {
          latestMonthGrowthRate = round1(((curGross - prevGross) / prevGross) * 100);
          momComparisonType = 'FULL_MONTH';
          momComparisonLabel = `${latest.label} vs ${prior.label}`;
        }
      }
    }

    // ─────────────────────────────────────────────────────────────
    // 2. Courier Performance Breakdown (manifested shipments only)
    // ─────────────────────────────────────────────────────────────
    const courierMap: Record<
      string,
      {
        courierName: string;
        orders: typeof allOrders;
        totalQty: number;
        deliveredOrders: number;
        inTransitOrders: number;
        rtoOrders: number;
        customerReturnOrders: number;
        forwardFreight: number;
        rtoFreight: number;
        actualFreightCount: number;
      }
    > = {};

    for (const order of allOrders) {
      if (!order.shipment?.waybillNumber || order.shipment.status === 'CANCELLED') continue;

      const isVel = isVelocityCourier(order.shipment.courier, order.shipment.labelUrl, order.shipment.waybillNumber);
      let courierName = isVel ? 'Velocity' : order.shipment.courier?.trim() || 'Delhivery';
      if (!isVel) {
        if (courierName.toLowerCase().includes('delhivery')) courierName = 'Delhivery';
        else if (courierName.toLowerCase().includes('ekart')) courierName = 'Ekart Logistics';
        else if (courierName.toLowerCase().includes('ecom')) courierName = 'Ecom Express';
      }

      if (!courierMap[courierName]) {
        courierMap[courierName] = {
          courierName,
          orders: [],
          totalQty: 0,
          deliveredOrders: 0,
          inTransitOrders: 0,
          rtoOrders: 0,
          customerReturnOrders: 0,
          forwardFreight: 0,
          rtoFreight: 0,
          actualFreightCount: 0,
        };
      }

      const entry = courierMap[courierName];
      entry.orders.push(order);
      entry.totalQty += orderUnitQty(order);
      entry.forwardFreight += actualForwardShippingCost(order);
      entry.rtoFreight += Math.max(0, Number(order.shipment.rtoCharge || 0));
      if (order.shipment.shippingCostSource === 'ACTUAL' || order.shippingAudited) {
        entry.actualFreightCount += 1;
      }

      const c = outcomeByOrderId.get(order.id)!;
      if (c.outcome === 'DELIVERED') entry.deliveredOrders += 1;
      else if (c.outcome === 'IN_TRANSIT') entry.inTransitOrders += 1;
      else if (c.outcome === 'RTO') entry.rtoOrders += 1;
      else if (c.outcome === 'CUSTOMER_RETURN') entry.customerReturnOrders += 1;
    }

    const courierReport = Object.values(courierMap)
      .map((c) => {
        const totalOrders = c.orders.length;
        const forwardFreight = round2(c.forwardFreight);
        const rtoFreight = round2(c.rtoFreight);
        const totalCost = round2(forwardFreight + rtoFreight);
        const totalRtoOrders = c.rtoOrders;
        const avgPerOrderAmount = totalOrders > 0 ? round2(totalCost / totalOrders) : 0;
        const rtoPercent = totalOrders > 0 ? round1((totalRtoOrders / totalOrders) * 100) : 0;
        const actualFreightPct = totalOrders > 0 ? round1((c.actualFreightCount / totalOrders) * 100) : 0;

        return {
          courierName: c.courierName,
          totalOrders,
          totalQty: c.totalQty,
          deliveredOrders: c.deliveredOrders,
          inTransitOrders: c.inTransitOrders,
          totalRtoOrders,
          customerReturnOrders: c.customerReturnOrders,
          forwardFreight,
          rtoFreight,
          totalCost,
          avgPerOrderAmount,
          rtoPercent,
          actualFreightPct,
        };
      })
      .sort((a, b) => b.totalOrders - a.totalOrders);

    // ─────────────────────────────────────────────────────────────
    // 3. State-wise Geographic Breakdown (normalized states + ranked top cities)
    // ─────────────────────────────────────────────────────────────
    const stateMap: Record<
      string,
      {
        state: string;
        orders: typeof allOrders;
        cityCounts: Map<string, number>;
      }
    > = {};

    for (const order of allOrders) {
      const state = normalizeIndianState(order.customerState);
      if (!stateMap[state]) {
        stateMap[state] = { state, orders: [], cityCounts: new Map() };
      }
      stateMap[state].orders.push(order);
      const city = (order.customerCity || '').trim();
      if (city) {
        const canonicalCity = city
          .split(/\s+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ''))
          .join(' ');
        stateMap[state].cityCounts.set(canonicalCity, (stateMap[state].cityCounts.get(canonicalCity) || 0) + 1);
      }
    }

    const stateReport = Object.values(stateMap)
      .map((s) => {
        const orderCount = s.orders.length;
        const totalQty = s.orders.reduce((sum, o) => sum + orderUnitQty(o), 0);
        const grossRevenue = round2(s.orders.reduce((sum, o) => sum + (o.totalAmount || 0), 0));
        const prepaidCount = s.orders.filter((o) => isPrepaidOrder(o)).length;
        const codCount = orderCount - prepaidCount;
        const percentage = totalAllOrders > 0 ? round1((orderCount / totalAllOrders) * 100) : 0;

        let deliveredCount = 0;
        let netDeliveredRevenue = 0;
        let openCount = 0;
        let cancelledCount = 0;
        let rtoCount = 0;
        let customerReturnCount = 0;

        for (const o of s.orders) {
          const out = outcomeByOrderId.get(o.id)!.outcome;
          if (out === 'DELIVERED') {
            deliveredCount += 1;
            netDeliveredRevenue = round2(netDeliveredRevenue + (o.totalAmount || 0));
          } else if (out === 'IN_TRANSIT') {
            openCount += 1;
          } else if (out === 'CANCELLED') {
            cancelledCount += 1;
          } else if (out === 'RTO') {
            rtoCount += 1;
          } else {
            customerReturnCount += 1;
          }
        }

        const rtoRate = orderCount > 0 ? round1((rtoCount / orderCount) * 100) : 0;
        const topCities = Array.from(s.cityCounts.entries())
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 4)
          .map(([city]) => city);

        return {
          state: s.state,
          orderCount,
          totalQty,
          percentage,
          grossRevenue,
          netDeliveredRevenue,
          prepaidCount,
          codCount,
          prepaidPercent: orderCount > 0 ? round1((prepaidCount / orderCount) * 100) : 0,
          citiesCount: s.cityCounts.size,
          topCities,
          deliveredCount,
          openCount,
          cancelledCount,
          rtoCount,
          customerReturnCount,
          rtoRate,
        };
      })
      .sort((a, b) => b.orderCount - a.orderCount);

    // ─────────────────────────────────────────────────────────────
    // 4. Executive Totals & Insights
    // ─────────────────────────────────────────────────────────────
    const totalGrossRevenue = round2(allOrders.reduce((sum, o) => sum + (o.totalAmount || 0), 0));
    const totalPrepaidOrders = allOrders.filter((o) => isPrepaidOrder(o)).length;
    const totalCodOrders = totalAllOrders - totalPrepaidOrders;
    const totalShippingSpend = round2(monthlyReport.reduce((sum, m) => sum + m.shippingCostF + m.shippingCostR, 0));
    const totalForwardFreight = round2(monthlyReport.reduce((sum, m) => sum + m.forwardFreight, 0));
    const totalRtoFreight = round2(monthlyReport.reduce((sum, m) => sum + m.rtoFreight, 0));
    const totalReturnFreight = round2(monthlyReport.reduce((sum, m) => sum + m.returnFreight, 0));
    const totalGatewayFee = round2(monthlyReport.reduce((sum, m) => sum + m.paymentGatewayFee, 0));
    const totalRefundsOnCollectible = round2(monthlyReport.reduce((sum, m) => sum + m.refundsOnCollectible, 0));
    const totalGatewayFeesDeducted = round2(monthlyReport.reduce((sum, m) => sum + m.gatewayFeesDeducted, 0));
    const totalDiscounts = round2(monthlyReport.reduce((sum, m) => sum + m.discounts, 0));
    const totalOpenAmount = round2(monthlyReport.reduce((sum, m) => sum + m.openAmount, 0));
    const totalCollectibleAmount = round2(monthlyReport.reduce((sum, m) => sum + m.collectibleAmount, 0));
    const totalBankReceived = round2(monthlyReport.reduce((sum, m) => sum + m.receivedPayment, 0));
    const totalReceivedPrepaid = round2(monthlyReport.reduce((sum, m) => sum + m.receivedPrepaid, 0));
    const totalReceivedCod = round2(monthlyReport.reduce((sum, m) => sum + m.receivedCod, 0));
    const totalPendingPayment = round2(monthlyReport.reduce((sum, m) => sum + m.pendingPayment, 0));
    const totalUnrefundedOnLostAmount = round2(monthlyReport.reduce((sum, m) => sum + m.unrefundedOnLostAmount, 0));

    const totalDeliveredOrders = allOrders.filter((o) => outcomeByOrderId.get(o.id)!.outcome === 'DELIVERED').length;
    const totalDeliveredRevenue = round2(
      allOrders
        .filter((o) => outcomeByOrderId.get(o.id)!.outcome === 'DELIVERED')
        .reduce((sum, o) => sum + (o.totalAmount || 0), 0)
    );
    const totalDeliveredQty = allOrders
      .filter((o) => outcomeByOrderId.get(o.id)!.outcome === 'DELIVERED')
      .reduce((sum, o) => sum + orderUnitQty(o), 0);
    const totalRtoOrders = allOrders.filter((o) => outcomeByOrderId.get(o.id)!.outcome === 'RTO').length;

    const recognizedSalesRevenue = round2(
      allOrders
        .filter((o) => {
          const out = outcomeByOrderId.get(o.id)!.outcome;
          return out === 'DELIVERED' || out === 'CUSTOMER_RETURN';
        })
        .reduce((sum, o) => sum + (o.totalAmount || 0), 0)
    );

    const realizedNetMargin = round2(
      recognizedSalesRevenue - totalShippingSpend - totalGatewayFee - totalProcessedRefunds
    );
    const netMarginPercent =
      recognizedSalesRevenue > 0 ? round1((realizedNetMargin / recognizedSalesRevenue) * 100) : 0;
    const averageOrderValue = totalAllOrders > 0 ? round2(totalGrossRevenue / totalAllOrders) : 0;
    const deliverySuccessRate =
      totalDeliveredOrders + totalRtoOrders > 0
        ? round1((totalDeliveredOrders / (totalDeliveredOrders + totalRtoOrders)) * 100)
        : 0;
    const rtoLossRate = totalAllOrders > 0 ? round1((totalRtoOrders / totalAllOrders) * 100) : 0;

    // Dynamic data quality score from actual audit completeness across orders
    const qualityRatios: number[] = [];
    if (totalAllOrders > 0) {
      const geoComplete = allOrders.filter(
        (o) => Boolean((o.customerState || '').trim()) && Boolean((o.customerPincode || '').trim())
      ).length;
      qualityRatios.push(geoComplete / totalAllOrders);
    }
    const manifestedOrders = allOrders.filter(
      (o) => Boolean(o.shipment?.waybillNumber) && o.shipment?.status !== 'CANCELLED'
    );
    if (manifestedOrders.length > 0) {
      const freightAudited = manifestedOrders.filter(
        (o) => o.shipment?.shippingCostSource === 'ACTUAL' || o.shippingAudited
      ).length;
      qualityRatios.push(freightAudited / manifestedOrders.length);
    }
    const deliveredRealOrders = allOrders.filter((o) => outcomeByOrderId.get(o.id)!.outcome === 'DELIVERED');
    if (deliveredRealOrders.length > 0) {
      const receiptBacked = deliveredRealOrders.filter((o) => hasBankReceiptEvidence(o)).length;
      qualityRatios.push(receiptBacked / deliveredRealOrders.length);
    }
    const dataQualityScore =
      qualityRatios.length > 0
        ? round1((qualityRatios.reduce((s, r) => s + r, 0) / qualityRatios.length) * 100)
        : 100;

    const settledPrepaidCount = allOrders.filter((o) => isPrepaidOrder(o) && hasBankReceiptEvidence(o)).length;
    const pendingPrepaidCount = allOrders.filter((o) => {
      if (!isPrepaidOrder(o)) return false;
      const out = outcomeByOrderId.get(o.id)!.outcome;
      return out === 'DELIVERED' && !hasBankReceiptEvidence(o);
    }).length;
    const codOrderRatio = totalAllOrders > 0 ? round1((totalCodOrders / totalAllOrders) * 100) : 0;

    const executiveInsights = {
      realizedNetMargin,
      netMarginPercent,
      averageOrderValue,
      deliverySuccessRate,
      rtoLossRate,
      momGrowthRate: latestMonthGrowthRate,
      momComparisonType,
      momComparisonLabel,
      dataQualityScore,
      totalRefundsDebited: totalProcessedRefunds,
      totalGatewayFeeDeducted: totalGatewayFee,
      strategicRecommendations: [
        {
          priority: (rtoLossRate >= 15 ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
          title: 'COD RTO Friction Control',
          action:
            totalRtoOrders > 0
              ? `${totalRtoOrders} RTO order(s) recorded (${rtoLossRate}% RTO rate, ${codOrderRatio}% COD share); confirm high-value COD orders via WhatsApp before manifest`
              : `0 RTO orders recorded across ${totalAllOrders} real order(s); maintain pre-dispatch COD confirmation`,
          impact: 'Reduces reverse freight leakage and protects realized margin.',
        },
        {
          priority: (pendingPrepaidCount > 0 ? 'HIGH' : 'MEDIUM') as 'HIGH' | 'MEDIUM',
          title: 'Prepaid Bank Settlement Reconciliation',
          action:
            pendingPrepaidCount > 0
              ? `${settledPrepaidCount} prepaid order(s) have bank UTR evidence; ${pendingPrepaidCount} delivered prepaid order(s) still await gateway settlement matching`
              : `${settledPrepaidCount} prepaid order(s) reconciled with bank UTR evidence and 0 delivered prepaid orders pending settlement`,
          impact: 'Keeps bank receipts aligned with delivered sales.',
        },
        {
          priority: 'GROWTH' as const,
          title: 'High-Value Customer Retention',
          action: 'Focus repeat-purchase incentives on delivered single-order buyers and VIP cohorts',
          impact: 'Grows customer lifetime value (LTV) without additional acquisition spend.',
        },
      ],
    };

    // ─────────────────────────────────────────────────────────────
    // 5. Account Strategist & Customer LTV (normalized phones, 6 segments, server pagination)
    // ─────────────────────────────────────────────────────────────
    const customerAccountMap = new Map<
      string,
      {
        accountKey: string;
        phone: string;
        name: string;
        email: string | null;
        city: string;
        state: string;
        orderCount: number;
        saleOrderCount: number;
        saleQty: number;
        deliveredCount: number;
        rtoCount: number;
        cancelledCount: number;
        customerReturnCount: number;
        lifetimeGross: number;
        lastOrderAt: Date;
        paymentMethods: Set<string>;
      }
    >();

    for (const o of allOrders) {
      const normalizedPhone = normalizeCustomerPhone(o.customerPhone);
      const emailKey = (o.customerEmail || '').trim().toLowerCase();
      const accountKey = normalizedPhone || emailKey || String(o.id);
      if (!customerAccountMap.has(accountKey)) {
        customerAccountMap.set(accountKey, {
          accountKey,
          phone: normalizedPhone || o.customerPhone || 'N/A',
          name: o.customerName || 'Customer',
          email: o.customerEmail || null,
          city: o.customerCity || 'N/A',
          state: normalizeIndianState(o.customerState),
          orderCount: 0,
          saleOrderCount: 0,
          saleQty: 0,
          deliveredCount: 0,
          rtoCount: 0,
          cancelledCount: 0,
          customerReturnCount: 0,
          lifetimeGross: 0,
          lastOrderAt: new Date(0),
          paymentMethods: new Set(),
        });
      }

      const acc = customerAccountMap.get(accountKey)!;
      const c = outcomeByOrderId.get(o.id)!;
      acc.orderCount += 1;
      if (c.outcome === 'DELIVERED') acc.deliveredCount += 1;
      else if (c.outcome === 'RTO') acc.rtoCount += 1;
      else if (c.outcome === 'CANCELLED') acc.cancelledCount += 1;
      else if (c.outcome === 'CUSTOMER_RETURN') acc.customerReturnCount += 1;

      // Exclude Cancelled & RTO from realized sale counts, unit qty, and customer LTV
      if (c.outcome !== 'CANCELLED' && c.outcome !== 'RTO') {
        acc.saleOrderCount += 1;
        acc.saleQty += orderUnitQty(o);
        acc.lifetimeGross = round2(acc.lifetimeGross + (o.totalAmount || 0));
      }

      if (isPrepaidOrder(o)) acc.paymentMethods.add('Pre-paid');
      else acc.paymentMethods.add('COD');

      const d = new Date(o.shopifyCreatedAt || o.createdAt);
      if (d > acc.lastOrderAt) {
        acc.lastOrderAt = d;
        if (o.customerName) acc.name = o.customerName;
        if (o.customerEmail) acc.email = o.customerEmail;
        if (o.customerCity) acc.city = o.customerCity;
        if (o.customerState) acc.state = normalizeIndianState(o.customerState);
      }
    }

    const allCustomers = Array.from(customerAccountMap.values());
    const totalCustomerAccounts = allCustomers.length;
    const repeatCustomers = allCustomers.filter((c) => c.saleOrderCount > 1);
    const repeatCustomerAccounts = repeatCustomers.length;
    const repeatCustomerRate =
      totalCustomerAccounts > 0 ? round1((repeatCustomerAccounts / totalCustomerAccounts) * 100) : 0;
    const totalCustomerLtvPool = round2(allCustomers.reduce((s, c) => s + c.lifetimeGross, 0));
    const avgCustomerLtv = totalCustomerAccounts > 0 ? round2(totalCustomerLtvPool / totalCustomerAccounts) : 0;

    const repeatRevenue = round2(repeatCustomers.reduce((sum, c) => sum + c.lifetimeGross, 0));
    const repeatRevenueShare = totalCustomerLtvPool > 0 ? round1((repeatRevenue / totalCustomerLtvPool) * 100) : 0;

    const nowMs = now.getTime();
    const rfmBuckets = {
      champions: { count: 0, totalRevenue: 0 },
      loyal: { count: 0, totalRevenue: 0 },
      potential: { count: 0, totalRevenue: 0 },
      atRisk: { count: 0, totalRevenue: 0 },
      cannotLoseThem: { count: 0, totalRevenue: 0 },
      newCustomers: { count: 0, totalRevenue: 0 },
    };

    const classifiedAccounts = allCustomers.map((c) => {
      const daysSinceLastOrder = Math.max(0, Math.floor((nowMs - c.lastOrderAt.getTime()) / (1000 * 60 * 60 * 24)));
      let segment: 'CHAMPION' | 'LOYAL' | 'POTENTIAL' | 'AT_RISK' | 'CANNOT_LOSE' | 'NEW' = 'NEW';
      let healthScore: 'GREEN' | 'YELLOW' | 'RED' = 'GREEN';
      let recommendedPlay = 'Welcome journey & order fulfillment tracking';

      if (c.rtoCount > 0) {
        segment = 'AT_RISK';
        healthScore = 'RED';
        recommendedPlay = 'Mandatory phone/OTP verification before future COD dispatch';
        rfmBuckets.atRisk.count++;
        rfmBuckets.atRisk.totalRevenue += c.lifetimeGross;
      } else if (c.saleOrderCount >= 2 && c.lifetimeGross >= 3000) {
        segment = 'CHAMPION';
        healthScore = 'GREEN';
        recommendedPlay = 'VIP Early Access to New Collections & Priority Customer Desk';
        rfmBuckets.champions.count++;
        rfmBuckets.champions.totalRevenue += c.lifetimeGross;
      } else if (c.saleOrderCount >= 2) {
        segment = 'LOYAL';
        healthScore = 'GREEN';
        recommendedPlay = 'Loyalty points upgrade nudge & cross-sell recommendations';
        rfmBuckets.loyal.count++;
        rfmBuckets.loyal.totalRevenue += c.lifetimeGross;
      } else if (c.lifetimeGross >= 2500 && daysSinceLastOrder > 45) {
        segment = 'CANNOT_LOSE';
        healthScore = 'YELLOW';
        recommendedPlay = 'Personalized win-back credit & dedicated concierge outreach';
        rfmBuckets.cannotLoseThem.count++;
        rfmBuckets.cannotLoseThem.totalRevenue += c.lifetimeGross;
      } else if (c.saleOrderCount === 1 && (c.deliveredCount >= 1 || c.paymentMethods.has('Pre-paid'))) {
        segment = 'POTENTIAL';
        healthScore = 'GREEN';
        recommendedPlay = 'Second purchase incentive (15% off next order within 14 days)';
        rfmBuckets.potential.count++;
        rfmBuckets.potential.totalRevenue += c.lifetimeGross;
      } else {
        segment = 'NEW';
        healthScore = daysSinceLastOrder <= 30 ? 'GREEN' : 'YELLOW';
        recommendedPlay = 'First-mile onboarding experience and product satisfaction check';
        rfmBuckets.newCustomers.count++;
        rfmBuckets.newCustomers.totalRevenue += c.lifetimeGross;
      }

      return {
        accountKey: c.accountKey,
        phone: c.phone,
        name: c.name,
        email: c.email,
        city: c.city,
        state: c.state,
        orderCount: c.orderCount,
        saleOrderCount: c.saleOrderCount,
        saleQty: c.saleQty,
        deliveredCount: c.deliveredCount,
        rtoCount: c.rtoCount,
        cancelledCount: c.cancelledCount,
        customerReturnCount: c.customerReturnCount,
        lifetimeGross: round2(c.lifetimeGross),
        lastOrderDate: new Date(c.lastOrderAt.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10),
        healthScore,
        segment,
        recommendedPlay,
      };
    });

    // Server-side segment filter + search + pagination (no silent top-50 truncation!)
    const segFilter = (options.accountsSegment || 'ALL').toUpperCase();
    const searchNeedle = (options.accountsSearch || '').trim().toLowerCase();
    const sortedAccounts = classifiedAccounts
      .filter((a) => {
        if (segFilter && segFilter !== 'ALL' && a.segment !== segFilter) return false;
        if (!searchNeedle) return true;
        return (
          a.name.toLowerCase().includes(searchNeedle) ||
          a.phone.toLowerCase().includes(searchNeedle) ||
          (a.email && a.email.toLowerCase().includes(searchNeedle)) ||
          a.city.toLowerCase().includes(searchNeedle) ||
          a.state.toLowerCase().includes(searchNeedle)
        );
      })
      .sort((a, b) => b.lifetimeGross - a.lifetimeGross || b.saleOrderCount - a.saleOrderCount || b.orderCount - a.orderCount);

    const totalFilteredAccounts = sortedAccounts.length;
    const limit = options.accountsAll ? Math.max(1, totalFilteredAccounts) : Math.max(1, Math.min(500, options.accountsLimit || 50));
    const totalPages = Math.max(1, Math.ceil(totalFilteredAccounts / limit));
    const page = options.accountsAll ? 1 : Math.max(1, Math.min(totalPages, options.accountsPage || 1));
    const offset = (page - 1) * limit;
    const topAccounts = options.accountsAll ? sortedAccounts : sortedAccounts.slice(offset, offset + limit);

    const rfmSummary = {
      champions: {
        ...rfmBuckets.champions,
        totalRevenue: round2(rfmBuckets.champions.totalRevenue),
        description: '2+ valid sale orders, high spend, zero RTO',
        play: 'VIP Priority Fulfillment & Exclusive Early Drop Access',
      },
      loyal: {
        ...rfmBuckets.loyal,
        totalRevenue: round2(rfmBuckets.loyal.totalRevenue),
        description: 'Dependable repeat buyers with proven retention',
        play: 'Tier Upgrade Incentives & Cross-sell Related SKUs',
      },
      potential: {
        ...rfmBuckets.potential,
        totalRevenue: round2(rfmBuckets.potential.totalRevenue),
        description: 'Delivered or prepaid first-time buyers with strong basket size',
        play: '2nd Purchase Reorder Discount Nudge within 14 Days',
      },
      atRisk: {
        ...rfmBuckets.atRisk,
        totalRevenue: round2(rfmBuckets.atRisk.totalRevenue),
        description: 'Accounts flagged with RTOs or delivery friction',
        play: 'Address Verification & Phone Confirmation on COD',
      },
      cannotLoseThem: {
        ...rfmBuckets.cannotLoseThem,
        totalRevenue: round2(rfmBuckets.cannotLoseThem.totalRevenue),
        description: 'High historical value, inactive over 45 days',
        play: 'Personalized Win-Back Offer & Dedicated Support',
      },
      newCustomers: {
        ...rfmBuckets.newCustomers,
        totalRevenue: round2(rfmBuckets.newCustomers.totalRevenue),
        description: 'Freshly acquired customers currently exploring Youthnic',
        play: 'Order Journey Notifications & Feedback Survey',
      },
    };

    // ─────────────────────────────────────────────────────────────
    // 6. Report Distribution Schedule & Audit (NO daily/weekly crons)
    // ─────────────────────────────────────────────────────────────
    const lastDistribution = await prisma.emailLog.findFirst({
      where: { templateType: 'ANALYTICS_REPORT_DISTRIBUTION' },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        recipientEmail: true,
        recipientName: true,
        subject: true,
        status: true,
        createdAt: true,
        sentAt: true,
      },
    });

    const totalDistributionsCount = await prisma.emailLog.count({
      where: { templateType: 'ANALYTICS_REPORT_DISTRIBUTION' },
    });

    const distributionSchedule = {
      dailyReport: {
        name: 'Daily Operations & Territory Digest',
        cron: 'MANUAL',
        humanSchedule: 'On-demand manual trigger only (not auto-scheduled)',
        targetAudience: 'Operations, Logistics & Territory Leads',
        status: 'NOT_SCHEDULED',
      },
      weeklyReport: {
        name: 'Weekly Executive Strategic Summary',
        cron: 'MANUAL',
        humanSchedule: 'On-demand manual trigger only (not auto-scheduled)',
        targetAudience: 'Executive Leadership & Finance',
        status: 'NOT_SCHEDULED',
      },
      lastDistribution: lastDistribution
        ? {
            id: lastDistribution.id,
            recipient: lastDistribution.recipientEmail,
            name: lastDistribution.recipientName,
            subject: lastDistribution.subject,
            status: lastDistribution.status,
            timestamp: lastDistribution.sentAt || lastDistribution.createdAt,
          }
        : null,
      totalDistributionsCount,
    };

    return {
      success: true,
      timestamp: now.toISOString(),
      filters: {
        startDate: options.startDate || null,
        endDate: options.endDate || null,
        dateBasis,
        includeEmptyMonths,
      },
      excludedCounts: {
        exchanges: exchangeOrdersCount,
        exchangeQty: exchangeUnitsQty,
        exchangeReturns: exchangeReturnsCount,
        duplicateDrafts: duplicateDraftOrders.length,
      },
      kpis: {
        totalOrders: totalAllOrders,
        totalQty: totalUnitsQty,
        totalGrossRevenue,
        totalDiscounts,
        totalDeliveredOrders,
        totalDeliveredQty,
        totalDeliveredRevenue,
        totalOpenAmount,
        totalCollectibleAmount,
        totalBankReceived,
        totalReceivedPrepaid,
        totalReceivedCod,
        totalRefundsOnCollectible,
        totalGatewayFeesDeducted,
        totalPendingPayment,
        totalUnrefundedOnLostAmount,
        totalPrepaidOrders,
        totalCodOrders,
        prepaidRatio: totalAllOrders > 0 ? round1((totalPrepaidOrders / totalAllOrders) * 100) : 0,
        totalShippingSpend,
        totalForwardFreight,
        totalRtoFreight,
        totalReturnFreight,
        totalStatesCount: stateReport.length,
      },
      executiveInsights,
      accountStrategist: {
        totalCustomerAccounts,
        repeatCustomerAccounts,
        repeatCustomerRate,
        avgCustomerLtv,
        repeatRevenueShare,
        rfmSummary,
        topAccounts,
        pagination: {
          page,
          limit,
          totalFiltered: totalFilteredAccounts,
          totalPages,
        },
      },
      distributionSchedule,
      monthlyReport,
      courierReport,
      stateReport,
    };
  }

  /**
   * Distributes an analytics report via email with Youthnic styling and records an audit log.
   */
  async distributeAnalyticsReport(options: DistributeReportOptions) {
    const { recipientEmail, recipientName, reportType, scope, notes, senderEmail } = options;

    if (!recipientEmail || !recipientEmail.includes('@')) {
      throw new Error('A valid recipient email address is required for report distribution.');
    }

    const reportData = await this.computeComprehensiveAnalyticsReport();
    const generatedDateStr = new Date().toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });

    let subject = `Youthnic Executive Analytics Digest · ${generatedDateStr}`;
    let reportTitle = 'Executive Business Intelligence & P&L Digest';

    if (reportType === 'CUSTOMER_ACCOUNTS_DIGEST') {
      subject = `Youthnic Account Strategist & Customer LTV Report · ${generatedDateStr}`;
      reportTitle = 'Customer Accounts & RFM Expansion Analysis';
    } else if (reportType === 'TERRITORY_LOGISTICS_DIGEST') {
      subject = `Youthnic Geographic Territory & Courier Report · ${generatedDateStr}`;
      reportTitle = 'Territory Distribution & Courier Logistics Report';
    }

    const html = this.renderDistributionEmailHtml({
      reportTitle,
      subject,
      recipientName: recipientName || 'Executive Team',
      notes,
      senderEmail,
      reportData,
      reportType,
    });

    const emailRes = await resendService.sendEmail({
      to: recipientEmail,
      templateType: 'CUSTOM',
      subject,
      data: {
        orderName: 'ANALYTICS',
        customerName: recipientName || 'Executive Team',
        customHtml: html,
        badgeText: 'Analytics Distribution',
      },
    });

    if (emailRes.logId) {
      await prisma.emailLog.update({
        where: { id: emailRes.logId },
        data: {
          templateType: 'ANALYTICS_REPORT_DISTRIBUTION',
          htmlPreview: html,
          metadata: {
            reportType,
            scope: scope || 'ALL_CHANNELS',
            notes: notes || null,
            senderEmail: senderEmail || null,
            mode: emailRes.mode,
          },
        },
      });
    }

    logger.info('Analytics report distributed successfully', {
      recipientEmail,
      reportType,
      senderEmail: senderEmail || null,
      logId: emailRes.logId,
      mode: emailRes.mode,
    });

    return {
      success: true,
      logId: emailRes.logId,
      recipient: recipientEmail,
      senderEmail: senderEmail || null,
      reportType,
      status: emailRes.mode === 'SENT' ? 'SENT' : 'SIMULATED',
      message: `Analytics report successfully distributed to ${recipientEmail} (${emailRes.mode === 'SENT' ? 'Dispatched' : 'Logged & Simulated'}).`,
    };
  }

  /**
   * Retrieves queryable distribution audit trail
   */
  async getDistributionHistory(limit = 20) {
    const logs = await prisma.emailLog.findMany({
      where: { templateType: 'ANALYTICS_REPORT_DISTRIBUTION' },
      orderBy: { createdAt: 'desc' },
      take: Math.min(100, Math.max(1, limit)),
    });

    return logs.map((log) => ({
      id: log.id,
      recipientEmail: log.recipientEmail,
      recipientName: log.recipientName || 'Executive',
      subject: log.subject,
      status: log.status,
      resendId: log.resendId,
      errorMessage: log.errorMessage,
      htmlPreview: log.htmlPreview || null,
      metadata: log.metadata,
      createdAt: log.createdAt,
      sentAt: log.sentAt,
    }));
  }

  /**
   * Formats HTML email for report distribution (all user-provided & entity fields HTML-escaped)
   */
  renderDistributionEmailHtml(params: {
    reportTitle: string;
    subject: string;
    recipientName: string;
    notes?: string;
    senderEmail?: string;
    reportData: Awaited<ReturnType<AnalyticsService['computeComprehensiveAnalyticsReport']>>;
    reportType: string;
  }) {
    const { reportTitle, notes, senderEmail, reportData, reportType } = params;
    const { kpis, executiveInsights, accountStrategist, courierReport, stateReport } = reportData;

    const kpiCardsHtml = `
      <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom: 24px;">
        <tr>
          <td width="25%" style="padding: 6px;">
            <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; color: #64748b; font-weight: 700; text-transform: uppercase;">Gross GMV</div>
              <div style="font-size: 18px; font-weight: 800; color: #0f172a; margin-top: 4px;">₹${kpis.totalGrossRevenue.toLocaleString('en-IN')}</div>
              <div style="font-size: 10px; color: #64748b; margin-top: 2px;">${kpis.totalOrders} Orders · ${kpis.totalQty} Qty</div>
            </div>
          </td>
          <td width="25%" style="padding: 6px;">
            <div style="background: #ecfdf5; border: 1px solid #a7f3d0; border-radius: 8px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; color: #047857; font-weight: 700; text-transform: uppercase;">Realized Net Margin</div>
              <div style="font-size: 18px; font-weight: 800; color: #047857; margin-top: 4px;">₹${executiveInsights.realizedNetMargin.toLocaleString('en-IN')}</div>
              <div style="font-size: 10px; color: #047857; margin-top: 2px;">${executiveInsights.netMarginPercent}% margin</div>
            </div>
          </td>
          <td width="25%" style="padding: 6px;">
            <div style="background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; color: #1d4ed8; font-weight: 700; text-transform: uppercase;">Bank Received</div>
              <div style="font-size: 18px; font-weight: 800; color: #1d4ed8; margin-top: 4px;">₹${kpis.totalBankReceived.toLocaleString('en-IN')}</div>
              <div style="font-size: 10px; color: #1d4ed8; margin-top: 2px;">Pending ₹${kpis.totalPendingPayment.toLocaleString('en-IN')}</div>
            </div>
          </td>
          <td width="25%" style="padding: 6px;">
            <div style="background: #f5f3ff; border: 1px solid #ddd6fe; border-radius: 8px; padding: 12px; text-align: center;">
              <div style="font-size: 11px; color: #6d28d9; font-weight: 700; text-transform: uppercase;">Customer LTV</div>
              <div style="font-size: 18px; font-weight: 800; color: #6d28d9; margin-top: 4px;">₹${accountStrategist.avgCustomerLtv}</div>
              <div style="font-size: 10px; color: #6d28d9; margin-top: 2px;">${accountStrategist.repeatCustomerRate}% Repeat</div>
            </div>
          </td>
        </tr>
      </table>
    `;

    let specificSectionHtml = '';

    if (reportType === 'CUSTOMER_ACCOUNTS_DIGEST') {
      const topRows = accountStrategist.topAccounts.slice(0, 8).map(
        (a) => `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 8px; font-weight: 700; color: #0f172a;">${escapeHtml(a.name)}</td>
          <td style="padding: 8px; color: #64748b;">${escapeHtml(a.city)}, ${escapeHtml(a.state)}</td>
          <td style="padding: 8px; text-align: center;">${a.saleOrderCount} (${a.saleQty} qty)</td>
          <td style="padding: 8px; text-align: right; font-weight: 800; color: #047857;">₹${a.lifetimeGross.toLocaleString('en-IN')}</td>
          <td style="padding: 8px; font-size: 11px; color: #2563eb;">${escapeHtml(a.segment)}</td>
        </tr>
      `
      );

      specificSectionHtml = `
        <h3 style="font-size: 14px; font-weight: 800; color: #1e293b; margin: 18px 0 8px 0; text-transform: uppercase;">
          Top High-Value Customer Accounts
        </h3>
        <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 12px; border-collapse: collapse; margin-bottom: 20px;">
          <thead>
            <tr style="background: #f8fafc; border-bottom: 2px solid #e2e8f0; text-align: left;">
              <th style="padding: 8px;">Customer</th>
              <th style="padding: 8px;">Location</th>
              <th style="padding: 8px; text-align: center;">Sales (Qty)</th>
              <th style="padding: 8px; text-align: right;">Lifetime LTV</th>
              <th style="padding: 8px;">Cohort</th>
            </tr>
          </thead>
          <tbody>
            ${topRows.join('')}
          </tbody>
        </table>
      `;
    } else if (reportType === 'TERRITORY_LOGISTICS_DIGEST') {
      const stateRows = stateReport.slice(0, 8).map(
        (s) => `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 8px; font-weight: 700; color: #0f172a;">${escapeHtml(s.state)}</td>
          <td style="padding: 8px; text-align: center;">${s.orderCount} (${s.totalQty} qty · ${s.percentage}%)</td>
          <td style="padding: 8px; text-align: right; font-weight: 700;">₹${s.grossRevenue.toLocaleString('en-IN')}</td>
          <td style="padding: 8px; text-align: center; color: #1d4ed8;">${s.prepaidPercent}%</td>
          <td style="padding: 8px; text-align: center; color: ${s.rtoRate > 15 ? '#b91c1c' : '#64748b'};">${s.rtoRate}%</td>
        </tr>
      `
      );

      specificSectionHtml = `
        <h3 style="font-size: 14px; font-weight: 800; color: #1e293b; margin: 18px 0 8px 0; text-transform: uppercase;">
          Top Geographic Territories &amp; Demand Distribution
        </h3>
        <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 12px; border-collapse: collapse; margin-bottom: 20px;">
          <thead>
            <tr style="background: #f8fafc; border-bottom: 2px solid #e2e8f0; text-align: left;">
              <th style="padding: 8px;">State</th>
              <th style="padding: 8px; text-align: center;">Volume</th>
              <th style="padding: 8px; text-align: right;">Gross GMV</th>
              <th style="padding: 8px; text-align: center;">Prepaid %</th>
              <th style="padding: 8px; text-align: center;">RTO Rate</th>
            </tr>
          </thead>
          <tbody>
            ${stateRows.join('')}
          </tbody>
        </table>
      `;
    } else {
      const courierRows = courierReport.map(
        (c) => `
        <tr style="border-bottom: 1px solid #f1f5f9;">
          <td style="padding: 8px; font-weight: 700;">${escapeHtml(c.courierName)}</td>
          <td style="padding: 8px; text-align: center;">${c.totalOrders} (${c.totalQty} qty)</td>
          <td style="padding: 8px; text-align: right;">₹${c.totalCost.toLocaleString('en-IN')}</td>
          <td style="padding: 8px; text-align: right;">₹${c.avgPerOrderAmount}</td>
          <td style="padding: 8px; text-align: center; color: ${c.rtoPercent > 15 ? '#b91c1c' : '#64748b'};">${c.rtoPercent}%</td>
        </tr>
      `
      );

      specificSectionHtml = `
        <h3 style="font-size: 14px; font-weight: 800; color: #1e293b; margin: 18px 0 8px 0; text-transform: uppercase;">
          Courier Logistics &amp; Freight Audit
        </h3>
        <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 12px; border-collapse: collapse; margin-bottom: 20px;">
          <thead>
            <tr style="background: #f8fafc; border-bottom: 2px solid #e2e8f0; text-align: left;">
              <th style="padding: 8px;">Courier</th>
              <th style="padding: 8px; text-align: center;">Shipped (Qty)</th>
              <th style="padding: 8px; text-align: right;">Actual Freight</th>
              <th style="padding: 8px; text-align: right;">Avg / Ship</th>
              <th style="padding: 8px; text-align: center;">RTO %</th>
            </tr>
          </thead>
          <tbody>
            ${courierRows.join('')}
          </tbody>
        </table>
      `;
    }

    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 680px; margin: 0 auto; color: #1e293b;">
        <div style="border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 20px;">
          <div style="font-size: 12px; font-weight: 700; color: #2563eb; letter-spacing: 0.05em; text-transform: uppercase;">
            Youthnic Business Intelligence
          </div>
          <h1 style="font-size: 22px; font-weight: 900; color: #0f172a; margin: 4px 0 0 0;">
            ${escapeHtml(reportTitle)}
          </h1>
        </div>

        ${notes ? `<div style="background: #fffbeb; border-left: 4px solid #f59e0b; padding: 12px; margin-bottom: 20px; font-size: 13px; color: #92400e;"><strong>Executive Context:</strong> ${escapeHtml(notes)}</div>` : ''}

        ${kpiCardsHtml}
        ${specificSectionHtml}

        <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; margin-top: 24px; font-size: 12px; color: #64748b;">
          <div style="font-weight: 700; color: #0f172a; margin-bottom: 4px;">Youthnic Report Distribution</div>
          Sent on demand${senderEmail ? ` by ${escapeHtml(senderEmail)}` : ''}. All figures reconciled with PostgreSQL records (excluding exchange replacements &amp; duplicate drafts).
        </div>
      </div>
    `;
  }
}

export const analyticsService = new AnalyticsService();
