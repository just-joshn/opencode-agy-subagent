import { ROUTES, agyArgs, exhaustedBucket, runAgy } from "./run-agy.mjs"

function requireString(value, field) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new Error(`Invalid ${field}`)
  }

  return value.trim()
}

async function runAntigravity(agent, prompt, sessionID, directory, signal) {
  let processResult

  try {
    processResult = await runAgy(agyArgs(agent, { prompt, sessionID }), directory, signal)
  } catch (error) {
    const stderr = String(error?.stderr ?? "").trim()
    const stdout = String(error?.stdout ?? "").trim()
    const detail =
      stderr ||
      stdout ||
      String(error?.message ?? "unknown process failure")

    throw new Error(
      `Antigravity ${agent} subprocess failed: ${detail}`
    )
  }

  const stdout = processResult.stdout.trim()
  const stderr = processResult.stderr.trim()

  let envelope

  try {
    envelope = JSON.parse(stdout)
  } catch {
    envelope = null
  }

  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new Error(
      `Antigravity ${agent} returned invalid JSON. stderr: ${
        stderr || "<empty>"
      }`
    )
  }

  const status =
    typeof envelope.status === "string"
      ? envelope.status
      : ""

  const response =
    typeof envelope.response === "string"
      ? envelope.response.trim()
      : ""

  const conversationID =
    typeof envelope.conversation_id === "string"
      ? envelope.conversation_id.trim()
      : ""

  if (status !== "SUCCESS") {
    const detail =
      typeof envelope.error === "string" &&
      envelope.error.trim().length > 0
        ? envelope.error.trim()
        : stderr || `status=${status || "<missing>"}`

    throw new Error(
      `Antigravity ${agent} did not succeed: ${detail}`
    )
  }

  if (response.length === 0) {
    const denied =
      Array.isArray(envelope.denied_actions) &&
      envelope.denied_actions.length > 0
        ? ` denied_actions=${JSON.stringify(
            envelope.denied_actions
          )}`
        : ""

    throw new Error(
      `Antigravity ${agent} reported SUCCESS with an empty response.${denied} stderr: ${
        stderr || "<empty>"
      }`
    )
  }

  if (conversationID.length === 0) {
    throw new Error(
      `Antigravity ${agent} succeeded without conversation_id`
    )
  }
  if (conversationID.includes("\0") || (sessionID !== undefined && conversationID !== sessionID)) {
    throw new Error(`Antigravity ${agent} returned an invalid conversation_id`)
  }

  return { conversationID, response }
}

async function quotaExhaustion(agent, directory, signal) {
  try {
    const { stdout } = await runAgy(["usage", "--json"], directory, signal)
    return exhaustedBucket(stdout, ROUTES[agent].quota)
  } catch {
    return undefined
  }
}

// Sessions record "default" when the model has no selected variant.
const formatModel = ({ providerID, id, variant }) =>
  `${providerID}/${id}${variant && variant !== "default" ? `#${variant}` : ""}`

export default {
  id: "antigravity-subagents",

  async setup(ctx) {
    // Copy OpenCode's own General and Explore before the project config disables them.
    await ctx.agent.transform((editor) => {
      for (const [agent, { fallback }] of Object.entries(ROUTES)) {
        const builtin = editor.get(agent)
        if (!builtin) continue
        editor.update(fallback, (copy) => {
          Object.assign(copy, structuredClone(builtin))
          copy.hidden = true
        })
      }
    })

    await ctx.tool.transform((editor) => {
      const native = editor.get("subagent")

      async function fallBack(agent, input, context, notice) {
        const { fallback } = ROUTES[agent]
        const result = await native.execute({ ...input, agent: fallback }, context)
        const child = result.output.sessionID
        await ctx.storage.set(`conversation:${child}`, {
          agent,
          sessionID: context.sessionID,
          directory: ctx.location.directory,
          runtime: "opencode",
        })
        if (notice === undefined) return result

        const model = formatModel((await ctx.session.get({ sessionID: child })).model)
        const text = notice(model)
        return {
          ...result,
          content: `${text}\n\n${result.content}`,
          output: { ...result.output, output: `${text}\n\n${result.output.output}` },
          metadata: { ...result.metadata, fallback: { agent: fallback, model } },
        }
      }

      editor.add({
        name: "subagent",

        description:
          "Delegate a task to a subagent. Agents general and explore run in Antigravity CLI and wait for the answer: use general for multi-step implementation or research, and explore for read-only code or web exploration. If Antigravity is out of quota, they run as OpenCode child sessions instead and the result says so. Other agents run as OpenCode child sessions. Pass a returned sessionID only to continue a delegation from the same agent in this OpenCode session.",

        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            agent: {
              type: "string",
            },
            description: {
              type: "string",
            },
            prompt: {
              type: "string",
            },
            model: {
              type: "string",
              description:
                "Only when the user asks for a particular model. Written as providerID/modelID or providerID/modelID#variant. Antigravity always runs its own model for general and explore, so for those agents this applies only when they fall back to OpenCode.",
            },
            sessionID: {
              type: "string",
              minLength: 1,
            },
          },
          required: ["agent", "description", "prompt"],
        },

        options: {
          codemode: false,
        },

        output: {
          anyOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                agent: { type: "string", enum: Object.keys(ROUTES) },
                sessionID: { type: "string" },
                status: { type: "string", const: "SUCCESS" },
                response: { type: "string" },
              },
              required: ["agent", "sessionID", "status", "response"],
            },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                sessionID: { type: "string" },
                status: { type: "string", const: "running" },
                output: { type: "string" },
              },
              required: ["sessionID", "status", "output"],
            },
          ],
        },

        async execute(input, context) {
          const agent = requireString(input.agent, "agent")

          if (!Object.hasOwn(ROUTES, agent)) {
            if (!native) throw new Error(`Unsupported subagent: ${agent}`)
            return native.execute(input, context)
          }

          const prompt = requireString(input.prompt, "prompt")
          const sessionID = input.sessionID === undefined
            ? undefined
            : requireString(input.sessionID, "sessionID")

          await ctx.permission.assert({
            action: "subagent",
            resources: [agent],
            save: [agent],
            sessionID: context.sessionID,
            agent: context.agent,
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })

          const directory = ctx.location.directory
          if (sessionID !== undefined) {
            const owner = await ctx.storage.get(`conversation:${sessionID}`)
            if (owner?.agent !== agent || owner?.sessionID !== context.sessionID || owner?.directory !== directory) {
              throw new Error("sessionID does not belong to this agent and OpenCode session")
            }
            if (owner.runtime === "opencode") return fallBack(agent, input, context)
          }

          let conversationID
          let response
          try {
            ({ conversationID, response } = await runAntigravity(agent, prompt, sessionID, directory, context.signal))
          } catch (error) {
            if (context.signal.aborted || !native) throw error
            const bucket = await quotaExhaustion(agent, directory, context.signal)
            if (!bucket) throw error
            const exhausted = `its ${ROUTES[agent].quota} quota (${bucket.name}) is exhausted until ${bucket.reset_time}`
            if (sessionID !== undefined) {
              throw new Error(
                `Antigravity ${agent} cannot continue conversation ${sessionID}: ${exhausted}. ` +
                  "Its history stays in Antigravity. Omit sessionID to run the task as an OpenCode subagent."
              )
            }
            return fallBack(agent, input, context, (model) => [
              `Antigravity ${agent} was not used: ${exhausted}.`,
              `This task runs as an OpenCode ${agent} subagent on ${model} instead.`,
              ...(agent === "general" ? ["Antigravity may have changed files before it stopped."] : []),
              "Tell the user that Antigravity was out of quota and this task ran in OpenCode.",
            ].join(" "))
          }

          if (sessionID === undefined) {
            await ctx.storage.set(`conversation:${conversationID}`, {
              agent,
              sessionID: context.sessionID,
              directory,
            })
          }

          const pinned = input.model === undefined
            ? ""
            : `Ran on ${ROUTES[agent].model}. The requested model ${input.model} applies only when Antigravity is out of quota.\n`

          return {
            content:
              `Antigravity ${agent} completed.\n` +
              `sessionID: ${conversationID}\n` +
              pinned +
              `\n${response}`,

            output: {
              agent,
              sessionID: conversationID,
              status: "SUCCESS",
              response,
            },
          }
        },
      })
    })
  },
}
