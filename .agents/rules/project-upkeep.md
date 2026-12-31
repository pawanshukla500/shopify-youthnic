---
trigger: always_on
description: Bootstrap core agent tooling (Graphify, Ponytail) each session and keep the graph and docs current after every change.
---

## Project upkeep

- At the start of a session run `python scripts/agent_bootstrap.py` (fast check; missing tooling is set up in the background) or `python scripts/agent_bootstrap.py --setup` to set it up now. It never blocks.
- Follow the Ponytail rules and the graphify rules in `AGENTS.md`.
- UI work uses the design & copy skills in `.agents/skills/design-taste-frontend/` and `.agents/skills/taste-copywriting/` (mirrored in `.claude/skills/`, tasteskill 2.6.0 text-only, no Stop hook or scripts); apply system, motion, accessibility and copy rules on the tokens in `frontend/src/index.css`.
- After every change, in the same change: run `graphify update .` and update the docs that `AGENTS.md` > Project upkeep says the change needs (`docs/HANDOFF.md`, touched `docs/*.md` specs, `README.md`, `.env.example`).
- Check `AGENTS.md` > **Current Architecture Quick-Map** (verified 2026-12-31 through PR #161) before editing orders/exchanges, returns/refunds/payouts, accounts/settlements, Support Desk/Gmail, KwikEngage WhatsApp, or INR UI icons.
