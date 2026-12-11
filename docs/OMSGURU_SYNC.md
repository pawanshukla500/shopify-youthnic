# OMS Guru order-stage sync (Youthnic)

**Last Verified**: 2026-12-11

Official reference: [SwaggerHub elements view](https://app.swaggerhub.com/apis-docs/ketan9/OMSGuruAPI/1.0.1?view=elementsDocs)
and its [complete OpenAPI source](https://api.swaggerhub.com/apis/ketan9/OMSGuruAPI/1.0.1).

## Goal

Staff process each order once in Youthnic. OMS Guru’s native Shopify channel
order should show the matching stage and tracking without a second packing pass.

## Stage mapping

| Youthnic event | Expected OMS Guru stage | Code |
|---|---|---|
| Shopify import → New Order | New | 16 |
| Order enters Ready to Dispatch (prepaid / COD confirmed) | Packed | 9 |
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
| `POST /order_api/pack_logs` | Packing evidence list, not a packing write. Requires `start_date`, `end_date` (Unix seconds, at most 45 days apart) and `warehouse_id`; optionally `channel_company_id`. Client defaults to seven days; diagnostic also scopes the Shopify channel. |
| `POST /order_api/orders` | Read/filter endpoint. Requires `start_order_date`, `end_order_date` (Unix seconds, at most 45 days apart), `warehouse_id`, `status_id`; optional `channel_id`, `last_id`, `limit`. Complete documented requests were verified live. |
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
- Every returned line must identify the requested channel order; missing or conflicting identities are not matches. Warehouse names must match exactly (case-insensitive), and the channel must identify Shopify under VB EXPORT.
- Orders not imported yet stay `PENDING_MATCH`; incomplete or conflicting identities are `CONFLICT`, with a visible reason.
- Conflicting remote AWB → `CONFLICT` (no second booking).
- Ready To Ship and InTransit verification both require a nonempty remote AWB matching the local AWB. Unknown line stages prevent whole-order verification.
- Manual/cron reconciliation derives the expected stage from the current local order. Retry counters count only `MATCHED`/`VERIFIED` as successful; blocked writes and conflicts remain pending. A changed local stage or AWB is rechecked even after an earlier successful match.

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

## Code

- `src/modules/omsguru/omsguru.client.ts`
- `src/modules/omsguru/omsguru-sync.service.ts`
- `src/modules/omsguru/omsguru.types.ts`
- Tests: `tests/omsguru-sync.spec.ts`

## API verification and regression checks — 2026-12-11

Run `npm run omsguru:check -- 26YOU6825` (replace the argument with an existing
Shopify order name). `scripts/check-omsguru-access.ts` uses the app's real client
and configured credentials; it only calls read APIs and never touches the database,
creates an order, packs a parcel or books a carrier. It exits nonzero on failed
checks and does not print credentials, raw tracking references or customer details.

Live results after request/reconciliation fixes:

- `GET /order_api/list_channels`: passed; VB EXPORT - Shopify, channel `43072`.
- `GET /order_api/warehouses`: passed; DEFAULT 33299, warehouse `6688`.
- `POST /order_api/order_details`: passed for `26YOU6825`; still **New**, no remote AWB.
- `POST /order_api/pack_logs`: passed with configured warehouse; 50 evidence rows returned (not a packing write, nor proof this particular order was packed).
- Read-only app database comparison: `#26YOU6825` is `DISPATCHED`, shipment `CREATED`, courier Velocity, local AWB present; stored OMS Guru outcome `BLOCKED_WRITE`, observed stage New.

Request regressions now cover bearer/client headers, normalized form bodies,
exactly one nonblank identifier, numeric/string vendor errors under HTTP 200,
explicit null order data, and transient HTTP 503 retry. Reconciliation tests
reproduced false-success cases before the fixes and passed afterwards.

Validation: `npm test` passed **827 tests across 77 files** (45 OMS Guru tests);
`npm run build` and `npm --prefix frontend run build` passed. Coverage percentages
were not measured because `@vitest/coverage-v8` is not installed; no dependency was
added. Backend has no configured lint script.

**Acceptance: read access verified; full stage/AWB synchronization remains blocked.**
No supported pack/RTS/external-AWB write contract was found during this check;
no guessed write endpoints or duplicate Shopify orders were used. These local
fixes must be reviewed/deployed before they affect production behavior.

## Contract alignment and order layout — 2026-12-11

The full request/response schemas were inspected, not just operation names:

- `OrderItem.status`, `Order.shipping_company` and `Order.shipment_tracker` are response fields; there is no corresponding sales-order update request in the published contract.
- `orders.status_id` is a read filter, not a mutation. `pack_logs` and `picklists` list records rather than creating them.
- `create_order` only supports Offline/Custom/POS channels (`-2.3` rejects other channel types). It rejects duplicate order/item identifiers (`-2.2`); it is not an upsert or a Shopify-stage workaround.
- `update_purchase_order` updates a supplier PO, not a customer sales order.
- Authentication requires both Bearer authorization and `Oms-Cid`. The published shared bucket holds 60 credits and refills one every five seconds. The existing conservative client limiter remains in place.

Contract corrections: packing logs now include validated Unix-second date bounds
(seven-day default, 45-day maximum). The diagnostic first verifies the Shopify
channel and applies its `channel_company_id`, with a first-page-only count.
Status parsing recognizes compact/spaced/underscore forms including ReadyToShip,
Pending and Delivered, plus documented return/cancellation codes. Delivery is
later forward progress; return/cancellation branches are not. Unknown states
remain unverified.

`GET /api/orders/:id/omsguru` now also exposes `expectedStatus`,
`expectedStatusCode`, `verified` and `awbMatch`; the manual check response uses the
same presentation. `verified` compares the current expected stage and any required
AWB, not just an earlier `MATCHED`/`VERIFIED` label. An unchecked AWB is distinct
from a known missing remote AWB. Evidence responses and new conflict history mask
tracking references. Manual checks and cron reuse the same stage selector,
including Out for Delivery and Delivered.

The Order Overview has a dedicated OMS Guru panel (`OrderOmsGuru.tsx`): expected
versus observed stage, masked local/remote AWBs, courier/channel/warehouse, last
check, and expandable recent history. Check again calls the existing reconciliation
route. Loading, disabled, unchecked, pending, conflict, error, blocked and verified
states are distinct; HTTP success alone never becomes a successful-update message.
Normal shipment tracking displays are unchanged. The panel uses existing theme
tokens and stacks at narrow widths.

Additional investigation and live evidence:

- Inspected the signed-in OMS Guru settings and Shopify channel `43072` through native browser accessibility. Observed order-import settings, but no supported stage/AWB write contract. No account settings were saved.
- Browser page attachment was refused for missing host authorization. No cookies were exported, permissions changed, or browser-authenticated write requests replayed.
- Safe GETs to the observed account settings/edit pages using Order API credentials yielded HTTP 302/403 HTML responses, not an authenticated JSON write API. These results are not evidence of an available private API.
- Correctly date/channel-scoped diagnostic: channel and warehouse verified; `26YOU6825` still **New**, no remote AWB; packing-log first page **0** for the last seven days.
- Exercised the real app sync service against the known database order and live OMS Guru, not just mocks. Result: expected **Ready To Ship**, observed **New**, `BLOCKED_WRITE`, `MISSING_REMOTE`, `verified: false`. The app's reconciliation JSON/history was saved; no order status, carrier booking, inventory or OMS Guru record was changed. The deduplicated account-trail insert hit an existing unique key and was handled by the existing trail code.

Validation: **855 tests across 78 files passed**; backend and frontend builds
passed. The actual React panel rendered in an isolated seeded-query harness for
blocked, disabled and verified states. This is not browser interaction or
responsive screenshot acceptance; those remain unverified. Coverage percentages
and backend lint remain unavailable with the current tooling.

**Goal remains OPEN:** automatic app → OMS Guru Ready-to-Ship/AWB updates have
not been achieved. The implementation above is contract correction and honest
reconciliation/presentation, not a substitute for the missing write capability.
This change is proposed for PR review; it has not been deployed.
