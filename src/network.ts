import { Asset, Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { basicNodeSigner, type ClientOptions } from "@stellar/stellar-sdk/contract";

/** Sprig is unaudited, so the tooling is deliberately limited to testnet. */
export const NETWORK = "stellar:testnet";
export const PASSPHRASE = Networks.TESTNET;
export const RPC_URL = process.env.SPRIG_RPC_URL ?? "https://soroban-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";
const EXPLORER_URL = "https://stellar.expert/explorer/testnet";

/** Contract address of native XLM, the default treasury token. */
export const XLM = Asset.native().contractId(PASSPHRASE);

/** Stellar assets, XLM and USDC included, have 7 decimals. */
const DECIMALS = 7;

export const server = new rpc.Server(RPC_URL);

/** Options for building transactions paid for and submitted by `source`. */
export function txOptions(source: Keypair): Omit<ClientOptions, "contractId"> {
  return {
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    publicKey: source.publicKey(),
    ...basicNodeSigner(source, PASSPHRASE),
  };
}

/** Creates an account holding 10,000 test XLM. */
export async function createFundedAccount(): Promise<Keypair> {
  const keypair = Keypair.random();
  const response = await fetch(`${FRIENDBOT_URL}/?addr=${keypair.publicKey()}`);
  if (!response.ok) {
    throw new Error(`Friendbot could not fund an account (HTTP ${response.status}). Try again shortly.`);
  }
  return keypair;
}

/** "1.5" -> 15000000n */
/** Largest amount the contract's i128 fields can hold. */
const MAX_UNITS = 2n ** 127n - 1n;

export function toUnits(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(amount);
  if (!match) throw new Error(`Invalid amount "${amount}": use a positive number with up to 7 decimals.`);
  const units = BigInt(match[1]! + (match[2] ?? "").padEnd(DECIMALS, "0"));
  if (units > MAX_UNITS) throw new Error(`Invalid amount "${amount}": too large.`);
  return units;
}

/** Like {@link toUnits}, but rejects zero: limits, caps and payments must be positive. */
export function toPositiveUnits(amount: string, what = "amount"): bigint {
  const units = toUnits(amount);
  if (units <= 0n) throw new Error(`Invalid ${what} "${amount}": must be more than zero.`);
  return units;
}

/** 15000000n -> "1.5" */
export function fromUnits(units: bigint): string {
  const digits = units.toString().padStart(DECIMALS + 1, "0");
  const fraction = digits.slice(-DECIMALS).replace(/0+$/, "");
  return digits.slice(0, -DECIMALS) + (fraction && `.${fraction}`);
}

export const txUrl = (hash: string) => `${EXPLORER_URL}/tx/${hash}`;
export const contractUrl = (id: string) => `${EXPLORER_URL}/contract/${id}`;
