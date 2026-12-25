import type { Keypair } from "@stellar/stellar-sdk";
import { decodePaymentResponseHeader, wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { SimulationFailedError } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import type { SprigAccount } from "./account.ts";
import { NETWORK, RPC_URL } from "./network.ts";
import { agentSigner } from "./signer.ts";
import { type Transfer, buildTransfer } from "./transfer.ts";

type Scheme = ExactStellarScheme;

/** The stock x402 scheme, except that a refused payment says why. */
class SprigScheme extends ExactStellarScheme {
  readonly #account: SprigAccount;
  readonly #agent: Keypair;

  constructor(account: SprigAccount, agent: Keypair) {
    super(agentSigner(account.address, agent, { kind: "pay", token: account.token }), {
      url: RPC_URL,
    });
    this.#account = account;
    this.#agent = agent;
  }

  override async createPaymentPayload(
    ...[version, requirements]: Parameters<Scheme["createPaymentPayload"]>
  ): ReturnType<Scheme["createPaymentPayload"]> {
    try {
      return await super.createPaymentPayload(version, requirements);
    } catch (error) {
      if (!(error instanceof SimulationFailedError)) throw error;
      const { asset: token, payTo: to, amount } = requirements;
      const transfer = { token, from: this.#account.address, to, amount: BigInt(amount) };
      // Explaining must never mask the original failure.
      throw (await this.#explain(transfer).catch(() => undefined)) ?? error;
    }
  }

  /** Repeats the failed simulation, because x402 discards its diagnostics. */
  async #explain(transfer: Transfer) {
    const tx = await buildTransfer(transfer);
    await tx.signAuthEntries(
      agentSigner(this.#account.address, this.#agent, {
        kind: "pay",
        token: this.#account.token,
      }),
    );
    await tx.simulate();
    return this.#account.denial(tx.simulation);
  }
}

/** A `fetch` that pays x402 sellers out of `account`, within `agent`'s budget. */
export function payingFetch(account: SprigAccount, agent: Keypair): typeof fetch {
  return wrapFetchWithPaymentFromConfig(fetch, {
    schemes: [{ network: NETWORK, client: new SprigScheme(account, agent) }],
    // x402 clients only pay in USDC unless told otherwise. How much may be spent
    // is up to the contract.
    spendControls: { allowedAssets: [{ network: NETWORK, asset: account.token }] },
  });
}

/** Hash of the settlement transaction, if the response was paid for. */
export function paymentHash(response: Response): string | undefined {
  const header = response.headers.get("PAYMENT-RESPONSE");
  if (!header) return undefined;
  try {
    return decodePaymentResponseHeader(header).transaction;
  } catch {
    // A malformed header from the seller must not fail a paid response.
    return undefined;
  }
}
