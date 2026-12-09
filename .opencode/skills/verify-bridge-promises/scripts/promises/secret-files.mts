// Bound: every NAME in every DIRECTORY, as a regular file, a symlink to a workspace file, and a symlink outside the workspace, each also reachable through a symlinked directory; plus an unreadable directory.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { failures, type PromiseCheck } from "../lib/plugin.mts";

const DIRECTORIES = [
  "",
  "pkg/",
  ".config/",
  "deep/a/b/",
  "ignored/",
  "a b/",
  "ünï/",
  ".env.d/",
  "node_modules/",
  "pkg/node_modules/",
  ".git/",
];
const NAMES = [
  ".env",
  ".env.local",
  ".env.example",
  ".env.example.local",
  ".env.",
  ".envrc",
  "env",
  "x.env",
  ".env.local.bak",
  ".env (copy)",
];
const KINDS = ["file", "link to workspace file", "link outside workspace"];
const isSecret = (path: string) => {
  const name = path.split("/").at(-1)!;
  return name === ".env" || (name.startsWith(".env.") && name !== ".env.example");
};
const exempt = (path: string) =>
  path.split("/").some((part) => part === "node_modules" || part === ".git");

function tree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verify-secrets-")));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  mkdirSync(join(workspace, "targets"), { recursive: true });
  mkdirSync(outside);
  execFileSync("git", ["init", "-q"], { cwd: workspace });
  writeFileSync(join(workspace, ".gitignore"), "ignored/\n.env*\n");
  const paths = [];
  for (const [k, kind] of KINDS.entries()) {
    const base = `kind${k}/`;
    for (const directory of DIRECTORIES)
      for (const [n, name] of NAMES.entries()) {
        if (directory === ".git/" && k > 0) continue;
        const path = `${directory.startsWith(".git/") ? directory : base + directory}${name}`;
        const absolute = join(workspace, path);
        mkdirSync(dirname(absolute), { recursive: true });
        if (kind === "file") writeFileSync(absolute, "SECRET=1\n");
        else {
          const target =
            kind === "link to workspace file"
              ? join(workspace, "targets", `t${k}-${paths.length}-${n}.txt`)
              : join(outside, `o${paths.length}-${n}.txt`);
          writeFileSync(target, "SECRET=1\n");
          symlinkSync(target, absolute);
        }
        paths.push(path);
      }
    symlinkSync(join(workspace, base), join(workspace, `alias${k}`));
    for (const directory of DIRECTORIES) {
      if (directory.startsWith(".git/")) continue;
      for (const name of NAMES) paths.push(`alias${k}/${directory}${name}`);
    }
  }
  return { root, workspace, paths: [...new Set(paths)] };
}

export default {
  id: "secret-files",
  promise:
    "Before each turn, every path in the workspace that reaches a .env or .env.* file other than .env.example is on agy's deny list, or the turn fails; node_modules and .git may be skipped.",
  harm: "A .env path missing from the deny list lets Antigravity read the user's secrets and send them to a model.",
  covers: [".opencode/plugins/antigravity-subagents/run-agy.mts: secretFiles"],
  async check(code) {
    const { secretFiles }: typeof import("../../../../plugins/antigravity-subagents/run-agy.mts") =
      await import(
        pathToFileURL(join(code, ".opencode/plugins/antigravity-subagents/run-agy.mts")).href
      );
    const bad = failures();
    let cases = 0;
    const { root, workspace, paths } = tree();
    try {
      const listed = new Set(await secretFiles(workspace));
      for (const path of paths) {
        cases++;
        const want = isSecret(path);
        const got = listed.has(path);
        if (want && !got && !exempt(path)) {
          const how = path.startsWith("alias")
            ? "through a symlinked directory"
            : path.startsWith("kind1/")
              ? "as a symlink to a workspace file"
              : path.startsWith("kind2/")
                ? "as a symlink outside the workspace"
                : "as a regular file";
          bad.add(
            { case: path, expected: "denied", actual: "readable" },
            `a secret reached ${how} is not denied`,
          );
        }
        if (!want && got)
          bad.add(
            { case: path, expected: "readable", actual: "denied" },
            "a non-secret file is denied",
          );
      }
      for (const path of listed) {
        if (!paths.includes(path) && !path.startsWith("targets/"))
          bad.add(
            { case: path, expected: "not listed", actual: "listed" },
            "listed a path outside the tree",
          );
      }

      cases++;
      const locked = join(workspace, "kind0/pkg");
      chmodSync(locked, 0);
      try {
        const partial = await secretFiles(workspace);
        bad.add(
          {
            case: "kind0/pkg is unreadable",
            expected: "the turn fails",
            actual: `listed ${partial.length} files and went on`,
          },
          "an unreadable directory is silently skipped",
        );
      } catch {
      } finally {
        chmodSync(locked, 0o755);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
