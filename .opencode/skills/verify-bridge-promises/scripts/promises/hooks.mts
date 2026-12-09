// Bound: every provider, session, kind, and agent header below; every TITLE; every assistant message of up to 3 PARTS; every agent set present or absent.
import type { ProviderEditor } from "@opencode/plugin/promise/provider";
import type { SessionRequestMessage } from "@opencode/plugin/promise/session";
import { failures, load, product, setup, type PromiseCheck } from "../lib/plugin.mts";

type Part = SessionRequestMessage["content"][number];
type ProviderEntry = Parameters<ProviderEditor["add"]>[0];

const AGENT_HEADERS = [
  undefined,
  "",
  "general",
  "explore",
  "build",
  "General",
  "general ",
  "constructor",
  "__proto__",
  "toString",
];
const SESSIONS = {
  main: { id: "ses_main", agent: "general" },
  "general child": { id: "ses_child", agent: "general", parentID: "ses_main" },
  "explore child": { id: "ses_child", agent: "explore", parentID: "ses_main" },
  "build child": { id: "ses_child", agent: "build", parentID: "ses_main" },
};
const TITLES: [string | null, string | undefined][] = [
  ["say hi", "say hi"],
  ["<message>\n  Fix the login bug\nand add tests\n</message>", "Fix the login bug"],
  ["Context first\n<message>Rename the module</message>", "Rename the module"],
  ["x".repeat(80), "x".repeat(60)],
  ["   \n\n", undefined],
  ["<message></message>", undefined],
  [null, undefined],
];
const PARTS = {
  text: { type: "text", text: "plain" },
  "agy call": {
    type: "tool-call",
    id: "antigravity-conv-3",
    name: "read_file",
    input: { Path: "a.txt" },
    providerExecuted: true,
  },
  "agy result": {
    type: "tool-result",
    id: "antigravity-conv-3",
    name: "read_file",
    result: { type: "json", value: "2 lines" },
    providerExecuted: true,
  },
  "opencode call": { type: "tool-call", id: "call_1", name: "bash", input: { command: "ls" } },
  "other provider-executed": {
    type: "tool-result",
    id: "srvtoolu_1",
    name: "web_search",
    result: { type: "json", value: "hits" },
    providerExecuted: true,
  },
} satisfies Record<string, Part>;
class Message {
  declare role: "user" | "assistant";
  declare content: Part[];
  constructor(fields: { role: Message["role"]; content: Part[] }) {
    Object.assign(this, fields);
  }
}

function* messages(limit: number) {
  const names = Object.keys(PARTS) as (keyof typeof PARTS)[];
  const grow = function* (prefix: (keyof typeof PARTS)[]): Generator<(keyof typeof PARTS)[]> {
    if (prefix.length) yield prefix;
    if (prefix.length < limit) for (const name of names) yield* grow([...prefix, name]);
  };
  yield* grow([]);
}

export default {
  id: "hooks",
  promise:
    "Only General and Explore child sessions run on Antigravity models; their turns are never retried, their titles never start agy, other providers see Antigravity tool steps as text, and General and Explore default to their Antigravity models.",
  harm: "Another agent or a main session would spend Antigravity turns under the wrong profile, a retry would repeat file edits, and another provider would reject Antigravity's tool rows.",
  covers: [
    ".opencode/plugins/antigravity-subagents/index.ts: model.request, title, context, compaction, retry, agent.transform, provider.transform, withoutAntigravityTools",
    ".opencode/plugins/antigravity-subagents/language-model.mts: the agent guard in doStream",
  ],
  async check(code) {
    const { bridge, agy, model, real } = await load(code);
    const bad = failures();
    let cases = 0;
    const fail = (kind: string, c: unknown, expected: unknown, actual: unknown) =>
      bad.add({ case: c, expected, actual }, kind);

    for (const c of product({
      provider: ["antigravity", "scripted"],
      session: Object.keys(SESSIONS) as (keyof typeof SESSIONS)[],
      kind: ["primary", "title", "compaction"] as const,
    })) {
      cases++;
      const { hooks } = await setup(bridge, {
        sessions: new Map([[SESSIONS[c.session].id, SESSIONS[c.session]]]),
      });
      const event = {
        sessionID: SESSIONS[c.session].id,
        kind: c.kind,
        model: { providerID: c.provider, id: "m" },
        headers: {},
      };
      await hooks["session.model.request"](event);
      const want =
        c.provider !== "antigravity"
          ? {}
          : {
              [model.KIND_HEADER]: c.kind,
              [model.AGENT_HEADER]: c.session === "main" ? "" : SESSIONS[c.session].agent,
            };
      if (JSON.stringify(event.headers) !== JSON.stringify(want))
        fail("model request headers are wrong", c, want, event.headers);
    }

    for (const agent of AGENT_HEADERS) {
      cases++;
      let started = 0;
      agy.run = async (args, directory, signal, options) => {
        const { onLine } = options!;
        started++;
        onLine!(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));
        return { stdout: "", stderr: "" };
      };
      agy.secrets = async () => {
        started++;
        return [];
      };
      const lm = model.antigravityModel("gemini-4-neon", {
        directory: "/workspace",
        conversations: { get: async () => undefined, set: async () => {} },
        readable: async () => [],
        quotaFailed() {},
      });
      const allowed = agent === "general" || agent === "explore";
      let outcome;
      try {
        const { stream } = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          headers: agent === undefined ? {} : { [model.AGENT_HEADER]: agent },
        });
        for await (const part of stream) outcome = part.type;
      } catch (error) {
        outcome = `refused: ${(error as Error).message}`;
      }
      const refused = outcome?.startsWith("refused") && /General and Explore/.test(outcome);
      if (allowed ? outcome !== "finish" : !refused || started)
        fail(
          allowed ? "General or Explore was refused" : "another agent ran on Antigravity",
          { agent },
          allowed ? "finish" : "refused before agy",
          { outcome, started },
        );
    }

    for (const provider of ["antigravity", "scripted"])
      for (const [text, title] of TITLES) {
        cases++;
        const { hooks } = await setup(bridge);
        const event = {
          model: { providerID: provider, id: "m" },
          messages:
            text === null
              ? [{ role: "system", content: "s" }]
              : [{ role: "user", content: [{ type: "text", text }] }],
          result: undefined as string | undefined,
        };
        await hooks["session.title"](event);
        const ok =
          provider !== "antigravity"
            ? event.result === undefined
            : typeof event.result === "string" &&
              event.result.length > 0 &&
              event.result.length <= 60 &&
              !event.result.includes("\n") &&
              (title === undefined || event.result === title);
        if (!ok)
          fail(
            "title is wrong",
            { provider, text },
            provider === "antigravity" ? (title ?? "a nonempty one-line fallback") : "untouched",
            event.result,
          );
      }

    for (const hook of ["session.context", "session.compaction"] as const)
      for (const provider of ["antigravity", "scripted"])
        for (const names of messages(3)) {
          cases++;
          const { hooks } = await setup(bridge);
          const assistant = new Message({
            role: "assistant",
            content: names.map((name) => ({ ...PARTS[name] })),
          });
          const user = new Message({ role: "user", content: [{ type: "text", text: "u" }] });
          const event = { model: { providerID: provider, id: "m" }, messages: [user, assistant] };
          await hooks[hook](event);
          const [afterUser, afterAssistant] = event.messages;
          const rows = names.filter((name) => name.startsWith("agy"));
          const problems = [];
          if (afterUser !== user) problems.push("changed a user message");
          if (provider === "antigravity" || rows.length === 0) {
            if (
              afterAssistant !== assistant ||
              JSON.stringify(assistant.content) !== JSON.stringify(names.map((name) => PARTS[name]))
            )
              problems.push("changed a message it should leave alone");
          } else {
            if (!(afterAssistant instanceof Message) || afterAssistant.role !== "assistant")
              problems.push("lost the message's class or role");
            for (const [index, name] of names.entries()) {
              const part = afterAssistant.content?.[index];
              if (name.startsWith("agy")) {
                const detail =
                  name === "agy call"
                    ? JSON.stringify(PARTS[name].input)
                    : JSON.stringify(PARTS[name as "agy result"].result.value);
                if (
                  part?.type !== "text" ||
                  !part.text.includes("read_file") ||
                  !part.text.includes(detail)
                )
                  problems.push(
                    `${name} is not text naming the tool and its ${name === "agy call" ? "input" : "result"}`,
                  );
              } else if (JSON.stringify(part) !== JSON.stringify(PARTS[name]))
                problems.push(`changed ${name}`);
            }
            if (afterAssistant.content?.length !== names.length)
              problems.push("changed the number of parts");
          }
          if (problems.length)
            fail(
              problems[0],
              { hook, provider, parts: names },
              "Antigravity rows as text, all else unchanged",
              problems,
            );
        }

    for (const provider of ["antigravity", "scripted"]) {
      cases++;
      const { hooks } = await setup(bridge);
      const event = {
        model: { providerID: provider, id: "m" },
        decision: { retry: true as const, delay: 1000 },
      };
      await hooks["session.retry"](event);
      const want = provider === "antigravity" ? false : true;
      if (event.decision?.retry !== want)
        fail("retry decision is wrong", { provider }, { retry: want }, event.decision);
    }

    for (const present of [
      [],
      ["general"],
      ["explore"],
      ["general", "explore"],
      ["general", "explore", "build"],
    ] as const) {
      cases++;
      const { transforms } = await setup(bridge);
      const agents = new Map<
        string,
        { id: string; model: { providerID: string; id: string; variant?: string } }
      >(present.map((id) => [id, { id, model: { providerID: "scripted", id: "test" } }]));
      transforms.agent({ get: (id) => agents.get(id), update: (id, fn) => fn(agents.get(id)!) });
      const want = {
        general: "antigravity/gemini-4-neon#medium",
        explore: "antigravity/gemini-4-hydrogen#medium",
        build: "scripted/test#undefined",
      };
      const got = Object.fromEntries(
        [...agents].map(([id, { model: m }]) => [id, `${m.providerID}/${m.id}#${m.variant}`]),
      );
      const expected = Object.fromEntries(present.map((id) => [id, want[id]]));
      if (JSON.stringify(got) !== JSON.stringify(expected))
        fail("agent defaults are wrong", { present }, expected, got);
    }

    cases++;
    const { transforms } = await setup(bridge);
    const listed: Record<string, ProviderEntry["models"][number]> = {};
    const provider: Partial<ProviderEntry["info"]> = {};
    transforms.provider({
      add: ({ info, models }) => {
        if (info.id === "antigravity") Object.assign(provider, info);
        for (const m of models) listed[`${m.providerID}/${m.id}`] = m;
      },
    });
    for (const [id, { efforts }] of Object.entries(real.MODELS)) {
      const m = listed[`antigravity/${id}`];
      if (
        !m ||
        m.capabilities?.tools !== false ||
        JSON.stringify(m.variants?.map((v) => [v.id, v.settings!.effort])) !==
          JSON.stringify(efforts.map((e) => [e, e]))
      ) {
        fail("a model is missing or misdescribed", id, { efforts }, m);
      }
    }
    if (provider.activation !== "enabled" || !/General & Explore/.test(provider.name ?? ""))
      fail(
        "the provider is not enabled under its name",
        "provider",
        "enabled, named for General & Explore",
        provider,
      );
    agy.secrets = async () => [];
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
