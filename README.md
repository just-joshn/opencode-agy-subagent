# opencode-agy-subagent

Run OpenCode's `general` and `explore` delegations through Antigravity CLI. OpenCode waits for each delegation and returns the answer and an Antigravity conversation ID. Pass that ID as `sessionID` with the same agent in the same OpenCode session. For IDs issued before the bridge recorded conversation ownership, start a new delegation.

## Use in a project

1. Put OpenCode `2.4.5`, Antigravity CLI `1.5.25`, Node.js, and ripgrep (`rg`) on your `PATH`. Sign in to Antigravity with `agy`.
2. Copy `.agents/agents/opencode-general/`, `.agents/agents/opencode-explore/`, `.agents/plugins/local-search/`, and `.opencode/plugins/antigravity-subagents/` into the same paths in your project. Merge the entries in [`opencode.jsonc`](opencode.jsonc) into your project config.
3. From your project, run `opencode debug agents` to initialize the project on the OpenCode service. Verify that `general` and `explore` are absent. Then run `opencode plugin list` and look for `antigravity-subagents`.
4. Run `agy -p /agents` and look for `opencode-general` and `opencode-explore`.

General can edit workspace files. Explore has no file-editing or shell tools. Both can search visible workspace files with `search_workspace`, which respects ripgrep ignore rules. OpenCode's `subagent` permission controls whether the caller can launch each agent. The project config disables both native agents.
