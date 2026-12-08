import { runAgy } from "./run-agy.mjs"

function requireString(value, field) {
  if (typeof value !== "string" || value.trim().length === 0 || value.includes("\0")) {
    throw new Error(`Invalid ${field}`)
  }

  return value.trim()
}

export default {
  id: "antigravity-subagents",

  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "subagent",

        description:
          "Delegate a task to the Antigravity CLI replacement for OpenCode general or explore. Use general for multi-step implementation or research. Use explore for read-only code or web exploration. Pass the returned sessionID only to continue a delegation from the same agent in this OpenCode session.",

        input: {
          type: "object",
          additionalProperties: false,
          properties: {
            agent: {
              type: "string",
              enum: ["general", "explore"],
            },
            description: {
              type: "string",
            },
            prompt: {
              type: "string",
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
          type: "object",
          additionalProperties: false,
          properties: {
            agent: { type: "string", enum: ["general", "explore"] },
            sessionID: { type: "string" },
            status: { type: "string", const: "SUCCESS" },
            response: { type: "string" },
          },
          required: ["agent", "sessionID", "status", "response"],
        },

        async execute(input, context) {
          const agent = requireString(input.agent, "agent")
          const prompt = requireString(input.prompt, "prompt")
          const sessionID = input.sessionID === undefined
            ? undefined
            : requireString(input.sessionID, "sessionID")

          if (agent !== "general" && agent !== "explore") {
            throw new Error(`Unsupported subagent: ${agent}`)
          }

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
          }

          const args = [
            "--agent",
            `opencode-${agent}`,
            "--output-format",
            "json",
            "--print-timeout",
            "15m",
            "--sandbox",
            "--disable-slash-commands",
          ]

          if (agent === "general") {
            args.push("--mode=accept-edits")
          }

          if (sessionID !== undefined) {
            args.push("--conversation", sessionID)
          }

          args.push(`--print=Delegated task:\n${prompt}`)

          let processResult

          try {
            processResult = await runAgy(args, directory, context.signal)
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

          if (sessionID === undefined) {
            await ctx.storage.set(`conversation:${conversationID}`, {
              agent,
              sessionID: context.sessionID,
              directory,
            })
          }

          return {
            content:
              `Antigravity ${agent} completed.\n` +
              `sessionID: ${conversationID}\n\n` +
              response,

            output: {
              agent,
              sessionID: conversationID,
              status,
              response,
            },
          }
        },
      })
    })
  },
}
