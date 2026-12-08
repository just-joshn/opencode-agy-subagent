# opencode-agy-subagent

Run OpenCode's `general` and `explore` delegations through Antigravity CLI. OpenCode waits for each delegation and returns both the answer and an Antigravity conversation ID. Pass that ID as `sessionID` to continue the conversation.

## Use in a project

1. Put OpenCode `2.4.5` and Antigravity CLI `1.5.25` on your `PATH`. Sign in to Antigravity with `agy` before running the bridge.
2. Copy `.agents/agents/opencode-general/`, `.agents/agents/opencode-explore/`, and `.opencode/plugins/antigravity-subagents/` into the same paths in your project. Merge this repository's `opencode.jsonc` entries into your project config.
3. Run `opencode plugin list` to confirm the bridge loaded. Run `agy -p /agents` to confirm both Antigravity profiles are available.

General can edit workspace files. Explore exposes read and search tools only. The bridge accepts only `general` and `explore`, and the project config disables both native OpenCode agents.
