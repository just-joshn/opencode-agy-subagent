# Continue a conversation

The caller can pass a child's `sessionID` to the same agent from the same parent. The child resumes its Antigravity conversation.

## Sub-features

- `continue-general` and `continue-explore` keep the same conversation and recall the original answer.
- `continue-restart` resumes the same Antigravity conversation after a server restart.
- `continue-parallel` independent concurrent calls get distinct child sessions and the right replies.
- `continue-switch` a child continued with the other agent keeps its history under that agent's restrictions.

## How to get to it (user POV)

- Ask a subagent for an initial answer, then give OpenCode the same agent and the child's `sessionID` in a follow-up.
- Open the child from the Subagents tab to read its transcript.

## Driving it with verify.mts

Preconditions: Doctor passed. Both parent and child sessions must be created during this run.

- **Resume both roles.** Run `"$verify" conversations`. The `*-first.json` and `*-resumed.json` tool events must use the same parent and child session for each role. The follow-up prompt does not include the previous answer token. Confirm the answer recalls it.
- **Check concurrency.** Inspect `parallel-general.json` and `parallel-explore.json` for distinct IDs and the correct replies. The helper submits the requests concurrently. Compare tool timestamps before claiming the delegated executions overlapped.

## Gotchas

- OpenCode rejects a `sessionID` that is not a child of the calling session before any model runs.
- Each child stores its Antigravity conversation ID in plugin storage, so a restart keeps it.
