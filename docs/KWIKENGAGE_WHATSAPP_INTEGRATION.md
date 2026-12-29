# KwikEngage WhatsApp Integration Documentation & Runbook

**Branch:** `main` (deployed via PR #145 & PR #147)  
**Repository:** `shopify-youthnic`  
**Last Verified:** December 29, 2026  

---

## 1. Overview & Credentials

Youthnic integrates with **KwikEngage (GoKwik Customer Engagement Platform)** via its official `v2` messaging endpoint:
`https://api.kwikengage.ai/send-message/v2`

This service connects Youthnic's Order Management System (OMS) to Meta's WhatsApp Business Account (WABA) to deliver automated, real-time order lifecycle updates to customers in tandem with transactional emails.

### Production Environment Variables (`.env`)

| Variable | Value | Description |
| :--- | :--- | :--- |
| `KWIKENGAGE_API_KEY` | `<set in .env / GitHub Secrets>` | Production API authorization key |
| `KWIKENGAGE_MERCHANT_ID` | `68b58602a7da924255508380` (`youthnic`) | Merchant Identifier |
| `KWIKENGAGE_SENDER_PHONE` | `+91 79849 84563` (`917984984563`) | Registered WhatsApp sender mobile number |
| `KWIKENGAGE_WABA_ID` | `1173075567986214` | Meta WhatsApp Business Account ID |
| `KWIKENGAGE_API_URL` | `https://api.kwikengage.ai/send-message/v2` | Primary KwikEngage API endpoint |

---

## 2. Meta WhatsApp Business API Protocol: Session vs. Template Messages

Understanding this distinction is critical for production operations:

### A. Session Messages (`type: "session"`)
- **When Allowed:** Only within a **24-hour customer service window**.
- **Window Trigger:** The 24-hour timer starts whenever a customer sends an inbound message (e.g., `"Hi"`) to `+91 79849 84563`.
- **Capabilities:** Freeform text, images, PDF documents, videos, and interactive lists without pre-approval.
- **Error if Outside 24h:**
  ```json
  {
    "statusCode": 400,
    "message": "You can no longer reply directly to this user as it's been over 24 hours since their last message. You may now only send a template message on WhatsApp",
    "error": "Bad Request"
  }
  ```

### B. Template Messages (`type: "template"`)
- **When Allowed:** **Any time**, 24/7/365, without requiring prior customer interaction.
- **Category:** **Utility** (Transactional notifications for orders, shipping, delivery, returns, and refunds).
- **Requirement:** Templates must be created and approved in the **KwikEngage Template Builder** or Meta WhatsApp Manager.

---

## 3. Official API Request Payloads (`send-message/v2`)

All requests use:
- **Method:** `POST`
- **URL:** `https://api.kwikengage.ai/send-message/v2`
- **Headers:**
  ```http
  Content-Type: application/json
  Authorization: <KWIKENGAGE_API_KEY>
  x-api-key: <KWIKENGAGE_API_KEY>
  x-merchant-id: <KWIKENGAGE_MERCHANT_ID>
  ```

### 3.1. Session Text Message
```json
{
  "to": "919426279142",
  "channel": "whatsapp",
  "type": "session",
  "content": {
    "type": "text",
    "text": "✨ *Youthnic Order Confirmed!* ✨\n\nHi Pawan,\nThank you for shopping with Youthnic! Your order #26YOU1001 for ₹1499 has been confirmed.\n\n🚚 We are packaging your items for immediate dispatch from our Surat Hub."
  }
}
```

### 3.2. Session Media Message (Image / Document / Video)
```json
{
  "to": "919426279142",
  "channel": "whatsapp",
  "type": "session",
  "content": {
    "type": "media",
    "media": {
      "url": "https://storage.googleapis.com/shopify-134b9.firebasestorage.app/public/youthnic-logo.png",
      "type": "image",
      "caption": "Your Youthnic Order Invoice & Delivery Pass"
    }
  }
}
```

### 3.3. Template Message (Meta Utility HSM)
```json
{
  "to": "919426279142",
  "channel": "whatsapp",
  "type": "template",
  "content": {
    "type": "template",
    "template": {
      "template_id": "youthnic_order_confirmed",
      "language": "en",
      "parameters": [
        "Pawan Shukla",
        "#26YOU1001",
        "1499",
        "30100810010054"
      ]
    }
  }
}
```

### 3.4. Successful Response Format
```json
{
  "success": true,
  "messageId": "CAGHDVFHVFUDUYRFGUFJYR"
}
```

---

## 4. Multi-Channel Synchronization (Email + WhatsApp)

Every customer transactional email sent through `Resend` is paired with an equivalent WhatsApp utility message:

| Lifecycle Stage | Email Template | WhatsApp Trigger | Courier / Link Data |
| :--- | :--- | :--- | :--- |
| **Order Placed / Synced** | `ORDER_CONFIRMED` | `ORDER_CONFIRMED` | Order details & Surat hub status |
| **COD Verification** | `ORDER_CONFIRMED` | `COD_CONFIRMATION` | Interactive prompt: Reply `1` or `CONFIRM` |
| **Manifest / Dispatched** | `IN_TRANSIT` | `ORDER_SHIPPED` | Delhivery AWB + Live tracking link |
| **Hub-to-Hub Transit** | `IN_TRANSIT` | `IN_TRANSIT` | Current transit hub location + Delhivery tracking |
| **Transit Delayed** | `TRANSIT_DELAY` | `TRANSIT_DELAY` | Delay reason + Revised ETA + Live tracking |
| **Dispatch Delayed** | `DISPATCH_DELAY` | `DISPATCH_DELAY` | Fulfillment volume update (24-48h ETA) |
| **Out For Delivery** | `OUT_FOR_DELIVERY` | `OUT_FOR_DELIVERY` | Cash/UPI readiness prompt for COD |
| **Delivery Unsuccessful** | `NDR_ALERT` | `NDR_ALERT` | Reschedule link to prevent RTO |
| **Delivered** | `DELIVERED` | `DELIVERED` | Delivery confirmation & size assistance |
| **Return Initiated** | `RETURN_INITIATED` | `RETURN_INITIATED` | Reverse pickup AWB (Delhivery Reverse) |
| **Return Received** | `RETURN_RECEIVED` | `RETURN_RECEIVED` | Warehouse QC check in progress notice |
| **Refund Completed** | `RETURN_REFUND` | `REFUND_PROCESSED` | Amount + Gateway confirmation (2-4 days) |
| **Support Desk Reply** | `SUPPORT_REPLY` | `SUPPORT_REPLY` | Ticket reply text |

---

## 5. Live Testing on Phone Number `919426279142`

We have provided a dedicated diagnostic script: `scripts/test-whatsapp-kwikengage.ts`.

### How to Run:
```bash
npx tsx scripts/test-whatsapp-kwikengage.ts 919426279142
```

### Test Results Summary:
1. **API Key Authentication:** **SUCCESS** (API key is authorized by KwikEngage).
2. **KwikEngage v2 Schema Validation:** **SUCCESS** (All request fields validated).
3. **Session Delivery to `919426279142`:**
   - **Current Status:** `400 Bad Request` — `Over 24 hours since recipient sent message`.
   - **Instant Fix to receive message now:** Open WhatsApp on `919426279142` and send `"Hi"` to `+91 79849 84563`. Then run the script again. It will deliver immediately.

---

## 6. Official Meta WhatsApp Utility Templates (Ready to Copy-Paste)

In your **KwikEngage Dashboard** ([app.kwikengage.ai](https://app.kwikengage.ai)), go to:
**Templates** -> **WhatsApp Templates** -> **Create Template**

> [!IMPORTANT]
> - **Category:** Always select **UTILITY** (for fast approval and lowest Meta delivery pricing).
> - **Language:** `English` (`en` or `en_US`).

---

### Template 1: `youthnic_order_confirmed`
- **Category:** Utility
- **Header:** None (or Text: `Youthnic Order Confirmation`)
- **Body Text:**
```text
Hi {{1}}, thank you for shopping with Youthnic! Your order {{2}} for ₹{{3}} has been confirmed. Delivery to: {{4}}. We are packaging your items for immediate dispatch from our Surat Hub.
```
- **Footer (Optional):** `Youthnic · Surat Fulfillment Center`
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla`
  - `{{2}}`: `#26YOU5752`
  - `{{3}}`: `1499`
  - `{{4}}`: `Surat, Gujarat`

---

### Template 2: `youthnic_order_dispatched`
- **Category:** Utility
- **Header:** None (or Text: `Shipment Dispatched`)
- **Body Text:**
```text
Hi {{1}}, your Youthnic order {{2}} has been dispatched via {{3}}! Tracking AWB: {{4}}. Expected delivery is 2 to 4 business days.
```
- **Buttons (Optional):**
  - **Type:** URL Button
  - **Button Text:** `Track Package`
  - **URL:** `https://www.delhivery.com/track/package/` (Dynamic: `{{1}}`)
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla`
  - `{{2}}`: `#26YOU5752`
  - `{{3}}`: `Delhivery Express`
  - `{{4}}`: `30100810010054`

---

### Template 3: `youthnic_out_for_delivery`
- **Category:** Utility
- **Header:** None (or Text: `Out For Delivery Today`)
- **Body Text:**
```text
Hi {{1}}, your Youthnic parcel for order {{2}} is OUT FOR DELIVERY today via {{3}}. Payment info: {{4}}. Please keep your phone reachable for smooth doorstep delivery.
```
- **Footer (Optional):** `Youthnic Express Delivery`
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla`
  - `{{2}}`: `#26YOU5752`
  - `{{3}}`: `Delhivery Express`
  - `{{4}}`: `₹1499 (Cash / UPI QR)`

---

### Template 4: `youthnic_order_delivered`
- **Category:** Utility
- **Header:** None (or Text: `Delivered Successfully`)
- **Body Text:**
```text
Hi {{1}}, your Youthnic order {{2}} has been successfully delivered! We hope you love your new ethnic wear. Thank you for choosing Youthnic!
```
- **Footer (Optional):** `Youthnic Customer Care`
- **Buttons (Optional):**
  - **Type:** Quick Reply Button
  - **Button Text:** `Need Size Help`
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla`
  - `{{2}}`: `#26YOU5752`

---

### Template 5: `youthnic_transit_delay`
- **Category:** Utility
- **Header:** None (or Text: `Shipment Transit Update`)
- **Body Text:**
```text
Hi {{1}}, your Youthnic order {{2}} is experiencing a brief transit delay due to: {{3}}. Revised estimated delivery: {{4}}. Tracking AWB: {{5}}. Our logistics team is actively tracking your shipment.
```
- **Footer (Optional):** `Youthnic Logistics Support`
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla`
  - `{{2}}`: `#26YOU5752`
  - `{{3}}`: `Logistics routing transit check`
  - `{{4}}`: `Within 2 business days`
  - `{{5}}`: `30100810010054`

---

### Template 6: `youthnic_ndr_reschedule`
- **Category:** Utility
- **Header:** None (or Text: `Delivery Attempt Unsuccessful`)
- **Body Text:**
```text
Hi {{1}}, a delivery attempt for your Youthnic order {{2}} was unsuccessful (Reason: {{3}}). AWB: {{4}}. Please click below or reply to reschedule your delivery before the package returns to Surat.
```
- **Buttons (Optional):**
  - **Type:** URL Button
  - **Button Text:** `Reschedule Delivery`
  - **URL:** `https://www.delhivery.com/track/package/`
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla`
  - `{{2}}`: `#26YOU5752`
  - `{{3}}`: `Customer unreachable / premises closed`
  - `{{4}}`: `30100810010054`

---

### Template 7: `youthnic_refund_processed`
- **Category:** Utility
- **Header:** None (or Text: `Refund Processed`)
- **Body Text:**
```text
Hi {{1}}, your refund for Youthnic order {{2}} of ₹{{3}} has been processed successfully to your {{4}}. The amount will reflect in your account within 2 to 4 business days.
```
- **Footer (Optional):** `Youthnic Accounts Team`
- **Sample Values:**
  - `{{1}}`: `Pawan Shukla` (customer_name)
  - `{{2}}`: `#26YOU5752` (order_id)
  - `{{3}}`: `1499` (refund_amount)
  - `{{4}}`: `UPI (RRN: 612345678901)` (payment_source + RRN/ARN)

---

### Template 8: `youthnic_return_received` (`APPROVED` · Meta `1151878771186612`)
- **Category:** Utility · **Format:** `TEXT` · **Footer:** `Youthnic Order Support`
- **Body Text:**
```text
Hi {{1}}, your returned parcel for Youthnic order {{2}} (Reverse AWB: {{3}}) has been received at our Surat fulfillment hub. Our Quality Check team is inspecting the item, and we will update you once your refund or exchange is processed.
```

---

### Template 9: `youthnic_cod_refund_form` (`APPROVED` · Meta `1198887202836312` · `UTILITY`)
- **Category:** Utility · **Format:** `TEXT - CTA` (`MULTI_CTA`, Click Tracker ON) · **Footer:** `Youthnic Order Support`
- **Button:** `Add Refund Details` → `https://tlpn.io/{{1}}` (verified live HTTP 201 with `link_tracking: true` + `meta_data.destination_urls`)
- **Body Text:**
```text
Hi {{1}}, your return for Cash on Delivery order {{2}} (Rs. {{3}}) is being processed. Please submit your UPI ID or bank account details using the secure button below so we can issue your refund after Quality Check.
```

---

### Template 10: `youthnic_refund_rrn_update` (`APPROVED` · Meta `2078178042869542` · `UTILITY`)
- **Category:** Utility (`GREEN`) · **Format:** `TEXT - CTA` (`MULTI_CTA`, Click Tracker ON) · **Footer:** `Youthnic Accounts Team`
- **Button:** `View Refund Status` → `https://tlpn.io/{{1}}` (verified live with `link_tracking: true` + `meta_data.destination_urls`)
- **Body Text:**
```text
Hi {{1}}, your refund of Rs. {{2}} for Youthnic order {{3}} has been processed to {{4}}. Reference (RRN/ARN): {{5}}. Tap below to view your refund receipt.
```

---

### Template 11: `youthnic_return_created_prepaid` (`APPROVED` · Meta `4179473279012617` · `UTILITY` · `GREEN`)
- **Category:** Utility (`GREEN`) · **Format:** `TEXT - CTA` (`MULTI_CTA`, Click Tracker ON) · **Footer:** `Youthnic Order Support`
- **Button 0:** `Track Return` → `https://tlpn.io/{{1}}` (verified live HTTP 201 `6b33737412be67cc892d5195` on `+919426279142` with `link_tracking: true` + `meta_data.destination_urls: [returnTrackUrl]`)
- **Body Text:**
```text
Hi {{1}}, we have created your return request for Youthnic order {{2}} (Reverse AWB: {{3}}). Once the parcel is received at our Surat hub and clears Quality Check, your refund will be issued automatically to your original payment method.
```

---

### Template 12: `youthnic_return_created_cod` (`APPROVED` · Meta `1718387083333191` · `UTILITY` · `GREEN`)
- **Category:** Utility (`GREEN`) · **Format:** `TEXT - CTA` (`MULTI_CTA`, Click Tracker ON) · **Footer:** `Youthnic Order Support`
- **Button 0:** `Track Return` → `https://tlpn.io/{{1}}` (verified live HTTP 201 `6b33763040c25a77a7baba5c` on `+919426279142` with `link_tracking: true` + `meta_data.destination_urls: [returnTrackUrl]`)
- **Body Text:**
```text
Hi {{1}}, we have created your return request for Youthnic Cash on Delivery order {{2}} (Reverse AWB: {{3}}). After pickup, you will receive a secure refund form to fill in your UPI ID or bank account details. Once the parcel is received and clears Quality Check, we will process your refund.
```

---

### Template 13: `youthnic_exchange_created` (`APPROVED` · Meta `2008153870143877` · `UTILITY` · `GREEN`)
- **Category:** Utility (`GREEN`) · **Format:** `TEXT - CTA` (`MULTI_CTA`, Click Tracker ON on both buttons) · **Footer:** `Youthnic Order Support`
- **Button 0:** `Track Return` → `https://tlpn.io/{{1}}`
- **Button 1:** `Track Exchange` → `https://tlpn.io/{{1}}`
- **Payload:** `meta_data.destination_urls: [returnTrackUrl, exchangeTrackUrl]` (verified live HTTP 201 `6b33763040c25a77a7baba79` on `+919426279142`)
- **Body Text:**
```text
Hi {{1}}, we have initiated the exchange for your Youthnic order {{2}}. Item SKU: {{3}}. Exchange order details: {{4}}. Reverse AWB: {{5}}. Your exchange order will be dispatched after the pickup of your return order is completed.
```

---

### Active Default Mapping Summary
- `TRANSIT_DELAY` / `DISPATCH_DELAY` → `apologies` (existing approved `UTILITY` template, 2 vars: `[name, orderNo]`).
- `RETURN_CREATED_PREPAID` → `youthnic_return_created_prepaid` (3 vars + 1 Track Return CTA).
- `RETURN_CREATED_COD` → `youthnic_return_created_cod` (3 vars + 1 Track Return CTA).
- `EXCHANGE_CREATED` → `youthnic_exchange_created` (5 vars + 2 CTAs: Track Return, Track Exchange).
- `REFUND_RRN_UPDATE` (`youthnic_refund_rrn_update`, approved `UTILITY`) falls back automatically to approved `youthnic_refund_processed` if unavailable.

---

## 7. Production Status & Operational Notes (Verified 2026-12-29)

- **Branch & deploy:** Merged to `main` via **PR #145 (`f38c137`)** and **PR #147 (`eb429cf`, deploy `52487366607` ✓)**.
- **Approved `UTILITY` / `GREEN` templates:** **13/13 live** (all verified `HTTP 201` on `+919426279142`, including 1-CTA `youthnic_cod_refund_form`, `youthnic_refund_rrn_update`, `youthnic_return_created_prepaid`, `youthnic_return_created_cod`, and 2-CTA `youthnic_exchange_created`).
- **Click Tracker (`https://tlpn.io/{{1}}`) contract:** Always pass `link_tracking: true` on each URL button component plus `meta_data.destination_urls` in button-index order (`[returnTrackUrl]` or `[returnTrackUrl, exchangeTrackUrl]`).
- **Unit tests:** **37/37 passing** in `tests/kwikengage-and-gokwik.spec.ts` (`tsc --noEmit` clean).
- **Operator reminders:** Top up the KwikEngage wallet (last seen: `₹ 425.85 | Low Balance`) and rotate `KWIKENGAGE_API_KEY` (present in earlier git history prior to PR #145 redaction).
