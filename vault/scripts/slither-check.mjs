// Fails when Slither reports a High or Medium finding that isn't in docs/slither-reviewed.json,
// the list of findings we reviewed in docs/security-scan.md. Low and Informational findings are
// listed but don't fail the check.
//
//   node scripts/slither-check.mjs <slither json> [--write-reviewed]
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const reviewedFile = fileURLToPath(new URL("../../docs/slither-reviewed.json", import.meta.url));
const results = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).results?.detectors ?? [];
const key = (r) => [r.check, ...r.elements.slice(0, 2).map((e) => `${e.type}:${e.name}`)].join(" | ");
const serious = results.filter((r) => r.impact === "High" || r.impact === "Medium");

if (process.argv.includes("--write-reviewed")) {
  fs.writeFileSync(reviewedFile, `${JSON.stringify([...new Set(serious.map(key))].sort(), null, 2)}\n`);
  console.log(`Wrote ${serious.length} reviewed findings.`);
  process.exit(0);
}

const reviewed = new Set(JSON.parse(fs.readFileSync(reviewedFile, "utf8")));
const counts = {};
for (const r of results) counts[r.impact] = (counts[r.impact] ?? 0) + 1;
console.log(`Slither: ${results.length} findings`, counts);

const fresh = serious.filter((r) => !reviewed.has(key(r)));
let summary = `## Slither\n\n${results.length} findings: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ")}.\n\n`;
if (fresh.length === 0) {
  summary += "No High or Medium finding outside the reviewed list (docs/security-scan.md).\n";
} else {
  summary += `**${fresh.length} new High or Medium finding(s):**\n\n`;
  for (const r of fresh) {
    const line = r.description.split("\n")[0];
    console.log(`::error::Slither ${r.impact} ${r.check}: ${line} [key: ${key(r)}]`);
    summary += `- ${r.impact} \`${r.check}\`: ${line}\n`;
  }
}
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
process.exit(fresh.length ? 1 : 0);
