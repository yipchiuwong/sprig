import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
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
  /** Secret of this agent's own fee account. It has no access to the treasury. */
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
  const content = (await readJson(file)) as Partial<KeyFile>;
  if (!content.account || !content.secret || !content.sponsor) {
    throw new Error(`${file} is not a Sprig key file (needs account, secret and sponsor).`);
  }
  const sponsor = Keypair.fromSecret(content.sponsor);
  return {
    account: await SprigAccount.open(content.account, sponsor),
    keypair: Keypair.fromSecret(content.secret),
    sponsor,
  };
}

export async function writePrivate(file: string, content: object): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // `mode` only applies when a file or directory is first created, so write
  // a fresh 0600 file and rename it into place: a pre-existing loose file
  // cannot stay readable, and a crash mid-write cannot truncate the old one.
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  await chmod(path.dirname(file), 0o700).catch(() => undefined);
}

export async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, "utf8"));
}
