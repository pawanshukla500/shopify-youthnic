import { api } from './api'

/**
 * Lightweight GraphQL client mirroring Saleor's `/graphql/` transport.
 * Reuses the authenticated axios client so Firebase Bearer tokens attach automatically.
 */
export async function gqlRequest<TData = any>(
  query: string,
  variables?: Record<string, unknown>,
  operationName?: string
): Promise<TData> {
  const res = await api.post('/graphql', { query, variables, operationName })
  if (Array.isArray(res.data?.errors) && res.data.errors.length > 0) {
    throw new Error(res.data.errors[0]?.message || 'GraphQL request failed')
  }
  return res.data?.data as TData
}

export const DASHBOARD_SUMMARY_QUERY = `
  query DashboardSummary($period: String) {
    dashboardSummary(period: $period) {
      totalOrders
      pendingDispatch
      inTransit
      delivered
      openReturns
      openTickets
      urgentTickets
      totalRevenue
      codOrders
      prepaidOrders
    }
  }
`

export const ORDERS_LIST_QUERY = `
  query OrdersList($search: String, $status: String, $first: Int, $skip: Int) {
    orders(search: $search, status: $status, first: $first, skip: $skip) {
      id
      shopifyOrderName
      customerName
      customerEmail
      customerCity
      customerState
      totalAmount
      currency
      paymentMethod
      financialStatus
      status
      hasUrgentSupport
      supportFlag
      createdAt
      shipment {
        waybillNumber
        courier
        status
      }
    }
  }
`

export const ORDER_DETAIL_QUERY = `
  query OrderDetail($id: Int!) {
    order(id: $id) {
      id
      shopifyOrderId
      shopifyOrderName
      customerName
      customerEmail
      customerPhone
      customerAddress
      customerCity
      customerState
      customerPincode
      totalAmount
      totalShipping
      totalDiscounts
      totalTax
      currency
      paymentMethod
      financialStatus
      status
      tags
      hasUrgentSupport
      supportFlag
      refundRrn
      refundArn
      createdAt
      items {
        id
        sku
        title
        variantTitle
        imageUrl
        quantity
        price
      }
      shipment {
        waybillNumber
        courier
        status
        trackingStatus
        trackingLocation
      }
      returns {
        id
        returnStatus
        refundStatus
        isExchange
        returnWaybillNumber
        carrier
        refundAmount
        refundRrn
        refundArn
        refundDetails {
          method
          masked
          updatedAt
        }
      }
    }
  }
`
