# Youthnic OMS — ऐप गाइड और SOP (हिंदी)

> **ऐप**: [https://shopify.youthnic.shop](https://shopify.youthnic.shop) · **youthnic2024.myshopify.com** का ऑटोमेटेड ऑर्डर मैनेजमेंट सिस्टम
> **लॉगिन**: Google अकाउंट (Firebase) — वही अकाउंट जो आप OMS के लिए इस्तेमाल करते हैं।
> **आख़िरी अपडेट**: 30-12-2026 · English संस्करण: [`APP_GUIDE.md`](APP_GUIDE.md)
>
> **स्क्रीनशॉट**: असली डेटा के 49 फ़ुल-पेज स्क्रीनशॉट **`../../../app-screenshots/`** फ़ोल्डर में हैं (repo के बगल में, लोकल मशीन पर)। इनमें **असली कस्टमर डेटा है — ये सिर्फ़ लोकल रहेंगे, repo में कभी commit न करें।** `app-screenshots/index.html` खोलें — सारे स्क्रीनशॉट कैप्शन के साथ एक साथ दिखेंगे।

---

## 1. ऐप एक नज़र में

OMS Youthnic के पूरे ऑर्डर सफ़र को चलाता है:

```
Shopify ऑर्डर → OMS intake (New Order) → confirm → Ready to Dispatch
   → कूरियर बुकिंग (Delhivery / Velocity) → label + invoice → Ready to Ship
   → pickup → In Transit → (NDR हैंडलिंग) → Delivered
   → पेमेंट मिलना (prepaid settlement / COD remittance)
   → returns · exchanges · refunds · support desk
   → remittance reconciliation → analytics → महीने का accounts pack
```

- **25-09-2026 से पहले** के ऑर्डर कभी import नहीं होते (`ORDER_SYNC_START_DATE` cutoff)।
- Shopify से ऑर्डर हर **5 मिनट** में अपने-आप sync होते हैं; webhook से तुरंत अपडेट आता है।
- Exchange replacement ऑर्डर (`-EX-FWD`, ₹0) असली शिपमेंट हैं, लेकिन **कभी sale नहीं गिने जाते और कभी refund नहीं होते**।

---

## 2. लॉगिन और ऐप का ढांचा

1. **https://shopify.youthnic.shop** खोलें → **Sign in with Google**.
2. बाईं sidebar पूरे ऐप का नक्शा है (**Ctrl+B** से छोटा/बड़ा)। Light/dark theme ब्राउज़र में याद रहता है।
3. हर पेज पर: ऊपर title + मुख्य buttons, नीचे content।

| Sidebar आइटम | Route | क्या है |
|---|---|---|
| Home | `/` | रोज़ का dashboard और KPI |
| Orders | `/orders` | सारे order queue + bulk dispatch |
| Order Detail | `/orders/:id` | एक ऑर्डर: 6 tabs |
| Returns | `/returns` | Reverse logistics, QC, refunds |
| Tracking | `/tracking` | लाइव कूरियर ट्रैकिंग |
| Products | `/products` | कैटलॉग और inventory |
| Support Desk | `/support` | Gmail कस्टमर tickets |
| Communications | `/communications` | Email / WhatsApp लॉग |
| Finance & reporting → Remittance | `/remittance` | COD remittance और settlements |
| Finance & reporting → Reports | `/analytics` | P&L, courier, state, LTV, accounts pack |
| Tools | `/tools` | Delhivery serviceability, TAT, rate calc, COD ledger |
| Workflows | `/workflows` | ऑर्डर जर्नी designer + order lookup |
| Extensions | `/extensions/:slug` | Meta Ads, Google Ads, Search Console |
| Settings | `/settings` | Integrations, webhooks, टीम |
| Customer Return Portal | `/r/:token` | कस्टमर का पब्लिक पेज (staff लॉगिन नहीं) |

**Mobile और dark mode** — ऐप मोबाइल पर भी चलता है (hamburger menu, 44px touch targets) और dark theme ब्राउज़र में याद रहती है। स्क्रीनशॉट: mobile `18-mobile-*.png` और dark `19-dark-*.png` (Home, Orders, Order Detail, Returns, Support Desk)।

---

## 3. पेज-दर-पेज गाइड

### 3.1 Home (Dashboard) — `01-home.png`

सुबह का पहला पेज। Period tabs (7/30 दिन/all) से सारे नंबर बदलते हैं।

- **Dispatch SLA कार्ड**: **Prepaid** order (और exchange replacement) मिलने के **24 घंटे** में, और **COD** order confirm होने के **48 घंटे** में pack होकर कूरियर के पास होना चाहिए। कार्ड बताता है कितने late हैं (prepaid और COD अलग); क्लिक करके late list खोलें। Label print होने से घड़ी नहीं रुकती, कूरियर pickup से रुकती है। Period बदलने से sales/payment के आँकड़े बदलते हैं; काम की कतारें (label बाकी, NDR, late) हमेशा सभी खुले ऑर्डर गिनती हैं।
- **Leakage after dispatch** (pipeline के नीचे): failed delivery और RTO, उनकी कीमत, मुख्य कारण और गलती किस तरफ़ की; पूरी रिपोर्ट के लिए क्लिक करें (3.5a)।
- **5 KPI कार्ड**: Net Delivered Sales · Total Sale Orders (exchanges/duplicate drafts अलग दिखते हैं) · Cancel · RTO · Customer Return · **Payment Received (Bank/UTR)** · **Pending Payment (Due)**।
- **Order Lifecycle Reconciliation bar** साबित करती है कि गिनती मिलती है: Delivered + Open/Transit/NDR + Cancel + RTO + Return = Total Sale Orders।
- **Trend chart** — Revenue ₹ / Orders / Unit Qty modes।
- **Payments & Bank Settlements**: 4 रेल — **GoKwik Prepaid, PhonePe Prepaid, Delhivery COD, Velocity COD** — हर एक में UTR से verified *Received* vs *Pending*। रेल पर क्लिक करके `/orders?gateway=…` में ऑर्डर देख सकते हैं।
- **Queue** और **Rate Estimator** popup, कूरियर पार्टनर कार्ड, top shipping destinations, हाल के ऑर्डर।
- **Sync orders** button = मैनुअल Shopify sync (वरना हर 5 मिनट में अपने-आप)।

**रोज़ का इस्तेमाल**: Pending Payment देखें, reconciliation bar पर नज़र, फिर Orders पर जाएँ।

![Home dashboard](../../../app-screenshots/01-home.png)

### 3.2 Orders — `02-orders*.png`

सबसे ज़्यादा काम का पेज। ऊपर के buttons: **Sync Shopify · Sync Delhivery channel · Fetch external AWBs · Sync NDRs · Sync #DISPATCH_THIS · Export report**।
Revenue row (All orders / COD / GoKwik prepaid / PhonePe prepaid / AWB logistics cost) और triage कार्ड (**Needs dispatch · Delhivery channel · SLA overdue · NDR exceptions · Exchange orders** — जिस कार्ड में कुछ हो वही दिखता है; क्लिक = table filter)।

**9 queue tabs:**

| Tab | मतलब | स्क्रीनशॉट |
|---|---|---|
| All | सभी ऑर्डर | `02-orders.png` |
| New Order | आया, पर confirm नहीं | `02-orders-tab-new.png` |
| Ready to Dispatch | `#CONFIRMED` / `#DISPATCH_THIS`, AWB बाकी | `02-orders-tab-ready-to-dispatch.png` |
| Ready to Ship | AWB + label हो गया, pickup बाकी | `02-orders-tab-ready-to-ship.png` |
| In Transit | pickup हो गया → delivery तक (NDR भी) | `02-orders-tab-in-transit.png` |
| Delivered | deliver हो गया; return window + payment pending | `02-orders-tab-delivered.png` |
| Payment Received | पैसा बैंक में confirm (UTR / settlement) | `02-orders-tab-payment-received.png` |
| Return / Cancel | return और cancellation queue | `02-orders-tab-return.png` · `02-orders-tab-cancel.png` |

**NDR exceptions** व्यू: `02-orders-tab-ndr.png` (triage कार्ड से भी)।

- **Search** में order name (`#26YOU6061`), AWB, return AWB या exchange AWB डालें।
- Row के **More** menu: cancel, delete, pickup, NDR resolution modal।
- Rows select करें → **floating bulk bar**: bulk **Dispatch**, **Download labels**, **Download Labels + Invoices** (हर ऑर्डर का पहले Label → फिर Invoice), cancel।
- `#CONFIRMED` और `#DISPATCH_THIS` chips approval दिखाते हैं; payment logos (GoKwik/PhonePe/Delhivery/Velocity) channel बताते हैं।

![Orders page](../../../app-screenshots/02-orders.png)

### 3.3 Order Detail — `03-order-detail.png`

किसी भी row पर क्लिक करके ऑर्डर खोलें। ऊपर hero card: order id, status pills, total, और 4-step lifecycle stepper। दाईं तरफ़: कस्टमर कार्ड + **WhatsApp / Call / Copy** buttons।

छह tabs:

1. **Overview** — items, पैसे का summary (Paid bar), return/refund card, activity feed, **Next Step** banner (अभी क्या करना है)।
2. **Shipment** — कूरियर बुकिंग, AWB, लाइव 4-step milestone stepper, **Refetch label** (Velocity के एक्स्पायर लिंक के लिए), NDR actions, OMS Guru status।
3. **Payments** — gateway evidence (GoKwik → Easebuzz rail), settlement/UTR, refund details card (RRN/ARN chips)।
4. **Returns** — return eligibility checklist (recorded → delivered → 7-दिन की window), pickup-issue badge वाले return cards।
5. **Details** — पूरा कस्टमर डेटा, RTO risk gauge, tags, notes।
6. **Packing Video** — इस ऑर्डर की VMS पैकिंग रिकॉर्डिंग (play, refresh, sync)।

Tabs के स्क्रीनशॉट: `03-order-detail-tab-shipment.png` · `03-order-detail-tab-payments.png` · `03-order-detail-tab-returns.png` · `03-order-detail-tab-details.png` · `03-order-detail-tab-packing-video.png`

![Order detail](../../../app-screenshots/03-order-detail.png)

### 3.4 Returns — `04-returns.png`

सिर्फ़ तीन segments:

- **Return in Transit** — reverse pickup चल रहा है। **Pickup Issue** badge (failed attempt या 72 घंटे से ज़्यादा): **Cancel & Re-raise** (दोनों courier) और **Reschedule** (सिर्फ़ Delhivery; Velocity के पास API नहीं)।
- **Return Received** — QC scan साफ़। Prepaid → refund अपने-आप, सिर्फ़ लौटाए गए pieces का; exchange → replacement order, refund नहीं; COD → *COD refund pending*। Cashfree चालू हो और सारी checks pass हों तो payout अपने-आप जाता है; कोई check fail हो तो row पर **Payout waiting** और वजह दिखती है। Cashfree बंद हो तो न यह badge दिखता है न Cashfree button: हाथ से payment करके **Record COD Refund** दबाएँ।
- **Received with Issue** — QC `PARTIAL`/`REJECTED`। **Full / Partial / Hold / Reject** फ़ैसला लें (reason, note, photos के साथ)। ये कभी अपने-आप refund नहीं होते।

RRN/ARN से search, **Sync RRN** button, **Copy customer link** (portal), **Pay with Cashfree** (सिर्फ़ admin; जब payouts चालू हों और कस्टमर की details saved हों), **Record COD Refund** (masked bank/UPI details + audited **Reveal**)।

![Returns](../../../app-screenshots/04-returns.png)

### 3.5 Tracking — `05-tracking.png`

AWB या order name पड़ें। लाइव Delhivery/Velocity status, 5-step stepper (Manifested → Picked Up → In Transit → Out for Delivery → Delivered), NDR alerts, पूरा scan timeline, POD images।

### 3.5a Delivery leakage (Fulfillment → Delivery leakage)

हर भेजा हुआ order जिसकी delivery fail (NDR) है या RTO हुआ: कूरियर का कारण, गलती किस **side** की, कितने attempts, हमने late भेजा या नहीं, amount और freight। Side से filter करें, CSV export करें।

- **Refresh reasons from Velocity** ताज़ा कारण और scans order पर सेव करता है। इससे कोई order status नहीं बदलता और किसी को message नहीं जाता।
- **Side** अपने-आप तय होती है: *Courier* (खोया, damaged, attempt नहीं किया, pincode service नहीं, या out-for-delivery scan के बिना "customer not reachable"), *Our side* (गलत या खराब packing, address check नहीं किया), *Customer* (मना किया, cash तैयार नहीं, बाद में देने को कहा, delivery पर निकलने के बाद भी नहीं मिला), *Not clear* (कारण नहीं दिया)। आपको सही पता हो तो row में side बदल दें।

### 3.6 Products — `06-products.png`

Shopify का कैटलॉग OMS में: titles, variants/SKU, images और inventory (support desk की stock check यहीं से होती है)।

### 3.7 Support Desk — `07-support.png`

`contact@youthnic.com` Gmail पर बना compact दो-पैनल helpdesk।

- Tickets `YN-00042` जैसे होते हैं। नया ticket एक बार अपने-आप acknowledge होता है (डिफ़ॉल्ट पर चालू)।
- Reply कस्टमर की **Gmail thread के अंदर** जाता है (कभी Resend से नहीं)।
- **Case facts** panel: parcel stage, latest scan, fail होने की वजह, return/refund/replacement records; discrepancies flagged। Flagged ticket कभी अपने-आप जवाब नहीं पाता — **Human** filter में दिखता है।
- Composer में: **+ COD link** · **+ Tracking link** · **Send COD form & close**।
- **Rules** tab: `autoAcknowledge`, `aiReturnAssistant`, `autoCreateOrders` (**डिफ़ॉल्ट पर बंद** — reshipment/नया ऑर्डर बनाने के लिए इंसान के click चाहिए)।
- **Gmail** tab: अकाउंट connect (एक बार, `gmail.send` scope), **Scan last 7/30 days** पुराना mail लाने के लिए (backfill से किसी को mail नहीं जाता)।
- ग़लत intent **Customer wants** से ठीक करें; **re-triage** button नए 50 open tickets के facts फिर बनाता है।

और स्क्रीनशॉट: ticket view `07-support-ticket.png` · Rules tab `07-support-rules.png` · Gmail tab `07-support-gmail.png`

![Support desk](../../../app-screenshots/07-support.png)

### 3.8 Communications — `08-communications.png`

हर भेजा गया transactional email और WhatsApp message अपने status के साथ। पब्लिक tracking links (`/api/communications/track/:id`) कस्टमर को बिना लॉगिन लाइव कूरियर पेज पर ले जाते हैं।

### 3.9 Remittance (Finance & reporting) — `09-remittance.png`

COD पैसों का हिसाब:

- **Delivered-unremitted table**: deliver तो हो गया, पर courier का COD अभी बैंक में नहीं आया (bank UTR ज़रूरी; `RTO_INITIATED` अलग)।
- **4-rail pending summary strip**: GoKwik Prepaid · PhonePe Prepaid · Delhivery COD · Velocity COD — UTR-verified received vs pending।
- Settlement import (Easebuzz CSV/Gmail, PhonePe) और Delhivery COD ledger (Tools पेज) पास में ही हैं।

![Remittance](../../../app-screenshots/09-remittance.png)

### 3.10 Reports / Analytics (Finance & reporting) — `10-analytics.png`

छह tabs:

1. **Monthly P&L** — date range, Order-cohort vs Delivery-date basis, empty months, CSV export।
2. **Courier** — सिर्फ़ manifested shipments, delivered/RTO/return mix, असली forward + RTO freight।
3. **State** — भारत के states, RTO/return rates, top cities।
4. **Customer LTV** — RFM segments (Champions → Cannot Lose), search, pagination, CSV।
5. **Distribution** — email automation लॉग।
6. **Account Team Report** — महीने का accounts pack: **ZIP download** या अलग-अलग workbooks (1–6), **7 reconciliation checks + roll-forward**, और **manual send** (hold review के बाद force से भेजा जा सकता है)।

GST register और Tally export भी इसी पेज से।

Tabs के स्क्रीनशॉट: `10-analytics-tab-courier.png` · `10-analytics-tab-state.png` · `10-analytics-tab-customer-ltv.png` · `10-analytics-tab-distribution.png` · `10-analytics-tab-account-team-report.png`

![Analytics](../../../app-screenshots/10-analytics.png)

### Accounts & Tally (Finance & reporting) — `/accounts`

पहले महीना चुनें, फिर:

- **Sales & Settlement Bridge** — state-wise sales बनाम मिला हुआ पैसा।
- **Charges & Provider Bills** — **Fetch Easebuzz & Velocity bills** Gmail से invoice पढ़ता है; PhonePe (या Easebuzz) का PDF upload करें। हर provider का bill total हमारे books से मिलता है; **Order-wise** खोलकर देखें कौन सा parcel गायब है या अलग billed है। **Totals match, N to check** का मतलब है कि रकम मिलती है, पर N parcel देखने होंगे। November 2026 से Delhivery इस्तेमाल में नहीं है।
- **Bank & Reconcile** — पैसा bank में पहुँचा या नहीं, इसकी जाँच। Remittance, settlement या bank statement file upload करें; हर credit UTR से अपने ऑर्डर से match होता है।
- **Tally & Ledger** — Tally export, महीने-दर-महीने का statement (opening + collected − खर्च = closing; ads जैसे खर्च हर महीने जोड़ें), profit & loss, trial balance।

**Exchange replacement जो गलती से COD बन गया:** उस ऑर्डर के **Payments** tab में **This is an exchange replacement** दबाकर original order number डालें।
**हाथ से payment दर्ज करना:** **Mark payment received** में UTR, amount और (चाहें तो) screenshot डालें।

### 3.11 Tools — `11-tools.png`

Delhivery के logistics tools: **Serviceability** (pincode check), **TAT lookup** (delivery promise), **Rate Calculator** (हर AWB का असली shipping cost), और **COD Reconciliation Ledger**।

### 3.12 Workflows — `12-workflows.png`

Node-based जर्नी designer: stages/decisions खींचकर रखें, conditions बदलें, save करें। **Order name या AWB** डालकर देखें कि ऑर्डर नक्शे पर कहाँ खड़ा है — मौजूदा stage हरा, route रोशन।

### 3.13 Extensions — `13-ext-meta-ads.png` · `14-ext-google-ads.png` · `15-ext-search-console.png`

- **Meta Ads**: ad अकाउंट connect करके spend/campaigns देखें।
- **Google Ads**: Client ID/Secret, Customer ID, Developer Token → **Connect with Google** (एक grant से Search Console भी खुल जाता है) → **Test connection**। Spend, impressions, clicks, CTR, conversions, ROAS, top campaigns (API v26)।
- **Search Console**: exact property (`sc-domain:youthnic.com`) डालें → clicks, impressions, CTR, position, top queries (डेटा ~3 दिन लेट)।

पूरा connection तरीका: [`../GOOGLE_ADS_SEARCH_CONSOLE.md`](../GOOGLE_ADS_SEARCH_CONSOLE.md)।

### 3.14 Settings — `16-settings.png`

Stack telemetry, webhook setup (one-click Shopify registration), Delhivery pickup warehouse, email gateway, payment rails व settlement partners, brand logos, real-time event ingestion और operator टीम।

### 3.15 Customer Return Portal — `17-return-portal.png`

कस्टमर अपने WhatsApp/email link से खोलता है (`/r/o.<orderId>.<hmac>` — signed, कोई लॉगिन नहीं):

- लाइव return/exchange status;
- pickup fail होने पर **fix popup**: *मैं उपलब्ध हूँ* / *phone या address बदलें* / *दूसरी तारीख़* (7 दिन के अंदर);
- **COD refund form**: UPI ID (Easebuzz से name check, जहाँ configure हो) या bank account + IFSC — AES-256-GCM में encrypted; staff को सिर्फ़ masked label दिखता है, **Reveal** audit होता है;
- refund होने के बाद RRN receipt।

> Link ही एकमात्र credential है — इसे **सिर्फ़ उसी ऑर्डर के phone/email** पर भेजें। Staff वाला **Copy customer link** unrestricted है: सिर्फ़ उसी कस्टमर की chat में paste करें।

![Return portal](../../../app-screenshots/17-return-portal.png)

---

## 4. स्टैंडर्ड ऑपरेटिंग प्रक्रियाएँ (SOP)

### SOP 1 — रोज़ का ऑर्डर प्रोसेसिंग (सुबह का routine)

1. **Home** खोलें। *Pending Payment* और reconciliation bar देखें।
2. **Orders → New Order** पर जाएँ। यहाँ unconfirmed ऑर्डर होते हैं:
   - **Paid prepaid** ऑर्डर अपने-आप *Ready to Dispatch* चले जाते हैं।
   - जो यहीं रुके हैं उनकी पुष्टि करें: payment evidence (Payments tab) देखें → **Confirm** से Shopify पर `#CONFIRMED` tag लिख जाता है। COD के लिए approval (`#COD_CONFIRMED` या low-RTO) चाहिए।
3. **Ready to Dispatch** tab → एक या कई rows select करें → **Dispatch**। कूरियर बुक होगा (Delhivery `youthnic2024` या Velocity), AWB + 4R label बनेगे, `#DISPATCH_THIS` लगेगा, ऑर्डर **Ready to Ship** हो जाएगा।
4. **प्रिंट**: एक ऑर्डर → *Download label* / *Label + Invoice*; bulk → हर ऑर्डर का **पहले Label → फिर Invoice**, 4x6" पर।
5. Pickup batch से कूरियर आता है; पहले scan पर ऑर्डर **In Transit**।
6. **In Transit** में NDR badge देखें — SOP 2।

**सुनहरा नियम**: dispatch सिर्फ़ *Ready to Dispatch* से, और सिर्फ़ `#CONFIRMED` / `#DISPATCH_THIS` के साथ।

### SOP 2 — NDR (delivery exception) हैंडलिंग

1. Orders पेज → **Sync NDRs** (या NDR triage कार्ड / `02-orders-tab-ndr.png` व्यू)।
2. ऑर्डर खोलें → **Shipment** tab → NDR actions (या row का NDR modal)।
3. **Delivery leakage** पर कारण और side देखें; *Courier* वाले मामले Velocity/Delhivery के सामने उठाएँ।
4. जो कस्टमर ने कहा वह resolution चुनें (WhatsApp `youthnic_ndr_reschedule` अपने-आप जाता है): **reschedule**, **address/phone बदलें**, **re-attempt**, या return स्वीकार करें।
5. *Delivered* या RTO तक फॉलो करें। RTO पर अपने-आप refund **न करें** — prepaid का पार्सल वापस आए तभी आगे बढ़ें; COD बस बंद हो जाता है (पैसा लिया ही नहीं गया)।

### SOP 3 — Returns

1. Order पेज → **Returns** tab → return बनाएँ (items + reason)। कस्टमर को WhatsApp/email (`youthnic_return_created_prepaid` / `_cod`) **Track Return** link के साथ मिलता है। COD में refund form तब जाता है जब courier parcel उठा लेता है।
2. Reverse pickup अपने-आप बुक होता है। **Return in Transit** segment देखते रहें।
3. **Pickup Issue** badge (fail / 72 घंटे SLA): कस्टमर को एक fix message portal popup के साथ जाता है। फिर भी अटके → **Cancel & Re-raise** (नया AWB, दोनों courier; Velocity का cancel async है, tracking cron verify करता है) या **Reschedule** (सिर्फ़ Delhivery)।
4. Warehouse QC scan: **approved** → prepaid में refund अपने-आप, सिर्फ़ लौटाए गए pieces का; **issue** (partial/rejected), या system तय न कर पाए कि कौन सा piece लौटा → मालिक फ़ैसला ले (Full/Partial/Hold/Reject)।
5. **Exchange**: return से (या support desk से) बनता है। Pickup पूरा होने पर Shopify पर `#<order>-EX-FWD` replacement **₹0** पर बनता है और *Ready to Dispatch* में आता है — इसे भेजें, लेकिन यह **sale नहीं, refund भी नहीं**।

### SOP 4 — Refunds (एक refund का नियम)

- Order refund, return refund, manual COD payout और Cashfree payout एक ही DB lock + Shopify check बाँटते हैं: **एक ही ऑर्डर/lines का दूसरा refund मना** हो जाता है, साथ में पहले वाला Ref ID दिखता है। दो बार refund की कोशिश कभी न करें।
- **Prepaid**: Shopify से refund → RRN/ARN अपने-आप capture → कस्टमर की support email thread खुली हो तो उसी में, नहीं तो email और WhatsApp (`youthnic_refund_processed`, बाद में `youthnic_refund_rrn_update`)।
- **COD**: कस्टमर portal पर UPI/bank भरता है → Cashfree से payment (चालू हो और limit के अंदर हो तो अपने-आप; bank account, नाम का mismatch, बड़ी या पुरानी रकम पर admin **Pay with Cashfree** दबाता है), या हाथ से payment → **Record COD Refund** (Reveal audit होता है)। Cashfree payout चल रहा हो तो हाथ से payment कभी न करें। पूरी जानकारी: [`../CASHFREE_PAYOUTS.md`](../CASHFREE_PAYOUTS.md)।
- Exchange replacement (`-EX-FWD`) कभी refund न करें; वही RTO जिसका Shopify ने refund कर दिया, दोबारा न करें।

### SOP 5 — Revenue और settlement check (रोज़ / हफ़्ते / महीने)

**रोज़ (5 मिनट)** — *Finance & reporting → Remittance*:
1. **4-rail summary strip** देखें: Received (UTR-verified) vs Pending।
2. **Delivered-unremitted** खोलें: आज की COD deliveries यहीं रहेंगी जब तक courier settle न करे; पुरानी rows को chase करें।
3. Settlement file आए (Easebuzz/PhonePe) तो import करें; UTR match वाले ऑर्डर **Payment Received** में चले जाते हैं।

**हफ़्ते में** — *Reports → Monthly P&L* (delivery-date basis पर); net sales vs remittance rails मिलाएँ; Courier tab में freight anomalies देखें।

**महीने में (12 तारीख़, सुबह 9:00 IST अपने-आप)** — **accounts pack**:
1. छह workbooks + ZIP बनते हैं (Sales, Returns, Net Sales, Other Charges, Order-Level, Reconciliation)। सारे **7 checks** pass होने चाहिए, वरना pack **hold** होकर hold list को ही जाता है।
2. *Reports → Account Team Report* से ZIP या अलग files उतारें, या **Send** दबाएँ (review के बाद force से भेज सकते हैं)।
3. Provider bills (Easebuzz/PhonePe/Velocity/Delhivery) booked charges से मिलाए जाते हैं; Tally export और GST register (`24AERPB8666E1ZB`) इसी पेज से।

**Revenue के नियम**: exchange `-EX-FWD` और duplicate drafts हर sales नंबर से बाहर; payment received = सिर्फ़ बैंक-UTR से साबित पैसा।

### SOP 6 — Support desk का routine

1. **Support Desk** खोलें। Flagged tickets (conflicting records, 3 दिन कोई scan नहीं, "delivered but not received"…) इंसान के लिए हैं — पहले वहीं देखें।
2. **Case facts** panel पढ़ें; reply draft तैयार मिलता है; thread में ही भेजें (Gmail)।
3. Return/exchange/reshipment: desk से ही book होते हैं (हर ऑर्डर+action पर एक ही claim, हमेशा)। RTO COD पार्सल का reshipment = offer → कस्टमर साफ़ **YES** लिखे → `#<order>-RS` COD ऑर्डर बने (`autoCreateOrders` बंद है, तो आप button दबाते हैं; prepaid/part-paid हमेशा इंसान के भरोसे)।
4. नई mail thread को `YN-…` नंबर अपने-आप मिलता है; कस्टमर अपना नंबर quote करे तो ticket जुड़ जाता है।
5. हफ़्ते में एक बार: **Rules** tab देखें; **Gmail** tab — `gmail.send` scope गया हो तो reconnect करें (Troubleshooting देखें)।

### SOP 7 — Messages जो आप कभी हाथ से नहीं भेजते

WhatsApp KwikEngage से जाता है। Order confirmed, shipped, delivered और cancelled उसके अपने **Flows** भेजते हैं। App ये भेजता है: out for delivery, delivery attempt fail, courier delay, courier ने parcel नहीं उठाया, return to origin, return/exchange बना, return pickup fail, return मिला, COD refund form, inspection का फ़ैसला, refund हुआ और bank reference। Support email thread खुली हो तो refund और COD form के updates उसी में जाते हैं। `youthnic_rto_alert` 31 Dec 2026 को Meta approval के इंतज़ार में था। Emails हमेशा **Youthnic \<contact@youthnic.com\>** से। पूरी list: [`../KWIKENGAGE_WHATSAPP_INTEGRATION.md`](../KWIKENGAGE_WHATSAPP_INTEGRATION.md)।

---

## 5. नियम जो कभी नहीं तोड़ने

| नियम | क्यों |
|---|---|
| Exchange (`-EX-FWD`) कभी refund नहीं | Replacement ₹0 है, `NOT_A_SALE` |
| एक ऑर्डर/lines = एक refund (`oms-order-<id>` / `oms-return-<id>`, DB lock) | डबल refund बना ही नहीं सकता |
| हर invoice पर GSTIN: `24AERPB8666E1ZB` | क़ानूनी |
| 25-09-2026 से पहले के ऑर्डर OMS में नहीं | Sync cutoff |
| Portal link सिर्फ़ ऑर्डर के अपने phone/email पर | Link ही credential है |
| Dispatch से पहले `#CONFIRMED` + `#DISPATCH_THIS` | Payment/RTO सुरक्षा |
| COD refund bank details encrypted + Reveal audited | कस्टमर डेटा सुरक्षा |
| Support reply हमेशा कस्टमर की Gmail thread में | कस्टमर से एक ही बातचीत |

---

## 6. Troubleshooting (तुरंत इलाज)

| दिक्कत | हल |
|---|---|
| PDF की जगह "Label pending" पेज | **Shipment → Refetch label** (Velocity links एक्स्पायर होते हैं; fresh PDF आ जाएगा) |
| Google Ads / Search Console में `—` | Connect with Google दोबारा; Developer Token का access level देखें (`../GOOGLE_ADS_SEARCH_CONSOLE.md`) |
| Support Desk से reply नहीं जा रहा | Gmail tab से reconnect करें ताकि `gmail.send` scope वापस आए |
| WhatsApp message नहीं पहुँचा | KwikEngage → **Report & Logs → Logs** देखें (accepted का मतलब delivered नहीं); **wallet** top-up करें; template approved है या नहीं देखें |
| Return पर **Payout waiting** या **Payout failed** | वजह badge के नीचे लिखी है। ठीक करके **Pay with Cashfree** (सिर्फ़ तब दिखता है जब payouts चालू हों और details saved हों), या हाथ से payment करके **Record COD Refund** |
| ऑर्डर queue में अटका दिखे | Order Detail → Next Step banner देखें; पहले पेज के sync buttons दबाएँ |
| पैसा आया पर pending दिखे | Remittance पेज पर UTR ऑर्डर से match होना चाहिए (settlement import या ledger) |
| Portal पर UPI name नहीं दिखे | Easebuzz Verification keys अभी set नहीं — UPI ID जैसी है वैसी लें और ख़ुद verify करें |

---

## 7. लंबित operator काम (रोज़ के इस्तेमाल से जुड़े)

1. **Gmail reconnect** (Support Desk → Gmail) — `gmail.send` scope के लिए।
2. **KwikEngage wallet** top-up + API key rotate।
3. **Firebase security rules** lockdown।
4. **Easebuzz Verification Suite keys** — UPI name lookup के लिए।
5. **COD payouts चालू करें** (Cashfree keys): [`../CASHFREE_PAYOUTS.md`](../CASHFREE_PAYOUTS.md)।
6. Settings से **एक WhatsApp test** भेजें और KwikEngage में **Delivered** देखें।

*(पूरा तकनीकी हाल: [`../HANDOFF.md`](../HANDOFF.md)।)*
