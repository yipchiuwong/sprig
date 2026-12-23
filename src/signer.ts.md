import { Keypair, hash } from "@stellar/stellar-sdk";
import type { ClientStellarSigner } from "@x402/stellar";

/**
 * Signs on behalf of the Sprig account `address` using an agent's key.
 *
 * The result is a standard SEP-43 signer whose address happens to be a contract,
 * so it plugs into the unmodified x402 client.
 */
export function agentSigner(address: string, agent: Keypair): ClientStellarSigner {
  return {
    address,
    signAuthEntry: async (preimage) => {
      const signature = agent.sign(hash(Buffer.from(preimage, "base64")));
      return {
        signedAuthEntry: Buffer.from(signature).toString("base64"),
        signerAddress: agent.publicKey(),
      };
    },
  };
}
