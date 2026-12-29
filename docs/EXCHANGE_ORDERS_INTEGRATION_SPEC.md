# Exchange Orders Integration Specification

## 1. Overview
In fashion e-commerce, customers frequently request a **size exchange** (e.g., Size M &rarr; Size L) rather than returning for a monetary refund. 

This document defines how **Shopify Youthnic OMS** orchestrates exchanges between:
1. **Shopify Admin GraphQL API**: Registers the reverse return (`returnCreate`) on the parent order and creates a companion **₹0 `<OrderID>-EX-FWD` Shopify Order** (`orderCreate` with `financialStatus: PAID`, `priceSet: 0.00`, `#CONFIRMED`, `#DISPATCH_THIS`) only after the original order's reverse pickup is done (in `ON_PICKUP` mode, default from `#26YOU6924` onward).
2. **Velocity / Delhivery Shipping**: Orchestrates the dual-movement logistics:
   - **Reverse Leg**: Pick up old item from customer's residence to Surat Warehouse (`WHGSYR`).
   - **Forward Leg (`<OrderID>-EX-FWD`)**: Placed into Youthnic **Ready to Dispatch** (`dispatch` tab, `#CONFIRMED` + `#DISPATCH_THIS`) once pickup completes so the warehouse dispatches via the standard courier workflow.
3. **Youthnic OMS Frontend & Backend**: Centralized order actions, pickup-gated Shopify order provisioning, Dispatch tab queueing, and dual-AWB tracking.

---

## 2. Shopify Integration Details

### 2.1 GraphQL `returnCreate` Mutation with `exchangeLineItems`
Shopify's modern Returns API natively handles exchanges via `exchangeLineItems` in the `ReturnInput` payload:

```graphql
mutation ReturnCreate($returnInput: ReturnInput!) {
  returnCreate(returnInput: $returnInput) {
    userErrors {
      field
      message
    }
    return {
      id
      status
      exchangeLineItems(first: 10) {
        nodes {
          id
          quantity
          variant {
            id
            title
            sku
          }
        }
      }
    }
  }
}
```

### 2.2 Payload Structure
```json
{
  "returnInput": {
    "orderId": "gid://shopify/Order/99101",
    "returnLineItems": [
      {
        "fulfillmentLineItemId": "gid://shopify/FulfillmentLineItem/101",
        "quantity": 1,
        "returnReason": "SIZE_TOO_SMALL",
        "returnReasonNote": "Customer requested size exchange to Size L"
      }
    ],
    "exchangeLineItems": [
      {
        "variantId": "gid://shopify/ProductVariant/5002",
        "quantity": 1
      }
    ]
  }
}
```

### 2.3 Automatic Shopify Behaviors
1. **Spawns New `FulfillmentOrder`**: Shopify creates an open fulfillment order specifically for the replacement item on the original order.
2. **Payment Preservation**: Because the exchange is 1:1 at equal price, no money is refunded and no new payment is collected.
3. **Fulfillment Update**: When the replacement package is manifested, calling `fulfillOrderOnShopify` marks the exchange `FulfillmentOrder` fulfilled with carrier `'Velocity'` and the replacement AWB.

---

## 3. Velocity Logistics Integration Details

### 3.1 Reverse Pickup Shipment API
- **Endpoint:** `POST https://shazam.velocity.in/custom/api/v1/reverse-order-orchestration`
- **Identifier:** `${order.shopifyOrderName}-EX-RET`
- **Destination:** Surat Warehouse (`WHGSYR`)
- **Action:** Assigns downstream courier (e.g. Ekart, Delhivery) for doorstep pickup. Returns reverse `awb_code`.

### 3.2 Forward Replacement Shipment API
- **Endpoint:** `POST https://shazam.velocity.in/custom/api/v1/forward-order-orchestration`
- **Identifier:** `${order.shopifyOrderName}-EX-FWD`
- **Origin:** Surat Warehouse (`WHGSYR`)
- **Payment Method:** `PREPAID` (`cod_collectible: 0`)
- **Action:** Velocity manifests forward replacement parcel, assigns best courier, and provides an official shipping label URL.

### 3.3 Dispatch Strategies
1. **ON_PICKUP (Default, from `26YOU6924-EX-FWD` onward)**:
   - Books only the reverse pickup initially and keeps `<OrderID>-EX-FWD` out of Shopify and out of the Dispatch tab until pickup is completed.
   - When Velocity webhook (`velocity-webhooks.ts`), Delhivery webhook / tracking poll (`applyReturnCarrierScan`), warehouse scan (`scanReturn` / `return-scan.service.ts`), or `syncPendingExchangeForwardOrders` catch-up confirms pickup (`PICKED_UP`, `IN_TRANSIT`, `RECEIVED`, `QC_PENDING`, `QC_APPROVED`), the system creates the ₹0 `<OrderID>-EX-FWD` order in **Shopify** (`orderCreate` at `0.00`, `PAID`, `#CONFIRMED`, `#DISPATCH_THIS`) and inserts/links it into OMS `DISPATCH_PENDING` (`dispatch` tab), moving `Return.exchangeForwardStatus` to `READY_FOR_DISPATCH`.
2. **IMMEDIATE (Opt-in)**:
   - Manifests the forward replacement parcel immediately, creates the ₹0 `<OrderID>-EX-FWD` order in Shopify (`orderCreate`), fulfills it with the manifested AWB, and records it in OMS (`DISPATCHED`).

---

## 4. OMS Database Schema Additions

In `prisma/schema.prisma`:

### Model `Return`
- `isExchange`: Boolean (true for exchange orders)
- `exchangeVariantId`: String? (Shopify Variant ID)
- `exchangeSku`: String? (Replacement SKU)
- `exchangeTitle`: String? (Replacement Size, e.g. "Size L")
- `exchangeForwardAwb`: String? (Forward replacement tracking AWB)
- `exchangeForwardShipmentId`: String? (Velocity shipment ID)
- `exchangeForwardStatus`: String? (`PENDING` | `DISPATCHED` | `IN_TRANSIT` | `DELIVERED`)
- `exchangeDispatchMode`: String? (`IMMEDIATE` | `ON_PICKUP`)
- `exchangeLabelUrl`: String? (PDF label download URL for forward replacement)

### Enum `OrderStatus`
- Added `EXCHANGE_REQUESTED`.
- Added to `OMS_OWNED_ORDER_STATUSES` to prevent Shopify sync race conditions.

---

## 5. API Endpoints

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/orders/:id/exchange-options` | Returns line items with sibling product variant sizes from Shopify GraphQL. |
| `POST` | `/api/orders/:id/exchange` | Orchestrates size exchange (reverse pickup + forward replacement + Shopify registration). |
| `POST` | `/webhooks/velocity` | Receives carrier tracking events; triggers automatic forward dispatch when `ON_PICKUP` reverse parcel is scanned. |

---

## 6. Frontend UI
1. **Shipment Actions Bar & More Actions Menu**:
   - "Exchange Size" button appears on delivered orders.
   - "Exchange order" option added inside the **More actions** dropdown on Order Detail (/orders/:id), with status guard informing operators if the forward parcel is awaiting delivery.
2. **ExchangeModal**: Interactive modal allowing selection of item, size selector chips, reason, carrier, and dispatch strategy.
3. **ActiveExchangeCard**: Dedicated status card displaying dual tracking pills:
   - Reverse Pickup AWB (Track Reverse)
   - Replacement Forward AWB (Track Forward + Print Label)

---

## 7. Streamlined Bulk Action Toolbar (Orders List)

The bulk action toolbar on `/orders` has been streamlined to prevent clutter, reduce redundant popups, and focus on essential high-volume warehouse operations:
- **Dispatch**: Real-time sequential dispatch with carrier priority and automatic routing.
- **DL Labels**: Consolidated 4R thermal shipping labels file download.
- **DL Labels+ Invoice**: Alternating labels + GST invoices file download.
- **DL Invoices**: Single consolidated GST invoice download (merged redundant individual invoice generator).
- **Schedule Pickup**: Next-day warehouse forward pickup request with Delhivery.
- **Confirm COD**: Bulk verification and confirmation for unconfirmed COD orders.
- **Export**: Selected orders CSV export.
- **Verify Payments**: Payment gateway verification for selected orders.
- *Removed redundant actions*: `Print Labels 4R` (redundant preview), `Print Label+Inv SEQ` (redundant preview), `Invoices GST` (merged into `DL Invoices`), `Picklist SKUs`, `Pack (ZIP)`, and `Get AWBs` (retained in header).

---

## 8. Financial Exclusion & WhatsApp Creation Notification (Updated 2026-12-29)

1. **Not counted as expected payment or revenue (PR #146, `e9d0e56`):**
   - Exchange replacement orders (`paymentMethod === 'EXCHANGE'`, `/^EX-FWD-/`, `/-EX-FWD$/i`, `EXCHANGE_FORWARD` tag) return `state: 'NOT_A_SALE'` and `pending: []` in `src/modules/orders/order-tabs.ts:accountsStatus()`.
   - Excluded via `isExchangeReplacement()` from `GET /api/accounts/overview` → `deliveredUnremitted`, `gmail-settlement.service.ts` → `unsettledPrepaidOrders`, and `src/routes/api-dashboard.ts` (`saleOrders` / `saleShipments` for revenue, AOV, COD/prepaid splits, `otherOrders`, geographic revenue, unverified payment alerts, and COD collected/remitted totals) while remaining visible in operational queues (Dispatch, Transit, NDR, Delivered).
   - `OrderPaymentEvidence.tsx` and `OrderMoneyCard.tsx` render **`Exchange replacement (₹0)`**, **`Not a sale`**, and **`No payout due`** instead of `Pending` / `Awaiting gateway payout`.
2. **Creation WhatsApp template (PR #147, `eb429cf`):**
   - `notificationEngine.notifyReturnInitiated()` dispatches `EXCHANGE_CREATED` → approved `UTILITY` / `GREEN` template **`youthnic_exchange_created`** (Meta `2008153870143877`, 5 body vars: first name, parent order #, item SKU, exchange details, reverse AWB).
   - Includes **2 Click Tracker URL CTAs**: `Track Return` (index 0) and `Track Exchange` (index 1, forward AWB tracking URL if booked, else permanent Youthnic portal URL `/r/o.<orderId>.<hmac>`). `kwikengage.service.ts` never falls back from `exUrl` to `retUrl`; `notifyReturnInitiated()` only falls back to `returnTrackUrl` when neither a forward AWB nor `RETURN_PORTAL_SECRET` is set.
   - In `IMMEDIATE` mode with a booked forward AWB, `exchangeDetails` appends `Already dispatched (AWB <fwdAwb>)`. See `docs/KWIKENGAGE_WHATSAPP_INTEGRATION.md`.
