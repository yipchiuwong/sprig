import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Keypair, Networks, hash, xdr } from "@stellar/stellar-sdk";
import { denialCode } from "../src/denial.ts";
import { writePrivate } from "../src/keys.ts";
import { XLM, fromUnits, toPositiveUnits, toUnits } from "../src/network.ts";
import { agentSigner, transferCall } from "../src/signer.ts";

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

test("zero and overflowing amounts are rejected where a positive amount is required", () => {
  assert.throws(() => toPositiveUnits("0"), /more than zero/);
  assert.throws(() => toPositiveUnits("0.0000000"), /more than zero/);
  assert.throws(() => toUnits("9".repeat(45)), /too large/);
  assert.equal(toPositiveUnits("0.0000001"), 1n);
});

const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

test("the signer speaks for the account but signs with the agent key", async () => {
  const agent = Keypair.random();
  const transfer = { token: XLM, from: ACCOUNT, to: agent.publicKey(), amount: 5n };
  const signer = agentSigner(ACCOUNT, agent, transferCall(transfer));
  const payload = authPreimage(transferCall(transfer));

  assert.equal(signer.address, ACCOUNT);
  const { signedAuthEntry, signerAddress } = await signer.signAuthEntry(payload.toString("base64"));
  assert.equal(signerAddress, agent.publicKey());
  assert.ok(agent.verify(hash(payload), Buffer.from(signedAuthEntry, "base64")));
});

test("the signer refuses anything but the exact call it was asked for", async () => {
  const agent = Keypair.random();
  const transfer = { token: XLM, from: ACCOUNT, to: agent.publicKey(), amount: 5n };
  const expected = transferCall(transfer);
  const signer = agentSigner(ACCOUNT, agent, expected);
  const delegate = new xdr.InvokeContractArgs({
    contractAddress: expected.contractAddress, functionName: "delegate", args: expected.args,
  });
  const approve = new xdr.InvokeContractArgs({
    contractAddress: expected.contractAddress, functionName: "approve", args: expected.args,
  });
  for (const [name, payload] of [
    ["another amount", authPreimage(transferCall({ ...transfer, amount: 6n }))],
    ["another payee", authPreimage(transferCall({ ...transfer, to: Keypair.random().publicKey() }))],
    ["another function", authPreimage(delegate)],
    ["an approve", authPreimage(approve)],
    ["another network", authPreimage(expected, Networks.PUBLIC)],
    ["an extra nested call", authPreimage(expected, Networks.TESTNET, [delegate])],
    ["not a preimage at all", Buffer.from("preimage")],
  ] as const) {
    await assert.rejects(
      async () => signer.signAuthEntry(payload.toString("base64")),
      /Refusing to sign|not|Invalid|unexpected/i,
      name,
    );
  }
});

function authPreimage(
  call: xdr.InvokeContractArgs,
  network: string = Networks.TESTNET,
  nested: xdr.InvokeContractArgs[] = [],
) {
  const invocation = (args: xdr.InvokeContractArgs, subInvocations: xdr.SorobanAuthorizedInvocation[] = []) =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args),
      subInvocations,
    });
  const auth = new xdr.HashIdPreimageSorobanAuthorization({
    networkId: hash(Buffer.from(network)),
    nonce: 1n,
    signatureExpirationLedger: 1,
    invocation: invocation(call, nested.map((args) => invocation(args))),
  });
  return Buffer.from(xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(auth).toXdr());
}

test("writePrivate tightens permissions even on a pre-existing loose file", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sprig-keys-"));
  const file = path.join(dir, "key.json");
  await writeFile(file, "{}", { mode: 0o644 });
  await writePrivate(file, { secret: "x" });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test("a simulation without diagnostics yields no denial", () => {
  assert.equal(denialCode(undefined, "C..."), undefined);
});
