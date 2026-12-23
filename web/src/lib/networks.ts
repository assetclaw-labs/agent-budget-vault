// The networks the page works on: the test networks first, then the real ones. Factory addresses
// come from deployments/, written from each deploy run, so the page can't be pointed at another
// factory by a link.

import { type Address, type Chain, defineChain, getAddress } from "viem";
import { arbitrum, arbitrumSepolia, bsc, robinhood, robinhoodTestnet } from "viem/chains";
import arbOne from "../../../deployments/arbitrum-one.json";
import arbSepolia from "../../../deployments/arbitrum-sepolia.json";
import bscMainnet from "../../../deployments/bsc.json";
import rhTestnet from "../../../deployments/robinhood-testnet.json";
import rhMainnet from "../../../deployments/robinhood.json";
import { ASSETCLAW_BRIDGE, type KnownCall } from "./calls.ts";

export type { KnownCall };

export interface Network {
  id: string;
  name: string;
  chain: Chain;
  rpcUrl: string;
  explorer: string;
  factory: Address;
  /** No vault of this factory was made before this block. */
  fromBlock: bigint;
  faucetHint: string;
  /** TestUsd (tUSD), the agent run's test token: anyone can mint it and it has no value. */
  testToken?: Address;
  /** A real network: the money is real. */
  mainnet?: boolean;
  /** Names for the tokens a user is likely to use here (the launch tokens), by address. */
  tokenNames?: Record<Address, string>;
  /** Contracts the page offers to let agents call through the vault, each with one button. */
  calls?: KnownCall[];
  /** Factories this one replaced on a real network. Their vaults still hold money, so the page
   *  still finds and opens them, but new vaults come only from `factory`. */
  olderFactories?: { factory: Address; fromBlock: bigint }[];
}

type OldFactory = { factory: string; fromBlock: number };
/** Every factory a network's current one replaced, newest first: previousFactory, then olderFactories. */
function older(dep: { previousFactory?: OldFactory; olderFactories?: OldFactory[] }) {
  const list = [...(dep.previousFactory ? [dep.previousFactory] : []), ...(dep.olderFactories ?? [])];
  return list.map((f) => ({ factory: getAddress(f.factory), fromBlock: BigInt(f.fromBlock) }));
}

function names(map: Record<string, string>): Record<Address, string> {
  return Object.fromEntries(Object.entries(map).map(([a, n]) => [getAddress(a), n]));
}

/** Deployed by the agent runs at the same address on both test networks. */
export const TEST_USD = getAddress("0x35eb26167f6Ef551c6C15da9A918085194A0c02F");
/** 100 tUSD (6 decimals): what the page's test button mints. */
export const TEST_USD_GIFT = 100_000_000n;

export const NETWORKS: Network[] = [
  {
    id: "arbitrum-sepolia",
    name: "Arbitrum Sepolia",
    chain: arbitrumSepolia,
    rpcUrl: "https://sepolia-rollup.arbitrum.io/rpc",
    explorer: "https://sepolia.arbiscan.io",
    factory: getAddress(arbSepolia.factory),
    fromBlock: BigInt(arbSepolia.fromBlock),
    faucetHint: "Free test ETH comes from an Arbitrum Sepolia faucet.",
    testToken: TEST_USD,
  },
  {
    id: "robinhood-testnet",
    name: "Robinhood Chain testnet",
    chain: robinhoodTestnet,
    rpcUrl: "https://rpc.testnet.chain.robinhood.com",
    explorer: "https://explorer.testnet.chain.robinhood.com",
    factory: getAddress(rhTestnet.factory),
    fromBlock: BigInt(rhTestnet.fromBlock),
    faucetHint: "Free test ETH comes from Robinhood Chain's testnet faucet.",
    testToken: TEST_USD,
  },
  {
    id: "arbitrum-one",
    name: "Arbitrum One",
    chain: arbitrum,
    rpcUrl: "https://arb1.arbitrum.io/rpc",
    explorer: "https://arbiscan.io",
    factory: getAddress(arbOne.factory),
    fromBlock: BigInt(arbOne.fromBlock),
    faucetHint: "Gas is paid in real ETH on Arbitrum One.",
    mainnet: true,
    tokenNames: names(arbOne.launchTokenNames),
    calls: [ASSETCLAW_BRIDGE],
    olderFactories: older(arbOne),
  },
  {
    id: "robinhood",
    name: "Robinhood Chain",
    chain: robinhood,
    rpcUrl: "https://rpc.mainnet.chain.robinhood.com",
    explorer: "https://robinhoodchain.blockscout.com",
    factory: getAddress(rhMainnet.factory),
    fromBlock: BigInt(rhMainnet.fromBlock),
    faucetHint: "Gas is paid in real ETH on Robinhood Chain.",
    mainnet: true,
    tokenNames: names(rhMainnet.launchTokenNames),
    calls: [ASSETCLAW_BRIDGE],
    olderFactories: older(rhMainnet),
  },
  {
    id: "bsc",
    name: "BNB Chain",
    chain: bsc,
    rpcUrl: "https://bsc-rpc.publicnode.com",
    explorer: "https://bscscan.com",
    factory: getAddress(bscMainnet.factory),
    fromBlock: BigInt(bscMainnet.fromBlock),
    faucetHint: "Gas is paid in real BNB on BNB Chain.",
    mainnet: true,
    tokenNames: names(bscMainnet.launchTokenNames),
  },
];

/** For tests on this computer only: a local chain, offered only when the page is opened from
 *  localhost with ?local=<factory address>, and &token=<test token> for the test token button. */
export function localNetwork(loc: Location): Network | undefined {
  if (!["localhost", "127.0.0.1"].includes(loc.hostname)) return undefined;
  const q = new URLSearchParams(loc.search);
  const factory = q.get("local");
  if (!factory || !/^0x[0-9a-fA-F]{40}$/.test(factory)) return undefined;
  const token = q.get("token");
  const chain = defineChain({
    id: 31337,
    name: "Local test chain",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
  });
  return {
    id: "local",
    name: "Local test chain",
    chain,
    rpcUrl: "http://127.0.0.1:8545",
    explorer: "",
    factory: getAddress(factory),
    fromBlock: 0n,
    faucetHint: "",
    testToken: token && /^0x[0-9a-fA-F]{40}$/.test(token) ? getAddress(token) : undefined,
  };
}

export function txLink(net: Network, hash: string) {
  return net.explorer ? `${net.explorer}/tx/${hash}` : "";
}

export function addressLink(net: Network, address: string) {
  return net.explorer ? `${net.explorer}/address/${address}` : "";
}
