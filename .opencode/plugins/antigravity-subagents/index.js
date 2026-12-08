import { execFile } from "node:child_process"

const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const PRINT_TIMEOUT = "15m"

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout
        error.stderr = stderr
        reject(error)
        return
      }

      resolve({ stdout, stderr })
    })
  })
}

function requireString(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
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
          "Delegate a task to the Antigravity CLI replacement for OpenCode general or explore. Use general for multi-step implementation or research. Use explore for read-only code or web exploration. Pass sessionID only to continue a previous Antigravity conversation.",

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

          if (agent !== "general" && agent !== "explore") {
            throw new Error(`Unsupported subagent: ${agent}`)
          }

          const antigravityAgent =
            agent === "general"
              ? "opencode-general"
              : "opencode-explore"

          const args = [
            "--agent",
            antigravityAgent,
            "--output-format",
            "json",
            "--print-timeout",
            PRINT_TIMEOUT,
            "--sandbox",
          ]

          if (agent === "general") {
            args.push("--mode=accept-edits")
          }

          if (
            typeof input.sessionID === "string" &&
            input.sessionID.trim().length > 0
          ) {
            args.push("--conversation", input.sessionID.trim())
          }

          args.push("-p", prompt)

          let processResult

          try {
            processResult = await execFileAsync("agy", args, {
              cwd: ctx.location.directory,
              encoding: "utf8",
              maxBuffer: MAX_BUFFER_BYTES,
              signal: context.signal,
              env: {
                ...process.env,
                AGY_CLI_DISABLE_AUTO_UPDATE: "true",
              },
            })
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
