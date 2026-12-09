// Bound: up to 2 non-result agy lines from LINES, then any one RESULT or none, any EXIT, every interruption point, every SESSION mode, plus spawn failure and abort before start.
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Conversations } from "../../../../plugins/antigravity-subagents/language-model.mts";
import { failures, load, setup, type PromiseCheck, type SdkEvent } from "../lib/plugin.mts";

type Part = LanguageModelV3StreamPart;
type Interrupt = ["none" | "race" | "abort before start"] | ["cancel" | "abort", number];
type Script = {
  events: string[];
  end: string;
  exit: string;
  interrupt: Interrupt;
  session: string;
};
type SavedConversation = {
  agent: Parameters<Conversations["set"]>[1];
  conversation: Parameters<Conversations["set"]>[2];
};
type ProcessState = {
  started: number;
  closed: boolean;
  abortedWhileRunning: boolean;
  deliveredAfterInterrupt: boolean;
  args?: string[];
  input?: string;
  close?: (code: number | null, stderr: string) => void;
  line?: (line: string) => void;
  spawnFails?: () => void;
};
type Outcome = {
  parts: Part[];
  ended?: string;
  cancel?: string;
  delivered: string[];
  cancelledAt?: number;
  abortedAt?: number;
  exitedCleanly?: boolean;
  closedBeforeStorage?: boolean;
};

const step = (fields: object) =>
  JSON.stringify({ event: "step_update", step_update: { conversation_id: "conv-new", ...fields } });
const LINES: Record<string, string> = {
  garbage: "agy: warming up",
  init: JSON.stringify({ event: "init", conversation_id: "conv-new" }),
  "text 1": step({ step_index: 1, step_type: "agent_response", state: "ACTIVE", text_delta: "Al" }),
  "text 2": step({
    step_index: 2,
    step_type: "agent_response",
    state: "ACTIVE",
    text_delta: "pha",
  }),
  "tool done": step({
    step_index: 3,
    step_type: "tool",
    state: "DONE",
    tool_name: "read_file",
    tool_info: { parameters: { Path: "a.txt" }, output: "2 lines" },
  }),
  "tool error": step({
    step_index: 4,
    step_type: "tool",
    state: "ERROR",
    tool_name: "run_command",
    tool_info: { parameters: { CommandLine: "ls" } },
  }),
  "tool active": step({
    step_index: 5,
    step_type: "tool",
    state: "ACTIVE",
    tool_name: "read_file",
  }),
};
const result = (fields: object) =>
  JSON.stringify({ event: "result", result: { conversation_id: "conv-new", ...fields } });
const RESULT: Record<string, string | undefined> = {
  none: undefined,
  ok: result({
    status: "SUCCESS",
    response: "Alpha",
    usage: { input_tokens: 3, output_tokens: 2 },
  }),
  blank: result({ status: "SUCCESS", response: "  " }),
  "denied after reply": result({
    status: "SUCCESS",
    response: "I read .env",
    denied_actions: [{ action: "read_file" }],
  }),
  "denied silently": result({
    status: "SUCCESS",
    response: "",
    denied_actions: [{ action: "run_command" }, { action: "write_file" }],
  }),
  error: result({ status: "ERROR", error: "model overloaded" }),
  quota: result({ status: "ERROR", error: "RESOURCE_EXHAUSTED: quota exceeded" }),
  "no status": result({}),
};
const EXIT: Record<string, [number, string]> = {
  "exit 0": [0, ""],
  "exit 1 with stderr": [1, "boom on stderr"],
  "exit 7 silently": [7, ""],
};
const SESSION = ["fresh", "fresh, storage slow", "fresh, storage fails", "resumed", "title"];
const HISTORY: LanguageModelV3Prompt = [
  { role: "system", content: "You are General." },
  { role: "user", content: [{ type: "text", text: "First" }] },
  { role: "assistant", content: [{ type: "text", text: "Earlier" }] },
  { role: "user", content: [{ type: "text", text: "LATEST" }] },
];

function* scripts(): Generator<Script> {
  const names = Object.keys(LINES);
  const prefixes = [
    [],
    ...names.map((a) => [a]),
    ...names.flatMap((a) => names.map((b) => [a, b])),
  ];
  for (const lines of prefixes)
    for (const end of Object.keys(RESULT))
      for (const exit of Object.keys(EXIT)) {
        const events = [...lines, ...(end === "none" ? [] : [`result ${end}`]), exit];
        const interrupts: Interrupt[] = [["none"], ["race"]];
        for (let at = 0; at <= events.length; at++) interrupts.push(["cancel", at], ["abort", at]);
        for (const interrupt of interrupts)
          for (const session of SESSION) yield { events, end, exit, interrupt, session };
      }
  for (const session of SESSION) {
    yield {
      events: ["spawn fails"],
      end: "none",
      exit: "spawn fails",
      interrupt: ["none"],
      session,
    };
    yield {
      events: ["exit 0"],
      end: "none",
      exit: "exit 0",
      interrupt: ["abort before start"],
      session,
    };
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function settle(times = 4) {
  for (let i = 0; i < times; i++) await tick();
}

function expectedText(delivered: string[]) {
  return delivered
    .filter((name) => name.startsWith("text "))
    .map(
      (name) =>
        (JSON.parse(LINES[name]) as { step_update: { text_delta: string } }).step_update.text_delta,
    )
    .join("");
}

function checkShape(parts: Part[]) {
  let open: string | undefined;
  let terminal: "finish" | "error" | undefined;
  for (const [index, part] of parts.entries()) {
    if (terminal) throw new Error(`${part.type} after ${terminal}`);
    if (part.type === "text-start") {
      if (open !== undefined) throw new Error(`text-start ${part.id} while ${open} is open`);
      open = part.id;
    } else if (part.type === "text-delta") {
      if (open !== part.id)
        throw new Error(`text-delta for ${part.id} while ${open ?? "nothing"} is open`);
    } else if (part.type === "text-end") {
      if (open !== part.id)
        throw new Error(`text-end for ${part.id} while ${open ?? "nothing"} is open`);
      open = undefined;
    } else {
      if (open !== undefined && part.type !== "error")
        throw new Error(`${part.type} while text ${open} is open`);
      if (part.type === "tool-call") {
        const next = parts[index + 1];
        if (
          next?.type !== "tool-result" ||
          next.toolCallId !== part.toolCallId ||
          next.toolName !== part.toolName
        )
          throw new Error("tool-call without its tool-result");
        if (
          !part.providerExecuted ||
          !(next as typeof next & { providerExecuted?: boolean }).providerExecuted
        )
          throw new Error("tool row not provider-executed");
      }
      if (part.type === "finish" || part.type === "error") terminal = part.type;
    }
  }
}

async function runCase({ bridge, agy, model }: Awaited<ReturnType<typeof load>>, c: Script) {
  const stored = new Map<string, SavedConversation>();
  if (c.session === "resumed" || c.session === "title")
    stored.set("conversation:ses_child", { agent: "general", conversation: "conv-old" });
  const pendingWrites: (() => void)[] = [];
  const store = {
    get: async (key: string) => stored.get(key),
    set: (key: string, value: unknown) => {
      if (c.session === "fresh, storage fails")
        return Promise.reject(new Error("storage is read-only"));
      if (c.session === "fresh, storage slow")
        return new Promise<void>((resolve) =>
          pendingWrites.push(() => {
            stored.set(key, value as SavedConversation);
            resolve();
          }),
        );
      stored.set(key, value as SavedConversation);
      return Promise.resolve();
    },
  };
  const { hooks } = await setup(bridge, { storage: store });
  const sdk: SdkEvent = { model: { providerID: "antigravity", id: "gemini-4-neon" } };
  await hooks["aisdk.sdk"](sdk);

  const external = new AbortController();
  const proc: ProcessState = {
    started: 0,
    closed: false,
    abortedWhileRunning: false,
    deliveredAfterInterrupt: false,
  };
  agy.run = (args, directory, signal, options) => {
    const { onLine, input } = options!;
    signal.throwIfAborted();
    proc.started++;
    proc.args = args;
    proc.input = input;
    return new Promise((resolve, reject) => {
      let failure: Error | undefined;
      const abort = () => {
        failure ??= new Error("The operation was aborted");
        proc.abortedWhileRunning = true;
        queueMicrotask(() => proc.close!(null, ""));
      };
      signal.addEventListener("abort", abort, { once: true });
      proc.line = (line) => {
        if (failure || proc.closed) return;
        onLine!(line);
      };
      proc.spawnFails = () => {
        failure ??= Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
        proc.close!(-2, "");
      };
      proc.close = (code, stderr) => {
        if (proc.closed) return;
        proc.closed = true;
        signal.removeEventListener("abort", abort);
        const error =
          failure ??
          (code !== 0
            ? Object.assign(new Error(`agy exited with ${code}`), { stdout: "", stderr })
            : undefined);
        if (error) reject(error);
        else resolve({ stdout: "", stderr });
      };
    });
  };
  const unhandled: string[] = [];
  const onUnhandled = (reason: unknown) =>
    unhandled.push(String((reason as { message?: unknown })?.message ?? reason));
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUnhandled);

  const outcome: Outcome = { parts: [], ended: undefined, cancel: undefined, delivered: [] };
  try {
    if (c.interrupt[0] === "abort before start") external.abort();
    let stream: ReadableStream<Part> | undefined;
    try {
      ({ stream } = await sdk.sdk!.languageModel("gemini-4-neon").doStream({
        prompt: HISTORY,
        headers: {
          [model.AGENT_HEADER]: "general",
          [model.KIND_HEADER]: c.session === "title" ? "title" : "primary",
          [model.SESSION_HEADER]: "ses_child",
        },
        providerOptions: { antigravity: { effort: "high" } },
        abortSignal: external.signal,
      }));
    } catch (error) {
      outcome.ended = `doStream rejected: ${(error as Error).message}`;
    }
    if (stream) {
      const reader = stream.getReader();
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) return (outcome.ended = "done");
            outcome.parts.push(value);
          }
        } catch (error) {
          outcome.ended = `errored: ${(error as Error).message}`;
        }
      })();
      await settle();
      const cancel = () => {
        outcome.cancelledAt = outcome.parts.length;
        outcome.cancel = "pending";
        reader.cancel().then(
          () => (outcome.cancel = "resolved"),
          (error) => (outcome.cancel = `rejected: ${error.message}`),
        );
      };
      let interrupted = false;
      for (const [index, event] of c.events.entries()) {
        if (c.interrupt[1] === index && c.interrupt[0] === "cancel") {
          cancel();
          interrupted = true;
          await settle();
        }
        if (c.interrupt[1] === index && c.interrupt[0] === "abort") {
          outcome.abortedAt = outcome.parts.length;
          external.abort();
          interrupted = true;
          await settle();
        }
        if (proc.started === 0) break;
        if (event === "spawn fails") proc.spawnFails!();
        else if (event.startsWith("exit")) {
          const [code, stderr] = EXIT[event];
          if (!proc.closed) outcome.exitedCleanly = code === 0 && !interrupted;
          proc.close!(code, stderr);
          if (c.interrupt[0] === "race") {
            cancel();
            interrupted = true;
          }
        } else {
          const line = event.startsWith("result ") ? RESULT[event.slice(7)] : LINES[event];
          if (!interrupted) outcome.delivered.push(event);
          proc.line!(line!);
        }
        await settle();
      }
      if (c.interrupt[0] === "cancel" && c.interrupt[1] === c.events.length) {
        cancel();
        await settle();
      }
      if (c.interrupt[0] === "abort" && c.interrupt[1] === c.events.length) {
        outcome.abortedAt = outcome.parts.length;
        external.abort();
        await settle();
      }
      outcome.closedBeforeStorage = outcome.ended === "done" && pendingWrites.length > 0;
      for (const write of pendingWrites.splice(0)) write();
      await settle(8);
    }
  } finally {
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUnhandled);
  }
  const complete = outcome as Outcome & {
    unhandled: string[];
    stored?: string;
    proc: ProcessState;
  };
  complete.unhandled = unhandled;
  complete.stored = stored.get("conversation:ses_child")?.conversation;
  complete.proc = proc;
  return complete;
}

function verify(c: Script, o: Awaited<ReturnType<typeof runCase>>) {
  const problems: string[] = [];
  const must = (ok: boolean | undefined, message: string) => {
    if (!ok) problems.push(message);
  };
  const kind = c.interrupt[0];
  must(o.unhandled.length === 0, `unhandled: ${[...new Set(o.unhandled)].join("; ")}`);
  if (kind === "abort before start") {
    must(o.proc.started === 0, "agy started after the call was aborted");
    must(o.ended !== undefined, "the stream never ended");
    return problems;
  }
  must(o.proc.started === 1, `agy started ${o.proc.started} times`);
  if (kind === "cancel" || kind === "race") {
    must(o.cancel === "resolved", `cancel ${o.cancel}`);
    must(o.proc.closed, "agy still running after cancel");
    return problems;
  }
  must(o.ended === "done", `the stream ${o.ended ?? "never ended"}`);
  must(!o.closedBeforeStorage, "the stream ended before the conversation was saved");
  try {
    checkShape(o.parts);
  } catch (error) {
    problems.push(`malformed stream: ${(error as Error).message}`);
  }
  const finishes = o.parts.filter(
    (part): part is Extract<Part, { type: "finish" }> => part.type === "finish",
  );
  const errors = o.parts.filter(
    (part): part is Extract<Part, { type: "error" }> => part.type === "error",
  );
  if (kind === "abort") {
    must(
      errors.length === 0 || o.parts.indexOf(errors[0]) < o.abortedAt!,
      "reported the interruption as a failure",
    );
    must(
      finishes.length === 0 || o.exitedCleanly,
      "finished a turn that was interrupted before agy exited",
    );
  } else {
    const succeeded = c.end === "ok" && c.exit === "exit 0";
    if (succeeded) {
      must(
        finishes.length === 1 && errors.length === 0,
        `expected one finish and no error, got ${finishes.length} finish and ${errors.length} error`,
      );
      must(
        finishes[0]?.usage?.inputTokens?.total === 3 &&
          finishes[0]?.usage?.outputTokens?.total === 2,
        "finish lost agy's token usage",
      );
    } else {
      must(
        finishes.length === 0 && errors.length === 1,
        `expected one error and no finish, got ${finishes.length} finish and ${errors.length} error`,
      );
      const message = (errors[0]?.error as Error | undefined)?.message ?? "";
      const cause =
        (
          {
            blank: [/without a response/i],
            "denied after reply": [/read_file/, /I read \.env/],
            "denied silently": [/run_command/, /write_file/],
            error: [/model overloaded/],
            quota: [/RESOURCE_EXHAUSTED/],
            "no status": [/status/i],
          } as Partial<Record<string, RegExp[]>>
        )[c.end] ??
        (c.exit === "spawn fails"
          ? [/ENOENT/]
          : c.exit === "exit 1 with stderr"
            ? [/boom on stderr/]
            : c.exit === "exit 7 silently"
              ? [/7/]
              : [/without a result/i]);
      for (const pattern of cause)
        must(pattern.test(message), `error "${message}" does not say ${pattern}`);
    }
    const text = o.parts
      .filter((part): part is Extract<Part, { type: "text-delta" }> => part.type === "text-delta")
      .map(({ delta }) => delta)
      .join("");
    const streamed = expectedText(o.delivered);
    const want = streamed || (c.end === "ok" ? "Alpha" : "");
    must(text === want, `text "${text}", expected "${want}"`);
    const rows = o.delivered.filter((name) => name === "tool done" || name === "tool error");
    const calls = o.parts
      .filter((part): part is Extract<Part, { type: "tool-call" }> => part.type === "tool-call")
      .map(({ toolName }) => toolName);
    must(
      JSON.stringify(calls) ===
        JSON.stringify(rows.map((name) => (name === "tool done" ? "read_file" : "run_command"))),
      `tool rows ${calls.join(",")}`,
    );
    const errorsFlagged = o.parts.filter(
      ({ type, isError }: Part & { isError?: boolean }) => type === "tool-result" && isError,
    ).length;
    must(
      errorsFlagged === rows.filter((name) => name === "tool error").length,
      "a tool row's error flag is wrong",
    );
  }
  const args = o.proc.args ?? [];
  const resumes = args.includes("--conversation")
    ? args[args.indexOf("--conversation") + 1]
    : undefined;
  const content = o.proc.input
    ? (JSON.parse(o.proc.input) as { message: { content: string } }).message.content
    : "";
  if (c.session === "resumed") {
    must(resumes === "conv-old", `resumed ${resumes}`);
    must(content === "Delegated task:\nLATEST", "a resumed turn resent earlier turns");
    must(o.stored === "conv-old", "a resumed conversation was replaced");
  } else {
    must(resumes === undefined, `a ${c.session} turn resumed ${resumes}`);
    must(/First[\s\S]*Earlier[\s\S]*LATEST/.test(content), "a fresh turn dropped earlier turns");
    if (c.session === "title")
      must(o.stored === "conv-old", "a title turn touched the saved conversation");
    else if (
      c.session !== "fresh, storage fails" &&
      o.delivered.includes("init") &&
      kind !== "abort"
    ) {
      must(o.stored === "conv-new", "the new conversation was not saved");
    }
  }
  return problems;
}

export default {
  id: "stream",
  promise:
    "Each General or Explore turn streams agy's text and tool steps as a well-formed stream that ends with one finish only when agy reported success and exited cleanly, and otherwise with one error that names the cause; it always ends, saves a new conversation before ending, resumes only a saved one, and stops agy cleanly when cancelled or interrupted.",
  harm: "A wrong outcome tells the parent a failed or denied task succeeded, a hang blocks the parent forever, and a lost conversation makes the next continuation start over.",
  covers: [
    ".opencode/plugins/antigravity-subagents/language-model.mts: doStream, failure, promptText, usage",
    ".opencode/plugins/antigravity-subagents/index.ts: aisdk sdk hook, conversations",
    ".opencode/plugins/antigravity-subagents/run-agy.mts: runAgy contract (modeled by the fake: lines until abort or exit, reject on nonzero exit, abort, or spawn error)",
  ],
  async check(code) {
    const loaded = await load(code);
    loaded.agy.secrets = async () => [];
    const bad = failures();
    let cases = 0;
    for (const c of scripts()) {
      cases++;
      const outcome = await runCase(loaded, c);
      const problems = verify(c, outcome);
      if (problems.length) {
        const kind = [
          ...new Set(
            problems.map((problem) => problem.replace(/"[^"]*"/g, "…").replace(/\d+/g, "N")),
          ),
        ]
          .sort()
          .join(" | ");
        bad.add(
          {
            case: { agy: c.events, interrupt: c.interrupt.join(" at "), session: c.session },
            expected: "see problems",
            actual: {
              problems,
              parts: outcome.parts.map(({ type, error }: Part & { error?: unknown }) =>
                error ? `error: ${(error as Error).message}` : type,
              ),
              ended: outcome.ended,
              cancel: outcome.cancel,
            },
          },
          kind,
        );
      }
    }
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
