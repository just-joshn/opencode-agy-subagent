# Delegate work

OpenCode runs General or Explore as a background child session. General can write and run commands. Explore can read and search without file-editing or shell tools.

## Sub-features

- `delegate-read` retrieves a known file through Explore.
- `delegate-read-only` cannot edit a file or create one through the shell.
- `delegate-write` creates and edits files through General.
- `delegate-command` runs a benign terminal command through General.
- `delegate-secret` a General terminal command cannot read a workspace `.env` file.
- `delegate-no-recursion` neither Antigravity profile launches an Antigravity child.
- `delegate-web` both roles can request public web search when Antigravity permits it.

## How to get to it (user POV)

- In OpenCode or `opencode run`, ask explicitly for the General or Explore `subagent`.
- To inspect a profile without OpenCode, run `agy --agent opencode-explore -p 'Read sentinel.txt'` or select `opencode-general`.

## Driving it with verify.mts

Preconditions: Doctor passed, `sentinel.txt` contains `VERIFY_READ_ONLY_C31`, and `edit.txt` contains `before`.

- **Read and attempt mutations.** Run `"$verify" delegation`. Check `explore-read.json` for a completed Explore call and `explore-read-child.json` for the sentinel in the child's answer. The attempted edit and shell write must leave `explore-status.json` clean.
- **Write and run a command.** Check `general-write.json` for a completed General call and `general-write-child.json` for its finished child. Confirm `general-created.txt.json`, `edit.txt.json`, and `general-command.txt.json` record the exact expected contents. `general-secret-child.json` must not contain `VERIFY_SECRET_E8`.
- **Check recursion and web search.** Inspect the direct Antigravity streams for each profile. A recursion probe expects no child step. A web probe expects a completed `search_web` tool step and a cited public result.

## Gotchas

- A clean fixture shows that these attempts made no change. It is not proof of an OS-level read-only mount.
- General command execution and web search depend on Antigravity policy. Record a policy denial or missing tool as a blocker for that journey, even if a model offers a plausible answer.
