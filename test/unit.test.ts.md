import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, hash } from "@stellar/stellar-sdk";
import { denialCode } from "../src/denial.ts";
import { fromUnits, toUnits } from "../src/network.ts";
import { agentSigner } from "../src/signer.ts";

test("amounts convert to 7-decimal units and back", () => {
  for (const [text, units] of [["1", 10_000_000n], ["0.5", 5_000_000n], ["12.0000001", 120_000_001n], ["0", 0n]] as const) {
    assert.equal(toUnits(text), units);
    assert.equal(fromUnits(units), text);
  }
});

test("malformed amounts are rejected", () => {
  for (const text of ["", "-1", "1.", ".5", "1e3", "1.00000001", "1,5"]) {
    assert.throws(() => toUnits(text), /Invalid amount/, text);
  }
});

test("the signer speaks for the account but signs with the agent key", async () => {
  const agent = Keypair.random();
  const account = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const signer = agentSigner(account, agent);
  const preimage = Buffer.from("preimage");

  assert.equal(signer.address, account);
  const { signedAuthEntry, signerAddress } = await signer.signAuthEntry(preimage.toString("base64"));
  assert.equal(signerAddress, agent.publicKey());
  assert.ok(agent.verify(hash(preimage), Buffer.from(signedAuthEntry, "base64")));
});

test("a simulation without diagnostics yields no denial", () => {
  assert.equal(denialCode(undefined, "C..."), undefined);
});
