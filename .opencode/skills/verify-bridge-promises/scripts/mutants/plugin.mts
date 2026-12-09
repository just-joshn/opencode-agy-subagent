import type { Mutant } from "../mutate.mts"

const INDEX = ".opencode/plugins/antigravity-subagents/index.ts"
const MODEL = ".opencode/plugins/antigravity-subagents/language-model.mts"
const RUN = ".opencode/plugins/antigravity-subagents/run-agy.mts"
const SEARCH = ".agents/plugins/local-search/search-mcp.mts"

export default [
  { promise: "hooks", file: INDEX, find: "session.parentID === undefined ? \"\" : (session.agent ?? \"\")", replace: "(session.agent ?? \"\")", why: "Lets a main session on General run in Antigravity." },
  { promise: "hooks", file: RUN, find: "typeof agent === \"string\" && Object.hasOwn(AGENTS, agent)", replace: "typeof agent === \"string\" && agent in AGENTS", why: "Lets an agent named after an Object property through the guard." },
  { promise: "hooks", file: INDEX, find: "event.decision = { retry: false }", replace: "event.decision = { retry: true }", why: "Retries a failed Antigravity turn, repeating its edits." },
  { promise: "hooks", file: INDEX, find: "event.decision = { retry: false }\n    }, { providerID })", replace: "event.decision = { retry: false }\n    })", why: "Stops other providers' turns from retrying." },
  { promise: "hooks", file: INDEX, find: " && part.id.startsWith(TOOL_PREFIX)", replace: "", why: "Rewrites other providers' own server-side tool rows as text." },
  { promise: "hooks", file: INDEX, find: ".slice(0, 60)", replace: ".slice(0, 80)", why: "Writes titles longer than 60 characters." },
  { promise: "hooks", file: INDEX, find: "info.model = { providerID, id: Model.ID.make(model), variant: Model.VariantID.make(effort) }", replace: "info.model = { providerID, id: Model.ID.make(model) }", why: "Drops the default effort from General and Explore." },
  { promise: "routing", file: INDEX, find: "const requested = input.model?.startsWith(`${PROVIDER}/`) ? undefined : input.model", replace: "const requested = input.model", why: "Falls back onto the exhausted Antigravity provider when the caller asked for an Antigravity model." },
  { promise: "routing", file: INDEX, find: "if (child !== undefined && child.model?.providerID !== PROVIDER) return", replace: "if (false) return", why: "Moves a child that already runs in OpenCode." },
  { promise: "routing", file: INDEX, find: "variant && variant !== \"default\"", replace: "variant", why: "Names the fallback model with a #default variant." },
  { promise: "routing", file: INDEX, find: "event.input = rest", replace: "event.input = input", why: "Lets a requested model override the configured one." },
  { promise: "quota", file: INDEX, find: "const HEALTHY_FOR_MS = 60_000", replace: "const HEALTHY_FOR_MS = 600_000", why: "Reuses a healthy reading for ten minutes." },
  { promise: "quota", file: INDEX, find: "if (known?.bucket && Date.parse(known.bucket.reset_time) > Date.now()) return known.bucket", replace: "if (known?.bucket) return known.bucket", why: "Keeps an exhausted reading after its reset time." },
  { promise: "quota", file: INDEX, find: "if (group !== undefined) quota.delete(group)", replace: "void group", why: "Keeps the reading after a turn fails on quota." },
  { promise: "quota", file: RUN, find: "remaining <= 0)", replace: "remaining < 0)", why: "Treats a bucket at 0% as having quota left." },
  { promise: "stream", file: MODEL, find: "  if (denied) {", replace: "  if (false) {", why: "Reports a denied turn as a success." },
  { promise: "stream", file: MODEL, find: ".then(() => Promise.all(pending))", replace: ".then(() => {})", why: "Ends the stream before the new conversation is saved." },
  { promise: "stream", file: MODEL, find: "if (event.event === \"init\" && primary && conversation === undefined", replace: "if (event.event === \"init\" && conversation === undefined", why: "Lets a title turn replace the saved conversation." },
  { promise: "stream", file: MODEL, find: "if (resumed || turns.filter(({ role }) => role !== \"system\").length === 1)", replace: "if (true)", why: "Drops earlier turns from a fresh conversation." },
  { promise: "stream", file: MODEL, find: "isError: step.state !== \"DONE\",", replace: "isError: false,", why: "Shows failed Antigravity tool steps as successful." },
  { promise: "stream", file: MODEL, find: "if (!signal.aborted) fail(", replace: "fail(", why: "Reports an interruption as a failure." },
  { promise: "stream", file: MODEL, find: "if (!succeeded) return fail(\"agy exited without a result\")", replace: "if (!succeeded) return void controller.enqueue({ type: \"finish\", finishReason: { unified: \"stop\" }, usage: usage() })", why: "Finishes a turn that printed no result." },
  { promise: "agy-call", file: RUN, find: "      \"--sandbox\",\n", replace: "", why: "Runs agy without its terminal sandbox." },
  { promise: "agy-call", file: RUN, find: "allowNonWorkspaceAccess: false,", replace: "allowNonWorkspaceAccess: true,", why: "Lets file tools leave the workspace." },
  { promise: "agy-call", file: RUN, find: "\"--mode=accept-edits\",", replace: "\"--mode=auto\",", why: "Uses the mode that reads outside the workspace without asking." },
  { promise: "agy-call", file: RUN, find: "...(conversation === undefined ? [] : [\"--conversation\", conversation]),", replace: "...(conversation === undefined ? [] : [\"--conversation\", conversation]), ...(prompt ? [prompt] : []),", why: "Passes the prompt as an argument, where agy can read it as a flag." },
  { promise: "secret-files", file: RUN, find: "\"--hidden\", ", replace: "", why: "Skips every .env file, since they are dotfiles." },
  { promise: "secret-files", file: RUN, find: "\"--glob\", \"!.env.example\", ", replace: "", why: "Denies .env.example too." },
  { promise: "secret-files", file: RUN, find: "    if ((error as { code?: unknown }).code === 1) return []\n", replace: "    return []\n", why: "Skips an unreadable directory and starts the turn anyway." },
  { promise: "search", file: SEARCH, find: "\"--no-follow\"", replace: "\"--follow\"", why: "Follows symlinks, including ones that leave the workspace." },
  { promise: "search", file: SEARCH, find: "const maxQueryLength = 256", replace: "const maxQueryLength = 257", why: "Accepts a 257-character query." },
  { promise: "search", file: SEARCH, find: "/[\\0\\r\\n]/.test(query)", replace: "/[\\0\\n]/.test(query)", why: "Accepts a query with a carriage return." },
  { promise: "search", file: SEARCH, find: "lines.slice(0, maxMatches)", replace: "lines", why: "Returns more than 100 matches." },
  { promise: "search", file: SEARCH, find: "truncated: truncated || lines.length > maxMatches", replace: "truncated", why: "Hides that matches were cut at 100." },
] satisfies Mutant[]
