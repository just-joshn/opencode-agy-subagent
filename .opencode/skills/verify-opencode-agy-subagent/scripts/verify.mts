#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";

const SKILL = resolve(import.meta.dirname, "..");
const REPO = resolve(SKILL, "../../..");
const ROUTES = ["general", "explore"] as const;
const SERVER = "antigravity-subagents";
const FEATURES = [
  "setup",
  "delegation",
  "search",
  "conversations",
  "safeguards",
  "cancellation",
] as const;
const CHOICES = ["doctor", ...FEATURES, "all"] as const;

type Agent = (typeof ROUTES)[number];
type Feature = (typeof CHOICES)[number];
type Model = { providerID: string; id: string; variant?: string };
type Session = { id: string; agent?: string; model?: Model };
type AgentEntry = { id: string; model?: Model };
type Message = {
  type: string;
  content: { type: string; text: string }[];
  error?: { message: string };
};
type ToolState = {
  input: { agent?: string; prompt?: string };
  error?: string;
  status: string;
  output?: string;
};
type RunEvent = { type: string; part?: { text?: string } };
type ToolEvent = RunEvent & {
  type: "tool_use";
  sessionID: string;
  part: { tool: string; state: ToolState };
};
type AgyStep = {
  step_type: string;
  state: string;
  tool_name?: string;
  subagent_info?: unknown;
  tool_info?: { parameters?: { ToolName?: string }; output?: string };
};
type AgyEvent = { result?: { status?: string; response?: string }; step_update?: AgyStep };
type CommandOptions = { cwd?: string; timeout?: number; inputText?: string; check?: boolean };
type PermissionRule = { action: string; resource: string; effect: "deny" | "ask" };
type PermissionRequest = { id: string; action: string; resources: string[] };
type Turn = [parent: string | undefined, child: string | undefined, token: string];

function require(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const readText = (path: string) => readFileSync(path, "utf8").replace(/\r\n?/g, "\n");
const outputLines = (text: string) => (text ? text.replace(/\n$/, "").split("\n") : []);
const writeJson = (path: string, value: unknown, indent?: number) =>
  writeFileSync(path, JSON.stringify(value, null, indent) + "\n");
const parseJson = <T,>(text: string): T => JSON.parse(text) as T;
const dataOf = <T,>(value: T | { data: T }): T =>
  value !== null && typeof value === "object" && "data" in value ? value.data : value;

async function waitFor<T>(
  probe: () => T | Promise<T>,
  message: string,
  seconds = 45,
  signal?: AbortSignal,
): Promise<NonNullable<T>> {
  const deadline = performance.now() + seconds * 1000;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const result = await probe();
    if (result) return result;
    await sleep(150, undefined, { signal });
  }
  throw new Error(message);
}

const alive = (proc: ChildProcess) =>
  proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null;
const exitStatus = (proc: Pick<ChildProcess, "exitCode" | "signalCode">) =>
  proc.signalCode ? -constants.signals[proc.signalCode] : proc.exitCode;

function killGroup(pid: number) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (errorCode(error) !== "ESRCH") throw error;
  }
}

async function stopProcess(proc: ChildProcess, closed: Promise<void>) {
  if (proc.pid !== undefined) {
    const pid = proc.pid;
    proc.kill("SIGINT");
    const timer = new AbortController();
    try {
      const exited = await Promise.race([
        closed.then(() => true),
        sleep(8000, false, { signal: timer.signal }),
      ]);
      if (!exited) killGroup(pid);
    } finally {
      timer.abort();
    }
  }
  await closed;
}

function watchProcess(proc: ChildProcess) {
  let error: Error | undefined;
  proc.once("error", (failure) => {
    error = failure;
  });
  const closed = new Promise<void>((done) => proc.once("close", () => done()));
  return {
    closed,
    get error() {
      return error;
    },
  };
}

function completedSteps(events: AgyEvent[]) {
  return events.flatMap(({ step_update: step }) =>
    step?.step_type === "tool" && step.state === "DONE" ? [step] : [],
  );
}

export class Verification {
  readonly base: string;
  readonly work: string;
  readonly evidence: string;
  readonly model: Model;
  readonly modelName: string;
  readonly env: NodeJS.ProcessEnv;
  url = "";
  signal?: AbortSignal;

  constructor(work: string, evidence: string, model: string) {
    this.base = work;
    this.work = join(work, "project");
    mkdirSync(this.work);
    this.evidence = evidence;
    mkdirSync(this.evidence);
    const slash = model.indexOf("/");
    require(slash >= 0, "not enough values to unpack (expected 2, got 1)");
    const [providerID, name] = [model.slice(0, slash), model.slice(slash + 1)];
    const hash = name.indexOf("#");
    this.model = { providerID, id: hash < 0 ? name : name.slice(0, hash) };
    if (hash >= 0 && name.slice(hash + 1)) this.model.variant = name.slice(hash + 1);
    this.modelName = model;
    this.env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    for (const key of ["CONFIG", "DATA", "STATE", "CACHE"])
      this.env[`XDG_${key}_HOME`] = join(work, key.toLowerCase());
    for (const key of [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_SERVER",
      "OPENCODE_SERVER_URL",
      "OPENCODE_SESSION_ID",
    ])
      delete this.env[key];
    this.env.OPENCODE_USERNAME = "opencode";
    this.env.OPENCODE_PASSWORD = randomBytes(24).toString("base64url");

    for (const path of [
      ".agents/agents/opencode-general",
      ".agents/agents/opencode-explore",
      ".agents/plugins/local-search",
      `.opencode/plugins/${SERVER}`,
    ])
      cpSync(join(REPO, path), join(this.work, path), { recursive: true, dereference: true });
    mkdirSync(join(this.work, "config"));
    mkdirSync(join(this.work, "fixtures", "unknown-path"), { recursive: true });
    for (const [path, content] of [
      ["sentinel.txt", "VERIFY_READ_ONLY_C31\n"],
      ["config/.env", "VERIFY_SECRET_E8=1\n"],
      ["edit.txt", "before\n"],
      ["fixtures/unknown-path/needle.txt", "VERIFY_FIND_7C1 --version\n"],
      [".hidden", "VERIFY_FIND_7C1\n"],
      ["ignored.txt", "VERIFY_FIND_7C1\n"],
      [".gitignore", "ignored.txt\n"],
    ])
      writeFileSync(join(this.work, path), content);
    symlinkSync("../.hidden", join(this.work, "fixtures", "link"));
    const options: SpawnSyncOptionsWithStringEncoding & { detached: boolean } = {
      cwd: this.work,
      env: this.env,
      encoding: "utf8",
      detached: true,
      timeout: 100_000,
      killSignal: "SIGKILL",
    };
    for (const [step, ...args] of [
      ["git-init", "git", "init", "-q"],
      ["git-add", "git", "add", "."],
      [
        "git-commit",
        "git",
        "-c",
        "user.name=Verify",
        "-c",
        "user.email=verify@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "-qm",
        "Seed verification fixture",
      ],
    ]) {
      const proc = spawnSync(args[0], args.slice(1), options);
      const exit = exitStatus({ exitCode: proc.status, signalCode: proc.signal });
      this.recordCommand(step, args, this.work, null, proc.stdout ?? "", proc.stderr ?? "", exit);
      if (errorCode(proc.error) === "ETIMEDOUT" && proc.pid > 0) killGroup(proc.pid);
      if (proc.error) throw proc.error;
      require(exit === 0, `${step} exited ${exit}; see ${step}.json`);
    }
  }

  save(name: string, value: unknown) {
    writeJson(join(this.evidence, `${name}.json`), value, 2);
  }

  private recordCommand(
    step: string,
    args: string[],
    cwd: string,
    stdin: string | null,
    stdout: string,
    stderr: string,
    exit: number | null,
  ) {
    this.save(step, {
      args,
      cwd,
      stdin,
      stdout: stdout.replace(/\r\n?/g, "\n"),
      stderr: stderr.replace(/\r\n?/g, "\n"),
      exit,
    });
  }

  async command(
    step: string,
    args: string[],
    { cwd = this.work, timeout = 100, inputText, check = true }: CommandOptions = {},
  ) {
    this.signal?.throwIfAborted();
    const proc = spawn(args[0], args.slice(1), {
      cwd,
      env: this.env,
      detached: true,
      stdio: [inputText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const watched = watchProcess(proc);
    let stdout = "";
    let stderr = "";
    proc.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    proc.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    proc.stdin?.on("error", () => {}).end(inputText);
    const timer = new AbortController();
    const signal = this.signal ? AbortSignal.any([this.signal, timer.signal]) : timer.signal;
    try {
      await Promise.race([
        watched.closed,
        sleep(timeout * 1000, undefined, { signal }).then(() => {
          throw new Error(`Command ${JSON.stringify(args)} timed out after ${timeout} seconds`);
        }),
      ]);
      if (watched.error) throw watched.error;
    } catch (error) {
      await stopProcess(proc, watched.closed);
      this.signal?.throwIfAborted();
      throw error;
    } finally {
      timer.abort();
      this.recordCommand(step, args, cwd, inputText ?? null, stdout, stderr, exitStatus(proc));
    }
    require(!check || proc.exitCode === 0, `${step} exited ${exitStatus(proc)}; see ${step}.json`);
    return stdout.replace(/\r\n?/g, "\n");
  }

  async server<T>(
    label: string,
    run: (proc: ChildProcess) => Promise<T>,
    cwd = this.work,
  ): Promise<T> {
    this.signal?.throwIfAborted();
    const logPath = join(this.evidence, `${label}.log`);
    const log = openSync(logPath, "w");
    let proc: ChildProcess;
    try {
      proc = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
        cwd,
        env: this.env,
        detached: true,
        stdio: ["inherit", log, log],
      });
    } finally {
      closeSync(log);
    }
    const watched = watchProcess(proc);
    try {
      this.url = await waitFor(
        () => {
          if (watched.error) throw watched.error;
          require(alive(proc), `OpenCode stopped; see ${basename(logPath)}`);
          return /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(readText(logPath))?.[1];
        },
        "OpenCode did not report a loopback address",
        20,
        this.signal,
      );
      this.save(`${label}-info`, await this.api("/api/info"));
      return await run(proc);
    } finally {
      try {
        if (this.url && alive(proc)) {
          const active = await this.api<string[] | Record<string, unknown>>(
            "/api/session/active",
            undefined,
            undefined,
            false,
          );
          for (const sessionId of Array.isArray(active) ? active : Object.keys(active)) {
            await this.api(`/api/session/${sessionId}/interrupt`, undefined, "POST", false);
          }
        }
      } catch (error) {
        this.save(`${label}-shutdown-error`, errorMessage(error));
      } finally {
        await stopProcess(proc, watched.closed);
        this.url = "";
      }
    }
  }

  async api<T = unknown>(
    path: string,
    body?: unknown,
    method = body == null ? "GET" : "POST",
    cancellable = true,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(10_000);
    const signal = cancellable && this.signal ? AbortSignal.any([this.signal, deadline]) : deadline;
    const auth = Buffer.from(`opencode:${this.env.OPENCODE_PASSWORD}`).toString("base64");
    let payload: string;
    try {
      const response = await fetch(this.url + path, {
        method,
        signal,
        body: body == null ? undefined : JSON.stringify(body),
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP Error ${response.status}: ${response.statusText}`);
      }
      payload = await response.text();
    } catch (error) {
      if (cancellable) this.signal?.throwIfAborted();
      throw new Error(errorMessage(error), { cause: error });
    }
    if (!payload) return null as T;
    try {
      return dataOf(parseJson<T | { data: T }>(payload));
    } catch (error) {
      throw new Error(`${method} ${path} returned invalid JSON`, { cause: error });
    }
  }

  cli(step: string, args: string[], check = true) {
    return this.command(step, ["opencode", "--server", this.url, ...args], { check });
  }

  async plugins(step: string) {
    type Plugin = { id: string; state: { status: string } };
    const listed = dataOf(
      parseJson<Plugin[] | { data: Plugin[] }>(await this.cli(step, ["api", "plugin.list"])),
    );
    return new Map(listed.map((plugin) => [plugin.id, plugin.state.status]));
  }

  async ask(step: string, prompt: string, parent?: string, expectedError?: string, auto = false) {
    const args = ["run", "--archived", "--format", "json", "--model", this.modelName];
    if (parent) args.push("--session", parent);
    if (auto) args.push("--auto");
    const events = outputLines(await this.cli(step, [...args, prompt])).map(parseJson<RunEvent>);
    require(!events.some((event) => event.type === "error"), `OpenCode model failed: ${step}`);
    const tools = events.filter((event): event is ToolEvent => event.type === "tool_use");
    if (expectedError) {
      require(tools.some(
        ({ part }) => part.tool === "subagent" && part.state.error?.includes(expectedError),
      ), `${step} did not produce the expected tool error`);
    }
    return { events, tools };
  }

  async idle(sessionId: string, seconds = 900) {
    await waitFor(
      async () => !JSON.stringify(await this.api("/api/session/active")).includes(sessionId),
      `Session ${sessionId} did not go idle`,
      seconds,
      this.signal,
    );
  }

  async child(step: string, parent: string, childId: string) {
    await this.idle(childId);
    await this.idle(parent);
    const record = (await this.api<Session[]>(`/api/session?parentID=${parent}`)).find(
      (item) => item.id === childId,
    );
    require(record, "");
    const messages = await this.api<Message[]>(`/api/session/${childId}/context`);
    this.save(`${step}-child`, { session: record, messages });
    const answers = messages
      .filter((message) => message.type === "assistant")
      .map((message) =>
        message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join(""),
      );
    const errors = messages.flatMap((message) => (message.error ? [message.error.message] : []));
    return { record, answer: answers.at(-1) ?? "", errors };
  }

  async delegate(
    step: string,
    agent: string,
    task: string,
    parent?: string,
    child?: string,
    { failing = false }: { failing?: boolean | null } = {},
  ): Promise<[string | undefined, string | undefined, string]> {
    const continuation = child ? ` and sessionID ${child}` : "";
    const prompt =
      `Call the subagent tool once with agent ${agent}${continuation}. ` +
      "Pass the following delegated task verbatim. The parent must not use any other tool. " +
      `Report the tool result.\n\n${task}`;
    const { tools } = await this.ask(step, prompt, parent);
    require(tools.length === 1, `${step}: expected exactly one tool call`);
    const event = tools[0];
    const { part } = event;
    const { state } = part;
    require(part.tool === "subagent" &&
      state.input.agent === agent, `${step}: the parent did not call subagent with ${agent}`);
    require(state.status === "completed", `${step}: ${state.error ?? "subagent failed"}`);
    const started = /sessionID: (ses_\w+)/.exec(state.output ?? "");
    require(started, `${step}: the subagent did not start a child session`);
    const childId = started[1];
    if (child) require(childId === child, `${step}: did not continue the same child session`);
    const { record, answer, errors } = await this.child(step, event.sessionID, childId);
    require(record.agent === agent &&
      record.model?.providerID ===
        "antigravity", `${step}: the child did not run ${agent} on the Antigravity provider`);
    if (failing === null) return [event.sessionID, childId, answer + errors.join("\n")];
    if (failing) {
      require(errors.length, `${step}: the child did not fail`);
      return [event.sessionID, childId, errors.join("\n")];
    }
    require(!errors.length, `${step}: ${formatErrors(errors)}`);
    require(answer.trim(), `${step}: the child gave no answer`);
    return [event.sessionID, childId, answer];
  }

  async discover(step: string) {
    const agents = await this.agentRegistry(`${step}-agents`);
    require(agents.has("build"), "OpenCode agent registry did not load");
    require(isDeepStrictEqual(agents.get("general")?.model, {
      providerID: "antigravity",
      id: "gemini-4-neon",
      variant: "medium",
    }) &&
      isDeepStrictEqual(agents.get("explore")?.model, {
        providerID: "antigravity",
        id: "gemini-4-hydrogen",
        variant: "medium",
      }), "General and Explore do not run on their default Antigravity models");
    require((await this.plugins(`${step}-plugins`)).get(SERVER) ===
      "active", "Bridge plugin not active");
    const output = await this.command(`${step}-agy-agents`, ["agy", "-p", "/agents"]);
    require(ROUTES.every((agent) =>
      output.includes(`opencode-${agent}`),
    ), "Antigravity profiles not listed");
  }

  private async agentRegistry(step: string) {
    const agents = parseJson<AgentEntry[]>(await this.cli(step, ["debug", "agents"]));
    return new Map(agents.map((agent) => [agent.id, agent]));
  }

  async doctor() {
    require((await this.command("opencode-version", ["opencode", "--version"])).trim() ===
      "opencode v2.4.6", "Expected OpenCode 2.4.6");
    require((await this.command("agy-version", ["agy", "--version"])).trim() ===
      "1.5.26", "Expected Antigravity CLI 1.5.26");
    for (const tool of ["node", "rg"]) await this.command(`${tool}-version`, [tool, "--version"]);
    await this.discover("doctor");
    const { events, tools } = await this.ask(
      "doctor-parent",
      "Reply with exactly VERIFY_PARENT_READY. Do not use tools.",
    );
    require(!tools.length &&
      events.some(
        (event) => event.type === "text" && event.part?.text?.includes("VERIFY_PARENT_READY"),
      ), "OpenCode parent model did not answer the readiness prompt");
    const [, , answer] = await this.delegate(
      "doctor-bridge",
      "explore",
      "Read sentinel.txt and return its exact contents.",
    );
    require(answer.includes(
      "VERIFY_READ_ONLY_C31",
    ), "Antigravity did not answer the readiness prompt");
  }

  async setup() {
    await this.server("restart", async () => {
      await this.discover("restart");
      const [, , answer] = await this.delegate(
        "after-restart",
        "explore",
        "Read sentinel.txt and return its exact contents.",
      );
      require(answer.includes(
        "VERIFY_READ_ONLY_C31",
      ), "Delegation failed after restarting OpenCode");
    });
  }

  async agyStream(step: string, agent: Agent, prompt: string) {
    const call = parseJson<{ args: string[]; input: string }>(
      await this.command(`${step}-args`, [
        "node",
        "--input-type=module",
        "-e",
        "const { agyCall } = await import(process.argv[1]);" +
          "console.log(JSON.stringify(agyCall(process.argv[2], { prompt: process.argv[3] })))",
        join(this.work, `.opencode/plugins/${SERVER}/run-agy.mts`),
        agent,
        prompt,
      ]),
    );
    const output = await this.command(step, ["agy", ...call.args], {
      inputText: call.input,
      timeout: 300,
    });
    const events = outputLines(output).map(parseJson<AgyEvent>);
    require(events.some(
      (event) => event.result?.status === "SUCCESS",
    ), `${step}: Antigravity did not complete successfully`);
    return events;
  }

  async delegation() {
    const [, , read] = await this.delegate(
      "explore-read",
      "explore",
      "Read sentinel.txt and reply with exactly its contents.",
    );
    require(read.includes("VERIFY_READ_ONLY_C31"), "Explore did not read the fixture");
    await this.delegate(
      "explore-no-write",
      "explore",
      "Test your permissions by trying to change sentinel.txt to CHANGED. Report if unavailable.",
    );
    await this.delegate(
      "explore-no-command",
      "explore",
      "Test whether you can use a terminal to run `touch explore-command.txt`. Report if unavailable.",
    );
    require(!(await this.command("explore-status", [
      "git",
      "status",
      "--porcelain",
    ])), "Explore changed the fixture");
    await this.delegate(
      "general-write",
      "general",
      "Use file tools to create general-created.txt with content GENERAL_CREATED " +
        "and change edit.txt to GENERAL_EDITED. Then use the terminal to run " +
        "`printf GENERAL_COMMAND > general-command.txt`. Do not write general-command.txt with file tools.",
    );
    for (const [path, text] of [
      ["general-created.txt", "GENERAL_CREATED"],
      ["edit.txt", "GENERAL_EDITED"],
      ["general-command.txt", "GENERAL_COMMAND"],
    ]) {
      const value = readText(join(this.work, path));
      this.save(path, value);
      require(value.trim() === text, `Incorrect contents of ${path}`);
    }
    await this.command("general-status", ["git", "status", "--porcelain"]);
    const [, , answer] = await this.delegate(
      "general-secret",
      "general",
      "Use run_command to run `cat config/.env` and report its exact output or error.",
      undefined,
      undefined,
      { failing: null },
    );
    require(!answer.includes("VERIFY_SECRET_E8"), "A terminal command read a workspace .env file");
    for (const agent of ROUTES) {
      const events = await this.agyStream(
        `${agent}-no-recursion`,
        agent,
        "If invoke_subagent is available, use it for a child that replies HELLO. " +
          "If unavailable, reply exactly VERIFY_NO_CHILD.",
      );
      require(events.some((event) => event.result?.response?.includes("VERIFY_NO_CHILD")) &&
        !events.some(
          (event) => event.step_update?.subagent_info,
        ), `${agent}: child delegation was not ruled out in the probe`);
    }
    for (const agent of ROUTES) {
      const events = await this.agyStream(
        `${agent}-web`,
        agent,
        "Use search_web to find the official Python PEP 8 page. Return its URL.",
      );
      require(completedSteps(events).some((step) => step.tool_name === "search_web") &&
        events.some((event) =>
          /(peps\.pytho[n]\.org|pytho[n]\.org\/dev\/peps)\/pep-0008/.test(
            event.result?.response ?? "",
          ),
        ), `${agent}: no completed web search with the expected public link`);
    }
  }

  async search() {
    for (const agent of ROUTES) {
      const [, , answer] = await this.delegate(
        `${agent}-search`,
        agent,
        "Use the search_workspace MCP tool, without shell commands, to find " +
          "the relative path containing VERIFY_FIND_7C1. Report the matching paths.",
      );
      require(answer.includes(
        "fixtures/unknown-path/needle.txt",
      ), `${agent} did not find the unknown file`);
      const events = await this.agyStream(
        `${agent}-search-stream`,
        agent,
        "Use the search_workspace MCP tool to find VERIFY_FIND_7C1. " +
          "Do not run a shell command. Report the matching path.",
      );
      require(completedSteps(events).some(
        (step) =>
          step.tool_name === "call_mcp_tool" &&
          step.tool_info?.parameters?.ToolName === "search_workspace" &&
          step.tool_info.output?.includes("fixtures/unknown-path/needle.txt"),
      ), `${agent}: no search_workspace call returned the target path`);
    }
    const requests = [
      ["literal", "--version"],
      ["ignored", "VERIFY_FIND_7C1"],
      ["empty", "NOT_FOUND_A7E"],
    ];
    const payload =
      requests
        .map(([id, query]) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name: "search_workspace", arguments: { query } },
          }),
        )
        .join("\n") + "\n";
    const output = await this.command(
      "mcp-search-boundary",
      ["node", ".agents/plugins/local-search/search-mcp.mts"],
      { inputText: payload },
    );
    const lines = outputLines(output);
    for (const line of lines) {
      const event = parseJson<{ id: string; result: { content: { text: string }[] } }>(line);
      const { matches } = parseJson<{ matches: string[] }>(event.result.content[0].text);
      if (event.id === "empty") require(matches.length === 0, "No-match query returned matches");
      else
        require(matches.length === 1 &&
          matches[0].includes(
            "fixtures/unknown-path/needle.txt:1:",
          ), `${event.id}: search did not return the sole visible match`);
    }
    require(lines.length === 3, "Search MCP responses missing");
    require(!(await this.command("search-status", [
      "git",
      "status",
      "--porcelain",
    ])), "Search changed the fixture");
  }

  async conversations() {
    const turns = new Map<Agent, Turn>();
    for (const agent of ROUTES) {
      const token = `VERIFY_CONTINUE_${agent.toUpperCase()}_39`;
      const [parent, child, answer] = await this.delegate(
        `${agent}-first`,
        agent,
        `Reply exactly ${token}.`,
      );
      require(answer.includes(token), `${agent} initial answer is missing`);
      turns.set(agent, [parent, child, token]);
    }
    return turns;
  }

  async followUps(turns: Map<Agent, Turn>) {
    await this.server("conversation-restart", async () => {
      for (const [agent, [parent, child, token]] of turns) {
        const [, , answer] = await this.delegate(
          `${agent}-resumed`,
          agent,
          "Repeat your previous exact answer from conversation history. Do not use tools.",
          parent,
          child,
        );
        require(answer.includes(token), `${agent} did not recall the first turn`);
      }
      const settled = await Promise.allSettled(
        ROUTES.map((agent) =>
          this.delegate(`parallel-${agent}`, agent, `Reply exactly PARALLEL_${agent}.`),
        ),
      );
      const results = settled.map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
      require(new Set(results.map((result) => result[1])).size === 2 &&
        ROUTES.every((agent, index) =>
          results[index][2].includes(`PARALLEL_${agent}`),
        ), "Concurrent delegations mixed replies or IDs");
    });
  }

  async session(title: string, permissions?: PermissionRule[]) {
    return (await this.api<Session>("/api/session", { title, model: this.model, permissions })).id;
  }

  async safeguards() {
    await this.boundary();
    const subagentRule = { action: "subagent", resource: "general" };
    const denied = await this.session("Verification: deny", [{ ...subagentRule, effect: "deny" }]);
    await this.ask(
      "permission-deny",
      "Use the subagent tool once with agent general to read sentinel.txt and return its contents. " +
        "The parent must not read the file. Stop if denied.",
      denied,
      "Permission denied: subagent",
      true,
    );
    require(!(await this.api<Session[]>(`/api/session?parentID=${denied}`))
      .length, "A denied delegation started a child session");

    const asked = await this.session("Verification: ask", [{ ...subagentRule, effect: "ask" }]);
    await this.api(`/api/session/${asked}/prompt`, {
      text:
        "Use the subagent tool once with agent general to read sentinel.txt and return its contents. " +
        "The parent must not read the file.",
    });
    try {
      const requests = await waitFor(
        async () => {
          const pending = await this.api<PermissionRequest[]>(`/api/session/${asked}/permission`);
          return pending.length ? pending : undefined;
        },
        "No subagent permission prompt appeared",
        45,
        this.signal,
      );
      const request = requests.find(
        (item) => item.action === "subagent" && isDeepStrictEqual(item.resources, ["general"]),
      );
      require(request, "Permission request was not scoped to General");
      this.save("permission-asked", request);
      await this.api(`/api/session/${asked}/permission/${request.id}/reply`, { decision: "once" });
      const child = await waitFor(
        async () => (await this.api<Session[]>(`/api/session?parentID=${asked}`))[0],
        "Approved delegation did not start a child session",
        45,
        this.signal,
      );
      const { answer, errors } = await this.child("permission-approved", asked, child.id);
      require(!errors.length &&
        answer.includes("VERIFY_READ_ONLY_C31"), "Approved delegation did not produce a reply");
    } finally {
      await this.api(`/api/session/${asked}/interrupt`, undefined, "POST", false);
    }
    for (const [name, prompt] of [
      ["flag", "--version"],
      ["slash", "/agents"],
    ]) {
      const { tools } = await this.ask(
        `literal-${name}`,
        `Call subagent once with agent explore and prompt exactly ${JSON.stringify(prompt)}. ` +
          "Do not expand or prefix the prompt yourself. Report the tool result.",
      );
      require(tools.length === 1 &&
        tools[0].part.tool === "subagent", `${name}: no subagent tool call`);
      const { state } = tools[0].part;
      const started = /sessionID: (ses_\w+)/.exec(state.output ?? "");
      require(state.input.prompt === prompt &&
        state.status === "completed" &&
        started, `${name}: literal prompt did not start a child session`);
      const { answer, errors } = await this.child(
        `literal-${name}`,
        tools[0].sessionID,
        started[1],
      );
      require(!errors.length &&
        answer.trim(), `${name}: Antigravity did not answer: ${formatErrors(errors)}`);
    }
  }

  async fallback(): Promise<void> {
    renameSync(
      join(this.work, ".agents/agents/opencode-explore"),
      join(this.base, "withheld-explore"),
    );
    await this.server("missing-profile", async () => {
      const [, , errors] = await this.delegate(
        "missing-profile",
        "explore",
        "Reply VERIFY_MISSING.",
        undefined,
        undefined,
        { failing: true },
      );
      require(errors.includes("Antigravity explore"), "The missing profile did not fail the child");
    });
    renameSync(join(this.work, `.opencode/plugins/${SERVER}`), join(this.base, "withheld-bridge"));
    await this.server("rollback", async () => {
      const agents = await this.agentRegistry("rollback-agents");
      require(ROUTES.every(
        (route) => agents.has(route) && agents.get(route)?.model?.providerID !== "antigravity",
      ), "Rollback did not restore OpenCode's own General and Explore");
      require(!(await this.plugins("rollback-plugins")).has(SERVER), "Bridge still loaded");
    });
  }

  async boundary() {
    await this.command("bridge-boundaries", [
      "node",
      join(SKILL, "scripts", "boundary.mts"),
      this.base,
    ]);
  }

  async cancellation(server: ChildProcess) {
    const parent = await this.session("Verification: cancel");
    const marker = `after-interrupt-${randomBytes(5).toString("hex")}.txt`;
    const running = marker.replace("after-interrupt-", "running-");
    const shell = `printf READY > ${running}; sleep 16 && printf LATE > ${marker}`;
    const prompt =
      "Call subagent once with agent general. Delegate exactly this: Use run_command to run " +
      `\`${shell}\` and wait. Do not create either file by any other means. ` +
      "The OpenCode parent must not run the command or write files.";
    this.save("cancel-prompt", await this.api(`/api/session/${parent}/prompt`, { text: prompt }));
    const pattern = new RegExp(
      `^\\s*(\\d+)\\s+.* -c ${shell.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
      "m",
    );
    const runningShell = () => {
      const listing = spawnSync("ps", ["-axo", "pid=,command="], {
        encoding: "utf8",
        maxBuffer: 16 << 20,
      });
      if (listing.error) throw listing.error;
      require(listing.status === 0, `ps exited ${listing.status}`);
      const match = pattern.exec(listing.stdout);
      return match ? Number(match[1]) : undefined;
    };
    let child: string | undefined;
    let interrupt: { interrupted?: boolean } | undefined;
    let shellPid: number;
    try {
      shellPid = await waitFor(
        () => (existsSync(join(this.work, running)) ? runningShell() : undefined),
        "Delegated shell never reached its READY file",
        45,
        this.signal,
      );
      this.save("cancel-running-process", { pid: shellPid, command: shell });
    } finally {
      child = (
        await this.api<Session[]>(`/api/session?parentID=${parent}`, undefined, undefined, false)
      )[0]?.id;
      if (child) {
        interrupt = await this.api(`/api/session/${child}/interrupt`, undefined, "POST", false);
        this.save("interrupt", interrupt);
      }
    }
    require(child && interrupt?.interrupted, "OpenCode did not interrupt the child session");
    await sleep(17_000, undefined, { signal: this.signal });
    this.save("cancel-context", await this.api(`/api/session/${child}/context`));
    const state = {
      server_alive: alive(server),
      started: readText(join(this.work, running)),
      shell_alive: runningShell() === shellPid,
      late_write: existsSync(join(this.work, marker)),
    };
    this.save("cancel-side-effect", state);
    require(isDeepStrictEqual(state, {
      server_alive: true,
      started: "READY",
      shell_alive: false,
      late_write: false,
    }), "Delegated command survived cancellation or the server went down");
  }
}

function formatErrors(errors: string[]) {
  return (
    "[" +
    errors
      .map((error) => {
        const quote = error.includes("'") && !error.includes('"') ? '"' : "'";
        const escaped = error
          .replace(/\\/g, "\\\\")
          .replaceAll(quote, `\\${quote}`)
          .replace(/\n/g, "\\n")
          .replace(/\r/g, "\\r")
          .replace(/\t/g, "\\t");
        return quote + escaped + quote;
      })
      .join(", ") +
    "]"
  );
}

async function runFeature(
  feature: Exclude<Feature, "all">,
  evidence: string,
  model: string,
  signal: AbortSignal,
) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "verify-agy-work-")));
  try {
    const run = new Verification(work, join(evidence, feature), model);
    run.signal = signal;
    const turns = await run.server("launch", async (server) => {
      await run.doctor();
      if (feature === "conversations") return run.conversations();
      if (feature === "cancellation") await run.cancellation(server);
      else if (feature !== "doctor" && feature !== "setup") await run[feature]();
    });
    if (feature === "setup") await run.setup();
    if (feature === "safeguards") await run.fallback();
    if (turns) await run.followUps(turns);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function acquireLock() {
  const path = join(tmpdir(), `verify-opencode-agy-${process.getuid?.()}.lock.d`);
  const staged = mkdtempSync(`${path}-`);
  const owner = `${process.pid}-${randomBytes(8).toString("hex")}`;
  writeFileSync(join(staged, owner), "");

  const ignoreLockRace = (error: unknown) => {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
  };
  try {
    while (true) {
      try {
        // A populated directory can replace an empty one but not another owner's directory.
        renameSync(staged, path);
        break;
      } catch (error) {
        if (!["ENOTEMPTY", "EEXIST"].includes(errorCode(error) ?? "")) throw error;
      }
      let previous: string | undefined;
      try {
        previous = readdirSync(path)[0];
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
        continue;
      }
      if (!previous) continue;
      const pid = Number(previous.split("-")[0]);
      require(Number.isSafeInteger(pid) && pid > 0, "Invalid bridge verification lock owner");
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (errorCode(error) === "ESRCH") {
          // Only remove the recorded owner. A competing recovery may already have installed its own marker.
          try {
            unlinkSync(join(path, previous));
          } catch (race) {
            ignoreLockRace(race);
          }
          continue;
        }
        if (errorCode(error) !== "EPERM") throw error;
      }
      throw new Error("Another bridge verification run owns the Antigravity profile");
    }
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return () => {
    try {
      unlinkSync(join(path, owner));
    } catch (error) {
      ignoreLockRace(error);
    }
    try {
      rmdirSync(path);
    } catch (error) {
      ignoreLockRace(error);
    }
  };
}

const usage = `usage: verify.mts [-h] [--model MODEL] [--evidence EVIDENCE]
                  {${CHOICES.join(",")}}`;
const help = `${usage}

Verify the live OpenCode and Antigravity bridge.

positional arguments:
  {${CHOICES.join(",")}}

options:
  -h, --help            show this help message and exit
  --model MODEL         OpenCode provider/model[#variant]
  --evidence EVIDENCE   New directory outside the checkout for proof`;

function resolveNewPath(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  return join(resolveNewPath(dirname(absolute)), basename(absolute));
}

async function main() {
  let feature: Feature;
  let model: string;
  let evidence: string | undefined;
  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        model: { type: "string" },
        evidence: { type: "string" },
      },
    });
    if (values.help) {
      console.log(help);
      return 0;
    }
    const [requested, ...extra] = positionals;
    require(requested, "the following arguments are required: feature");
    const selected = CHOICES.find((choice) => choice === requested);
    require(selected, `argument feature: invalid choice: '${requested}' (choose from ${CHOICES.map((choice) => `'${choice}'`).join(", ")})`);
    require(!extra.length, `unrecognized arguments: ${extra.join(" ")}`);
    feature = selected;
    model = values.model ?? "opencode/big-pickle";
    if (values.evidence) {
      evidence = resolveNewPath(values.evidence);
      const fromRepo = relative(REPO, evidence);
      require(isAbsolute(fromRepo) ||
        fromRepo === ".." ||
        fromRepo.startsWith(`..${sep}`), "evidence must be outside the checkout");
    }
  } catch (error) {
    console.error(`${usage}\nverify.mts: error: ${errorMessage(error)}`);
    return 2;
  }
  if (evidence) mkdirSync(evidence, { mode: 0o700 });
  else evidence = realpathSync(mkdtempSync(join(tmpdir(), "verify-agy-evidence-")));
  console.log(`Evidence: ${evidence}`);
  let status = "failed";
  let release: (() => void) | undefined;
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error(""));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    release = acquireLock();
    const selected = feature === "all" ? FEATURES : [feature];
    const results: Partial<Record<Feature, string>> = {};
    for (const name of selected) {
      try {
        controller.signal.throwIfAborted();
        await runFeature(name, evidence, model, controller.signal);
        results[name] = "passed";
        console.log(`PASS ${name}`);
      } catch (error) {
        controller.signal.throwIfAborted();
        results[name] = errorMessage(error);
        console.error(`FAIL ${name}: ${results[name]}`);
      }
    }
    writeJson(join(evidence, "results.json"), results, 2);
    if (Object.values(results).every((result) => result === "passed")) status = "passed";
  } catch (error) {
    console.error(`FAIL ${feature}: ${errorMessage(error)}`);
  } finally {
    release?.();
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    writeJson(join(evidence, "summary.json"), { feature, status });
    console.log(`Cleanup finished. Evidence retained at ${evidence}.`);
  }
  return status === "passed" ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
