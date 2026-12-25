import { access } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { SprigAccount } from "./account.ts";
import { STATE_DIR, readJson, saveAgent, writePrivate } from "./keys.ts";
import {
  XLM,
  contractUrl,
  createFundedAccount,
  fromUnits,
  toPositiveUnits,
  txUrl,
} from "./network.ts";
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
  keep-alive <key>               Extend storage lifetime of a key and its ancestors
  revoke <key>                   Disable a key and all its sub-agents
  withdraw <address> <amount>    Move funds out of the treasury
  shop [--port 4021]             Run a sample x402 seller to spend at`;

const TREASURY_FILE = path.join(STATE_DIR, "treasury.json");

interface TreasuryFile {
  account: string;
  owner: string;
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
  const amount = toPositiveUnits(values.fund, "--fund");
  // The treasury file holds the only copy of the owner secret. Never
  // overwrite it: a second init would strand the first treasury's funds.
  const exists = await access(TREASURY_FILE).then(
    () => true,
    () => false,
  );
  if (exists) {
    throw new Error(
      `${TREASURY_FILE} already exists; refusing to overwrite the owner key. ` +
        "Move it aside yourself (or set SPRIG_HOME) to start a new treasury.",
    );
  }
  const owner = await createFundedAccount();
  const { account } = await SprigAccount.deploy(owner);
  const content: TreasuryFile = {
    account: account.address,
    owner: owner.secret(),
  };
  await writePrivate(TREASURY_FILE, content);
  const deposit = { token: XLM, from: owner.publicKey(), to: account.address, amount };
  const sent = await (await buildTransfer(deposit, owner)).signAndSend();
  if (sent.getTransactionResponse?.status !== "SUCCESS") {
    throw new Error("The deposit failed; the treasury is empty.");
  }
  console.log(`Treasury ${account.address} holds ${values.fund} test XLM`);
  console.log(contractUrl(account.address));
}

async function grant() {
  if (!values.limit) throw new Error("--limit is required");
  const { account } = await openTreasury();
  const keypair = Keypair.random();
  const terms = {
    limit: toPositiveUnits(values.limit, "--limit"),
    maxPayment: toPositiveUnits(values.max ?? values.limit, "--max"),
    lifetime: hoursToSeconds(values.hours, "--hours", true),
    period: hoursToSeconds(values["per-hours"], "--per-hours", false),
    payees: values.payee,
  };
  for (const payee of terms.payees ?? []) {
    if (!StrKey.isValidEd25519PublicKey(payee) && !StrKey.isValidContract(payee)) {
      throw new Error(`Invalid payee address "${payee}".`);
    }
  }
  // Each agent gets its own fee account, so none can empty another's and
  // block its revocation. Save first, like the MCP server: a budget whose
  // key was lost to a failed file write could never be used, and keys are
  // never reused.
  const sponsor = await createFundedAccount();
  const file = await saveAgent({ account, keypair, sponsor });
  const hash = await account.grant(keypair.publicKey(), terms).catch((error: Error) => {
    throw new Error(`${error.message} (key file saved at ${file}, but no budget was created)`);
  });
  console.log(`Granted ${keypair.publicKey()}\n${txUrl(hash)}\nKey file: ${file}`);
}

async function show(key = required("key")) {
  checkKey(key);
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

async function keepAlive(key = required("key")) {
  checkKey(key);
  const { account } = await openTreasury();
  console.log(`Storage lifetime extended\n${txUrl(await account.keepAlive(key))}`);
}

async function revoke(key = required("key")) {
  checkKey(key);
  const { account } = await openTreasury();
  console.log(`Revoked\n${txUrl(await account.revoke(key))}`);
}

async function withdraw(to = required("address"), amount = required("amount")) {
  if (!StrKey.isValidEd25519PublicKey(to) && !StrKey.isValidContract(to)) {
    throw new Error(`Invalid address "${to}"`);
  }
  const { account } = await openTreasury();
  console.log(`Withdrawn\n${txUrl(await account.withdraw(to, toPositiveUnits(amount)))}`);
}

async function shop() {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid --port "${values.port}"`);
  }
  const [payee, facilitator] = await Promise.all([createFundedAccount(), createFundedAccount()]);
  const { url } = await startSeller({
    payTo: payee.publicKey(),
    facilitator,
    port,
    products: { "/fact": { price: "0.5", body: { fact: "Honey never spoils." } } },
  });
  console.log(`Selling ${url}/fact for 0.5 XLM, paid to ${payee.publicKey()}`);
}

async function openTreasury() {
  const content = await readJson(TREASURY_FILE).catch(() => {
    throw new Error("No treasury found. Run `npm run sprig -- init` first.");
  });
  // Older treasury files also carry a shared sponsor secret; it is ignored.
  const { account, owner } = content as TreasuryFile;
  return { account: await SprigAccount.open(account, Keypair.fromSecret(owner)) };
}

function hoursToSeconds(hours: string, flag: string, positive: boolean): number {
  const parsed = Number(hours);
  const seconds = Math.round(parsed * 3600);
  // Reject "" (Number("") is 0), values too small to round to a second
  // (which would silently become "never resets" for --per-hours), and
  // anything the contract's u64 fields cannot hold exactly.
  const roundedToZero = seconds === 0 && parsed !== 0;
  if (
    !hours.trim() ||
    !Number.isSafeInteger(seconds) ||
    seconds < 0 ||
    roundedToZero ||
    (positive && seconds < 1)
  ) {
    throw new Error(
      `Invalid ${flag} "${hours}": use ${positive ? "a positive" : "zero or a positive"} number of hours`,
    );
  }
  return seconds;
}

function checkKey(key: string): void {
  if (!StrKey.isValidEd25519PublicKey(key)) {
    throw new Error(`Invalid key "${key}": expected a G... public key`);
  }
}

function required(name: string): string {
  throw new Error(`Missing <${name}>`);
}

const commands: Record<string, (...args: string[]) => Promise<void>> = {
  init, grant, show, "keep-alive": keepAlive, revoke, withdraw, shop,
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
