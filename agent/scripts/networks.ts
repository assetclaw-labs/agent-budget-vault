// The test networks the deploy workflows may use. Each run checks that its RPC really is the
// chain named here and stops otherwise, so a workflow can't deploy anywhere else by mistake.

import type { Chain } from "viem";
import { arbitrumSepolia, bscTestnet } from "viem/chains";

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
    faucetHint: "BNB Chain's faucet gives free tBNB (see the README), then run again.",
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
