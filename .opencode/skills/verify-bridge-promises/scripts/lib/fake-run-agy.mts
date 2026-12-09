import type * as RunAgy from "../../../../plugins/antigravity-subagents/run-agy.mts";

const real: typeof RunAgy = await import(new URL(import.meta.url).searchParams.get("real")!);

export const { AGENTS, MODELS, agyCall, exhaustedBucket, isAgent } = real;

export const agy: { run: typeof RunAgy.runAgy; secrets: typeof RunAgy.secretFiles } = {
  run: () => {
    throw new Error("no scripted agy for this case");
  },
  secrets: async () => [],
};

export const runAgy: typeof RunAgy.runAgy = (...args) => agy.run(...args);
export const secretFiles: typeof RunAgy.secretFiles = (...args) => agy.secrets(...args);
