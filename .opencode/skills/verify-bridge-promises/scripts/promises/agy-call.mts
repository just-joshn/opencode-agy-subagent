// Bound: every agent, listed model with each of its efforts or none, conversation, and subset of SECRETS with 3 prompts; and every prompt of up to 3 characters from ALPHABET plus LONG for both agents.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentID, agyCall } from "../../../../plugins/antigravity-subagents/run-agy.mts";
import { failures, type PromiseCheck } from "../lib/plugin.mts";

type Spec = {
  agent: AgentID;
  model?: string;
  effort?: string;
  conversation?: string;
  secrets: string[];
  prompt: string;
};

const DEFAULTS = { general: ["gemini-4-neon", "medium"], explore: ["gemini-4-hydrogen", "medium"] };
const SECRETS = [
  ".env",
  "nested/.env.local",
  "a b/.env",
  "c,d/.env.prod",
  "paren(s)/.env.x",
  "ünï/.env",
  "-flag/.env",
];
const ALPHABET = ["a", "\n", "\r", " ", "\0", '"', "\\", "🙂", "\uD800", "-", "/"];
const LONG = ["--version", "/agents", "--settings {}", "Delegated task:\n", "x".repeat(2_000_000)];
const FIXED = ["--sandbox", "--disable-slash-commands", "--mode=accept-edits"];
const VALUED = [
  "--agent",
  "--model",
  "--effort",
  "--input-format",
  "--output-format",
  "--print-timeout",
  "--settings",
  "--conversation",
];

function* prompts() {
  const grow = function* (prefix: string, left: number): Generator<string> {
    yield prefix;
    if (left) for (const char of ALPHABET) yield* grow(prefix + char, left - 1);
  };
  yield* grow("", 3);
  yield* LONG;
}

function check(
  call: ReturnType<typeof agyCall>,
  { agent, model, effort, conversation, secrets, prompt }: Spec,
) {
  const problems: string[] = [];
  const must = (ok: boolean, message: string) => {
    if (!ok) problems.push(message);
  };
  const { args, input } = call;
  const flags: Record<string, string | number> = {};
  for (let i = 0; i < args.length; i++) {
    if (FIXED.includes(args[i])) flags[args[i]] = ((flags[args[i]] as number | undefined) ?? 0) + 1;
    else if (VALUED.includes(args[i])) {
      if (args[i] in flags) problems.push(`${args[i]} given twice`);
      flags[args[i]] = args[++i];
    } else problems.push(`unexpected argument ${JSON.stringify(args[i])}`);
  }
  for (const flag of FIXED) must(flags[flag] === 1, `${flag} missing`);
  must(flags["--agent"] === `opencode-${agent}`, `agent ${flags["--agent"]}`);
  must(
    flags["--input-format"] === "stream-json" && flags["--output-format"] === "stream-json",
    "stream-json formats missing",
  );
  must(typeof flags["--print-timeout"] === "string", "print timeout missing");
  const [wantModel, wantEffort] = model === undefined ? DEFAULTS[agent] : [model, effort];
  must(flags["--model"] === wantModel, `model ${flags["--model"]}, expected ${wantModel}`);
  must(flags["--effort"] === wantEffort, `effort ${flags["--effort"]}, expected ${wantEffort}`);
  must(flags["--conversation"] === conversation, `conversation ${flags["--conversation"]}`);
  let settings:
    | {
        toolPermission?: string;
        allowNonWorkspaceAccess?: boolean;
        permissions?: { allow?: string[]; deny?: string[] };
      }
    | undefined;
  try {
    settings = JSON.parse(flags["--settings"] as string);
  } catch {
    problems.push("settings are not JSON");
  }
  must(
    settings?.toolPermission === "proceed-in-sandbox",
    "tool permission is not proceed-in-sandbox",
  );
  must(settings?.allowNonWorkspaceAccess === false, "non-workspace access is not denied");
  must(
    JSON.stringify(settings?.permissions?.allow) ===
      JSON.stringify(["mcp(local-search_search/search_workspace)"]),
    "allow list differs",
  );
  const deny = settings?.permissions?.deny ?? [];
  must(
    deny.length === secrets.length && secrets.every((file) => deny.includes(`read_file(${file})`)),
    `deny list ${JSON.stringify(deny)}`,
  );
  must(!args.includes(prompt) || prompt === "", "the prompt is an argument");
  if (prompt.length >= 8)
    must(!args.some((value) => value.includes(prompt)), "the prompt is inside an argument");
  must(
    input.endsWith("\n") && input.indexOf("\n") === input.length - 1,
    "standard input is not one line",
  );
  let message: { event?: string; message?: { role?: string; content?: string } } | undefined;
  try {
    message = JSON.parse(input);
  } catch {
    problems.push("standard input is not JSON");
  }
  must(
    message?.event === "user" && message?.message?.role === "user",
    "standard input is not a user message",
  );
  must(
    message?.message?.content === `Delegated task:\n${prompt}`,
    "the prompt changed on the way to agy",
  );
  return problems;
}

export default {
  id: "agy-call",
  promise:
    "Every turn starts agy as the agent's profile, sandboxed, in accept-edits mode, with workspace-only session settings that deny each listed secret file, on the requested model and effort (or the agent's defaults), and delivers the prompt unchanged on standard input, never as an argument.",
  harm: "A missing guard lets Antigravity read outside the workspace, read .env files, or run unsandboxed; a prompt in argv can be parsed as a flag.",
  covers: [".opencode/plugins/antigravity-subagents/run-agy.mts: agyCall, AGENTS, MODELS"],
  async check(code) {
    const {
      agyCall,
      MODELS,
    }: typeof import("../../../../plugins/antigravity-subagents/run-agy.mts") = await import(
      pathToFileURL(join(code, ".opencode/plugins/antigravity-subagents/run-agy.mts")).href
    );
    const bad = failures();
    let cases = 0;
    const run = (spec: Spec) => {
      cases++;
      let problems;
      try {
        problems = check(agyCall(spec.agent, spec), spec);
      } catch (error) {
        problems = [`threw ${(error as Error).message}`];
      }
      if (problems.length)
        bad.add(
          {
            case: {
              ...spec,
              prompt:
                spec.prompt.length > 40
                  ? `${spec.prompt.slice(0, 20)}… (${spec.prompt.length} chars)`
                  : spec.prompt,
            },
            expected: "all guards present",
            actual: problems,
          },
          problems.map((p) => p.replace(/\{.*|\[.*/, "…")).join(" | "),
        );
    };
    const choices: [string | undefined, string | undefined][] = [
      [undefined, undefined],
      ...Object.entries(MODELS).flatMap<[string, string | undefined]>(([id, { efforts }]) => [
        [id, undefined],
        ...efforts.map((effort): [string, string] => [id, effort]),
      ]),
    ];
    const subsets = Array.from({ length: 1 << SECRETS.length }, (_, mask) =>
      SECRETS.filter((_, i) => mask & (1 << i)),
    );
    for (const agent of Object.keys(DEFAULTS) as AgentID[])
      for (const [model, effort] of choices)
        for (const conversation of [undefined, "conv-1"]) {
          for (const secrets of subsets)
            for (const prompt of ["", "--version", "Fix the bug\nthen test"])
              run({ agent, model, effort, conversation, secrets, prompt });
        }
    for (const agent of Object.keys(DEFAULTS) as AgentID[])
      for (const prompt of prompts())
        run({
          agent,
          model: undefined,
          effort: undefined,
          conversation: undefined,
          secrets: [".env"],
          prompt,
        });
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
