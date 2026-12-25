# Sprig

[![CI](https://github.com/yipchiuwong/sprig/actions/workflows/ci.yml/badge.svg)](https://github.com/yipchiuwong/sprig/actions/workflows/ci.yml)

**Budgets that branch.** Sprig is a Stellar smart account for AI agents that hire other agents. You approve one budget. The agent holding it can carve smaller budgets out of it for sub-agents, which can do the same. Every payment is charged to the paying agent *and every agent above it*, and revoking one agent stops everyone below it.

Agents spend at **any x402 seller on Stellar that accepts the treasury's token** — even if the seller also lists other tokens first. The seller needs no changes: to it, a Sprig account is just another payer.

```
owner ── 100 XLM treasury (one contract holds all the money)
  └─ lead      10 XLM/day, max 2 per payment, only at approved shops
       ├─ data      3 XLM
       │    └─ scraper   1.2 XLM   ← pays 0.5: scraper, data and lead are all charged 0.5
       └─ writer    5 XLM
```

**See it on testnet**

| Claim | Proof |
| --- | --- |
| An agent gives a sub-agent a budget without asking the owner | [`892df644…`](https://stellar.expert/explorer/testnet/tx/892df64419d70db580fd9f341b8c704bd1139b88245437b6a14b848092f6061a) |
| A third-level agent pays an x402 seller built only from stock x402 packages | [`599ac7dc…`](https://stellar.expert/explorer/testnet/tx/599ac7dcd06cb2c995e2183f5c278b54c19dc0211ce3918bab4f6d4742249372) |
| One transaction revokes the agent in the middle | [`8078c26a…`](https://stellar.expert/explorer/testnet/tx/8078c26a5709bcb8042526e4ab81a8a4f27974c6bede25b671d4d62067393f27) |
| A payment the agent below it had **already signed** is then submitted, and **fails on-chain** | [`b69c641b…`](https://stellar.expert/explorer/testnet/tx/b69c641bdf79c68706cfa04669e077db74d1e5431833c93b17f6bfe6201206d2) |

Full run, re-run end to end on 25 December 2026: [Testnet evidence](#testnet-evidence) below and [`evidence/testnet-demo-2026-12-25.json`](evidence/testnet-demo-2026-12-25.json). Shot-by-shot script: [`DEMO.md`](DEMO.md).

**Check it yourself in about two minutes.** You need Node.js 22.18 or later, and no accounts, keys, tokens or Rust:

```bash
git clone https://github.com/yipchiuwong/sprig.git && cd sprig
npm install
npm run demo
```

**Status:** working prototype, not audited. The tooling only runs on testnet. Tested with testnet XLM, not USDC, and with the stock x402 facilitator running locally, not a hosted one. [All limits](#status-and-limits)

## Why

Agents now start other agents at run time, and those agents buy things. The usual ways to give a sub-agent money each lose something:

|  | Share parent key | Fund each sub-agent | Single-agent spending limit | **Sprig** |
| --- | --- | --- | --- | --- |
| Separate limit per sub-agent | ✗ | ✓ | ✗ (one agent) | ✓ |
| Cut off one branch only | ✗ | ✗ (funds already sent) | ✗ | ✓ one write |
| Already-signed payment stopped by revoke | ✗ | ✗ | — | ✓ fails on-chain |
| Funds to sweep back afterwards | — | ✓ must sweep | — | ✗ nothing moved |
| Seller changes needed (x402) | — | — | — | ✗ none |

Spending limits for a single agent already exist on Stellar, for example OpenZeppelin smart accounts with a spending-limit policy. Sprig adds the tree: an agent can delegate at run time, and that needs no approval because it cannot increase the total at risk.

- **A child can never out-spend its parent.** Limits, per-payment caps, expiry and payee lists are checked at every level on every payment, so generous terms on a child change nothing.
- **Firing is one write.** Revoke a key and its whole subtree stops, including payments already signed but not yet settled.
- **No funds move when delegating.** There is nothing to sweep back.
- **Agent keys need no XLM of their own.** The x402 facilitator pays the fee for payments. For delegation, each agent's key file holds its own fee account — never the treasury's, and never shared with another agent, so no agent can drain another's fees and block its revocation.
- **The signing edge is not blind.** The agent signer only signs the exact call it was asked for — that token, payee and amount, or those delegation terms — on this network, with no nested calls. A seller, facilitator or RPC server cannot turn it into an `approve` or a delegation to its own key. The contract re-checks the same rules on-chain.

## How to run

The [three commands above](#sprig) are all you need. The demo creates throwaway testnet accounts, and the compiled contract is included. It deploys a fresh treasury, builds the tree above (without the writer), buys from a local x402 seller, and checks every outcome, exiting non-zero if anything is allowed or refused wrongly. It prints an explorer link for each transaction.

### Use it with your own agent (MCP)

```bash
npm run sprig -- init                                  # create a treasury with 100 test XLM
npm run sprig -- grant --limit 10 --max 2 --hours 24   # prints the path of a key file
npm run sprig -- shop                                  # optional: a sample seller on port 4021
```

Then add the server to any MCP client:

```json
{
  "mcpServers": {
    "sprig": {
      "command": "node",
      "args": ["/path/to/sprig/src/mcp.ts"],
      "env": { "SPRIG_KEY_FILE": "/path/from/grant.json", "SPRIG_HOME": "/path/to/sprig/.sprig" }
    }
  }
}
```

| Tool | What it does |
| --- | --- |
| `budget_status` | What is left, the caps, and when the key expires |
| `paid_get` | Fetches a URL, paying over x402 if asked to |
| `create_sub_budget` | Makes a key file for a sub-agent |
| `revoke_sub_budget` | Fires a sub-agent and everyone below it |

`npm run sprig` lists the owner's other commands (`show`, `keep-alive`, `revoke`, `withdraw`).

### Use it as a library

```ts
const account = await SprigAccount.open(address, sponsor);
await account.delegate(leadKey, scraper.publicKey(), {
  limit: toUnits("1.2"), maxPayment: toUnits("1"), lifetime: 3600,
});
const response = await payingFetch(account, scraper)("https://seller.example/page");
```

### Tests

```bash
npm test                 # client unit tests
npm run test:live        # CLI and MCP server end to end on testnet, about a minute
npm run typecheck
cargo test               # contract tests; needs Rust 1.91+
```

To rebuild the contract, install the [Stellar CLI](https://developers.stellar.org/docs/tools/cli) and run `npm run build:contract`. The included file was built with Rust 1.100.1 and Stellar CLI 30.1.0; its SHA-256 is `07aeb2683e7deeb5d8116ab6a2bbe8e897785b7599b115badc5c61a4ac7f417f`, which is also the code hash of the contract below.

### Environment variables

All optional, except that the MCP server needs `SPRIG_KEY_FILE`.

| Variable | Purpose |
| --- | --- |
| `SPRIG_KEY_FILE` | The agent's key file |
| `SPRIG_HOME` | Where keys are stored (default `.sprig` in the current directory — set it explicitly for MCP, whose working directory the client chooses) |
| `SPRIG_RPC_URL` | Alternative testnet RPC endpoint |

## Testnet evidence

Contract [`CDQCWYBATV25JB4PCGGPDJTMJDAC4JV7C4EEUXFROYKRXXSFPMRGHDDS`](https://stellar.expert/explorer/testnet/contract/CDQCWYBATV25JB4PCGGPDJTMJDAC4JV7C4EEUXFROYKRXXSFPMRGHDDS), from a run of `npm run demo` on 22 December 2026:

| Step | Transaction |
| --- | --- |
| Lead gives data a budget, without the owner | [`892df644…`](https://stellar.expert/explorer/testnet/tx/892df64419d70db580fd9f341b8c704bd1139b88245437b6a14b848092f6061a) |
| Data gives scraper a budget | [`597ad03b…`](https://stellar.expert/explorer/testnet/tx/597ad03b9e5c025c4697c3f4a3ee221d287d96d50c28134ad82abf6579a4ddeb) |
| Scraper pays an x402 seller | [`599ac7dc…`](https://stellar.expert/explorer/testnet/tx/599ac7dcd06cb2c995e2183f5c278b54c19dc0211ce3918bab4f6d4742249372) |
| Lead revokes data | [`8078c26a…`](https://stellar.expert/explorer/testnet/tx/8078c26a5709bcb8042526e4ab81a8a4f27974c6bede25b671d4d62067393f27) |
| A payment scraper signed before that is submitted afterwards, and **fails** with contract error 4, `Revoked` | [`b69c641b…`](https://stellar.expert/explorer/testnet/tx/b69c641bdf79c68706cfa04669e077db74d1e5431833c93b17f6bfe6201206d2) |

All 11 hashes are in [`evidence/testnet-demo.json`](evidence/testnet-demo.json). The demo was re-run end to end on 25 December 2026 (treasury [`CDVUYKA7X56UAAPD5OW3SMWOM36U4AXEKLNXUDZEZ3GYDP3NWLVIWP6G`](https://stellar.expert/explorer/testnet/contract/CDVUYKA7X56UAAPD5OW3SMWOM36U4AXEKLNXUDZEZ3GYDP3NWLVIWP6G), all checks passed); that run's hashes are in [`evidence/testnet-demo-2026-12-25.json`](evidence/testnet-demo-2026-12-25.json). Testnet is reset periodically, so if the links are dead, run the demo to get new ones.

## How it works

[`contracts/sprig-account`](contracts/sprig-account/src/lib.rs) is a custom account contract. It stores one record per ed25519 key: its parent, its terms and what it has spent.

When a seller's facilitator settles a payment, the token contract asks the Sprig account to approve the transfer, which calls `__check_auth`. That verifies the agent's signature, then walks from the agent's key to the root, checking and charging each budget. Any failure undoes everything. Agents may only transfer the treasury token and manage keys below their own; everything else, `approve` included, is refused.

Two properties make this work with unmodified x402 software:

- **`__check_auth` emits no events.** Stock facilitators reject a payment if they see any event besides the token transfer.
- **Payments stay cheap.** Facilitators cap the network fee, by default at 50,000 stroops. A payment from the deepest allowed key (4 levels) was charged 17,366. Storage lifetime is therefore never extended during a payment, as the occasional rent charge could break that cap.

| Path | Contents |
| --- | --- |
| `contracts/sprig-account` | The contract and its tests |
| `src/account.ts`, `src/signer.ts`, `src/pay.ts` | Client library |
| `src/cli.ts`, `src/mcp.ts` | Owner's CLI, agent's MCP server |
| `src/seller.ts` | Sample seller and facilitator, made of stock x402 packages |
| `src/demo.ts` | The demo |

## Status and limits

This is a working prototype, **not audited, and its tooling only runs on testnet**.

- The demo and tests use the stock `@x402/stellar` facilitator running locally. I have not tested against the hosted OpenZeppelin facilitator.
- The demo pays in testnet XLM because Friendbot gives it out. The contract accepts any one token, chosen at deployment, but USDC is untested and the CLI only creates XLM treasuries.
- Budgets are ceilings, not reservations. Siblings can together be promised more than their parent has; whoever spends first gets it.
- A resetting budget uses fixed windows, so an agent can spend up to twice its limit around a reset.
- Trees are at most 4 levels deep. Keys are never reused, and revoking is permanent.
- Creating a budget cost 0.2 to 0.28 XLM on testnet, mostly 30 days of storage rent. Records untouched for longer are archived and must be restored; anyone can call `keep_alive` on the contract to prevent that (`npm run sprig -- keep-alive <key>`).
- Key files are stored unencrypted, readable by your user only. Each also holds the secret of its own fee account, never the treasury's. (Key files made by older versions may share one fee account; re-grant to separate them.)
- `paid_get` will fetch local and private-network addresses, because the sample seller runs locally. Do not give an agent you do not trust a key and point it at internal services.

## License

[MIT](LICENSE)
