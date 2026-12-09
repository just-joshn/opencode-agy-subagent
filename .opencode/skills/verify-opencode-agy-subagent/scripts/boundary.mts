#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { Conversations } from "../../../plugins/antigravity-subagents/language-model.mts";
import type { AgentID, Effort } from "../../../plugins/antigravity-subagents/run-agy.mts";

const work = process.cwd();
const scratch = resolve(process.argv[2] ?? "");
assert.equal(work, join(scratch, "project"), "Run only inside the verification fixture");
const plugin = join(work, ".opencode/plugins/antigravity-subagents");
const {
  AGENT_HEADER,
  antigravityModel,
  KIND_HEADER,
  SESSION_HEADER,
}: typeof import("../../../plugins/antigravity-subagents/language-model.mts") = await import(
  pathToFileURL(join(plugin, "language-model.mts")).href
);
const bin = join(scratch, "fixture-bin");
const calls = join(scratch, "agy-calls.jsonl");
mkdirSync(bin);
writeFileSync(
  join(bin, "agy"),
  `#!/usr/bin/env node
const fs = require("node:fs")
const stdin = fs.readFileSync(0, "utf8")
fs.appendFileSync(process.env.VERIFY_AGY_CALLS, JSON.stringify({ args:process.argv.slice(2), cwd:process.cwd(), stdin }) + "\\n")
const big = Number(process.env.VERIFY_AGY_BIG || 0)
for (let i = 0; i < big; i++) {
  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: "verify-big", step_index: i, state: "DONE",
    step_type: "tool", tool_name: "read_file", tool_info: { parameters: {}, output: "x".repeat(1 << 20) } } }) + "\\n")
}
process.stdout.write(process.env.VERIFY_AGY_REPLY)
process.exitCode = Number(process.env.VERIFY_AGY_EXIT || 0)
`,
  { mode: 0o700 },
);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
process.env.VERIFY_AGY_CALLS = calls;

const stored = new Map<string, string>();
let quotaFailures = 0;
const conversations: Conversations = {
  get: async (session, agent) => stored.get(`${session}/${agent}`),
  set: async (session, agent, value) => {
    stored.set(`${session}/${agent}`, value);
  },
};
const readable = async () => [];
const model = (id: string) =>
  antigravityModel(id, {
    directory: work,
    conversations,
    readable,
    quotaFailed: () => quotaFailures++,
  });
const lines = (...events: unknown[]) =>
  events.map((event) => (typeof event === "string" ? event : JSON.stringify(event))).join("\n") +
  "\n";
const result = (fields: Record<string, unknown>) => ({
  event: "result",
  result: { conversation_id: "verify-1", ...fields },
});
const success = lines(result({ status: "SUCCESS", response: "OK" }));

interface TurnOptions {
  session?: string;
  kind?: string;
  history?: LanguageModelV3Prompt;
  id?: string;
  effort?: Effort;
}

async function turn(
  agent: AgentID,
  prompt: string,
  { session = "ses_fixture", kind = "primary", history = [], id, effort }: TurnOptions = {},
) {
  const defaults = {
    general: ["gemini-4-neon", "medium"],
    explore: ["gemini-4-hydrogen", "medium"],
  }[agent];
  const { stream } = await model(id ?? defaults[0]).doStream({
    prompt: [...history, { role: "user", content: [{ type: "text", text: prompt }] }],
    headers: { [SESSION_HEADER]: session, [KIND_HEADER]: kind, [AGENT_HEADER]: agent },
    providerOptions: { antigravity: { effort: id === undefined ? defaults[1] : effort } },
  });
  const parts = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return parts;
}
type Invocation = { args: string[]; cwd: string; stdin: string };
const invocation = () =>
  JSON.parse(readFileSync(calls, "utf8").trim().split("\n").at(-1)!) as Invocation;
const arg = (args: string[], flag: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const delivered = ({ stdin }: Invocation) =>
  (JSON.parse(stdin.trim()) as { message: { content: string } }).message.content;

process.env.VERIFY_AGY_REPLY = lines(
  "not json",
  { event: "init", conversation_id: "verify-1" },
  {
    event: "step_update",
    step_update: {
      conversation_id: "verify-1",
      step_index: 1,
      state: "DONE",
      step_type: "tool",
      tool_name: "read_file",
      tool_info: { parameters: { Path: "a" }, output: "1 lines" },
    },
  },
  {
    event: "step_update",
    step_update: {
      conversation_id: "verify-1",
      step_index: 2,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: "OK",
    },
  },
  result({ status: "SUCCESS", response: "OK", usage: { input_tokens: 3, output_tokens: 1 } }),
);
const parts = await turn("general", "Reply OK");
assert.deepEqual(
  parts.map(({ type }) => type),
  ["tool-call", "tool-result", "text-start", "text-delta", "text-end", "finish"],
);
assert.equal(parts.find((part) => part.type === "tool-call")?.providerExecuted, true);
const finish = parts.at(-1);
assert.ok(finish?.type === "finish");
assert.equal(finish.usage.inputTokens.total, 3);
assert.equal(stored.get("ses_fixture/general"), "verify-1");
await turn("general", "Again");
assert.equal(arg(invocation().args, "--conversation"), "verify-1");
await turn("general", "Titles never resume", { kind: "title" });
assert.ok(!invocation().args.includes("--conversation"));
const fresh = await turn("explore", "Next", {
  session: "ses_moved",
  history: [
    { role: "user", content: [{ type: "text", text: "First" }] },
    { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
  ],
});
assert.equal(fresh.at(-1)?.type, "finish");
assert.equal(
  delivered(invocation()),
  "Delegated task:\nuser:\nFirst\n\nassistant:\nEarlier answer\n\nuser:\nNext",
);
console.log("PASS streamed text, provider-executed tool rows, usage, and conversation resume");

writeFileSync(join(work, ".env"), "FIXTURE_SECRET=1\n");
writeFileSync(join(work, ".env.example"), "FIXTURE_SECRET=\n");
mkdirSync(join(work, "nested"), { recursive: true });
writeFileSync(join(work, "nested/.env.local"), "FIXTURE_SECRET=2\n");
const big = "x".repeat(1_200_000);
for (const [index, prompt] of ["--version", "/agents", big].entries()) {
  const done = await turn("explore", prompt, { session: `literal-${index}` });
  assert.equal(
    done.at(-1)?.type,
    "finish",
    JSON.stringify(done.find(({ type }) => type === "error")),
  );
  const call = invocation();
  const { args, cwd } = call;
  assert.equal(cwd, work);
  assert.equal(arg(args, "--model"), "gemini-4-hydrogen");
  assert.equal(arg(args, "--effort"), "medium");
  assert.equal(arg(args, "--agent"), "opencode-explore");
  assert.ok(
    args.includes("--sandbox") &&
      args.includes("--disable-slash-commands") &&
      args.includes("--mode=accept-edits"),
  );
  assert.equal(arg(args, "--input-format"), "stream-json");
  assert.equal(delivered(call), `Delegated task:\n${prompt}`);
  assert.ok(!args.some((value) => value.includes(prompt.slice(0, 64))));
  const settings = arg(args, "--settings");
  assert.ok(settings);
  const denied = (JSON.parse(settings) as { permissions: { deny: string[] } }).permissions.deny;
  assert.ok(
    denied.includes("read_file(.env)") && denied.includes("read_file(nested/.env.local)"),
    denied.join(", "),
  );
  assert.ok(!denied.includes("read_file(.env.example)"));
}
await turn("general", "Plan", { id: "gemini-pro-orchestrator" });
assert.equal(arg(invocation().args, "--model"), "gemini-pro-orchestrator");
assert.equal(arg(invocation().args, "--effort"), undefined);
console.log("PASS prompt delivery, secret files, and model arguments at the agy process boundary");

process.env.VERIFY_AGY_BIG = "17";
assert.equal((await turn("general", "Read a lot")).at(-1)?.type, "finish");
delete process.env.VERIFY_AGY_BIG;

for (const [reply, expected, exit] of [
  [lines("no JSON"), /agy exited without a result/],
  [
    lines(result({ status: "ERROR", error: "fixture failure" })),
    /Antigravity general: fixture failure/,
    1,
  ],
  [
    lines(result({ status: "SUCCESS", response: " ", denied_actions: [{ action: "write_file" }] })),
    /denied write_file/,
  ],
  [
    lines(
      result({
        status: "SUCCESS",
        response: "I will read .env now.",
        denied_actions: [{ action: "read_file" }],
      }),
    ),
    /denied read_file.*I will read \.env now\./s,
  ],
  [
    lines(result({ status: "ERROR", error: "You have exhausted your quota on this model." })),
    /exhausted your quota/,
    1,
  ],
  [success, /agy exited with 7/, 7],
  ["", /agy exited with 1/, 1],
] as const) {
  process.env.VERIFY_AGY_REPLY = reply;
  process.env.VERIFY_AGY_EXIT = String(exit ?? 0);
  const failed = await turn("general", "Fail", { session: "ses_failure" });
  const error = failed.find((part) => part.type === "error")?.error;
  assert.match(error instanceof Error ? error.message : "", expected);
  assert.ok(!failed.some(({ type }) => type === "finish"), `${expected} still finished`);
}
assert.equal(quotaFailures, 1, "Only the quota failure cleared the quota reading");
for (const [id, agent, expected] of [
  ["gemini-4-carbon", "build", /run only for the General and Explore subagents/],
  ["gemini-4-carbon", undefined, /run only for the General and Explore subagents/],
] as const) {
  await assert.rejects(
    async () =>
      antigravityModel(id, { directory: work, conversations, readable, quotaFailed() {} }).doStream(
        {
          prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
          headers: agent === undefined ? {} : { [AGENT_HEADER]: agent },
        },
      ),
    expected,
  );
}
console.log(
  "PASS nonzero exit, large output, malformed, failed, denied, or empty replies, and other agents",
);
