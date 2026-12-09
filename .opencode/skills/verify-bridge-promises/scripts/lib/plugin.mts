import { realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import type { SessionRequestKind, SessionRetryDecision } from "@opencode/plugin/promise/session";
import type Bridge from "../../../../plugins/antigravity-subagents/index.ts";
import type * as LanguageModel from "../../../../plugins/antigravity-subagents/language-model.mts";
import type * as RunAgy from "../../../../plugins/antigravity-subagents/run-agy.mts";
import type { agy as scriptedAgy } from "./fake-run-agy.mts";

type Failure = { case: unknown; expected: unknown; actual: unknown; kind?: string };
export type Summary = { cases: number; failed: number; kinds: string[] };
export type PromiseCheck = {
  id: string;
  promise: string;
  harm: string;
  covers: string[];
  check: (code: string) => Promise<{
    cases: number;
    failures: Failure[];
    failed?: number;
    kinds?: Record<string, number>;
  }>;
};

type Model = { providerID: string; id: string; variant?: string };
export type Session = { id: string; agent: string; parentID?: string; model?: Model };
type Agent = { model?: Model };
type Storage = {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown) => Promise<void>;
};
type SetupOptions = {
  directory?: string;
  agents?: Record<string, Agent>;
  sessions?: Map<string, Session>;
  defaultModel?: Model;
  storage?: Storage;
};

export type SdkEvent = { model: Model; sdk?: { languageModel: (id: string) => LanguageModelV3 } };
export type ToolInput = {
  agent?: string;
  description: string;
  prompt: string;
  sessionID?: string;
  model?: string;
};
export type ToolResult = {
  title: string;
  content: string | { type: string; text: string }[];
  output: { output: string; metadata: { sessionID: string } };
};
type ToolBefore = { id: string; tool: string; sessionID: string; input: ToolInput };
type Message = { role: string; content: unknown };
type Request = { model: Model };
type ContextEvent = Request & { messages: Message[] };
type Events = {
  "aisdk.sdk": SdkEvent;
  "session.model.request": Request & {
    sessionID: string;
    kind: SessionRequestKind;
    headers: Record<string, string>;
  };
  "session.title": ContextEvent & { result?: string };
  "session.context": ContextEvent;
  "session.compaction": ContextEvent;
  "session.retry": Request & { decision?: SessionRetryDecision };
  "tool.execute.before": ToolBefore;
  "tool.execute.after": ToolBefore & { status: string; result: ToolResult };
};
type Hooks = { [K in keyof Events]: (event: Events[K]) => void | Promise<void> };
type Transforms = {
  provider: (editor: Pick<ProviderEditor, "add">) => void;
  agent: (editor: {
    get: (id: string) => Agent | undefined;
    update: (id: string, fn: (agent: Agent) => void) => void;
  }) => void;
};

const fake = new URL("./fake-run-agy.mts", import.meta.url).href;
const fakeFor = (real: string) => `${fake}?real=${encodeURIComponent(real)}`;

let pluginURL: string;
const redirected = new Set();

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./run-agy.mts" && pluginURL && context.parentURL?.startsWith(pluginURL)) {
      redirected.add(context.parentURL.slice(pluginURL.length));
      return { url: fakeFor(new URL(specifier, context.parentURL).href), shortCircuit: true };
    }
    return next(specifier, context);
  },
});

export async function load(code: string) {
  pluginURL = pathToFileURL(
    join(realpathSync(code), ".opencode/plugins/antigravity-subagents") + "/",
  ).href;
  const { default: bridge }: { default: typeof Bridge } = await import(`${pluginURL}index.ts`);
  const model: typeof LanguageModel = await import(`${pluginURL}language-model.mts`);
  if (!redirected.has("index.ts") || !redirected.has("language-model.mts")) {
    throw new Error(
      `The scripted agy was not installed for ${pluginURL}; refusing to run checks that could start the real agy.`,
    );
  }
  const { agy }: { agy: typeof scriptedAgy } = await import(fakeFor(`${pluginURL}run-agy.mts`));
  const real: typeof RunAgy = await import(`${pluginURL}run-agy.mts`);
  return { bridge, model, agy, real };
}

export async function setup(
  bridge: typeof Bridge,
  {
    directory = "/workspace",
    agents = {},
    sessions = new Map(),
    defaultModel,
    storage,
  }: SetupOptions = {},
) {
  const hooks: Record<string, (event: { model?: Model }) => void | Promise<void>> = {};
  const transforms: Partial<Transforms> = {};
  // OpenCode runs a hook registered with { providerID } only for that provider's models.
  const hook =
    (scope: string) =>
    async (
      name: string,
      fn: (event: { model?: Model }) => void | Promise<void>,
      options?: { providerID?: string },
    ) => {
      hooks[`${scope}.${name}`] =
        options?.providerID === undefined
          ? fn
          : async (event) => {
              if (event.model?.providerID === options.providerID) await fn(event);
            };
    };
  const memory = new Map<string, unknown>();
  const fixture = {
    location: { directory },
    storage: storage ?? {
      get: async (key: string) => memory.get(key),
      set: async (key: string, value: unknown) => {
        memory.set(key, value);
      },
    },
    provider: {
      transform: async (fn: Transforms["provider"]) => {
        transforms.provider = fn;
      },
    },
    aisdk: { hook: hook("aisdk") },
    session: {
      hook: hook("session"),
      get: async ({ sessionID }: { sessionID: string }) => {
        if (!sessions.has(sessionID)) throw new Error(`Session not found: ${sessionID}`);
        return sessions.get(sessionID);
      },
    },
    agent: {
      transform: async (fn: Transforms["agent"]) => {
        transforms.agent = fn;
      },
      get: async ({ agentID }: { agentID: string }) => ({ data: agents[agentID] }),
    },
    model: { default: async () => ({ data: defaultModel }) },
    skill: { list: async () => ({ data: [] }) },
    tool: { hook: hook("tool") },
  };
  // This fake supplies only the domains and fields exercised by the bridge.
  await bridge.setup!(fixture as unknown as Parameters<NonNullable<typeof bridge.setup>>[0]);
  return { hooks: hooks as unknown as Hooks, transforms: transforms as Transforms };
}

export function* product<A extends Record<string, readonly unknown[]>>(axes: A) {
  type Case = { [K in keyof A]: A[K][number] };
  const keys = Object.keys(axes) as (keyof A)[];
  const walk = function* (index: number, partial: Partial<Case>): Generator<Case> {
    if (index === keys.length) return yield { ...partial } as Case;
    for (const value of axes[keys[index]])
      yield* walk(index + 1, { ...partial, [keys[index]]: value });
  };
  yield* walk(0, {});
}

export function failures() {
  const list: Failure[] = [];
  const kinds = new Map<string, number>();
  let total = 0;
  return {
    list,
    add(failure: Failure, kind = "") {
      total++;
      const seen = kinds.get(kind) ?? 0;
      kinds.set(kind, seen + 1);
      if (seen < 2 && list.length < 30) list.push(kind ? { kind, ...failure } : failure);
    },
    get total() {
      return total;
    },
    get kinds() {
      return Object.fromEntries(kinds);
    },
  };
}
