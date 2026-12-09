// Bounds: every 3-slot core over CORE; every 1–2 ID prerelease or build on BASE; every 1-ID prerelease/build pair; MALFORMED literals.
// Every 0–3 LINES sequence plus all FENCES pairs × PROBES and all EOLS; every ref × event × request × BEFORE fixture below.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { PromiseCheck } from "../lib/plugin.mts";

type ReleaseResult = {
  error?: string;
  notes?: string;
  tarball?: string;
  invalidOutput?: string;
  processError?: string;
};

const run = promisify(execFile);
const BASE = "1.2.3";
const CORE = ["", "0", "1", "01", "a"];
const IDS = [
  "",
  "0",
  "00",
  "01",
  "1",
  "10",
  "a",
  "A-b",
  "-",
  "latest",
  "LaTEST",
  "V1",
  "x",
  "VX",
  "rc",
];
const MALFORMED = [
  "",
  "1",
  "1.2",
  "1.2.3.4",
  "v1.2.3",
  " 1.2.3",
  "1.2.3\n",
  "1.2.3-a_b",
  "1.2.3+a+b",
  "1.2.3-a..b",
  "1,2,3",
];
const TITLE = `## ${BASE}`;
const LINES = [
  TITLE,
  `   ${TITLE} ##`,
  `    ${TITLE}`,
  "## Older",
  "### Detail",
  "```",
  "notes",
  "",
];
const FENCES = [
  "```",
  "````",
  "~~~",
  "~~~~",
  "   ```",
  "    ```",
  "```js",
  "```a`b",
  "~~~a`b",
  "```\t",
  "``` #",
  "",
];
const PROBES = [TITLE, "## Older"];
const EOLS = ["\n", "\r\n"];
const REFS = ["refs/heads/main", "refs/heads/release/test", "refs/tags/main"];
const EVENTS = ["push", "workflow_dispatch", "pull_request"];
const REQUESTS = ["", "true", "false", "TRUE"];

function* tuples(alphabet: readonly string[], size: number): Generator<string[]> {
  if (!size) {
    yield [];
    return;
  }
  for (const head of alphabet) {
    for (const tail of tuples(alphabet, size - 1)) yield [head, ...tail];
  }
}

function versions() {
  const inputs = new Set(MALFORMED);
  for (const core of tuples(CORE, 3)) inputs.add(core.join("."));
  for (const length of [1, 2]) {
    for (const identifiers of tuples(IDS, length)) {
      for (const marker of ["-", "+"]) inputs.add(`${BASE}${marker}${identifiers.join(".")}`);
    }
  }
  for (const [pre, build] of tuples(IDS, 2)) inputs.add(`${BASE}-${pre}+${build}`);
  return inputs;
}

const digits = (text: string) =>
  text.length > 0 && Array.from(text).every((char) => char >= "0" && char <= "9");
const natural = (text: string) => digits(text) && (text.length === 1 || text[0] !== "0");
const letter = (char: string) =>
  Boolean(char) && "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".includes(char);
const identifiers = (text: string) =>
  text
    .split(".")
    .every(
      (id) =>
        id.length && Array.from(id).every((char) => letter(char) || digits(char) || char === "-"),
    );

function versionOracle(version: string) {
  const [numberAndPre, metadata, ...extra] = version.split("+");
  const dash = numberAndPre.indexOf("-");
  const parts = (dash < 0 ? numberAndPre : numberAndPre.slice(0, dash)).split(".");
  const pre = dash < 0 ? undefined : numberAndPre.slice(dash + 1);
  if (
    extra.length ||
    parts.length !== 3 ||
    !parts.every(natural) ||
    (pre !== undefined &&
      (!identifiers(pre) || pre.split(".").some((id) => digits(id) && !natural(id)))) ||
    (metadata !== undefined && !identifiers(metadata))
  ) {
    return { error: "Invalid release version:" };
  }
  if (metadata !== undefined) return { error: "npm removes build metadata." };
  const channel = pre?.split(".")[0];
  const lower = channel?.toLowerCase();
  const reserved =
    ["latest", "x", "vx"].includes(lower!) || (lower?.startsWith("v") && digits(lower.slice(1)));
  return {
    build: true,
    publish: false,
    version,
    tag: `v${version}`,
    prerelease: channel !== undefined,
    dist_tag: channel === undefined ? "latest" : letter(channel[0]) && !reserved ? channel : "next",
  };
}

function changelogs() {
  const inputs = new Set<string>();
  for (const length of [0, 1, 2, 3]) {
    for (const lines of tuples(LINES, length)) inputs.add(lines.join("\n"));
  }
  for (const [open, close] of tuples(FENCES, 2)) {
    for (const probe of PROBES) inputs.add([TITLE, open, close, probe, "notes"].join("\n"));
  }
  for (const eol of EOLS) inputs.add([TITLE, "notes", "## Older", "other notes"].join(eol));
  return inputs;
}

const trimHorizontal = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");

function notesOracle(markdown: string) {
  const sections: string[][] = [];
  let active: string[] | undefined;
  let fence: { marker: "`" | "~"; count: number } | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    const text = line.trimStart();
    const prefix = line.slice(0, line.length - text.length);
    if (prefix.length <= 3 && Array.from(prefix).every((char) => char === " ")) {
      const marker = text[0];
      let count = 0;
      while (count < text.length && text[count] === marker) count++;
      const tail = text.slice(count);
      if (fence) {
        if (marker === fence.marker && count >= fence.count && !trimHorizontal(tail))
          fence = undefined;
      } else if (
        (marker === "`" || marker === "~") &&
        count >= 3 &&
        (marker === "~" || !tail.includes("`"))
      ) {
        fence = { marker, count };
      } else if (marker === "#" && count === 2 && (!tail || tail[0] === " " || tail[0] === "\t")) {
        const title = trimHorizontal(tail.replace(/[ \t]+#+[ \t]*$/, ""));
        active = title === BASE ? [] : undefined;
        if (active) sections.push(active);
        continue;
      }
    }
    active?.push(line);
  }
  const notes = sections[0]?.join("\n").trim();
  return sections.length === 1 && notes
    ? { notes: `${notes}\n` }
    : { error: "exactly one nonempty section" };
}

function gitRevisions(cwd: string, env: NodeJS.ProcessEnv) {
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd, env, encoding: "utf8" },
    ).trim();
  git("init", "-q", "--object-format=sha1");
  git("commit", "-qm", "No manifest", "--allow-empty");
  const missing = git("rev-parse", "HEAD");
  const commit = (version: string) => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
    git("add", "package.json");
    git("commit", "-qm", version);
    return git("rev-parse", "HEAD");
  };
  const same = commit(BASE);
  return {
    empty: "",
    zeros: "0".repeat(40),
    same,
    different: commit("0.9.8"),
    missing,
    short: "a".repeat(39),
    nonHex: "g".repeat(40),
  };
}

function decisionOracle(ref: string, event: string, requested: string, beforeKind: string) {
  const push = ref === REFS[0] && event === "push";
  if (push && ["short", "nonHex"].includes(beforeKind)) return { error: "Expected a commit SHA" };
  const dispatch = ref === REFS[0] && event === "workflow_dispatch" && requested === "true";
  const unchanged = push && beforeKind === "same";
  return { ...versionOracle(BASE), build: !unchanged, publish: dispatch || (push && !unchanged) };
}

async function cli(
  planner: string,
  mode: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<ReleaseResult> {
  try {
    const { stdout } = await run(process.execPath, [planner, ...mode], {
      cwd,
      env,
      timeout: 10_000,
    });
    try {
      return JSON.parse(stdout);
    } catch {
      return { invalidOutput: stdout };
    }
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    const diagnostic = failure.stderr?.split("\n").find((line) => line.startsWith("Error: "));
    return diagnostic ? { error: diagnostic.slice(7) } : { processError: String(failure.message) };
  }
}

function matches(expected: { error?: string }, actual: ReleaseResult) {
  return expected.error
    ? Boolean(actual?.error?.includes(expected.error))
    : isDeepStrictEqual(expected, actual);
}

export default {
  id: "release",
  promise:
    "The release planner accepts only SemVer versions without build metadata, takes the notes from the one matching changelog section while ignoring headings inside code fences, and publishes only a changed main push or an explicit main dispatch.",
  harm: "A wrong plan publishes a version npm rewrites, ships truncated or wrong release notes, or skips or repeats a release.",
  covers: ["scripts/release.mts"],
  async check(code) {
    const planner = join(code, "scripts/release.mts");
    const gitEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    );
    const env: NodeJS.ProcessEnv = {
      ...gitEnv,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GITHUB_OUTPUT: "",
      GITHUB_REF: "",
      GITHUB_EVENT_NAME: "",
      BEFORE: "",
      RELEASE_REQUESTED: "",
      NODE_OPTIONS: "",
    };
    const root = mkdtempSync(join(tmpdir(), "verify-release-"));
    let cases = 0;
    const failures: { case: unknown; expected: unknown; actual: unknown }[] = [];
    let failed = 0;
    try {
      const revisions = gitRevisions(root, env);
      writeFileSync(
        join(root, "npm"),
        '#!/bin/sh\n: > "$5/fixture.tgz" || exit\nprintf \'%s\\n\' \'[{"filename":"fixture.tgz","version":"1.2.3"}]\'\n',
        { mode: 0o700 },
      );
      type Expectation = { error?: string; notes?: string } & (
        | ReturnType<typeof versionOracle>
        | ReturnType<typeof notesOracle>
        | ReturnType<typeof decisionOracle>
      );
      type Fixture = {
        version: string;
        markdown: string;
        expected: Expectation;
        case: object;
        overrides?: NodeJS.ProcessEnv;
      };
      const groups: Fixture[][] = [
        Array.from(versions(), (version) => ({
          version,
          markdown: `## ${version}\nnotes`,
          expected: versionOracle(version),
          case: { version },
        })),
        Array.from(changelogs(), (markdown) => ({
          version: BASE,
          markdown,
          expected: notesOracle(markdown),
          case: { markdown },
        })),
        REFS.flatMap((ref) =>
          EVENTS.flatMap((event) =>
            REQUESTS.flatMap((requested) =>
              Object.entries(revisions).map(([kind, before]) => ({
                version: BASE,
                markdown: `${TITLE}\nnotes`,
                case: { ref, event, requested, before: kind },
                expected: decisionOracle(ref, event, requested, kind),
                overrides: {
                  GITHUB_REF: ref,
                  GITHUB_EVENT_NAME: event,
                  RELEASE_REQUESTED: requested,
                  BEFORE: before,
                },
              })),
            ),
          ),
        ),
      ];
      for (const fixtures of groups) {
        const findings: {
          index: number;
          case: object;
          expected: Expectation;
          actual: ReleaseResult;
        }[] = [];
        let cursor = 0;
        await Promise.all(
          Array.from({ length: 8 }, async () => {
            while (cursor < fixtures.length) {
              const index = cursor++;
              const fixture = fixtures[index];
              const cwd = mkdtempSync(join(root, "case-"));
              try {
                writeFileSync(
                  join(cwd, "package.json"),
                  JSON.stringify({ version: fixture.version }),
                );
                writeFileSync(join(cwd, "CHANGELOG.md"), fixture.markdown);
                if (fixture.overrides) symlinkSync(join(root, ".git"), join(cwd, ".git"), "dir");
                const caseEnv = { ...env, ...fixture.overrides };
                const expected = fixture.expected;
                let actual = await cli(planner, ["plan"], cwd, caseEnv);
                if (expected.notes !== undefined && matches(versionOracle(BASE), actual)) {
                  const packed = await cli(planner, ["pack", "out"], cwd, {
                    ...caseEnv,
                    PATH: `${root}${delimiter}${env.PATH}`,
                  });
                  const notesPath = join(cwd, "out/release-notes.md");
                  actual =
                    packed?.tarball === "fixture.tgz" && existsSync(notesPath)
                      ? { notes: readFileSync(notesPath, "utf8") }
                      : packed;
                }
                if (!matches(expected, actual))
                  findings.push({ index, case: fixture.case, expected, actual });
                cases++;
              } finally {
                rmSync(cwd, { recursive: true, force: true });
              }
            }
          }),
        );
        failed += findings.length;
        failures.push(
          ...findings
            .sort((a, b) => a.index - b.index)
            .slice(0, 20)
            .map(({ case: input, expected, actual }) => ({ case: input, expected, actual })),
        );
      }
      return { cases, failures, failed };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
} satisfies PromiseCheck;
