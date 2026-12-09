---
name: verify-bridge-promises
description: Check every case, within stated bounds, of each promise the Antigravity bridge makes (routing, quota fallback, the agy turn stream, agy's sandbox arguments, .env deny lists, workspace search, release planning) against the real code. Use after any change to .opencode/plugins/antigravity-subagents/, .agents/plugins/local-search/search-mcp.mts, or scripts/release.mts, and before a release.
---

# Verify the bridge's promises

JavaScript has no verifier that runs on this code, so each promise is checked by exhaustive bounded enumeration against the real modules. Every combination of inputs, event orders, and interruption points inside the stated bound runs through the real code, and an oracle written from the README and CHANGELOG judges the result. A pass covers the bound and the assumptions below, not every possible input.

The plugin runs unmodified. A module hook in `scripts/lib/plugin.mts` replaces only the `runAgy` and `secretFiles` exports that `index.ts` and `language-model.mts` import, so agy's output, exit, and timing are scripted. The checks refuse to run if the hook did not apply, so they never start the real `agy`. The `.env` and search checks run the real `rg` on generated temporary workspaces. The release check runs `scripts/release.mts` as a subprocess.

## Run

From the repository root, with Node.js 26, ripgrep, and Git:

```sh
node .opencode/skills/verify-bridge-promises/scripts/check.mts            # all promises, about 50 s
node .opencode/skills/verify-bridge-promises/scripts/check.mts stream     # one or more promise ids
node .opencode/skills/verify-bridge-promises/scripts/check.mts --code /abs/copy   # a different checkout
node .opencode/skills/verify-bridge-promises/scripts/mutate.mts [promise ...]     # prove each check still fails on broken code, about 3 min
```

`check.mts` prints one line per promise with its case count, then the count of each failure kind and up to two examples per kind. It exits 1 on any failure.

## Promises, coverage, and bounds

Sync commit: `9c52346`. At this commit, the checks were confirmed to describe the files below.

| id             | Promise                                                                                                                                                                                                                                                                 | Covers                                                                                                                                        | Bound                                                                                                                                                                                                                        |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hooks`        | Only General and Explore child sessions run on Antigravity models. Turns are never retried, titles never start agy, other providers see Antigravity tool rows as text, and General and Explore default to their Antigravity models.                                     | `index.ts`: `model.request`, `title`, `context`, `compaction`, `retry`, agent and provider transforms. `language-model.mts`: the agent guard. | 676 cases. Every provider × session × kind, 10 agent headers, 7 titles, every assistant message of up to 3 parts from 5 kinds.                                                                                               |
| `routing`      | A `subagent` call runs on the configured Antigravity model, or on an OpenCode model when that model's quota is exhausted. Every other call is left alone, and the caller is told when its requested model was ignored or replaced.                                      | `index.ts`: `execute.before`, `execute.after`, `exhausted`, `formatModel`, `prepend`                                                          | 64,000 cases. Every tool × agent × configured model × child session × quota reading × requested model × parent model × outcome × result shape.                                                                               |
| `quota`        | A healthy reading is reused for under a minute and an exhausted one until its reset. After a quota failure the plugin rereads, and it falls back exactly when the reading it used is exhausted.                                                                         | `index.ts`: `exhausted`, `quotaFailed`. `run-agy.mts`: `exhaustedBucket`. `language-model.mts`: `QUOTA_ERROR`.                                | 66,430 sequences. Every sequence of up to 5 of 9 events (two groups, waits of 1 s, 59 s, and 1 h, exhaustion, quota failure, usage outage).                                                                                  |
| `stream`       | A turn's stream is well formed. It finishes only when agy reported success and exited 0, otherwise it ends with one error naming the cause. It always ends, saves a new conversation first, resumes only a saved one, and stops agy cleanly on cancel or interrupt.     | `language-model.mts`: `doStream`, `failure`, `promptText`, `usage`. `index.ts`: the `sdk` hook and conversations.                             | 78,220 cases. Up to 2 of 7 non-result lines, then one of 7 results or none, 3 exits, a cancel or interrupt before every event, a same-tick exit-and-cancel race, 5 session/storage modes, spawn failure, abort before start. |
| `agy-call`     | agy always starts as the agent's profile, with `--sandbox`, `--mode=accept-edits`, workspace-only settings, and a deny rule for every secret file. It gets the requested model and effort or the agent defaults, and the prompt goes unchanged on stdin, never in argv. | `run-agy.mts`: `agyCall`, `AGENTS`, `MODELS`                                                                                                  | 42,874 cases. Every agent × listed model × effort × conversation × subset of 7 tricky secret paths, and every prompt of up to 3 of 11 characters plus flag-like and 2 MB prompts.                                            |
| `secret-files` | Every workspace path that reaches a `.env` or `.env.*` file other than `.env.example` is denied, or the turn fails. `node_modules` and `.git` may be skipped.                                                                                                           | `run-agy.mts`: `secretFiles`                                                                                                                  | 611 paths. 10 names × 11 directories, as files, symlinks into and out of the workspace, and through symlinked directories, plus an unreadable directory.                                                                     |
| `search`       | `search_workspace` accepts exactly one single-line query of 1 to 256 characters. It returns at most 100 lines, flagged when cut, only from visible, non-ignored, non-symlinked workspace files, and changes nothing.                                                    | `.agents/plugins/local-search/search-mcp.mts`                                                                                                 | 841 cases. Every query of up to 3 of 9 characters, the length boundaries, 7 argument shapes, 12 file placements, and 99, 100, 101, or 64 KiB of matches.                                                                     |
| `release`      | Versions are SemVer without build metadata. Notes come from the one matching `##` section, skipping headings inside code fences. Only a changed main push or an explicit main dispatch publishes.                                                                       | `scripts/release.mts`                                                                                                                         | 1,967 cases. See the bounds comment at the top of `scripts/promises/release.mts`.                                                                                                                                            |

Assumptions:

- agy prints at most one `result` line, and it is its last line.
- `runAgy` delivers stdout lines until abort or exit. It rejects on a nonzero exit, a spawn error, or an abort, and stops delivering lines once aborted. The fake in `scripts/promises/stream.mts` encodes this contract. `test/install.test.mts` and the `verify-opencode-agy-subagent` skill cover the real process.
- The OpenCode `ctx` and hook event shapes match how `index.ts` uses them. Events are separated by full microtask drains, except the `race` case.
- `BEFORE` is GitHub's push `before` SHA (lowercase hex or zeros), and changelog lines end in LF or CRLF.

Not covered: process-tree cleanup in `runAgy` and `stopPosixTree`, Windows, how agy itself enforces `--settings` deny rules and the sandbox, OpenCode's handling of the stream, and two turns running at once. Two behaviors added in `5df38f0` have no cases yet: the `read_file` allow rules for registered skill folders (`readable` in `index.ts`, the `readable` option of `agyCall`), and keying a saved conversation by agent so a child switched to another agent starts fresh.

## Known findings at the sync commit

On `9c52346`, `check.mts` prints exactly these failure kinds, with 3,482 failing `stream` cases and 200 failing `secret-files` cases. Treat any other kind as new.

```text
stream        cancel rejected: Invalid state: Controller is already closed
stream        the stream never ended | unhandled: storage is read-only
stream        cancel rejected: Invalid state: Controller is already closed | unhandled: storage is read-only
stream        cancel rejected: storage is read-only | unhandled: storage is read-only
secret-files  a secret reached through a symlinked directory is not denied
secret-files  a secret reached as a symlink to a workspace file is not denied
secret-files  a secret reached as a symlink outside the workspace is not denied
```

- Conversation save failure. If OpenCode's plugin storage rejects the conversation write, the rejection goes unhandled and the stream never closes, so the child never finishes and a cancel rejects. Example: agy prints `init`, then exits 0, with storage failing.
- Same-tick cancel. If a consumer cancels in the same tick that agy exits, the `.then` in `doStream` enqueues `finish` or `error` on the cancelled controller and throws, so `cancel()` rejects.
- Symlinked secrets. `rg --files` does not follow symlinks, so a `.env` that is itself a symlink, or a `.env` reached through a symlinked directory, is not on the deny list. Per the comment in `secretFiles`, agy matches deny rules by exact path, so the alias path stays readable.

## When a check fails

1. Run `git diff 9c52346 -- <covered files>` to see what changed since the sync commit.
2. Read the failing kind and its example case. Each case is stated in the code's terms: agy lines, session mode, and interruption point. Replay it by running that promise alone.
3. Decide which side is wrong. If the change breaks a promise in the README or CHANGELOG, it is a real bug, so report the counterexample and do not touch the oracle. If the change is intended and the docs were updated with it, update the oracle in `scripts/promises/<id>.mts` from the new docs, not from the new code. If the fixture models OpenCode, agy, or the filesystem wrongly, fix the fixture and say which assumption changed.
4. Never widen an oracle until the failure disappears. If a known finding was fixed, delete its entry above.

## Updating the verification

- For a new guard or behavior, add the cases to the matching promise, or add a promise module and its id to `ORDER` in `scripts/check.mts`. Add at least one mutant to `scripts/mutants/*.mts` that breaks the new guard.
- Run `mutate.mts`. Every mutant must print `CAUGHT`. `STALE` means its `find` text no longer occurs exactly once, so retarget it at the new code. `SURVIVED` means the check cannot see that break, so strengthen the check.
- Move the sync commit only after `check.mts` shows nothing beyond the known findings and `mutate.mts` catches every mutant at the new commit. Then update the coverage table and the known findings.
