const real = await import(new URL(import.meta.url).searchParams.get("real"))

export const { AGENTS, MODELS, agyCall, exhaustedBucket, isAgent } = real

export const agy = {
  run: () => { throw new Error("no scripted agy for this case") },
  secrets: async () => [],
}

export const runAgy = (...args) => agy.run(...args)
export const secretFiles = (...args) => agy.secrets(...args)
