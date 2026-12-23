import { humanizeEvents } from "@stellar/stellar-sdk";
import type { Api } from "@stellar/stellar-sdk/rpc";

/**
 * Finds the error code with which the account contract `address` refused to
 * authorize a simulated call.
 *
 * The network reports every refusal as a generic "Error(Auth, InvalidAction)".
 * The contract's own code only appears in the simulation's diagnostic events.
 */
export function denialCode(
  simulation: Api.SimulateTransactionResponse | undefined,
  address: string,
): number | undefined {
  for (const { topics, data } of humanizeEvents(simulation?.events ?? [])) {
    if (topics[0] !== "error" || !Array.isArray(data)) continue;
    const [message, account, error] = data;
    if (message === "failed account authentication with error" && account === address) {
      return error?.type === "contract" ? error.code : undefined;
    }
  }
  return undefined;
}

/** Thrown when the account contract refuses an agent's payment or request. */
export class DeniedError extends Error {
  readonly code: number;

  constructor(code: number, reason: string) {
    super(`Denied by the Sprig account: ${reason}`);
    this.name = "DeniedError";
    this.code = code;
  }
}
