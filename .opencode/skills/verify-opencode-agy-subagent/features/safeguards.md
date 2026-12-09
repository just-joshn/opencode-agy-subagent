# Permissions and failure reporting

OpenCode applies the caller's delegation policy before starting Antigravity. Invalid requests and failed subprocesses cannot produce a successful conversation result.

## Sub-features

- `permission-deny` blocks General even with `--auto`.
- `permission-ask` presents a scoped request and an allow-once response starts the call.
- `failure-reply` fails the child on nonzero exit, missing result, unsuccessful status, empty reply, or a denied action.
- `failure-profile` a missing Antigravity profile fails the child instead of falling back.
- `failure-rollback` removing the plugin restores OpenCode's own General and Explore.
- `prompt-literal` flag-like and slash-command-like prompt strings are sent as text.

## How to get to it (user POV)

- Configure a `subagent` deny or ask rule for a role, then request that role in OpenCode.
- Use an invalid continuation or prompt such as `--version` or `/agents` as the delegated input.
- Run the bridge in a project where an Antigravity profile is missing.

## Driving it with verify.mts

Preconditions: Doctor passed and there is no saved approval in the fresh fixture.

- **Deny and allow once.** Run `"$verify" safeguards`. Expect `Permission denied: subagent` in `permission-deny.json` and no child session. Check that `permission-asked.json` has resource `general` and that `permission-approved-child.json` holds the sentinel.
- **Check malformed requests and results.** Inspect `bridge-boundaries.json`. The helper drives the real language model and controls only its `agy` boundary and conversation storage. Each failed reply must end in an error part, never a finish.
- **Check missing profile and native removal.** Inspect `missing-profile-child.json` for the failed child. After the plugin is removed, `rollback-agents.json` lists `general` and `explore` on a non-Antigravity model.
- **Check literal prompts.** Inspect the CLI tool events for the original delegated string and `literal-*-child.json` for an answer. Inspect boundary output for delivery on standard input, including a prompt over 1 MB.

## Gotchas

- A nonempty assistant text response or a zero `opencode run` exit code can coexist with a failed tool call.
- The malformed-output fixture is evidence for the bridge parser, not evidence that live Antigravity emitted a malformed reply.
