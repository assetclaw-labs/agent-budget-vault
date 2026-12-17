// The connected wallet (any browser wallet that puts an EIP-1193 provider at window.ethereum,
// such as MetaMask's in-app browser on a phone) and the clients built on it.

import {
  type Address,
  type EIP1193Provider,
  type PublicClient,
  createPublicClient,
  createWalletClient,
  custom,
  fallback,
  getAddress,
  http,
  numberToHex,
} from "viem";
import type { Agent } from "../../../agent/src/vault.ts";
import type { Network } from "./networks.ts";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export interface Connection {
  provider: EIP1193Provider;
  account: Address;
  chainId: number;
}

export function hasWallet() {
  return typeof window !== "undefined" && !!window.ethereum;
}

export async function connect(): Promise<Connection> {
  const provider = window.ethereum;
  if (!provider) throw new Error("No wallet found in this browser.");
  const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts[0]) throw new Error("The wallet shared no account.");
  const chainId = Number(await provider.request({ method: "eth_chainId" }));
  return { provider, account: getAddress(accounts[0]), chainId };
}

/** Asks the wallet to move to `net`, adding the network to the wallet first if it doesn't know it. */
export async function switchTo(conn: Connection, net: Network): Promise<void> {
  const chainId = numberToHex(net.chain.id);
  try {
    await conn.provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await conn.provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId,
          chainName: net.name,
          nativeCurrency: net.chain.nativeCurrency,
          rpcUrls: [net.rpcUrl],
          blockExplorerUrls: net.explorer ? [net.explorer] : undefined,
        },
      ],
    });
  }
  conn.chainId = net.chain.id;
}

/** Reads go through the wallet first (it is already on the right network) and the public RPC
 *  second, so the page works whichever of the two answers. */
export function clients(conn: Connection, net: Network): { client: PublicClient; wallet: Agent } {
  const client = createPublicClient({
    chain: net.chain,
    transport: fallback([custom(conn.provider), http(net.rpcUrl)]),
  }) as PublicClient;
  const wallet = createWalletClient({
    account: conn.account,
    chain: net.chain,
    transport: custom(conn.provider),
  }) as Agent;
  return { client, wallet };
}
