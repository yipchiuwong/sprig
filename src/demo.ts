/**
 * Runs the whole story on Stellar testnet with throwaway accounts:
 *
 *   owner -> lead agent -> data agent -> scraper agent -> x402 seller
 *
 * Every step checks its own outcome, so the script exits non-zero if the
 * contract ever allows or refuses something it should not.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { SprigAccount, type Terms } from "./account.ts";
import { STATE_DIR, writePrivate } from "./keys.ts";
import { XLM, contractUrl, createFundedAccount, fromUnits, server, toUnits, txUrl } from "./network.ts";
import { payingFetch, paymentHash } from "./pay.ts";
import { startSeller } from "./seller.ts";
import { agentSigner, callOf } from "./signer.ts";
import { buildTransfer } from "./transfer.ts";

const HOUR = 3600;
const evidence: { step: string; transaction: string }[] = [];

function record(step: string, hash: string) {
  evidence.push({ step, transaction: hash });
  console.log(`  ✓ ${step}\n    ${txUrl(hash)}`);
}

const terms = (limit: string, maxPayment: string, rest: Partial<Terms> = {}): Terms => ({
  limit: toUnits(limit),
  maxPayment: toUnits(maxPayment),
  lifetime: HOUR,
  ...rest,
});

console.log("\n1. The owner opens a treasury and gives the lead agent 10 XLM a day");
const [owner, sponsor, shop, facilitator] = await Promise.all(
  Array.from({ length: 4 }, createFundedAccount),
) as [Keypair, Keypair, Keypair, Keypair];
const [lead, data, scraper] = [Keypair.random(), Keypair.random(), Keypair.random()];

const { account: treasury, hash: deployHash } = await SprigAccount.deploy(owner);
record("treasury contract deployed", deployHash);
const deposit = await buildTransfer(
  { token: XLM, from: owner.publicKey(), to: treasury.address, amount: toUnits("100") },
  owner,
);
const deposited = await deposit.signAndSend();
if (deposited.getTransactionResponse?.status !== "SUCCESS") {
  throw new Error("The deposit failed; the treasury is empty.");
}
record("100 XLM deposited", deposited.sendTransactionResponse!.hash);
record(
  "owner grants lead: 10 XLM/day, 2 XLM per payment, only at this shop",
  await treasury.grant(
    lead.publicKey(),
    terms("10", "2", { period: 24 * HOUR, payees: [shop.publicKey()] }),
  ),
);

// From here on the owner is out of the loop. The agents hold no XLM; the
// sponsor submits their transactions and pays the network fees.
const account = await SprigAccount.open(treasury.address, sponsor);

console.log("\n2. Agents hire agents, without asking the owner");
record("lead delegates 3 XLM to data", await account.delegate(lead, data.publicKey(), terms("3", "1")));
record(
  "data delegates 1.2 XLM to scraper",
  await account.delegate(data, scraper.publicKey(), terms("1.2", "1")),
);

const seller = await startSeller({
  payTo: shop.publicKey(),
  facilitator,
  products: {
    "/page": { price: "0.5", body: { page: "scraped content" } },
    "/archive": { price: "2.5", body: { archive: "everything" } },
  },
});

/** Buys from the shop as `agent`. */
async function buy(name: string, agent: Keypair, product: string) {
  const response = await payingFetch(account, agent)(seller.url + product);
  const hash = paymentHash(response);
  assert.ok(response.ok && hash, `${name} should have been served`);
  record(`${name} buys ${product}`, hash);
}

async function expectRefusal(name: string, agent: Keypair, product: string, reason: RegExp) {
  await assert.rejects(payingFetch(account, agent)(seller.url + product), reason);
  console.log(`  ✓ ${name} is refused ${product}: ${reason.source}`);
}

/** Has `agent` sign a 0.1 XLM payment for the shop to submit, and simulates it. */
async function signSmallPayment(agent: Keypair) {
  const payment = await buildTransfer(
    { token: XLM, from: account.address, to: shop.publicKey(), amount: toUnits("0.1") },
    shop,
  );
  await payment.signAuthEntries(agentSigner(account.address, agent, callOf(payment)));
  await payment.simulate();
  return payment;
}

async function expectSpent(expected: Record<"lead" | "data" | "scraper", string>) {
  const agents = { lead, data, scraper };
  for (const [name, amount] of Object.entries(expected)) {
    const { spent } = await account.budget(agents[name as keyof typeof agents].publicKey());
    assert.equal(fromUnits(spent), amount, `${name} spent`);
  }
  console.log(`  ✓ spent on-chain: ${JSON.stringify(expected)}`);
}

try {
  console.log("\n3. The scraper pays an ordinary x402 seller; every ancestor is charged");
  await buy("scraper", scraper, "/page");
  await buy("scraper", scraper, "/page");
  await expectSpent({ lead: "1", data: "1", scraper: "1" });

  console.log("\n4. Limits hold at every level");
  await expectRefusal("scraper", scraper, "/page", /exceeds the remaining budget/);
  await expectRefusal("lead", lead, "/archive", /exceeds the per-payment cap/);

  console.log("\n5. The lead fires the data agent; the scraper below it stops too");
  // The shop holds on to a payment that the scraper signed while it still could.
  const signedEarlier = await signSmallPayment(scraper);
  assert.equal(account.denial(signedEarlier.simulation), undefined);

  record("lead revokes data", await account.prune(lead, data.publicKey()));

  // The shop submits it without simulating again, so the network itself decides.
  await signedEarlier.sign({ force: true });
  const { hash, status: accepted } = await server.sendTransaction(signedEarlier.signed!);
  assert.equal(accepted, "PENDING");
  const { status } = await server.pollTransaction(hash, { attempts: 30 });
  assert.equal(status, "FAILED");
  record("scraper's already signed payment is submitted by the shop and FAILS on-chain", hash);

  const signedLater = await signSmallPayment(scraper);
  assert.match(account.denial(signedLater.simulation)!.message, /revoked/);
  console.log("  ✓ scraper is refused a new payment within its budget: revoked");

  console.log("\n6. Everyone else carries on, and the owner can leave at any time");
  await buy("lead", lead, "/page");
  await expectSpent({ lead: "1.5", data: "1", scraper: "1" });
  record("owner withdraws the remaining 98.5 XLM", await treasury.withdraw(owner.publicKey(), toUnits("98.5")));
} finally {
  seller.close();
}

const file = path.join(STATE_DIR, "last-demo.json");
await writePrivate(file, { contract: treasury.address, evidence });
console.log(`\nAll checks passed.\nTreasury: ${contractUrl(treasury.address)}\nHashes saved to ${file}`);
