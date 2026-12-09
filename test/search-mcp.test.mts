import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const server = join(workspace, ".agents/plugins/local-search/search-mcp.mts");
const tool = "search_workspace";

function exchange(messages: readonly string[], path = process.env.PATH) {
  const child = spawnSync(process.execPath, [server], {
    input: messages.join("\n") + "\n",
    encoding: "utf8",
    env: { ...process.env, PATH: path },
    timeout: 15_000,
  });
  if (child.error) throw child.error;
  if (child.status !== 0)
    throw new Error(`Search server exited with ${child.status}: ${child.stderr}`);
  return child.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function request(id: number | string, method: string, params?: unknown) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function search(id: number, query: unknown) {
  return request(id, "tools/call", { name: tool, arguments: { query } });
}

function assertMatches(reply: unknown, id: number, matches: string[], truncated = false) {
  assert.partialDeepStrictEqual(reply, {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text" }] },
  });
  const { result } = reply as { result: { content: [{ text: string }] } };
  assert.deepEqual(JSON.parse(result.content[0].text), { matches, truncated });
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(workspace, "search-fixture-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, marker: `[${randomUUID()}]` };
}

test("an MCP client can initialize, ping, and discover the workspace search tool", () => {
  const replies = exchange([
    request("init", "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    }),
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    request(0, "ping"),
    request(1, "tools/list"),
    request(2, "not-a-method"),
  ]);

  assert.equal(replies.length, 4);
  assert.partialDeepStrictEqual(replies[0], {
    jsonrpc: "2.0",
    id: "init",
    result: {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "local-search" },
    },
  });
  assert.deepEqual(replies[1], { jsonrpc: "2.0", id: 0, result: {} });
  assert.partialDeepStrictEqual(replies[2], {
    jsonrpc: "2.0",
    id: 1,
    result: {
      tools: [
        {
          name: tool,
          inputSchema: {
            type: "object",
            properties: { query: { type: "string", minLength: 1, maxLength: 256 } },
            required: ["query"],
            additionalProperties: false,
          },
        },
      ],
    },
  });
  assert.partialDeepStrictEqual(replies[3], { jsonrpc: "2.0", id: 2, error: { code: -32601 } });
});

test("malformed JSON gets a parse error without preventing the next reply", () => {
  const replies = exchange(['{"jsonrpc":', request(1, "ping")]);
  assert.equal(replies.length, 2);
  assert.partialDeepStrictEqual(replies[0], { jsonrpc: "2.0", id: null, error: { code: -32700 } });
  assert.deepEqual(replies[1], { jsonrpc: "2.0", id: 1, result: {} });
});

test("invalid tool calls return MCP errors", () => {
  const calls = [
    undefined,
    { name: "unknown", arguments: { query: "text" } },
    { name: tool },
    { name: tool, arguments: { query: 123 } },
    { name: tool, arguments: { query: "text", extra: true } },
    ...["", "😀".repeat(257), "a\nb", "a\rb", "a\0b"].map((query) => ({
      name: tool,
      arguments: { query },
    })),
  ];
  const replies = exchange(calls.map((params, id) => request(id, "tools/call", params)));
  assert.equal(replies.length, calls.length);
  for (const [id, reply] of replies.entries()) {
    assert.partialDeepStrictEqual(reply, { jsonrpc: "2.0", id, result: { isError: true } });
  }
});

test("search returns literal matches with file and line, skipping hidden and ignored files", async (t) => {
  const { dir, marker } = await fixture(t);
  const file = join(dir, "visible.txt");
  const match = `found ${marker} here`;
  await writeFile(file, `before\n${match}\nafter\n`);
  await writeFile(join(dir, ".hidden.txt"), `${marker}\n`);
  await writeFile(join(dir, ".gitignore"), "ignored.txt\n");
  await writeFile(join(dir, "ignored.txt"), `${marker}\n`);
  const absent = `${"😀".repeat(218)}${marker}`;

  const replies = exchange([search(1, marker), search(2, absent)]);
  assert.equal(replies.length, 2);
  assertMatches(replies[0], 1, [`./${relative(workspace, file)}:2:${match}`]);
  assertMatches(replies[1], 2, []);
});

test("search reports truncation after the first 100 matches", async (t) => {
  const { dir, marker } = await fixture(t);
  const file = join(dir, "many.txt");
  const lines = Array.from({ length: 101 }, (_, i) => `${marker} occurrence ${i + 1}`);
  await writeFile(file, lines.join("\n") + "\n");

  const replies = exchange([search(1, marker)]);
  assert.equal(replies.length, 1);
  assertMatches(
    replies[0],
    1,
    lines.slice(0, 100).map((line, i) => `./${relative(workspace, file)}:${i + 1}:${line}`),
    true,
  );
});

test("search truncates oversized output at a complete line even below 100 matches", async (t) => {
  const { dir, marker } = await fixture(t);
  const nested = join(dir, ...Array.from({ length: 5 }, () => "x".repeat(150)));
  await mkdir(nested, { recursive: true });
  const file = join(nested, "large.txt");
  const lines = Array.from({ length: 99 }, (_, i) => `${marker} occurrence ${i + 1}`);
  await writeFile(file, lines.join("\n") + "\n");
  let bytes = 0;
  const complete = lines
    .map((line, i) => `./${relative(workspace, file)}:${i + 1}:${line}`)
    .filter((line) => (bytes += Buffer.byteLength(line + "\n")) <= 64 * 1024);

  const replies = exchange([search(1, marker)]);
  assert.equal(replies.length, 1);
  assertMatches(replies[0], 1, complete, true);
});

test("search returns an MCP error when ripgrep is unavailable", async (t) => {
  const { dir, marker } = await fixture(t);
  const replies = exchange([search(1, marker)], dir);
  assert.equal(replies.length, 1);
  assert.partialDeepStrictEqual(replies[0], { jsonrpc: "2.0", id: 1, result: { isError: true } });
});
