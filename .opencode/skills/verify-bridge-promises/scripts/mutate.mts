#!/usr/bin/env node
import { execFile } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import type { Summary } from "./lib/plugin.mts";

export type Mutant = { promise: string; file: string; find: string; replace: string; why: string };
type Report = Record<string, Summary>;

const run = promisify(execFile);
const here = fileURLToPath(new URL(".", import.meta.url));
const { values, positionals } = parseArgs({
  options: { code: { type: "string" } },
  allowPositionals: true,
});
const code = resolve(values.code ?? join(here, "../../../.."));

const mutants: Mutant[] = [];
for (const file of readdirSync(join(here, "mutants")).sort()) {
  const { default: entries }: { default: Mutant[] } = await import(join(here, "mutants", file));
  mutants.push(...entries);
}
const selected = mutants.filter(
  ({ promise }) => !positionals.length || positionals.includes(promise),
);

async function attempt(mutant: Mutant) {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "verify-mutant-")));
  try {
    cpSync(code, copy, {
      recursive: true,
      filter: (path) => !/[/\\](node_modules|\.git)$/.test(path),
    });
    // The plugin imports @opencode/plugin, which OpenCode provides at runtime and the checkout installs for tests.
    symlinkSync(join(code, "node_modules"), join(copy, "node_modules"), "dir");
    const target = join(copy, mutant.file);
    const source = readFileSync(target, "utf8");
    const count = source.split(mutant.find).length - 1;
    if (count !== 1)
      return { ...mutant, verdict: "STALE", detail: `find text occurs ${count} times` };
    writeFileSync(
      target,
      source.replace(mutant.find, () => mutant.replace),
    );
    const result = await run(
      process.execPath,
      [join(here, "check.mts"), "--json", "--code", copy, mutant.promise],
      { maxBuffer: 1 << 24 },
    ).catch((error: unknown) => error as { stdout: string });
    const report = (JSON.parse(result.stdout.trim().split("\n").at(-1)!) as Report)[mutant.promise];
    const base = baseline[mutant.promise];
    const fresh = report.kinds.filter((kind) => !base.kinds.includes(kind));
    const caught = report.failed > base.failed || fresh.length > 0;
    return {
      ...mutant,
      verdict: caught ? "CAUGHT" : "SURVIVED",
      detail: `${report.failed} of ${report.cases} cases fail, baseline ${base.failed}${fresh.some(Boolean) ? `; new: ${fresh.find(Boolean)!.slice(0, 120)}` : ""}`,
    };
  } catch (error) {
    return { ...mutant, verdict: "ERROR", detail: (error as Error).message.split("\n")[0] };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const baseline: Report = JSON.parse(
  (
    await run(
      process.execPath,
      [
        join(here, "check.mts"),
        "--json",
        "--code",
        code,
        ...new Set(selected.map(({ promise }) => promise)),
      ],
      { maxBuffer: 1 << 24 },
    ).catch((error: unknown) => error as { stdout: string })
  ).stdout
    .trim()
    .split("\n")
    .at(-1)!,
);

const results: Awaited<ReturnType<typeof attempt>>[] = [];
let next = 0;
await Promise.all(
  Array.from(
    { length: Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2))) },
    async () => {
      while (next < selected.length) {
        const index = next++;
        results[index] = await attempt(selected[index]);
      }
    },
  ),
);

let bad = 0;
for (const result of results) {
  if (result.verdict !== "CAUGHT") bad++;
  console.log(`${result.verdict} ${result.promise}: ${result.why} (${result.detail})`);
}
process.exitCode = bad ? 1 : 0;
