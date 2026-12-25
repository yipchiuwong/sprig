import { Address, Keypair, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import type { ClientStellarSigner } from "@x402/stellar";
import { PASSPHRASE } from "./network.ts";
import type { Transfer } from "./transfer.ts";

/**
 * Signs on behalf of the Sprig account `address` using an agent's key.
 *
 * The result is a standard SEP-43 signer whose address happens to be a contract,
 * so it plugs into the unmodified x402 client.
 *
 * What gets signed comes from the RPC server's simulation, and the same key can
 * pay and delegate. So the signer refuses anything other than `expected`: the
 * exact contract, function and arguments the caller asked for, on this
 * network, with no nested calls. A seller, facilitator or RPC server therefore
 * cannot turn a small payment into a bigger one, an `approve`, or a delegation
 * to a key of its choosing. The contract re-checks the same rules on-chain;
 * this is defence in depth at the signing edge.
 */
export function agentSigner(
  address: string,
  agent: Keypair,
  expected: xdr.InvokeContractArgs,
): ClientStellarSigner {
  return {
    address,
    signAuthEntry: async (preimage) => {
      const bytes = Buffer.from(preimage, "base64");
      assertAuthorizes(bytes, address, expected);
      const signature = agent.sign(hash(bytes));
      return {
        signedAuthEntry: Buffer.from(signature).toString("base64"),
        signerAddress: agent.publicKey(),
      };
    },
  };
}

/** The contract call that `tx` was built to make. */
export function callOf(tx: AssembledTransaction<unknown>): xdr.InvokeContractArgs {
  const operation = tx.built?.operations[0];
  if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("Not a contract call");
  }
  return operation.func.invokeContract;
}

export function transferCall({ token, from, to, amount }: Transfer): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(token).toScAddress(),
    functionName: "transfer",
    args: [
      nativeToScVal(from, { type: "address" }),
      nativeToScVal(to, { type: "address" }),
      nativeToScVal(amount, { type: "i128" }),
    ],
  });
}

function assertAuthorizes(bytes: Uint8Array, address: string, expected: xdr.InvokeContractArgs): void {
  let preimage: xdr.HashIdPreimage;
  try {
    preimage = xdr.HashIdPreimage.fromXdr(bytes);
  } catch {
    throw new Error("Refusing to sign: not a Soroban authorization preimage.");
  }
  const auth =
    preimage.type === "envelopeTypeSorobanAuthorization" ? preimage.sorobanAuthorization
    : preimage.type === "envelopeTypeSorobanAuthorizationWithAddress" ? preimage.sorobanAuthorizationWithAddress
    : undefined;
  const call = auth?.invocation.function;
  if (
    !auth ||
    // With-address variant: the named authorizer must be this account.
    ("address" in auth && Address.fromScAddress(auth.address).toString() !== address) ||
    !Buffer.from(auth.networkId.toXdr()).equals(hash(Buffer.from(PASSPHRASE))) ||
    auth.invocation.subInvocations.length > 0 ||
    call?.type !== "sorobanAuthorizedFunctionTypeContractFn" ||
    call.contractFn.toXdr("base64") !== expected.toXdr("base64")
  ) {
    throw new Error("Refusing to sign: the authorization is not for the requested call.");
  }
}
