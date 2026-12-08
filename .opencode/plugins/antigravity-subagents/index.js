import { antigravityModel, KIND_HEADER, PROVIDER, TOOL_PREFIX } from "./language-model.mjs"
import { ROUTES, exhaustedBucket, runAgy } from "./run-agy.mjs"

const HEALTHY_FOR_MS = 60_000

// Sessions record "default" when the model has no selected variant.
const formatModel = ({ providerID, id, variant }) =>
  `${providerID}/${id}${variant && variant !== "default" ? `#${variant}` : ""}`

// Other providers cannot replay Antigravity's provider-executed tool rows, so they read them as text.
const fromAntigravity = (part) =>
  (part.type === "tool-call" || part.type === "tool-result") && part.providerExecuted && part.id.startsWith(TOOL_PREFIX)

function asText(part) {
  if (!fromAntigravity(part)) return part
  const text = part.type === "tool-call"
    ? `Antigravity ran ${part.name} ${JSON.stringify(part.input)}`
    : `${part.name} result: ${JSON.stringify(part.result.value)}`
  return { type: "text", text }
}

function withoutAntigravityTools(event) {
  if (event.model.providerID === PROVIDER) return
  event.messages = event.messages.map((message) =>
    message.role === "assistant" && message.content.some(fromAntigravity)
      ? new message.constructor({ ...message, content: message.content.map(asText) })
      : message,
  )
}

function prepend(result, notice) {
  const join = (text) => `${notice}\n\n${text}`
  return {
    ...result,
    content: typeof result.content === "string" ? join(result.content) : [{ type: "text", text: notice }, ...result.content],
    output: { ...result.output, output: join(result.output.output) },
  }
}

export default {
  id: "antigravity-subagents",

  async setup(ctx) {
    const directory = ctx.location.directory
    const quota = new Map()

    async function exhausted(group) {
      const known = quota.get(group)
      if (known?.bucket && Date.parse(known.bucket.reset_time) > Date.now()) return known.bucket
      if (known && !known.bucket && Date.now() - known.checked < HEALTHY_FOR_MS) return undefined
      let bucket
      try {
        const { stdout } = await runAgy(["usage", "--json"], directory, AbortSignal.timeout(15_000))
        bucket = exhaustedBucket(stdout, group)
      } catch {
        return undefined
      }
      quota.set(group, { checked: Date.now(), bucket })
      return bucket
    }

    const conversations = {
      get: async (session) => (await ctx.storage.get(`conversation:${session}`))?.conversation,
      set: (session, conversation) => ctx.storage.set(`conversation:${session}`, { conversation }),
    }

    await ctx.provider.transform((providers) => {
      providers.update(PROVIDER, (provider) => {
        provider.name = "Antigravity"
        provider.activation = "enabled"
        provider.package = `aisdk:${PROVIDER}`
      })
      for (const [route, { name }] of Object.entries(ROUTES)) {
        providers.models.update(PROVIDER, route, (model) => {
          model.name = `${name} · ${route}`
          model.capabilities = { tools: false, input: ["text"], output: ["text"] }
          model.limit.context = 1_000_000
        })
      }
    })

    await ctx.aisdk.hook("sdk", (event) => {
      if (event.model.providerID !== PROVIDER) return
      event.sdk = {
        languageModel: (route) =>
          antigravityModel(route, {
            directory,
            conversations,
            quotaFailed: () => quota.delete(ROUTES[route].quota),
          }),
      }
    })

    await ctx.session.hook("model.request", (event) => {
      if (event.model.providerID === PROVIDER) event.headers[KIND_HEADER] = event.kind
    })

    await ctx.session.hook("context", withoutAntigravityTools)
    await ctx.session.hook("compaction", withoutAntigravityTools)

    // A retry would replay a whole Antigravity turn, including its file edits.
    await ctx.session.hook("retry", (event) => {
      if (event.model.providerID === PROVIDER) event.decision = { retry: false }
    })

    await ctx.agent.transform((editor) => {
      for (const [route, { model, fallback }] of Object.entries(ROUTES)) {
        const builtin = editor.get(route)
        if (!builtin) continue
        // OpenCode's own agent stays available for a quota fallback.
        editor.update(fallback, (copy) => {
          Object.assign(copy, structuredClone(builtin))
          copy.hidden = true
        })
        editor.update(route, (agent) => {
          agent.model = { providerID: PROVIDER, id: route }
          agent.description = `Runs in Antigravity CLI on ${model}. ${builtin.description}`
          agent.permissions.push({ action: "*", resource: "*", effect: "deny" })
        })
      }
    })

    const notices = new Map()

    await ctx.tool.hook("execute.before", async (event) => {
      const input = event.input
      if (event.tool !== "subagent" || !Object.hasOwn(ROUTES, input?.agent)) return
      const { model, fallback, quota: group } = ROUTES[input.agent]
      const bucket = await exhausted(group)
      if (bucket) {
        // A Session without its own model runs on the default, which a continued child must switch to explicitly.
        const parent = await ctx.session.get({ sessionID: event.sessionID })
        const fallbackModel = input.model ?? formatModel(parent.model ?? (await ctx.model.default()).data)
        event.input = { ...input, agent: fallback, model: fallbackModel }
        notices.set(
          event.id,
          [
            `Antigravity ${input.agent} was not used: its ${group} quota (${bucket.name}) is exhausted until ${bucket.reset_time}.`,
            `This task runs as an OpenCode ${input.agent} subagent on ${fallbackModel} instead.`,
            "Tell the user that Antigravity was out of quota and this task ran in OpenCode.",
          ].join(" "),
        )
        return
      }
      if (input.model === undefined) return
      const { model: requested, ...pinned } = input
      event.input = pinned
      notices.set(
        event.id,
        `${input.agent} runs on Antigravity ${model}. The requested model ${requested} applies only when Antigravity is out of quota.`,
      )
    })

    await ctx.tool.hook("execute.after", (event) => {
      const notice = notices.get(event.id)
      if (notice === undefined) return
      notices.delete(event.id)
      if (event.status === "completed") event.result = prepend(event.result, notice)
    })
  },
}
