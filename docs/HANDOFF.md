# Shopify OMS — System Handoff & Operational State

> **Last Verified**: 2026-12-29 (COD refund page: no phone digits, UPI name lookup, link only to the order's own contacts, new layout)  
> **Repository**: [pawanshukla500/shopify-youthnic](https://github.com/pawanshukla500/shopify-youthnic) (Branch: `main`)  
> **TaskFlow Pro Project**: `Shopify Youthnic OMS` (`a7f820cb-4885-486d-92d2-c8e4a63054f4`)  
>
> **OMS Guru**: match + stage audit (`docs/OMSGURU_SYNC.md`); pack/RTS writes blocked on public API. Live `#26YOU6825` dispatched in Youthnic; OMS Guru stayed New.  
> **Deploy note**: production DB already has `AdditionalShipment` (2 rows). Schema must keep that model or `prisma db push` refuses without `--accept-data-loss`.  

---

## 1. System Overview

Automated Order Management System for **youthnic2024.myshopify.com** (Brand: Youthnic).

- **Backend**: Node.js 20 + Express + TypeScript + Prisma 5.22 + PostgreSQL 17 (in `src/`, port 3000)
- **Admin Panel**: React 18.3.1 + Vite 6 + TypeScript + Tailwind CSS v4 + React Query 5 + React Router 7 (in `frontend/`, port 5173, production build in `frontend/dist`)
- **Integrations**:
  - **Shopify Admin API**: Automated order synchronization, fulfillments, refunds, and webhooks via Dev Dashboard App client credentials.
  - **Delhivery Express B2C**: Channel dispatch (`youthnic2024`), shipment generation, thermal 4R labels, tracking status, NDR workflow, and return pickups.
  - **Firebase Storage & Auth**: Strict token verification on protected endpoints, mirroring of shipping labels, proof-of-delivery (POD) images, QC sorter images, and CDN-hosted email assets.
  - **Resend**: Transactional emails with modern Youthnic branding using unified **`Youthnic <contact@youthnic.com>`** (`syncWhatsApp: false` prevents duplicate WhatsApp sends).
  - **Support Gmail OAuth (`contact@youthnic.com`)**: Two-way `gmail.readonly` + `gmail.send` thread sync/replies in Support Desk (never via Resend), backed by Meta Muse 3-agent pipeline (`src/modules/ai/support-agent-pipeline.ts`) and 30-day Cloud Firestore / RTDB learning memory (`src/modules/ai/firebase-learning-store.service.ts`).
  - **KwikEngage WhatsApp**: 13/13 approved `UTILITY` (`GREEN`) templates incl. Click Tracker 1-CTA & 2-CTA buttons (`docs/KWIKENGAGE_WHATSAPP_INTEGRATION.md`).
  - **Payment Gateways**: Detection of PhonePe, GoKwik, and Easebuzz transactions via Shopify payment data + automated Easebuzz Gmail settlement ingestion.

---

## 2. Infrastructure & Deployment

- **Database**: Hostinger VPS `1845788` (`200.141.1.119`), PostgreSQL 17 in Docker (`postgresql-6k6a`), port `5433`, database `shopify`, user `pawanshukla`.
- **Delhivery Warehouse**: `Surat Warehouse` (facility `INGJBABS`), 7004 Hi-tech Textile Centre (HTC Market - 1), Surat, Gujarat 395002.
- **Production CI/CD**:
  - `.github/workflows/pull-request.yml`: Runs `npm test` (90 Vitest files / 953 tests), `npm run build`, frontend build, Playwright Order Workspace check, and Docker builder validation on every PR.
  - `.github/workflows/deploy.yml`: Automatically pushes Prisma schema (`prisma db push --accept-data-loss`) before building and deploying to production.
- **Version Control**: Git repository initialized, tracked on `origin/main` at `pawanshukla500/shopify-youthnic`.

---

## 3. Verified Development Milestones (PR #1 through PR #12)

1. **Shipping Label Resiliency (PR #4, #6, #12)**:
   - Thermal 4R (`4 in × 6 in` / `100 mm × 150 mm`) format pinned and verified via unit tests.
   - Dynamic extraction supporting Delhivery's varied API response shapes (`packages_found` array, `packages` object, or root URL).
   - Instant HTML thermal-ready printable fallback if Delhivery's external PDF link returns 404.
   - Branded with the horizontal Youthnic logo, routing codes, and barcode.

2. **Dispatch State Machine & Order Promotion (PR #11)**:
   - When a Delhivery AWB is generated, order status moves immediately from `DISPATCH_PENDING` to `DISPATCHED`.
   - Shipment status transitions to `IN_TRANSIT` (or `AWB_ASSIGNED`), and `dispatchedAt` is stamped for audit logging.
   - Scheduled tracking cron polls `PENDING`, `CREATED`, and `IN_TRANSIT` shipments to maintain real-time status.

3. **Youthnic Brand Migration & Email Engine (PR #8, #9, #10)**:
   - Replaced generic notifications with Youthnic branded transactional emails.
   - Sender badges standardized to lowercase addresses (`delivery@youthnic.com`, `returns@youthnic.com`, `refunds@youthnic.com`, `support@youthnic.com`; *superseded 2026-12-26 by unified `Youthnic <contact@youthnic.com>`*).
   - Youthnic logo hosted on Firebase Storage (`public/youthnic-logo.png`) preventing base64 inline image blocking in desktop email clients (Outlook/Mac Mail).
   - Monospace font stack (`JetBrains Mono`, `SF Mono`, `Menlo`, `Consolas`) applied to tracking numbers.

4. **Package Dimension Optimization (PR #8)**:
   - Package dimensions sent on every Delhivery shipment to minimize logistics freight charges:
     - Single item: `22 × 20 × 3 cm`
     - Multi item (2+ unique lines): `22 × 20 × 5 cm`
     - Declared weight: `500 g` (caps freight at base slab).

5. **Cloud Document Mirroring (PR #5)**:
   - Added `delhivery-document-fetcher.service.ts` to automatically fetch and archive Delhivery POD images, QC sorter images, and shipping labels directly to Firebase Storage (`shipments/<waybill>/...`).

6. **Floating Bulk-Action Toolbar (PR #7)**:
   - Redesigned the floating bulk action bar on `/orders` with clean visual hierarchy, clear selection counts, and streamlined dispatch/label actions.

7. **End-to-End HTTPS & Security (PR #3)**:
   - Server-side and client-side 301 HTTPS redirects, `upgrade-insecure-requests` CSP header, and strict Firebase auth token verification.

8. **External Fulfillment Sync, Live Delhivery Tracking & Direct Label/Invoice Downloads (PR #13)**:
   - Ingests fulfillments executed externally (on Shopify admin, 3PL, etc.) and immediately triggers live tracking sync with Delhivery API in the background.
   - Added rich "Live Delhivery Tracking & Parcel Journey" UI panel with 5-stage transit stepper (`Manifested` → `Picked Up` → `In Transit` → `Out for Delivery` → `Delivered`), live telemetry refresh button, NDR alerts, and scan events timeline.
   - Added direct file download for shipping labels without opening in a new tab (`GET /api/orders/:id/label/download` & `POST /api/orders/bulk-labels/download`).
   - Combined single & bulk download/print sequenced strictly as: **Order 1 Label → Order 1 Invoice → Order 2 Label → Order 2 Invoice...** formatted with thermal 4R and A4 page breaks.
   - Completed all official Delhivery requirement documents (`Scan Push`, `EPOD`, `QC Image`, `Sorter Image`) for profile `fa5d92-VBEXPORT-do` (V B EXPORT) in `C:\Users\Pawan Shukla\Desktop\Delhivery Docs\`.
   - Documented full integration specification in [`docs/DELHIVERY_INTEGRATION_SPEC.md`](DELHIVERY_INTEGRATION_SPEC.md).

9. **Velocity Label Fetch (2026-11-18)**:
   - Velocity `label_url` values are signed S3 links that expire (a 4-week-old one returned 403). `velocityService.fetchOfficialLabelPdf` skips an expired stored link and downloads the freshly signed `tracking_data.label_url` from `POST /custom/api/v1/order-tracking`, then saves it back to `Shipment.labelUrl`.
   - Removed the `order-details` and `shipments` label probes: live, `order-details?awb=` returned 404 and the shipments list has no `label_url`.
   - The label routes no longer redirect to a stale stored link when the fetch fails; they show the "label pending" page (or 404 JSON for downloads).
   - `updateShipmentCourier` clears `labelUrl` instead of storing the tracking-page URL in it (tracking links come from `getTrackingUrl`).
   - Velocity's API has no per-order customer tax invoice (none in its API docs or live responses), so invoices stay generated by `invoice.service.ts`.

10. **Velocity-Style 4x6" Tax Invoice (2026-11-19)**:
   - The invoice now follows the Velocity panel's invoice layout (logo + "Tax Invoice", Invoice/Order meta grid, Shipping Address and From cards, navy item table with Amount / Discount / GST / Amount, Total / Payment Received / Total Payment Due, amount in words), kept at 4x6" (100mm x 150mm) so Label -> Invoice still prints on the thermal printer.
   - `invoiceService.buildInvoiceData` is the single source of invoice numbers for both the HTML invoice and the PDF (`create4x6InvoicePdf`). Order-level discounts are spread across lines by value so the lines add up to the order total; shipping is its own row. Payment status comes from Shopify `financialStatus` (paid / refunded / partially refunded count as received; pending and other unpaid statuses, and COD until Shopify marks it paid, show Rs.0 received and the full amount due).
   - GST stays 5% inclusive with HSN 6204; up to 4 item rows fit, the rest are summarised in one line. The PDF prints "Rs." because the built-in PDF font has no rupee glyph.

11. **Workflow Designer replaces Workflow Trees (2026-11-19)**:
   - `/workflows` is now a node-based designer built on `sequential-workflow-designer` (+ `-react`): drag stages and decisions from the toolbox, edit names, order states, branch names and branch conditions in the side editor, undo/redo, light/dark.
   - The design is saved whole in the `Setting` table under `workflow_designer_definition` via `GET`/`PUT /api/workflows/design` (validated in `src/modules/workflows/workflow-design.ts`; no schema change). Until someone saves, the page shows the seeded default.
   - Order lookup: paste an order name (`#26YOU6590`) or AWB (forward, return or replacement). `GET /api/orders/lookup?q=` returns the exact name/AWB match first, then up to 10 partial hits; `/api/orders?search=` now also matches return and exchange AWBs, case-insensitively. The current stage turns green, the route taken blue, the rest fades, and the order facts and its state tokens show beside the canvas.
   - Look: stages are coloured by kind (order blue, shipping green, return amber, money purple, decisions navy) or by a colour picked per step in the editor (`properties.color`, only `#rrggbb` is ever written into CSS). Connectors run as flowing dashes; when an order is looked up, its route lights up, the current step gets a running green border, and the side panel shows a striped progress bar (stage N of M; an undecided decision counts its longest branch) and a colour-coded timeline. Animations stop under `prefers-reduced-motion`.
   - Mapping lives in `frontend/src/workflow-map.ts`: `orderFacts` turns an order into tokens (`order:`, `tab:`, `payment:`, `shipment:`, `courier:`, `ndr:`, `flow:`, `return:`, `qc:`, `refund:`, `exchange:`); stages list the tokens they stand for, decisions pick a branch by condition, and the furthest matching stage on the route is "current". The seeded design covers every Prisma `OrderStatus` and `ReturnStatus` (checked in `tests/workflow-map.spec.ts`).

12. **Accounts: exchange freight, provider bills and Tally register (2026-11-19)**:
   - **Exchange freight**: an exchange now costs reverse pickup (`Return.shippingCharge`) + replacement leg (the `-EX-FWD` order's shipment, copied onto the return by `attachExchangeForwardFreight`). The `-EX-FWD` replacement orders (`paymentMethod = 'EXCHANGE'`, ₹0) are no longer counted as orders or sales; their freight shows on the parent order (new "Exchange Replacement Shipping" column). The Velocity charge sync now also fetches reverse-pickup AWBs and writes the actual charge to the return.
   - **Provider Bills** (Accounts → Provider Bills tab, `GET/POST /api/accounts/provider-bills`, `DELETE /provider-bills/:id`, new `ProviderInvoice` table): type in the monthly tax invoice from Easebuzz, PhonePe, Velocity or Delhivery. It is compared with the charges already deducted in our books (since item 13 the tab reuses the monthly pack's actual charge lines: gateway fee per settled order by settlement date; couriers per AWB). The monthly Tally Excel gets a "Provider Bills" sheet plus, per bill, a Purchase voucher (Dr expense + input GST, Cr provider) and a Journal nullifying it against the consumption (Dr provider, Cr Sundry Debtors / courier wallet). Closed periods refuse changes.
   - **Sales & Returns Register** (`GET /api/accounts/gst-register?month=`, header button): the accounts team's "Shopify format": one sheet per channel (Delivery-COD, Velocity-COD, EaseBuzz-Prepaid, PhonePe-Prepaid) and the same four for returns, state-wise, CGST+SGST for Gujarat and IGST elsewhere. Totals follow the State Summary (gross sales and returns deducted); orders without provable GST go to a "GST Review" sheet. RTOs are not in the returns register.
   - Review fixes (PR #107): Shopify tax lines with one title at two rates (IGST 5% + IGST 18%) are now a mixed-rate order and go to GST review instead of being summed to 23% (`gstService.determineOrderGstRate`, used by every report); CGST + SGST still add to one rate. Estimated exchange legs count as "freight not billed", not actual freight. `Easebuzz Pvt Ltd` and `PhonePe Pvt Ltd` are in the ledger chart, so the Tally masters export includes them. Route ids must be all digits (`12junk` is rejected).

13. **Monthly Accounts Pack on the 12th (updated 2026-12-14, originally 2026-11-19)**:
   - `src/modules/accounts/monthly-pack.service.ts` (data, checks, ZIP, send/hold) and `monthly-pack.workbooks.ts` (five Excel files in a minimal theme from `report-theme.ts`, each opening on an **Analytics** tab with month-on-month KPIs): `01-Sales-Statewise`, `02-Returns-Statewise` (both with the accounts team's exact Shopify-format channel sheets), `03-Other-Charges`, `04-Order-Level` (A Delivered, B Returns, C AWB-Charges-Payment), `05-Reconciliation` (roll-forward, checks, warnings, data gaps, order outstanding).
   - **Sales** = orders placed in the month and delivered before that month's pack was sent (`accounts_pack_sent:YYYY-MM`); delivered later = late delivery in the next pack. **Returns** = customer returns initiated in the month; cancellations (`cancelledAt`), RTOs (first RTO tracking scan) and exchanges are listed, not deducted. **Charges** = actual billed only: gateway fee per settled order by settlement date, `paymentReceivedAt` (Easebuzz Oct-2026 = ₹5,222.81, exactly its invoice; by transaction date it was ₹5,081.44), freight forward/RTO/reverse/exchange per AWB. **Roll-forward**: Opening + Sales − Returns − payout deductions − net receipts = Closing, tied to order level.
   - **GST follows the government apparel slab** (`gstService.orderGstLines`: 5% up to ₹2,500 per piece after discount, else 18%; 12%/₹1,000 before 22 Sep 2025; shipping shared pro rata; mixed orders split by line). Shopify/GoKwik tax lines are only a cross-check: Shopify's own checkout adds no GST and GoKwik's lines are wrong (IGST 18% on a ₹599 kurta). The customer invoice uses the same per-line slab.
   - **Send**: `sendDueMonthlyPack` (cron `0 9 12 * *` + hourly catch-up) emails the ZIP to the report recipients when all 7 checks pass; otherwise it is **held** and sent only to `ACCOUNTS_PACK_HOLD_EMAILS` (default returnorders@). The old 10th-of-month workbook email is gone (the workbook is still downloadable under Tally & Ledger).
   - **Analytics → Account Team Report** tab (`frontend/src/pages/Analytics.tsx`) exposes month selection, manual ZIP download (`GET /api/accounts/pack?month=`), individual `.xlsx` downloads (`/pack/file?file=1-5`), 7 reconciliation checks + roll-forward (`/pack/checks`), and manual send (`POST /pack/email {month, force}`). (`Accounts.tsx` also retains Monthly Reports, Sales & Returns, Charges & Bills, Payments, Tally & Ledger.)
   - Provider Bills now reuse the pack's charge lines, so the tab and the pack always agree.
   - Review fixes (PR #108): customer invoices show the GST inside shipping (shared over lines at their rates, as in the pack); long 18% GST amounts use a smaller PDF size; the contribution report splits mixed-slab orders by line instead of dropping them; download blob URLs are revoked after a delay.

14. **Refund RRN, Gateway ARN, Refund Source Tracking & Customer Emails (2026-11-23)**:
   - **Schema & Storage**: Added additive nullable columns on `Order` (`paymentInstrument`, `refundRrn`, `refundArn`, `refundSource`, `refundGatewayStatus`, `refundReferenceUpdatedAt`) and `Return` (`refundTransactionId`, `refundRrn`, `refundArn`, `refundSource`, `refundGatewayStatus`, `refundCreditedAt`, `refundEmailSentAt`) with indexes on `refundRrn` and `refundArn`.
   - **Extraction & Async Capture (`src/modules/returns/refund-details.ts`)**: Extracts Bank/UPI `Refund RRN`, Gateway `Refund ARN`, Shopify Refund & Transaction IDs, exact payment instrument + provider (`UPI (@ptaxis) · Easebuzz`, `VISA Card · Easebuzz`, or manual COD mode + account), and gateway credit stage (`INITIATED` → `CREDITED` → `SETTLED` / `MANUAL_RECORDED` / `FAILED`) without ever confusing checkout `Payment_Reference_ID` for Refund RRN. Captured automatically across Shopify `orders/updated` + `refunds/create` webhooks (now wired instead of no-op), `shopifyService.syncOrderToDb`, hourly `syncPendingRefundDetails()` cron, Easebuzz settlement refund imports (`GatewaySettlementRefund`), GoKwik webhooks, and Manual COD refund recording.
   - **Customer Refund Emails (now unified under `contact@youthnic.com`, originally `refunds@youthnic.com`)**: Unified all refund email dispatch through `notificationEngine.notifyRefundProcessed` and `notifyRefundRrnUpdated` (removing duplicate/shadowed `resendService.sendEmail` calls in `api.ts`). `RETURN_REFUND` now includes real Shopify Refund ID, Refund RRN, Refund ARN, customer-safe Refund Source (never exposing internal Youthnic merchant bank accounts), refunded items, and context-aware copy (`RETURN`, `RTO`, `ORDER`, `MANUAL_COD`). When RRN/ARN arrives asynchronously later, a deduplicated `REFUND_RRN_UPDATE` email + WhatsApp alert notifies the customer once; operators can also resend on demand (`force: true`).
   - **API & Highlighted UI**: Added `POST /api/orders/:id/refund-details/sync`, `POST /api/orders/:id/refund-email`, and `POST /api/returns/sync-refund-details`. Added `RefundDetailsCard` on Order Overview (both return-linked and standalone RTO/direct refunds), Returns tab, Payments tab (`OrderPaymentEvidence`), and RRN/ARN/Source chips + search + Sync RRN button on `/returns`.
   - Review fixes (PR #109): HTML-escaped refund email preheaders; preserved standalone refund card when only cancelled/unrefunded returns exist; respected explicit `FAILED`/`INITIATED` gateway stages in `RefundDetailsCard` & `/returns`; avoided treating unsynced COD Shopify refunds as manual payouts or showing full order total for partial refunds with unknown amount; prioritized exact ARN / processed returns when matching settlement debits; skipped re-emailing pre-migration `additionalDetails` RRNs and stopped hourly re-polling settled/credited card refunds.

15. **Returns module: pickup issues, no-double-refund guardrail, three-segment Returns tab (2026-12-01)**:
   - **Pickup issue**: a reverse pickup is flagged (`Return.pickupIssue`) when the courier reports a failed attempt or exception (`isPickupFailureScan` in `return-tracking.ts`), or when it is not picked up within `RETURN_PICKUP_SLA_HOURS` (default 72) of `pickupScheduledAt`. The SLA check runs at the end of `syncActiveReturns` (tracking cron) for returns from the last 30 days; older stuck pickups still show the badge and actions but no customer message. The customer gets one WhatsApp + email (`notifyReturnPickupIssue`, claimed via `pickupIssueNotifiedAt`) asking them to reply to confirm availability, correct address/phone, or ask for a new date. There is **no customer portal**, so there is no pop-up.
   - Fixed: Delhivery reverse `PP` scans ("Pending" = failed attempt, "Dispatched" = out for pickup) were mapped to `IN_TRANSIT`; they now stay `PICKUP_SCHEDULED`.
   - **Cancel & Re-raise** (`POST /api/returns/:id/reraise-pickup {reason}`): claims the return (`pickupActionAt`, double click safe), cancels the old AWB (Delhivery `cancelShipment` / Velocity `cancel-order`) and stops if the courier refuses, books a new one (`createReversePickup`, shared with new returns), updates `returnWaybillNumber`, Shopify (`updateReverseTracking`: `reverseDeliveryShippingUpdate`, else attach) and the order note, keeps the old AWB in `reverseShipmentHistory` as "Cancelled (Re-raised)", writes a `PICKUP_RERAISED` account-trail event (who, when, why, old and new AWB) and messages the customer the new AWB. A retry after "cancelled but booking failed" does not cancel again, and the cancelled AWB's "Cancelled" scan does not cancel the return. **Reschedule** (`POST /api/returns/:id/reschedule-pickup`) is Delhivery only (`ndrAction PICKUP_RESCHEDULE`); Velocity has no reverse-reschedule API, so the button is disabled with that tooltip. `GET /api/returns` adds `pickupAction` (issue + enabled/reason per button).
   - **Refund guardrail** (`src/modules/returns/refund-guard.ts`): direct order refunds and manual COD payouts take a DB lock on the order row (`Order.refundLockedAt`, 15-min stale takeover) instead of in-memory sets, which did not cover PM2 cluster workers. Every path checks our DB and Shopify's existing refunds first (order refund: any money refund; return refund: a refund covering the same line items; our own idempotency-key refund is adopted, not blocked). A refusal says "Already refunded on [date] — Ref ID …" and is logged as a `REFUND_BLOCKED` / `BLOCKED` account-trail event. Direct order refunds now send the idempotency key `oms-order-<id>`.
   - **Returns tab** has three segments only: **Return in Transit** (pickup-issue badge, Cancel & Re-raise / Reschedule), **Return Received** (clean scan; exchange = no refund, prepaid = auto refund, COD = "COD refund pending" list with Record COD Refund), **Received with Issue** (QC `PARTIAL`/`REJECTED`). Segment logic is `frontend/src/return-segments.ts`; the old status dropdown and six filter tabs are gone. Cancelled returns appear in no segment (still on the order page).
   - **Issue returns are never refunded automatically**: `scanReturn` with PARTIAL/REJECTED and warehouse-DB scans with an issue (`flagIssueReturns` in `return-scan.service.ts`, previously skipped) leave the return `RECEIVED` for the owner. `POST /api/returns/:id/issue-decision {decision, reason, note?, amount?, photos?}` records Full refund / Partial refund (amount, capped at the return value) / Hold / Reject with reason, internal note and up to 3 private photos (`issueDecision`, `issueReason`, `issuePhotoPaths`, `RETURN_ISSUE_DECISION` trail event) and notifies the customer. Prepaid refunds run through `processRefund` (partial amount kept on cron retries); COD decisions open the manual payout. "Approve QC & Refund" now only applies to parcels nobody inspected.
   - **Order page**: the return card (Overview and Returns tabs) shows the Pickup Issue badge and the same Cancel & Re-raise / Reschedule buttons and tooltips (`frontend/src/components/PickupActionModal.tsx`; `getOrder` adds `pickupAction` to each return).
   - **Velocity re-raise** (checked against Velocity's API pages for `cancel-order` and `reverse-order-orchestration`): cancel sends `{ awbs: [...] }` and is **asynchronous**; success only means "cancellation in progress". The old AWB is therefore saved with `cancelConfirmed: false`, and `verifyReraisedCancellations` (end of the tracking cron) tracks it until the courier shows it cancelled. If the old AWB is picked up anyway (two pickups), or is not confirmed within 24h, ops get one WhatsApp alert (`whatsappGatewayService.notifyOpsPickupProblem` to `EKTA_WHATSAPP_JID`). A failed re-raise alerts ops right away, saying whether the customer still has a live pickup. Velocity reverse `order_id` must be unique per return, so re-raises use `<order>-RET-RR<n>`. Velocity has no reverse-pickup reschedule API.
   - The customer portal and COD bank/UPI collection followed in item 16.

16. **Customer return portal: pickup fix + COD bank/UPI details (2026-12-01)**:
   - **Public page `/r/:token`** (`frontend/src/pages/ReturnPortal.tsx`, no staff login, plain `fetch`) backed by `/api/portal/returns/:token` (`src/routes/portal.ts`, mounted in `app.ts` above the authenticated `/api`). The signed token is the only credential (`portal-link.ts`, `RETURN_PORTAL_SECRET`: permanent `o.<orderId>.<hmac>`, or the legacy `returnId.expiry.hmac` valid `RETURN_PORTAL_LINK_DAYS`=30). The 4-digit phone check was removed on 2026-12-29, so **the link must only ever go to the order's own phone and email**: every desk path builds it with `codPortalLinkFor(order, returnId, recipient)`, which returns null for anyone else, and **Send COD form** on such a ticket sends to the order's contacts instead and leaves the ticket open.
   - **Pickup issue**: a pop-up opens when the pickup failed; the customer picks "I am available", "Change my phone number or address" (new 10-digit phone, address + pincode) or "Pick up on another date" (within 7 days, IST). Saved in `Return.pickupCustomerResponse`, audited as `PICKUP_CUSTOMER_RESPONSE` (address text kept out of the audit). The Returns page shows it under the pickup issue. **Cancel & Re-raise** books the new pickup at the customer's new phone/address (`withCustomerContact`); **Reschedule** first sends the new phone/address to Delhivery (`ndrAction EDIT_DETAILS`) and refuses a different pincode (use Re-raise). Both clear the response.
   - **COD refund details**: the customer gives a UPI ID or bank account (number typed twice, IFSC checked). Stored in the new `CustomerRefundDetails` table AES-256-GCM encrypted with `REFUND_DETAILS_KEY` (base64 of 32 bytes; changing it makes stored details unreadable); staff see a masked label ("Riya Shah · HDFC0001234 ••••9012"). `ManualRefundModal` has **Reveal** (`POST /api/returns/:id/refund-details/reveal`, audited `REFUND_DETAILS_VIEWED`). The encrypted copy is deleted when the manual payout is recorded (`recordManualRefund`), keeping only the mask.
   - **UPI name lookup (2026-12-29)**: the customer types only the UPI ID; `POST /api/portal/returns/:token/upi-name` asks Easebuzz's Verification Suite (`upi-lookup.ts`, `EASEBUZZ_VERIFY_KEY` / `EASEBUZZ_VERIFY_SALT`) and shows the registered name, which is what gets stored. An unknown UPI ID is refused; a failed or unset lookup never blocks the refund (the holder stays empty and staff see "Name not checked"). Limited to 10 previews per return, with 5 more kept for the save (`Return.portalUpiLookups`, mapped to the old `portalFailedAttempts` column, so no schema change). **Check the name against the order before paying.** Endpoint and response come from Easebuzz's 2025-01 API document; not yet run against live keys.
   - **Links sent**: the pickup-issue WhatsApp/email now carries the portal link; COD customers get one "share your refund details" WhatsApp/email (`requestCodRefundDetails`, claimed by `refundDetailsRequestedAt`) when the COD return passes QC (scan, warehouse scan DB, or owner refund decision). Staff can also **Copy customer link** on the Returns page. Without `RETURN_PORTAL_SECRET` no links are sent and the old reply-to-message text is used; without `REFUND_DETAILS_KEY` the bank/UPI form is hidden.
   - Review fixes (PR #110): return-QC refunds (`processRefund`) now take the same order refund lock as direct and manual COD refunds and refuse a return that already has a recorded payout; the manual payout also refuses a return whose refund is `PROCESSED`. The shared `Modal` moves focus in, traps Tab and restores focus on close. Issue-decision photos are capped at 6 MB total (server body limit 10 MB). The portal page ignores a stale response when the link changes.
   - Second review round (PR #110): the refund lock is released only by its own claim (`refundLockedAt` compare); a portal phone-digit attempt is counted atomically before comparing (parallel guesses cannot pass 5); owner decisions are saved compare-and-set; a later clear warehouse scan no longer approves a return already flagged with an issue; Delhivery reverse `PP`/"Pending" counts as a failed pickup; portal link tokens are masked in the access log (URL and referrer) and in auth-rejection logs (`redactLoggedUrl`).
   - **Deploy**: set `RETURN_PORTAL_SECRET` (`openssl rand -base64 48`) and `REFUND_DETAILS_KEY` (`openssl rand -base64 32`) in production, and keep `APP_BASE_URL` on the public domain (links are built from it).

16. **Order page restyle with the design-taste-frontend skill (2026-12-01)**:
   - **Skill**: `.claude/skills/design-taste-frontend/` is a text-only copy of tasteskill 2.5.1 (github.com/Leonxlnx/taste-skill @ `952435f`, MIT): `SKILL.md` + `references/`. Left out on purpose: its frontmatter `Stop` hook (ran `scripts/gate.mjs` on every stop), `scripts/` (headless-Chrome gate, photo/icon fetchers that call Wikimedia, Unsplash, jsDelivr, Overpass) and `assets/` (~39 MB). It is a marketing-site skill; on this admin app use only its system, motion and access rules (see the install note at the top of its `SKILL.md`).
   - **Order detail page** (`OrderDetail.tsx`/`.css`, `RefundDetailsCard.tsx`, all five tabs): the page now uses the app tokens from `index.css` (its own hex overrides and dark block are gone), one radius family (`--radius-sm/md/lg`), flat hairline cards (no resting shadow), sentence-case labels (no tracked capitals; `.detail-label` lifted from #9ba6b0 to `--muted`), flat buttons with a 1px hover step and a press, an ink pill for the open tab, status pills on the tone tokens (so they hold in dark mode), and 44px tap targets under 768px. The Overview return/refund card and the Returns-tab return cards lost their inline styles and are at most two boxes deep (records on hairlines; the refund facts sit on hairlines inside the refund card). Solid purple buttons/marks became the standard button or info tone; exchange status chips keep the app's purple tone. No behaviour, data, roles or test ids changed.

---

## 4. Key Configuration & Guardrails

| Setting | Value / Policy | Purpose |
|---|---|---|
| `ORDER_SYNC_START_DATE` | `2026-09-25` | Orders prior to 2026-09-25 are strictly excluded from automated sync and dispatch. |
| `DELHIVERY_LABEL_SIZE` | `4R` (4" x 6") | Standard thermal label size for warehouse label printers. |
| `DELHIVERY_CLIENT_PROFILE` | `fa5d92-VBEXPORT-do` | Domestic Express profile (V B EXPORT) for all B2C surface shipments. |
| `src/index.ts` import | `import './app';` | Must remain a side-effect import to prevent TypeScript compiler from eliding the server boot. |
| `PRISMA_DB_PUSH` | Automated in CI/CD | Additive schema migrations execute automatically prior to building. |
| `RETURN_PICKUP_SLA_HOURS` | `72` | Hours after a reverse pickup is scheduled before it is flagged "Pickup Issue". |
| `RETURN_PORTAL_SECRET` | secret, required for links | Signs customer return-portal links (`/r/:token`). |
| `REFUND_DETAILS_KEY` | base64 32 bytes | Encrypts COD refund bank/UPI details. Do not rotate without re-encrypting. |

---

## 4a. Agent Tooling (Graphify + Ponytail)

Every agent session uses two core tools. They are wired in so new agents get them without manual setup.

| Tool | What it does | Where it is wired |
|---|---|---|
| **Ponytail** (`DietrichGebert/ponytail`) | Lazy-senior-dev rules: smallest complete change, reuse first, no speculative code, checks for new logic | `AGENTS.md` (rules kept verbatim from upstream); Claude Code plugin `ponytail@ponytail` enabled in `.claude/settings.json` |
| **Graphify** (`graphifyy==0.9.112`) | Code knowledge graph in `graphify-out/` (`graphify query / path / explain`), rebuilt after commit, checkout and merge | Skill in `.claude/skills/graphify/` and `.agents/skills/graphify/`; rules in `AGENTS.md` and `.agents/rules/graphify.md`; Claude PreToolUse hooks in `.claude/settings.json`; git hooks via `graphify hook install` |

- **Bootstrap:** `python scripts/agent_bootstrap.py` runs automatically at Claude Code session start (SessionStart hook). Other agents are told to run it in `AGENTS.md` and `.agents/rules/project-upkeep.md`. It is a fast check that sets up whatever is missing in the background: the pinned Graphify CLI, the git hooks (in the directory git actually uses), and the graph. The log is `.git/agent-bootstrap.log`; `--setup` runs the setup in the foreground. The Claude hooks call Graphify through `--guard`. `--self-test` runs its checks.
- **Upkeep:** after every change, run `graphify update .` and update this file and any doc the change touches (`AGENTS.md` > Project upkeep).
- **Hooks off:** if `"disableAllHooks": true` is set in `~/.claude/settings.json`, the project hooks don't run. Run `python scripts/agent_bootstrap.py --setup` by hand.
- **PR review bot:** CodeAnt AI reviews every pull request automatically (it replaced CodeRabbit on 2026-11-18). To ask for another review after pushing fixes, comment `@codeant-ai review` on the PR. Fix valid findings, reply in each thread, and merge only when CI is green.

---

## 5. Verification Commands

```bash
# Run full Vitest suite (953 tests across 90 test files — verified PR #147 CI run 52486558348)
cmd.exe /c "npm test"
# Windows PowerShell 5.1 fallback (if npx.cmd is missing):
# node node_modules\vitest\vitest.mjs run
# node node_modules\typescript\bin\tsc --noEmit

# Build backend (TypeScript)
cmd.exe /c "npm run build"

# Build frontend (Vite)
cmd.exe /c "cd frontend && npm run build"
```

### 2026-12-11 — OMS Guru Shopify-channel stage sync
- Added `src/modules/omsguru/*` (rate-limited client, match by `channel_order_id`, warehouse/channel checks, AWB conflict detection, masked history in `Order.additionalDetails.omsGuru` + `OMSGURU_SYNC` trail).
- Hooks: Shopify import/webhook, post-dispatch AWB, tracking PICKED_UP/IN_TRANSIT, cron `CRON_OMSGURU_SYNC`, API `GET/POST /api/orders/:id/omsguru`.
- Live baseline `#26YOU6825`: OMS Guru **New** on VB EXPORT - Shopify / DEFAULT 33299. Public API has no pack/RTS/external-AWB write for existing Shopify orders — marked `BLOCKED_WRITE`. Spec: `docs/OMSGURU_SYNC.md`.

### 2026-12-14 — Monthly Pack Net Sales Workbook (`03-Net-Sales-Statewise`)
- Added `03-Net-Sales-Statewise-<month>.xlsx` (`Sale - Return = Net Sale`) to `renderPackWorkbooks` and the monthly accounts pack ZIP using the exact same `Analytics` + channel (`Delivery-COD`, `Velocity-COD`, `EaseBuzz-Prepaid`, `PhonePe-Prepaid`, `All Channels`) format (`FORMAT_COLUMNS`, `NET-*` vouchers).
- Updated `GET /api/accounts/pack/file` (`file=1..6`), frontend `PACK_FILE_NAMES`/`PACK_FILE_LABELS` (`Analytics.tsx`, `Accounts.tsx`), email body, and Playwright/Vitest verification; confirmed 12th-of-month `09:00 IST` schedule (`CRON_ACCOUNTS_REPORT = 0 9 12 * *`) with `to` + `cc` recipients (`accounts2@vbexports.co.in`, CC `returnorders@vbexports.co.in, vaibhav@vbexports.co.in, accounts@vbexports.co.in`).

### 2026-12-14 — Easebuzz & Velocity Automated Bill Sync + TDR/GST & COD Credit Fixes
- Added `src/modules/accounts/provider-bill-sync.service.ts` (`syncProviderBillsFromGmail`, `parseEasebuzzGstInvoicePdf`, `parseVelocityInvoiceEmailAndXlsx`) + `POST /api/accounts/provider-bills/sync` + cron hook in `scheduler.ts` + UI button (`Fetch Easebuzz & Velocity bills (API)`) in `frontend/src/pages/Accounts.tsx`.
- Fixed Easebuzz CSV parsing in `reconciliation.service.ts` (`GatewaySettlementOrder.transactionAmount` stores gross Transaction Amount rather than net Settlement Amount) & `monthly-pack.service.ts` (attributes Easebuzz fee month by payout `GatewaySettlementBatch.settlementDate` so Nov 30 payout batches credited Dec 1 match Easebuzz GST Invoice `₹6,345.46` with zero variance).
- Fixed `velocity-financial-sync.service.ts` (`summarizeVelocityCharges`): subtracts `transactionType="credit"` / `shipment_cod_credit` events instead of counting positive-amount COD credits as debits.

### 2026-12-18 — Taste Skill v2.6.0 UI System, Prepaid `#CONFIRMED` Gate & External OMS Guru / Velocity Sync
- **Skills upgraded (`v2.6.0`)**: Installed `design-taste-frontend` and `taste-copywriting` from `Leonxlnx/taste-skill` (`v2.6.0`, text-only without hooks/scripts/assets) into `.agents/skills/` and `.claude/skills/`, preserving `references/` (`system.md`, `motion.md`, `cards.md`). Applied consistent token styling, sentence-case UI labels, accessible tab keyboard navigation, Escape/focus-trap modals, and 44px mobile touch targets across **Dashboard** (Queue, Settlement Batch, and Rate Calculator pop-ups), **Orders** (all 9 tabs, `#CONFIRMED` chip, row `More` menu, Bulk progress bar, Cancel/Delete/Pickup/NDR modals), and **Order Detail** (Next Step, Logistics Actions, Money Card, Exchange modal, and OMS Guru card).
- **Prepaid manual `#CONFIRMED` workflow**: Prepaid orders now wait in `new` intake until manually confirmed in Youthnic (`POST /api/orders/:id/confirm` or `/confirm-cod`), which writes the `#CONFIRMED` tag to Shopify & Postgres (preserving OMS approval tags across out-of-order Shopify webhooks), enforces `#CONFIRMED` in `isApprovedForDispatch` / `calculateOrderStatus` / `dispatchOrder`, and logs `PREPAID_APPROVED`. Verified across `Dashboard`, `Orders`, `OrderDetail`, `workflow-map.ts`, and `tests/prepaid-manual-confirmation.spec.ts`.
- **External OMS Guru + Velocity reconciliation**: Added `velocityService.findShipmentForReconciliation`, `hydrateExternalShipmentDetails` in `order.service.ts`, external `labelUrl` + status backfill in `velocity-financial-sync.service.ts`, automatic reconcile trigger from `/api/orders/:id/omsguru/sync`, non-Delhivery `/api/orders/:id/track` Velocity fallback, `SF\d+.*VE` Shadowfax Velocity courier matching, and `OrderOmsGuru` panel in `OrderDetail` (**Shipment** and **Details** tabs). Verified in `tests/external-fulfillment-reconciliation.spec.ts`.

### 2026-12-18 — Anywhere Order-ID Sync & Velocity Tracking Parity
- **Multi-platform Order-ID linking & AWB guard**: Extended `extractVelocityShipmentOrderIds` (`display_id`, `external_id`, `order_id`, `channel_order_id`, `reference_number`, `reference_id`), `reconcilePendingChannelOrders` (Delhivery + flat/JSON:API Velocity + OMS Guru `lastId` / `channelSubOrderIds` + cancelled-AWB skip + fallback reconciliation), `fetchAndReconcileOrderFulfillment` Step 3 (unfulfilled live local AWB push to Shopify + `fulfillmentStatus = 'fulfilled'`), and a pre-dispatch guard in `dispatchClaimedOrder` across OMS Guru, Shopify, Velocity, and Delhivery ONE so externally processed orders are adopted instead of double-booked.
- **Velocity tracking parity & OMS Guru continuity**: `trackingService.syncAllTracking()` now polls active Velocity / `shipfastt` / `VEL*` / `SF*VE` shipments via chunked `trackShipmentsBulk` + `applyVelocityTrackingUpdate` (guarded by `hasRealVelocityTrackingData`), updating statuses, notifications, `TrackingLog`, and `labelUrl`; `omsGuruSyncService.retryPending()` continues polling open orders with no AWB even after `MATCHED` and reconciles on `shipmentTracker`. Also cleared `OMSGURU_*` env keys in `tests/setup.ts` so unit tests stay isolated. Verified in `tests/anywhere-sync-and-velocity-tracking.spec.ts`.

### 2026-12-18 — Ready to Dispatch `#DISPATCH_THIS` Tag & Backfill Setup
- **Dispatch approval + automatic tagging (`order-tabs.ts`, `shopify.service.ts`, `order.service.ts`, `api.ts`)**: Added `DISPATCH_THIS_TAG` (`#DISPATCH_THIS`), `hasDispatchThisTag`, and `appendOrderTagString`, treating `#DISPATCH_THIS` as a preserved dispatch-approval token for Prepaid and COD (`PREPAID_CONFIRMED_TAGS`, `COD_CONFIRMED_TAGS`, `PRESERVED_CONFIRMATION_TOKENS`). Orders entering `DISPATCH_PENDING` automatically receive `#DISPATCH_THIS` in Postgres and on Shopify (`addOrderTags`) across `/confirm` & `/confirm-cod`, `shopifyService.syncOrderToDb`, shipment cancellation resets, manifest rejection resets (`delhivery.service.ts`), and replacement exchange forward orders (`return.service.ts`).
- **Backfill & UI (`Orders.tsx`, `OrderDetail.tsx`, `Dashboard.tsx`, `scheduler.ts`, `scripts/backfill-dispatch-this-tag.ts`)**: Added `orderService.backfillDispatchThisTags()` (invoked during `syncOrdersFromShopify`, `retryFailed` cron, `POST /api/orders/sync-dispatch-tags`, the Dispatch tab `Sync #DISPATCH_THIS` button, and CLI script `scripts/backfill-dispatch-this-tag.ts`), plus `#DISPATCH_THIS` chips and pills across Orders, Order Detail, Dashboard Queue Modal, and `workflow-map.ts`. Verified in `tests/prepaid-manual-confirmation.spec.ts` and `tests/dispatch-this-tag.spec.ts`.

### 2026-12-24 — VMS Packing Video Tab & Pickup-Gated Shopify Exchange Orders (`<OrderID>-EX-FWD` at ₹0)
- **VMS Packing Video Integration (`prisma/schema.prisma`, `src/modules/vms/vms.service.ts`, `src/routes/api-orders-core.ts`, `src/jobs/scheduler.ts`, `frontend/src/components/OrderPackingVideo.tsx`, `frontend/src/pages/OrderDetail.tsx`)**: Added `PackingVideo` model + `VMS_VIDEO_SYNC` (`SyncType`) + `VMS_API_KEY` / `VMS_API_ENDPOINT_URL` config/deploy plumbing. `VmsService` maps VMS recordings by stripped order ID (e.g. `#26YOU7076` -> `26YOU7076`) with `trackingId` fallback, stores video metadata and 5-minute signed playback URLs (`playbackUrl`, `playbackExpiresAt`), auto-refreshes expired playback links on demand (`GET /api/orders/:id/packing-videos`, `POST /api/orders/:id/packing-videos/sync`, `POST /api/orders/:id/packing-videos/:videoId/playback`), and syncs recent clips periodically (`CRON_VMS_VIDEO_SYNC`). Frontend adds the **Packing Video** tab right next to **Details** with inline HTML5 `<video>` preview, prominent **Play video** button (auto-refreshing near-expiry links), **Refresh link**, **Sync from VMS**, and metadata facts grid. Verified in `tests/vms-packing-video.spec.ts` and `tests/browser/order_detail.py`.
- **Pickup-Gated Shopify `<OrderID>-EX-FWD` Exchange Flow (`src/modules/shopify/shopify.service.ts`, `src/modules/returns/return.service.ts`, `src/modules/returns/return-tracking.ts`, `src/routes/velocity-webhooks.ts`, `src/modules/returns/return-scan.service.ts`, `src/routes/api-returns-payments.ts`, `src/modules/accounts/*`, `src/modules/payments/payment.service.ts`, `frontend/src/pages/OrderDetail.tsx`, `frontend/src/components/OrderNextStep.tsx`)**: Added idempotent `shopifyService.createExchangeForwardOrderOnShopify` using GraphQL `orderCreate` at ₹0 (`0.00`, `PAID`, `#CONFIRMED`, `#DISPATCH_THIS`) and `detectPaymentMethod` / `isExchangeReplacement` / `syncExchangeForwardAwbForReplacement` support for real Shopify `-EX-FWD` order IDs. Default `ON_PICKUP` strategy blocks creating `<OrderID>-EX-FWD` in Shopify or the Dispatch tab until reverse pickup completes (`PICKED_UP`, `IN_TRANSIT`, `RECEIVED`, `QC_PENDING`, `QC_APPROVED`), then creates `#<OrderID>-EX-FWD` in Shopify (`DISPATCH_PENDING` in OMS `dispatch` tab) across Velocity webhook, Delhivery/poll `applyReturnCarrierScan`, warehouse scan, `syncPendingExchangeForwardOrders` catch-up (from `#26YOU6924` onward), and manual `POST /api/returns/:id/provision-exchange-order`. Verified in `tests/exchange-orders.spec.ts`.

### 2026-12-24 — Durable Order Label Storage, Velocity / OMSguru Refetch & Fallback Barcodes
- **Durable Order-Scoped PDF Archival (`src/modules/firebase/firebase.service.ts`, `src/routes/api-helpers.ts`, `src/modules/orders/order.service.ts`, `src/routes/velocity-webhooks.ts`, `src/modules/velocity/velocity-financial-sync.service.ts`)**: `loadFreshLabelPdf` now serves cached PDFs directly from Firebase Storage (`Shipment.labelStoragePath` at `orders/{orderId}/label-{waybill}-{ts}.pdf`), validates `%PDF` magic bytes and AWB path consistency (`doesLabelPathMatchWaybill`), archives newly fetched Velocity/Delhivery official PDFs automatically after dispatch, external OMS Guru / Shopify / Velocity reconciliation, and webhook updates, and resets `labelStoragePath: null` whenever an AWB changes.
- **Velocity / OMSguru Multi-Source Extraction & Refetch (`src/modules/velocity/velocity.service.ts`, `src/routes/api-orders-fulfillment.ts`, `src/utils/courier.ts`, `frontend/src/shared/lib.ts`)**: Added `shipfast.in` domain matching, `extractVelocityLabelUrl` across nested API responses, and multi-step fallback in `fetchOfficialLabelPdfWithMeta` (`order-tracking`, `order-details` by AWB, `order-details` by Shopify order name / OMS Guru `lastId` / sub-order IDs, and `shipments` list with 504 outage short-circuiting). Added `POST /api/orders/:id/label/refresh` (`orderService.refreshOrderLabel`) + `?refresh=true` support and **Refetch label** actions in `OrderDetail` and `OrderLogisticsActions` to discover regenerated AWBs and re-download official carrier labels.
- **4x6 Fallback Label Barcodes & Layout (`src/modules/delhivery/barcode.ts`, `src/modules/shipping/pdf-merger.ts`)**: Extracted `encodeCode128Modules` and upgraded `create4x6FallbackPdf` to render vector Code 128 AWB & Order barcodes, pixel-bounded address wrapping free of COD box overlap, normalized carrier badges, and full SKU/Qty item lines. Verified in `tests/velocity-label-storage-and-refetch.spec.ts`.

### 2026-12-24 — Automatic New → Dispatch for Paid Prepaid, Confirmed & COD Confirmed Orders
- **Automatic Intake-to-Dispatch Rules (`src/modules/orders/order-tabs.ts`, `src/modules/shopify/shopify.service.ts`)**: Paid online Prepaid orders (`financialStatus: 'paid'`, `'authorized'`, `'partially_refunded'`, verified payment, `EXCHANGE` replacements, and C2P conversions like `C2P-Converted` / `C2P-PREPAID-ORDER`) now advance automatically into `dispatch` (`DISPATCH_PENDING`) with `#DISPATCH_THIS` without requiring a manual `#CONFIRMED` tag, while unpaid/pending Prepaid checkouts (`financialStatus: 'pending'`) and unconfirmed COD remain in `new`. Expanded `COD_CONFIRMED_TAGS` and `PREPAID_CONFIRMED_TAGS` with common GoKwik / WhatsApp / Shopify Flow variants (`Confirmed`, `Order Confirmed`, `WhatsApp Confirmed`, `WA Confirmed`, `Kwik Confirmed`, `GoKwik Confirmed`, `Auto Confirmed`, `COD Verified`, `Verified COD`, `Confirmed COD`, `RTO Low`), added `Cards` recognition in `isPrepaidOrder` / `detectPaymentMethod`, and ensured `C2P-Converted` + paid gateway updates promote COD-origin orders cleanly to `Pre-paid` / `DISPATCH_PENDING`.
- **Reliable 5-Min Sync, Open-Order Reconciliation & `NEW` Promotion (`src/config/index.ts`, `src/modules/orders/order.service.ts`, `src/jobs/scheduler.ts`, `src/routes/webhooks.ts`, `src/routes/api-orders-core.ts`)**: Sped up `CRON_ORDER_SYNC` default from hourly to `*/5 * * * *`, added a 15-minute `shopifyUpdatedAt` overlap window so older orders confirmed behind newer orders are never skipped, added `orderService.reconcileOpenNewOrdersFromShopify()` (running during scheduled sync, `POST /api/orders/sync-dispatch-tags`, and non-blocking server boot), updated `isEligibleForDispatchThis` / `ensureDispatchThisTag` / `backfillDispatchThisTags` to promote eligible DB `NEW` rows to `DISPATCH_PENDING` + `#DISPATCH_THIS` and enqueue OMS Guru, included `paymentVerified` in `getOrderTabCounts`, and invalidated `tabCountsCache` cleanly across webhooks and sync runs.
- **Verification**: Updated and ran full Vitest suite (`82` files, `877` tests passing), backend `tsc`, frontend `tsc -b && vite build`, and Playwright UI suites (`order_detail.py`, `order_workspace.py`, `dashboard_workspace.py`).

### 2026-12-25 — Figma-Driven Dashboard Redesign & Brand Logo Parity
- **Figma Design**: Created `Youthnic OMS — Dashboard Redesign` (`https://www.figma.com/design/L5Wbn2u7cX2oh8vu5avQLd`) with Light/Dark variable collection (`Youthnic OMS Tokens`), reusable components (`StatusBadge`, `Button/Primary`, `Button/Secondary`, `TriageCard`), and 1440px Light/Dark desktop frames using `Plus Jakarta Sans` + `JetBrains Mono`.
- **UI & Visual Hierarchy (`frontend/src/pages/Dashboard.tsx`, `frontend/src/pages/Dashboard.css`, `frontend/src/index.css`)**: Upgraded header to two balanced rows (`Good afternoon, Pawan.` + period tabs on row 1; calm inline status dot-links + uniform `34px` flat toolbar with single primary `Sync orders` CTA on row 2) with proper gateway casing (`Easebuzz`, `PhonePe`, `GoKwik`, `Razorpay`, `Cashfree`). Upgraded triage cards with symmetrical `1px` rounded borders and inset `3px` `::before` accent rails (no border-left corner pinch), asymmetric KPI bento strip with `en-IN` formatting and real mix/share/completion bars, fulfillment pipeline proportional volume bar + chevron connectors, equal-height Courier Partners (`preferCdn={false}` wide local SVG logo pills, carrier share bar, delivery completion bars) and Payments & Settlements (explicit color legend, channel share %, highlighted payout strip), and `#1..#N` Top Shipping Destinations bars scaled to the leading state. Fixed single-line sidebar brand (`Youthnic OMS`), single-line `Sign out` button, and non-wrapping mobile period tabs (`44px` tap targets).
- **Verification**: Built cleanly (`tsc -b && vite build`), passed backend `tsc`, passed Vitest (`82` files, `877` tests), and passed Playwright browser suites (PR #134; CI fixed `"5. NDR & Returns"` label, `prepaidRevenue`/`codRevenue` split bar, mutually exclusive pipeline bar partition, proportional destination bars, `role="group"` shortcut bar, and compositor-friendly `scaleY` triage accent transition).

### 2026-12-25 — Orders & Order Detail (All 6 Tabs) Structural UI/UX Redesign
- **Figma Reference**: `Orders & Order Detail Redesign` in `https://www.figma.com/design/L5Wbn2u7cX2oh8vu5avQLd` (`Youthnic OMS Tokens`, Light & Dark modes).
- **`/orders` Redesign (`frontend/src/pages/Orders.tsx`, `frontend/src/pages/Orders.css`)**:
  - Command header with inline actions (`Sync Shopify` primary + `Sync Delhivery channel`, `Fetch external AWBs`, `Sync NDRs`, `Sync #DISPATCH_THIS`, `Export report`).
  - 5-card bento revenue row (`All orders` hero card with prepaid/COD split progress bar + `Cash on delivery`, `GoKwik prepaid`, `PhonePe prepaid`, `AWB logistics cost` with icon wells and revenue share % chips).
  - Dashboard-parity 4-card operational triage row (`Needs dispatch`, `Delhivery channel`, `SLA overdue`, `NDR exceptions`) with inset `3px` vertical accent rails (`::before`) and semantic icon wells.
  - Full-width underline 9-stage tab bar (`Cancel` unclipped at 1440px), fused single-row table card toolbar (search, state, stage, live count), roomier `38px` product thumbnails, `JetBrains Mono` SKU chips, widened `Product` track, and `preferCdn={false}` native-aspect brand wordmarks (`GoKwik`, `PhonePe`, `Delhivery`, `Velocity`).
- **`/orders/:id` Redesign — All 6 Tabs (`frontend/src/pages/OrderDetail.tsx`, `frontend/src/pages/OrderDetail.css`, `frontend/src/components/OrderOmsGuru.css`, `frontend/src/components/OrderPackingVideo.tsx`, `frontend/src/components/OrderPaymentEvidence.tsx`)**:
  - Order Command Hero card wrapping back/actions, `#order` title & pills, right-aligned order total readout, and live 4-step lifecycle stepper (`Order placed` -> `Ready to dispatch` -> `In transit` -> `Delivered`).
  - Inset `3px` `::before` `OrderNextStep` banner, full-width underline tab bar with `aria-hidden` icons on all 6 tabs, and sticky right sidebar (`top: 76px`) with tinted `Customer` avatar and vibrant `WhatsApp` / `Call` / `Copy` bar.
  - **Overview**: `52px` thumbnails, copyable `JetBrains Mono` SKU chips, tonal emerald `Paid` summary bar.
  - **Shipment**: live 4-step carrier milestone stepper on empty state, dashed elevated empty well, tinted `OMS Guru` status bar + hairline 3-col matrix (shared on **Details**).
  - **Payments**: 3 distinct elevated KPI cards with semantic dots + visual horizontal `GoKwik Checkout` -> `Easebuzz` connector rail.
  - **Returns**: `Locked until delivered` chip + 3-step visual eligibility checklist (`Order placed & recorded`, `Customer delivery confirmed`, `Within 7-day return window`).
  - **Details**: 3-segment visual `RTO Risk Assessment` gauge (`Low` / `Medium` / `High`), elevated fact cells, unified token tag pills.
  - **Packing Video**: 16:9 VMS camera viewfinder empty stage with corner reticle brackets, `VMS Station · Standby` chip, and monospace order ID chip.
- **Verification**: `npm.cmd --prefix frontend run build` (`tsc -b && vite build`) passed cleanly, and all 5 Playwright suites passed (`order_workspace.py`, `order_detail.py`, `orders_ndr.py` re-run after final tab/column spacing fix, `payments_pickup.py`, `dashboard_workspace.py`). Verified Light, Dark, and mobile (`375px`/`390px`) screenshots.

### 2026-12-26 — Public Tracking Redirects, Unified `contact@youthnic.com` Sender & Rebuilt Email Templates
- Made `/api/communications/track/:id` public so customer Velocity/Delhivery/NDR tracking links redirect cleanly without auth (`fadd386`).
- Rebuilt Youthnic transactional email templates and unified all Resend outbound sends under **`Youthnic <contact@youthnic.com>`** (`RESEND_FROM_EMAIL` / `RESEND_REPLY_TO_EMAIL`, commits `13baf58`, `0455d30`).

### 2026-12-28 — Support Desk, Permanent COD Return Portal & Saleor-Style UI (PR #136 – PR #144)
- **Support Desk & Gmail OAuth (PR #136–#140, #143–#144):** Added Support Gmail sync for `contact@youthnic.com` (`src/modules/support/support-gmail-sync.service.ts`), in-app Connect Gmail OAuth with Gmail logo, Shopify-only mail filter (`support-shopify-filter.ts`), multi-order `EX-FWD` escalation, HTML escaping (`e9354f6`), compact `44px` Frappe Helpdesk 2-panel shell + full-height Gmail-style chat box (`HelpdeskTicketView`), Ticket-as-Master (`support-ticket-master.ts`), Muse 3-agent pipeline (`src/modules/ai/support-agent-pipeline.ts`), and 30-day Cloud Firestore + RTDB learning store (`src/modules/ai/firebase-learning-store.service.ts`: `support_customer_memory`, `support_ticket_memory`, `support_agent_traces`, `support_knowledge_patterns`).
- **Permanent Order-Wise Return Portal (PR #141, #143):** Preferred deterministic signed URL `/r/o.<orderId>.<hmac>` (`signOrderPortalToken` in `src/modules/returns/portal-link.ts`, legacy expiring return links still accepted), Youthnic-themed payout form (AES-256-GCM encrypted UPI/bank details), and RRN receipt display once paid.
- **Saleor-Inspired Shell, Charts, GraphQL, Extensions & Remittances (PR #142):** Collapsible sidebar, Overview trend/payment-mix charts, authenticated `POST /graphql` (`src/routes/graphql.ts`), `/extensions/:slug` (`src/routes/api-extensions.ts`, Meta Ads / Google Ads / Search Console), Brandfetch logos, and `/remittance` delivered-unremitted table.
- **Google Ads + Search Console hardening (2026-12-29):** Google Ads API `v18` (sunset) → `v26` (`GOOGLE_ADS_API_VERSION`, bump yearly); Ads test now validates the customer is accessible and reads its real name/currency; Search Console summary now uses a dimension-less totals query (was top-20-queries sum + unweighted position) with a 3-day data-lag window shift; one-click **Connect with Google** (`GET /api/extensions/google/oauth/url` + public callback, single-use DB state) fills one refresh token for both Google extensions; `EXTENSIONS_ENCRYPTION_KEY` documented in `.env.example`. Operator guide: `docs/GOOGLE_ADS_SEARCH_CONSOLE.md`. Backlog: cron metric snapshots + blended ROAS on Analytics, search-terms/device/page dimensions.
- **Easebuzz multi-sheet settlement import (2026-12-29):** a settlement file whose SETTLED sheet has no `Transaction Type` column, next to a SPLIT REFUND sheet, no longer throws during `importGatewaySettlement` (every cell read is null-safe).

### 2026-12-29 — Two-Way Gmail Replies, Exchange Exclusion, `Finance & reporting` Nav & 13/13 Live WhatsApp Templates (PR #145 – PR #147)
- **PR #145 (`f38c137`):** Two-way Gmail thread replies (`gmail.send`, `buildRawGmailMime`, zero Resend in Support Desk, `403`/`503` `SupportGmailSendError`), `+ COD link` / `+ Tracking link` / `Send COD form & close` (`closeTicket: true`), `#26YOU6844` refund triage fix (`QC_REJECTED` guard, `URGENT` priority preserved). Redacted plaintext `KWIKENGAGE_API_KEY` from `docs/KWIKENGAGE_WHATSAPP_INTEGRATION.md`. Verified 10/10 KwikEngage `UTILITY` templates live `HTTP 201` on `+919426279142` (incl. `youthnic_return_received`, `youthnic_cod_refund_form`, `youthnic_refund_rrn_update`).
- **PR #146 (`e9d0e56`, deploy `52480457531` ✓):**
  - Excluded exchange replacement orders (`paymentMethod === 'EXCHANGE'`, `/^EX-FWD-/`, `/-EX-FWD$/i`, `EXCHANGE_FORWARD` tag) and `duplicate_draft_of:*` clones from `accountsStatus` (`NOT_A_SALE`, `pending: []`), `deliveredUnremitted`, `unsettledPrepaidOrders`, `api-dashboard.ts` (`saleOrders`/`saleShipments`), `OrderPaymentEvidence.tsx`, and `OrderMoneyCard.tsx`.
  - Renamed sidebar **`Finance`** → **`Finance & reporting`**, added `rupee` (`₹`) SVG icon (`UI.tsx`), moved `Reports` (`/analytics`) under `Finance & reporting`, and replaced all 11 remaining `dollar` icon usages on INR screens (`Dashboard.tsx`, `Orders.tsx`, `OrderDetail.tsx`, `Returns.tsx`, `ManualRefundModal.tsx`, `OrderNextStep.tsx`).
  - Added multi-block Easebuzz split CSV parsing (`spreadsheet.ts`), canonical `PT...` batch ID resolution & `GOKWIK` split commission row skipping (`reconciliation.service.ts`, `gmail-settlement.service.ts`), `linkDuplicateDraftOrders()`, `reconcileUnmatchedSettlementOrders()` (with independent `validMt`/`validEt` checks), and duplicate-draft clearing of `gatewayTransactionId` / `paymentAuthorizationKey` in `shopify.service.ts`.
- **PR #147 (`eb429cf`, CI `52486558348` ✓ — 90 files / 953 tests, deploy `52487366607` ✓):** Created, Meta-approved (`UTILITY` / `GREEN`), live-tested (`HTTP 201` on `+919426279142`), and wired `youthnic_return_created_prepaid` (Meta `4179473279012617`, `6b33763040c25a77a7baba0b`), `youthnic_return_created_cod` (Meta `1718387083333191`, `6b33763040c25a77a7baba5c`), and 2-CTA `youthnic_exchange_created` (Meta `2008153870143877`, `6b33763040c25a77a7baba79`, `Track Return` + `Track Exchange`). `notifyReturnInitiated()` routes prepaid/COD/exchange with shared `resolveWaybillTrackingUrl()` / `resolveReturnAndExchangeUrls()` helpers (`kwikengage.service.ts` does not fall back `exUrl` → `retUrl`; `notifyReturnInitiated()` falls back to `returnTrackUrl` only when both forward AWB and `RETURN_PORTAL_SECRET` are unset); `IMMEDIATE` exchanges append `Already dispatched (AWB <fwdAwb>)` to `exchangeDetails`.


### 2026-12-29 — Support ticket numbers, auto-acknowledgement & AI returns assistant
- **Ticket numbers:** every ticket is `YN-00042` (its `InboundEmail.id`), shown in the queue and ticket header and searchable. A customer's new Gmail thread that quotes their own number joins that ticket.
- **Acknowledgement (on by default):** a new ticket gets one reply with the number, inside the customer's thread.
- **AI returns assistant (on by default, `src/modules/support/support-assistant.ts`):** return mail is asked why → size/colour gets a free-exchange offer, damage gets a photo request, other reasons and accepted/declined offers go to the team. Code picks the step; Muse only reads the reason and words it (template used if the wording adds anything, or if no model key). It does not create returns, book pickups or refund.
- **When it stays quiet:** a person replied (desk or Gmail) or is assigned, order not delivered / 7-day window over, open return, frustrated tone, critical exchange, mail older than 24h, backfill scans, bulk/own-domain senders, or 5 automatic mails to that address in a day. Switches: **Support Desk → Rules** (`autoAcknowledge`, `aiReturnAssistant`). Order/delay/refund status replies remain opt-in.
- **Threading:** all sends use `threadReplyHeaders` (thread id, `In-Reply-To`, `References` chain, same subject); the desk no longer lets a subject edit split a Gmail thread.
- **Verified locally:** 91 Vitest files / 986 tests; end-to-end on PostgreSQL 17 with a fake Gmail (64 checks) and Support Desk in Chromium. Not tested against live Gmail or a live Muse key.

---

## 6. Pending Operator Actions

1. **Reconnect Gmail once** in **Support Desk → Gmail** (`contact@youthnic.com`) so the stored OAuth refresh token carries `gmail.send` scope.
2. **Top up KwikEngage wallet** (last checked: `₹ 425.85 | Low Balance`) and **rotate `KWIKENGAGE_API_KEY`** (still present in earlier git history before PR #145 redacted the doc).
3. **Firebase security hardening:** lock down public RTDB rules (`database.rules.json`), deploy `firestore.rules`, and enable Firestore TTL policy on `expiresAtTs` for the 4 `support_*` collections.
4. **UPI name lookup keys:** get Verification Suite keys from Easebuzz and set the repository variable `EASEBUZZ_VERIFY_KEY` and secret `EASEBUZZ_VERIFY_SALT`, then redeploy. Easebuzz may also need the VPS IP allowlisted. Until then the refund page takes the UPI ID without showing a name.

---

## 7. Quick-Start Checklist for Coding Agents

1. Run `python scripts/agent_bootstrap.py` (or `--setup` if hooks are off).
2. Read `AGENTS.md` (**Ponytail** + **Graphify** + **Current Architecture Quick-Map**).
3. On Windows PowerShell 5.1: use `;` instead of `&&`/`||`, and `node node_modules\vitest\vitest.mjs run` / `node node_modules\typescript\bin\tsc --noEmit` if `npx.cmd` is absent.
4. Verify before PR: backend Vitest + `tsc --noEmit`, frontend `tsc -b && vite build` (when touching `frontend/`). Never commit `.env`, API keys, or `firebase-service-account.json`.
5. Keep `AdditionalShipment` in `prisma/schema.prisma`, `CRON_ENABLED=false` locally, `/api/portal` mounted above `/api` auth, and `syncWhatsApp: false` on lifecycle emails.
6. After code changes, run `graphify update .` and update this file + affected `docs/*.md` specs in the same PR. Wait for `PR Validation` CI green and resolve all CodeAnt AI threads before squash-merging.


