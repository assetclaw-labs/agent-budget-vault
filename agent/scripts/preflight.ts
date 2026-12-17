// Checks the RPC is the test network the workflow names and the test wallet has enough test
// coin, before anything is deployed. Prints the wallet's address and balance, never the key.
//
//   NETWORK       arbitrum-sepolia (default), bsc-testnet or robinhood-testnet; see networks.ts
//   DEPLOYER_KEY  from the network's repo secret
//   RPC_URL       optional; the network's public RPC by default

import { type Hex, createPublicClient, formatEther, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { leastBalance, mainnetConfirmed, networkFromEnv } from "./networks.ts";

const net = networkFromEnv({ allowMainnet: mainnetConfirmed(process.env.CONFIRM_MAINNET) });
const who = net.mainnet ? "Deploy wallet" : "Test wallet";

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key) fail(`The ${net.secret} secret isn't set. Add it in the repo's Settings, then run again.`);
if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail(`${net.secret} doesn't look like a private key (64 hex characters).`);
const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);

const client = createPublicClient({ transport: http(process.env.RPC_URL || net.rpcUrl) });
const chainId = await client.getChainId();
if (chainId !== net.chain.id) fail(`The RPC is on chain ${chainId}, not ${net.name} (${net.chain.id}). Stopping.`);

const balance = await client.getBalance({ address: account.address });
console.log(`${who} ${account.address} has ${formatEther(balance)} ${net.coin}.`);
const min = process.env.MIN_ETH
  ? { wei: parseEther(process.env.MIN_ETH), why: "" }
  : await leastBalance(net, net.minToStart, () => client.getGasPrice(), parseEther);
if (balance < min.wei)
  fail(`The ${who.toLowerCase()} ${account.address} needs at least ${formatEther(min.wei)} ${net.coin}${min.why}. ${net.faucetHint}`);
console.log(`Enough for a full run: needs ${formatEther(min.wei)} ${net.coin}${min.why}.`);
