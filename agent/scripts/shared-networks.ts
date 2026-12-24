// The networks for the shared daily budget's testnet demo: the ledger on Reactive's Lasna testnet
// and vaults on Base Sepolia and Ethereum Sepolia, the two testnets Reactive delivers callbacks to
// today. Reactive doesn't list Arbitrum Sepolia or Robinhood's testnet yet.
//
// Callback proxies are from dev.reactive.network/origins-and-destinations, read Dec 24, 2026.
// Each run checks every RPC's chain id before sending anything.

import { type Address, type Chain, defineChain } from "viem";
import { baseSepolia, sepolia } from "viem/chains";

export const lasna = defineChain({
  id: 5318007,
  name: "Reactive Lasna",
  nativeCurrency: { name: "Lasna REACT", symbol: "lREACT", decimals: 18 },
  rpcUrls: { default: { http: ["https://lasna-rpc.rnk.dev/"] } },
  blockExplorers: { default: { name: "Reactscan", url: "https://lasna.reactscan.net" } },
  testnet: true,
});

export interface LedgerNetwork {
  chain: Chain;
  name: string;
  rpcUrl: string;
  explorer: string;
  coin: string;
}

export interface VaultNetwork extends LedgerNetwork {
  /** Short name used in env variables and file keys. */
  id: "base-sepolia" | "ethereum-sepolia";
  /** Reactive's callback proxy on this chain: the only address that can deliver the ledger's answers. */
  callbackProxy: Address;
  faucetHint: string;
}

export const LEDGER_NETWORK: LedgerNetwork = {
  chain: lasna,
  name: "Reactive Lasna testnet",
  rpcUrl: "https://lasna-rpc.rnk.dev/",
  explorer: "https://lasna.reactscan.net",
  coin: "lREACT",
};

export const VAULT_NETWORKS: VaultNetwork[] = [
  {
    id: "base-sepolia",
    chain: baseSepolia,
    name: "Base Sepolia",
    rpcUrl: "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    coin: "Base Sepolia ETH",
    callbackProxy: "0x476F44b11F5C942c58f4c8E3d0300E5710743585",
    faucetHint: "Get free Base Sepolia ETH from a faucet, then run again.",
  },
  {
    id: "ethereum-sepolia",
    chain: sepolia,
    name: "Ethereum Sepolia",
    rpcUrl: "https://ethereum-sepolia-rpc.publicnode.com",
    explorer: "https://sepolia.etherscan.io",
    coin: "Sepolia ETH",
    callbackProxy: "0xAa14d9Cd0f788Ca23d11805986C1d8bd035D23b4",
    faucetHint: "Get free Sepolia ETH from a faucet, then run again.",
  },
];

/** lREACT comes from Reactive's faucet contracts: send Sepolia ETH to one and get 100 lREACT per ETH. */
export const LREACT_FAUCET_HINT =
  "Get lREACT by sending a little Sepolia ETH (at most 5 ETH a time) to Reactive's Lasna faucet on Ethereum Sepolia or Base Sepolia, as dev.reactive.network/reactive-mainnet describes, then run again.";

/** Reactive's Builder Rewards count a reactive contract as new only if it is first deployed in the
 *  month of the entry, so the demo ledger waits for January 2027 unless the run says otherwise. */
export const LEDGER_EARLIEST = Date.UTC(2027, 0, 1);

/** The deployment written by deploy-shared.ts and read by shared-demo.ts. */
export interface SharedDeployment {
  ledger: { network: string; chainId: number; address: Address; deployTx: string; callbackGasLimit: string };
  chains: Record<
    string,
    {
      network: string;
      chainId: number;
      callbackProxy: Address;
      verifier: Address;
      testUsd: Address;
      hub: Address;
      factory: Address;
    }
  >;
  deployedAt: string;
}
