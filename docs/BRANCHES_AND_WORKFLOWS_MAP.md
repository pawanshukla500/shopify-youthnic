# Shopify Youthnic OMS — Git Branches & Workflows Architecture Map

This document maps all branches, PRs, subsystems, and working implementations across the Shopify Youthnic Order Management System (OMS). It serves as the primary system registry and graphify knowledge source for agents and developers.

---

## 1. Subsystem Architecture Overview

The system is organized into five major integrated domains:

```
┌────────────────────────────────────────────────────────────────────────┐
│                        Shopify Youthnic OMS                            │
├─────────────────────┬────────────────────┬─────────────────────────────┤
│ 1. Accounts & Tally │ 2. Returns & QC    │ 3. Multi-Carrier Logistics  │
│    - Double-Entry   │    - Barcode Scan  │    - Velocity Shipping      │
│    - Dynamic GST    │    - Auto-Refund   │    - Delhivery B2C          │
│    - Bank 3-Way Rec │    - COD Manual    │    - 4x6 Thermal Invoices   │
│    - Tally XML      │    - COD Payouts   │    - GSTIN 24AERPB8666E1ZB  │
├─────────────────────┴────────────────────┴─────────────────────────────┤
│ 4. Analytics & Workflows                 │ 5. Core Order Lifecycle     │
│    - RFM Customer Segments               │    - Workflow Designer      │
│    - Report Distribution Agent           │    - Order Money Cards      │
│    - Executive Digests                   │    - KwikEngage WhatsApp    │
└──────────────────────────────────────────┴─────────────────────────────┘
```

---

## 2. Detailed Branch Registry & Implementation History

### Domain A: Accounts, Financial Ledger & Tally Integration

#### `feature/accounting-financial-ledger-tally-and-graphify` (PR #88)
- **Status:** Merged (2026-11-06)
- **Key Modules:**
  - `src/modules/accounts/ledger.service.ts`: Full double-entry financial ledger enforcing `Debits == Credits`. Tracks Sales Invoices, Credit Notes, Gateway Settlement debits/credits, COD Remittances, Freight Invoices, and Bank Receipts.
  - `src/modules/accounts/gst.service.ts`: Dynamic multi-rate GST engine (5%, 12%, 18%) calculating IGST, CGST, SGST from order line items. Removes legacy hardcoded 18% assumption.
  - `src/modules/accounts/bank-reconciliation.service.ts`: 3-way automated matching engine reconciling Orders, Gateway Settlements (GoKwik, Easebuzz, PhonePe), and Bank Statement UTRs (supports ICICI, HDFC, SBI, Kotak statement formats).
  - `src/modules/accounts/tally-integration.service.ts`: Native Tally ERP 9 / TallyPrime XML export for Sales, Credit Notes, Gateway Expenses, Freight Expenses, and Bank Receipts.
  - `src/modules/accounts/monthly-closing.service.ts`: Monthly accounting period finalization with application-level `CLOSED` checks; concurrency and explicit reopening still require approval and end-to-end validation.
  - `src/modules/accounts/freight-engine.service.ts`: Freight expense deduplication engine tracking forward, RTO, reverse pickup, COD charges, and weight adjustments across Delhivery and Velocity.
  - `.agents/rules/graphify.md` & `.agents/skills/graphify/`: Installed and verified Graphify knowledge graph engine.

#### `feature/tally-carry-forward-and-voucher-engine` (PR #85)
- **Status:** Merged
- **Key Features:** 8-sheet Excel accounting voucher workbook, Indian state POS code mappings, and carry-forward ledger balances.

#### `feature/tally-state-monthly-accounts-report` (PR #84)
- **Status:** Merged
- **Key Features:** State-wise sales, returns, and net revenue matrix with contribution analysis and Excel export formulas.

#### `fix/gokwik-settlement-refund-reconciliation` (PR #82)
- **Status:** Merged
- **Key Features:** GoKwik & Easebuzz payment gateway fee deduplication, MDR separation, refund debit tracking, and 3-way settlement UTR reconciliation.

#### `fix/order-money-card-net-bank-breakdown` (PR #81)
- **Status:** Merged
- **Key Features:** `OrderMoneyCard` in order detail displaying gross sales, discount, customer collected amount, gateway fees + GST, and final net bank credit.

---

### Domain B: Returns, QC & Refund Automation

#### `feature/return-scan-auto-refund-ekta-whatsapp` (PR #86) & `fix/whatsapp-ekta-dedup-and-test-guard` (PR #87)
- **Status:** Merged to `main`
- **Key Modules:**
  - `src/modules/returns/return-scan.service.ts`: Physical warehouse barcode scanning endpoint (`POST /api/returns/scan`). Automatically validates return waybills and updates status to `RECEIVED`.
  - `src/modules/returns/return.service.ts`: Automated refund engine for prepaid orders. Calculates exact pro-rated item prices, line item taxes, and issues Shopify refund via GraphQL Admin API.
  - `src/modules/whatsapp/whatsapp-gateway.service.ts`: staff alert to Ekta through the self-hosted gateway; switched off by default (the gateway is not in use).
  - Duplicate notification guard & test environment mock guard preventing live WhatsApp sends during automated CI/tests.

#### Exchange Order Invariant (`exchange_order` & `main` commit `5dad0e1`)
- **Critical Business Invariant:**
  - Exchange orders must not be refunded automatically or queued for refund. Verify both the `isExchange` flag and relevant Shopify tags in every return-creation and scanning path; legacy COD paths may not consistently set the flag.

#### `feat/cod-manual-refund-and-single-refund-guard` & `docs/COD_MANUAL_REFUND_AND_REVERSE_LOGISTICS_SPEC.md`
- **Status:** Active in core returns flow
- **Key Features:**
  - Manual COD refund queue: When a COD return is scanned, after approved or partial QC the return enters `returnStatus=REFUND_PENDING` and `refundStatus=PENDING`.
  - Finance operator must supply a Bank UTR / Transaction Reference **or** a screenshot proof, per the configured manual refund policy.
  - Concurrency lock and single-refund guard preventing double payout.
  - Since PR #161 the payout can go through Cashfree instead of by hand.

#### Automatic return refunds & Cashfree COD payouts (PR #161)
- **Status:** Merged
- **Key Modules:**
  - `src/modules/payouts/` (`cashfree.client.ts`, `cod-payout.service.ts`), table `RefundPayout`, webhook `POST /webhooks/cashfree/payouts`, cron `CRON_COD_PAYOUTS`. See `docs/CASHFREE_PAYOUTS.md`.
  - `src/modules/returns/refund-guard.ts`: shared refund lock and the exchange/COD checks.
  - `src/modules/support/ticket-update.ts`: refund and COD-form updates into the open support thread.

---

### Domain C: Multi-Carrier Shipping & Logistics

#### `feat/velocity-tracking-thermal-labels-ponytail` (PR #54), `velocityshipping`, & `velocity_return_support`
- **Status:** Primary courier in production
- **Key Modules:**
  - `src/modules/velocity/velocity.service.ts`: Multi-carrier aggregator integrating Bluedart, Ekart, Amazon Shipping, and Shadowfax.
  - Automated COD remittance polling, bank UTR mapping, and carrier fee ledger sync.
  - `4x6 Thermal GST Tax Invoice`: Formatted for thermal label printers (4x6 inch) with registered GSTIN `24AERPB8666E1ZB`.
  - Standardized customer tracking URLs via `getTrackingUrl()` (`https://www.velocityshipping.in/track/<AWB>` for Velocity, `https://www.delhivery.com/track/package/<AWB>` for Delhivery; public email redirect at `/api/communications/track/:id`).

#### `feat/delhivery-delay-watchlist` & `delhivery`
- **Status:** Secondary courier / Watchlist monitoring
- **Key Modules:**
  - `src/modules/shipping/delhivery.service.ts`: Delhivery B2C Surface/Express logistics.
  - Reverse pickup booking and electronic proof of delivery (`ePOD`) download.
  - SLA monitoring and delay watchlist tracking for in-transit shipments.
  - Delhivery B2C Miles wallet ledger balance tracking.

---

### Domain D: Analytics, Workflows & Customer Engagement

#### `feature/analytics-reporter-account-strategist-distribution` (PR #83)
- **Status:** Merged
- **Key Modules:**
  - Executive KPI digests (Gross Sales, Return Rates, RTO %, Gateway Fees, Net Profit).
  - RFM customer segmentation (Recency, Frequency, Monetary value).
  - Territorial sales report distribution automation.

#### `feat_workflow_trees_and_sidebar_mapping` (PR #80)
- **Status:** Merged
- **Key Features:**
  - Interactive SVG workflow trees in the application sidebar.
  - Real-time queue counters (Pending Dispatch, In Transit, Out for Delivery, Return In Progress, QC Pending, Refund Needed).
  - Deep-link navigation into filtered views.

#### `kwikengage`
- **Status:** Production
- **Key Features:**
  - Customer WhatsApp through the KwikEngage API and its Shopify Flows; see `docs/KWIKENGAGE_WHATSAPP_INTEGRATION.md`.

---

## 3. Key Invariants & Policies for Future Agents

1. **GSTIN Number:**
   - Always use `24AERPB8666E1ZB` (VB Exports / Youthnic). Never use placeholder `24AAFFV1234P1Z8`.
2. **Double-Entry Ledger:**
   - Every financial voucher must have balanced debits and credits (`sum(debits) == sum(credits)`).
3. **Exchange Orders Guard:**
   - Any order marked with `isExchange: true` or tagged `EXCHANGE` must never have automated refunds initiated.
4. **Gateway Deduplication:**
   - GoKwik and Easebuzz share transactions: GoKwik handles checkout aggregation; Easebuzz handles pg processing. Never double-book MDR charges.
5. **Carrier Distinction:**
   - Keep Delhivery direct shipments separate from Velocity aggregator shipments (which may use underlying Bluedart/Ekart/Delhivery legs).
6. **Graphify Rule:**
   - Always keep the knowledge graph updated after modifying code using `graphify update .`.

---

## 4. Recent Merged PRs (PR #131 – PR #161, Updated 2026-12-31)

| PR | Commit | Area / Summary |
| :--- | :--- | :--- |
| `#131` | `d2e74d3` | VMS Packing Video tab & pickup-gated Shopify `<OrderID>-EX-FWD` exchanges |
| `#132` | `522006c` | Durable Firebase label storage, Velocity/OMSguru refetch & 4x6 fallback barcodes |
| `#133` | `db5e2a6` | Auto-move paid Prepaid, `#CONFIRMED`, and `COD_CONFIRMED` orders from New → Dispatch (`*/5` sync) |
| `#134` | `5db63d5` | Figma-driven Dashboard redesign & brand logo parity |
| `#135` | `dde0934` | Compact Figma-driven Orders & Order Detail (all 6 tabs) redesign |
| — | `fadd386`–`0455d30` | Public `/api/communications/track/:id` redirect, rebuilt templates & unified `Youthnic <contact@youthnic.com>` sender |
| `#136`–`#140` | `cef8d22`–`6780515` | Support Gmail sync, Connect Gmail OAuth, Shopify-only filter, HTML escaping & multi-order `EX-FWD` escalation |
| `#141` | `8c6e676` | Permanent order-wise COD portal link (`/r/o.<orderId>.<hmac>`), RRN receipt & quote stripping |
| `#142` | `5b53d92` | Saleor-style UI/UX, Inter font, Overview charts, `POST /graphql`, `/extensions/:slug`, Brandfetch logos & `/remittance` |
| `#143`–`#144` | `20cf835`–`597acfb` | Return Portal fix, compact `44px` Frappe Helpdesk 2-panel shell, Gmail chat box, Muse 3-agent pipeline & 30d Firebase memory |
| `#145` | `f38c137` | Two-way Gmail-thread replies (`gmail.send`), `Send COD form & close`, and 10/10 live `UTILITY` WhatsApp templates |
| `#146` | `e9d0e56` | Exchange & duplicate-draft exclusion from expected payments/revenue, **`Finance & reporting`** nav + `₹` icons across INR screens, Easebuzz split CSV healing |
| `#147` | `eb429cf` | 3 new approved `UTILITY` WhatsApp templates (`youthnic_return_created_prepaid`, `youthnic_return_created_cod`, 2-CTA `youthnic_exchange_created`), verified live `HTTP 201` on `+919426279142` |
| `#148` | `44d6ea6` | Guides, specs, `.env.example` and agent quick-map through PR #147 |
| `#149` | `3d8b0dc` | Support ticket numbers, auto-acknowledgement, AI returns assistant |
| `#150` | `845c000` | One-click Google connect for Ads and Search Console |
| `#151` | `0d26b3c` | Easebuzz files that mix sheets with different columns |
| `#152` | `90a3ecf` | Simpler, safer COD refund page |
| `#153` | `c9fca4b` | Reports & Overview accuracy, KPIs, exchange tracking, reconciliation |
| `#154` | `0ca848f` | Verified case facts, RTO reshipment, one-time order actions |
| `#155` | `9a80ddc` | Monthly rupee reconciliation bridge and new Monthly Recon UI |
| `#156` | `fb1689a` | Accounts & Tally fixes; `/accounts` visible |
| `#157` | `7669cfa` | Bilingual app guides |
| `#158` | `6d2ea4e` | CodeAnt backlog fixes from #150, #152, #154 |
| `#159` | `c38319b` | Dispatch SLA, delivery leakage, exchange linking, courier bills, month statement |
| `#160` | `e8eb733` | Faster loading, stricter input validation |
| `#161` | `8590d0a` | Automatic return refunds, Cashfree COD payouts, working WhatsApp updates |
