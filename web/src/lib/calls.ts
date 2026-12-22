// Contracts the page knows by name, so an owner can let agents call them with one button.

import { type Address, type Hex, getAddress } from "viem";

/** A contract function agents may call through the vault's execute, named for the owner. */
export interface KnownCall {
  name: string;
  /** One line on what allowing it lets an agent do. */
  what: string;
  target: Address;
  selector: Hex;
  /** Which argument (from 1) names who gets the money back if the call fails later. Vaults
   *  from factory VERSION 4 can check that it is the vault or the owner's wallet. */
  refundArgument?: number;
}

/**
 * AssetClaw's bridge. Both SilentSwap routes (Standard and Privacy) start with a deposit into
 * Relay's depository, depositErc20(address depositor, address token, uint256 amount, bytes32 id),
 * at the same address on Arbitrum One and Robinhood Chain. Read from AssetClaw's own bridge
 * builds on Dec 17, 2026. The vault approves exactly the amount for the one call and resets it.
 */
export const ASSETCLAW_BRIDGE: KnownCall = {
  name: "AssetClaw bridge (SilentSwap)",
  what: "Agents can bridge the vault's stablecoins with AssetClaw, inside their limits.",
  target: getAddress("0x4cd00e387622c35bddb9b4c962c136462338bc31"),
  selector: "0xe8017952",
  // depositErc20's first argument, the depositor, is who Relay refunds.
  refundArgument: 1,
};

