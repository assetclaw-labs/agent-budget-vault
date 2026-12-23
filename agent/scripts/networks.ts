// The networks the deploy workflows may use. Each run checks that its RPC really is the chain
// named here and stops otherwise, so a workflow can't deploy anywhere else by mistake.
//
// NETWORKS holds the test networks, which every script may use. MAINNETS holds the real ones,
// kept apart: only the deploy scripts can reach them, and only when CONFIRM_MAINNET holds the
// words in MAINNET_CONFIRM. The Agent run and the Volume report never see them.

import type { Address, Chain } from "viem";
import { arbitrum, arbitrumSepolia, bsc, bscTestnet, robinhood, robinhoodTestnet } from "viem/chains";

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
  /** Set on real networks. */
  mainnet?: boolean;
  /** On real networks: the stablecoins the launch cap may count, as checked on Dec 17, 2026. */
  stablecoins?: { symbol: string; address: Address; decimals: number }[];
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

// Real networks. Gas for a full deploy is the same as on the test networks: about 32M.
export const MAINNETS: Record<string, TestNetwork> = {
  "arbitrum-one": {
    chain: arbitrum,
    name: "Arbitrum One",
    rpcUrl: "https://arb1.arbitrum.io/rpc",
    explorer: "https://arbiscan.io",
    coin: "ETH on Arbitrum One",
    secret: "MAINNET_DEPLOYER_KEY",
    minToStart: "0.002",
    minToDeploy: "0.001",
    runGas: 32_000_000n,
    faucetHint: "Send a little ETH on Arbitrum One to the deploy wallet, then run again.",
    mainnet: true,
    stablecoins: [
      // Circle's native USDC, from docs.arbitrum.io.
      { symbol: "USDC", address: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", decimals: 6 },
      // Tether's USDT0, the USDT that Arbitrum One uses now.
      { symbol: "USD\u20ae0", address: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", decimals: 6 },
      // Paxos's USDG on Arbitrum One, from Arbiscan and Aave's USDG listing proposal.
      { symbol: "USDG", address: "0x004B506865409877C9fA29bfb1eBA929984B9bbC", decimals: 6 },
    ],
  },
  robinhood: {
    chain: robinhood,
    name: "Robinhood Chain",
    rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
    explorer: "https://robinhoodchain.blockscout.com",
    coin: "ETH on Robinhood Chain",
    secret: "MAINNET_DEPLOYER_KEY",
    minToStart: "0.002",
    minToDeploy: "0.001",
    runGas: 32_000_000n,
    faucetHint: "Send a little ETH on Robinhood Chain to the deploy wallet, then run again.",
    mainnet: true,
    stablecoins: [
      // Paxos's USDG, from docs.robinhood.com/chain/contracts.
      { symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6 },
    ],
  },
  bsc: {
    chain: bsc,
    name: "BNB Chain",
    rpcUrl: "https://bsc-dataseed.bnbchain.org",
    explorer: "https://bscscan.com",
    coin: "BNB on BNB Chain",
    secret: "MAINNET_DEPLOYER_KEY",
    minToStart: "0.005",
    minToDeploy: "0.003",
    runGas: 32_000_000n,
    faucetHint: "Send a little BNB on BNB Chain to the deploy wallet, then run again.",
    mainnet: true,
    stablecoins: [
      // Tether's USDT on BNB Chain (Binance-Peg), the token Hinkal's shielded pool pays out.
      // It has 18 decimals here, not 6.
      { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
    ],
  },
};

/** The words a mainnet run must be given, exactly, in CONFIRM_MAINNET. */
export const MAINNET_CONFIRM = "deploy to mainnet";

export function mainnetConfirmed(text: string | undefined): boolean {
  return (text ?? "").trim().toLowerCase() === MAINNET_CONFIRM;
}

/** Finds a network by id. Real networks only when allowMainnet is set. Returns an error message
 *  instead of throwing, so scripts can stop cleanly and tests can check it. */
export function pickNetwork(id: string, allowMainnet: boolean): TestNetwork | string {
  if (NETWORKS[id]) return NETWORKS[id];
  if (MAINNETS[id]) {
    if (!allowMainnet) return `${MAINNETS[id].name} is a real network. Only the mainnet deploy may use it, and only with "${MAINNET_CONFIRM}" typed to confirm.`;
    return MAINNETS[id];
  }
  return `Unknown NETWORK "${id}". Use one of: ${Object.keys(NETWORKS).join(", ")}.`;
}

export function networkFromEnv(opts: { allowMainnet?: boolean } = {}): TestNetwork {
  const id = process.env.NETWORK?.trim() || "arbitrum-sepolia";
  const n = pickNetwork(id, opts.allowMainnet ?? false);
  if (typeof n === "string") {
    console.error(`::error::${n}`);
    process.exit(1);
  }
  return n;
}

/** The largest launch cap a mainnet deploy takes, in dollars, so a typo can't make it huge. */
export const MAINNET_MAX_CAP = 100_000n;

/**
 * Checks a mainnet deploy's launch rules before anything is sent: a cap is required and at most
 * MAINNET_MAX_CAP, and every stablecoin must be one listed for the network. Returns an error
 * message, or undefined when they're fine.
 */
export function mainnetLaunchProblem(net: TestNetwork, cap: bigint, tokens: Address[]): string | undefined {
  if (!net.mainnet) return undefined;
  if (cap === 0n) return "A mainnet factory needs a launch cap until the outside review is done. Set launch_cap.";
  if (cap > MAINNET_MAX_CAP * 10n ** 18n) return `The launch cap can be at most $${MAINNET_MAX_CAP} on mainnet.`;
  const known = new Set((net.stablecoins ?? []).map((t) => t.address.toLowerCase()));
  for (const t of tokens) {
    if (!known.has(t.toLowerCase())) {
      return `${t} isn't one of the stablecoins listed for ${net.name}: ${(net.stablecoins ?? []).map((x) => `${x.symbol} ${x.address}`).join(", ")}.`;
    }
  }
  return undefined;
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
