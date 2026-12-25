// Builds Hardhat-2-style build-info files for Trail of Bits' tools (Slither and Medusa), which
// can't read Hardhat 3's build output. Uses the same npm solc compilers as hardhat.config.ts, so
// nothing downloads a compiler.
//
//   node scripts/tool-build.mjs <out dir>            contracts/ and contracts/shared/ (for Slither)
//   node scripts/tool-build.mjs <out dir> --medusa   contracts/ plus the Medusa targets
//
// Then run the tool in <out dir> with --hardhat-ignore-compile (see .github/workflows/ci.yml).
// Keep <out dir> outside vault/ (npm scripts use ../.tool-build): inside it, crytic-compile
// picks up the Hardhat 3 project and fails.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const out = path.resolve(process.argv[2] ?? "tool-build");
const medusa = process.argv.includes("--medusa");
const require = createRequire(path.join(root, "package.json"));
const read = (p) => fs.readFileSync(p, "utf8");

function findImports(p) {
  for (const base of [path.join(root, "node_modules"), root]) {
    const f = path.join(base, p);
    if (fs.existsSync(f)) return { contents: read(f) };
  }
  return { error: `not found: ${p}` };
}

function build(id, solcModule, files, { runs, viaIR = false }) {
  const solc = require(solcModule);
  const sources = Object.fromEntries(files.map((f) => [f, { content: read(path.join(root, f)) }]));
  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs },
      viaIR,
      evmVersion: "cancun",
      outputSelection: {
        "*": { "*": ["abi", "evm.bytecode", "evm.deployedBytecode", "evm.methodIdentifiers"], "": ["ast"] },
      },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input), { import: findImports }));
  const errors = (output.errors ?? []).filter((e) => e.severity === "error");
  if (errors.length) {
    for (const e of errors) console.error(e.formattedMessage);
    process.exit(1);
  }
  const dir = path.join(out, "artifacts/build-info");
  fs.mkdirSync(dir, { recursive: true });
  const version = solc.version();
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({ _format: "hh-sol-build-info-1", id, solcVersion: version.split("+")[0], solcLongVersion: version, input, output }),
  );
  console.log(`${id}: solc ${version.split("+")[0]}, ${Object.keys(output.contracts ?? {}).length} files`);
}

// The vault, its factory and the shared budget across chains (contracts/shared/), so Slither
// checks the shared-budget contracts too.
const solIn = (dir) =>
  fs
    .readdirSync(path.join(root, dir))
    .filter((f) => f.endsWith(".sol"))
    .map((f) => `${dir}/${f}`);
const top = [...solIn("contracts"), ...solIn("contracts/shared")];
const files = medusa ? [...top, "test/medusa/VaultMedusa.sol", "test/medusa/SharedMedusa.sol"] : top;
build("vault", "solc", files, { runs: 200 });
if (!medusa) build("pq", "solc-0830", ["contracts/pq/MLDSA44Verifier.sol"], { runs: 10000, viaIR: true });

// Slither and Medusa look for a Hardhat project and its sources here.
fs.writeFileSync(path.join(out, "hardhat.config.js"), "module.exports = {};\n");
for (const link of ["contracts", "test", "node_modules"]) {
  const p = path.join(out, link);
  if (!fs.existsSync(p)) fs.symlinkSync(path.join(root, link), p);
}
