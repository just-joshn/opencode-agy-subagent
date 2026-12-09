import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const WINDOWS = process.platform === "win32";
const RUN_OWNER = "OPENCODE_AGY_RUN";
const exec = promisify(execFile);

const GEMINI = "Gemini Models";
const CLAUDE = "Claude and GPT models";

export type Effort = "low" | "medium" | "high" | "xhigh";
export type QuotaGroup = typeof GEMINI | typeof CLAUDE;

export interface ModelInfo {
  readonly name: string;
  readonly efforts: readonly Effort[];
  readonly quota: QuotaGroup;
}

// The models Antigravity CLI 1.5.26 offers, by the family ID `--model` accepts. Each effort is a variant.
export const MODELS: Readonly<Record<string, ModelInfo>> = {
  "gemini-4-neon": {
    name: "Gemini 4 Neon",
    efforts: ["low", "medium", "high", "xhigh"],
    quota: GEMINI,
  },
  "gemini-4-carbon": { name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], quota: GEMINI },
  "gemini-4-hydrogen": {
    name: "Gemini 4 Hydrogen",
    efforts: ["low", "medium", "high", "xhigh"],
    quota: GEMINI,
  },
  "gemini-pro-orchestrator-neon": { name: "Orchestrator (Neon)", efforts: [], quota: GEMINI },
  "gemini-pro-orchestrator": { name: "Orchestrator (Carbon)", efforts: [], quota: GEMINI },
  "gemini-pro-orchestrator-argon": { name: "Orchestrator (Argon)", efforts: [], quota: GEMINI },
  "claude-opus-5-5": { name: "Claude Opus 5.5", efforts: ["low", "medium", "high"], quota: CLAUDE },
  "claude-sonnet-5-5": {
    name: "Claude Sonnet 5.5",
    efforts: ["low", "medium", "high"],
    quota: CLAUDE,
  },
};

export type AgentID = "general" | "explore";

// The OpenCode agents that run in Antigravity, each with its profile's default model.
export const AGENTS: Readonly<
  Record<AgentID, { readonly model: string; readonly effort: Effort }>
> = {
  general: { model: "gemini-4-neon", effort: "medium" },
  explore: { model: "gemini-4-hydrogen", effort: "medium" },
};

export const isAgent = (agent: unknown): agent is AgentID =>
  typeof agent === "string" && Object.hasOwn(AGENTS, agent);

export interface QuotaBucket {
  readonly name: string;
  readonly remaining_fraction?: number;
  readonly reset_time: string;
}

export interface AgyCallOptions {
  readonly prompt: string;
  readonly conversation?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly secrets?: readonly string[];
  readonly readable?: readonly string[];
}

export interface AgyOutput {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunAgyOptions {
  readonly onLine?: (line: string) => void;
  readonly input?: string;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

/**
 * The workspace's `.env` files, relative to it. Antigravity applies an exact-path deny rule to terminal commands too,
 * but ignores patterns, so each file is listed. `.env.example` stays readable.
 */
export async function secretFiles(directory: string): Promise<string[]> {
  try {
    const { stdout } = await exec(
      "rg",
      [
        "--files",
        "--hidden",
        "--no-ignore",
        "--no-config",
        "--no-messages",
        "--glob",
        ".env",
        "--glob",
        ".env.*",
        "--glob",
        "!.env.example",
        "--glob",
        "!node_modules",
        "--glob",
        "!.git",
      ],
      { cwd: directory, timeout: 10_000, maxBuffer: MAX_BUFFER_BYTES },
    );
    return stdout.split("\n").filter(Boolean);
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return [];
    throw new Error(
      `Could not list the workspace's .env files with ripgrep: ${(error as Error).message}`,
    );
  }
}

/**
 * The agy arguments and standard input for one turn. The prompt goes to standard input, which has no size limit.
 * An explicit model runs at the given effort only; the defaults apply when neither is given.
 */
export function agyCall(
  agent: AgentID,
  { prompt, conversation, model, effort, secrets = [], readable = [] }: AgyCallOptions,
): { args: string[]; input: string } {
  const selected: { model: string; effort?: string | undefined } =
    model === undefined ? AGENTS[agent] : { model, effort };
  // Session-only settings that override the user's saved Antigravity permission preset.
  const settings = {
    toolPermission: "proceed-in-sandbox",
    allowNonWorkspaceAccess: false,
    permissions: {
      allow: [
        "mcp(local-search_search/search_workspace)",
        ...readable.map((directory) => `read_file(${directory})`),
      ],
      deny: secrets.map((file) => `read_file(${file})`),
    },
  };
  return {
    args: [
      "--agent",
      `opencode-${agent}`,
      "--model",
      selected.model,
      ...(selected.effort === undefined ? [] : ["--effort", selected.effort]),
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--print-timeout",
      "15m",
      "--sandbox",
      "--disable-slash-commands",
      // The default auto mode reads outside the workspace without asking.
      "--mode=accept-edits",
      "--settings",
      JSON.stringify(settings),
      ...(conversation === undefined ? [] : ["--conversation", conversation]),
    ],
    input:
      JSON.stringify({
        event: "user",
        message: { role: "user", content: `Delegated task:\n${prompt}` },
      }) + "\n",
  };
}

/** The exhausted bucket of a quota group from `agy usage --json`, or undefined when it has quota or cannot be read. */
export function exhaustedBucket(stdout: string, group: string): QuotaBucket | undefined {
  let buckets: QuotaBucket[];
  try {
    buckets = JSON.parse(stdout).command.data.groups.find(
      ({ name }: { name: string }) => name === group,
    ).buckets;
  } catch {
    return undefined;
  }
  return buckets.find(
    ({ remaining_fraction: remaining }) => typeof remaining === "number" && remaining <= 0,
  );
}

function kill(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (errorCode(error) !== "ESRCH") throw error;
  }
}

function findOrphans(candidates: number[], owner: string): number[] {
  if (candidates.length === 0) return [];
  // Keep process environments in the pipe. Only matching PIDs reach OpenCode.
  const output = execFileSync(
    "/bin/sh",
    [
      "-c",
      `
    ps eww -p "$1" -o pid=,command= |
      awk -v owner="$2" '{ for (i = 2; i <= NF; i++) if ($i == owner) { print $1; break } }'
  `,
      "agy-cleanup",
      candidates.join(","),
      `${RUN_OWNER}=${owner}`,
    ],
    {
      encoding: "utf8",
      timeout: 2000,
    },
  );
  return output.trim().split(/\s+/).filter(Boolean).map(Number);
}

function stopPosixTree(pid: number, owner: string, started: number) {
  try {
    const processes = execFileSync("ps", ["-axo", "pid=,ppid=,pgid=,uid=,etime="], {
      encoding: "utf8",
      timeout: 2000,
    });
    const uid = process.getuid?.();
    const maxAge = Math.ceil((performance.now() - started) / 1000);
    const children = new Map<number, number[]>();
    const groups = new Map<number, number>();
    const candidates: number[] = [];
    for (const line of processes.trim().split("\n")) {
      const fields = line.trim().split(/\s+/);
      const [id = 0, parent = 0, group = 0, user] = fields.map(Number);
      const siblings = children.get(parent) ?? [];
      children.set(parent, [...siblings, id]);
      groups.set(id, group);
      if (user !== uid || group === pid || id === process.pid) continue;
      const age = (fields[4] ?? "")
        .split(/[:-]/)
        .reverse()
        .reduce(
          (seconds, part, index) => seconds + Number(part) * ([1, 60, 3600, 86400][index] ?? 0),
          0,
        );
      if (age <= maxAge) candidates.push(id);
    }

    // An exited leader is no longer the parent of its terminal workers.
    const owned = new Set([pid, ...findOrphans(candidates, owner)]);
    for (const id of owned) {
      for (const child of children.get(id) ?? []) owned.add(child);
    }
    for (const id of [...owned].reverse()) {
      const group = groups.get(id);
      if (id !== pid && group !== pid) kill(id === group ? -group : id);
    }
  } finally {
    kill(-pid);
  }
}

async function stopProcess(child: ChildProcess, pid: number, owner: string, started: number) {
  if (WINDOWS) {
    await new Promise<void>((resolve, reject) => {
      execFile("taskkill.exe", ["/pid", String(pid), "/t", "/f"], { timeout: 5000 }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) {
          child.kill();
          reject(error);
        } else {
          resolve();
        }
      });
    });
    return;
  }

  stopPosixTree(pid, owner, started);
}

/**
 * Runs agy to completion with `input` on standard input. With `onLine`, each complete stdout line goes there as it
 * arrives instead of being collected, so a long turn has no total output limit.
 */
export function runAgy(
  args: string[],
  directory: string,
  signal: AbortSignal,
  { onLine, input }: RunAgyOptions = {},
): Promise<AgyOutput> {
  signal.throwIfAborted();

  return new Promise<AgyOutput>((resolve, reject) => {
    const owner = randomUUID();
    const started = performance.now();
    const child = spawn("agy", args, {
      cwd: directory,
      detached: !WINDOWS,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true", [RUN_OWNER]: owner },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let failure: Error | undefined;
    let cleanup: Promise<void> | undefined;
    let cleanupError: Error | undefined;

    function startCleanup() {
      const pid = child.pid;
      if (!pid || cleanup) return;
      cleanup = stopProcess(child, pid, owner, started).catch((error: Error) => {
        cleanupError = error;
      });
    }

    function stop(error: Error) {
      if (failure) return;
      failure = error;
      startCleanup();
    }

    function collect(stream: NodeJS.ReadableStream, chunks: Buffer[], name: string) {
      let bytes = 0;
      stream.on("data", (chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > MAX_BUFFER_BYTES) {
          stop(new Error(`${name} exceeded ${MAX_BUFFER_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
    }

    const abort = () => stop(new Error("The operation was aborted"));
    signal.addEventListener("abort", abort, { once: true });
    if (onLine) {
      const decoder = new StringDecoder("utf8");
      let pending = "";
      child.stdout!.on("data", (chunk: Buffer) => {
        if (failure) return;
        const lines = (pending + decoder.write(chunk)).split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > MAX_BUFFER_BYTES)
          return stop(new Error(`a stdout line exceeded ${MAX_BUFFER_BYTES} bytes`));
        for (const line of lines) onLine(line);
      });
    } else {
      collect(child.stdout!, stdout, "stdout");
    }
    if (input !== undefined) {
      // agy can exit before reading all of its input. Its exit status reports that.
      child.stdin!.on("error", () => {});
      child.stdin!.end(input);
    }
    collect(child.stderr!, stderr, "stderr");
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("exit", (code) => {
      if (code !== 0) startCleanup();
    });
    child.once("close", async (code, exitSignal) => {
      signal.removeEventListener("abort", abort);
      await cleanup;
      const output = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      };

      const error: Error | undefined =
        failure ??
        (code !== 0
          ? Object.assign(new Error(`agy exited with ${exitSignal ?? code}`), output)
          : undefined);
      if (cleanupError) {
        return reject(
          new Error(`${error?.message}; cleanup failed: ${cleanupError.message}`, {
            cause: cleanupError,
          }),
        );
      }
      if (error) return reject(error);
      resolve(output);
    });
  });
}
