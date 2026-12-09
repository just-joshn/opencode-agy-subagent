import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
} from "@ai-sdk/provider";
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import type {
  SessionRequestKind,
  SessionRequestMessage,
  SessionRetryDecision,
} from "@opencode/plugin/promise/session";
import bridge from "../.opencode/plugins/antigravity-subagents/index.ts";
import { agyCall, runAgy } from "../.opencode/plugins/antigravity-subagents/run-agy.mts";

const fakeAgy = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const { join } = require("node:path");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
const root = process.env.TEST_AGY_DIR;
const spec = JSON.parse(fs.readFileSync(join(root, args[0] === "usage" ? "usage" : "turn"), "utf8"));
const stdin = spec.skipInput ? "" : fs.readFileSync(0, "utf8");
fs.appendFileSync(join(root, "calls"), JSON.stringify({ args, cwd: process.cwd(), stdin }) + "\n");
if (spec.signal) {
  process.kill(process.pid, spec.signal);
} else if (spec.wait) {
  const worker = spec.wait === "tree" && spawn(process.execPath, ["-e",
    "setTimeout(() => {}, 8000)"
  ], { detached: true, stdio: "ignore" });
  if (worker) worker.unref();
  fs.writeFileSync(join(root, "pids"), JSON.stringify([process.pid, ...(worker ? [worker.pid] : [])]));
  setTimeout(() => {}, 8000);
} else if (spec.overflow) {
  process[spec.overflow].write("a".repeat(16 * 1024 * 1024 + 1));
  setTimeout(() => {}, 8000);
} else {
  process.stderr.write(spec.stderr ?? "");
  process.stdout.write(spec.stdout ?? "");
  for (const line of spec.lines ?? [])
    process.stdout.write((typeof line === "string" ? line : JSON.stringify(line)) + "\n");
  process.exitCode = spec.exitCode ?? 0;
}
`;

type Script = {
  stdout?: string;
  stderr?: string;
  lines?: unknown[];
  exitCode?: number;
  signal?: string;
  wait?: "tree" | "leader";
  overflow?: "stdout" | "stderr";
  skipInput?: boolean;
};
type Call = { args: string[]; cwd: string; stdin: string };

const resultLine = (result: object) => ({ event: "result", result });
const reply = resultLine({ status: "SUCCESS", response: "Done." });
const resetTime = "2099-01-01T00:05:00Z";
function quotaUsage(remaining: number, name = "Gemini Models") {
  const buckets = [
    { name: "Other limit", reset_time: resetTime },
    { name: "Weekly limit", remaining_fraction: 0.5, reset_time: resetTime },
    { name: "Five-hour limit", remaining_fraction: remaining, reset_time: resetTime },
  ];
  return {
    lines: [
      {
        command: {
          data: {
            groups: [
              { name: "Unrelated", buckets: [] },
              { name, buckets },
            ],
          },
        },
      },
    ],
  };
}

async function executable(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "plugin-test-")));
  const before = { PATH: process.env.PATH, TEST_AGY_DIR: process.env.TEST_AGY_DIR };
  t.after(async () => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  });

  const directory = join(root, "workspace");
  const bin = join(root, "bin");
  const log = join(root, "calls");
  await mkdir(directory);
  await mkdir(bin);
  await writeFile(join(bin, "agy"), fakeAgy, { mode: 0o755 });
  await writeFile(log, "");
  const script = (target: "turn" | "usage", spec: Script) =>
    writeFile(join(root, target), JSON.stringify(spec));
  await script("turn", { lines: [reply] });
  await script("usage", quotaUsage(0.5));
  process.env.PATH = `${bin}${delimiter}${before.PATH}`;
  process.env.TEST_AGY_DIR = root;

  return {
    directory,
    bin,
    script,
    calls: async (): Promise<Call[]> =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((row) => JSON.parse(row)),
    pids: async (count: number): Promise<number[]> =>
      t.waitFor(
        async () => {
          const ids: number[] = JSON.parse(await readFile(join(root, "pids"), "utf8"));
          assert.equal(ids.length, count);
          return ids;
        },
        { timeout: 3_000 },
      ),
  };
}

type Model = { providerID: string; id: string; variant?: string };
type Agent = { model?: Model };
type Session = Agent & { agent?: string; parentID?: string };
type Provider = Parameters<ProviderEditor["add"]>[0];
type ToolBefore = { tool: string; id: string; sessionID: string; input: unknown };
type ToolResult = {
  title: string;
  content?: string | { type: string; text: string }[];
  output: { output: string; metadata: { sessionID: string } };
};
type Part = SessionRequestMessage["content"][number];

class Message {
  readonly role: string;
  readonly content: Part[];
  constructor({ role, content }: { role: string; content: Part[] }) {
    this.role = role;
    this.content = content;
  }
}

type ContextEvent = { model: Model; messages: Message[] };
type Events = {
  "aisdk.sdk": { model: Model; sdk?: { languageModel: (id: string) => LanguageModelV3 } };
  "session.model.request": {
    model: Model;
    sessionID: string;
    kind: SessionRequestKind;
    headers: Record<string, string>;
  };
  "session.title": ContextEvent & { result?: string };
  "session.context": ContextEvent;
  "session.compaction": ContextEvent;
  "session.retry": { model: Model; decision: SessionRetryDecision };
  "tool.execute.before": ToolBefore;
  "tool.execute.after": ToolBefore & { status: string; result: ToolResult };
};

const neon = { providerID: "antigravity", id: "gemini-4-neon", variant: "medium" };
const hydrogen = { providerID: "antigravity", id: "gemini-4-hydrogen", variant: "medium" };
const parentModel = { providerID: "openai", id: "sol", variant: "high" };
const child = { agent: "general", parentID: "parent", model: neon };
const sessionHeader = "x-opencode-session-id";
const kindHeader = "x-opencode-antigravity-kind";
const agentHeader = "x-opencode-antigravity-agent";

async function openHost(
  directory: string,
  {
    agents = { general: {}, explore: {}, build: { model: parentModel } },
    sessions = { parent: { model: parentModel, agent: "build" }, child },
    defaultModel,
    skills = [],
  }: {
    agents?: Record<string, Agent>;
    sessions?: Record<string, Session>;
    defaultModel?: Model;
    skills?: { path?: string }[];
  } = {},
) {
  type Hook = (event: { model?: Model }) => void | Promise<void>;
  const hooks = new Map<string, Hook>();
  const register =
    (domain: string) => async (name: string, hook: Hook, options?: { providerID?: string }) => {
      hooks.set(`${domain}.${name}`, async (event) => {
        if (options?.providerID === undefined || event.model?.providerID === options.providerID)
          await hook(event);
      });
    };
  const dispatch = async <K extends keyof Events>(name: K, event: Events[K]) => {
    const hook = hooks.get(name);
    assert.ok(hook, `No registered hook for ${name}`);
    await hook(event as { model?: Model });
    return event;
  };
  const memory = new Map<string, unknown>();
  const providers: Provider[] = [];
  const context = {
    location: { directory },
    storage: {
      get: async (key: string) => memory.get(key),
      set: async (key: string, value: unknown) => {
        memory.set(key, value);
      },
    },
    provider: {
      transform: async (fn: (editor: Pick<ProviderEditor, "add">) => void) =>
        fn({
          add: (provider) => {
            providers.push(provider);
          },
        }),
    },
    agent: {
      transform: async (
        fn: (editor: {
          get: (id: string) => Agent | undefined;
          update: (id: string, update: (agent: Agent) => void) => void;
        }) => void,
      ) => fn({ get: (id) => agents[id], update: (id, update) => update(agents[id]) }),
      get: async ({ agentID }: { agentID: string }) => ({ data: agents[agentID] }),
    },
    session: {
      hook: register("session"),
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions[sessionID];
        if (!session) throw new Error(`Session not found: ${sessionID}`);
        return session;
      },
    },
    aisdk: { hook: register("aisdk") },
    tool: { hook: register("tool") },
    model: { default: async () => ({ data: defaultModel }) },
    skill: { list: async () => ({ data: skills }) },
  };
  const setup = bridge.setup;
  assert.ok(setup);
  await setup(context as unknown as Parameters<typeof setup>[0]);

  let callID = 0;
  return {
    dispatch,
    agents,
    providers,
    languageModel: async (model = neon) => {
      const { sdk } = await dispatch("aisdk.sdk", { model });
      assert.ok(sdk);
      return sdk.languageModel(model.id);
    },
    request: (sessionID = "child", kind: SessionRequestKind = "primary", model = neon) =>
      dispatch("session.model.request", {
        model,
        sessionID,
        kind,
        headers: { [sessionHeader]: sessionID },
      }),
    delegate: (input: unknown, tool = "subagent") =>
      dispatch("tool.execute.before", { tool, input, sessionID: "parent", id: `call-${++callID}` }),
  };
}

const user = (text: string): LanguageModelV3Prompt[number] => ({
  role: "user",
  content: [{ type: "text", text }],
});
const prompt = [user("Read the release notes.")];
const headers = { [agentHeader]: "general" };
const task = { agent: "general", description: "Release notes", prompt: "Read the release notes." };
const answer = {
  title: "Result",
  content: "Found it.",
  output: { output: "Found it.", metadata: { sessionID: "child" } },
};

async function collect(model: LanguageModelV3, options: LanguageModelV3CallOptions) {
  const { stream } = await model.doStream(options);
  return Array.fromAsync(stream);
}

function delegatedText(call: Call) {
  const event: { event: string; message: { role: string; content: string } } = JSON.parse(
    call.stdin,
  );
  assert.equal(event.event, "user");
  assert.equal(event.message.role, "user");
  return event.message.content;
}

test("OpenCode can pick Antigravity models and variants, with defaults only for available agents", async () => {
  const host = await openHost(".");
  assert.equal(host.providers.length, 1);
  const [{ info, models }] = host.providers;
  assert.equal(info.id, "antigravity");
  assert.equal(info.name, "Antigravity (General & Explore)");
  assert.equal(info.package, "aisdk:antigravity");
  assert.equal(info.activation, "enabled");
  assert.deepEqual(
    models.map(({ id, name, variants }) => [id, name, variants]),
    [
      ["gemini-4-neon", "Gemini 4 Neon", variants("low", "medium", "high", "xhigh")],
      ["gemini-4-carbon", "Gemini 4 Carbon", variants("low", "medium", "high")],
      ["gemini-4-hydrogen", "Gemini 4 Hydrogen", variants("low", "medium", "high", "xhigh")],
      ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []],
      ["gemini-pro-orchestrator", "Orchestrator (Carbon)", []],
      ["gemini-pro-orchestrator-argon", "Orchestrator (Argon)", []],
      ["claude-opus-5-5", "Claude Opus 5.5", variants("low", "medium", "high")],
      ["claude-sonnet-5-5", "Claude Sonnet 5.5", variants("low", "medium", "high")],
    ],
  );
  for (const model of models) {
    assert.deepEqual(model.capabilities, { tools: false, input: ["text"], output: ["text"] });
    assert.equal(model.limit.context, 1_000_000);
  }
  assert.deepEqual(host.agents, {
    general: { model: neon },
    explore: { model: hydrogen },
    build: { model: parentModel },
  });
  const partial = await openHost(".", { agents: { explore: {} } });
  assert.deepEqual(partial.agents, { explore: { model: hydrogen } });
});

function variants(...efforts: string[]) {
  return efforts.map((effort) => ({ id: effort, settings: { effort } }));
}

test("request headers distinguish child, main, and unnamed child sessions; Antigravity refuses retries", async () => {
  const host = await openHost(".", {
    sessions: { parent: { agent: "general" }, child, unnamed: { parentID: "parent" } },
  });
  assert.deepEqual((await host.request()).headers, {
    [sessionHeader]: "child",
    [kindHeader]: "primary",
    [agentHeader]: "general",
  });
  assert.deepEqual((await host.request("parent", "generate")).headers, {
    [sessionHeader]: "parent",
    [kindHeader]: "generate",
    [agentHeader]: "",
  });
  assert.equal((await host.request("unnamed")).headers[agentHeader], "");
  assert.deepEqual((await host.request("child", "primary", parentModel)).headers, {
    [sessionHeader]: "child",
  });
  const decision: SessionRetryDecision = { retry: true, delay: 500 };
  assert.deepEqual(
    (await host.dispatch("session.retry", { model: neon, decision: { ...decision } })).decision,
    {
      retry: false,
    },
  );
  assert.deepEqual(
    (await host.dispatch("session.retry", { model: parentModel, decision: { ...decision } }))
      .decision,
    decision,
  );
});

test("child titles come from the first line of the newest user message", async () => {
  const host = await openHost(".");
  const message = (text: string) =>
    new Message({ role: "user", content: [{ type: "text", text }] });
  for (const [messages, expected] of [
    [
      [message("Old"), message("Summarize <message>\n  Fix checkout\nDetails\n</message> please.")],
      "Fix checkout",
    ],
    [[message(`${"0123456789".repeat(7)}\nMore`)], "0123456789".repeat(6)],
    [[message(" \n ")], "Antigravity subagent"],
    [[], "Antigravity subagent"],
  ] as const) {
    const event = await host.dispatch("session.title", { model: neon, messages: [...messages] });
    assert.equal(event.result, expected);
  }
  assert.equal(
    (await host.dispatch("session.title", { model: parentModel, messages: [message("Original")] }))
      .result,
    undefined,
  );
});

test("another provider can read Antigravity tool history in context and compaction", async () => {
  const host = await openHost(".");
  const input = { path: "notes.txt" };
  const tool: Part = {
    type: "tool-call",
    name: "read_file",
    id: "antigravity-call",
    input,
    providerExecuted: true,
  };
  const result: Part = {
    type: "tool-result",
    name: "read_file",
    id: tool.id,
    result: { type: "json", value: "Two lines" },
    providerExecuted: true,
  };
  const local = { ...tool, providerExecuted: false };
  const other = { ...tool, id: "other-call" };
  const assistant = new Message({ role: "assistant", content: [tool, result, local, other] });
  const ordinary = new Message({
    role: "assistant",
    content: [{ type: "text", text: "Ordinary history" }],
  });
  const nonAssistant = new Message({ role: "tool", content: [result] });
  const messages = [assistant, ordinary, nonAssistant];
  const history = () =>
    messages.map(({ role, content }) => new Message({ role, content: structuredClone(content) }));
  for (const hook of ["session.context", "session.compaction"] as const) {
    const rewritten = await host.dispatch(hook, { model: parentModel, messages: history() });
    assert.deepEqual(rewritten.messages, [
      new Message({
        role: "assistant",
        content: [
          { type: "text", text: 'Antigravity ran read_file {"path":"notes.txt"}' },
          { type: "text", text: 'read_file result: "Two lines"' },
          local,
          other,
        ],
      }),
      ordinary,
      nonAssistant,
    ]);
    assert.deepEqual(
      (await host.dispatch(hook, { model: neon, messages: history() })).messages,
      messages,
    );
  }
});

test("unrelated calls, configured native agents, and native continuations stay untouched", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory, {
    sessions: {
      parent: { model: parentModel },
      native: { model: parentModel, parentID: "parent" },
      implicit: { parentID: "parent" },
      child,
    },
  });
  for (const [tool, input] of [
    ["read", task],
    ["subagent", null],
    ["subagent", "invalid"],
    ["subagent", { ...task, agent: "build" }],
    ["subagent", { ...task, sessionID: "native", model: "openai/terra" }],
    ["subagent", { ...task, sessionID: "implicit", model: "openai/terra" }],
  ] as const) {
    assert.deepEqual((await host.delegate(input, tool)).input, input);
  }
  host.agents.general.model = parentModel;
  assert.deepEqual((await host.delegate(task)).input, task);
  host.agents.general.model = { providerID: "antigravity", id: "unknown" };
  assert.deepEqual((await host.delegate(task)).input, task);
  assert.deepEqual(await fake.calls(), []);
});

test("healthy quota keeps the configured model and explains that override on completed results only", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  assert.deepEqual((await host.delegate(task)).input, task);
  const notice =
    "general runs on antigravity/gemini-4-neon#medium, as configured. The requested model openai/terra applies only when Antigravity is out of quota.";
  const overridden = { ...task, model: "openai/terra" };
  for (const content of ["Found it.", [{ type: "text", text: "Found it." }], undefined]) {
    const call = await host.delegate({ ...overridden, sessionID: "child" });
    assert.deepEqual(call.input, { ...task, sessionID: "child" });
    const after = await host.dispatch("tool.execute.after", {
      ...call,
      status: "completed",
      result: { ...answer, content },
    });
    assert.deepEqual(after.result, {
      ...answer,
      content:
        typeof content === "string"
          ? `${notice}\n\nFound it.`
          : [{ type: "text", text: notice }, ...(content ?? [])],
      output: { ...answer.output, output: `${notice}\n\nFound it.` },
    });
  }
  const missingChild = await host.delegate({ ...overridden, sessionID: "missing" });
  assert.deepEqual(missingChild.input, { ...task, sessionID: "missing" });
  for (const status of ["failed", "completed"]) {
    assert.deepEqual(
      (await host.dispatch("tool.execute.after", { ...missingChild, status, result: answer }))
        .result,
      answer,
    );
  }
  assert.deepEqual(await fake.calls(), [
    { args: ["usage", "--json"], cwd: fake.directory, stdin: "" },
  ]);
});

test("exhausted quota routes to a requested, parent, or default OpenCode model and explains why", async (t) => {
  const fake = await executable(t);
  await fake.script("usage", quotaUsage(0));
  for (const { model, defaultModel, requested, expected } of [
    { model: parentModel, requested: "openai/terra#low", expected: "openai/terra#low" },
    { model: parentModel, expected: "openai/sol#high" },
    { model: parentModel, requested: "antigravity/claude-opus-5-5", expected: "openai/sol#high" },
    {
      defaultModel: { providerID: "native", id: "quick", variant: "low" },
      expected: "native/quick#low",
    },
    {
      defaultModel: { providerID: "native", id: "basic", variant: "default" },
      expected: "native/basic",
    },
    { model: { providerID: "native", id: "basic" }, expected: "native/basic" },
  ]) {
    const host = await openHost(fake.directory, {
      sessions: { parent: { model }, child },
      defaultModel,
    });
    const call = await host.delegate({ ...task, sessionID: "child", model: requested });
    assert.deepEqual(call.input, { ...task, sessionID: "child", model: expected });
    const { result } = await host.dispatch("tool.execute.after", {
      ...call,
      status: "completed",
      result: answer,
    });
    const notice =
      `Antigravity general was not used: its Gemini Models quota (Five-hour limit) is exhausted until ${resetTime}. ` +
      `This task runs as an OpenCode general subagent on ${expected} instead. ` +
      "Tell the user that Antigravity was out of quota and this task ran in OpenCode.";
    assert.equal(result.content, `${notice}\n\nFound it.`);
    assert.equal(result.output.output, result.content);
  }
  const host = await openHost(fake.directory, { sessions: { parent: {} } });
  await assert.rejects(
    host.delegate(task),
    /Antigravity general is out of quota and OpenCode has no model/,
  );
});

test("quota caches exhaustion until reset and a healthy reading for one minute", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(resetTime) - 5_000 });
  await fake.script("usage", quotaUsage(0));
  const fallback = { ...task, model: "openai/sol#high" };
  assert.deepEqual((await host.delegate(task)).input, fallback);
  await fake.script("usage", quotaUsage(0.5));
  t.mock.timers.tick(4_999);
  assert.deepEqual((await host.delegate(task)).input, fallback);
  assert.equal((await fake.calls()).length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual((await host.delegate(task)).input, task);
  assert.equal((await fake.calls()).length, 2);
  await fake.script("usage", quotaUsage(0));
  t.mock.timers.tick(59_999);
  assert.deepEqual((await host.delegate(task)).input, task);
  assert.equal((await fake.calls()).length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual((await host.delegate(task)).input, fallback);
  assert.equal((await fake.calls()).length, 3);
});

test("a failed, unparseable, or unlisted usage reading does not send the task to a fallback", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  await fake.script("usage", { exitCode: 4, stderr: "Usage endpoint unavailable" });
  assert.deepEqual((await host.delegate(task)).input, task);
  await fake.script("usage", quotaUsage(0));
  assert.deepEqual((await host.delegate(task)).input, { ...task, model: "openai/sol#high" });
  for (const spec of [{ stdout: "usage not available" }, quotaUsage(0, "Claude and GPT models")]) {
    const independent = await openHost(fake.directory);
    await fake.script("usage", spec);
    assert.deepEqual((await independent.delegate(task)).input, task);
  }
});

test("a quota-like turn failure invalidates the healthy reading for the next delegation", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  assert.deepEqual((await host.delegate(task)).input, task);
  await fake.script("usage", quotaUsage(0));
  assert.deepEqual((await host.delegate(task)).input, task);
  await fake.script("turn", {
    lines: [resultLine({ status: "ERROR", error: "RESOURCE_EXHAUSTED" })],
  });
  const parts = await collect(await host.languageModel(), { headers, prompt });
  assert.deepEqual(parts, [
    { type: "error", error: new Error("Antigravity general: RESOURCE_EXHAUSTED") },
  ]);
  assert.deepEqual((await host.delegate(task)).input, { ...task, model: "openai/sol#high" });
  assert.deepEqual(
    (await fake.calls()).map(({ args }) => args[0]),
    ["usage", "--agent", "usage"],
  );
});

test("the SDK model streams only for General or Explore child sessions", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  const model = await host.languageModel();
  assert.equal(model.specificationVersion, "v3");
  assert.equal(model.provider, "antigravity");
  assert.equal(model.modelId, "gemini-4-neon");
  await assert.rejects(async () => model.doGenerate({ prompt }), /only support streaming/);
  await assert.rejects(
    async () => model.doStream({ prompt }),
    /Choose another model for this session/,
  );
  await assert.rejects(
    async () => model.doStream({ prompt, headers: { [agentHeader]: "build" } }),
    /Choose another model for build/,
  );
  await assert.rejects(
    async () => model.doStream({ prompt, headers: (await host.request("parent")).headers }),
    /only for the General and Explore subagents/,
  );
  assert.deepEqual(await fake.calls(), []);
});

test("CLI turns use the workspace, isolate secrets, grant registered skill directories, and honor effort", async (t) => {
  const fake = await executable(t);
  const skillDir = join(dirname(fake.directory), "registered-skill");
  const host = await openHost(fake.directory, {
    skills: [{ path: join(skillDir, "SKILL.md") }, { path: "relative/SKILL.md" }, {}],
  });
  for (const subdir of ["nested", ".git", "node_modules"])
    await mkdir(join(fake.directory, subdir));
  for (const file of [
    ".env",
    "nested/.env.local",
    ".env.example",
    ".git/.env",
    "node_modules/.env",
  ]) {
    await writeFile(join(fake.directory, file), "fixture");
  }
  const parts = await collect(await host.languageModel(), {
    headers: (await host.request()).headers,
    prompt: [{ role: "system", content: "Do not send on first turn" }, ...prompt],
    providerOptions: { antigravity: { effort: "xhigh" } },
  });
  assert.deepEqual(parts.slice(0, -1), [
    { type: "text-start", id: "response" },
    { type: "text-delta", id: "response", delta: "Done." },
    { type: "text-end", id: "response" },
  ]);
  assert.equal(parts.at(-1)?.type, "finish");
  const [call] = await fake.calls();
  assert.equal(call.cwd, fake.directory);
  assert.equal(delegatedText(call), "Delegated task:\nRead the release notes.");
  const settingsIndex = call.args.indexOf("--settings");
  assert.deepEqual(call.args.slice(0, settingsIndex), [
    "--agent",
    "opencode-general",
    "--model",
    "gemini-4-neon",
    "--effort",
    "xhigh",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--print-timeout",
    "15m",
    "--sandbox",
    "--disable-slash-commands",
    "--mode=accept-edits",
  ]);
  const settings = JSON.parse(call.args[settingsIndex + 1]);
  settings.permissions.deny.sort();
  assert.deepEqual(settings, {
    toolPermission: "proceed-in-sandbox",
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: ["mcp(local-search_search/search_workspace)", `read_file(${skillDir})`],
      deny: ["read_file(.env)", "read_file(nested/.env.local)"],
    },
  });
  assert.deepEqual(call.args.slice(settingsIndex + 2), []);
});

test("turns resume only the matching primary session and send the right amount of history", async (t) => {
  const fake = await executable(t);
  const sessions = { child: { ...child }, other: { ...child } };
  const host = await openHost(fake.directory, { sessions });
  await fake.script("turn", { lines: [{ event: "init", conversation_id: "gen-123" }, reply] });
  const model = await host.languageModel();
  const turns: LanguageModelV3Prompt = [
    { role: "system", content: "Check the docs." },
    user("Read the release notes."),
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "other", toolName: "read", input: { path: "notes" } },
        { type: "text", text: "Done." },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "other",
          toolName: "read",
          output: { type: "text", value: "Provider-only row" },
        },
      ],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Read the changelog." },
        { type: "text", text: "Only highlights." },
      ],
    },
  ];
  await collect(model, { headers: (await host.request()).headers, prompt });
  await fake.script("turn", {
    lines: [{ event: "init", conversation_id: "must-not-overwrite" }, reply],
  });
  await collect(model, { headers: (await host.request()).headers, prompt: turns });
  await collect(model, {
    headers: (await host.request("child", "compaction")).headers,
    prompt: turns,
  });
  await collect(model, { headers: (await host.request()).headers, prompt: turns });
  await collect(model, { headers: (await host.request("other")).headers, prompt: turns });
  sessions.child.agent = "explore";
  const explore = await host.languageModel(hydrogen);
  await fake.script("turn", { lines: [{ event: "init", conversation_id: "exp-456" }, reply] });
  await collect(explore, { headers: (await host.request()).headers, prompt: turns });
  await collect(explore, { headers: (await host.request()).headers, prompt: turns });
  const calls = await fake.calls();
  const full =
    "Delegated task:\nsystem:\nCheck the docs.\n\nuser:\nRead the release notes.\n\nassistant:\nDone.\n\nuser:\nRead the changelog.\nOnly highlights.";
  const latest = "Delegated task:\nRead the changelog.\nOnly highlights.";
  assert.deepEqual(calls.map(delegatedText), [
    "Delegated task:\nRead the release notes.",
    latest,
    full,
    latest,
    full,
    full,
    latest,
  ]);
  assert.deepEqual(
    calls.map(({ args }) => {
      const i = args.indexOf("--conversation");
      return i === -1 ? null : args[i + 1];
    }),
    [null, "gen-123", null, "gen-123", null, null, "exp-456"],
  );
  assert.equal(calls[5].args[1], "opencode-explore");
  assert.equal(calls[5].args[3], "gemini-4-hydrogen");
  assert.ok(calls.every(({ args }) => !args.includes("--effort")));
  assert.deepEqual(
    JSON.parse(calls[0].args[calls[0].args.indexOf("--settings") + 1]).permissions.deny,
    [],
  );
});

test("streamed text and terminal tool steps render in order without duplicating the result text", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  const step = (step_index: number, fields: object) => ({
    event: "step_update",
    step_update: { conversation_id: "conv-1", step_index, ...fields },
  });
  const text = (index: number, text_delta: string) =>
    step(index, { step_type: "agent_response", text_delta });
  const tool = (index: number, state: string, fields: object = {}) =>
    step(index, {
      step_type: "tool",
      tool_name: "read_file",
      state,
      ...fields,
    });
  await fake.script("turn", {
    lines: [
      "not JSON",
      { event: "init" },
      text(1, "Hello "),
      text(1, "world"),
      text(2, "Next"),
      text(2, ""),
      tool(3, "ACTIVE"),
      tool(3, "DONE", { tool_info: { parameters: { path: "notes.txt" }, output: "Two lines" } }),
      tool(4, "ERROR"),
      text(5, "After the tool."),
      resultLine({
        status: "SUCCESS",
        response: "Do not repeat",
        usage: {
          input_tokens: 10,
          cache_read_tokens: 2,
          output_tokens: 8,
          thinking_tokens: 4,
        },
      }),
    ],
  });
  const parts = await collect(await host.languageModel(), {
    headers: (await host.request()).headers,
    prompt,
    providerOptions: { antigravity: { effort: 42 } },
  });
  assert.deepEqual(parts, [
    { type: "text-start", id: "text-1" },
    { type: "text-delta", id: "text-1", delta: "Hello " },
    { type: "text-delta", id: "text-1", delta: "world" },
    { type: "text-end", id: "text-1" },
    { type: "text-start", id: "text-2" },
    { type: "text-delta", id: "text-2", delta: "Next" },
    { type: "text-end", id: "text-2" },
    {
      type: "tool-call",
      toolCallId: "antigravity-conv-1-3",
      toolName: "read_file",
      input: '{"path":"notes.txt"}',
      providerExecuted: true,
    },
    {
      type: "tool-result",
      toolCallId: "antigravity-conv-1-3",
      toolName: "read_file",
      result: "Two lines",
      isError: false,
      providerExecuted: true,
    },
    {
      type: "tool-call",
      toolCallId: "antigravity-conv-1-4",
      toolName: "read_file",
      input: "{}",
      providerExecuted: true,
    },
    {
      type: "tool-result",
      toolCallId: "antigravity-conv-1-4",
      toolName: "read_file",
      result: "ERROR",
      isError: true,
      providerExecuted: true,
    },
    { type: "text-start", id: "text-5" },
    { type: "text-delta", id: "text-5", delta: "After the tool." },
    { type: "text-end", id: "text-5" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "SUCCESS" },
      usage: {
        inputTokens: { total: 10, noCache: undefined, cacheRead: 2, cacheWrite: undefined },
        outputTokens: { total: 8, text: undefined, reasoning: 4 },
      },
    },
  ]);
  assert.ok(!(await fake.calls())[0].args.includes("--effort"));
});

test("the stream surfaces actionable CLI failures without a successful finish", async (t) => {
  const fake = await executable(t);
  const host = await openHost(fake.directory);
  const model = await host.languageModel();
  const denied =
    "Antigravity denied write_file, terminal. The delegated task needs an action outside the workspace policy.";
  const denied_actions = [{ action: "write_file" }, { action: "terminal" }];
  for (const [spec, error] of [
    [
      { lines: [resultLine({ status: "ERROR", error: "Supplied error" })], exitCode: 3 },
      "Supplied error",
    ],
    [{ lines: [resultLine({ status: "FAILED" })] }, "agy status FAILED"],
    [{ lines: [resultLine({})] }, "agy status missing"],
    [{ lines: [resultLine({ status: "SUCCESS", denied_actions })] }, denied],
    [
      { lines: [resultLine({ status: "SUCCESS", denied_actions, response: "  Partial reply. " })] },
      `${denied} Its reply before the denial: Partial reply.`,
    ],
    [
      { lines: [resultLine({ status: "SUCCESS", response: " \n " })] },
      "Antigravity finished without a response.",
    ],
    [{ lines: [{ event: "result" }] }, "agy exited without a result"],
    [{ stderr: "\nAuthentication expired.  \n", exitCode: 9 }, "Authentication expired."],
    [{ exitCode: 7 }, "agy exited with 7"],
  ] satisfies [Script, string][]) {
    await fake.script("turn", spec);
    assert.deepEqual(await collect(model, { headers, prompt }), [
      { type: "error", error: new Error(`Antigravity general: ${error}`) },
    ]);
  }
});

test("the model refuses to start agy if ripgrep cannot scan the workspace", async (t) => {
  const fake = await executable(t);
  const host = await openHost(join(fake.directory, "missing"));
  const model = await host.languageModel();
  await assert.rejects(
    async () => model.doStream({ headers, prompt }),
    /Could not list the workspace's .env files with ripgrep/,
  );
  assert.deepEqual(await fake.calls(), []);
});

function assertStopped(pid: number) {
  // A killed orphan can briefly remain as a zombie until the OS reaps it.
  const { stdout, status } = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  });
  if (status === 1) assert.equal(stdout.trim(), "");
  else {
    assert.equal(status, 0);
    assert.match(stdout.trim(), /^Z/, `process ${pid} is still running`);
  }
}

test("cancelling the model stream stops agy and closes the reader", async (t) => {
  const fake = await executable(t);
  await fake.script("turn", { wait: "leader" });
  const host = await openHost(fake.directory);
  const model = await host.languageModel();
  const { stream } = await model.doStream({
    headers,
    prompt,
    abortSignal: AbortSignal.timeout(5_000),
  });
  const reader = stream.getReader();
  try {
    const [pid] = await fake.pids(1);
    await reader.cancel();
    assert.deepEqual(await reader.read(), { done: true, value: undefined });
    assertStopped(pid);
  } finally {
    await reader.cancel();
  }
});

test("the default CLI call selects the Explore profile and works with buffered output", async (t) => {
  const fake = await executable(t);
  await fake.script("turn", { stdout: "report\n", stderr: "warning\n" });
  const turn = agyCall("explore", { prompt: "Find the config." });
  const output = await runAgy(turn.args, fake.directory, t.signal, { input: turn.input });
  assert.deepEqual(output, { stdout: "report\n", stderr: "warning\n" });
  const [call] = await fake.calls();
  assert.deepEqual(call.args.slice(0, 6), [
    "--agent",
    "opencode-explore",
    "--model",
    "gemini-4-hydrogen",
    "--effort",
    "medium",
  ]);
  assert.equal(call.cwd, fake.directory);
  assert.equal(delegatedText(call), "Delegated task:\nFind the config.");
});

test("the CLI runner never starts an already aborted turn and reaps a detached grandchild on abort", async (t) => {
  const fake = await executable(t);
  const reason = new Error("Caller already stopped");
  assert.throws(() => runAgy([], fake.directory, AbortSignal.abort(reason)), reason);
  assert.deepEqual(await fake.calls(), []);

  await fake.script("turn", { wait: "tree" });
  const abort = new AbortController();
  const run = runAgy([], fake.directory, abort.signal);
  const rejected = assert.rejects(run, /The operation was aborted/);
  try {
    const [leader, grandchild] = await fake.pids(2);
    abort.abort();
    await rejected;
    await t.waitFor(
      () => {
        assertStopped(leader);
        assertStopped(grandchild);
      },
      { timeout: 3_000 },
    );
  } finally {
    abort.abort();
    await rejected;
  }
});

test("the CLI runner reports nonzero, signaled, and missing executable failures", async (t) => {
  const fake = await executable(t);
  await fake.script("turn", {
    exitCode: 17,
    stdout: "report",
    stderr: "permission denied",
    skipInput: true,
  });
  await assert.rejects(runAgy([], fake.directory, t.signal, { input: "x".repeat(1024 * 1024) }), {
    message: "agy exited with 17",
    stdout: "report",
    stderr: "permission denied",
  });
  await fake.script("turn", { signal: "SIGTERM" });
  await assert.rejects(runAgy([], fake.directory, t.signal), {
    message: "agy exited with SIGTERM",
  });
  await rm(join(fake.bin, "agy"));
  process.env.PATH = fake.bin;
  await assert.rejects(runAgy([], fake.directory, t.signal), {
    code: "ENOENT",
    syscall: "spawn agy",
  });
});

test("when process inspection fails, the CLI runner still stops agy and reports the cleanup error", async (t) => {
  const fake = await executable(t);
  await fake.script("turn", { wait: "leader" });
  const fakePs = join(fake.bin, "ps");
  await writeFile(fakePs, "#!/bin/sh\nexit 17\n", { mode: 0o755 });
  const abort = new AbortController();
  const rejected = assert.rejects(
    runAgy([], fake.directory, abort.signal),
    /The operation was aborted; cleanup failed:.*ps/,
  );
  try {
    const [pid] = await fake.pids(1);
    abort.abort();
    await rejected;
    await rm(fakePs);
    assertStopped(pid);
  } finally {
    abort.abort();
    await rejected;
  }
});

test("the CLI runner rejects oversized output on buffered stdout, stderr, and streaming lines", async (t) => {
  const fake = await executable(t);
  for (const overflow of ["stdout", "stderr"] as const) {
    await fake.script("turn", { overflow });
    await assert.rejects(runAgy([], fake.directory, t.signal), {
      message: `${overflow} exceeded 16777216 bytes`,
    });
  }
  await fake.script("turn", { overflow: "stdout" });
  const host = await openHost(fake.directory);
  assert.deepEqual(await collect(await host.languageModel(), { headers, prompt }), [
    {
      type: "error",
      error: new Error("Antigravity general: a stdout line exceeded 16777216 bytes"),
    },
  ]);
});
