// The page imports the vault's ABI and the owner-key code from ../agent/src, so the browser runs
// the same tested code as the agent tools. Packages those files import are resolved from web/,
// so one copy of viem and noble is bundled for both (viem keeps its own nested noble).
import { fileURLToPath } from "node:url";
import { type Plugin, defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const agentDir = here("../agent/");
const webEntry = here("./src/main.ts");

function sharedPackages(): Plugin {
  return {
    name: "shared-packages",
    enforce: "pre",
    async resolveId(source, importer) {
      if (!importer?.startsWith(agentDir)) return null;
      if (!/^(viem|@noble\/hashes|@noble\/post-quantum)($|\/)/.test(source)) return null;
      return this.resolve(source, webEntry, { skipSelf: true });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [sharedPackages()],
  server: { fs: { allow: [".."] } },
  build: { target: "es2022", outDir: "dist", sourcemap: true },
});
