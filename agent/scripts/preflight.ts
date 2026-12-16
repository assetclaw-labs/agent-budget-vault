// Checks the RPC is Arbitrum Sepolia and the test wallet has enough test ETH, before anything
// is deployed. Prints the wallet's address and balance, never the key.

import { type Hex, createPublicClient, formatEther, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const ARBITRUM_SEPOLIA = 421614;
const MIN = parseEther(process.env.MIN_ETH || "0.01");

function fail(msg: string): never {
  console.error(`::error::${msg}`);
  process.exit(1);
}

const key = process.env.DEPLOYER_KEY?.trim();
if (!key) fail("The SEPOLIA_DEPLOYER_KEY secret isn't set. Add it in the repo's Settings, then run again.");
if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) fail("SEPOLIA_DEPLOYER_KEY doesn't look like a private key (64 hex characters).");
const account = privateKeyToAccount((key.startsWith("0x") ? key : `0x${key}`) as Hex);

const client = createPublicClient({ transport: http(process.env.RPC_URL || "https://sepolia-rollup.arbitrum.io/rpc") });
const chainId = await client.getChainId();
if (chainId !== ARBITRUM_SEPOLIA) fail(`The RPC is on chain ${chainId}, not Arbitrum Sepolia (${ARBITRUM_SEPOLIA}). Stopping.`);

const balance = await client.getBalance({ address: account.address });
console.log(`Test wallet ${account.address} has ${formatEther(balance)} Arbitrum Sepolia ETH.`);
if (balance < MIN)
  fail(`The test wallet ${account.address} needs at least ${formatEther(MIN)} Arbitrum Sepolia ETH. Get some from a faucet and run again.`);
