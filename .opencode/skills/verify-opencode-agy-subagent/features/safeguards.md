# Permissions and failure reporting

OpenCode applies the caller's delegation policy before starting Antigravity. Invalid requests and failed subprocesses cannot produce a successful conversation result.

## Sub-features

- `permission-deny` blocks General even with `--auto`.
- `permission-ask` presents a scoped request and an allow-once response starts the call.
- `failure-input` rejects unsupported roles and invalid IDs.
- `failure-reply` rejects nonzero exit, invalid JSON, unsuccessful status, empty reply, and absent or invalid ID.
- `failure-no-fallback` a missing bridge or Antigravity profile does not restore native General or Explore.
- `failure-rollback` removing the bridge and the explicit native agent disables restores both native agents.
- `prompt-literal` flag-like and slash-command-like prompt strings are sent as text.

## How to get to it (user POV)

- Configure a `subagent` deny or ask rule for a role, then request that role in OpenCode.
- Use an invalid continuation or prompt such as `--version` or `/agents` as the delegated input.
- Run the bridge in a project where an Antigravity profile is missing.

## Driving it with verify.py

Preconditions: Doctor passed and there is no saved approval in the fresh fixture.

- **Deny and allow once.** Run `"$verify" safeguards`. Expect `Permission denied: subagent` in `permission-deny.json`. Check that `permission-asked.json` has resource `general` and that `permission-approved.json` contains the completed tool result.
- **Check malformed requests and results.** Inspect `bridge-boundaries.json`. The helper calls the real tool handler and controls only its `agy` boundary and OpenCode context. The subprocess must never start for rejected inputs, and failed replies must not record a conversation ID.
- **Check missing profile and native removal.** Inspect the missing-profile tool error and the discovery output before and after removing the bridge from the fixture. The native agents stay absent until rollback removes the explicit disables. Both IDs then appear in `rollback-agents.json`.
- **Check literal prompts.** Inspect the CLI tool events for the original delegated string, a successful Antigravity response, and a conversation ID. Inspect boundary output for literal argument delivery.

## Gotchas

- A nonempty assistant text response or a zero `opencode run` exit code can coexist with a failed tool call.
- The malformed-output fixture is evidence for the bridge parser, not evidence that live Antigravity emitted a malformed reply.
