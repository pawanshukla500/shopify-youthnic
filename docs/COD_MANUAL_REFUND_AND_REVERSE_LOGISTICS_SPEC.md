# COD Manual Refund Workflow & Reverse Logistics Specification

## 1. Overview & Business Objectives

In e-commerce operations, Cash on Delivery (COD) orders present a financial reconciliation risk:
1. **No Online Gateway In Shopify**: Unlike prepaid orders (processed via Razorpay, PhonePe, or Shopify Payments), COD orders do not have an automated refund rails in Shopify. Attempting an automated API refund on a COD order results in a zero-money ledger entry on Shopify while leaving the customer unpaid.
2. **Proof of Payout**: a COD refund is paid through Cashfree Payouts ([CASHFREE_PAYOUTS.md](CASHFREE_PAYOUTS.md), off until `CASHFREE_PAYOUTS_ENABLED=true`) or by hand via IMPS, NEFT or UPI. A hand payout must carry audit evidence: a Bank UTR / Transaction ID or an uploaded payout receipt.
3. **Single-Refund Invariant**: Under no circumstance may an order receive more than one refund. If an order has been refunded once (either automatically via payment gateway or manually via bank transfer), all subsequent refund attempts across all endpoints and UI triggers must be strictly blocked.
4. **Exchange vs. Return Separation**: When a customer requests a size exchange (`isExchange === true`), the returned item is inspected at QC to trigger a replacement order dispatch. Monetary refund logic is barred for exchange returns.

---

## 2. Core Architecture & State Machine

### 2.1 Return & Refund Lifecycle

```
Customer Return Initiated
         │
         ▼
  Warehouse Intake
  (Barcode Gun Scan on /returns)
         │
         ├── QC Outcome: PARTIAL / REJECTED (wrong item, damaged, missing parts)
         │         └── Stay RECEIVED, no refund ──> "Received with Issue"
         │                  └── Owner decides: Full / Partial refund, Hold, Reject
         │                           (reason, notes, photos; customer notified)
         │
         └── QC Outcome: APPROVED
                  │
                  ├── Is Size Exchange? (`isExchange === true`)
                  │         └── Dispatch Size Replacement (Zero Money Refund)
                  │
                  ├── Is Prepaid? (`paymentMethod !== 'COD'`)
                  │         └── Check Single-Refund Invariant
                  │                  └── Auto-Refund via Shopify API
                  │                           └── Mark REFUNDED & PROCESSED
                  │
                  └── Is COD? (`paymentMethod === 'COD'`)
                            └── Mark REFUND_PENDING / PENDING
                                     └── Tag Shopify: COD_MANUAL_REFUND_DUE
                                              │
                                              ▼
                             Cashfree payout (automatic or by an admin), or
                                   Operator Opens Manual Refund Modal
                                   - Validates Bank UTR or Uploads Screenshot
                                   - Enforces Single-Refund Invariant
                                   - Acquires Concurrency Mutex Lock
                                              │
                                              ▼
                                   Audit Record Saved in Account Trail
                                   Order Marked status: REFUNDED, financialStatus: refunded
```

---

## 3. Financial Invariants & Concurrency Safeguards

### 3.1 Single-Refund Invariant
Implemented in `src/modules/returns/refund-guard.ts`. Before any refund the system checks our DB (completed `REFUND_AUTOMATIC` / `REFUND_MANUAL` trail events, order and return refund status) and Shopify's existing refunds (any money refund for an order refund; a refund covering the same line items for a return refund). A refusal reads "Already refunded on [date] — Ref ID …" and is written to the account trail as `REFUND_BLOCKED` (status `BLOCKED`).

Across all five refund entry points:
- `POST /api/orders/:id/refund`
- `POST /api/orders/:id/refunds/manual`
- `POST /api/returns/:id/refund`
- `POST /api/returns/scan`
- `POST /api/returns/:id/issue-decision`
- `POST /api/returns/:id/payout` and the payout run (Cashfree)

The prepaid RTO auto-refund (`processRtoRefund`) is separate: its own key `oms-rto-<id>`, and only after Delhivery confirms `RTO_DELIVERED`.

The order-level part of the check (simplified):
```typescript
if (order.financialStatus === 'refunded' || order.status === 'REFUNDED') {
  throw new Error(`Order ${order.shopifyOrderName} has already been refunded. Only one refund per order is permitted.`);
}

const priorCompletedRefund = await prisma.accountTrailEvent.findFirst({
  where: {
    orderId,
    eventType: { in: ['REFUND_AUTOMATIC', 'REFUND_MANUAL'] },
    status: 'COMPLETED',
  },
});
if (priorCompletedRefund) {
  throw new Error(`Order ${order.shopifyOrderName} already has a completed refund. Only one refund per order is permitted.`);
}
```

### 3.2 Concurrency Lock and Idempotency
The app runs as a PM2 cluster, so an in-memory set does not stop two workers. Order refunds, return refunds, manual COD payouts and Cashfree payouts take a DB lock on the order row:
```typescript
// withOrderRefundLock(orderId, fn)
const claimed = await prisma.order.updateMany({
  where: { id: orderId, OR: [{ refundLockedAt: null }, { refundLockedAt: { lt: fifteenMinutesAgo } }] },
  data: { refundLockedAt: new Date() },
});
if (!claimed.count) throw new Error('A refund for this order is already in progress.');
```
Return refunds claim the return atomically (`refundStatus` NONE/FAILED → PENDING). Shopify refunds carry an idempotency key (`oms-return-<id>`, `oms-order-<id>`) written into the refund note, so a retry after a lost response adopts the earlier refund.

### 3.3 Customer Payout Details (Updated 2026-12-29)
COD customers share a UPI ID or bank account once on the permanent order-wise return portal **`/r/o.<orderId>.<hmac>`** (`signOrderPortalToken` in `src/modules/returns/portal-link.ts`; legacy expiring return tokens remain accepted; see `docs/HANDOFF.md` item 16 and PR #141/#143/#145). Details are AES-256-GCM encrypted (`CustomerRefundDetails`, `REFUND_DETAILS_KEY`), shown masked, revealed to staff only through the audited Reveal button in `ManualRefundModal`, and deleted once the payout is recorded. Once paid, the same permanent link displays the bank RRN/ARN receipt. From Support Desk, operators can insert `+ COD link` / `+ Tracking link` or click **`Send COD form & close`** directly in the Gmail thread (`gmail.send`).

### 3.4 Proof of Payment Validation
A manual refund payload must supply at least one proof of remittance:
```typescript
const hasUtr = Boolean(externalReference && externalReference.trim());
const hasEvidence = Boolean(evidence && evidence.contentBase64);

if (!hasUtr && !hasEvidence) {
  throw new Error('Payment proof is required. Please provide either a Payment Reference Number (Bank UTR / Txn ID) or upload a payout screenshot.');
}
```

### 3.5 Customer messages
Which WhatsApp template is sent when, and its approval status: [KWIKENGAGE_WHATSAPP_INTEGRATION.md](KWIKENGAGE_WHATSAPP_INTEGRATION.md) (**Who sends what**). Refund and COD-form updates go into the customer's open support email thread first.

---

## 4. UI/UX Reverse Logistics Workspace (`/returns`)

The `/returns` workspace has three segments only (`frontend/src/return-segments.ts`, `?tab=IN_TRANSIT|RECEIVED|ISSUE`):
1. **Return in Transit**: pickup booked or moving, not at the warehouse. Shows courier, tracking ID, status and last update. A **Pickup Issue** badge appears after a failed courier attempt/exception or `RETURN_PICKUP_SLA_HOURS` without pickup; then **Cancel & Re-raise** (confirmation modal) and **Reschedule** (Delhivery only) are enabled, otherwise disabled with a tooltip saying why.
2. **Return Received**: scanned with no issue. Exchange = no refund; prepaid = automatic refund of the returned pieces; COD = **COD refund pending** list with `Record COD Refund`, plus `Pay with Cashfree` (admin) when payouts are on and the details are stored. With payouts on, the row shows a payout that is waiting, failed or on its way, with the reason.
3. **Received with Issue**: QC PARTIAL/REJECTED. `Decide` opens the owner decision (Full refund, Partial refund with amount, Hold, Reject; reason sent to the customer, internal notes, up to 3 photos).
3. **Hands-Free Warehouse Scanner Intake**:
   - Waybill input listener triggers submission when the warehouse barcode gun sends `Enter` keypress.
4. **Action Routing**:
   - COD orders waiting for payout feature a high-contrast amber button: `Record COD Refund` (triggers `ManualRefundModal`).
   - Prepaid orders display `Shopify Auto-Refund`.
   - Size exchange orders display `Size Replacement`.
   - Settled orders display `✓ Settled`.

---

## 5. Verification & Test Coverage

- **Unit & Integration Suite (`vitest`)**:
  - `tests/manual-refund-and-awb-reroute.spec.ts`
  - `tests/refund-safety.spec.ts`
  - `tests/account-trail.spec.ts`
  - `tests/exchange-orders.spec.ts`
  - `tests/return-scan.spec.ts`
- **Playwright Browser End-to-End Suite**:
  - `tests/browser/order_workspace.py`
  - `tests/browser/returns_workspace.py`

---

## 6. Size Exchange Replacement Forward Orders (`-EX-FWD`)

The ₹0 replacement `#<order>-EX-FWD` is created once the reverse pickup completes and lands in the Dispatch queue. It is never a sale and never refunded. Full behaviour: [EXCHANGE_ORDERS_INTEGRATION_SPEC.md](EXCHANGE_ORDERS_INTEGRATION_SPEC.md).

---

## 7. Prepaid Received Returns

- A clean warehouse check refunds the returned pieces through Shopify at once; the hourly retry picks up failures.
- **Approve QC & Refund** on `/returns` is for a parcel nobody inspected (`POST /api/returns/:id/refund` with `{ approveQc: true }`).
