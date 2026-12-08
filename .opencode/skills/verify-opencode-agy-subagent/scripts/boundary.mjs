#!/usr/bin/env node
import assert from "node:assert/strict"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { delimiter, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const work = process.cwd()
const scratch = resolve(process.argv[2])
assert.equal(work, join(scratch, "project"), "Run only inside the verification fixture")
const entry = join(work, ".opencode/plugins/antigravity-subagents/index.js")
const { default: plugin } = await import(pathToFileURL(entry))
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

const owners = new Map()
let tool
const ctx = {
  location: { directory: work },
  permission: { assert: async () => {} },
  storage: {
    get: async (key) => owners.get(key),
    set: async (key, value) => owners.set(key, value),
  },
  tool: { transform: (register) => register({ add: (definition) => { tool = definition } }) },
}
await plugin.setup(ctx)
assert.equal(tool.name, "subagent")
assert.ok(tool.output?.properties.sessionID, "Expected the tool output schema")
assert.deepEqual(tool.input.properties.agent.enum, ["general", "explore"])
const context = {
  sessionID: "fixture-parent",
  agent: "build",
  id: "fixture-tool-call",
  messageID: "fixture-message",
  signal: new AbortController().signal,
}
const run = (input, overrides) => tool.execute(
  { agent: "general", description: "Verification", prompt: "Reply OK", ...input },
  { ...context, ...overrides },
)
const invocations = () => readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line))
const good = JSON.stringify({ status: "SUCCESS", conversation_id: "verify-conversation-1", response: "OK" })
process.env.VERIFY_AGY_REPLY = good
assert.equal((await run()).output.sessionID, "verify-conversation-1")
const resume = { sessionID: "verify-conversation-1" }
assert.equal((await run(resume)).output.sessionID, resume.sessionID)
const before = invocations().length
await assert.rejects(run({ ...resume, agent: "explore" }), /sessionID does not belong/)
await assert.rejects(run(resume, { sessionID: "another-parent" }), /sessionID does not belong/)
ctx.location.directory = scratch
await assert.rejects(run(resume), /sessionID does not belong/)
ctx.location.directory = work
for (const sessionID of ["", "   ", "bad\0id"]) {
  await assert.rejects(run({ sessionID }), /Invalid sessionID/)
}
await assert.rejects(run({ sessionID: "unknown" }), /sessionID does not belong/)
await assert.rejects(run({ agent: "build" }), /Unsupported subagent/)
assert.equal(invocations().length, before, "A rejected call launched agy")
console.log("PASS ownership and invalid-input checks blocked every subprocess")

for (const [idx, prompt] of ["--version", "/agents"].entries()) {
  process.env.VERIFY_AGY_REPLY = JSON.stringify({
    status: "SUCCESS", conversation_id: `literal-prompt-${idx}`, response: "MODEL_REPLY",
  })
  assert.equal((await run({ agent: "explore", prompt })).output.response, "MODEL_REPLY")
  const { args, cwd } = invocations().at(-1)
  assert.equal(cwd, work)
  assert.ok(args.includes("--sandbox"))
  assert.ok(args.includes("--disable-slash-commands"))
  assert.ok(args.some((arg) => arg.startsWith("--print=") && arg.endsWith(`\n${prompt}`)))
  assert.ok(!args.includes(prompt) && !args.includes("--mode=accept-edits"))
}
assert.ok(invocations()[0].args.includes("--mode=accept-edits"))
console.log("PASS prompt delivery and agent arguments at the agy process boundary")

for (const [reply, expected] of [
  ["no JSON", /invalid JSON/],
  ["null", /invalid JSON/],
  ['{"status":"FAILED","error":"fixture failure"}', /did not succeed/],
  ['{"status":"SUCCESS","response":" ","conversation_id":"verify-empty"}', /empty response/],
  ['{"status":"SUCCESS","response":"OK"}', /without conversation_id/],
  ['{"status":"SUCCESS","response":"OK","conversation_id":"bad\\u0000id"}', /invalid conversation_id/],
]) {
  process.env.VERIFY_AGY_REPLY = reply
  await assert.rejects(run(), expected)
}
process.env.VERIFY_AGY_REPLY = good
process.env.VERIFY_AGY_EXIT = "1"
await assert.rejects(run(), /subprocess failed/)
assert.equal(owners.size, 3, "A failed reply got recorded")
console.log("PASS nonzero exit and malformed, failed, or empty replies")
