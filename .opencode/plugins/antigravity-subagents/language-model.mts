import type {
  JSONValue,
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3ToolResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import { type AgentID, agyCall, isAgent, runAgy, secretFiles } from "./run-agy.mts";

export const PROVIDER = "antigravity";
export const SESSION_HEADER = "x-opencode-session-id";
export const KIND_HEADER = "x-opencode-antigravity-kind";
export const AGENT_HEADER = "x-opencode-antigravity-agent";
// Marks Antigravity tool rows. Provider metadata does not reach other providers, but the call ID does.
export const TOOL_PREFIX = "antigravity-";

const QUOTA_ERROR = /quota|RESOURCE_EXHAUSTED|prepaid balance/i;

/** Where each OpenCode session's Antigravity conversation is kept, per agent. */
export interface Conversations {
  get(session: string, agent: AgentID): Promise<string | undefined>;
  set(session: string, agent: AgentID, conversation: string): Promise<void>;
}

export interface AntigravityModelOptions {
  readonly directory: string;
  readonly conversations: Conversations;
  readonly readable: () => Promise<string[]>;
  readonly quotaFailed: () => void;
}

interface AgyTokens {
  readonly input_tokens?: number;
  readonly cache_read_tokens?: number;
  readonly output_tokens?: number;
  readonly thinking_tokens?: number;
}

interface AgyResult {
  readonly status?: string;
  readonly error?: string;
  readonly response?: string;
  readonly denied_actions?: readonly { readonly action: string }[];
  readonly usage?: AgyTokens;
}

interface AgyStep {
  readonly step_type: string;
  readonly step_index: number;
  readonly text_delta?: string;
  readonly state: string;
  readonly conversation_id: string;
  readonly tool_name: string;
  readonly tool_info?: {
    readonly parameters?: JSONValue;
    readonly output?: NonNullable<JSONValue>;
  };
}

/** One line of `agy --output-format stream-json`. */
interface AgyEvent {
  readonly event?: string;
  readonly conversation_id?: string;
  readonly step_update?: AgyStep;
  readonly result?: AgyResult;
}

type Turn = LanguageModelV3Prompt[number];

const textOf = (content: Turn["content"]) =>
  typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");

// A resumed conversation already holds the history, so it only needs the newest user turn.
// A fresh one gets the whole transcript, for example after an OpenCode fallback ran earlier turns.
function promptText(prompt: LanguageModelV3Prompt, resumed: boolean) {
  const turns = prompt.filter(({ role }) => role !== "tool");
  const latest = turns.findLast(({ role }) => role === "user");
  if (resumed || turns.filter(({ role }) => role !== "system").length === 1)
    return textOf(latest?.content ?? "");
  return turns.map(({ role, content }) => `${role}:\n${textOf(content)}`).join("\n\n");
}

function usage(tokens: AgyTokens = {}): LanguageModelV3Usage {
  return {
    inputTokens: {
      total: tokens.input_tokens,
      noCache: undefined,
      cacheRead: tokens.cache_read_tokens,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: tokens.output_tokens,
      text: undefined,
      reasoning: tokens.thinking_tokens,
    },
  };
}

function failure(result: AgyResult) {
  if (result.status !== "SUCCESS")
    return result.error || `agy status ${result.status ?? "missing"}`;
  const reply = result.response?.trim();
  const denied = result.denied_actions?.map(({ action }) => action).join(", ");
  if (denied) {
    const said = reply ? ` Its reply before the denial: ${reply}` : "";
    return `Antigravity denied ${denied}. The delegated task needs an action outside the workspace policy.${said}`;
  }
  return reply ? undefined : "Antigravity finished without a response.";
}

/**
 * An AI SDK language model whose turns run in Antigravity CLI under the calling agent's profile. Each OpenCode
 * session keeps one Antigravity conversation per agent, so later turns resume it. After OpenCode switches a child to
 * another agent, that agent starts its own conversation from the transcript, under its own profile. Antigravity runs its own tools; they
 * appear as provider-executed calls, and OpenCode's tools are never called.
 */
export function antigravityModel(
  model: string,
  { directory, conversations, readable, quotaFailed }: AntigravityModelOptions,
): LanguageModelV3 {
  return {
    specificationVersion: "v3",
    provider: PROVIDER,
    modelId: model,
    supportedUrls: {},

    async doGenerate(): Promise<never> {
      throw new Error("Antigravity models only support streaming");
    },

    async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
      const headers = options.headers ?? {};
      const agent = headers[AGENT_HEADER];
      if (!isAgent(agent)) {
        throw new Error(
          `Antigravity models run only for the General and Explore subagents. Choose another model for ${agent || "this session"}.`,
        );
      }
      const configured = options.providerOptions?.[PROVIDER]?.effort;
      const effort = typeof configured === "string" ? configured : undefined;
      const session = headers[SESSION_HEADER];
      const primary = headers[KIND_HEADER] === "primary" && session !== undefined;
      const conversation = primary ? await conversations.get(session, agent) : undefined;
      const prompt = promptText(options.prompt, conversation !== undefined);
      const secrets = await secretFiles(directory);
      const skills = await readable();
      const abort = new AbortController();
      const signal = options.abortSignal
        ? AbortSignal.any([options.abortSignal, abort.signal])
        : abort.signal;

      let task: Promise<void> | undefined;
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          let finished = false;
          let succeeded: AgyResult | undefined;
          let streamed = false;
          let open: string | undefined;
          const close = () => {
            if (open !== undefined) controller.enqueue({ type: "text-end", id: open });
            open = undefined;
          };
          const fail = (message: string) => {
            if (finished) return;
            finished = true;
            if (QUOTA_ERROR.test(message)) quotaFailed();
            controller.enqueue({
              type: "error",
              error: new Error(`Antigravity ${agent}: ${message}`),
            });
          };
          const pending: Promise<void>[] = [];

          const onLine = (line: string) => {
            let event: AgyEvent;
            try {
              event = JSON.parse(line);
            } catch {
              return;
            }
            if (
              event.event === "init" &&
              primary &&
              conversation === undefined &&
              event.conversation_id !== undefined
            ) {
              pending.push(conversations.set(session, agent, event.conversation_id));
            }
            const step = event.step_update;
            if (step?.step_type === "agent_response" && step.text_delta) {
              const id = `text-${step.step_index}`;
              if (open !== id) {
                close();
                open = id;
                controller.enqueue({ type: "text-start", id });
              }
              streamed = true;
              controller.enqueue({ type: "text-delta", id, delta: step.text_delta });
            }
            if (step?.step_type === "tool" && step.state !== "ACTIVE") {
              close();
              const toolCallId = `${TOOL_PREFIX}${step.conversation_id}-${step.step_index}`;
              controller.enqueue({
                type: "tool-call",
                toolCallId,
                toolName: step.tool_name,
                input: JSON.stringify(step.tool_info?.parameters ?? {}),
                providerExecuted: true,
              });
              const result: LanguageModelV3ToolResult & { providerExecuted: true } = {
                type: "tool-result",
                toolCallId,
                toolName: step.tool_name,
                result: step.tool_info?.output ?? step.state,
                isError: step.state !== "DONE",
                providerExecuted: true,
              };
              controller.enqueue(result);
            }
            if (event.event === "result" && event.result !== undefined) {
              close();
              const problem = failure(event.result);
              if (problem) return fail(problem);
              if (!streamed) {
                controller.enqueue({ type: "text-start", id: "response" });
                controller.enqueue({
                  type: "text-delta",
                  id: "response",
                  delta: event.result.response ?? "",
                });
                controller.enqueue({ type: "text-end", id: "response" });
              }
              // The turn finishes only when agy also exits cleanly.
              succeeded = event.result;
            }
          };

          const call = agyCall(agent, {
            prompt,
            conversation,
            model,
            effort,
            secrets,
            readable: skills,
          });
          task = runAgy(call.args, directory, signal, { onLine, input: call.input })
            .then(
              () => {
                if (!succeeded) return fail("agy exited without a result");
                finished = true;
                controller.enqueue({
                  type: "finish",
                  finishReason: { unified: "stop", raw: succeeded.status },
                  usage: usage(succeeded.usage),
                });
              },
              (error: Error & { stderr?: string }) => {
                if (!signal.aborted) fail(String(error?.stderr ?? "").trim() || error.message);
              },
            )
            .then(() => Promise.all(pending))
            .then(() => {
              if (!abort.signal.aborted) controller.close();
            });
        },
        cancel() {
          abort.abort();
          return task;
        },
      });

      return {
        stream,
        request: { body: { agent, model, effort, conversation } },
        response: { headers: {} },
      };
    },
  };
}
