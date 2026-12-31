# Youthnic OMS — App Guide & SOP (English)

> **App**: [https://shopify.youthnic.shop](https://shopify.youthnic.shop) · Automated Order Management System for **youthnic2024.myshopify.com**
> **Sign-in**: Google account (Firebase) — the same account you use for the OMS.
> **Last updated**: 2026-12-30 · Hindi version: [`APP_GUIDE_HI.md`](APP_GUIDE_HI.md)
>
> **Screenshots**: 49 full-page captures with real data live in the folder **`../../../app-screenshots/`** (next to the repository, on the local machine). They contain **real customer data, so they stay local — never commit them to the repo.** Open `app-screenshots/index.html` to browse all of them with captions. Images in this guide are linked with relative paths and render when you read this file on the local machine.

---

## 1. The app at a glance

The OMS runs the whole order journey for Youthnic:

```
Shopify order → OMS intake (New Order) → confirm → Ready to Dispatch
   → courier booking (Delhivery / Velocity) → label + invoice → Ready to Ship
   → pickup → In Transit → (NDR handling) → Delivered
   → payment received (prepaid settlement / COD remittance)
   → returns · exchanges · refunds · support desk
   → remittance reconciliation → analytics → monthly accounts pack
```

- **Orders before 2026-09-25 are never imported** (`ORDER_SYNC_START_DATE` cutoff).
- Orders sync from Shopify automatically **every 5 minutes**; webhooks update instantly.
- Exchange replacement orders (`-EX-FWD`, ₹0) are real shipments but **never counted as sales and never refunded**.

---

## 2. Sign in and the shell

1. Open **https://shopify.youthnic.shop** → **Sign in with Google**.
2. Left sidebar is the map of the app (collapse/expand with **Ctrl+B**). Light/dark theme is remembered per browser.
3. Every page: top row = page title + primary actions; content below.

| Sidebar item | Route | What it is |
|---|---|---|
| Home | `/` | Daily dashboard & KPIs |
| Orders | `/orders` | All order queues + bulk dispatch |
| Order Detail | `/orders/:id` | One order: 6 tabs |
| Returns | `/returns` | Reverse logistics, QC, refunds |
| Tracking | `/tracking` | Live courier tracking |
| Products | `/products` | Catalog & inventory |
| Support Desk | `/support` | Gmail customer tickets |
| Communications | `/communications` | Email / WhatsApp log |
| Finance & reporting → Remittance | `/remittance` | COD remittance & settlements (`/accounts` redirects here) |
| Finance & reporting → Reports | `/analytics` | P&L, courier, state, LTV, accounts pack |
| Tools | `/tools` | Delhivery serviceability, TAT, rate calc, COD ledger |
| Workflows | `/workflows` | Order journey designer + order lookup |
| Extensions | `/extensions/:slug` | Meta Ads, Google Ads, Search Console |
| Settings | `/settings` | Integrations, webhooks, team |
| Customer Return Portal | `/r/:token` | Public page for customers (no staff login) |

**Mobile & dark mode** — the same app adapts to phones (hamburger menu, 44px tap targets) and remembers a dark theme per browser. Screenshots: mobile `18-mobile-*.png` and dark `19-dark-*.png` (Home, Orders, Order Detail, Returns, Support Desk).

---

## 3. Page-by-page guide

### 3.1 Home (Dashboard) — `01-home.png`

Your morning page. Period tabs (7/30 days/all) change the sales and payment numbers; the work queues (awaiting label, NDR, late to dispatch) always cover every open order.

- **Dispatch SLA card**: a **prepaid** order (and an exchange replacement) must be packed and with the courier within **24h** of being received, a **COD** order within **48h** of being confirmed. The card shows how many are late, split prepaid and COD; click to open the late list. A printed label does not stop the clock, only courier pickup does.
- **Leakage after dispatch** (under the pipeline): failed deliveries and RTOs, their value, top reasons and whose side they are on; click for the full report (3.5a).
- **5 KPI cards**: Net Delivered Sales · Total Sale Orders (with exclusion badge for exchanges/duplicate drafts) · Cancel · RTO · Customer Return · **Payment Received (Bank/UTR)** · **Pending Payment (Due)**.
- **Order Lifecycle Reconciliation bar** proves the funnel adds up: Delivered + Open/Transit/NDR + Cancel + RTO + Return = Total Sale Orders.
- **Trend chart** with Revenue ₹ / Orders / Unit Qty modes and stacked lifecycle breakdown.
- **Payments & Bank Settlements**: 4 rails — **GoKwik Prepaid, PhonePe Prepaid, Delhivery COD, Velocity COD** — each with UTR-verified *Received* vs *Pending*. Click a rail to drill into `/orders?gateway=…`.
- **Queue** and **Rate Estimator** pop-ups, courier partner cards, top shipping destinations, recent orders.
- **Sync orders** button = manual Shopify sync (also automatic every 5 min).

**Daily use**: check Pending Payment, glance at the reconciliation bar, then go to Orders.

![Home dashboard](../../../app-screenshots/01-home.png)

### 3.2 Orders — `02-orders*.png`

The workhorse. Command header: **Sync Shopify · Sync Delhivery channel · Fetch external AWBs · Sync NDRs · Sync #DISPATCH_THIS · Export report**.
Revenue bento row (All orders / COD / GoKwik prepaid / PhonePe prepaid / AWB logistics cost) and triage cards (**Needs dispatch · Delhivery channel · SLA overdue · NDR exceptions · Exchange orders** — a card appears when it has something; click it to filter the table).

**The 9 queue tabs:**

| Tab | Meaning | Screenshot |
|---|---|---|
| All | every order | `02-orders.png` |
| New Order | received, not confirmed (unconfirmed prepaid & COD) | `02-orders-tab-new.png` |
| Ready to Dispatch | `#CONFIRMED` / `#DISPATCH_THIS`, no AWB yet | `02-orders-tab-ready-to-dispatch.png` |
| Ready to Ship | AWB + label done, waiting for courier pickup | `02-orders-tab-ready-to-ship.png` |
| In Transit | picked up → out for delivery (NDR attempts too) | `02-orders-tab-in-transit.png` |
| Delivered | delivered; return window + payment pending | `02-orders-tab-delivered.png` |
| Payment Received | money confirmed in the bank (UTR / settlement) | `02-orders-tab-payment-received.png` |
| Return / Cancel | return and cancellation queues | `02-orders-tab-return.png` · `02-orders-tab-cancel.png` |

**NDR exceptions** view: `02-orders-tab-ndr.png` (also via the triage card).

- **Search** accepts order name (`#26YOU6061`), AWB, return AWB or exchange AWB.
- Row **More** menu: cancel, delete, pickup, NDR resolution modal.
- Select rows → **floating bulk bar**: bulk **Dispatch**, **Download labels**, **Download Labels + Invoices** (printed strictly Label → Invoice per order), cancel.
- `#CONFIRMED` and `#DISPATCH_THIS` chips show approval state; payment logos (GoKwik/PhonePe/Delhivery/Velocity) show the channel.

![Orders page](../../../app-screenshots/02-orders.png)

### 3.3 Order Detail — `03-order-detail.png`

Open any order by clicking its row. Hero card: order id, status pills, total, and a live 4-step lifecycle stepper. Right sidebar: customer card + **WhatsApp / Call / Copy** buttons.

Six tabs:

1. **Overview** — items, money summary (Paid bar), the return/refund card, activity feed, **Next Step** banner (what to do now).
2. **Shipment** — courier booking, AWB, live 4-step carrier milestone stepper, **Refetch label** (for expired Velocity links), NDR actions, OMS Guru status.
3. **Payments** — gateway evidence (GoKwik → Easebuzz connector rail), settlement/UTR facts, refund details card (RRN/ARN/source chips). **Mark payment received** records a UTR by hand, with an optional screenshot. A free replacement that was booked as COD: **This is an exchange replacement**, then enter the original order number.
4. **Returns** — return eligibility checklist (recorded → delivered → within 7-day window), return cards with pickup-issue badge and actions.
5. **Details** — full customer data, RTO risk gauge, tags, notes, additional details.
6. **Packing Video** — VMS station recordings for this order (play, refresh link, sync from VMS).

Tab screenshots: `03-order-detail-tab-shipment.png` · `03-order-detail-tab-payments.png` · `03-order-detail-tab-returns.png` · `03-order-detail-tab-details.png` · `03-order-detail-tab-packing-video.png`

![Order detail](../../../app-screenshots/03-order-detail.png)

### 3.4 Returns — `04-returns.png`

Three segments only:

- **Return in Transit** — reverse pickup moving. Badges: **Pickup Issue** (failed attempt or >72h since scheduling) with **Cancel & Re-raise** (both couriers) and **Reschedule** (Delhivery only; Velocity has no API).
- **Return Received** — clean QC scan. Prepaid → refunded by itself, only the returned pieces; exchange → replacement order, no refund; COD → *COD refund pending*. With Cashfree switched on, the payout goes by itself when the checks pass; when one does not, the row shows **Payout waiting** and why. While it is off there is no badge or Cashfree button: pay by hand and use **Record COD Refund**.
- **Received with Issue** — QC `PARTIAL`/`REJECTED`. Use **Full / Partial / Hold / Reject** decision with reason, note, photos. Never auto-refunded.

Search by RRN/ARN, **Sync RRN** button, **Copy customer link** (portal), **Pay with Cashfree** (admins; only when payouts are on and the customer's details are stored), **Record COD Refund** (manual payout with masked bank/UPI details + audited **Reveal**).

![Returns](../../../app-screenshots/04-returns.png)

### 3.5 Tracking — `05-tracking.png`

Paste an AWB or order name. Live Delhivery/Velocity status, 5-stage transit stepper (Manifested → Picked Up → In Transit → Out for Delivery → Delivered), NDR alerts, full scan-events timeline, POD images.

### 3.5a Delivery leakage (Fulfillment → Delivery leakage)

Every shipped order with an open failed delivery (NDR) or an RTO: the courier's reason, the **side** it falls on, attempts, whether we shipped it late, amount and billed freight. Filter by side, export to CSV.

- **Refresh reasons from Velocity** pulls the latest reason and scans onto the orders. It changes no order status and messages nobody.
- **Sides** are read automatically: *Courier* (lost, damaged, not attempted, pincode not serviced, or "customer not reachable" with no out-for-delivery scan), *Our side* (wrong or badly packed item, address not checked), *Customer* (refused, cash not ready, asked for later, not reachable after going out), *Not clear* (no reason given). Change the side in the row if you know better.

### 3.6 Products — `06-products.png`

The Shopify catalog mirrored into the OMS: titles, variants/SKUs, images, and inventory levels (used by the support desk's stock checks).

### 3.7 Support Desk — `07-support.png`

Compact two-panel helpdesk on `contact@youthnic.com` Gmail.

- **Tickets** are `YN-00042`-style. New tickets are auto-acknowledged once (on by default).
- Replies are sent **inside the customer's Gmail thread** (never via Resend).
- **Case facts** panel: parcel stage, latest scan, failure reason, return/refund/replacement records, with discrepancies flagged. Flagged tickets are never auto-answered and show under **Human**.
- Composer tools: **+ COD link** · **+ Tracking link** · **Send COD form & close** (sends the portal refund form to the order's own contacts).
- **Rules** tab: `autoAcknowledge`, `aiReturnAssistant` (returns triage), `autoCreateOrders` (**off by default** — reshipments/orders need a human click).
- **Gmail** tab: connect the account (one-time, needs `gmail.send` scope), **Scan last 7/30 days** for older mail (backfills never email anyone).
- Correct a wrong intent with **Customer wants** before replying; **re-triage** button rebuilds the newest 50 open tickets.

More screenshots: ticket view `07-support-ticket.png` · Rules tab `07-support-rules.png` · Gmail tab `07-support-gmail.png`

![Support desk](../../../app-screenshots/07-support.png)

### 3.8 Communications — `08-communications.png`

Every outbound transactional email and WhatsApp message with its status. Public tracking links (`/api/communications/track/:id`) redirect customers to live courier pages without a login.

### 3.9 Remittance (Finance & reporting) — `09-remittance.png`

Where COD money gets reconciled:

- **Delivered-unremitted table**: orders delivered but whose COD the courier has not yet settled to the bank (requires a bank UTR; `RTO_INITIATED` excluded).
- **4-rail pending summary strip**: GoKwik Prepaid · PhonePe Prepaid · Delhivery COD · Velocity COD — UTR-verified received vs pending.
- Settlement imports (Easebuzz CSV/Gmail, PhonePe) and the Delhivery COD reconciliation ledger (Tools page) live close by.

![Remittance](../../../app-screenshots/09-remittance.png)

### 3.10 Reports / Analytics (Finance & reporting) — `10-analytics.png`

Six tabs:

1. **Monthly P&L** — date range filter, Order-cohort vs Delivery-date basis, empty-month toggle, CSV export.
2. **Courier** — manifested shipments only, delivered/RTO/return mix, actual forward + RTO freight per courier.
3. **State** — normalized Indian states, RTO/return rates, top cities.
4. **Customer LTV** — RFM segments (Champions → Cannot Lose), search, pagination, cohort CSV.
5. **Distribution** — email automation log (honest statuses: scheduled/manual only).
6. **Account Team Report** — monthly accounts pack: **download ZIP** or single workbooks (1–6), the **7 reconciliation checks + roll-forward**, and **manual send** (holds go to the hold list unless forced).

GST register (`/api/accounts/gst-register?month=`) and Tally exports are available to accounts from this page.

Tab screenshots: `10-analytics-tab-courier.png` · `10-analytics-tab-state.png` · `10-analytics-tab-customer-ltv.png` · `10-analytics-tab-distribution.png` · `10-analytics-tab-account-team-report.png`

![Analytics](../../../app-screenshots/10-analytics.png)

### 3.10a Accounts & Tally (Finance & reporting) — `/accounts`

Pick the accounting month, then:

- **Sales & Settlement Bridge** — state-wise sales against money received.
- **Charges & Provider Bills** — **Fetch Easebuzz & Velocity bills** reads the invoices from Gmail; upload PhonePe (or Easebuzz) invoice PDFs. Each provider shows bill total against our books; open **Order-wise** to see any parcel that is missing or billed differently. **Totals match, N to check** means the amounts agree but N parcels need a look. Stored files open from the **PDF / Excel** links. Delhivery is not in use from November 2026.
- **Bank & Reconcile** — checks that money reached the bank. Upload remittance, settlement or bank statement files; each credit is matched to its order by UTR. A line that is not verified still needs tracing.
- **Tally & Ledger** — Tally exports, the month-by-month statement (opening + collected − expenses = closing; add ad spend and other costs per month), profit and loss, trial balance.

### 3.11 Tools — `11-tools.png`

Delhivery logistics tools: **Serviceability** (pincode check), **TAT lookup** (delivery promise), **Rate Calculator** (actual shipping cost per AWB), and the **COD Reconciliation Ledger** (Delhivery remittance hub).

### 3.12 Workflows — `12-workflows.png`

Node-based journey designer: drag stages/decisions, edit branch conditions, save. Paste an **order name or AWB** to see where that order is on the map — current stage turns green, taken route lights up.

### 3.13 Extensions — `13-ext-meta-ads.png` · `14-ext-google-ads.png` · `15-ext-search-console.png`

- **Meta Ads**: connect the ad account and watch spend/campaigns.
- **Google Ads**: paste Client ID/Secret, Customer ID, Developer Token → **Connect with Google** (one grant also unlocks Search Console) → **Test connection**. Shows spend, impressions, clicks, CTR, conversions, ROAS, top campaigns (API v26).
- **Search Console**: paste the exact property (`sc-domain:youthnic.com`), then clicks, impressions, CTR, average position and top queries (data lags ~3 days).

Full connection walkthrough: [`../GOOGLE_ADS_SEARCH_CONSOLE.md`](../GOOGLE_ADS_SEARCH_CONSOLE.md).

### 3.14 Settings — `16-settings.png`

Stack telemetry, webhook setup (one-click Shopify registration), Delhivery pickup warehouse, email gateway, payment rails & settlement partners, brand logos, real-time event ingestion, and operator team accounts.

### 3.15 Customer Return Portal — `17-return-portal.png`

The public page a customer opens from their WhatsApp/email link (`/r/o.<orderId>.<hmac>` — signed, no login):

- live return/exchange status;
- **pickup-fix popup** when the courier failed: *I am available* / *change phone or address* / *pick another date* (within 7 days);
- **COD refund form**: UPI ID (name checked via Easebuzz where configured) or bank account + IFSC — stored AES-256-GCM encrypted; staff only see a masked label unless they audit-**Reveal**;
- the RRN receipt once the refund is paid.

> The link is the only credential — send it **only** to the order's own phone/email. Staff **Copy customer link** is unrestricted: paste it only into that customer's chat.

![Return portal](../../../app-screenshots/17-return-portal.png)

---

## 4. Standard Operating Procedures

### SOP 1 — Daily order processing (morning routine)

1. Open **Home**. Check *Pending Payment* and the reconciliation bar; switch period if needed.
2. Go to **Orders → New Order**. These are unconfirmed orders:
   - **Paid prepaid** orders usually move to *Ready to Dispatch* on their own (`paid` financial status auto-advances).
   - Anything still here needs confirmation: verify payment (Payments tab evidence) → **Confirm** button writes the `#CONFIRMED` tag to Shopify. COD orders need approval (`#COD_CONFIRMED` or low-RTO).
3. **Ready to Dispatch** tab → select one or many rows → **Dispatch**. The system books the courier (Delhivery `youthnic2024` channel or Velocity), generates the AWB + thermal 4R label, stamps `#DISPATCH_THIS`, and the order becomes **Ready to Ship**.
4. **Print**: single order → *Download label* / *Label + Invoice*; bulk → the bulk bar prints strictly **Label → Invoice → Label → Invoice** on 4x6".
5. Courier pickup happens via the scheduled pickup batch; orders move to **In Transit** on the first scan.
6. Track exceptions in **In Transit** (NDR badge) — see SOP 2.

**Golden rule**: an order is dispatched only from *Ready to Dispatch*, and only with `#CONFIRMED` / `#DISPATCH_THIS` present.

### SOP 2 — NDR (delivery exception) handling

1. Orders page → **Sync NDRs** (or open the NDR triage card / `02-orders-tab-ndr.png` view).
2. Open the order → **Shipment** tab → NDR actions, or the row's NDR modal.
3. Check the reason and side on **Delivery leakage**; raise *Courier* cases with Velocity/Delhivery.
4. Pick the resolution the customer confirmed (WhatsApp `youthnic_ndr_reschedule` is sent automatically): **reschedule delivery**, **edit address/phone**, **re-attempt**, or accept return.
5. Follow until *Delivered* or the parcel shows RTO. RTO parcels: do **not** refund automatically — prepaid waits for the parcel back, COD simply closes (money never collected).

### SOP 3 — Returns

1. Order page → **Returns** tab → create the return (items + reason). Customer gets the WhatsApp/email (`youthnic_return_created_prepaid` / `_cod`) with a **Track Return** link. For COD, the refund form follows once the courier has picked up the parcel.
2. Pickup is booked automatically (Delhivery/Velocity reverse AWB). Watch the **Return in Transit** segment.
3. **Pickup issue** badge (failed attempt / 72h SLA): the customer gets one automated fix message with the portal popup. If still stuck → **Cancel & Re-raise** (new AWB, works for both couriers; Velocity's cancel is async and verified on the tracking cron) or **Reschedule** (Delhivery only).
4. On arrival, warehouse QC scan decides: **approved** → prepaid refunds by itself, only the returned pieces; **issue** (partial/rejected), or the system cannot tell which piece came back → the owner decides Full/Partial/Hold/Reject.
5. **Exchange**: created from the return (or the support desk). On pickup completion the system creates the Shopify replacement order `#<order>-EX-FWD` at **₹0** which lands in *Ready to Dispatch* — dispatch it like any order, but it is **never a sale and never refunded**. If someone booked a replacement as a normal COD order, link it from its **Payments** tab so it stops showing as money due.

### SOP 4 — Refunds (the one-refund rule)

- Order refunds, return refunds, manual COD payouts and Cashfree payouts share one DB lock and Shopify check: **a second refund of the same order/lines is refused** with the original Ref ID. Never try to refund twice.
- **Prepaid**: refunds go through Shopify → RRN/ARN captured automatically → customer told in their open support email thread if there is one, else by email and WhatsApp (`youthnic_refund_processed`, then `youthnic_refund_rrn_update` when the RRN lands later).
- **COD**: the customer submits UPI/bank on the portal → paid through Cashfree (by itself when switched on and within limits; bank accounts, name mismatches, large or old ones need an admin to click **Pay with Cashfree**), or paid by hand → **Record COD Refund** (Reveal is audit-logged). Never pay by hand while a Cashfree payout is in progress. Details: [`../CASHFREE_PAYOUTS.md`](../CASHFREE_PAYOUTS.md).
- **Never** refund an exchange replacement (`-EX-FWD`) or re-refund an RTO that Shopify already refunded.

### SOP 5 — Revenue & settlement check (daily / weekly / monthly)

**Daily (5 min)** — *Finance & reporting → Remittance*:
1. Check the **4-rail summary strip**: Received (UTR-verified) vs Pending.
2. Open **Delivered-unremitted**: today's COD deliveries will be here until Delhivery/Velocity settle them; chase aging rows (days since delivery).
3. When a settlement file arrives (Easebuzz/PhonePe), import it (Remittance/Tools ledger); orders with matched UTR move to **Payment Received**.

**Weekly** — *Reports → Monthly P&L* with the delivery-date basis; sanity-check net sales vs remittance rails; glance at the Courier tab for freight anomalies.

**Monthly (12th, 09:00 IST automatic)** — the **accounts pack**:
1. Six workbooks + ZIP (Sales, Returns, Net Sales, Other Charges, Order-Level, Reconciliation) are generated. All **7 reconciliation checks** must pass, otherwise the pack is **held** and only goes to the hold list.
2. Download from *Reports → Account Team Report* (ZIP or single files), or use **Send** (with *force* to override a hold after review).
3. In **Accounts & Tally → Charges & Provider Bills**, fetch or upload the month's Easebuzz, Velocity and PhonePe bills. They are compared against booked charges; Tally export and the GST register (state-wise, `24AERPB8666E1ZB`) come from the same page.

**Revenue invariants**: exchange `-EX-FWD` orders and duplicate drafts are excluded from every sales number; payment received = bank-UTR-evidenced only.

### SOP 6 — Support desk routine

1. Open **Support Desk**. Tickets with flags (conflicting records, no scan 3 days, "delivered but not received"…) go to a person — start there.
2. Read the **Case facts** panel; the checking sentence is drafted for you. Send the reply in-thread (Gmail).
3. Returns/exchange/reshipment requests: the desk books them (one claim per order+action, ever). Reshipment of an RTO'd COD parcel = offer → customer replies a plain **YES** → `#<order>-RS` COD order is created (with `autoCreateOrders` off, you press the button; prepaid/part-paid is always a person's call).
4. New mail threads get `YN-…` numbers automatically; a customer quoting their number joins that ticket.
5. Once a week: **Rules** tab — review toggles; **Gmail** tab — reconnect if the token lost `gmail.send` (see Troubleshooting).

### SOP 7 — Communications you never send by hand

WhatsApp goes through KwikEngage. Its own **Flows** send order confirmed, shipped, delivered and cancelled. The app sends: out for delivery, delivery attempt failed, courier delay, courier has not collected the parcel, return to origin, return or exchange created, return pickup failed, return received, COD refund form, inspection decision, refund processed and bank reference. Refund and COD-form updates go into the customer's open support email thread instead, when there is one. `youthnic_rto_alert` was still waiting for Meta approval on 31 Dec 2026. Emails always come from **Youthnic \<contact@youthnic.com\>**. Full list: [`../KWIKENGAGE_WHATSAPP_INTEGRATION.md`](../KWIKENGAGE_WHATSAPP_INTEGRATION.md).

---

## 5. Invariants & guardrails (never break these)

| Rule | Why |
|---|---|
| Never refund an exchange (`-EX-FWD`) | Replacements are ₹0, `NOT_A_SALE` |
| One refund per order/lines (`oms-order-<id>` / `oms-return-<id>` keys, DB lock) | Double refunds are impossible by design |
| GSTIN on every invoice: `24AERPB8666E1ZB` | Legal |
| Orders before 2026-09-25 don't exist in the OMS | Sync cutoff |
| Portal links go only to the order's own phone/email | The link is the credential |
| `#CONFIRMED` + `#DISPATCH_THIS` before dispatch | Payment/RTO safety |
| COD refund bank details are encrypted + Reveal is audited | Customer data protection |
| Support replies always in the customer's Gmail thread | One conversation with the customer |

---

## 6. Troubleshooting quick reference

| Symptom | Fix |
|---|---|
| "Label pending" page instead of the PDF | **Shipment → Refetch label** (Velocity links expire; refetch downloads a fresh signed PDF) |
| Google Ads / Search Console show `—` | Reconnect with Google; check Developer Token access level (`../GOOGLE_ADS_SEARCH_CONSOLE.md`) |
| Support Desk cannot reply / Gmail tab asks to connect | Reconnect once so the refresh token carries `gmail.send` |
| WhatsApp message not delivered | KwikEngage → **Report & Logs → Logs** (accepted is not delivered); top up the **wallet**; check the template is approved |
| Return shows **Payout waiting** or **Payout failed** | The reason is under the badge. Fix it and **Pay with Cashfree** (shown only with payouts on and details stored), or pay by hand and **Record COD Refund** |
| An order looks stuck in a queue | Check its Order Detail → Next Step banner; use the page's sync buttons before assuming |
| Payment shows pending though money arrived | Remittance page: the UTR must be matched to the order (settlement import or ledger) |
| UPI name not shown on the portal form | Easebuzz Verification Suite keys not configured yet — take the UPI ID as-is and verify manually |

---

## 7. Pending operator actions that affect daily use

1. **Reconnect Gmail** (Support Desk → Gmail) so replies keep the `gmail.send` scope.
2. **Top up the KwikEngage wallet** and rotate its API key.
3. **Firebase security rules** lockdown (RTDB/Firestore) — support memory data.
4. **Easebuzz Verification Suite keys** for UPI-name lookup on the COD refund form.
5. **Switch on COD payouts** (Cashfree keys): [`../CASHFREE_PAYOUTS.md`](../CASHFREE_PAYOUTS.md).
6. **Send one WhatsApp test** from Settings and check it shows **Delivered** in KwikEngage.

*(Full technical state: [`../HANDOFF.md`](../HANDOFF.md).)*
