# Sprig — 2-minute demo script

One command, no accounts or keys to prepare. The demo deploys a fresh
treasury on Stellar testnet, builds a three-level agent tree, buys from a
stock x402 seller, and **asserts every allow/refuse decision** — it exits
non-zero if the contract ever permits or refuses the wrong thing, so a green
run is evidence, not a slideshow.

```bash
npm install
npm run demo
```

Runtime is about two minutes, most of it waiting on testnet. Narration below
is timed for a screen recording; if testnet is slow, talk over the waits —
each step prints its explorer link as it lands.

## Storyboard

| Time | Screen | Say |
| --- | --- | --- |
| 0:00–0:15 | README tree diagram | "Agents hire agents. Sprig gives each one a budget carved out of its parent's — one treasury, no funds scattered across wallets." |
| 0:15–0:35 | Terminal: `npm run demo`, step 1 output | "The owner funds a 100 XLM treasury and grants the lead agent 10 a day, max 2 per payment, only at one approved shop. That's the owner's last action." |
| 0:35–0:55 | Step 2: two delegation links | "Lead hires a data agent with 3 XLM; data hires a scraper with 1.2. No owner approval, no money moved — delegation can't increase the total at risk." |
| 0:55–1:20 | Step 3: two purchases + `spent on-chain {"lead":"1","data":"1","scraper":"1"}` | "The scraper pays an ordinary, unmodified x402 seller. Every ancestor is charged the same 0.5 — that's the whole mechanism." |
| 1:20–1:35 | Step 4: two refusals | "Limits hold at every level: the scraper is out of budget, and the lead itself can't break its 2 XLM per-payment cap." |
| 1:35–1:55 | Step 5: revoke + the pre-signed payment **FAILS on-chain** | "Lead fires the data agent. A payment the scraper had already signed is submitted afterwards and fails on-chain with `Revoked`. One write stopped the whole subtree." |
| 1:55–2:00 | Step 6 + `All checks passed.` + treasury link | "Everyone else carries on, the owner withdraws what's left. Every step is on the explorer — links in the README." |

## If something goes wrong live

- **Friendbot/RPC hiccup** (`Friendbot could not fund an account`): just
  re-run; accounts are throwaway and nothing needs cleanup. While waiting,
  show the recorded evidence instead: `evidence/testnet-demo-2026-12-25.json`
  (25 Dec 2026 run, all checks passed) and open the failed-after-revoke
  transaction from the README evidence table.
- **Slow ledgers:** the script prints each step as it confirms; narrate the
  tree diagram and the comparison table in the README over the gaps.
- **No network at all:** `npm test` (unit, offline) plus the contract tests
  in `contracts/sprig-account/src/test.rs` still demonstrate the rules;
  say plainly that the live run needs testnet.

## The 30-second version (no terminal)

Problem: single-agent spending limits don't cover agents spawning
sub-agents. Sprig: a Stellar smart account where budgets branch — children
can never out-spend ancestors, revoking one key stops its subtree including
already-signed payments, and sellers need no changes because it speaks
stock x402. Proof: self-checking demo + explorer-linked testnet evidence in
the README. Honest limits: unaudited, testnet tooling, USDC untested.
