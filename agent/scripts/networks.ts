// The test networks the deploy workflows may use. Each run checks that its RPC really is the
// chain named here and stops otherwise, so a workflow can't deploy anywhere else by mistake.

import type { Chain } from "viem";
import { arbitrumSepolia, bscTestnet, robinhoodTestnet } from "viem/chains";

export interface TestNetwork {
  chain: Chain;
  name: string;
  rpcUrl: string;
  explorer: string;
  coin: string;
  /** The repo secret that holds the test wallet's key. */
  secret: string;
  /** Least the wallet must hold before anything runs, and before the deploy itself. */
  minToStart: string;
  minToDeploy: string;
  /** Gas a full run uses (measured on a local chain), for networks where the gas price is the
   *  whole cost. When set, the least balance is this gas at today's gas price plus 30%, and the
   *  fixed amounts above are not used. */
  runGas?: bigint;
  faucetHint: string;
}

export const NETWORKS: Record<string, TestNetwork> = {
  "arbitrum-sepolia": {
    chain: arbitrumSepolia,
    name: "Arbitrum Sepolia",
    rpcUrl: "https://sepolia-rollup.arbitrum.io/rpc",
    explorer: "https://sepolia.arbiscan.io",
    coin: "Arbitrum Sepolia ETH",
    secret: "SEPOLIA_DEPLOYER_KEY",
    minToStart: "0.01",
    minToDeploy: "0.005",
    faucetHint: "Get some from a faucet and run again.",
  },
  "bsc-testnet": {
    chain: bscTestnet,
    name: "BNB Smart Chain testnet",
    rpcUrl: "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
    explorer: "https://testnet.bscscan.com",
    coin: "tBNB",
    secret: "BSC_TESTNET_DEPLOYER_KEY",
    minToStart: "0.03",
    minToDeploy: "0.02",
    // A full run used 31.2M gas on a local chain: verifier stack 10.3M, factory and demo vault
    // 7.4M, key blob 13.3M, owner action 1.3M.
    runGas: 32_000_000n,
    faucetHint: "BNB Chain's faucet gives free tBNB (see the README), then run again.",
  },
  "robinhood-testnet": {
    chain: robinhoodTestnet,
    name: "Robinhood Chain testnet",
    rpcUrl: "https://rpc.testnet.chain.robinhood.com",
    explorer: "https://explorer.testnet.chain.robinhood.com",
    coin: "Robinhood Chain testnet ETH",
    // Same test-only wallet as Arbitrum Sepolia; it needs its own free ETH on this chain.
    secret: "SEPOLIA_DEPLOYER_KEY",
    minToStart: "0.01",
    minToDeploy: "0.005",
    // Same contracts as the BNB testnet run, so the same measured gas.
    runGas: 32_000_000n,
    faucetHint: "Robinhood Chain's faucet gives free test ETH (see the README), then run again.",
  },
};

export function networkFromEnv(): TestNetwork {
  const id = process.env.NETWORK?.trim() || "arbitrum-sepolia";
  const n = NETWORKS[id];
  if (!n) {
    console.error(`::error::Unknown NETWORK "${id}". Use one of: ${Object.keys(NETWORKS).join(", ")}.`);
    process.exit(1);
  }
  return n;
}

/** The least the wallet must hold: runGas at the RPC's gas price plus 30% where runGas is set,
 *  otherwise the network's fixed amount. */
export async function leastBalance(
  net: TestNetwork,
  fixed: string,
  gasPrice: () => Promise<bigint>,
  parseEther: (v: string) => bigint,
): Promise<{ wei: bigint; why: string }> {
  if (!net.runGas) return { wei: parseEther(fixed), why: "" };
  const price = await gasPrice();
  const wei = (net.runGas * price * 13n) / 10n;
  return { wei, why: ` (about ${net.runGas / 1_000_000n}M gas at today's gas price of ${Number(price) / 1e9} gwei, plus 30%)` };
}
