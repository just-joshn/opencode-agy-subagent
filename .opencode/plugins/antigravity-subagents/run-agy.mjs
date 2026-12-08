import { execFile, execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { StringDecoder } from "node:string_decoder"

const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const WINDOWS = process.platform === "win32"
const RUN_OWNER = "OPENCODE_AGY_RUN"

const GEMINI = "Gemini Models"
const CLAUDE = "Claude and GPT models"

// The models Antigravity CLI 1.5.26 offers, by the family ID `--model` accepts. Each effort is a variant.
export const MODELS = {
  "gemini-4-neon": { name: "Gemini 4 Neon", efforts: ["low", "medium", "high", "xhigh"], quota: GEMINI },
  "gemini-4-carbon": { name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], quota: GEMINI },
  "gemini-4-hydrogen": { name: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], quota: GEMINI },
  "gemini-pro-orchestrator-neon": { name: "Orchestrator (Neon)", efforts: [], quota: GEMINI },
  "gemini-pro-orchestrator": { name: "Orchestrator (Carbon)", efforts: [], quota: GEMINI },
  "gemini-pro-orchestrator-argon": { name: "Orchestrator (Argon)", efforts: [], quota: GEMINI },
  "claude-opus-5-5": { name: "Claude Opus 5.5", efforts: ["low", "medium", "high"], quota: CLAUDE },
  "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], quota: CLAUDE },
}

// The OpenCode agents that run in Antigravity, each with its profile's default model.
export const AGENTS = {
  general: { model: "gemini-4-neon", effort: "medium" },
  explore: { model: "gemini-4-hydrogen", effort: "medium" },
}

// Session-only settings that override the user's saved Antigravity permission preset.
const SETTINGS = JSON.stringify({
  toolPermission: "proceed-in-sandbox",
  allowNonWorkspaceAccess: false,
  permissions: { allow: ["mcp(local-search_search/search_workspace)"] },
})

export function agyArgs(agent, { prompt, conversation, model = AGENTS[agent].model, effort = AGENTS[agent].effort }) {
  return [
    "--agent", `opencode-${agent}`,
    "--model", model,
    ...(effort === undefined ? [] : ["--effort", effort]),
    "--output-format", "stream-json",
    "--print-timeout", "15m",
    "--sandbox",
    "--disable-slash-commands",
    // The default auto mode reads outside the workspace without asking.
    "--mode=accept-edits",
    "--settings", SETTINGS,
    ...(conversation === undefined ? [] : ["--conversation", conversation]),
    `--print=Delegated task:\n${prompt}`,
  ]
}

/** The exhausted bucket of a quota group from `agy usage --json`, or undefined when it has quota or cannot be read. */
export function exhaustedBucket(stdout, group) {
  let buckets
  try {
    buckets = JSON.parse(stdout).command.data.groups.find(({ name }) => name === group).buckets
  } catch {
    return undefined
  }
  return buckets.find(({ remaining_fraction: remaining }) => typeof remaining === "number" && remaining <= 0)
}

function kill(pid) {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if (error.code !== "ESRCH") throw error
  }
}

function findOrphans(candidates, owner) {
  if (candidates.length === 0) return []
  // Keep process environments in the pipe. Only matching PIDs reach OpenCode.
  const output = execFileSync("/bin/sh", ["-c", `
    ps eww -p "$1" -o pid=,command= |
      awk -v owner="$2" '{ for (i = 2; i <= NF; i++) if ($i == owner) { print $1; break } }'
  `, "agy-cleanup", candidates.join(","), `${RUN_OWNER}=${owner}`], {
    encoding: "utf8",
    timeout: 2000,
  })
  return output.trim().split(/\s+/).filter(Boolean).map(Number)
}

function stopPosixTree(pid, owner, started) {
  try {
    const processes = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,uid=,etime="], {
      encoding: "utf8",
      timeout: 2000,
    })
    const uid = process.getuid()
    const maxAge = Math.ceil((performance.now() - started) / 1000)
    const children = new Map()
    const groups = new Map()
    const candidates = []
    for (const line of processes.trim().split("\n")) {
      const fields = line.trim().split(/\s+/)
      const [id, parent, group, user] = fields.map(Number)
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(id)
      groups.set(id, group)
      if (user !== uid || group === pid || id === process.pid) continue
      const age = fields[4].split(/[:-]/).reverse().reduce(
        (seconds, part, index) => seconds + Number(part) * [1, 60, 3600, 86400][index], 0,
      )
      if (age <= maxAge) candidates.push(id)
    }

    // An exited leader is no longer the parent of its terminal workers.
    const owned = new Set([pid, ...findOrphans(candidates, owner)])
    for (const id of owned) {
      for (const child of children.get(id) ?? []) owned.add(child)
    }
    for (const id of [...owned].reverse()) {
      const group = groups.get(id)
      if (id !== pid && group !== pid) kill(id === group ? -group : id)
    }
  } finally {
    kill(-pid)
  }
}

async function stopProcess(child, owner, started) {
  if (WINDOWS) {
    await new Promise((resolve, reject) => {
      execFile("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], { timeout: 5000 }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) {
          child.kill()
          reject(error)
        } else {
          resolve()
        }
      })
    })
    return
  }

  stopPosixTree(child.pid, owner, started)
}

/** Runs agy to completion. `onLine` receives each complete stdout line as it arrives. */
export function runAgy(args, directory, signal, onLine) {
  signal.throwIfAborted()

  return new Promise((resolve, reject) => {
    const owner = randomUUID()
    const started = performance.now()
    const child = spawn("agy", args, {
      cwd: directory,
      detached: !WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", [RUN_OWNER]: owner },
    })
    const stdout = []
    const stderr = []
    let failure
    let cleanup
    let cleanupError

    function startCleanup() {
      if (!child.pid || cleanup) return
      cleanup = stopProcess(child, owner, started).catch((error) => { cleanupError = error })
    }

    function stop(error) {
      if (failure) return
      failure = error
      startCleanup()
    }

    function collect(stream, chunks, name) {
      let bytes = 0
      stream.on("data", (chunk) => {
        if (failure) return
        bytes += chunk.length
        if (bytes > MAX_BUFFER_BYTES) {
          stop(new Error(`${name} exceeded ${MAX_BUFFER_BYTES} bytes`))
          return
        }
        chunks.push(chunk)
      })
    }

    const abort = () => stop(new Error("The operation was aborted"))
    signal.addEventListener("abort", abort, { once: true })
    collect(child.stdout, stdout, "stdout")
    if (onLine) {
      const decoder = new StringDecoder("utf8")
      let pending = ""
      child.stdout.on("data", (chunk) => {
        if (failure) return
        const lines = (pending + decoder.write(chunk)).split("\n")
        pending = lines.pop()
        for (const line of lines) onLine(line)
      })
    }
    collect(child.stderr, stderr, "stderr")
    child.once("error", (error) => {
      failure ??= error
    })
    child.once("exit", (code) => {
      if (code !== 0) startCleanup()
    })
    child.once("close", async (code, exitSignal) => {
      signal.removeEventListener("abort", abort)
      await cleanup
      const output = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }

      const error = failure ?? (code !== 0
        ? Object.assign(new Error(`agy exited with ${exitSignal ?? code}`), output)
        : undefined)
      if (cleanupError) {
        return reject(new Error(`${error.message}; cleanup failed: ${cleanupError.message}`, { cause: cleanupError }))
      }
      if (error) return reject(error)
      resolve(output)
    })
  })
}
