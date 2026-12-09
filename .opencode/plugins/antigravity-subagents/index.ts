import { dirname, isAbsolute } from "node:path";
import { Model, Plugin, Provider } from "@opencode/plugin";
import type { SessionContext, SessionRequestMessage } from "@opencode/plugin/promise/session";
import type { Result } from "@opencode/plugin/promise/tool";
import {
  AGENT_HEADER,
  antigravityModel,
  type Conversations,
  KIND_HEADER,
  PROVIDER,
  TOOL_PREFIX,
} from "./language-model.mts";
import {
  type AgentID,
  AGENTS,
  exhaustedBucket,
  isAgent,
  MODELS,
  type QuotaBucket,
  type QuotaGroup,
  runAgy,
} from "./run-agy.mts";

const HEALTHY_FOR_MS = 60_000;

type Part = SessionRequestMessage["content"][number];
type ToolPart = Extract<Part, { type: "tool-call" | "tool-result" }>;

/** The `subagent` tool input fields this plugin reads; OpenCode validates the call against the tool's schema. */
interface SubagentInput {
  readonly agent: AgentID;
  readonly sessionID?: string;
  readonly model?: string;
  readonly [field: string]: unknown;
}

const isSubagentCall = (tool: string, input: unknown): input is SubagentInput =>
  tool === "subagent" &&
  typeof input === "object" &&
  input !== null &&
  isAgent((input as { agent?: unknown }).agent);

// Sessions record "default" when the model has no selected variant.
const formatModel = ({
  providerID,
  id,
  variant,
}: {
  providerID: string;
  id: string;
  variant?: string | undefined;
}) => `${providerID}/${id}${variant && variant !== "default" ? `#${variant}` : ""}`;

// Other providers cannot replay Antigravity's provider-executed tool rows, so they read them as text.
const fromAntigravity = (part: Part): part is ToolPart =>
  (part.type === "tool-call" || part.type === "tool-result") &&
  part.providerExecuted === true &&
  part.id.startsWith(TOOL_PREFIX);

function asText(part: Part): Part {
  if (!fromAntigravity(part)) return part;
  const text =
    part.type === "tool-call"
      ? `Antigravity ran ${part.name} ${JSON.stringify(part.input)}`
      : `${part.name} result: ${JSON.stringify(part.result.value)}`;
  return { type: "text", text };
}

function withoutAntigravityTools(event: SessionContext) {
  if (event.model.providerID === PROVIDER) return;
  event.messages = event.messages.map((message) => {
    if (message.role !== "assistant" || !message.content.some(fromAntigravity)) return message;
    // Messages are schema class instances, so the rewritten one keeps its class.
    const Message = message.constructor as new (
      fields: SessionRequestMessage,
    ) => SessionRequestMessage;
    return new Message({
      ...message,
      content: message.content.map(asText),
    } as SessionRequestMessage);
  });
}

function prepend(result: Result, notice: string): Result {
  const join = (text: string) => `${notice}\n\n${text}`;
  return {
    ...result,
    content:
      typeof result.content === "string"
        ? join(result.content)
        : [{ type: "text", text: notice }, ...(result.content ?? [])],
    output: { ...result.output, output: join(result.output.output) },
  };
}

export default Plugin.define({
  id: "antigravity-subagents",

  async setup(ctx) {
    const directory = ctx.location.directory;
    const quota = new Map<QuotaGroup, { checked: number; bucket: QuotaBucket | undefined }>();

    async function exhausted(group: QuotaGroup): Promise<QuotaBucket | undefined> {
      const known = quota.get(group);
      if (known?.bucket && Date.parse(known.bucket.reset_time) > Date.now()) return known.bucket;
      if (known && !known.bucket && Date.now() - known.checked < HEALTHY_FOR_MS) return undefined;
      let bucket: QuotaBucket | undefined;
      try {
        const { stdout } = await runAgy(
          ["usage", "--json"],
          directory,
          AbortSignal.timeout(15_000),
        );
        bucket = exhaustedBucket(stdout, group);
      } catch {
        return undefined;
      }
      quota.set(group, { checked: Date.now(), bucket });
      return bucket;
    }

    const conversations: Conversations = {
      get: async (session, agent) => {
        // Only this plugin writes these entries.
        const stored = (await ctx.storage.get(`conversation:${session}`)) as
          | { agent: AgentID; conversation: string }
          | undefined;
        return stored?.agent === agent ? stored.conversation : undefined;
      },
      set: (session, agent, conversation) =>
        ctx.storage.set(`conversation:${session}`, { agent, conversation }),
    };

    // Delegates may read the skills OpenCode registered, such as another plugin's instructions outside the workspace.
    const readable = async () =>
      (await ctx.skill.list()).data.flatMap(({ path }) =>
        path !== undefined && isAbsolute(path) ? [dirname(path)] : [],
      );

    const providerID = Provider.ID.make(PROVIDER);
    const models = Object.entries(MODELS).map(([id, { name, efforts }]) => {
      const model = Model.Info.default(providerID, Model.ID.make(id));
      return {
        ...model,
        name,
        capabilities: { tools: false, input: ["text"], output: ["text"] },
        limit: { ...model.limit, context: 1_000_000 },
        variants: efforts.map((effort) => ({
          id: Model.VariantID.make(effort),
          settings: { effort },
        })),
      };
    });
    await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "Antigravity (General & Explore)",
          activation: "enabled",
          package: `aisdk:${PROVIDER}`,
        },
        models,
      });
    });

    await ctx.aisdk.hook(
      "sdk",
      (event) => {
        event.sdk = {
          languageModel: (model: string) =>
            antigravityModel(model, {
              directory,
              conversations,
              readable,
              quotaFailed: () => {
                const group = MODELS[model]?.quota;
                if (group !== undefined) quota.delete(group);
              },
            }),
        };
      },
      { providerID },
    );

    // Only a General or Explore child session may run here. A main session sends no agent, so the model refuses it.
    await ctx.session.hook(
      "model.request",
      async (event) => {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        event.headers[KIND_HEADER] = event.kind;
        event.headers[AGENT_HEADER] = session.parentID === undefined ? "" : (session.agent ?? "");
      },
      { providerID },
    );

    // A title would otherwise cost a full Antigravity turn with the agent's tools.
    await ctx.session.hook(
      "title",
      (event) => {
        const request =
          event.messages
            .findLast(({ role }) => role === "user")
            ?.content.flatMap((part) => (part.type === "text" ? [part.text] : []))[0] ?? "";
        // OpenCode quotes the conversation's first message inside <message> tags.
        const message = request.match(/<message>\s*([\s\S]*?)\s*<\/message>/)?.[1] ?? request;
        event.result = message.trim().split("\n")[0]?.slice(0, 60) || "Antigravity subagent";
      },
      { providerID },
    );

    await ctx.session.hook("context", withoutAntigravityTools);
    await ctx.session.hook("compaction", withoutAntigravityTools);

    // A retry would replay a whole Antigravity turn, including its file edits.
    await ctx.session.hook(
      "retry",
      (event) => {
        event.decision = { retry: false };
      },
      { providerID },
    );

    // A model set for General or Explore in the OpenCode config is applied after this default.
    await ctx.agent.transform((editor) => {
      for (const [agent, { model, effort }] of Object.entries(AGENTS)) {
        if (!editor.get(agent)) continue;
        editor.update(agent, (info) => {
          info.model = {
            providerID,
            id: Model.ID.make(model),
            variant: Model.VariantID.make(effort),
          };
        });
      }
    });

    const notices = new Map<string, string>();

    await ctx.tool.hook("execute.before", async (event) => {
      const input = event.input;
      if (!isSubagentCall(event.tool, input)) return;
      const configured = (await ctx.agent.get({ agentID: input.agent })).data.model;
      if (configured?.providerID !== PROVIDER) return;
      // A child that already runs in OpenCode stays there, and OpenCode applies any requested model.
      if (input.sessionID !== undefined) {
        const child = await ctx.session.get({ sessionID: input.sessionID }).catch(() => undefined);
        if (child !== undefined && child.model?.providerID !== PROVIDER) return;
      }
      // OpenCode itself reports a model the provider does not list.
      const group = MODELS[configured.id]?.quota;
      if (group === undefined) return;
      const bucket = await exhausted(group);
      if (bucket) {
        // A Session without its own model runs on the default, which a continued child must switch to explicitly.
        const parent = await ctx.session.get({ sessionID: event.sessionID });
        const requested = input.model?.startsWith(`${PROVIDER}/`) ? undefined : input.model;
        const current = parent.model ?? (await ctx.model.default()).data;
        if (!current)
          throw new Error(
            `Antigravity ${input.agent} is out of quota and OpenCode has no model to run it on.`,
          );
        const fallback = requested ?? formatModel(current);
        event.input = { ...input, model: fallback };
        notices.set(
          event.id,
          [
            `Antigravity ${input.agent} was not used: its ${group} quota (${bucket.name}) is exhausted until ${bucket.reset_time}.`,
            `This task runs as an OpenCode ${input.agent} subagent on ${fallback} instead.`,
            "Tell the user that Antigravity was out of quota and this task ran in OpenCode.",
          ].join(" "),
        );
        return;
      }
      if (input.model === undefined) return;
      const { model: requested, ...rest } = input;
      event.input = rest;
      notices.set(
        event.id,
        `${input.agent} runs on ${formatModel(configured)}, as configured. The requested model ${requested} applies only when Antigravity is out of quota.`,
      );
    });

    await ctx.tool.hook("execute.after", (event) => {
      const notice = notices.get(event.id);
      if (notice === undefined) return;
      notices.delete(event.id);
      if (event.status === "completed") event.result = prepend(event.result, notice);
    });
  },
});
