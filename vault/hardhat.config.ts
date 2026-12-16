import { fileURLToPath } from "node:url";
import { defineConfig } from "hardhat/config";

export default defineConfig({
  solidity: {
    compilers: [
      {
        version: "0.8.28",
        // The solc 0.8.28 WASM build from the official `solc` npm package, so the
        // build doesn't need to download a compiler.
        path: fileURLToPath(new URL("./node_modules/solc/soljson.js", import.meta.url)),
        settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
      },
    ],
    // The vendored ML-DSA-44 verifier needs the IR pipeline. Same compiler and optimizer
    // settings as upstream, except evmVersion cancun (Arbitrum), not osaka.
    overrides: {
      "contracts/pq/MLDSA44Verifier.sol": {
        version: "0.8.30",
        path: fileURLToPath(new URL("./node_modules/solc-0830/soljson.js", import.meta.url)),
        settings: { optimizer: { enabled: true, runs: 10000 }, viaIR: true, evmVersion: "cancun" },
      },
    },
  },
});
