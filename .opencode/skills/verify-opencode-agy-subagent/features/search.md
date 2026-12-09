# Search the workspace

Both agents can locate literal text in visible workspace files via `search_workspace`.

## Sub-features

- `search-path` finds a seeded file whose path was not given.
- `search-literal` treats `--version` as text.
- `search-filter` excludes ignored, hidden, and symlinked files.
- `search-empty` returns no matches for absent text.

## How to get to it (user POV)

- Ask either OpenCode subagent to find a symbol or exact text in the project.
- Ask either Antigravity profile to use `search_workspace`.

## Driving it with verify.mts

Preconditions: Doctor passed and ripgrep is on `PATH`. The fixture seeds one visible match and adds hidden, ignored, and symlinked decoys.

- **Find the file.** Run `"$verify" search`. Check the OpenCode `subagent` results for `fixtures/unknown-path/needle.txt`. The direct Antigravity streams must record `call_mcp_tool` with tool name `search_workspace`.
- **Check the boundaries.** Inspect `mcp-search-boundary.json` for the literal `--version`, the sole visible match, and an empty match array. Confirm `search-status.json` is clean.

## Gotchas

- A path guessed by the model does not prove MCP tool use. Check the live tool event as well as the answer.
- The search tool uses literal text and bounds time and output. A truncated result is not an exhaustive list.
