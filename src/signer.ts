import { Address, Keypair, hash, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { ClientStellarSigner } from "@x402/stellar";
import { PASSPHRASE } from "./network.ts";

/**
 * Scope of authorizations an {@link agentSigner} is allowed to sign.
 *
 * - `pay`: only a 3-argument `transfer(from, to, amount)` on the treasury's
 *   `token` contract, with `args[0]` as a `scvAddress` matching this account.
 * - `account`: only `delegate` or `prune` on this Sprig account itself, with
 *   `args[0]` as `scvBytes` matching this agent's raw ed25519 public key.
 */
export type SignerScope = { kind: "pay"; token: string } | { kind: "account" };

/**
 * Signs on behalf of the Sprig account `address` using an agent's key.
 *
 * The result is a standard SEP-43 signer whose address happens to be a contract,
 * so it plugs into the unmodified x402 client.
 *
 * The signer is not blind and is locked to one `scope`: before signing it
 * parses the authorization preimage and refuses anything off this network,
 * anything with nested sub-invocations, or anything outside `scope`. In `pay`
 * scope (passed to x402), a seller or facilitator that somehow got hold of the
 * signer can only request a 3-argument `transfer` on the treasury's `token`
 * contract out of this account — it cannot turn it into an `approve`, a
 * transfer on another contract, or a `delegate`/`prune` to a key of its
 * choosing. In `account` scope, it only signs `delegate`/`prune` on this
 * account naming this agent first, never a `transfer`. The contract re-checks
 * the same rules on-chain; this is defence in depth at the signing edge.
 */
export function agentSigner(
  address: string,
  agent: Keypair,
  scope: SignerScope,
): ClientStellarSigner {
  return {
    address,
    signAuthEntry: async (preimage) => {
      checkPreimage(preimage, address, agent, scope);
      const signature = agent.sign(hash(Buffer.from(preimage, "base64")));
      return {
        signedAuthEntry: Buffer.from(signature).toString("base64"),
        signerAddress: agent.publicKey(),
      };
    },
  };
}

interface ScValLike {
  type?: string;
}

/** Throws unless `preimage` authorizes a call permitted by `scope`. */
function checkPreimage(
  preimage: string,
  address: string,
  agent: Keypair,
  scope: SignerScope,
): void {
  const refuse = (why: string): never => {
    throw new Error(`Refusing to sign authorization: ${why}`);
  };
  let parsed: { type?: string; value?: unknown };
  try {
    parsed = xdr.HashIdPreimage.fromXDR(preimage, "base64") as never;
  } catch {
    refuse("not a Soroban authorization preimage");
  }
  const body = parsed!.value as
    | {
        networkId?: { value?: Uint8Array };
        address?: unknown;
        invocation?: {
          function?: {
            type?: string;
            contractFn?: {
              contractAddress?: unknown;
              functionName?: { toString(): string };
              args?: ScValLike[];
            };
          };
          subInvocations?: unknown[];
        };
      }
    | undefined;
  if (
    parsed!.type !== "envelopeTypeSorobanAuthorization" &&
    parsed!.type !== "envelopeTypeSorobanAuthorizationWithAddress"
  ) {
    refuse("not a Soroban authorization preimage");
  }
  const networkId = body?.networkId?.value;
  if (!networkId || !Buffer.from(networkId).equals(hash(Buffer.from(PASSPHRASE)))) {
    refuse("wrong network");
  }
  if (body?.address !== undefined) {
    // With-address variant: the named authorizer must be this account.
    let named: string | undefined;
    try {
      named = Address.fromScAddress(body.address as never).toString();
    } catch {
      named = undefined;
    }
    if (named !== address) refuse("authorizer is not this Sprig account");
  }
  const fn = body?.invocation?.function;
  if (fn?.type !== "sorobanAuthorizedFunctionTypeContractFn" || !fn.contractFn) {
    refuse("not a contract call");
  }
  if ((body?.invocation?.subInvocations?.length ?? 0) > 0) {
    refuse("nested sub-invocations are never needed here");
  }
  const { contractAddress, functionName, args = [] } = fn!.contractFn!;
  const name = functionName?.toString();
  let contract: string | undefined;
  try {
    contract = Address.fromScAddress(contractAddress as never).toString();
  } catch {
    contract = undefined;
  }
  if (scope.kind === "pay") {
    if (name !== "transfer" || contract !== scope.token) {
      refuse(`call ${name ?? "?"} on ${contract ?? "?"} is not a treasury token transfer`);
    }
    if (args.length !== 3) {
      refuse(`transfer must have 3 arguments, got ${args.length}`);
    }
    const firstArg = args[0];
    if (firstArg?.type !== "scvAddress") {
      refuse("transfer first argument must be an address");
    }
    // Token transfer: funds must leave this account, never somewhere else.
    let from: unknown;
    try {
      from = scValToNative(firstArg as never);
    } catch {
      from = undefined;
    }
    if (from !== address) refuse("transfer does not spend from this Sprig account");
    return;
  }
  if (scope.kind === "account") {
    if ((name !== "delegate" && name !== "prune") || contract !== address) {
      refuse(`call ${name ?? "?"} on ${contract ?? "?"} is not a Sprig account management action`);
    }
    const firstArg = args[0];
    if (firstArg?.type !== "scvBytes") {
      refuse(`${name} first argument must be raw key bytes`);
    }
    // Subtree management: first argument must be this agent's own key.
    let first: unknown;
    try {
      first = scValToNative(firstArg as never);
    } catch {
      first = undefined;
    }
    const mine = agent.rawPublicKey();
    if (!(first instanceof Uint8Array) || !Buffer.from(first).equals(mine)) {
      refuse(`${name} does not name this agent first`);
    }
    return;
  }
  refuse("unknown signer scope");
}
