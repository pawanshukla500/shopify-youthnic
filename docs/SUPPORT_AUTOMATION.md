# Order support and CRM automation

How a customer email becomes a verified reply, and when the system may act on it.

## Who does what

| Part | Job |
|---|---|
| Gmail (`contact@youthnic.com`) | Source of customer mail; every reply stays in the customer's thread. |
| PostgreSQL | The CRM (`InboundEmail`, one row per ticket, `YN-00042`) and the truth about orders, shipments, courier scans, returns and refunds. |
| Courier (Velocity, Delhivery) | Latest scan, read when a ticket arrives or a draft is rebuilt (8 s limit, then the stored scan). |
| Model (Meta Muse) | Proposes what the customer wants and words some replies. It decides nothing about eligibility and creates nothing. |
| Backend rules | Check the intent against the customer's own words, build the facts, apply policy, act, and record. |
| Firebase (Firestore) | Reviewed, redacted examples used to show the model past cases and to measure it. |

```
Gmail ─► ticket ─► match customer + order ─► case facts ◄─ courier scans, returns, refunds
                          │                       │
                          ▼                       ▼
                  model: intent (checked)   draft reply + flags
                                                  │
                        person sends ◄────────────┤
                        or auto-send (opt-in) ◄───┘
                                                  │
                  customer confirms ─► eligibility check ─► claim ─► Shopify / courier
                                                  │
                        ticket, both orders, sync log ◄─┘        desk reply ─► Firestore example
```

## Case facts

`src/modules/support/support-case.ts` reads the database only and returns: parcel stage, latest scan, why delivery failed, customer return, payment, refund, replacement order, and two lists. **Discrepancies** are for the team; **checking** is the matching sentence for the customer.

A non-delivery reason is stated only when every courier remark points at one cause (not reachable, address, declined, cash not ready, not serviceable). Otherwise the reply says it is still being checked.

Flagged: no clear or conflicting reason; courier and order status disagree; a cancelled or refunded parcel still moving; no scan for 3 days; a returned prepaid parcel with no refund; "delivered" that the customer says never arrived; a sender who is not the email on the order. A flagged ticket is never auto-answered with a status, never auto-actioned, and shows under the **Human** filter.

## Returned parcels (RTO)

1. The reply gives the confirmed reason (if any) and says whether the parcel is on its way back or has been received.
2. If a new order is allowed, it shows the address and amount and ends with "Reply YES to confirm, or send us the corrected address."
3. The question counts as asked only once that mail has actually been sent (from the desk, or by order-status auto-reply).
4. A short, plain yes is a confirmation. A new address, a pincode, a question, anything hedged or any other place ("my office") goes to a person.
5. The backend re-reads the records, checks stock, creates `#<order>-RS` on Shopify as Cash on Delivery for the original total, imports it to the dispatch queue, tags the original `Reshipped:<order>-RS`, and records it on the ticket.

## Policies

| Action | Allowed when | Otherwise |
|---|---|---|
| New order for a returned parcel | COD, nothing paid yet, parcel returning, reason not "declined" or "not serviceable", no refund, no earlier `-RS`, every item in stock | A person decides. Prepaid orders always do (refund or reshipment). |
| Return pickup | Delivered, inside 7 days, no other return, one item with quantity 1 | A person picks the item or handles the exception. |
| Exchange | As above, and the text names exactly one other size or colour that is in stock | A person confirms the variant. |

Exchange replacement orders (`-EX-FWD`) are never actioned automatically and never refunded.

**Creating orders without a click is off by default** (Support Desk → Rules). Off: the ticket shows the confirmation and a button. On: the action runs after the customer's confirmation, unless the ticket is flagged, frustrated, part of a critical exchange, or a person has already replied or been assigned. If it cannot run, nothing is sent; the ticket says why.

## Order updates in an open thread

Refund, bank-reference and COD-form updates go into the customer's running email ticket instead of WhatsApp and a new email (`sendToOpenTicket`, `src/modules/support/ticket-update.ts`). Only a ticket from the order's own email address qualifies, so refund details never go to someone else who quoted the order number. With no such ticket, or if the send fails, the normal messages go out. The update is saved on the ticket as an automatic reply, so it does not count as a person taking over.

## No duplicates

- A Gmail message is processed once (`support_gmail_processed_<id>`).
- Each order gets one claim per action (`Setting` key `support_action:<RESHIP|RETURN|EXCHANGE>:<orderId>`), created atomically. A finished claim returns its earlier result. A failed or abandoned one is retried only by a person. When the return or the new order was cancelled since, a person can book it again. Only the attempt that owns a claim can settle or release it.
- Shopify creation also looks up the order name first, and the return service keeps its own lock.

## Reviewing earlier tickets

- **Re-triage open tickets** (the refresh button beside search) rebuilds facts, flags and drafts for the newest 50 open tickets.
- **Scan last 7 days** / **Scan last 30 days** on the Gmail tab import older mail (the API accepts up to 90). A backfill never emails anyone and never creates anything.

## Examples and evaluation

When a person sends a reply from the desk, one example is saved to Firestore `support_examples`: the customer's message, the confirmed intent and the AI's first guess, verified facts, actions taken, the draft and the final reply. Names, emails, phone numbers, UPI, IFSC, order and ticket numbers, long numbers, pincodes, links and address parts are removed first; a message with a pincode or a common address word is not stored at all (a keyword check, so read the examples before fine-tuning on them).

Correct a wrong intent with **Customer wants** on the ticket before replying. Corrected cases are shown to the model first.

`GET /api/support/evaluation?limit=25` replays stored messages through the current model (or the keyword rules when there is none) and reports intent accuracy, the misses, and how often the draft was sent unchanged. Run it before and after a model or prompt change. Each example is graded without seeing itself.

## When the model is unavailable

Keyword rules sort the mail at 55% confidence, below every auto-send threshold, so no status reply goes out on its own. The ticket says the model was unavailable.

## Tests

`npm test` covers `tests/support-automation.spec.ts` (facts, RTO with known and unknown reason, refunds, eligibility, one-time actions, redaction, evaluation) and `tests/support-reship-flow.spec.ts` (email → offer → yes → one order, with replays), with Gmail, Shopify and Firebase faked.

## Limits

- Redaction works on patterns and the order's own details. A name or place the order does not hold can remain.
- A forged sender address could confirm a question already asked. The parcel or pickup still goes only to the address on the order.
- Stock is Shopify's variant quantity. A variant with untracked inventory reads as out of stock and goes to a person.
- A reshipment is matched to the original total; per-line tax follows Shopify's settings.
- Without a Firebase service account no examples are stored.
