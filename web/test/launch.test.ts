// The page's launch-cap checks: what an "Add money" would do to a capped vault.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Address, getAddress } from "viem";
import { type LaunchView, dollars, launchDepositProblem, toDollars } from "../src/lib/vault.ts";

const USDC = getAddress("0x00000000000000000000000000000000000000a1");
const DAI = getAddress("0x00000000000000000000000000000000000000a2");
const WETH = getAddress("0x00000000000000000000000000000000000000a3");
const symbols: Record<Address, string> = { [USDC]: "USDC", [DAI]: "DAI", [WETH]: "WETH" };
const capped = (heldDollars: bigint): LaunchView => ({ cap: 500n * 10n ** 18n, tokens: [USDC, DAI], held: heldDollars * 10n ** 18n });

describe("launch cap on the page", () => {
  it("shows dollars plainly", () => {
    assert.equal(dollars(500n * 10n ** 18n), "$500");
    assert.equal(dollars(49_950n * 10n ** 16n), "$499.50");
    assert.equal(dollars(toDollars(1_250_000n, 6)), "$1.25");
    assert.equal(dollars(6_000n * 10n ** 18n), "$6,000");
    assert.equal(dollars(1_234_567n * 10n ** 18n + 5n * 10n ** 16n), "$1,234,567.05");
  });
  it("lets a deposit through up to the cap, in any launch stablecoin", () => {
    assert.equal(launchDepositProblem(capped(0n), USDC, 500_000_000n, 6, symbols), undefined);
    assert.equal(launchDepositProblem(capped(300n), DAI, 200n * 10n ** 18n, 18, symbols), undefined);
    assert.equal(launchDepositProblem(undefined, WETH, 10n ** 30n, 18, symbols), undefined);
  });
  it("stops a deposit that would go over, and says how much fits", () => {
    const m = launchDepositProblem(capped(450n), USDC, 100_000_000n, 6, symbols);
    assert.match(m ?? "", /put \$550 in the vault, over its \$500 launch cap/);
    assert.match(m ?? "", /add up to \$50/);
  });
  it("stops a token the cap doesn't count, naming the ones it does", () => {
    const m = launchDepositProblem(capped(0n), WETH, 1n, 18, symbols);
    assert.match(m ?? "", /only use USDC, DAI/);
  });
});
