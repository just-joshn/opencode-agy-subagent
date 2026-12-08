# Continue a conversation

The caller can pass a returned Antigravity `sessionID` to the same agent in the same OpenCode session and workspace.

## Sub-features

- `continue-general` and `continue-explore` keep the same conversation and recall the original answer.
- `continue-restart` preserves ownership records across server restart.
- `continue-parallel` independent concurrent calls return distinct IDs and the right replies.
- `continue-reject` invalid or out-of-scope IDs fail without launching a fresh conversation.

## How to get to it (user POV)

- Ask a subagent for an initial answer, then give OpenCode the same agent and ID in a follow-up.
- At the CLI, continue the OpenCode parent with `opencode run --session`. The tool call still needs the separate Antigravity ID.

## Driving it with verify.py

Preconditions: Doctor passed. Both OpenCode parent sessions and Antigravity IDs must be created during this run.

- **Resume both roles.** Run `"$verify" conversations`. The `*-first.json` and `*-resumed.json` tool events must use the same parent and returned Antigravity ID for each role. The follow-up prompt does not include the previous answer token. Confirm the answer recalls it.
- **Check concurrency.** Inspect `parallel-general.json` and `parallel-explore.json` for distinct IDs and the correct replies. The helper submits the requests concurrently. Compare tool timestamps before claiming the delegated executions overlapped.
- **Reject continuation mismatches.** Run `"$verify" safeguards` and inspect `bridge-boundaries.json`. Blank, unknown, cross-role, cross-session, and cross-workspace IDs must fail before the fixture subprocess launches.

## Gotchas

- IDs issued before the bridge recorded ownership cannot be resumed.
- A live model may decline to submit an invalid call. Its refusal is not runtime evidence of the bridge's rejection.
