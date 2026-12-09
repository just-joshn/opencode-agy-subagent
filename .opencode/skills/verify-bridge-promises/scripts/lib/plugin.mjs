import { realpathSync } from "node:fs"
import { registerHooks } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const fake = new URL("./fake-run-agy.mjs", import.meta.url).href
const fakeFor = (real) => `${fake}?real=${encodeURIComponent(real)}`

let pluginURL
const redirected = new Set()

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./run-agy.mjs" && pluginURL && context.parentURL?.startsWith(pluginURL)) {
      redirected.add(context.parentURL.slice(pluginURL.length))
      return { url: fakeFor(new URL(specifier, context.parentURL).href), shortCircuit: true }
    }
    return next(specifier, context)
  },
})

export async function load(code) {
  pluginURL = pathToFileURL(join(realpathSync(code), ".opencode/plugins/antigravity-subagents") + "/").href
  const { default: bridge } = await import(`${pluginURL}index.js`)
  const model = await import(`${pluginURL}language-model.mjs`)
  if (!redirected.has("index.js") || !redirected.has("language-model.mjs")) {
    throw new Error(`The scripted agy was not installed for ${pluginURL}; refusing to run checks that could start the real agy.`)
  }
  const { agy } = await import(fakeFor(`${pluginURL}run-agy.mjs`))
  const real = await import(`${pluginURL}run-agy.mjs`)
  return { bridge, model, agy, real }
}

export async function setup(bridge, { directory = "/workspace", agents = {}, sessions = new Map(), defaultModel, storage } = {}) {
  const hooks = {}
  const transforms = {}
  // OpenCode runs a hook registered with { providerID } only for that provider's models.
  const hook = (scope) => async (name, fn, options) => {
    hooks[`${scope}.${name}`] = options?.providerID === undefined ? fn
      : async (event) => { if (event.model?.providerID === options.providerID) await fn(event) }
  }
  const memory = new Map()
  await bridge.setup({
    location: { directory },
    storage: storage ?? { get: async (key) => memory.get(key), set: async (key, value) => { memory.set(key, value) } },
    provider: { transform: async (fn) => { transforms.provider = fn } },
    aisdk: { hook: hook("aisdk") },
    session: {
      hook: hook("session"),
      get: async ({ sessionID }) => {
        if (!sessions.has(sessionID)) throw new Error(`Session not found: ${sessionID}`)
        return sessions.get(sessionID)
      },
    },
    agent: { transform: async (fn) => { transforms.agent = fn }, get: async ({ agentID }) => ({ data: agents[agentID] }) },
    model: { default: async () => ({ data: defaultModel }) },
    skill: { list: async () => ({ data: [] }) },
    tool: { hook: hook("tool") },
  })
  return { hooks, transforms }
}

export function* product(axes) {
  const keys = Object.keys(axes)
  const walk = function* (index, partial) {
    if (index === keys.length) return yield { ...partial }
    for (const value of axes[keys[index]]) yield* walk(index + 1, { ...partial, [keys[index]]: value })
  }
  yield* walk(0, {})
}

export function failures() {
  const list = []
  const kinds = new Map()
  let total = 0
  return {
    list,
    add(failure, kind = "") {
      total++
      const seen = kinds.get(kind) ?? 0
      kinds.set(kind, seen + 1)
      if (seen < 2 && list.length < 30) list.push(kind ? { kind, ...failure } : failure)
    },
    get total() { return total },
    get kinds() { return Object.fromEntries(kinds) },
  }
}
