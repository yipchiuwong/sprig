import { Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { AssembledTransaction } from "@stellar/stellar-sdk/contract";
import { PASSPHRASE, RPC_URL, txOptions } from "./network.ts";

export interface Transfer {
  token: string;
  from: string;
  to: string;
  amount: bigint;
}

/**
 * Builds and simulates a token transfer. Without a `source` account to submit
 * it, the result is only good for inspecting the simulation.
 */
export function buildTransfer({ token, from, to, amount }: Transfer, source?: Keypair) {
  return AssembledTransaction.build<void>({
    ...(source ? txOptions(source) : { rpcUrl: RPC_URL, networkPassphrase: PASSPHRASE }),
    contractId: token,
    method: "transfer",
    args: [
      nativeToScVal(from, { type: "address" }),
      nativeToScVal(to, { type: "address" }),
      nativeToScVal(amount, { type: "i128" }),
    ],
    parseResultXdr: () => undefined,
  });
}
