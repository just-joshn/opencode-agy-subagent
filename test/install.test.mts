import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { ChildProcess } from "node:child_process";

const run = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const opencode = path.join(repo, "node_modules/.bin/opencode");
const boundary = ".opencode/skills/verify-opencode-agy-subagent/scripts/boundary.mts";
const verifier = ".opencode/skills/verify-opencode-agy-subagent/scripts/verify.mts";

interface ChatMessage {
  readonly role: string;
  readonly content: unknown;
}

interface ChatRequest {
  readonly model: string;
  readonly stream?: boolean;
  readonly tools?: readonly {
    readonly function: { readonly name: string; readonly description: string };
  }[];
  readonly messages: readonly ChatMessage[];
}

interface ScriptedReply {
  readonly text?: string;
  readonly call?: { readonly name: string; readonly input: Record<string, unknown> };
}

interface ModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

interface SessionInfo {
  readonly id: string;
  readonly agent: string;
  readonly parentID?: string;
  readonly title?: string;
  readonly model: ModelRef;
}

interface ToolState {
  readonly status: string;
  readonly content?: unknown;
  readonly error?: string;
}

interface MessagePart {
  readonly type: string;
  readonly text?: string;
  readonly name?: string;
  readonly state?: ToolState;
}

interface ToolPart extends MessagePart {
  readonly type: "tool";
  readonly name: string;
  readonly state: ToolState;
}

interface SessionMessage {
  readonly type: string;
  readonly content?: readonly MessagePart[];
  readonly error?: { readonly message: string };
}

interface AgyCall {
  readonly args: string[];
  readonly cwd: string;
  readonly stdin: string;
}

interface AgentInfo {
  readonly id: string;
  readonly model?: ModelRef;
}

const text = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part: { text?: string } | null) => part?.text ?? "").join("\n")
      : "";

async function until<T>(fn: () => Promise<T>, label: string): Promise<T> {
  for (let n = 0; n < 300; n++) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Not reached: ${label}\n--- server log ---\n${serverLog.slice(-4000)}`);
}

async function startScriptedModel(script: (chat: ChatRequest) => ScriptedReply | undefined) {
  const requests: ChatRequest[] = [];
  let counter = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "test", object: "model" }] }));
      }
      const chat: ChatRequest = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push(chat);
      const reply = (chat.tools?.length && script(chat)) || { text: "Scripted reply." };
      const id = `chatcmpl-${++counter}`;
      const call = reply.call && {
        id: `call_${counter}`,
        type: "function",
        function: { name: reply.call.name, arguments: JSON.stringify(reply.call.input) },
      };
      const finish = call ? "tool_calls" : "stop";
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      const base = { id, created: Math.floor(Date.now() / 1000), model: chat.model };
      if (chat.stream !== true) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: call ? null : reply.text,
                  ...(call ? { tool_calls: [call] } : {}),
                },
                finish_reason: finish,
              },
            ],
            usage,
          }),
        );
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const chunk = (choices: unknown[], extra = {}) =>
        res.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`,
        );
      chunk([
        {
          index: 0,
          delta: call
            ? { role: "assistant", tool_calls: [{ index: 0, ...call }] }
            : { role: "assistant", content: reply.text },
          finish_reason: null,
        },
      ]);
      chunk([{ index: 0, delta: {}, finish_reason: finish }]);
      chunk([], { usage });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    requests,
    baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function delegateFromPrompt(chat: ChatRequest): ScriptedReply | undefined {
  const last = chat.messages.at(-1);
  if (last?.role !== "user") return { text: "PARENT_DONE" };
  const route = text(last.content).match(/ROUTE_PROBE (\S+)(?: (?!model=)(\S+))?(?: model=(\S+))?/);
  if (!route) return undefined;
  const [, agent, sessionID, model] = route;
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
  };
}

const FAKE_AGY = `#!/usr/bin/env node
const fs = require("node:fs")
const args = process.argv.slice(2)
const stdin = args[0] === "usage" ? "" : fs.readFileSync(0, "utf8")
fs.appendFileSync(process.env.FAKE_AGY_CALLS, JSON.stringify({ args, cwd: process.cwd(), stdin }) + "\\n")
const agent = args[args.indexOf("--agent") + 1]
const exhausted = fs.existsSync("quota-exhausted")
const resets = (exhausted && fs.readFileSync("quota-exhausted", "utf8").trim()) || "2026-12-09T05:00:00Z"
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n")
if (args[0] === "usage") {
  emit({ status: "SUCCESS", command: { name: "usage", data: { groups: [{
    name: "Gemini Models",
    buckets: [
      { name: "Weekly Limit Remaining", remaining_fraction: 0.5, reset_time: "2026-12-15T00:00:00Z" },
      { name: "Five Hour Limit Remaining", remaining_fraction: exhausted ? 0 : 0.5, reset_time: resets },
    ],
  }] } } })
  return
}
if (exhausted) {
  emit({ event: "result", result: { status: "ERROR", error: "You have exhausted your quota on this model." } })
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
const step = (step_index, fields) => emit({ event: "step_update", step_update: { conversation_id, step_index, ...fields } })
emit({ event: "init", conversation_id, init: { model: args[args.indexOf("--model") + 1], agent } })
step(1, { state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { parameters: { Path: "notes/target.txt" }, output: "2 lines" } })
step(2, { state: "ACTIVE", step_type: "agent_response", text_delta: "AGY_REPLY " })
step(2, { state: "ACTIVE", step_type: "agent_response", text_delta: agent })
emit({ event: "result", result: { conversation_id, status: "SUCCESS", response: "AGY_REPLY " + agent, usage: { input_tokens: 5, output_tokens: 3 } } })
`;

let root: string;
let project: string;
let files: string[];
let model: Awaited<ReturnType<typeof startScriptedModel>>;
let server: ChildProcess;
let serverExit: Promise<unknown>;
let serverLog = "";
let env: NodeJS.ProcessEnv & { HOME: string; PATH: string };
let api: <T>(route: string, options?: RequestInit) => Promise<T>;
let cli: (...args: string[]) => Promise<{ stdout: string; stderr: string }>;
let agyCalls: string;

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "agy-install-")));
  project = path.join(root, "project");
  const home = path.join(root, "home");
  const fakeBin = path.join(root, "fake-bin");
  agyCalls = path.join(root, "fake-agy-calls.jsonl");
  await Promise.all([mkdir(home), mkdir(fakeBin), mkdir(path.join(root, "pack"))]);

  let tarball = process.env.AGY_TEST_TARBALL;
  if (!tarball) {
    const packed = await run(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", path.join(root, "pack")],
      { cwd: repo },
    );
    tarball = path.join(root, "pack", JSON.parse(packed.stdout)[0].filename);
  }
  await run("tar", ["-xzf", path.resolve(tarball), "-C", root]);
  await rename(path.join(root, "package"), project);
  files = (await readdir(project, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(project, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    )
    .sort();

  await writeFile(path.join(fakeBin, "agy"), FAKE_AGY, { mode: 0o755 });
  await mkdir(path.join(project, "notes"));
  await writeFile(path.join(project, "notes/target.txt"), "alpha\nSEARCH_MARKER_7Q visible\n");
  await writeFile(path.join(project, ".hidden.txt"), "SEARCH_MARKER_7Q hidden\n");

  model = await startScriptedModel(delegateFromPrompt);
  const configHome = path.join(home, ".config");
  await mkdir(path.join(configHome, "opencode"), { recursive: true });
  await mkdir(path.join(configHome, "opencode/skills/fixture-skill"), { recursive: true });
  await writeFile(
    path.join(configHome, "opencode/skills/fixture-skill/SKILL.md"),
    "---\nname: fixture-skill\ndescription: A skill installed outside the project.\n---\n\nRead worker.md.\n",
  );
  await writeFile(
    path.join(configHome, "opencode/opencode.json"),
    JSON.stringify({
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
        { action: "provider.use", resource: "antigravity", effect: "allow" },
      ],
      agents: {
        "fixture-helper": { mode: "subagent", description: "Fixture subagent from another plugin" },
        "fixture-misrouted": {
          mode: "subagent",
          description: "Fixture subagent on an Antigravity model",
          model: "antigravity/gemini-4-carbon#low",
        },
        explore: { model: "antigravity/gemini-4-hydrogen#high" },
      },
    }),
  );

  const password = crypto.randomUUID();
  env = {
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
    HOME: home,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".data"),
    XDG_STATE_HOME: path.join(home, ".state"),
    OPENCODE_PASSWORD: password,
    FAKE_AGY_CALLS: agyCalls,
  };
  const git = (...args: string[]) =>
    run("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", ...args], {
      cwd: project,
      env,
    });
  await git("init", "-q");
  await git("add", "-A");
  await git("commit", "-qm", "fixture");

  server = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: project,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverExit = new Promise((resolve) => server.once("close", resolve));
  server.on("error", (error) => (serverLog += `\n${error.message}`));
  server.stdout!.on("data", (d: Buffer) => (serverLog += d));
  server.stderr!.on("data", (d: Buffer) => (serverLog += d));
  const url = await until(
    async () => serverLog.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1],
    "server URL",
  );
  cli = (...args) =>
    run(opencode, [...args, "--server", url!], { cwd: project, env, timeout: 60_000 });
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  api = async <T,>(route: string, options?: RequestInit): Promise<T> => {
    const response = await fetch(`${url}${route}`, {
      ...options,
      headers: { authorization, "content-type": "application/json" },
    });
    const value = (await response.json()) as { data?: T } | T;
    if (!response.ok) throw new Error(`${route} ${response.status} ${JSON.stringify(value)}`);
    return ((value as { data?: T } | null)?.data ?? value) as T;
  };
});

after(async () => {
  server?.kill();
  await serverExit;
  await model?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

const calls = async (): Promise<AgyCall[]> =>
  (await readFile(agyCalls, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line): AgyCall => JSON.parse(line))
    .filter(({ args }) => args[0] !== "usage");
const lastCall = async (): Promise<AgyCall> => {
  const call = (await calls()).at(-1);
  assert.ok(call, "agy never ran");
  return call;
};
const arg = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1] ?? "";
const delivered = ({ stdin }: AgyCall): string => JSON.parse(stdin).message.content;
const idle = async (sessionID: string) =>
  !JSON.stringify(await api("/api/session/active")).includes(sessionID);
const context = (sessionID: string) => api<SessionMessage[]>(`/api/session/${sessionID}/context`);
const toolParts = (messages: readonly SessionMessage[]) =>
  messages.flatMap((message) =>
    (message.content ?? []).filter((part): part is ToolPart => part.type === "tool"),
  );
const texts = (messages: readonly SessionMessage[]) =>
  messages
    .filter(({ type }) => type === "assistant")
    .flatMap((message) =>
      (message.content ?? []).flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])),
    );

async function delegate(prompt: string, parent?: string) {
  parent ??= (
    await api<SessionInfo>("/api/session", {
      method: "POST",
      body: JSON.stringify({ title: "Route parent" }),
    })
  ).id;
  const before = toolParts(await context(parent)).length;
  await api(`/api/session/${parent}/prompt`, {
    method: "POST",
    body: JSON.stringify({ text: prompt }),
  });
  const tool = await until(async () => {
    const parts = toolParts(await context(parent)).slice(before);
    return parts.find(
      ({ name, state }) => name === "subagent" && ["completed", "error"].includes(state.status),
    );
  }, "subagent call");
  assert.ok(tool);
  const output = text(tool.state.content);
  const childID = output.match(/sessionID: (ses_\w+)/)?.[1];
  assert.ok(childID, `The subagent call started no child: ${output}`);
  await until(() => idle(childID), "child idle");
  await until(() => idle(parent), "parent idle");
  const child = (await api<SessionInfo[]>(`/api/session?parentID=${parent}`)).find(
    ({ id }) => id === childID,
  );
  assert.ok(child, `Child ${childID} is not listed under ${parent}`);
  const messages = await context(childID);
  return {
    parent,
    tool,
    output,
    child,
    messages,
    errors: messages.flatMap(({ error }) => (error ? [error.message] : [])),
  };
}

test("the tarball ships the project layout and nothing internal", () => {
  for (const file of [
    "package.json",
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    ".opencode/plugins/antigravity-subagents/index.ts",
    ".opencode/plugins/antigravity-subagents/language-model.mts",
    ".opencode/plugins/antigravity-subagents/run-agy.mts",
    ".agents/agents/opencode-general/agent.md",
    ".agents/agents/opencode-explore/agent.md",
    ".agents/plugins/local-search/plugin.json",
    ".agents/plugins/local-search/mcp_config.json",
    ".agents/plugins/local-search/search-mcp.mts",
    ".opencode/skills/verify-opencode-agy-subagent/SKILL.md",
    boundary,
  ])
    assert.ok(files.includes(file), `missing ${file}`);
  assert.ok(
    !files.includes("opencode.jsonc"),
    "OpenCode discovers .opencode/plugins without a config entry",
  );
  const leaked = files.filter(
    (file) =>
      /^(test|docs|scripts|\.github|\.ruff_cache|node_modules)\//.test(file) ||
      /(^|\/)\.DS_Store$/.test(file),
  );
  assert.deepEqual(leaked, []);
});

test("pinned OpenCode 2.4.6 runs General and Explore on the Antigravity provider", async () => {
  const { stdout: version } = await run(opencode, ["--version"]);
  assert.equal(version.trim(), "opencode v2.4.6");
  await until(
    async () =>
      (await api<{ id: string; state: { status: string } }[]>("/api/plugin")).find(
        ({ id }) => id === "antigravity-subagents",
      )?.state.status === "active",
    "plugin active",
  );
  const listed: AgentInfo[] = JSON.parse((await cli("debug", "agents")).stdout);
  const agents = Object.fromEntries(listed.map((agent) => [agent.id, agent]));
  assert.deepEqual(agents.general?.model, {
    providerID: "antigravity",
    id: "gemini-4-neon",
    variant: "medium",
  });
  assert.deepEqual(agents.explore?.model, {
    providerID: "antigravity",
    id: "gemini-4-hydrogen",
    variant: "high",
  });
  assert.deepEqual(
    Object.keys(agents).filter((id) => id.includes("fallback")),
    [],
  );
  const models = (
    await api<{ providerID: string; id: string; name: string; variants: { id: string }[] }[]>(
      "/api/model",
    )
  ).filter(({ providerID }) => providerID === "antigravity");
  const neon = models.find(({ id }) => id === "gemini-4-neon");
  assert.ok(neon);
  assert.equal(neon.name, "Gemini 4 Neon");
  assert.deepEqual(
    neon.variants.map(({ id }) => id),
    ["low", "medium", "high", "xhigh"],
  );
  assert.match((await cli("plugin", "list")).stdout, /antigravity-subagents/);
});

test("delegations run as native child sessions that resume their Antigravity conversation", async () => {
  const explore = await delegate("ROUTE_PROBE explore");
  assert.equal(explore.tool.state.status, "completed", explore.tool.state.error);
  assert.deepEqual(explore.errors, []);
  assert.equal(explore.child.agent, "explore");
  assert.deepEqual(explore.child.model, {
    providerID: "antigravity",
    id: "gemini-4-hydrogen",
    variant: "high",
  });
  assert.deepEqual(texts(explore.messages), ["AGY_REPLY opencode-explore"]);
  const [row] = toolParts(explore.messages);
  assert.ok(row);
  assert.equal(row.name, "read_file");
  assert.equal(row.state.status, "completed");
  assert.ok(
    model.requests.some((chat) =>
      text(chat.messages.at(-1)?.content).includes(
        `<background-result kind="subagent" sessionID="${explore.child.id}" state="completed"`,
      ),
    ),
  );

  const [first] = await calls();
  assert.ok(first);
  assert.equal(first.cwd, project);
  assert.equal(arg(first.args, "--agent"), "opencode-explore");
  assert.equal(arg(first.args, "--model"), "gemini-4-hydrogen");
  assert.equal(arg(first.args, "--effort"), "high");
  assert.equal(arg(first.args, "--output-format"), "stream-json");
  assert.ok(first.args.includes("--sandbox") && first.args.includes("--disable-slash-commands"));
  assert.ok(first.args.includes("--mode=accept-edits") && !first.args.includes("--conversation"));
  assert.deepEqual(JSON.parse(arg(first.args, "--settings")), {
    toolPermission: "proceed-in-sandbox",
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: [
        "mcp(local-search_search/search_workspace)",
        `read_file(${path.join(root, "home/.config/opencode/skills/fixture-skill")})`,
        `read_file(${path.join(project, ".opencode/skills/verify-opencode-agy-subagent")})`,
      ],
      deny: [],
    },
  });
  assert.equal(arg(first.args, "--input-format"), "stream-json");
  assert.match(delivered(first), /^Delegated task:\n.*Find ROUTE_TARGET for explore$/s);

  const next = await delegate(`ROUTE_PROBE explore ${explore.child.id}`, explore.parent);
  assert.equal(next.child.id, explore.child.id);
  assert.deepEqual(next.errors, []);
  const resumed = await lastCall();
  assert.equal(arg(resumed.args, "--conversation"), "opencode-explore-conversation");
  assert.equal(delivered(resumed), "Delegated task:\nFind ROUTE_TARGET for explore");

  const general = await delegate("ROUTE_PROBE general");
  assert.equal(general.child.agent, "general");
  const generalArgs = (await lastCall()).args;
  assert.equal(arg(generalArgs, "--model"), "gemini-4-neon");
  assert.equal(arg(generalArgs, "--effort"), "medium");
  assert.equal(generalArgs.filter((value: string) => value === "--model").length, 1);
});

test("a child continued with another agent keeps its history under the new agent's profile", async () => {
  const general = await delegate("ROUTE_PROBE general");
  const switched = await delegate(`ROUTE_PROBE explore ${general.child.id}`, general.parent);
  assert.equal(switched.child.id, general.child.id);
  assert.equal(switched.child.agent, "explore");
  assert.deepEqual(switched.errors, []);
  const fresh = await lastCall();
  assert.equal(arg(fresh.args, "--agent"), "opencode-explore");
  assert.ok(
    !fresh.args.includes("--conversation"),
    "Explore resumed General's Antigravity conversation",
  );
  assert.match(
    delivered(fresh),
    /Find ROUTE_TARGET for general[\s\S]*AGY_REPLY opencode-general[\s\S]*Find ROUTE_TARGET for explore$/,
  );
  await delegate(`ROUTE_PROBE explore ${general.child.id}`, general.parent);
  assert.equal(arg((await lastCall()).args, "--conversation"), "opencode-explore-conversation");
});

test("other subagents keep OpenCode's native child sessions", async () => {
  const before = (await calls()).length;
  const helper = await delegate("ROUTE_PROBE fixture-helper");
  assert.equal(helper.child.agent, "fixture-helper");
  assert.equal((await calls()).length, before);
  const offered = model.requests
    .at(-1)
    ?.tools?.find((entry) => entry.function.name === "subagent")?.function;
  assert.ok(offered);
  assert.match(offered.description, /- fixture-helper: Fixture subagent from another plugin/);
  assert.match(
    offered.description,
    /- general: General-purpose agent for researching complex questions/,
  );
  assert.doesNotMatch(offered.description, /- (general|explore): [^\n]*Antigravity/);
});

test("a main session on General is refused before Antigravity runs, title included", async () => {
  const before = (await calls()).length;
  const refused: { stdout: string; stderr: string } = await cli(
    "run",
    "--archived",
    "--format",
    "json",
    "--agent",
    "general",
    "say hi",
  ).catch((error: { stdout: string; stderr: string }) => error);
  assert.match(
    `${refused.stdout}${refused.stderr}`,
    /Antigravity models run only for the General and Explore subagents/,
  );
  assert.equal((await calls()).length, before);
  const session = JSON.parse(refused.stdout.split("\n")[0] ?? "").sessionID;
  await until(
    async () => (await api<SessionInfo>(`/api/session/${session}`)).title === "say hi",
    "title from the message",
  );
});

test("an agent other than General or Explore cannot run on an Antigravity model", async () => {
  const before = (await calls()).length;
  const misrouted = await delegate("ROUTE_PROBE fixture-misrouted");
  assert.match(
    misrouted.errors.join("\n"),
    /Antigravity models run only for the General and Explore subagents/,
  );
  assert.equal((await calls()).length, before);
});

test("General and Explore run their configured model and say a passed model was not used", async () => {
  const general = await delegate("ROUTE_PROBE general model=scripted/alt");
  assert.match(
    general.output,
    /^general runs on antigravity\/gemini-4-neon#medium, as configured\. The requested model scripted\/alt applies only when Antigravity is out of quota\./,
  );
  assert.deepEqual(general.child.model, {
    providerID: "antigravity",
    id: "gemini-4-neon",
    variant: "medium",
  });
  assert.equal(arg((await lastCall()).args, "--model"), "gemini-4-neon");
});

test("packaged boundary checks reject bad replies and pass prompts as text", async () => {
  const { stdout } = await run(process.execPath, [path.join(project, boundary), root], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: env.HOME },
    timeout: 60_000,
  });
  assert.equal(stdout.match(/^PASS /gm)?.length, 3, stdout);
});

test("a nonzero agy exit fails the child and stops its detached worker", async () => {
  await writeFile(path.join(project, "lifecycle-mode"), "failure");
  try {
    const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], {
      detached: true,
      cwd: project,
      env,
      stdio: "ignore",
    });
    const siblingExit = once(sibling, "exit");
    const failed = await delegate("ROUTE_PROBE general");
    assert.match(failed.errors.join("\n"), /Antigravity general: agy exited with 7/);
    await delay(2600);
    await assert.rejects(readFile(path.join(project, "late-failure")), { code: "ENOENT" });
    assert.deepEqual(await siblingExit, [0, null]);
  } finally {
    await rm(path.join(project, "lifecycle-mode"));
  }
});

test("interrupting the child stops a detached worker whose agy parent already exited", async () => {
  await writeFile(path.join(project, "lifecycle-mode"), "interrupt");
  try {
    const parent = (
      await api<SessionInfo>("/api/session", {
        method: "POST",
        body: JSON.stringify({ title: "Interrupt fixture" }),
      })
    ).id;
    await api(`/api/session/${parent}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "ROUTE_PROBE general" }),
    });
    const agyPid = Number(
      await until(() => readFile(path.join(project, "agy-pid-interrupt"), "utf8"), "agy PID"),
    );
    await until(async () => {
      try {
        process.kill(agyPid, 0);
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        return true;
      }
    }, "agy exit");
    const [child] = await api<SessionInfo[]>(`/api/session?parentID=${parent}`);
    assert.ok(child);
    assert.equal(
      (
        await api<{ interrupted: boolean }>(`/api/session/${child.id}/interrupt`, {
          method: "POST",
        })
      ).interrupted,
      true,
    );
    await until(() => idle(child.id), "child idle");
    assert.doesNotMatch(texts(await context(child.id)).join("\n"), /AGY_REPLY/);
    await delay(2600);
    await assert.rejects(readFile(path.join(project, "late-interrupt")), { code: "ENOENT" });
  } finally {
    await rm(path.join(project, "lifecycle-mode"));
  }
});

test("a child that fell back stays in OpenCode, and honors a requested model, after quota returns", async () => {
  const resets = Date.now() + 5000;
  await writeFile(path.join(project, "quota-exhausted"), new Date(resets).toISOString());
  let child: Awaited<ReturnType<typeof delegate>> | undefined;
  try {
    // A failed Antigravity turn clears the cached healthy quota reading.
    assert.match((await delegate("ROUTE_PROBE general")).errors.join("\n"), /exhausted your quota/);
    child = await delegate("ROUTE_PROBE general");
    assert.match(child.output, /^Antigravity general was not used/);
  } finally {
    await rm(path.join(project, "quota-exhausted"));
  }
  await delay(resets - Date.now() + 100);
  assert.ok(child);
  const before = (await calls()).length;
  const continued = await delegate(
    `ROUTE_PROBE general ${child.child.id} model=scripted/alt`,
    child.parent,
  );
  assert.doesNotMatch(continued.output, /Antigravity/);
  assert.equal(`${continued.child.model.providerID}/${continued.child.model.id}`, "scripted/alt");
  assert.deepEqual(continued.errors, []);
  assert.equal((await calls()).length, before);
});

test("a child continued in OpenCode while out of quota reads Antigravity's tool steps as text", async () => {
  const healthy = await delegate("ROUTE_PROBE general");
  assert.deepEqual(healthy.errors, []);
  const resets = Date.now() + 5000;
  await writeFile(path.join(project, "quota-exhausted"), new Date(resets).toISOString());
  try {
    assert.match((await delegate("ROUTE_PROBE general")).errors.join("\n"), /exhausted your quota/);
    const first = model.requests.length;
    const continued = await delegate(`ROUTE_PROBE general ${healthy.child.id}`, healthy.parent);
    assert.match(continued.output, /^Antigravity general was not used/);
    assert.deepEqual(continued.errors, []);
    const assistantText = ({ messages }: ChatRequest) =>
      messages
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => text(content))
        .join("\n");
    const request = model.requests
      .slice(first)
      .find((chat) => /AGY_REPLY/.test(assistantText(chat)));
    assert.ok(request, "The fallback model never received the Antigravity transcript");
    const assistant = assistantText(request);
    assert.match(assistant, /Antigravity ran read_file/);
    assert.match(assistant, /read_file result:/);
    assert.ok(
      request.messages.every(({ role }) => role !== "tool"),
      "Antigravity's tool steps reached the fallback model as tool messages",
    );
  } finally {
    await rm(path.join(project, "quota-exhausted"));
  }
  await delay(resets - Date.now() + 100);
});

// Runs after the other Antigravity journeys: the plugin remembers an exhausted quota until it resets.
test("out of Antigravity quota, General and Explore run in OpenCode on the caller's or parent's model", async () => {
  const healthy = await delegate("ROUTE_PROBE general");
  assert.deepEqual(healthy.errors, []);
  await writeFile(path.join(project, "quota-exhausted"), "");
  try {
    // A healthy quota reading is reused for a minute, so a failed Antigravity turn has to clear it.
    const failed = await delegate("ROUTE_PROBE general");
    assert.match(failed.errors.join("\n"), /Antigravity general: You have exhausted your quota/);

    const before = (await calls()).length;
    const inherited = await delegate("ROUTE_PROBE general");
    assert.match(
      inherited.output,
      /^Antigravity general was not used: its Gemini Models quota \(Five Hour Limit Remaining\) is exhausted until 2026-12-09T05:00:00Z\. This task runs as an OpenCode general subagent on scripted\/test instead\. Tell the user/,
    );
    assert.equal(inherited.child.agent, "general");
    assert.equal(
      `${inherited.child.model.providerID}/${inherited.child.model.id}`,
      "scripted/test",
    );
    assert.deepEqual(inherited.errors, []);

    const antigravity = await delegate(
      "ROUTE_PROBE general model=antigravity/claude-opus-5-5#high",
    );
    assert.match(antigravity.output, /OpenCode general subagent on scripted\/test instead/);

    const requested = await delegate("ROUTE_PROBE explore model=scripted/alt");
    assert.match(requested.output, /OpenCode explore subagent on scripted\/alt instead/);
    assert.equal(requested.child.agent, "explore");
    assert.equal(`${requested.child.model.providerID}/${requested.child.model.id}`, "scripted/alt");

    const moved = await delegate(`ROUTE_PROBE general ${healthy.child.id}`, healthy.parent);
    assert.equal(moved.child.id, healthy.child.id);
    assert.equal(moved.child.agent, "general");
    assert.equal(`${moved.child.model.providerID}/${moved.child.model.id}`, "scripted/test");
    assert.deepEqual(moved.errors, []);
    assert.equal((await calls()).length, before, "A fallback launched agy");
  } finally {
    await rm(path.join(project, "quota-exhausted"));
  }
});

test("removing the plugin restores OpenCode's own General and Explore", async () => {
  const scratch = path.join(root, "rollback-fixture");
  const evidence = path.join(root, "rollback-evidence");
  await mkdir(scratch);
  await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import { pathToFileURL } from "node:url"
const [script, scratch, evidence] = process.argv.slice(1)
const { Verification } = await import(pathToFileURL(script).href)
const run = new Verification(scratch, evidence, "scripted/test")
run.delegate = async () => [undefined, undefined, "Antigravity explore: unknown agent"]
await run.fallback()
  `,
      path.join(project, verifier),
      scratch,
      evidence,
    ],
    {
      cwd: project,
      env: { ...env, PATH: `${path.dirname(opencode)}${path.delimiter}${env.PATH}` },
      timeout: 60_000,
    },
  );
  const recorded = JSON.parse(await readFile(path.join(evidence, "rollback-agents.json"), "utf8"));
  const listed: AgentInfo[] = JSON.parse(recorded.stdout);
  const agents = Object.fromEntries(listed.map((agent) => [agent.id, agent]));
  assert.ok(agents.general && agents.explore);
  assert.notEqual(agents.general.model?.providerID, "antigravity");
});

test("a failing verifier step reports its own error when shutdown also fails", async () => {
  const scratch = path.join(root, "shutdown-fixture");
  const evidence = path.join(root, "shutdown-evidence");
  await mkdir(scratch);
  const { stdout } = await run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
import { pathToFileURL } from "node:url"
const [script, scratch, evidence] = process.argv.slice(1)
const { Verification } = await import(pathToFileURL(script).href)
const run = new Verification(scratch, evidence, "scripted/test")
const api = run.api.bind(run)
run.api = async (route, ...rest) => {
  if (route === "/api/session/active") throw new Error("GET /api/session/active returned invalid JSON")
  return api(route, ...rest)
}
await run.server("shutdown", async () => { throw new Error("step failed") }).catch((error) => console.log(error.message))
  `,
      path.join(project, verifier),
      scratch,
      evidence,
    ],
    {
      cwd: project,
      env: { ...env, PATH: `${path.dirname(opencode)}${path.delimiter}${env.PATH}` },
      timeout: 60_000,
    },
  );
  assert.equal(stdout.trim(), "step failed");
  const saved = JSON.parse(
    await readFile(path.join(evidence, "shutdown-shutdown-error.json"), "utf8"),
  );
  assert.equal(saved, "GET /api/session/active returned invalid JSON");
});

test("the packaged search MCP finds visible workspace text with rg", async () => {
  const unicode = "a".repeat(255) + "🙂";
  await writeFile(
    path.join(project, "large.txt"),
    `${"x".repeat(1024 * 1024)}\nLARGE_FILE_MARKER\n`,
  );
  await writeFile(path.join(project, "unicode.txt"), `${unicode}\n`);
  const child = spawn(
    process.execPath,
    [path.join(project, ".agents/plugins/local-search/search-mcp.mts")],
    {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: env.HOME },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const replies: {
    id: number;
    result: { tools: { name: string }[]; content: { text: string }[]; isError?: boolean };
  }[] = [];
  let buffered = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    replies.push(...lines.map((line) => JSON.parse(line)));
  });
  const calls = ["SEARCH_MARKER_7Q", "LARGE_FILE_MARKER", unicode, `${unicode}a`].map(
    (query, index) => ({
      jsonrpc: "2.0",
      id: index + 3,
      method: "tools/call",
      params: { name: "search_workspace", arguments: { query } },
    }),
  );
  const requests = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {} },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    ...calls,
  ];
  child.stdin.write(requests.map((request) => JSON.stringify(request)).join("\n") + "\n");
  try {
    await until(async () => replies.length === 6, "search replies");
  } finally {
    child.kill();
  }
  const byId = Object.fromEntries(replies.map((reply) => [reply.id, reply]));
  assert.deepEqual(
    byId[2]?.result.tools.map(({ name }) => name),
    ["search_workspace"],
  );
  const matches = (id: number) => JSON.parse(byId[id]?.result.content[0]?.text ?? "");
  assert.deepEqual(matches(3), {
    matches: ["./notes/target.txt:2:SEARCH_MARKER_7Q visible"],
    truncated: false,
  });
  assert.deepEqual(matches(4), { matches: ["./large.txt:2:LARGE_FILE_MARKER"], truncated: false });
  assert.deepEqual(matches(5), { matches: [`./unicode.txt:1:${unicode}`], truncated: false });
  assert.equal(byId[6]?.result.isError, true);
  assert.equal(
    await readFile(path.join(project, "notes/target.txt"), "utf8"),
    "alpha\nSEARCH_MARKER_7Q visible\n",
  );
});
