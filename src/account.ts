import { readFile } from "node:fs/promises";
import { Keypair, Operation, StrKey, TransactionBuilder, hash } from "@stellar/stellar-sdk";
import { AssembledTransaction, Client, type Result } from "@stellar/stellar-sdk/contract";
import { DeniedError, denialCode } from "./denial.ts";
import { PASSPHRASE, XLM, server, txOptions } from "./network.ts";
import { agentSigner, callOf } from "./signer.ts";

const WASM_PATH = new URL("../wasm/sprig_account.wasm", import.meta.url);

/** What a key may do. Amounts are in the token's smallest unit. */
export interface Terms {
  /** Most the key and its descendants may spend per period. */
  limit: bigint;
  /** Most a single payment may be. */
  maxPayment: bigint;
  /** Seconds until the key stops working. */
  lifetime: number;
  /** Budget window in seconds. Omit for a limit that never resets. */
  period?: number;
  /** Addresses the key may pay. Omit to add no restriction at this level. */
  payees?: string[];
}

export interface Budget {
  /** Public key (G...) of the parent, or undefined if granted by the owner. */
  parent?: string;
  depth: number;
  limit: bigint;
  maxPayment: bigint;
  period: number;
  expiresAt: Date;
  payees: string[];
  /** Spent as of the last payment. `available` accounts for window resets. */
  spent: bigint;
  revoked: boolean;
}

interface ContractTerms {
  limit: bigint;
  max_payment: bigint;
  period: bigint;
  expires_at: bigint;
  payees: string[];
}

interface ContractBudget {
  parent: Uint8Array | undefined;
  depth: number;
  terms: ContractTerms;
  spent: bigint;
  window_start: bigint;
  revoked: boolean;
}

type Call<Args, T> = (args: Args) => Promise<AssembledTransaction<T>>;

interface Methods {
  grant: Call<{ key: Uint8Array; terms: ContractTerms }, Result<void>>;
  delegate: Call<{ parent: Uint8Array; child: Uint8Array; terms: ContractTerms }, Result<void>>;
  revoke: Call<{ key: Uint8Array }, Result<void>>;
  prune: Call<{ ancestor: Uint8Array; target: Uint8Array }, Result<void>>;
  withdraw: Call<{ to: string; amount: bigint }, void>;
  token: () => Promise<AssembledTransaction<string>>;
  budget: Call<{ key: Uint8Array }, Result<ContractBudget>>;
  available: Call<{ key: Uint8Array }, Result<bigint>>;
  keep_alive: Call<{ key: Uint8Array }, Result<void>>;
}

/**
 * Client for a deployed Sprig account.
 *
 * Agent keys hold no XLM, so `sponsor` submits every transaction and pays its
 * network fee. Being the sponsor grants no control over the treasury. Owner
 * calls only work when the sponsor is the owner.
 *
 * Methods that change state resolve to the transaction hash.
 */
export class SprigAccount {
  readonly address: string;
  /** Contract address of the only token the keys can spend. */
  readonly token: string;
  readonly #client: Client & Methods;

  private constructor(address: string, token: string, client: Client & Methods) {
    this.address = address;
    this.token = token;
    this.#client = client;
  }

  static async open(address: string, sponsor: Keypair): Promise<SprigAccount> {
    const client = await Client.fromWasm<Methods>(await readFile(WASM_PATH), {
      ...txOptions(sponsor),
      contractId: address,
    });
    const { result: token } = await client.token();
    return new SprigAccount(address, token, client);
  }

  /** Deploys a new account owned by `owner`, whose keys can spend `token`. */
  static async deploy(owner: Keypair, token = XLM): Promise<{ account: SprigAccount; hash: string }> {
    const wasm = await readFile(WASM_PATH);
    await uploadWasm(wasm, owner);
    const tx = await Client.deploy(
      { owner: owner.publicKey(), token },
      { ...txOptions(owner), wasmHash: hash(wasm) },
    );
    const sent = await tx.signAndSend();
    const { contractId } = sent.result.options;
    return { account: await SprigAccount.open(contractId, owner), hash: hashOf(sent) };
  }

  /** Owner: gives `key` a top-level budget. */
  async grant(key: string, terms: Terms): Promise<string> {
    return submit(await this.#client.grant({ key: rawKey(key), terms: encodeTerms(terms) }));
  }

  /** Agent: gives `child` a budget underneath `parent`'s own. */
  async delegate(parent: Keypair, child: string, terms: Terms): Promise<string> {
    const args = { parent: parent.rawPublicKey(), child: rawKey(child), terms: encodeTerms(terms) };
    return this.#submitAs(parent, await this.#client.delegate(args));
  }

  /** Owner: disables `key` and everything below it. */
  async revoke(key: string): Promise<string> {
    return submit(await this.#client.revoke({ key: rawKey(key) }));
  }

  /** Agent: disables `target`, which must be below `ancestor`, and its subtree. */
  async prune(ancestor: Keypair, target: string): Promise<string> {
    const args = { ancestor: ancestor.rawPublicKey(), target: rawKey(target) };
    return this.#submitAs(ancestor, await this.#client.prune(args));
  }

  /** Owner: moves funds out of the treasury. */
  async withdraw(to: string, amount: bigint): Promise<string> {
    return submit(await this.#client.withdraw({ to, amount }));
  }

  async budget(key: string): Promise<Budget> {
    const { result } = await this.#client.budget({ key: rawKey(key) });
    const { parent, depth, terms, spent, revoked } = result.unwrap();
    return {
      ...(parent && { parent: StrKey.encodeEd25519PublicKey(parent) }),
      depth,
      limit: terms.limit,
      maxPayment: terms.max_payment,
      period: Number(terms.period),
      expiresAt: new Date(Number(terms.expires_at) * 1000),
      payees: terms.payees,
      spent,
      revoked,
    };
  }

  /** What `key` could spend right now, given every budget above it. */
  async available(key: string): Promise<bigint> {
    const { result } = await this.#client.available({ key: rawKey(key) });
    return result.unwrap();
  }

  /**
   * Anyone: extend the storage lifetime of the account and `key`'s ancestry,
   * so long-lived budgets are not archived. Payments never do this
   * themselves (the rent charge could break a facilitator's fee cap).
   */
  async keepAlive(key: string): Promise<string> {
    const tx = await this.#client.keep_alive({ key: rawKey(key) });
    tx.result.unwrap();
    // Extending storage writes no data, so the SDK takes it for a read
    // unless forced; without this the transaction is never sent.
    return submit(tx, true);
  }

  /** Turns a refusal found in `simulation` into an error stating the reason. */
  denial(simulation: AssembledTransaction<unknown>["simulation"]): DeniedError | undefined {
    const code = denialCode(simulation, this.address);
    if (code === undefined) return undefined;
    const known = this.#client.spec.errorCases().find((error) => error.value === code);
    return new DeniedError(code, known?.doc.toString() || `error ${code}`);
  }

  /** Submits a call that the account itself must authorize, signed by `agent`. */
  async #submitAs<T>(agent: Keypair, tx: AssembledTransaction<Result<T>>): Promise<string> {
    tx.result.unwrap(); // Surface contract errors before asking for a signature.
    await tx.signAuthEntries(agentSigner(this.address, agent, callOf(tx)));
    // Simulate again so the resources include signature and policy checks.
    await tx.simulate();
    const denial = this.denial(tx.simulation);
    if (denial) throw denial;
    return submit(tx);
  }
}

async function submit(tx: AssembledTransaction<unknown>, force = false): Promise<string> {
  const sent = await tx.signAndSend({ force });
  if (sent.getTransactionResponse?.status !== "SUCCESS") {
    throw new Error(`Transaction ${hashOf(sent)} failed`);
  }
  return hashOf(sent);
}

function hashOf(sent: { sendTransactionResponse?: { hash: string } }): string {
  const hash = sent.sendTransactionResponse?.hash;
  if (!hash) throw new Error("Transaction was sent but no hash came back");
  return hash;
}

/** Uploads the contract code. Harmless if it is already on the network. */
async function uploadWasm(wasm: Uint8Array, source: Keypair): Promise<void> {
  const tx = new TransactionBuilder(await server.getAccount(source.publicKey()), {
    fee: "1000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.uploadContractWasm({ wasm }))
    .setTimeout(60)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  const { hash: txHash } = await server.sendTransaction(prepared);
  const { status } = await server.pollTransaction(txHash, { attempts: 30 });
  if (status !== "SUCCESS") throw new Error(`Uploading the contract failed (${status}, ${txHash})`);
}

function rawKey(publicKey: string): Uint8Array {
  return StrKey.decodeEd25519PublicKey(publicKey);
}

function encodeTerms({ limit, maxPayment, lifetime, period = 0, payees = [] }: Terms): ContractTerms {
  // Fail here with a readable message instead of paying a fee for the
  // contract to reject the same terms with InvalidTerms.
  if (limit <= 0n) throw new Error("Budget limit must be more than zero.");
  if (maxPayment <= 0n) throw new Error("Per-payment cap must be more than zero.");
  if (!Number.isSafeInteger(lifetime) || lifetime < 1) {
    throw new Error("Budget lifetime must be at least 1 second.");
  }
  if (!Number.isSafeInteger(period) || period < 0) {
    throw new Error("Budget period must be zero (never resets) or a positive number of seconds.");
  }
  if (payees.length > 10) throw new Error("At most 10 payees per budget.");
  for (const payee of payees) {
    if (!StrKey.isValidEd25519PublicKey(payee) && !StrKey.isValidContract(payee)) {
      throw new Error(`Invalid payee address "${payee}".`);
    }
  }
  return {
    limit,
    max_payment: maxPayment,
    period: BigInt(period),
    expires_at: BigInt(Math.floor(Date.now() / 1000) + lifetime),
    payees,
  };
}
