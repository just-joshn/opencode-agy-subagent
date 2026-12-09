#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { PromiseCheck, Summary } from "./lib/plugin.mts";

process.removeAllListeners("warning").on("warning", (warning) => {
  if (
    (warning as NodeJS.ErrnoException).code !== "MODULE_TYPELESS_PACKAGE_JSON" &&
    warning.name !== "PromiseRejectionHandledWarning"
  )
    console.warn(warning);
});

const ORDER = [
  "hooks",
  "routing",
  "quota",
  "stream",
  "agy-call",
  "secret-files",
  "search",
  "release",
];

const { values, positionals } = parseArgs({
  options: { code: { type: "string" }, json: { type: "boolean" } },
  allowPositionals: true,
});
const code = realpathSync(
  resolve(values.code ?? fileURLToPath(new URL("../../../../", import.meta.url))),
);
const unknown = positionals.filter((id) => !ORDER.includes(id));
if (unknown.length)
  throw new Error(`Unknown promise ${unknown.join(", ")}. Choose from ${ORDER.join(", ")}.`);
const selected = positionals.length ? ORDER.filter((id) => positionals.includes(id)) : ORDER;

const show = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
const results: Record<string, Summary> = {};
for (const id of selected) {
  const { default: promise }: { default: PromiseCheck } = await import(`./promises/${id}.mts`);
  const started = performance.now();
  const { cases, failures, failed = failures.length, kinds = {} } = await promise.check(code);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  results[id] = { cases, failed, kinds: Object.keys(kinds) };
  if (values.json) continue;
  console.log(`${failed ? "FAIL" : "PASS"} ${id}: ${cases} cases, ${failed} failing, ${seconds}s`);
  console.log(`  Promise: ${promise.promise}`);
  for (const [kind, count] of Object.entries(kinds)) console.log(`  ${count} × ${kind}`);
  for (const failure of failures) {
    if (failure.kind) console.log(`  [${failure.kind}]`);
    console.log(`  - case:     ${show(failure.case)}`);
    console.log(`    expected: ${show(failure.expected)}`);
    console.log(`    actual:   ${show(failure.actual)}`);
  }
}
if (values.json) console.log(JSON.stringify(results));
process.exitCode = Object.values(results).some(({ failed }) => failed) ? 1 : 0;
