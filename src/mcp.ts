import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { loadAgent, saveAgent } from "./keys.ts";
import { createFundedAccount, fromUnits, toPositiveUnits, txUrl } from "./network.ts";
import { payingFetch, paymentHash } from "./pay.ts";

/** Longest response body handed back to the model, in characters. */
const MAX_BODY = 20_000;

const keyFile = process.env.SPRIG_KEY_FILE;
if (!keyFile) {
  console.error("Set SPRIG_KEY_FILE to a key file made by `npm run sprig -- grant`.");
  process.exit(1);
}
const { account, keypair } = await loadAgent(keyFile);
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
      note: "available is the remaining budget across all ancestors; a single payment is also capped by maxPayment at every level",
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
    // A seller must not be able to hang the agent or exhaust its memory:
    // time out the whole exchange (MCP clients give up after 60 seconds by
    // default, so stop before that) and stop reading past the cap instead
    // of buffering an unbounded body and slicing afterwards.
    const response = await paidFetch(url, { signal: AbortSignal.timeout(45_000) }).catch(
      (error: Error) => {
        if (error.name !== "TimeoutError") throw error;
        throw new Error(
          "Timed out. A payment may have been made: check budget_status before retrying.",
        );
      },
    );
    const hash = paymentHash(response);
    const { body, truncated, bodyError } = await readCapped(response, MAX_BODY);
    return reply({
      status: response.status,
      ...(hash && { payment: txUrl(hash) }),
      body,
      ...(truncated && { truncated: true }),
      ...(bodyError && { bodyError }),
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
      per_hours: z
        .number()
        .positive()
        .optional()
        .describe("Reset the sub-budget every N hours. Default: never resets."),
      payees: z.array(z.string()).optional().describe("Addresses the key may pay. Default: any you may."),
    },
  },
  async ({ limit, max_payment = limit, hours, per_hours, payees = [] }) => {
    const terms = {
      limit: toPositiveUnits(limit, "limit"),
      maxPayment: toPositiveUnits(max_payment, "max_payment"),
      lifetime: Math.round(hours * 3600),
      period: per_hours === undefined ? 0 : Math.round(per_hours * 3600),
      payees,
    };
    if (!Number.isSafeInteger(terms.lifetime) || terms.lifetime < 1) {
      throw new Error("hours is too small or too large: the key would expire immediately");
    }
    if (per_hours !== undefined && (!Number.isSafeInteger(terms.period) || terms.period < 1)) {
      throw new Error("per_hours is too small or too large");
    }
    for (const payee of payees) {
      if (!StrKey.isValidEd25519PublicKey(payee) && !StrKey.isValidContract(payee)) {
        throw new Error(`Invalid payee address "${payee}".`);
      }
    }
    const child = Keypair.random();
    // Each agent gets its own fee account, so none can empty another's and
    // block its revocation. Save first: a budget whose key was lost could
    // never be used.
    const sponsor = await createFundedAccount();
    const file = await saveAgent({ account, keypair: child, sponsor });
    const hash = await account.delegate(keypair, child.publicKey(), terms).catch((error: Error) => {
      throw new Error(`${error.message} (key file saved at ${file}, but no budget was created)`);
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

/**
 * Reads at most `max` characters of a response body, then stops. Never
 * throws, so a payment that already happened is always reported.
 */
async function readCapped(
  response: Response,
  max: number,
): Promise<{ body: string; truncated: boolean; bodyError?: string }> {
  if (!response.body) return { body: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
      if (body.length > max) {
        await reader.cancel().catch(() => undefined);
        return { body: body.slice(0, max), truncated: true };
      }
    }
  } catch (error) {
    return { body: body.slice(0, max), truncated: body.length > max, bodyError: (error as Error).message };
  }
  body += decoder.decode();
  return { body: body.slice(0, max), truncated: body.length > max };
}

await server.connect(new StdioServerTransport());
