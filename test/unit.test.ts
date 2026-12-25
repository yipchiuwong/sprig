import assert from "node:assert/strict";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Address, Keypair, Networks, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { denialCode } from "../src/denial.ts";
import { writePrivate } from "../src/keys.ts";
import { fromUnits, toPositiveUnits, toUnits } from "../src/network.ts";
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

test("zero and overflowing amounts are rejected where a positive amount is required", () => {
  assert.throws(() => toPositiveUnits("0"), /more than zero/);
  assert.throws(() => toPositiveUnits("0.0000000"), /more than zero/);
  assert.throws(() => toUnits("9".repeat(45)), /too large/);
  assert.equal(toPositiveUnits("0.0000001"), 1n);
});

const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TOKEN = "CDMLFMKMMD7MWZP3FKUBZPVHTUEDLSX4BYGYKH4GCESXYHS3IHQ4EIG4";
const OTHER_CONTRACT = "CDQCWYBATV25JB4PCGGPDJTMJDAC4JV7C4EEUXFROYKRXXSFPMRGHDDS";

/** Builds a base64 Soroban authorization preimage for one contract call. */
function preimage(
  contract: string,
  fn: string,
  args: xdr.ScVal[],
  passphrase: string = Networks.TESTNET,
): string {
  return xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(passphrase)),
      nonce: xdr.Int64.fromString("42"),
      signatureExpirationLedger: 100,
      invocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(contract).toScAddress(),
            functionName: fn,
            args,
          }),
        ),
        subInvocations: [],
      }),
    }),
  ).toXdr("base64");
}

const addr = (value: string) => nativeToScVal(value, { type: "address" });
const i128 = (value: bigint) => nativeToScVal(value, { type: "i128" });

test("the signer speaks for the account but signs with the agent key", async () => {
  const agent = Keypair.random();
  const signer = agentSigner(ACCOUNT, agent, { kind: "pay", token: TOKEN });
  const payload = preimage(TOKEN, "transfer", [addr(ACCOUNT), addr(TOKEN), i128(5n)]);

  assert.equal(signer.address, ACCOUNT);
  const { signedAuthEntry, signerAddress } = await signer.signAuthEntry(payload);
  assert.equal(signerAddress, agent.publicKey());
  assert.ok(agent.verify(hash(Buffer.from(payload, "base64")), Buffer.from(signedAuthEntry, "base64")));
});

test("pay scope refuses delegate(self, attacker) and prune on the account", async () => {
  const agent = Keypair.random();
  const attacker = Keypair.random();
  const paySigner = agentSigner(ACCOUNT, agent, { kind: "pay", token: TOKEN });
  const cases: [string, RegExp][] = [
    [
      preimage(ACCOUNT, "delegate", [
        nativeToScVal(agent.rawPublicKey(), { type: "bytes" }),
        nativeToScVal(attacker.rawPublicKey(), { type: "bytes" }),
      ]),
      /not a treasury token transfer/,
    ],
    [
      preimage(ACCOUNT, "prune", [
        nativeToScVal(agent.rawPublicKey(), { type: "bytes" }),
        nativeToScVal(attacker.rawPublicKey(), { type: "bytes" }),
      ]),
      /not a treasury token transfer/,
    ],
  ];
  for (const [payload, reason] of cases) {
    await assert.rejects(paySigner.signAuthEntry(payload), reason);
  }
});

test("pay scope refuses non-token transfers, non-address args[0], wrong arity, and approve", async () => {
  const agent = Keypair.random();
  const paySigner = agentSigner(ACCOUNT, agent, { kind: "pay", token: TOKEN });
  const cases: [string, RegExp][] = [
    // Not a preimage at all.
    [Buffer.from("preimage").toString("base64"), /not a Soroban authorization/],
    // Right call, wrong network.
    [
      preimage(TOKEN, "transfer", [addr(ACCOUNT), addr(TOKEN), i128(5n)], Networks.PUBLIC),
      /wrong network/,
    ],
    // Transfer on a contract other than the treasury token.
    [
      preimage(OTHER_CONTRACT, "transfer", [addr(ACCOUNT), addr(TOKEN), i128(5n)]),
      /not a treasury token transfer/,
    ],
    // Transfer with scvString instead of scvAddress for args[0].
    [
      preimage(TOKEN, "transfer", [
        nativeToScVal(ACCOUNT, { type: "string" }),
        addr(TOKEN),
        i128(5n),
      ]),
      /first argument must be an address/,
    ],
    // Transfer with wrong argument count.
    [preimage(TOKEN, "transfer", [addr(ACCOUNT), addr(TOKEN)]), /must have 3 arguments/],
    [
      preimage(TOKEN, "transfer", [addr(ACCOUNT), addr(TOKEN), i128(5n), i128(1n)]),
      /must have 3 arguments/,
    ],
    // Transfer spending from someone else.
    [preimage(TOKEN, "transfer", [addr(TOKEN), addr(ACCOUNT), i128(5n)]), /does not spend from/],
    // Token approve: the classic blind-signing trap.
    [preimage(TOKEN, "approve", [addr(ACCOUNT), addr(TOKEN), i128(5n)]), /not a treasury token transfer/],
  ];
  for (const [payload, reason] of cases) {
    await assert.rejects(paySigner.signAuthEntry(payload), reason);
  }
});

test("account scope allows delegate/prune for this agent and refuses transfer or wrong args", async () => {
  const agent = Keypair.random();
  const other = Keypair.random();
  const accountSigner = agentSigner(ACCOUNT, agent, { kind: "account" });
  const cases: [string, RegExp][] = [
    // Token transfer must be refused in account scope.
    [
      preimage(TOKEN, "transfer", [addr(ACCOUNT), addr(TOKEN), i128(5n)]),
      /not a Sprig account management action/,
    ],
    // Transfer targeting the account itself is also refused.
    [
      preimage(ACCOUNT, "transfer", [addr(ACCOUNT), addr(TOKEN), i128(5n)]),
      /not a Sprig account management action/,
    ],
    // Delegation naming another agent first.
    [
      preimage(ACCOUNT, "delegate", [nativeToScVal(other.rawPublicKey(), { type: "bytes" })]),
      /does not name this agent/,
    ],
    // Management call with non-scvBytes first argument.
    [
      preimage(ACCOUNT, "delegate", [nativeToScVal(agent.publicKey(), { type: "string" })]),
      /first argument must be raw key bytes/,
    ],
    // Management call on some other contract.
    [
      preimage(TOKEN, "prune", [nativeToScVal(agent.rawPublicKey(), { type: "bytes" })]),
      /not a Sprig account management action/,
    ],
  ];
  for (const [payload, reason] of cases) {
    await assert.rejects(accountSigner.signAuthEntry(payload), reason);
  }
  // …while delegate/prune naming this agent on its own account are signed.
  for (const fn of ["delegate", "prune"]) {
    const payload = preimage(ACCOUNT, fn, [
      nativeToScVal(agent.rawPublicKey(), { type: "bytes" }),
    ]);
    const { signerAddress } = await accountSigner.signAuthEntry(payload);
    assert.equal(signerAddress, agent.publicKey());
  }
});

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
