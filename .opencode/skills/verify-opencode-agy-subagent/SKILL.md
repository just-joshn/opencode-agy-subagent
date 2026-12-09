---
name: verify-opencode-agy-subagent
description: Verify the opencode-agy-subagent CLI bridge on OpenCode 2.4.6 and Antigravity CLI 1.5.26. Use for live release checks, regression repros, or acceptance evidence for setup, General and Explore, workspace search, conversation continuation, permissions, errors, or cancellation.
---

# Verify the OpenCode–Antigravity bridge

The user sends an OpenCode prompt that calls `subagent`. OpenCode starts a General or Explore child session on the plugin's `antigravity` provider, which runs `agy` for each turn and streams the reply into the child. Read the [feature map](features/README.md) before choosing a check.

## Launch

Use macOS or Linux with Git, Node.js 24.12 or later, ripgrep, OpenCode `2.4.6`, and Antigravity CLI `1.5.26` on `PATH`. Sign in to Antigravity beforehand. The default OpenCode parent model is `opencode/big-pickle`, which answered without an OpenCode credential in the tested clean state. Use `--model provider/model[#variant]` if it is unavailable. The alternative must be usable with an empty OpenCode data directory and support direct tool calls.

From the repository root:

```sh
verify=.opencode/skills/verify-opencode-agy-subagent/scripts/verify.mts
"$verify" setup
```

Each invocation copies the current bridge and profiles to a new Git fixture, seeds synthetic files, and starts `opencode serve --hostname 127.0.0.1 --port 0` with private OpenCode config, data, cache, and state directories. The OS allocates a port. The helper reads the address from its own server log and uses a fresh local password. It never connects to the user's OpenCode service. The launch is usable when the parent model returns its readiness marker and a real Explore call returns the contents of the seeded file.

Antigravity still uses the signed-in profile in the current `HOME`; the helper does not copy credentials. Antigravity can retain the synthetic conversations and MCP tool metadata. The helper refuses a second concurrent verification run under the same local account. Do not run another Antigravity integration check using that profile while a suite is running.

## Doctor

```sh
"$verify" doctor
```

This checks versions, profile and bridge discovery, the `antigravity` models on General and Explore, and both live model routes in a disposable instance. The readiness prompts do not change fixture files. They do make real model requests and create verification conversations. If Doctor fails, read the matching command's evidence and resolve the missing version, model, or authentication before driving the instance.

## Drive

```sh
"$verify" setup
"$verify" delegation
"$verify" search
"$verify" conversations
"$verify" safeguards
"$verify" cancellation
"$verify" all
```

The helper drives prompts with `opencode --server … run --archived --format json`. It uses the same server's session API for permission approvals and cancellation. `all` runs each mapped feature in a fresh instance and reports each failure. A parent model can ignore an instruction or refuse to issue a malformed tool call. A missing `subagent` event is a failed or blocked journey, not a pass. Use the separate boundary evidence for inputs that the model cannot reliably submit.

## Evidence

Read the `Evidence:` directory printed at startup. By default it is a new OS temporary directory named `verify-agy-evidence-*`. To retain it elsewhere, pass `--evidence` with a new absolute directory outside the checkout.

- `results.json` and `summary.json` hold the verdicts. Each feature directory has command arguments, standard output and error, exit status, and the owned server log.
- Verify the `subagent` event itself. A final answer alone does not prove the parent delegated. Match the requested role, the child session's agent and `antigravity` model in `*-child.json`, and the child's answer. For file effects, check the recorded file content or Git state as well.
- For cancellation, keep the admitted prompt, the child interrupt response, the child transcript, and the marker-file result. For approvals, keep the scoped permission request and the subsequent tool result. Only claim local search tool use when the stream records `call_mcp_tool` with `search_workspace`.
- The protocol and malformed-response probes exercise the production language model using synthetic `agy` output. Label those checks separately from real OpenCode and Antigravity runs.
- Evidence has synthetic prompts and absolute fixture paths. Review logs before sharing them. Do not use personal prompts or project files as test data.

## Cleanup

The foreground helper stops only the server and subprocesses it launched, then removes the temporary Git fixture and OpenCode data. This runs on success, failure, and Ctrl-C. It leaves the evidence directory intact. Confirm that the directory still contains `summary.json` and the feature logs after exit. If the helper is killed forcibly, inspect its recorded server address and process ownership before stopping any surviving process. Never kill by executable name.

## Helpers

- `scripts/verify.mts <feature> [--model provider/model#variant] [--evidence /absolute/new-directory]` runs launch, Doctor, the requested journey, evidence capture, and cleanup.
- `scripts/boundary.mts` runs through `"$verify" safeguards`. The helper supplies the disposable fixture and a fake `agy` for malformed replies. For a standalone probe, pass a fresh empty temporary directory to `node .opencode/skills/verify-opencode-agy-subagent/scripts/boundary.mts`.

Use `@maintain-verification-skill` when the bridge's CLI contract, profiles, or feature entry points change.
