/**
 * Drives the CLI and the MCP server as a user would, against Stellar testnet.
 * Takes about a minute. Run with `npm run test:live`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createFundedAccount } from "../src/network.ts";
import { startSeller } from "../src/seller.ts";

const root = path.resolve(import.meta.dirname, "..");
const home = await mkdtemp(path.join(tmpdir(), "sprig-"));
const cleanups: (() => unknown)[] = [() => rm(home, { recursive: true })];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function cli(...args: string[]): Promise<string> {
  const env = { ...process.env, SPRIG_HOME: home };
  return (await promisify(execFile)(process.execPath, ["src/cli.ts", ...args], { cwd: root, env })).stdout;
}

/** Starts an MCP server for a key file; returns a function that calls its tools. */
async function agent(keyFile: string) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/mcp.ts"],
      cwd: root,
      env: { ...process.env, SPRIG_HOME: home, SPRIG_KEY_FILE: keyFile } as Record<string, string>,
    }),
  );
  cleanups.push(() => client.close());
  return async (name: string, args: object = {}) => {
    const result = await client.callTool({ name, arguments: { ...args } });
    const [{ text }] = result.content as [{ text: string }];
    return result.isError ? { error: text } : JSON.parse(text);
  };
}

test("owner sets up with the CLI, agents pay and delegate over MCP", async () => {
  const [payee, facilitator] = await Promise.all([createFundedAccount(), createFundedAccount()]);
  const seller = await startSeller({
    payTo: payee.publicKey(),
    facilitator,
    products: { "/fact": { price: "0.5", body: { fact: "yes" } } },
  });
  cleanups.push(seller.close);
  const fact = { url: `${seller.url}/fact` };

  assert.match(await cli("init", "--fund", "20"), /holds 20 test XLM/);
  const granted = await cli("grant", "--limit", "5", "--payee", payee.publicKey());
  const boss = await agent(/Key file: (.*)/.exec(granted)![1]!);

  const child = await boss("create_sub_budget", { limit: "0.7", hours: 1 });
  const worker = await agent(child.keyFile);

  const bought = await worker("paid_get", fact);
  assert.equal(bought.status, 200);
  assert.deepEqual(JSON.parse(bought.body), { fact: "yes" });
  assert.match(bought.payment, /\/tx\/[0-9a-f]{64}$/);

  assert.match((await worker("paid_get", fact)).error, /exceeds the remaining budget/);
  assert.equal((await worker("budget_status")).available, "0.2");
  assert.equal((await boss("budget_status")).available, "4.5");
  assert.match((await worker("revoke_sub_budget", { key: child.key })).error, /not below/);

  await boss("revoke_sub_budget", { key: child.key });
  assert.equal((await worker("budget_status")).revoked, true);
  assert.match((await worker("paid_get", fact)).error, /revoked/);
  assert.match(await cli("show", child.key), /revoked: true/);
});
