import path from "node:path";
import { parseArgs } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { SprigAccount } from "./account.ts";
import { STATE_DIR, readJson, saveAgent, writePrivate } from "./keys.ts";
import { XLM, contractUrl, createFundedAccount, fromUnits, toUnits, txUrl } from "./network.ts";
import { startSeller } from "./seller.ts";
import { buildTransfer } from "./transfer.ts";

const USAGE = `Usage: npm run sprig -- <command>

  init [--fund 100]              Create and fund a treasury on testnet
  grant --limit 10 [options]     Create an agent key with a budget in XLM
      --max 2                    Most per payment (default: the limit)
      --hours 24                 Lifetime of the key (default: 24)
      --per-hours 24             Reset the budget every N hours (default: never)
      --payee G...               Allowed payee; repeat for several (default: any)
  show <key>                     Show a key's budget
  revoke <key>                   Disable a key and all its sub-agents
  withdraw <address> <amount>    Move funds out of the treasury
  shop [--port 4021]             Run a sample x402 seller to spend at`;

const TREASURY_FILE = path.join(STATE_DIR, "treasury.json");

interface TreasuryFile {
  account: string;
  owner: string;
  sponsor: string;
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    fund: { type: "string", default: "100" },
    limit: { type: "string" },
    max: { type: "string" },
    hours: { type: "string", default: "24" },
    "per-hours": { type: "string", default: "0" },
    payee: { type: "string", multiple: true, default: [] },
    port: { type: "string", default: "4021" },
  },
});
const [command, ...args] = positionals;

async function init() {
  const amount = toUnits(values.fund);
  const [owner, sponsor] = await Promise.all([createFundedAccount(), createFundedAccount()]);
  const { account } = await SprigAccount.deploy(owner);
  const content: TreasuryFile = {
    account: account.address,
    owner: owner.secret(),
    sponsor: sponsor.secret(),
  };
  await writePrivate(TREASURY_FILE, content);
  const deposit = { token: XLM, from: owner.publicKey(), to: account.address, amount };
  await (await buildTransfer(deposit, owner)).signAndSend();
  console.log(`Treasury ${account.address} holds ${values.fund} test XLM`);
  console.log(contractUrl(account.address));
}

async function grant() {
  if (!values.limit) throw new Error("--limit is required");
  const { account, sponsor } = await openTreasury();
  const keypair = Keypair.random();
  const hash = await account.grant(keypair.publicKey(), {
    limit: toUnits(values.limit),
    maxPayment: toUnits(values.max ?? values.limit),
    lifetime: hoursToSeconds(values.hours),
    period: hoursToSeconds(values["per-hours"]),
    payees: values.payee,
  });
  const file = await saveAgent({ account, keypair, sponsor });
  console.log(`Granted ${keypair.publicKey()}\n${txUrl(hash)}\nKey file: ${file}`);
}

async function show(key = required("key")) {
  const { account } = await openTreasury();
  const [budget, available] = await Promise.all([account.budget(key), account.available(key)]);
  console.log({
    ...budget,
    limit: fromUnits(budget.limit),
    maxPayment: fromUnits(budget.maxPayment),
    spent: fromUnits(budget.spent),
    available: fromUnits(available),
  });
}

async function revoke(key = required("key")) {
  const { account } = await openTreasury();
  console.log(`Revoked\n${txUrl(await account.revoke(key))}`);
}

async function withdraw(to = required("address"), amount = required("amount")) {
  const { account } = await openTreasury();
  console.log(`Withdrawn\n${txUrl(await account.withdraw(to, toUnits(amount)))}`);
}

async function shop() {
  const [payee, facilitator] = await Promise.all([createFundedAccount(), createFundedAccount()]);
  const { url } = await startSeller({
    payTo: payee.publicKey(),
    facilitator,
    port: Number(values.port),
    products: { "/fact": { price: "0.5", body: { fact: "Honey never spoils." } } },
  });
  console.log(`Selling ${url}/fact for 0.5 XLM, paid to ${payee.publicKey()}`);
}

async function openTreasury() {
  const content = await readJson(TREASURY_FILE).catch(() => {
    throw new Error("No treasury found. Run `npm run sprig -- init` first.");
  });
  const { account, owner, sponsor } = content as TreasuryFile;
  return {
    account: await SprigAccount.open(account, Keypair.fromSecret(owner)),
    sponsor: Keypair.fromSecret(sponsor),
  };
}

function hoursToSeconds(hours: string): number {
  const seconds = Math.round(Number(hours) * 3600);
  if (!(seconds >= 0)) throw new Error(`Invalid number of hours "${hours}"`);
  return seconds;
}

function required(name: string): string {
  throw new Error(`Missing <${name}>`);
}

const commands: Record<string, (...args: string[]) => Promise<void>> = {
  init, grant, show, revoke, withdraw, shop,
};
const run = commands[command ?? ""];
if (run) {
  await run(...args).catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
} else {
  console.log(USAGE);
  process.exitCode = command ? 1 : 0;
}
