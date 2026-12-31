# COD refunds through Cashfree Payouts

Prepaid returns are refunded to the original payment method through Shopify. COD returns have no payment to reverse, so they are paid to the customer's UPI ID or bank account through [Cashfree Payouts V2](https://www.cashfree.com/docs/api-reference/payouts/overview.md).

Code: `src/modules/payouts/` (`cashfree.client.ts`, `cod-payout.service.ts`).

## Flow

1. The courier picks up the return. The customer gets the form link (their running support email thread if there is one, else WhatsApp and email).
2. The customer enters a UPI ID (checked, and the registered name shown) or a bank account. Details are stored encrypted.
3. The warehouse receives the parcel. A clean check approves it; an issue goes to the owner.
4. Every 10 minutes the run follows up sent transfers, then pays what needs no person.
5. A paid transfer is recorded on the order and return with the UTR, the details are deleted, and the customer is told.

## Paid automatically only when all of these hold

- COD order, not paid online, not an exchange, not cancelled or part-paid.
- The return passed the warehouse check (or the owner chose a refund), and the customer is known to have had the parcel.
- The returned pieces are recorded. The amount is what was paid for those pieces, never more than the order has left.
- A UPI ID whose registered name shares a word with the customer's name.
- Amount within `CASHFREE_AUTO_PAYOUT_LIMIT`, received within the last 7 days, and no earlier failed payout without new details.
- That UPI ID or account has not been paid for another customer.
- No refund already recorded here or on Shopify.

Anything else shows **Payout waiting** with the reason on the Returns page. An admin can then click **Pay with Cashfree**, or pay by hand and use **Record COD Refund**. **Bank accounts always need an admin**, because a wrong account number cannot be recalled.

`CASHFREE_DAILY_PAYOUT_LIMIT` (per India day) applies to admins too.

## Paying once

- One refund lock per order, one open transfer per return, and the `transfer_id` saved before Cashfree is called.
- A timeout or server error is never sent again under a new ID: the status is read until it is known.
- While a transfer is open, every other refund path for that order is refused.
- Only `SUCCESS` with `COMPLETED` counts as paid. A later `REVERSED` takes it out of the books and raises an ops alert.
- A failure for wrong UPI or account details sends the customer the form again (at most 3 attempts).

## Setup (production)

1. In the Cashfree Payouts dashboard, create V2 API keys and add funds to the payout wallet.
2. Authentication: whitelist the server's IP, or generate a public key and set `CASHFREE_PUBLIC_KEY`.
3. Ask Cashfree to enable UPI ID validation (`/payout/validatePayout`). Without it the check falls back to Easebuzz; with neither, every payout waits for an admin.
4. Add a V2 webhook: `https://<app domain>/webhooks/cashfree/payouts`.
5. GitHub settings for deploy:

| Name | Kind | Value |
|---|---|---|
| `CASHFREE_CLIENT_ID` | secret | from the dashboard |
| `CASHFREE_CLIENT_SECRET` | secret | from the dashboard (also signs webhooks) |
| `CASHFREE_PUBLIC_KEY` | secret | optional; the PEM on **one line**, with `\n` for line breaks |
| `CASHFREE_ENV` | variable | `production` |
| `CASHFREE_FUNDSOURCE_ID` | variable | optional |
| `CASHFREE_PAYOUTS_ENABLED` | variable | `true` to start sending |
| `CASHFREE_AUTO_PAYOUT_LIMIT` | variable | default `5000`; `0` = every payout needs an admin |
| `CASHFREE_DAILY_PAYOUT_LIMIT` | variable | default `25000` |

`REFUND_DETAILS_KEY` and `RETURN_PORTAL_SECRET` must already be set.

**Start with `CASHFREE_AUTO_PAYOUT_LIMIT=0`**, approve a few small payouts by hand, then raise it.

Before switching on: returns already paid by hand must be recorded with **Record COD Refund**, or they look unpaid. Anything received more than 7 days ago waits for an admin.

## Testing

Production keys only work when `NODE_ENV=production`, and `CASHFREE_ENV=sandbox` only when it is not. So a laptop cannot send real money, and a sandbox result cannot mark a real refund paid. Test against the sandbox from a local setup with sandbox keys and a throwaway database.

Turning `CASHFREE_PAYOUTS_ENABLED` off stops new transfers; sent ones are still followed up.

## Not covered

- Cashfree bank account verification is a separate product with its own keys; it is not connected.
- The wallet balance is not read; a low-balance webhook raises an ops alert.

Ops alerts are logged. The staff WhatsApp gateway that also carried them is off by default, so watch the payout status on the Returns page.
