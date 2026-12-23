import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";
import { loadAgent, saveAgent } from "./keys.ts";
import { fromUnits, toUnits, txUrl } from "./network.ts";
import { payingFetch, paymentHash } from "./pay.ts";

/** Longest response body handed back to the model, in characters. */
const MAX_BODY = 20_000;

const keyFile = process.env.SPRIG_KEY_FILE;
if (!keyFile) {
  console.error("Set SPRIG_KEY_FILE to a key file made by `npm run sprig -- grant`.");
  process.exit(1);
}
const { account, keypair, sponsor } = await loadAgent(keyFile);
const self = keypair.publicKey();
const paidFetch = payingFetch(account, keypair);

const server = new McpServer({ name: "sprig", version: "0.1.0" });
const amount = z.string().describe('Amount in XLM, for example "1.5"');

/** Wraps a handler's result as JSON text. The SDK reports thrown errors itself. */
const reply = (result: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
});

server.registerTool(
  "budget_status",
  {
    description: "Show your own budget, or that of another key: what is left, the caps, and when it expires.",
    inputSchema: { key: z.string().optional().describe("Public key (G...). Defaults to your own.") },
  },
  async ({ key = self }) => {
    const [budget, available] = await Promise.all([account.budget(key), account.available(key)]);
    return reply({
      key,
      ...budget,
      limit: fromUnits(budget.limit),
      maxPayment: fromUnits(budget.maxPayment),
      spent: fromUnits(budget.spent),
      available: fromUnits(available),
    });
  },
);

server.registerTool(
  "paid_get",
  {
    description:
      "GET a URL, automatically paying from your budget if the server asks for an x402 payment. " +
      "Fails without spending anything if the price is over budget.",
    inputSchema: { url: z.url({ protocol: /^https?$/ }) },
  },
  async ({ url }) => {
    const response = await paidFetch(url);
    const hash = paymentHash(response);
    const body = await response.text();
    return reply({
      status: response.status,
      ...(hash && { payment: txUrl(hash) }),
      body: body.slice(0, MAX_BODY),
      ...(body.length > MAX_BODY && { truncated: true }),
    });
  },
);

server.registerTool(
  "create_sub_budget",
  {
    description:
      "Create a key for a sub-agent that spends out of your budget, within tighter limits. " +
      "Returns the path of a key file to pass to the sub-agent as SPRIG_KEY_FILE.",
    inputSchema: {
      limit: amount,
      max_payment: amount.optional().describe("Most per payment. Defaults to the limit."),
      hours: z.number().positive().describe("Hours until the key expires"),
      payees: z.array(z.string()).optional().describe("Addresses the key may pay. Default: any you may."),
    },
  },
  async ({ limit, max_payment = limit, hours, payees = [] }) => {
    const child = Keypair.random();
    // Save first: a budget whose key was lost could never be used.
    const file = await saveAgent({ account, keypair: child, sponsor });
    const hash = await account.delegate(keypair, child.publicKey(), {
      limit: toUnits(limit),
      maxPayment: toUnits(max_payment),
      lifetime: Math.round(hours * 3600),
      payees,
    });
    return reply({ key: child.publicKey(), keyFile: file, transaction: txUrl(hash) });
  },
);

server.registerTool(
  "revoke_sub_budget",
  {
    description: "Permanently disable a sub-agent's key, along with every key below it.",
    inputSchema: { key: z.string().describe("Public key (G...) of the sub-agent") },
  },
  async ({ key }) => reply({ transaction: txUrl(await account.prune(keypair, key)) }),
);

await server.connect(new StdioServerTransport());
