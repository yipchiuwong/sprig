import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { SprigAccount } from "./account.ts";

/** Everything the CLI and MCP server store lives here, unencrypted: testnet only. */
export const STATE_DIR = path.resolve(process.env.SPRIG_HOME ?? ".sprig");

/** What an agent needs in order to spend. Hand the file to that agent only. */
interface KeyFile {
  account: string;
  /** Secret of the agent's own key. */
  secret: string;
  /** Secret of the account paying network fees. It has no access to the treasury. */
  sponsor: string;
}

export interface Agent {
  account: SprigAccount;
  keypair: Keypair;
  sponsor: Keypair;
}

/** Saves an agent's key file, readable by the current user only. */
export async function saveAgent({ account, keypair, sponsor }: Agent): Promise<string> {
  const file = path.join(STATE_DIR, "keys", `${keypair.publicKey()}.json`);
  const content: KeyFile = {
    account: account.address,
    secret: keypair.secret(),
    sponsor: sponsor.secret(),
  };
  await writePrivate(file, content);
  return file;
}

export async function loadAgent(file: string): Promise<Agent> {
  const content = (await readJson(file)) as KeyFile;
  const sponsor = Keypair.fromSecret(content.sponsor);
  return {
    account: await SprigAccount.open(content.account, sponsor),
    keypair: Keypair.fromSecret(content.secret),
    sponsor,
  };
}

export async function writePrivate(file: string, content: object): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
}

export async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8"));
}
