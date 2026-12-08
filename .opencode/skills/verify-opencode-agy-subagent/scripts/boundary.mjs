#!/usr/bin/env node
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const work = process.cwd()
const scratch = resolve(process.argv[2])
assert.equal(work, join(scratch, "project"), "Run only inside the verification fixture")
const plugin = join(work, ".opencode/plugins/antigravity-subagents")
const { AGENT_HEADER, antigravityModel, KIND_HEADER, SESSION_HEADER } = await import(pathToFileURL(join(plugin, "language-model.mjs")))
const bin = join(scratch, "fixture-bin")
const calls = join(scratch, "agy-calls.jsonl")
mkdirSync(bin)
writeFileSync(join(bin, "agy"), `#!/usr/bin/env node
const fs = require("node:fs")
fs.appendFileSync(process.env.VERIFY_AGY_CALLS, JSON.stringify({ args:process.argv.slice(2), cwd:process.cwd() }) + "\\n")
process.stdout.write(process.env.VERIFY_AGY_REPLY)
process.exitCode = Number(process.env.VERIFY_AGY_EXIT || 0)
`, { mode: 0o700 })
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`
process.env.VERIFY_AGY_CALLS = calls

const stored = new Map()
let quotaFailures = 0
const conversations = { get: async (key) => stored.get(key), set: async (key, value) => stored.set(key, value) }
const model = (id) => antigravityModel(id, { directory: work, conversations, quotaFailed: () => quotaFailures++ })
const lines = (...events) => events.map((event) => (typeof event === "string" ? event : JSON.stringify(event))).join("\n") + "\n"
const result = (fields) => ({ event: "result", result: { conversation_id: "verify-1", ...fields } })

const DEFAULTS = { general: ["gemini-4-neon", "medium"], explore: ["gemini-4-hydrogen", "medium"] }

async function turn(agent, prompt, { session = "ses_fixture", kind = "primary", history = [] } = {}) {
  const [id, effort] = DEFAULTS[agent]
  const { stream } = await model(id).doStream({
    prompt: [...history, { role: "user", content: [{ type: "text", text: prompt }] }],
    headers: { [SESSION_HEADER]: session, [KIND_HEADER]: kind, [AGENT_HEADER]: agent },
    providerOptions: { antigravity: { effort } },
  })
  const parts = []
  for await (const part of stream) parts.push(part)
  return parts
}
const invocations = () => readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line))
const arg = (args, flag) => args[args.indexOf(flag) + 1]

process.env.VERIFY_AGY_REPLY = lines(
  "not json",
  { event: "init", conversation_id: "verify-1" },
  { event: "step_update", step_update: { conversation_id: "verify-1", step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "a" }, output: "1 lines" } } },
  { event: "step_update", step_update: { conversation_id: "verify-1", step_index: 2, state: "ACTIVE", step_type: "agent_response", text_delta: "OK" } },
  result({ status: "SUCCESS", response: "OK", usage: { input_tokens: 3, output_tokens: 1 } }),
)
const parts = await turn("general", "Reply OK")
assert.deepEqual(parts.map(({ type }) => type),
  ["stream-start", "tool-call", "tool-result", "text-start", "text-delta", "text-end", "finish"].filter((type) => type !== "stream-start"))
assert.equal(parts.find(({ type }) => type === "tool-call").providerExecuted, true)
assert.equal(parts.at(-1).usage.inputTokens.total, 3)
assert.equal(stored.get("ses_fixture"), "verify-1")
await turn("general", "Again")
assert.equal(arg(invocations().at(-1).args, "--conversation"), "verify-1")
await turn("general", "Titles never resume", { kind: "title" })
assert.ok(!invocations().at(-1).args.includes("--conversation"))
const fresh = await turn("explore", "Next", {
  session: "ses_moved",
  history: [
    { role: "user", content: [{ type: "text", text: "First" }] },
    { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
  ],
})
assert.equal(fresh.at(-1).type, "finish")
assert.equal(invocations().at(-1).args.at(-1), "--print=Delegated task:\nuser:\nFirst\n\nassistant:\nEarlier answer\n\nuser:\nNext")
console.log("PASS streamed text, provider-executed tool rows, usage, and conversation resume")

for (const [index, prompt] of ["--version", "/agents"].entries()) {
  await turn("explore", prompt, { session: `literal-${index}` })
  const { args, cwd } = invocations().at(-1)
  assert.equal(cwd, work)
  assert.equal(arg(args, "--model"), "gemini-4-hydrogen")
  assert.equal(arg(args, "--effort"), "medium")
  assert.equal(arg(args, "--agent"), "opencode-explore")
  assert.ok(args.includes("--sandbox") && args.includes("--disable-slash-commands") && args.includes("--mode=accept-edits"))
  assert.equal(args.at(-1), `--print=Delegated task:\n${prompt}`)
  assert.ok(!args.includes(prompt))
}
console.log("PASS prompt delivery and pinned arguments at the agy process boundary")

for (const [reply, expected, exit] of [
  [lines("no JSON"), /agy exited without a result/],
  [lines(result({ status: "ERROR", error: "fixture failure" })), /Antigravity general: fixture failure/, 1],
  [lines(result({ status: "SUCCESS", response: " ", denied_actions: [{ action: "write_file" }] })), /denied write_file/],
  [lines(result({ status: "ERROR", error: "You have exhausted your quota on this model." })), /exhausted your quota/, 1],
  ["", /agy exited with 1/, 1],
]) {
  process.env.VERIFY_AGY_REPLY = reply
  process.env.VERIFY_AGY_EXIT = String(exit ?? 0)
  const failed = await turn("general", "Fail", { session: "ses_failure" })
  const error = failed.find(({ type }) => type === "error")
  assert.match(error?.error.message ?? "", expected)
  assert.ok(!failed.some(({ type }) => type === "finish"))
}
assert.equal(quotaFailures, 1, "Only the quota failure cleared the quota reading")
await assert.rejects(
  antigravityModel("gemini-4-carbon", { directory: work, conversations, quotaFailed() {} }).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
    headers: { [AGENT_HEADER]: "build" },
  }),
  /run only for the General and Explore subagents/,
)
console.log("PASS nonzero exit, malformed, failed, denied, or empty replies, and other agents")
