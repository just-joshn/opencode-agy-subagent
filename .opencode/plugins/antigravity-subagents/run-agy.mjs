import { execFile, execFileSync, spawn } from "node:child_process"

const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const WINDOWS = process.platform === "win32"

function kill(pid) {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    if (error.code !== "ESRCH") throw error
  }
}

function stopPosixTree(pid) {
  try {
    // agy runs terminal commands in their own process groups.
    const processes = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      timeout: 2000,
    })
    const children = new Map()
    for (const line of processes.trim().split("\n")) {
      const [id, parent, group] = line.trim().split(/\s+/).map(Number)
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push({ id, group })
    }

    const descendants = []
    for (const child of children.get(pid) ?? []) descendants.push(child)
    for (const { id } of descendants) descendants.push(...(children.get(id) ?? []))
    for (const { id, group } of descendants.reverse()) {
      if (group !== pid) kill(id === group ? -group : id)
    }
  } finally {
    kill(-pid)
  }
}

async function stopProcess(child) {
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

  stopPosixTree(child.pid)
}

export function runAgy(args, directory, signal) {
  signal.throwIfAborted()

  return new Promise((resolve, reject) => {
    const child = spawn("agy", args, {
      cwd: directory,
      detached: !WINDOWS,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    })
    const stdout = []
    const stderr = []
    let failure
    let cleanup

    function stop(error) {
      if (failure) return
      failure = error
      if (child.pid) cleanup = stopProcess(child).catch((cleanupError) => {
        failure = new Error(`${error.message}; cleanup failed: ${cleanupError.message}`, { cause: cleanupError })
      })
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
    collect(child.stderr, stderr, "stderr")
    child.once("error", (error) => {
      failure ??= error
    })
    child.once("close", async (code, exitSignal) => {
      signal.removeEventListener("abort", abort)
      await cleanup
      const output = {
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      }

      if (failure) return reject(failure)
      if (code !== 0) {
        return reject(Object.assign(new Error(`agy exited with ${exitSignal ?? code}`), output))
      }
      resolve(output)
    })
  })
}
