// Revoking an agent also finds the waiting changes that would give it access again (Dec 25 audit).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, getAddress, type Hex } from "viem";
import { vaultAbi } from "../../agent/src/abi.ts";
import { queuedForAgent, type QueuedView } from "../src/lib/vault.ts";

const AGENT = getAddress("0x00000000000000000000000000000000000a6e47");
const OTHER = getAddress("0x00000000000000000000000000000000000a6e48");
const TOKEN = getAddress("0x0000000000000000000000000000000000000ce0");
const q = (action: Hex, n: number): QueuedView => ({ id: `0x${String(n).padStart(64, "0")}` as Hex, nonce: BigInt(n), eta: 0, action, what: "" });

describe("revoking an agent", () => {
  it("picks the waiting extension and limit raise for that agent only", () => {
    const list = [
      q(encodeFunctionData({ abi: vaultAbi, functionName: "setAgent", args: [AGENT, 2_000_000_000n] }), 1),
      q(encodeFunctionData({ abi: vaultAbi, functionName: "setTokenLimit", args: [AGENT, TOKEN, 10n, 20n] }), 2),
      q(encodeFunctionData({ abi: vaultAbi, functionName: "setAgent", args: [OTHER, 2_000_000_000n] }), 3),
      q(encodeFunctionData({ abi: vaultAbi, functionName: "setRecipientAllowed", args: [AGENT, true] }), 4),
      q("0xdeadbeef", 5),
    ];
    assert.deepEqual(queuedForAgent(list, AGENT.toLowerCase()).map((x) => x.nonce), [1n, 2n]);
    assert.deepEqual(queuedForAgent(list, OTHER).map((x) => x.nonce), [3n]);
  });
});
