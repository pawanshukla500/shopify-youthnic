# OMS Guru order-stage sync (Youthnic)

**Last Verified**: 2026-12-18

## Goal

Staff process each order once in Youthnic. OMS Guru’s native Shopify channel
order should show the matching stage and tracking without a second packing pass.

## Stage mapping

| Youthnic event | Expected OMS Guru stage | Code |
|---|---|---|
| Shopify import → New Order | New | 16 |
| Order manually confirmed (`#CONFIRMED` for prepaid; `#CONFIRMED`, `COD_CONFIRMED`, `Confirmed` for COD) → Ready to Dispatch | Packed | 9 |
| Dispatch succeeds, Delhivery/Velocity AWB saved → Ready to Ship | Ready To Ship | 1 |
| Carrier pickup / movement confirmed | InTransit | 18 |

InTransit is **not** written by Youthnic. It is confirmed from OMS Guru’s
carrier tracking import after real pickup/movement.

If OMS Guru is already at a later valid stage, Youthnic preserves it and only
reconciles conflicting tracking details.

## Verified API contract (`https://client.omsguru.com`)

Credentials (server-side only; never log or commit values):

| Env | Use |
|---|---|
| `OMSGURU_TOKEN` | `Authorization: Bearer <token>` |
| `OMSGURU_CID` | `Oms-Cid` header |
| `OMSGURU_WAREHOUSE_ID` | Warehouse scope (pack_logs) |
| `OMSGURU_WAREHOUSE_NAME` | Match check (default `DEFAULT 33299`) |
| `OMSGURU_CHANNEL_ID` | Optional fixed Shopify channel id (`43072` = VB EXPORT - Shopify) |

| Operation | Role |
|---|---|
| `POST /order_api/order_details` | Single-order lookup. Form body with **exactly one** of `order_id`, `sub_order_id`, or `id`. Live check: `order_id=26YOU6825` (no leading `#`) returns the Shopify channel order. |
| `GET /order_api/list_channels` | Resolve Shopify channel/company. |
| `GET /order_api/warehouses` | Resolve warehouse list. |
| `POST /order_api/pack_logs` | Packing evidence list. Live: requires `warehouse_id`. |
| `POST /order_api/orders` | List endpoint; required params not fully documented in open API (still returns Missing Param for common date/page combos). |
| `POST /order_api/create_order` | **Offline/custom channels only.** Must never be used for native Shopify orders (duplicate OMS records). |

Rate limit: 60 requests / 5 minutes / client. Client honors `Retry-After` on 429.

### Write capability gap (blocker)

SwaggerHub-style public API v1.0.1 and live probes of pack / ready-to-ship /
update_awb / dispatch paths return **Invalid API Details** (no supported write).

**Blocked capabilities OMS Guru must provide for full automation:**

1. `pack_existing_shopify_order_to_status_9` — move matched Shopify sub-orders to Packed (9) without creating a new order.
2. `ready_to_ship_existing_shopify_order_to_status_1_with_external_awb` — set Ready To Ship (1) with externally booked Delhivery/Velocity AWB, courier, tracking URL, shipment timestamp.
3. `attach_external_delhivery_awb_to_shopify_channel_order` — attach AWB only to covered line items / sub-orders.

Until those exist, Youthnic:

- matches and verifies via `order_details`
- records per-order history (Account trail `OMSGURU_SYNC` + `additionalDetails.omsGuru`)
- marks unsupported transitions `BLOCKED_WRITE`
- retries on cron (`CRON_OMSGURU_SYNC`, default every 10 minutes)
- if OMS Guru later shows the stage/AWB via Shopify fulfillment import, marks `VERIFIED`

Shopify fulfillment from Youthnic dispatch remains the supported **tracking
broadcast** path. OMS Guru may import that AWB through its Shopify channel;
Youthnic confirms with read-back, never by creating a second OMS order.

## Matching rules

- Link `shopifyOrderName` ↔ `channel_order_id` (normalize optional `#` only for compare).
- Keep `channel_sub_order_id` list for split / partial shipments.
- Require Shopify channel + configured warehouse before treating a match as actionable.
- Ambiguous or missing matches stay `PENDING_MATCH` with a visible reason.
- Conflicting remote AWB → `CONFLICT` (no second booking).

## Idempotency

- Dispatch still owns carrier booking locks (`dispatchLockedAt`).
- OMS Guru actions key trail rows by `transition:outcome:maskedAwb|lastId`.
- Retries / double clicks re-read remote state; they do not call `create_order`.

## App hooks

| Trigger | Source |
|---|---|
| `shopify_import` / `ready_to_dispatch` | Order sync + Shopify webhook |
| `dispatch_awb` | After successful `dispatchClaimedOrder` |
| `tracking_in_transit` | Tracking service on PICKED_UP / IN_TRANSIT |
| `cron_retry` / `manual_retry` | Scheduler + `POST /api/orders/:id/omsguru/sync` |

Read status: `GET /api/orders/:id/omsguru` (AWB masked).

## Live order #26YOU6825 (processed 2026-12-11)

| Step | Youthnic | OMS Guru `order_details` |
|---|---|---|
| Before | `NEW`, COD, tags `COD, GoKwik`, no AWB | Matched `channel_order_id=26YOU6825`, channel VB EXPORT - Shopify, warehouse DEFAULT 33299, status **New**, sub-order `51048257749191`, no AWB |
| Import match | `MATCHED` | Still **New** (expected) |
| COD confirm → Ready to Dispatch | `DISPATCH_PENDING` + tags `COD_CONFIRMED`, `Confirmed` | Pack write → **BLOCKED_WRITE** (`pack_existing_shopify_order_to_status_9`); still **New** |
| Dispatch | Carrier **Velocity**, AWB booked, local `DISPATCHED` / shipment `CREATED`, Shopify fulfillment pushed | RTS write → **BLOCKED_WRITE** (`ready_to_ship_..._with_external_awb`); still **New**, no tracker |
| AWB match | Local AWB present (masked in logs/history) | **No AWB** on OMS Guru after dispatch + short wait |

Script: `npx tsx scripts/process-26you6825.ts` (masks AWB). Shopify fulfillment is the only supported outbound tracking path until OMS Guru exposes pack/RTS/external-AWB writes.

## Inbound external OMS & Velocity reconciliation

When an order is processed outside Youthnic OMS (for example via Shopify Admin, OMS Guru, Velocity panel, or Delhivery ONE):

1. `orderService.fetchAndReconcileOrderFulfillment` checks OMS Guru `order_details` (Step 0, including item-level `order_items[].shipment_tracker` / `shipping_company`) alongside Shopify fulfillments (Step 1), Delhivery API (Step 2), and Velocity API via `velocityService.findShipmentForReconciliation` + `syncSingleOrderVelocityDetails` (Step 2.5) + OMS Guru `shipment_tracker` fallback (Step 2.8), and pushes unfulfilled live local AWBs back to Shopify (Step 3). Live `CANCELLED` / `ERROR` local rows do not block adoption of a fresh external AWB.
2. `orderService.reconcilePendingChannelOrders` matches open unlinked orders across Delhivery ONE, flat/JSON:API Velocity shipments (`extractVelocityShipmentOrderIds`: `display_id`, `external_id`, `order_id`, `channel_order_id`, `reference_number`, `reference_id`), and OMS Guru `lastId` / `channelSubOrderIds`, skips cancelled Velocity shipments, updates `fulfillmentStatus = 'fulfilled'` in Postgres, and runs per-order reconciliation on remaining unmatched orders.
3. **Pre-dispatch external booking guard**: `orderService.dispatchClaimedOrder` checks OMS Guru (`syncOrder`), Shopify live fulfillments (`fetchOrder`), Velocity (`findExistingShipment` when courier is Velocity, plus `findShipmentForReconciliation` across all carriers), and Delhivery ONE (`fetchPackagesByRefIds`), adopting any existing external AWB rather than double-booking.
4. **OMS Guru & Velocity tracking parity**: `omsGuruSyncService.retryPending()` continues polling open orders without a local `waybillNumber` even after `MATCHED` at `New (16)`, auto-triggering `fetchAndReconcileOrderFulfillment` when `shipmentTracker` appears. `trackingService.syncAllTracking()` polls active Velocity / `shipfastt` / `VEL*` / `SF*VE` shipments via chunked `trackShipmentsBulk` + `applyVelocityTrackingUpdate` (ignoring synthetic `in_transit` fallbacks via `hasRealVelocityTrackingData`), updating `Order.status`, `deliveredAt`, `codCollected`, `TrackingLog`, `labelUrl`, notifications, and OMS Guru `tracking_in_transit`.
5. `GET /api/orders/:id/omsguru` exposes `shopifyOrderNumber`, `shopifyFulfillmentStatus`, `velocityEnabled`, and `awbGenerated` alongside OMS Guru stage/tracker fields, rendered in `frontend/src/components/OrderOmsGuru.tsx` on both **Shipment** and **Details** tabs of `OrderDetail`.

## Code

- `src/modules/omsguru/omsguru.client.ts`
- `src/modules/omsguru/omsguru-sync.service.ts`
- `src/modules/omsguru/omsguru.types.ts`
- `src/modules/orders/order.service.ts` (`reconcilePendingChannelOrders`, `fetchAndReconcileOrderFulfillment`, `dispatchClaimedOrder`, `hydrateExternalShipmentDetails`)
- `src/modules/velocity/velocity.service.ts` (`extractVelocityShipmentOrderIds`, `hasRealVelocityTrackingData`, `findShipmentForReconciliation`)
- `src/modules/tracking/tracking.service.ts` (`syncAllTracking`, `applyVelocityTrackingUpdate`, `syncShipmentTracking`)
- `frontend/src/components/OrderOmsGuru.tsx`
- Tests: `tests/omsguru-sync.spec.ts`, `tests/external-fulfillment-reconciliation.spec.ts`, `tests/anywhere-sync-and-velocity-tracking.spec.ts`
