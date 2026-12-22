// The contracts the page offers by name, and how it describes changes to them.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, getAddress, toFunctionSelector } from "viem";
import { vaultAbi } from "../../agent/src/abi.ts";
import { ASSETCLAW_BRIDGE } from "../src/lib/calls.ts";
import { describeAction, knownCall } from "../src/lib/vault.ts";

const allow = (on: boolean, target = ASSETCLAW_BRIDGE.target, selector = ASSETCLAW_BRIDGE.selector) =>
  encodeFunctionData({ abi: vaultAbi, functionName: "setCallAllowed", args: [target, selector, on] });

describe("known contracts", () => {
  it("points the bridge at Relay's depositErc20, the call SilentSwap's deposit makes", () => {
    assert.equal(ASSETCLAW_BRIDGE.selector, toFunctionSelector("depositErc20(address,address,uint256,bytes32)"));
    assert.equal(ASSETCLAW_BRIDGE.target, getAddress("0x4cd00e387622c35bddb9b4c962c136462338bc31"));
  });
  it("finds a known call whatever the letter case", () => {
    assert.equal(knownCall([ASSETCLAW_BRIDGE], ASSETCLAW_BRIDGE.target.toLowerCase(), "0xE8017952"), ASSETCLAW_BRIDGE);
    assert.equal(knownCall([ASSETCLAW_BRIDGE], ASSETCLAW_BRIDGE.target, "0x095ea7b3"), undefined);
    assert.equal(knownCall(undefined, ASSETCLAW_BRIDGE.target, ASSETCLAW_BRIDGE.selector), undefined);
  });
  it("names the bridge in the list of changes waiting", () => {
    assert.equal(describeAction(allow(true), {}, [ASSETCLAW_BRIDGE]), "Let agents use AssetClaw bridge (SilentSwap)");
    assert.equal(describeAction(allow(false), {}, [ASSETCLAW_BRIDGE]), "Stop agents using AssetClaw bridge (SilentSwap)");
    assert.match(describeAction(allow(true), {}), /^Approve contract 0x4cd0…bc31 function 0xe8017952$/i);
  });
  it("checks the depositor, the first argument, for refunds", () => {
    assert.equal(ASSETCLAW_BRIDGE.refundArgument, 1);
    const fn = vaultAbi.find((x) => x.type === "function" && x.name === "setRefundArgument");
    assert.ok(fn, "the vault ABI has setRefundArgument");
  });
  it("describes turning the refund check on and off", () => {
    const check = (n: number) =>
      encodeFunctionData({
        abi: vaultAbi,
        functionName: "setRefundArgument",
        args: [ASSETCLAW_BRIDGE.target, ASSETCLAW_BRIDGE.selector, n],
      });
    assert.equal(
      describeAction(check(1), {}, [ASSETCLAW_BRIDGE]),
      "Check that AssetClaw bridge (SilentSwap) refunds only the vault or you",
    );
    assert.equal(describeAction(check(0), {}, [ASSETCLAW_BRIDGE]), "Stop checking who AssetClaw bridge (SilentSwap) refunds");
  });
});
