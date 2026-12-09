// Bound: every query of up to 3 characters from ALPHABET, the length boundaries, every argument shape below, every file PLACE, and 99 to 101 matches or 64 KiB of output.
import { spawn, execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { failures, type PromiseCheck } from "../lib/plugin.mts";

type Reply = { id: number; result?: { isError?: boolean; content: { text: string }[] } };
type SearchResult = { matches: string[]; truncated: boolean };

const ALPHABET = ["a", "\0", "\r", "\n", "\t", "🙂", "\uD800", "-", "*"];
const NEEDLE = "NEEDLE_7Q";
const PLACES = {
  "visible.txt": "match",
  "dir/visible.txt": "match",
  "node_modules/pkg/visible.txt": "match",
  ".hidden.txt": "skip",
  ".hidden/inner.txt": "skip",
  "dir/.hidden/inner.txt": "skip",
  "ignored.log": "skip",
  "ignored-dir/inner.txt": "skip",
  "link-to-file.txt": "skip",
  "link-to-dir/visible.txt": "skip",
  "link-outside.txt": "skip",
  "-dash.txt": "match",
};

function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verify-search-")));
  const work = join(root, "workspace");
  const server = join(work, ".agents/plugins/local-search/search-mcp.mts");
  mkdirSync(dirname(server), { recursive: true });
  writeFileSync(join(root, "outside.txt"), `${NEEDLE} outside\n`);
  execFileSync("git", ["init", "-q"], { cwd: work });
  writeFileSync(join(work, ".gitignore"), "*.log\nignored-dir/\n");
  for (const [path, verdict] of Object.entries(PLACES)) {
    const absolute = join(work, path);
    if (path !== "link-to-dir/visible.txt") mkdirSync(dirname(absolute), { recursive: true });
    if (path === "link-to-file.txt") symlinkSync(join(work, "dir/visible.txt"), absolute);
    else if (path === "link-to-dir/visible.txt") symlinkSync(join(work, "dir"), dirname(absolute));
    else if (path === "link-outside.txt") symlinkSync(join(root, "outside.txt"), absolute);
    else writeFileSync(absolute, `first line\n${NEEDLE} in ${path} ${verdict}\n`);
  }
  return { root, work, server };
}

async function talk(serverPath: string, cwd: string, requests: ReturnType<typeof call>[]) {
  const child = spawn(process.execPath, [serverPath], { cwd, stdio: ["pipe", "pipe", "inherit"] });
  const replies = new Map<number, Reply>();
  let buffered = "";
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop()!;
      for (const line of lines) {
        const reply: Reply = JSON.parse(line);
        replies.set(reply.id, reply);
      }
      if (replies.size === requests.length) resolve();
    });
    child.on("close", () => resolve());
  });
  child.stdin.end(requests.map((request) => JSON.stringify(request)).join("\n") + "\n");
  await done;
  child.kill();
  return replies;
}

const call = (id: number, args: unknown) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "search_workspace", ...(args === "omit" ? {} : { arguments: args }) },
});
const valid = (args: { query?: unknown } | string | null) => {
  if (
    args === null ||
    typeof args !== "object" ||
    Object.keys(args).length !== 1 ||
    typeof args.query !== "string"
  )
    return false;
  const length = Array.from(args.query).length;
  return length >= 1 && length <= 256 && !/[\0\r\n]/.test(args.query);
};
const snapshot = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(
      (entry) =>
        `${join(entry.parentPath, entry.name)}:${readFileSync(join(entry.parentPath, entry.name), "utf8")}`,
    )
    .sort()
    .join("\n");

export default {
  id: "search",
  promise:
    "search_workspace accepts exactly one single-line query of 1 to 256 characters, and returns at most 100 matching lines, flagged when cut short, only from visible, non-ignored, non-symlinked files inside the workspace, without changing any file.",
  harm: "A leaky search shows Explore hidden or ignored files, or files outside the workspace, and a broken validator lets malformed input reach ripgrep.",
  covers: [".agents/plugins/local-search/search-mcp.mts"],
  async check(code) {
    const bad = failures();
    let cases = 0;
    const { root, work, server } = workspace();
    copyFileSync(join(code, ".agents/plugins/local-search/search-mcp.mts"), server);
    try {
      const shapes = [
        {},
        { query: 5 },
        { query: "a", extra: 1 },
        null,
        "omit",
        { query: ["a"] },
        { query: "" },
      ];
      const queries = [""];
      for (let length = 1; length <= 3; length++) {
        for (const query of queries.filter((query) => Array.from(query).length === length - 1))
          for (const char of ALPHABET) queries.push(query + char);
      }
      for (const [count, unit] of [
        [255, "a"],
        [256, "a"],
        [257, "a"],
        [256, "🙂"],
        [257, "🙂"],
        [128, "\uD800"],
      ] as const)
        queries.push(unit.repeat(count));
      queries.push(`${"a".repeat(255)}🙂`, `${"a".repeat(256)}🙂`);
      const argsList = [...shapes, ...queries.map((query) => ({ query }))];
      const before = snapshot(work);
      const replies = await talk(
        server,
        root,
        argsList.map((args, id) => call(id + 1, args)),
      );
      for (const [index, args] of argsList.entries()) {
        cases++;
        const reply = replies.get(index + 1);
        const accepted = reply?.result && !reply.result.isError;
        if (!reply) bad.add({ case: args, expected: "a reply", actual: "none" }, "no reply");
        else if (accepted !== valid(args))
          bad.add(
            {
              case: args,
              expected: valid(args) ? "accepted" : "rejected",
              actual: JSON.stringify(reply).slice(0, 200),
            },
            valid(args) ? "a valid query was rejected" : "an invalid query was accepted",
          );
      }

      cases++;
      const found = await talk(server, root, [call(1, { query: NEEDLE })]);
      const { matches }: SearchResult = JSON.parse(found.get(1)!.result!.content[0].text);
      const files = matches.map((line) => line.split(":")[0].replace(/^\.\//, "")).sort();
      const want = Object.entries(PLACES)
        .filter(([, verdict]) => verdict === "match")
        .map(([path]) => path)
        .sort();
      for (const file of files)
        if (!want.includes(file))
          bad.add(
            { case: file, expected: "not returned", actual: "returned" },
            "returned a hidden, ignored, symlinked, or outside file",
          );
      for (const file of want)
        if (!files.includes(file))
          bad.add({ case: file, expected: "returned", actual: "missing" }, "missed a visible file");
      for (const line of matches)
        if (!/^\.\/[^:]+:2:NEEDLE_7Q in /.test(line))
          bad.add(
            { case: line, expected: "./path:2:text", actual: line },
            "a match line is malformed",
          );

      for (const [count, width] of [
        [99, 10],
        [100, 10],
        [101, 10],
        [1000, 120],
      ]) {
        cases++;
        writeFileSync(
          join(work, "many.txt"),
          Array.from({ length: count }, (_, i) => `MANY_${width} ${i} ${"x".repeat(width)}`).join(
            "\n",
          ) + "\n",
        );
        const reply = await talk(server, root, [call(1, { query: `MANY_${width}` })]);
        const result: SearchResult = JSON.parse(reply.get(1)!.result!.content[0].text);
        const bytes = count * (width + 25);
        const cut = count > 100 || bytes > 64 * 1024;
        if (result.matches.length !== Math.min(count, 100) || result.truncated !== cut) {
          bad.add(
            {
              case: `${count} matching lines of ${width}+ chars`,
              expected: { matches: Math.min(count, 100), truncated: cut },
              actual: { matches: result.matches.length, truncated: result.truncated },
            },
            "match limit or truncation flag is wrong",
          );
        }
      }
      rmSync(join(work, "many.txt"));
      cases++;
      if (snapshot(work) !== before)
        bad.add(
          { case: "all searches", expected: "workspace unchanged", actual: "changed" },
          "search changed the workspace",
        );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
