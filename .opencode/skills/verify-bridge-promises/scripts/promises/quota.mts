// Bound: every sequence of up to 5 events from EVENTS, two quota groups, from a clean plugin start.
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { QuotaBucket } from "../../../../plugins/antigravity-subagents/run-agy.mts";
import {
  failures,
  load,
  setup,
  type PromiseCheck,
  type SdkEvent,
  type ToolInput,
} from "../lib/plugin.mts";

const MINUTE = 60_000;
const START = Date.parse("2026-12-08T00:00:00Z");
const GROUPS = {
  gemini: { name: "Gemini Models", agent: "general", model: "gemini-4-neon" },
  claude: { name: "Claude and GPT models", agent: "explore", model: "claude-opus-5-5" },
};
const EVENTS = [
  "call gemini",
  "call claude",
  "wait 1s",
  "wait 59s",
  "wait 1h",
  "gemini runs out for 1h",
  "claude runs out for 1h",
  "gemini turn fails on quota",
  "agy usage breaks or recovers",
];

type Group = keyof typeof GROUPS;
type Reading = { at: number; exhaustedUntil?: number };

function* exactly(length: number): Generator<string[]> {
  if (length === 0) return yield [];
  for (const rest of exactly(length - 1)) for (const event of EVENTS) yield [...rest, event];
}

function* sequences(limit: number) {
  for (let length = 0; length <= limit; length++) yield* exactly(length);
}

async function drain(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

export default {
  id: "quota",
  promise:
    "Before General or Explore starts, the plugin reads agy usage for the model's quota group, reuses a reading with quota left for under a minute and an exhausted reading until its reset time, rereads after a turn fails on quota, and runs in OpenCode exactly when the reading it used says that group is exhausted.",
  harm: "A stale reading either sends tasks to an exhausted Antigravity quota, where every turn fails, or keeps tasks in OpenCode after quota returns.",
  covers: [
    ".opencode/plugins/antigravity-subagents/index.ts: exhausted, quota map, quotaFailed",
    ".opencode/plugins/antigravity-subagents/run-agy.mts: exhaustedBucket",
    ".opencode/plugins/antigravity-subagents/language-model.mts: QUOTA_ERROR, fail",
  ],
  async check(code) {
    const { bridge, agy, model } = await load(code);
    const bad = failures();
    const realNow = Date.now;
    let cases = 0;
    try {
      for (const sequence of sequences(5)) {
        cases++;
        let now = START;
        Date.now = () => now;
        const world = { gemini: 0, claude: 0 };
        let usageDown = false;
        const readings: Partial<Record<Group, Reading>> = {};
        const trace = [];
        const { hooks } = await setup(bridge, {
          agents: Object.fromEntries(
            Object.values(GROUPS).map(({ agent, model: id }) => [
              agent,
              { model: { providerID: "antigravity", id, variant: "low" } },
            ]),
          ),
          sessions: new Map([
            [
              "ses_parent",
              { id: "ses_parent", agent: "build", model: { providerID: "scripted", id: "test" } },
            ],
          ]),
        });
        try {
          for (const [step, event] of sequence.entries()) {
            const [verb] = event.split(" ");
            if (event.startsWith("wait"))
              now += { "1s": 1000, "59s": 59_000, "1h": 3_600_000 }[
                event.split(" ")[1] as "1s" | "59s" | "1h"
              ];
            else if (event.endsWith("runs out for 1h")) world[verb as Group] = now + 3_600_000;
            else if (event === "agy usage breaks or recovers") usageDown = !usageDown;
            else if (event === "gemini turn fails on quota") {
              agy.run = async (args, directory, signal, options) => {
                const { onLine } = options!;
                onLine!(
                  JSON.stringify({
                    event: "result",
                    result: { status: "ERROR", error: "RESOURCE_EXHAUSTED: quota exceeded" },
                  }),
                );
                throw Object.assign(new Error("agy exited with 1"), { stderr: "" });
              };
              const sdk: SdkEvent = { model: { providerID: "antigravity", id: "gemini-4-neon" } };
              await hooks["aisdk.sdk"](sdk);
              const { stream } = await sdk.sdk!.languageModel("gemini-4-neon").doStream({
                prompt: [{ role: "user", content: [{ type: "text", text: "Work" }] }],
                headers: { [model.AGENT_HEADER]: "general", [model.KIND_HEADER]: "primary" },
              });
              const parts = await drain(stream);
              if (!parts.some(({ type }) => type === "error"))
                throw new Error(`step ${step}: the quota failure did not fail the turn`);
              delete readings.gemini;
            } else {
              const key = event.split(" ")[1] as Group;
              const { agent } = GROUPS[key];
              const reading = readings[key];
              const may =
                reading === undefined
                  ? "must"
                  : reading.exhaustedUntil !== undefined
                    ? now < reading.exhaustedUntil
                      ? "never"
                      : now === reading.exhaustedUntil
                        ? "may"
                        : "must"
                    : now - reading.at < MINUTE
                      ? "never"
                      : now - reading.at === MINUTE
                        ? "may"
                        : "must";
              let fetched = 0;
              agy.run = async () => {
                fetched++;
                if (usageDown) throw new Error("agy exited with 1");
                return {
                  stdout: JSON.stringify({
                    command: {
                      data: {
                        groups: Object.entries(world).map(([name, until]) => ({
                          name: GROUPS[name as Group].name,
                          buckets: [
                            {
                              name: "Five Hour Limit Remaining",
                              remaining_fraction: now < until ? 0 : 0.6,
                              reset_time: new Date(until || now + 5 * 3_600_000).toISOString(),
                            } satisfies QuotaBucket,
                          ],
                        })),
                      },
                    },
                  }),
                  stderr: "",
                };
              };
              const call: { id: string; tool: string; sessionID: string; input: ToolInput } = {
                id: `call_${step}`,
                tool: "subagent",
                sessionID: "ses_parent",
                input: { agent, description: "d", prompt: "p" },
              };
              await hooks["tool.execute.before"](call);
              const fellBack = call.input.model !== undefined;
              trace.push({ event, fetched, fellBack });
              if (fetched > 1) throw new Error(`step ${step}: read agy usage ${fetched} times`);
              if (fetched === 0 && may === "must")
                throw new Error(`step ${step}: reused a reading that had expired`);
              if (fetched === 1 && may === "never")
                throw new Error(`step ${step}: reread agy usage while its reading was still valid`);
              if (fetched === 1) {
                const exhaustedUntil = !usageDown && now < world[key] ? world[key] : undefined;
                readings[key] = usageDown ? undefined : { at: now, exhaustedUntil };
                if (fellBack !== (exhaustedUntil !== undefined))
                  throw new Error(
                    `step ${step}: ${fellBack ? "fell back on a reading with quota left" : "ran on an exhausted quota"}`,
                  );
              } else if (fellBack !== (reading!.exhaustedUntil !== undefined)) {
                throw new Error(`step ${step}: the decision disagrees with the reused reading`);
              }
            }
          }
        } catch (error) {
          bad.add({
            case: sequence,
            expected: "each call follows the reading rules",
            actual: { problem: (error as Error).message, trace },
          });
        }
      }
    } finally {
      Date.now = realNow;
    }
    return { cases, failures: bad.list, failed: bad.total, kinds: bad.kinds };
  },
} satisfies PromiseCheck;
