// Bound: every combination of tool, agent, configured model, child session, quota reading, requested model, parent model, call outcome, and result shape below.
import assert from "node:assert/strict";
import {
  failures,
  load,
  product,
  setup,
  type PromiseCheck,
  type Session,
  type ToolInput,
  type ToolResult,
} from "../lib/plugin.mts";
import type { QuotaGroup } from "../../../../plugins/antigravity-subagents/run-agy.mts";

const RESET = "2099-01-01T00:00:00Z";
const LIMIT = "Five Hour Limit Remaining";
const GROUP: Partial<Record<string, QuotaGroup>> = {
  "gemini-4-neon": "Gemini Models",
  "claude-opus-5-5": "Claude and GPT models",
};

const reading = (exhausted?: QuotaGroup) =>
  JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: Object.values(GROUP).map((name) => ({
          name,
          buckets: [
            { name: "Weekly Limit Remaining", remaining_fraction: 0.4, reset_time: RESET },
            { name: LIMIT, remaining_fraction: name === exhausted ? 0 : 0.7, reset_time: RESET },
          ],
        })),
      },
    },
  });

const QUOTA = {
  healthy: async () => ({ stdout: reading(), stderr: "" }),
  "gemini exhausted": async () => ({ stdout: reading("Gemini Models"), stderr: "" }),
  "claude exhausted": async () => ({ stdout: reading("Claude and GPT models"), stderr: "" }),
  "usage fails": async () => {
    throw new Error("agy exited with 1");
  },
  "usage garbage": async () => ({ stdout: "Sign in to continue", stderr: "" }),
};

const CONFIGURED = {
  "antigravity/gemini-4-neon#high": {
    providerID: "antigravity",
    id: "gemini-4-neon",
    variant: "high",
  },
  "antigravity/claude-opus-5-5": { providerID: "antigravity", id: "claude-opus-5-5" },
  "antigravity/unlisted": { providerID: "antigravity", id: "gemini-9-unlisted", variant: "low" },
  "scripted/test#fast": { providerID: "scripted", id: "test", variant: "fast" },
  none: undefined,
};

const CHILD = {
  none: undefined,
  "child on antigravity": {
    id: "ses_child",
    agent: "general",
    parentID: "ses_parent",
    model: { providerID: "antigravity", id: "gemini-4-neon", variant: "medium" },
  },
  "child on opencode": {
    id: "ses_child",
    agent: "general",
    parentID: "ses_parent",
    model: { providerID: "scripted", id: "alt" },
  },
  "child missing": "missing" as const,
};

const PARENT = {
  "scripted/test#high": { providerID: "scripted", id: "test", variant: "high" },
  "scripted/test#default": { providerID: "scripted", id: "test", variant: "default" },
  "scripted/test": { providerID: "scripted", id: "test" },
  none: undefined,
};
const DEFAULT = { providerID: "opencode", id: "big-pickle" };
const parentText = {
  "scripted/test#high": "scripted/test#high",
  "scripted/test#default": "scripted/test",
  "scripted/test": "scripted/test",
  none: "opencode/big-pickle",
};

const AXES = {
  tool: ["subagent", "read"],
  agent: ["general", "explore", "build", "constructor", undefined],
  configured: Object.keys(CONFIGURED) as (keyof typeof CONFIGURED)[],
  child: Object.keys(CHILD) as (keyof typeof CHILD)[],
  quota: Object.keys(QUOTA) as (keyof typeof QUOTA)[],
  requested: [undefined, "antigravity/claude-opus-5-5#high", "scripted/alt", "scripted/alt#fast"],
  parent: Object.keys(PARENT) as (keyof typeof PARENT)[],
  status: ["completed", "error"],
  content: ["string", "parts"],
};

type RouteCase = { [K in keyof typeof AXES]: (typeof AXES)[K][number] };

function expected(c: RouteCase, input: ToolInput) {
  const configured = CONFIGURED[c.configured];
  const ours =
    c.tool === "subagent" &&
    (c.agent === "general" || c.agent === "explore") &&
    configured?.providerID === "antigravity";
  const group = GROUP[configured?.id as string];
  if (!ours || c.child === "child on opencode" || group === undefined)
    return { input, notice: [], reads: 0 };
  if (c.quota === `${group === "Gemini Models" ? "gemini" : "claude"} exhausted`) {
    const model =
      c.requested && !c.requested.startsWith("antigravity/") ? c.requested : parentText[c.parent];
    return {
      input: { ...input, model },
      notice: [LIMIT, RESET, model, /tell the user/i],
      reads: 1,
    };
  }
  if (c.requested === undefined) return { input, notice: [], reads: 1 };
  const { model: _, ...rest } = input;
  return { input: rest, notice: [c.configured, c.requested], reads: 1 };
}

function noticeOf(result: ToolResult, original: ToolResult) {
  if (typeof original.content === "string") {
    assert.ok(
      (result.content as string).endsWith(original.content),
      "content lost the child's answer",
    );
  } else {
    assert.deepEqual(result.content.slice(1), original.content, "content lost the child's answer");
    assert.equal((result.content as Exclude<ToolResult["content"], string>)[0].type, "text");
  }
  assert.ok(
    result.output.output.endsWith(original.output.output),
    "output lost the child's answer",
  );
  const notice = result.output.output.slice(0, -original.output.output.length).trim();
  const head =
    typeof original.content === "string"
      ? (result.content as string).slice(0, -original.content.length).trim()
      : (result.content as Exclude<ToolResult["content"], string>)[0].text.trim();
  assert.equal(head, notice, "content and output carry different notices");
  return notice;
}

export default {
  id: "routing",
  promise:
    "A subagent call runs General or Explore on its configured Antigravity model, or on an OpenCode model when that model's quota is exhausted, leaves every other call alone, and tells the caller when it ignored or replaced the requested model.",
  harm: "A wrong route runs the task on a model the user did not choose, spends exhausted quota, or hides from the parent why the task ran elsewhere.",
  covers: [
    ".opencode/plugins/antigravity-subagents/index.ts: execute.before, execute.after, exhausted, formatModel, prepend",
  ],
  async check(code) {
    const { bridge, agy } = await load(code);
    const bad = failures();
    let cases = 0;
    for (const c of product(AXES)) {
      cases++;
      const sessions = new Map<string, Session>([
        ["ses_parent", { id: "ses_parent", agent: "build", model: PARENT[c.parent] }],
      ]);
      const child = CHILD[c.child];
      if (child && child !== "missing") sessions.set("ses_child", child);
      const { hooks } = await setup(bridge, {
        agents: { [c.agent!]: { model: CONFIGURED[c.configured] } },
        sessions,
        defaultModel: DEFAULT,
      });
      let reads = 0;
      agy.run = (args) => {
        assert.deepEqual(args.slice(0, 1), ["usage"]);
        reads++;
        return QUOTA[c.quota]();
      };
      const input = {
        agent: c.agent,
        description: "Route probe",
        prompt: "Find ROUTE_TARGET",
        ...(c.child === "none" ? {} : { sessionID: "ses_child" }),
        ...(c.requested === undefined ? {} : { model: c.requested }),
      };
      const want = expected(c, structuredClone(input));
      const original = {
        title: "Route probe",
        content: c.content === "string" ? "CHILD_ANSWER" : [{ type: "text", text: "CHILD_ANSWER" }],
        output: { output: "CHILD_ANSWER", metadata: { sessionID: "ses_child" } },
      };
      const event = {
        id: `call_${cases}`,
        tool: c.tool,
        sessionID: "ses_parent",
        input: structuredClone(input),
      };
      let actual;
      try {
        await hooks["tool.execute.before"](event);
        const after = {
          id: event.id,
          tool: c.tool,
          sessionID: "ses_parent",
          status: c.status,
          input: event.input,
          result: structuredClone(original),
        };
        await hooks["tool.execute.after"](after);
        actual = { input: event.input, reads, result: after.result };
        assert.deepEqual(event.input, want.input, "input");
        assert.equal(reads, want.reads, "agy usage reads");
        if (c.status !== "completed" || want.notice.length === 0) {
          assert.deepEqual(after.result, original, "result");
        } else {
          const notice = noticeOf(after.result, original);
          for (const part of want.notice) {
            assert.ok(
              typeof part === "string" ? notice.includes(part) : part.test(notice),
              `notice lacks ${part}: ${notice}`,
            );
          }
        }
      } catch (error) {
        bad.add({
          case: c,
          expected: want,
          actual: { ...actual, problem: (error as Error).message.split("\n")[0] },
        });
      }
    }
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
