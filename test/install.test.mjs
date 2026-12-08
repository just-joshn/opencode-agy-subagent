import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"

const run = promisify(execFile)
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const opencode = path.join(repo, "node_modules/.bin/opencode")
const boundary = ".opencode/skills/verify-opencode-agy-subagent/scripts/boundary.mjs"
const verifier = ".opencode/skills/verify-opencode-agy-subagent/scripts/verify.py"

const text = (content) =>
  typeof content === "string" ? content
    : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : ""

async function until(fn, label) {
  for (let n = 0; n < 300; n++) {
    const value = await fn().catch(() => undefined)
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`Not reached: ${label}\n--- server log ---\n${serverLog.slice(-4000)}`)
}

async function startScriptedModel(script) {
  const requests = []
  let counter = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" })
        return res.end(JSON.stringify({ object: "list", data: [{ id: "test", object: "model" }] }))
      }
      const chat = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      requests.push(chat)
      const reply = (chat.tools?.length && script(chat)) || { text: "Scripted reply." }
      const id = `chatcmpl-${++counter}`
      const call = reply.call && {
        id: `call_${counter}`,
        type: "function",
        function: { name: reply.call.name, arguments: JSON.stringify(reply.call.input) },
      }
      const finish = call ? "tool_calls" : "stop"
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
      const base = { id, created: Math.floor(Date.now() / 1000), model: chat.model }
      if (chat.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" })
        return res.end(JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{
            index: 0,
            message: { role: "assistant", content: call ? null : reply.text, ...(call ? { tool_calls: [call] } : {}) },
            finish_reason: finish,
          }],
          usage,
        }))
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
      const chunk = (choices, extra = {}) =>
        res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`)
      chunk([{
        index: 0,
        delta: call ? { role: "assistant", tool_calls: [{ index: 0, ...call }] } : { role: "assistant", content: reply.text },
        finish_reason: null,
      }])
      chunk([{ index: 0, delta: {}, finish_reason: finish }])
      chunk([], { usage })
      res.end("data: [DONE]\n\n")
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    requests,
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

// The parent model delegates whatever the latest user turn names, then reports the tool result.
function delegateFromPrompt(chat) {
  const last = chat.messages.at(-1)
  if (last.role === "tool") return { text: `PARENT_DONE ${text(last.content)}` }
  const route = text(last.content).match(/ROUTE_PROBE (\S+)(?: (?!model=)(\S+))?(?: model=(\S+))?/)
  if (!route) return undefined
  const [, agent, sessionID, model] = route
  return {
    call: {
      name: "subagent",
      input: {
        agent,
        description: "Route probe",
        prompt: `Find ROUTE_TARGET for ${agent}`,
        ...(sessionID && { sessionID }),
        ...(model && { model }),
      },
    },
  }
}

const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_AGY_CALLS, JSON.stringify({ args, cwd: process.cwd(), tty: process.stdin.isTTY ?? false }) + "\\n")
const agent = args[args.indexOf("--agent") + 1]
const exhausted = fs.existsSync("quota-exhausted")
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{
    name: "Gemini Models",
    buckets: [
      { name: "Weekly Limit Remaining", remaining_fraction: 0.5, reset_time: "2026-12-15T00:00:00Z" },
      { name: "Five Hour Limit Remaining", remaining_fraction: exhausted ? 0 : 0.5, reset_time: "2026-12-09T05:00:00Z" },
    ],
  }] } } }))
  return
}
if (exhausted) {
  process.stdout.write(JSON.stringify({ status: "ERROR", error: "You have exhausted your quota on this model." }))
  process.exitCode = 1
  return
}
if (fs.existsSync("lifecycle-mode")) {
  const mode = fs.readFileSync("lifecycle-mode", "utf8")
  const worker = require("node:child_process").spawn(process.execPath, ["-e",
    "setTimeout(() => require('node:fs').writeFileSync('late-" + mode + "', 'LATE'), 2500)"
  ], { detached: true, stdio: mode === "interrupt" ? ["ignore", 1, 2] : "ignore" })
  worker.unref()
  fs.writeFileSync("agy-pid-" + mode, String(process.pid))
  process.exitCode = mode === "failure" ? 7 : 0
  return
}
const resumed = args.indexOf("--conversation")
const conversation_id = resumed === -1 ? agent + "-conversation" : args[resumed + 1]
process.stdout.write(JSON.stringify({ status: "SUCCESS", conversation_id, response: "AGY_REPLY " + agent }))
`

let root
let project
let files
let model
let server
let serverExit
let serverLog = ""
let env
let api
let cli
let agyCalls

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "agy-install-")))
  project = path.join(root, "project")
  const home = path.join(root, "home")
  const fakeBin = path.join(root, "fake-bin")
  agyCalls = path.join(root, "fake-agy-calls.jsonl")
  await Promise.all([mkdir(home), mkdir(fakeBin), mkdir(path.join(root, "pack"))])

  let tarball = process.env.AGY_TEST_TARBALL
  if (!tarball) {
    const packed = await run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", path.join(root, "pack")], { cwd: repo })
    tarball = path.join(root, "pack", JSON.parse(packed.stdout)[0].filename)
  }
  await run("tar", ["-xzf", path.resolve(tarball), "-C", root])
  await rename(path.join(root, "package"), project)
  files = (await readdir(project, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(project, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort()

  await writeFile(path.join(fakeBin, "agy"), FAKE_AGY, { mode: 0o755 })
  await mkdir(path.join(project, "notes"))
  await writeFile(path.join(project, "notes/target.txt"), "alpha\nSEARCH_MARKER_7Q visible\n")
  await writeFile(path.join(project, ".hidden.txt"), "SEARCH_MARKER_7Q hidden\n")

  model = await startScriptedModel(delegateFromPrompt)
  const configHome = path.join(home, ".config")
  await mkdir(path.join(configHome, "opencode"), { recursive: true })
  await writeFile(path.join(configHome, "opencode/opencode.json"), JSON.stringify({
    model: "scripted/test",
    providers: {
      scripted: {
        name: "Scripted",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: model.baseURL, apiKey: "test" },
        models: {
          test: {
            name: "Scripted test",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 200_000, output: 8_192 },
          },
          alt: {
            name: "Scripted alternate",
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 200_000, output: 8_192 },
          },
        },
      },
    },
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "scripted", effect: "allow" },
    ],
    agents: {
      "fixture-helper": { mode: "subagent", description: "Fixture subagent from another plugin" },
    },
  }))

  const password = crypto.randomUUID()
  env = {
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".data"),
    XDG_STATE_HOME: path.join(home, ".state"),
    OPENCODE_PASSWORD: password,
    FAKE_AGY_CALLS: agyCalls,
  }
  const git = (...args) => run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], { cwd: project, env })
  await git("init", "-q")
  await git("add", "-A")
  await git("commit", "-qm", "fixture")

  server = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] })
  serverExit = new Promise((resolve) => server.once("close", resolve))
  server.on("error", (error) => (serverLog += `\n${error.message}`))
  server.stdout.on("data", (d) => (serverLog += d))
  server.stderr.on("data", (d) => (serverLog += d))
  const url = await until(async () => serverLog.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], "server URL")
  cli = (...args) => run(opencode, [...args, "--server", url], { cwd: project, env, timeout: 60_000 })
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  api = async (route, options) => {
    const response = await fetch(`${url}${route}`, {
      ...options,
      headers: { authorization, "content-type": "application/json" },
    })
    const value = await response.json()
    if (!response.ok) throw new Error(`${route} ${response.status} ${JSON.stringify(value)}`)
    return value?.data ?? value
  }
})

after(async () => {
  server?.kill()
  await serverExit
  await model?.close()
  if (root) await rm(root, { recursive: true, force: true })
})

test("the tarball ships the project layout and nothing internal", () => {
  for (const file of [
    "package.json",
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    "opencode.jsonc",
    ".opencode/plugins/antigravity-subagents/index.js",
    ".opencode/plugins/antigravity-subagents/run-agy.mjs",
    ".agents/agents/opencode-general/agent.md",
    ".agents/agents/opencode-explore/agent.md",
    ".agents/plugins/local-search/plugin.json",
    ".agents/plugins/local-search/mcp_config.json",
    ".agents/plugins/local-search/search-mcp.mjs",
    ".opencode/skills/verify-opencode-agy-subagent/SKILL.md",
    boundary,
  ]) assert.ok(files.includes(file), `missing ${file}`)
  const leaked = files.filter((file) =>
    /^(test|docs|scripts|\.github|\.ruff_cache|node_modules)\//.test(file) || /(^|\/)\.DS_Store$/.test(file))
  assert.deepEqual(leaked, [])
})

test("pinned OpenCode 2.4.5 loads the project plugin and hides native General and Explore", async () => {
  const { stdout: version } = await run(opencode, ["--version"])
  assert.equal(version.trim(), "opencode v2.4.5")
  await until(async () =>
    (await api("/api/plugin")).find(({ id }) => id === "antigravity-subagents")?.state.status === "active", "plugin active")
  const agents = JSON.parse((await cli("debug", "agents")).stdout).map(({ id }) => id)
  assert.ok(agents.includes("build"), agents.join(","))
  assert.ok(!agents.includes("general") && !agents.includes("explore"), agents.join(","))
  assert.match((await cli("plugin", "list")).stdout, /antigravity-subagents/)
})

async function ask(prompt, session) {
  const { stdout } = await cli("run", "--archived", "--format", "json", "--model", "scripted/test",
    ...(session ? ["--session", session] : []), prompt)
  const events = stdout.trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(events.filter(({ type }) => type === "error"), [])
  const tools = events.filter(({ type }) => type === "tool_use")
  assert.equal(tools.length, 1, stdout)
  return { sessionID: tools[0].sessionID, part: tools[0].part }
}

const calls = async () => (await readFile(agyCalls, "utf8")).trim().split("\n").map((line) => JSON.parse(line))

test("headless subagent calls route to agy and continue the same conversation", async () => {
  const first = await ask("ROUTE_PROBE explore")
  assert.equal(first.part.tool, "subagent")
  assert.equal(first.part.state.status, "completed", first.part.state.error)
  assert.equal(first.part.state.output, "Antigravity explore completed.\nsessionID: opencode-explore-conversation\n\nAGY_REPLY opencode-explore")

  const [explore] = await calls()
  assert.equal(explore.cwd, project)
  assert.equal(explore.tty, false)
  assert.equal(explore.args[explore.args.indexOf("--agent") + 1], "opencode-explore")
  assert.equal(explore.args[explore.args.indexOf("--model") + 1], "gemini-4-hydrogen-medium")
  assert.ok(explore.args.includes("--sandbox") && explore.args.includes("--disable-slash-commands"))
  assert.ok(explore.args.includes("--mode=accept-edits") && !explore.args.includes("--conversation"))
  assert.deepEqual(JSON.parse(explore.args[explore.args.indexOf("--settings") + 1]),
    {
      toolPermission: "proceed-in-sandbox",
      allowNonWorkspaceAccess: false,
      permissions: { allow: ["mcp(local-search_search/search_workspace)"] },
    })
  assert.ok(explore.args.includes("--print=Delegated task:\nFind ROUTE_TARGET for explore"))

  const next = await ask("ROUTE_PROBE explore opencode-explore-conversation", first.sessionID)
  assert.equal(next.sessionID, first.sessionID)
  assert.equal(next.part.state.status, "completed", next.part.state.error)
  assert.match(next.part.state.output, /^Antigravity explore completed\.\nsessionID: opencode-explore-conversation\n/)
  const resumed = (await calls()).at(-1)
  assert.equal(resumed.args[resumed.args.indexOf("--conversation") + 1], "opencode-explore-conversation")

  const general = await ask("ROUTE_PROBE general")
  assert.equal(general.part.state.status, "completed", general.part.state.error)
  const generalArgs = (await calls()).at(-1).args
  assert.ok(generalArgs.includes("--mode=accept-edits"))
  assert.equal(generalArgs[generalArgs.indexOf("--model") + 1], "gemini-4-neon-medium")
  assert.equal(generalArgs.filter((arg) => arg === "--model" || arg.startsWith("--model=")).length, 1)
  assert.equal((await calls()).length, 3)
})

test("other subagents keep OpenCode's native child sessions", async () => {
  const before = (await calls()).length
  const helper = await ask("ROUTE_PROBE fixture-helper")
  assert.equal(helper.part.state.status, "completed", helper.part.state.error)
  const child = helper.part.state.output.match(/sessionID: (ses_\w+)/)?.[1]
  assert.ok(child, helper.part.state.output)
  const children = await api(`/api/session?parentID=${helper.sessionID}`)
  assert.deepEqual(children.map(({ id }) => id), [child])
  assert.equal((await calls()).length, before)

  const offered = model.requests.at(-1).tools.find((entry) => entry.function.name === "subagent").function
  assert.match(offered.description, /- fixture-helper: Fixture subagent from another plugin/)
})

test("Antigravity runs its pinned model and says a passed model was not used", async () => {
  const general = await ask("ROUTE_PROBE general model=scripted/test")
  assert.equal(general.part.state.status, "completed", general.part.state.error)
  assert.match(general.part.state.output,
    /Ran on gemini-4-neon-medium\. The requested model scripted\/test applies only when Antigravity is out of quota\./)
  const { args } = (await calls()).at(-1)
  assert.equal(args[args.indexOf("--model") + 1], "gemini-4-neon-medium")
  assert.ok(!args.includes("scripted/test"))
})

test("out of Antigravity quota, General and Explore run in OpenCode on the caller's or parent's model", async () => {
  const healthy = await ask("ROUTE_PROBE general")
  assert.equal(healthy.part.state.status, "completed", healthy.part.state.error)
  await writeFile(path.join(project, "quota-exhausted"), "")
  try {
    const inherited = await ask("ROUTE_PROBE general")
    assert.equal(inherited.part.state.status, "completed", inherited.part.state.error)
    const notice = inherited.part.state.output
    assert.match(notice, /^Antigravity general was not used: its Gemini Models quota \(Five Hour Limit Remaining\) is exhausted until 2026-12-09T05:00:00Z\./)
    assert.match(notice, /This task runs as an OpenCode general subagent on scripted\/test instead\./)
    assert.match(notice, /Tell the user that Antigravity was out of quota/)
    const child = notice.match(/sessionID: (ses_\w+)/)[1]
    const [session] = await api(`/api/session?parentID=${inherited.sessionID}`)
    assert.equal(session.id, child)
    assert.equal(session.agent, "opencode-fallback/general")
    assert.equal(`${session.model.providerID}/${session.model.id}`, "scripted/test")

    const requested = await ask("ROUTE_PROBE explore model=scripted/alt")
    assert.equal(requested.part.state.status, "completed", requested.part.state.error)
    assert.match(requested.part.state.output, /OpenCode explore subagent on scripted\/alt instead/)
    const [explore] = await api(`/api/session?parentID=${requested.sessionID}`)
    assert.equal(explore.agent, "opencode-fallback/explore")
    assert.equal(`${explore.model.providerID}/${explore.model.id}`, "scripted/alt")

    const before = (await calls()).length
    const continued = await ask(`ROUTE_PROBE general ${child}`, inherited.sessionID)
    assert.equal(continued.part.state.status, "completed", continued.part.state.error)
    assert.match(continued.part.state.output, new RegExp(`sessionID: ${child}`))
    assert.equal((await calls()).length, before, "A fallback continuation launched agy")

    const stranded = await ask("ROUTE_PROBE general opencode-general-conversation", healthy.sessionID)
    assert.equal(stranded.part.state.status, "error")
    assert.match(stranded.part.state.error, /cannot continue conversation opencode-general-conversation: .*Omit sessionID/)
  } finally {
    await rm(path.join(project, "quota-exhausted"))
  }
})

test("packaged boundary checks reject bad input and replies before or after agy", async () => {
  const { stdout } = await run(process.execPath, [path.join(project, boundary), root], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: env.HOME },
    timeout: 60_000,
  })
  assert.equal(stdout.match(/^PASS /gm)?.length, 3, stdout)
})

test("a nonzero agy exit stops its detached worker", async () => {
  await writeFile(path.join(project, "lifecycle-mode"), "failure")
  const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], {
    detached: true,
    cwd: project,
    env,
    stdio: "ignore",
  })
  const siblingExit = once(sibling, "exit")
  const { stdout } = await cli("run", "--archived", "--format", "json", "--model", "scripted/test", "ROUTE_PROBE general")
  assert.match(stdout, /Antigravity general subprocess failed: agy exited with 7/)
  await delay(2600)
  await assert.rejects(readFile(path.join(project, "late-failure")), { code: "ENOENT" })
  assert.deepEqual(await siblingExit, [0, null])
})

test("an interrupt stops a detached worker whose agy parent already exited", async () => {
  await writeFile(path.join(project, "lifecycle-mode"), "interrupt")
  const parent = await api("/api/session", {
    method: "POST",
    body: JSON.stringify({ title: "Interrupt fixture" }),
  })
  const pending = cli("run", "--archived", "--format", "json", "--model", "scripted/test",
    "--session", parent.id, "ROUTE_PROBE general").catch((error) => error)
  const agyPid = Number(await until(() => readFile(path.join(project, "agy-pid-interrupt"), "utf8"), "agy PID"))
  await until(async () => {
    try {
      process.kill(agyPid, 0)
      return false
    } catch (error) {
      if (error.code !== "ESRCH") throw error
      return true
    }
  }, "agy exit")
  const result = await api(`/api/session/${parent.id}/interrupt`, { method: "POST" })
  assert.equal(result.interrupted, true)
  assert.doesNotMatch((await pending).stdout, /Antigravity general completed/)
  await delay(2600)
  await assert.rejects(readFile(path.join(project, "late-interrupt")), { code: "ENOENT" })
})

test("packed rollback verification accepts comments and trailing commas in JSONC", async () => {
  const scratch = path.join(root, "rollback-fixture")
  const evidence = path.join(root, "rollback-evidence")
  await mkdir(scratch)
  await run("python3", ["-B", "-c", `
from pathlib import Path
import runpy
import sys

script, scratch, evidence = sys.argv[1:]
Verification = runpy.run_path(script)["Verification"]
run = Verification(Path(scratch), Path(evidence), "scripted/test")
config = run.work / "opencode.jsonc"
settings = config.read_text().rstrip()
config.write_text("// project settings\\n" + settings[:-1].rstrip() + ",\\n}\\n")
run.ask = lambda *args, **kwargs: None
run.fallback()
  `, path.join(project, verifier), scratch, evidence], {
    cwd: project,
    env: { ...env, PATH: `${path.dirname(opencode)}${path.delimiter}${env.PATH}` },
    timeout: 60_000,
  })
  const agents = async (step) => {
    const recorded = JSON.parse(await readFile(path.join(evidence, `${step}-agents.json`), "utf8"))
    return JSON.parse(recorded.stdout).map(({ id }) => id)
  }
  const missingBridge = await agents("missing-bridge")
  assert.ok(!missingBridge.includes("general") && !missingBridge.includes("explore"))
  const rollback = await agents("rollback")
  assert.ok(rollback.includes("general") && rollback.includes("explore"))
})

test("the packaged search MCP finds visible workspace text with rg", async () => {
  const unicode = "a".repeat(255) + "🙂"
  await writeFile(path.join(project, "large.txt"), `${"x".repeat(1024 * 1024)}\nLARGE_FILE_MARKER\n`)
  await writeFile(path.join(project, "unicode.txt"), `${unicode}\n`)
  const child = spawn(process.execPath, [path.join(project, ".agents/plugins/local-search/search-mcp.mjs")], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: env.HOME },
    stdio: ["pipe", "pipe", "inherit"],
  })
  const replies = []
  let buffered = ""
  child.stdout.on("data", (chunk) => {
    buffered += chunk
    const lines = buffered.split("\n")
    buffered = lines.pop()
    replies.push(...lines.map((line) => JSON.parse(line)))
  })
  const calls = ["SEARCH_MARKER_7Q", "LARGE_FILE_MARKER", unicode, `${unicode}a`].map((query, index) => ({
    jsonrpc: "2.0", id: index + 3, method: "tools/call",
    params: { name: "search_workspace", arguments: { query } },
  }))
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {} } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ...calls,
  ]
  child.stdin.write(requests.map((request) => JSON.stringify(request)).join("\n") + "\n")
  try {
    await until(async () => replies.length === 6, "search replies")
  } finally {
    child.kill()
  }
  const byId = Object.fromEntries(replies.map((reply) => [reply.id, reply]))
  assert.deepEqual(byId[2].result.tools.map(({ name }) => name), ["search_workspace"])
  const matches = (id) => JSON.parse(byId[id].result.content[0].text)
  assert.deepEqual(matches(3), { matches: ["./notes/target.txt:2:SEARCH_MARKER_7Q visible"], truncated: false })
  assert.deepEqual(matches(4), { matches: ["./large.txt:2:LARGE_FILE_MARKER"], truncated: false })
  assert.deepEqual(matches(5), { matches: [`./unicode.txt:1:${unicode}`], truncated: false })
  assert.equal(byId[6].result.isError, true)
  assert.equal(await readFile(path.join(project, "notes/target.txt"), "utf8"), "alpha\nSEARCH_MARKER_7Q visible\n")
})
