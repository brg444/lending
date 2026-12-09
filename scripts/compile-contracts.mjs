import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { compileContract } from "../contracts/compile.mjs";

const DEFAULT_CONTRACTS = [
  "option_intent_v2.ark",
  "option_vault_v4.ark",
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "contracts");

const requested = process.argv.slice(2).map((name) => (name.endsWith(".ark") ? name : `${name}.ark`));
const targets = requested.length ? requested : DEFAULT_CONTRACTS;

let failed = false;
for (const entry of targets) {
  const result = await compileContract(entry, dir);
  for (const diag of result.diagnostics) {
    const loc = diag.start ? `${diag.file}:${diag.start.line}:${diag.start.column}` : diag.file;
    console.error(`[${diag.severity}${diag.code ? `/${diag.code}` : ""}] ${loc}: ${diag.message}`);
  }
  if (!result.artifact) {
    failed = true;
    continue;
  }
  const out = path.join(dir, entry.replace(/\.ark$/, ".artifact.json"));
  writeFileSync(out, `${JSON.stringify(result.artifact, null, 2)}\n`);
  console.log(`compiled ${entry} -> ${path.relative(root, out)}`);
}
if (failed) process.exit(1);
