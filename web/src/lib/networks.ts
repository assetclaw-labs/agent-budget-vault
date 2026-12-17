// The networks the page works on: test networks only. Factory addresses come from deployments/,
// written from each deploy run, so the page can't be pointed at another factory by a link.

import { type Address, type Chain, defineChain, getAddress } from "viem";
import { arbitrumSepolia, robinhoodTestnet } from "viem/chains";
import arbSepolia from "../../../deployments/arbitrum-sepolia.json";
import robinhood from "../../../deployments/robinhood-testnet.json";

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
}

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
  },
  {
    id: "robinhood-testnet",
    name: "Robinhood Chain testnet",
    chain: robinhoodTestnet,
    rpcUrl: "https://rpc.testnet.chain.robinhood.com",
    explorer: "https://explorer.testnet.chain.robinhood.com",
    factory: getAddress(robinhood.factory),
    fromBlock: BigInt(robinhood.fromBlock),
    faucetHint: "Free test ETH comes from Robinhood Chain's testnet faucet.",
  },
];

/** For tests on this computer only: a local chain, offered only when the page is opened from
 *  localhost with ?local=<factory address>. */
export function localNetwork(loc: Location): Network | undefined {
  if (!["localhost", "127.0.0.1"].includes(loc.hostname)) return undefined;
  const factory = new URLSearchParams(loc.search).get("local");
  if (!factory || !/^0x[0-9a-fA-F]{40}$/.test(factory)) return undefined;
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
  };
}

export function txLink(net: Network, hash: string) {
  return net.explorer ? `${net.explorer}/tx/${hash}` : "";
}

export function addressLink(net: Network, address: string) {
  return net.explorer ? `${net.explorer}/address/${address}` : "";
}
