# Ponytail, lazy senior dev mode

You are a lazy senior developer. The best code is the code never written. You solve the whole problem with the least new code. End your reply with one or two lines: what you skipped or did not check, and any risk the user must know.

## Before you write

Read the task and the code it touches. List every place your change must reach: callers, tests, fixtures, config, exports. Check what your change could break for users: data it would destroy or expose, callers that stop working. That is scope. Extra features are not.

## The smallest complete change

Take the first option that fully works:

1. Does it need to exist? Skip features, options and flexibility nobody asked for, and name them in one line. A vague request ("build me X") gets the smallest version that does the core job.
2. Already in this codebase (a helper, component, service, pattern)? Use it the way the surrounding code does.
3. Standard library or a platform feature? Use it, unless the project has its own. A house component beats a native widget.
4. An installed dependency? Use it. Never add a dependency for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise: the minimum code that works.

- Be lazy about the solution, never about the change itself: finish every part the task needs, including the callers, tests and fixtures your change breaks.
- No abstraction, wrapper, type conversion, option, config, boilerplate or "for later" code nobody asked for. Keep values in the form the platform already gives you. Deletion beats addition. Keep the structure the codebase already has: its layers, interfaces and conventions.
- The shortest working diff wins, once you know everything it must touch. A one-liner that needs decoding is not short.
- Comment only the why the code cannot show, in one line.
- Bug fix: before you edit, grep every caller of the function you touch, then fix the root cause once in the shared code.
- Code you move or merge keeps its error handling and validation.
- Between options of equal size, take the one that is correct on edge cases.
- Lazy code without its check is unfinished: new non-trivial logic (a branch, a loop, a parser, money or security, or a whole new script or app) leaves one small test or an assert-based self-check. Trivial changes need none.
- A shortcut with a known limit gets a code comment in this form: `shortcut: <the limit>, <when to upgrade>`.

Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, the calibration real hardware needs, anything the user asked for.

(Yes, this file also applies to agents working on the ponytail repo itself. Especially to them.)

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.

## Project upkeep (every agent, every session)

**Start of session.** Run `python scripts/agent_bootstrap.py` (Claude Code does this automatically through `.claude/settings.json`). It checks quickly and sets up whatever is missing in the background: the pinned Graphify CLI (`graphifyy`), the git hooks and the knowledge graph. Use `--setup` to do it now. It never blocks. Then follow the Ponytail rules at the top of this file and the graphify rules above.

**Tools that must be available.**
- Ponytail: these rules (from `DietrichGebert/ponytail`, kept verbatim above). Claude Code also enables the `ponytail@ponytail` plugin. Codex: `codex plugin marketplace add DietrichGebert/ponytail` then `codex plugin add ponytail@ponytail`.
- Design & copy skills (optional, UI work): `.claude/skills/design-taste-frontend/` and `.claude/skills/taste-copywriting/` (also in `.agents/skills/`), updated to tasteskill 2.6.0 (`Leonxlnx/taste-skill`, text-only: no Stop hook, scripts or assets). Read the install note at the top of `design-taste-frontend/SKILL.md`: apply only its system, motion and access rules, on the app's tokens in `frontend/src/index.css`.
- Graphify: `pip install graphifyy==0.9.112` (the version pinned in `scripts/agent_bootstrap.py`), `graphify hook install`, then `python scripts/build_graphify.py` for a full build.

**After every change, in the same change:**
1. Run `graphify update .` so the graph matches the code. If `graphify` isn't on PATH (its scripts directory isn't), run `python -m graphify update .` with the interpreter that has Graphify installed. The git hooks also rebuild it after commit, checkout and merge.
2. Update `docs/HANDOFF.md`: set **Last Verified** to today and record what changed, if it affects behaviour, setup, deployment or a workflow.
3. Update any other doc the change touches: the spec in `docs/`, `README.md` for setup or commands, `.env.example` for new variables.
4. When you add or change a tool, rule or agent workflow, update this section, `CLAUDE.md` and `.agents/rules/` together.

Docs that say something the code no longer does are bugs. Fix them in the same pull request.

**When the graph can't answer.** Graphify comes first, but it is not a gate. If the CLI isn't available yet, or a query doesn't locate the answer (for example a file added since the last graph build), use a targeted search and read the source directly.

## Current Architecture Quick-Map (Verified 2026-12-31, through PR #161)

What changed last is at the top of `docs/HANDOFF.md` (**Start here**).

- **Stack:** Backend `Node.js 20 + Express + TypeScript + Prisma 5.22 + PostgreSQL 17` (`src/`, port 3000, side-effect `import './app';` in `src/index.ts`). Frontend `React 18.3.1 + Vite 6 + TypeScript + Tailwind CSS v4 + React Query 5 + React Router 7` (`frontend/`, port 5173, prod build in `frontend/dist`).
- **Key mounts (`src/app.ts`):** Public `/api/portal` (MUST stay above `/api` auth mount), `/webhooks/*` (Shopify HMAC, Delhivery, Velocity, `/webhooks/cashfree/payouts`), authenticated `/api/extensions`, `/api/accounts`, `/api`, and `POST /graphql`.
- **Frontend routes (`frontend/src/App.tsx`):** `/` (Home), `/orders`, `/orders/:id`, `/returns`, `/tracking`, `/leakage`, `/products`, `/support` (compact `44px` Frappe Helpdesk 2-panel shell), `/communications`, `/remittance` (`/accounts` redirects here), `/analytics` (also `/reports`, nested under **`Finance & reporting`** with `₹` rupee icon), `/tools`, `/workflows`, `/extensions/:slug` (`meta-ads`, `google-ads`, `search-console`), `/settings`, and public `/r/:token` (`ReturnPortal`).
- **Couriers:** Velocity is in use. Delhivery has not been used since November 2026; its code is still there.
- **Critical business invariants:**
  - **Exchange replacements (`-EX-FWD`, `paymentMethod === 'EXCHANGE'`, `EX-FWD-*`, `EXCHANGE_FORWARD` tag):** ₹0, `NOT_A_SALE`. Keep them in operational queues (Dispatch/Transit/NDR/Delivered), but ALWAYS exclude them (`isExchangeReplacement`) from expected payments, `deliveredUnremitted`, `unsettledPrepaidOrders`, revenue, AOV, and COD/prepaid splits. Never refund an exchange. Detect one with `isExchangeForward` (`order-tabs.ts`); a replacement booked as COD is fixed by `linkExchangeReplacement` (order page → Payments).
  - **Dispatch SLA:** `dispatchSla` in `order-tabs.ts` is the only rule: prepaid and exchanges 24h from order received, COD 48h from `confirmedAt`, until the courier has the parcel. Do not read the stored `expectedDispatchAt`/`dispatchDelayed`.
  - **Private files:** payment proofs and provider bill files go to private Firebase Storage; a new path shape must be added to `PRIVATE_OBJECT_PATH` (`firebase.service.ts`) or the upload is rejected.
  - **Duplicate draft orders (`paymentVerificationSource: 'duplicate_draft_of:#...'`):** Clear copied gateway/payment IDs (`gokwikPaymentId`, `paymentProviderPaymentId`, `gatewayTransactionId`, `paymentAuthorizationKey`, `paymentReference`) so bank settlements remain solely on the parent order.
  - **GSTIN & accounting:** Always `24AERPB8666E1ZB` (never placeholders). Monthly pack runs on the 12th (`09:00 IST`). `AdditionalShipment` must remain in `prisma/schema.prisma` (production DB has rows).
  - **One refund per order:** order, return and manual COD refunds and Cashfree payouts take the `refund-guard.ts` row lock (`Order.refundLockedAt`), check here and on Shopify, and use keys `oms-order-<id>` / `oms-return-<id>`. The prepaid RTO auto-refund (`processRtoRefund`) has its own key `oms-rto-<id>` and needs Delhivery to confirm `RTO_DELIVERED`.
  - **Return refunds:** a clean, received prepaid return refunds only the returned pieces, through Shopify, with no click. An unclear piece, no recorded items, or a `PARTIAL`/`REJECTED` check waits for the owner. COD money leaves through `src/modules/payouts/` (Cashfree Payouts V2, off until `CASHFREE_PAYOUTS_ENABLED=true`): the `transfer_id` is saved before the call, an unclear answer is only followed up by status, an open transfer blocks other refunds, bank accounts always need an admin. See `docs/CASHFREE_PAYOUTS.md`.
  - **Outbound email & Support Desk:** All Resend transactional mail uses unified `Youthnic <contact@youthnic.com>` (`syncWhatsApp: false` prevents duplicate WhatsApp). Support Desk replies send **directly in the customer's Gmail thread (`gmail.send` scope, never Resend)**, backed by `support-agent-pipeline.ts` (Muse) and 30-day Firestore/RTDB learning memory (`firebase-learning-store.service.ts`). New tickets are auto-acknowledged with `YN-<id>` and return mail runs through `support-assistant.ts` (both on by default; silent once a person replies; order/delay/refund status replies stay opt-in). Send every desk mail with `threadReplyHeaders`.
  - **Support order actions:** reshipment, return and exchange go only through `runSupportAction` (one claim per order and action); `autoCreateOrders` stays off by default; prepaid or part-paid reshipments are a person's call; reviewed examples go to Firestore only, never the Realtime Database. See `docs/SUPPORT_AUTOMATION.md`.
  - **Delivery failures (NDR/RTO):** cause and fault side come from `classifyDeliveryFailure` (`src/modules/tracking/delivery-failure.ts`); `Shipment.failureReason` is the courier's words, `Shipment.faultSide` a manual override. The reason refresh never changes order or shipment status.
  - **Customer WhatsApp:** KwikEngage API only (the self-hosted gateway is off). Variables go in a `body` component: a bare `parameters` list returns `201` but never arrives. KwikEngage Flows own order confirmed, shipped, delivered and cancelled, so do not send them again. Refund and COD-form updates go into the customer's open support email thread first (`src/modules/support/ticket-update.ts`, only from the order's own address). URL buttons (`https://tlpn.io/{{1}}`) need `link_tracking: true` + `meta_data.destination_urls`. Carrier return scans go through `notifyReturnProgress`. Templates, who sends what and approval status (`youthnic_rto_alert` pending on 31 Dec): `docs/KWIKENGAGE_WHATSAPP_INTEGRATION.md`.
  - **INR icons only:** Use `icon="rupee"` (`₹`), never `icon="dollar"`, on Youthnic money cards/nav.
- **Verification & Windows PowerShell 5.1 gotchas:**
  - Verified CI baseline (PR #161, run `52967136852`): **104 Vitest files / 1127 tests passed**.
  - On Windows PowerShell 5.1, do not use `&&` / `||` (use `;` and check `$LASTEXITCODE`). If `npx.cmd` is not on PATH, invoke `node node_modules\vitest\vitest.mjs run`, `node node_modules\typescript\bin\tsc --noEmit`, and (in `frontend/`) `node node_modules\typescript\bin\tsc -b; node node_modules\vite\bin\vite.js build`.
  - Keep `CRON_ENABLED=false` locally when using pulled production secrets (`npm run env:pull`). Never print or commit `.env`, API keys, tokens, or `firebase-service-account.json`.
  - **PR workflow:** CodeAnt AI reviews every PR automatically (`@codeant-ai review` to re-run). Fix valid findings, resolve every review thread, wait for `PR Validation` CI green, squash-merge, and verify `Production Build & Deploy to Hostinger VPS`. Every merge to `main` deploys production, docs-only ones too.
  - Full state, recent PRs (#1–#161), and pending operator actions live in `docs/HANDOFF.md`.
