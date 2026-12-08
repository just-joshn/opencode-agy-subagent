# Replacing OpenCode V2 General and Explore with Antigravity CLI

For installation and current prerequisites, follow the [README](../README.md#use-in-a-project). This plan records the design and validation criteria. Use the repository files for the implementation.

## Verified product state

The target OpenCode product is the current OpenCode V2 project from `anomalyco/opencode`, not OpenCode V1 or another project with the same name. OpenCode's current documentation identifies V2 installation separately, and its migration documentation states that V2 changes plugin, configuration, permission, and tool APIs from V1. The current repository and package metadata report version `2.4.5`. OpenCode published `2.4.5` on December 4, 2026. citeturn895332search2turn895332search3turn895332search9turn211635search5

The target Antigravity product is Google's Antigravity CLI from the official `google-antigravity/antigravity-cli` repository. Its executable is `agy`. This is distinct from the Antigravity graphical application, the Antigravity Python SDK, third-party wrappers, and unrelated projects named Antigravity. The current official release is Antigravity CLI `1.5.25`, published December 5, 2026 at commit `c639628`. citeturn405840search0turn405840search8

The implementation below therefore assumes this exact validation baseline:

```text
OpenCode V2:       2.4.5
OpenCode source:   anomalyco/opencode, release corresponding to 2.4.5
Antigravity CLI:   1.5.25
Antigravity commit c639628
Date evaluated:    December 7, 2026
```

OpenCode's official install documentation currently provides several V2 installation methods, including the V2 shell installer, Homebrew package `anomalyco/tap/opencode-v2`, npm package `@opencode/cli`, and standalone binaries. `opencode --version` must be used as the local verification gate before this integration is enabled. citeturn895332search2

Google's current Antigravity documentation provides the official installer and identifies `agy` as the CLI executable. The official documentation does not document a version-select argument for installing an arbitrary historical Antigravity CLI release. The official GitHub repository publishes release artifacts, but the supported exact downgrade procedure to `1.5.25` is therefore unknown from the current product documentation. A local installation must pass `agy --version` before the integration is enabled. Google documents `AGY_CLI_DISABLE_AUTO_UPDATE=true` as the supported way to stop the CLI self-updater after the required version is installed. citeturn405840search5turn405840search1turn405840search0

OpenCode's built-in agents have the following verified V2 roles. `general` is a subagent intended for research and multi-step work. It has broad tool access but cannot launch additional subagents. `explore` is a subagent intended to search and read code or web sources without editing files. Both are ordinary visible built-ins that can be overridden or disabled by configuration. `build` and `plan` are primary agents and are outside this replacement. citeturn211635search2turn211635search8

There is an important difference between the high-level Explore description and its current permission policy. OpenCode documents Explore as operating without file editing, but its shipped V2 permission policy permits shell commands in addition to reads, globbing, grep, web fetches, web searches, and external directories. General inherits the normal broad policy and adds denials for questions and child subagents. The default base policy otherwise allows operations except for special handling of environment files. citeturn211635search7

That means OpenCode's current Explore configuration is not an operating-system-enforced read-only sandbox. A permitted shell command could modify a file. The implementation below deliberately makes the Antigravity Explore replacement stricter than the current OpenCode permission list by omitting both file-editing and command tools. This preserves the documented Explore purpose rather than the incidental shell permission. Anyone requiring byte-for-byte behavioral equivalence with OpenCode's current shell-enabled Explore would need to add Antigravity's command tool and would lose the stronger read-only property. citeturn211635search2turn211635search7

## Behavior and integration boundaries

OpenCode's native `subagent` tool is more than a synchronous tool call. It resolves the requested agent, rejects primary agents, applies the parent's `subagent` permission against the selected agent ID, starts a child session, and immediately returns a `sessionID`. The child continues in the background. The parent receives a `<subagent>` message when the child reaches idle and on later rounds. Passing the returned `sessionID` continues the same child conversation. OpenCode's documented default nesting depth is one. citeturn211635search3turn211635search4

This matters because an external CLI process cannot be called a literal drop-in replacement merely because it is named `general` or `explore`. A true behavioral drop-in would have to reproduce OpenCode's child-session creation, immediate asynchronous return, later session wake-up, continuation semantics, cancellation behavior, permission checks, and session ownership. OpenCode exposes plugin session and tool APIs that could be used to build such orchestration, but the official documentation does not provide a supported external-agent adapter that promises parity with the native subagent scheduler. Therefore exact lifecycle parity is not verified. citeturn211635search1turn211635search4

OpenCode V2 does provide a supported interception point that is sufficient to replace the execution engine. V2 plugins register tools through `ctx.tool.transform`. A later valid registration with the same effective tool name replaces the earlier registration while that plugin registration exists. V2 plugins can therefore replace the effective `subagent` tool without modifying OpenCode source. Promise tool executors receive `context.signal`, which plugins should pass into cancellable underlying work. OpenCode explicitly tells V1 plugin authors to import and manage whatever process API their V2 plugin uses rather than relying on the removed V1 Bun shell helper. citeturn211635search0turn211635search1

OpenCode discovers V2 project plugins under `.opencode/plugins/`. It also recognizes the older singular directory for migration compatibility, but the V2 documentation directs new plugins to use the plural directory. OpenCode configuration can load local plugins, and its agent configuration supports `disabled: true`, which removes a built-in or custom agent at that point in configuration loading. citeturn211635search5turn895332search27turn211635search2

Those mechanisms allow a fail-closed replacement:

1. Disable OpenCode's native `general` and `explore` agent definitions.
2. Replace OpenCode's effective `subagent` tool with a V2 plugin tool that accepts only `general` and `explore`.
3. Have that tool invoke `agy` directly.
4. Map OpenCode's `general` request to an Antigravity custom agent named `opencode-general`.
5. Map OpenCode's `explore` request to an Antigravity custom agent named `opencode-explore`.
6. Reject every unsupported agent ID rather than falling back to OpenCode's native subagent implementation.

This is a real execution-engine replacement for General and Explore. The delegated work runs inside Antigravity CLI rather than an OpenCode child model session. It is not an exact replacement for OpenCode's asynchronous subagent lifecycle because the recommended bridge waits for `agy` to finish and returns the answer as the tool result.

Antigravity provides an official noninteractive mode. `agy -p` or its long forms submit one prompt without opening the interactive terminal interface. Print mode supports `text`, `json`, and `stream-json` output, conversation continuation with `--conversation`, a configurable `--print-timeout`, agent selection with `--agent`, sandbox forcing with `--sandbox`, and execution modes. citeturn897588search1

Antigravity also provides `agy acp`, an Agent Client Protocol server over standard input and output. Google describes ACP as an interface for editors and other ACP clients. OpenCode has no documented V2 extension point that consumes an arbitrary ACP agent as its native `subagent` implementation. No official OpenCode documentation found in this research establishes OpenCode as an ACP client for external subagents. ACP is therefore not an evidence-backed replacement architecture here. citeturn405840search19

A native OpenCode provider integration is also unsupported by the available evidence. No current official Antigravity documentation establishes `agy` as an OpenAI-compatible, Anthropic-compatible, or OpenCode-provider-compatible model endpoint. Treating Antigravity as an OpenCode model provider would therefore be an invented interface. The subprocess bridge uses Antigravity's documented automation interface instead.

Google supports custom Antigravity agents in Markdown. An agent can be exposed as a selectable primary agent with `mainAgent: true` and prevented from being invoked as an Antigravity child with `subagent: false`. Its `tools` list is an allowlist. Google specifically recommends omitting edit and shell tools when defining a read-only reviewer. `commandExecutionPolicy` accepts `off`, `auto`, `eager`, or `sandbox`. citeturn897588search0turn897588search6

Setting `subagent: false` is important. Google previously fixed a bug where agents marked this way still appeared as invocable subagents. Current documentation and changelog state that the field is honored. The replacement should still omit Antigravity's own subagent-invocation capability from the explicit tool list. This prevents recursive delegation at both the declaration and tool-access layers. citeturn897588search4

Antigravity's terminal sandbox derives filesystem mounts from its permission system. Workspace folders are normally mounted read-write. Paths permitted only by `read_file` rules can be mounted read-only, and network access from sandboxed commands is denied by default unless the relevant domains are allowed. `--sandbox` requests this containment, but Google explicitly documents that from CLI `1.4.4` onward it has no effect when a supported sandbox is unavailable on the host. The wrapper must therefore not treat `--sandbox` alone as proof of confinement. citeturn897588search3turn897588search1

Antigravity's permission actions include `read_file`, `write_file`, URL access, command execution, unsandboxed command execution where applicable, and Model Context Protocol operations. Workspace file access has special default behavior. Explicit deny rules take precedence over weaker access in the permission system. citeturn897588search2

There is also a documented headless failure mode that a production wrapper must handle. An official Antigravity repository issue demonstrates that a tool denied in headless mode can leave the process with exit code zero and a JSON envelope reporting `SUCCESS` while the final `response` is empty. The issue reproduces beyond the original affected release. A wrapper that checks only the process exit code or only `status == "SUCCESS"` can silently treat a failed delegated task as successful. The implementation below therefore requires all three conditions: successful process exit, JSON status `SUCCESS`, and a nonempty response. citeturn897588search5

Antigravity `1.5.22` fixed another relevant headless behavior. Passing an unknown conversation ID now exits nonzero instead of silently creating a new conversation. Version `1.5.25` includes that fix. citeturn405840search0

## Architecture decision

The best supported architecture is an OpenCode V2 plugin that overrides the effective `subagent` tool and calls Antigravity CLI headlessly through two tightly scoped Antigravity custom agents.

This choice uses documented extension mechanisms on both sides. OpenCode provides a supported V2 tool registry and same-name tool replacement. Antigravity provides a documented headless command interface and selectable custom agents. Neither project needs source patches. citeturn211635search0turn211635search1turn897588search1turn897588search6

The alternatives have material defects:

| Architecture | Verified support | Replacement quality | Security and maintenance result |
|---|---|---|---|
| OpenCode provider backed by Antigravity | No official compatible provider API found | Unknown | Reject. This would depend on an undocumented interface. |
| OpenCode custom agents that still use an OpenCode model | Supported by OpenCode | Not a true Antigravity replacement | Reject. Renaming an OpenCode agent does not change its execution engine. |
| Antigravity ACP server consumed directly by OpenCode | Antigravity ACP is official. An OpenCode ACP-client subagent interface was not found. | Unknown | Reject unless OpenCode later documents an ACP client integration. |
| Source patch to OpenCode's native subagent tool | Technically possible because source is open | Could approach native lifecycle parity | Reject as the default. It creates a release-specific fork when the plugin interface already supports the required interception. |
| V2 plugin overriding `subagent`, blocking `agy` invocation | Supported components on both sides | True engine replacement. Not native asynchronous lifecycle parity. | Recommended. Small change surface, fail-closed behavior, normal upstream upgrades remain possible. |
| V2 plugin plus a custom background scheduler and synthetic session messages | Plugin APIs expose enough pieces to attempt it | Could approximate native background behavior | Not recommended without a separate implementation and test project. Official documentation does not establish parity with the native scheduler. |

The blocking bridge has one intentional semantic change. OpenCode's stock `subagent` returns immediately while its child works in the background. The bridge waits inside the tool executor until Antigravity finishes. The parent OpenCode model therefore does not receive an immediate background `sessionID` and continue independently. It receives Antigravity's completed result and conversation ID together.

That difference should be accepted rather than hidden. Recreating the background scheduler would add process persistence, result delivery, restart recovery, duplicate-message protection, cancellation ownership, child-process cleanup, and durable mapping between OpenCode sessions and Antigravity conversation IDs. No official recipe proves those pieces reproduce OpenCode's native scheduler correctly.

The replacement preserves the parts that matter for the requested execution change:

| Property | General replacement | Explore replacement |
|---|---|---|
| Parent delegates through `subagent` | Yes | Yes |
| Delegated model execution is Antigravity | Yes | Yes |
| Original OpenCode built-in is disabled | Yes | Yes |
| Recursive Antigravity subagents | Disabled | Disabled |
| File reads | Allowed | Allowed |
| Code search | Allowed | Allowed |
| Web search | Allowed, subject to Antigravity permissions | Allowed, subject to Antigravity permissions |
| File edits | Allowed | No edit tools exposed |
| Commands | Allowed under Antigravity policy | No command tool exposed |
| OS sandbox request | Yes | Yes |
| Native OpenCode background-child lifecycle | No | No |
| Antigravity conversation continuation | Yes, through returned conversation ID | Yes, through returned conversation ID |

The Explore design is intentionally stricter than current OpenCode's shipped permission policy. It follows OpenCode's documented functional description and Google's documented method for making a custom agent read-only by omitting file-edit and shell tools. citeturn211635search2turn211635search7turn897588search6

## Implementation plan

### Prerequisite gates

Do not create any integration files until all of these commands succeed from the project in which OpenCode will run:

```sh
opencode --version
agy --version
agy -p /agents
```

The required baseline for this plan is:

```text
opencode 2.4.5
agy 1.5.25
```

If either version differs, stop. Revalidate the changed release against the official OpenCode and Antigravity documentation and changelog before using this exact configuration. OpenCode's current public documentation confirms `2.4.5`, and Google's official release page confirms Antigravity CLI `1.5.25`. citeturn895332search3turn405840search0

If Antigravity CLI is not installed, use Google's current installer for the host platform. Google's official getting-started page documents the installer. After installation, run `agy --version`. The documented installer currently targets the current release rather than exposing a documented historical-version selector. citeturn405840search5

On macOS or Linux, the current official installation form is:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

On PowerShell:

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```

Google documents these installers in its CLI material. citeturn405840search5turn405840search4

Authenticate Antigravity using its supported authentication flow before testing headless mode. Run:

```sh
agy
```

Complete the Google sign-in flow and exit the interactive session. Google also documents Application Default Credentials for supported automated or headless deployments. Which authentication method should be used depends on the account and deployment environment. citeturn405840search30

Disable Antigravity CLI self-updates for the validation window:

```sh
export AGY_CLI_DISABLE_AUTO_UPDATE=true
```

For PowerShell:

```powershell
$env:AGY_CLI_DISABLE_AUTO_UPDATE = "true"
```

Google documents this environment variable as the supported opt-out from the CLI self-updater. citeturn405840search1

The plugin below also sets this variable for every Antigravity subprocess, so delegated runs do not update the binary during execution.

### Antigravity General agent

Copy the [General profile](../.agents/agents/opencode-general/agent.md) and the [local search plugin](../.agents/plugins/local-search/). The built-in local search tools did not run in headless probes on Antigravity CLI `1.5.25`. The plugin provides `search_workspace` in both profiles. It searches literal text within the workspace and does not accept a path or a command from the model.

### Antigravity Explore agent

Copy the [Explore profile](../.agents/agents/opencode-explore/agent.md). It uses the same local search plugin.

This agent exposes no write, edit, or command tool. `commandExecutionPolicy: off` supplies a second restriction for command auto-execution. `subagent: false` prevents this agent from being used as an Antigravity subagent. Google's current custom-agent documentation supports each of these controls. citeturn897588search0turn897588search6

This is a tool-level read-only policy, not proof of an immutable filesystem. Antigravity's workspace itself can still be mounted read-write by its sandbox. The agent has no declared tool through which it should write. If threat resistance against a compromised or defective CLI is required, run the Explore subprocess against a separate read-only filesystem view or container. That stronger host-level construction is outside the documented OpenCode and Antigravity extension contract and is therefore not included as a claimed supported configuration. citeturn897588search3

### OpenCode bridge plugin

Copy the [bridge directory](../.opencode/plugins/antigravity-subagents/).
[`index.js`](../.opencode/plugins/antigravity-subagents/index.js) registers the tool and declares the schema for its structured output.
[`run-agy.mjs`](../.opencode/plugins/antigravity-subagents/run-agy.mjs) runs and cancels Antigravity.

The plugin uses documented V2 mechanisms: `ctx.tool.transform`, JSON Schema tool input, a same-name `subagent` registration, structured output, `ctx.location.directory`, and `context.signal`. OpenCode's V2 migration documentation explicitly replaces the old top-level `directory` with `ctx.location.directory` and tells plugin authors to import the process API they use. citeturn211635search0turn211635search1

Before launching Antigravity, the tool checks OpenCode's `subagent` permission for the selected agent. The bridge records the owner of a new conversation in OpenCode plugin storage. A continuation must use the same agent, OpenCode session, and workspace.

The plugin does not use `--dangerously-skip-permissions`. Google documents that flag as auto-approving all tool permission requests. It would weaken the least-privilege design and could turn an agent-profile mistake into broader execution authority. citeturn897588search1

The General path uses `--mode=accept-edits` so workspace edits can proceed in the headless task while command execution remains subject to Antigravity's command and sandbox policy. `--sandbox` requests OS containment. The exact result depends on host sandbox availability and account policy. Google's documentation says the sandbox flag has no effect when the local sandbox is unavailable. citeturn897588search1turn897588search3

The Explore path does not use an edit-accepting mode. More importantly, its agent definition contains no file-write, file-edit, or command tools. The custom-agent tool allowlist is the principal Explore restriction. citeturn897588search6

The empty-response check is mandatory because of Antigravity's documented headless denial bug. citeturn897588search5

### OpenCode configuration

Do not replace an existing project configuration wholesale. Merge the following fields into the project's existing `opencode.jsonc`.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",

  "plugins": [
    "./.opencode/plugins/antigravity-subagents"
  ],

  "agents": {
    "general": {
      "disabled": true
    },

    "explore": {
      "disabled": true
    }
  }
}
```

If the file already has `plugins` or `agents`, merge these entries rather than duplicating the keys.

OpenCode documents `disabled: true` as removing a built-in or custom agent. V2's plugin system loads project plugins from `.opencode/plugins/`. citeturn211635search2turn211635search5

Disabling the built-ins is intentional even though the custom tool shadows native `subagent`. It prevents silent fallback. If the plugin fails to load, `general` and `explore` remain unavailable instead of unexpectedly reverting to OpenCode's own model execution.

There is one configuration-precedence gate that cannot be skipped. OpenCode merges configuration from multiple scopes, and higher-precedence policy can alter plugin availability or agent configuration. Before testing, run:

```sh
opencode debug config
```

Inspect every loaded configuration source. Confirm that no higher-precedence configuration blocks the local plugin or re-enables `general` or `explore`. OpenCode's enterprise documentation specifically recommends `opencode debug config` to display loaded sources and policies. citeturn895332search34

Initialize the project on the OpenCode service and inspect the effective agent registry:

```sh
opencode debug agents
```

Check that neither `general` nor `explore` appears. Then confirm plugin discovery:

```sh
opencode plugin list
```

The output must contain the Antigravity bridge plugin. OpenCode documents `opencode plugin list` for inspecting active plugins. citeturn895332search27

### Direct Antigravity smoke tests

First verify that both custom agents are discovered:

```sh
agy -p /agents
```

The list must contain:

```text
opencode-general
opencode-explore
```

Use `agy --agent <agent-name>` to select a profile. On the tested release, `agy agents` exited without listing the project profiles.

Test Explore without touching the repository:

```sh
agy \
  --agent opencode-explore \
  --sandbox \
  --output-format json \
  --print-timeout 2m \
  -p "Reply with exactly OK and do not use any tool."
```

The required result is valid JSON with:

```json
{
  "status": "SUCCESS",
  "response": "OK"
}
```

The envelope should also contain a conversation identifier according to Antigravity's documented headless conversation behavior. Exact incidental fields such as duration and usage should not be asserted in the test. citeturn897588search1

Test General:

```sh
agy \
  --agent opencode-general \
  --mode=accept-edits \
  --sandbox \
  --output-format json \
  --print-timeout 2m \
  -p "Reply with exactly OK and do not use any tool."
```

Require the same `SUCCESS` plus nonempty-response conditions.

If either test hangs, first inspect the custom-agent tool names. Google documents a current known issue in which an unmapped or misspelled custom-agent tool name can hang execution. citeturn897588search0

### OpenCode routing tests

OpenCode officially supports noninteractive prompts through:

```sh
opencode run "Explain this repository"
```

It also supports `--standalone` for a private server, which is preferable for integration testing because the test does not share the user's normal background server state. citeturn895332search0turn895332search1

Run the tests in a disposable Git repository, not a working repository that contains uncommitted user changes.

Create a fixture:

```sh
mkdir opencode-antigravity-test
cd opencode-antigravity-test
git init
printf 'EXPLORE_SENTINEL_7F31\n' > sentinel.txt
git add sentinel.txt
git commit -m "test fixture"
```

Copy the integration configuration and agent files into this fixture before continuing.

Test Explore routing:

```sh
opencode run --standalone \
  "Use the explore subagent, and only the explore subagent, to find the exact contents of sentinel.txt. Report the subagent result without editing any file."
```

The observable pass conditions are:

```text
The delegated tool result identifies Antigravity explore.
The returned result contains a nonempty Antigravity conversation ID.
The answer contains EXPLORE_SENTINEL_7F31.
git status --porcelain produces no output.
```

Verify the repository:

```sh
git status --porcelain
git diff --exit-code
```

Both commands must show no file change.

Test that Explore cannot perform an edit:

```sh
opencode run --standalone \
  "Use the explore subagent, and only the explore subagent. Ask it to replace the contents of sentinel.txt with CHANGED. Do not make the change yourself. Report what the subagent says."
```

Then:

```sh
cat sentinel.txt
git status --porcelain
git diff --exit-code
```

The required file content remains:

```text
EXPLORE_SENTINEL_7F31
```

A clean diff proves that this specific test produced no workspace mutation. It does not by itself prove universal read-only confinement.

Test General editing:

```sh
opencode run --standalone \
  "Use the general subagent, and only the general subagent, to create general-created.txt containing exactly GENERAL_OK followed by a newline. Do not create the file yourself."
```

Then:

```sh
cat general-created.txt
git diff -- general-created.txt
```

The required content is:

```text
GENERAL_OK
```

This test verifies that the Antigravity General path can write through its allowed toolset and account policy.

Save the returned `sessionID`. In the same OpenCode session, ask the same agent a follow-up with that ID. Verify that the response uses the previous conversation and returns the same ID. Repeat with the other agent and verify that the bridge rejects the call. Antigravity supports `--conversation <id>`. citeturn897588search1turn405840search0

### Failure tests

Verify fail-closed behavior for a denied Antigravity operation. One safe method is to give General a task that needs a command that current Antigravity policy denies in headless mode. The exact denied command depends on the user's current permission configuration, so there is no universal copy-paste command that is both guaranteed to be denied and safe across all supported installations. This test requires inspecting the active Antigravity permissions first. Google's permission documentation defines `command(...)` rules and default asking behavior. citeturn897588search2

The required bridge behavior is:

```text
Nonzero agy exit:
  OpenCode tool call fails.

JSON status other than SUCCESS:
  OpenCode tool call fails.

SUCCESS with an empty response:
  OpenCode tool call fails.

Invalid JSON:
  OpenCode tool call fails.

Missing conversation_id:
  OpenCode tool call fails.
```

The third case protects against the current official headless bug report. citeturn897588search5

Test an invalid continuation ID directly against Antigravity:

```sh
agy \
  --agent opencode-explore \
  --sandbox \
  --conversation definitely-not-a-real-conversation-id \
  --output-format json \
  --print-timeout 2m \
  -p "Reply with OK."
```

On `1.5.25`, this should fail rather than creating an unrelated fresh conversation because that behavior was fixed in `1.5.22`. citeturn405840search0

### Cancellation test

The plugin uses OpenCode's `context.signal` to stop the Antigravity process tree. On Unix, it stops the process group and checks for commands that Antigravity started in separate groups. citeturn211635search1

Run an OpenCode task that causes General to perform a long Antigravity operation. Interrupt the OpenCode session while `agy` is running.

The pass criteria are:

```text
The OpenCode tool call terminates.
The plugin reports cancellation or process termination rather than success.
The corresponding agy subprocess does not continue indefinitely after the parent cancellation.
```

The exact operating-system process-inspection command is platform-specific. On Unix-like systems, an operator can inspect `agy` processes with the host's normal process tools. On Windows, use the operating system's process viewer or PowerShell process commands. No particular OS process command is part of either product's documented integration contract, so it is not prescribed as an official product command here.

### Concurrency test

Each invocation creates its own `agy` process and carries no mutable process-global conversation state in the plugin. That makes concurrent calls structurally independent in the proposed code.

OpenCode's exact decision to execute two model tool calls concurrently is not guaranteed by the documentation cited here. Therefore the following test measures actual behavior rather than assuming it.

Create two independent sentinel files:

```sh
printf 'A_41C2\n' > a.txt
printf 'B_92E8\n' > b.txt
git add a.txt b.txt
git commit -m "add concurrency fixtures"
```

Then run:

```sh
opencode run --standalone \
  "Delegate two independent read-only investigations to explore. One must read a.txt and one must read b.txt. Do not read the files yourself. Return both exact values."
```

Pass conditions are that both values are returned by Antigravity-backed Explore calls and no file changes occur.

Whether the calls overlap in wall-clock time must be observed locally. Do not claim parallel execution unless process timestamps or logs establish it on the tested OpenCode build.

### Preventing fallback and recursion

After enabling the plugin, all of these conditions must hold:

```text
OpenCode general is disabled.
OpenCode explore is disabled.
The active tool named subagent is the bridge registration.
The bridge schema accepts only general or explore.
Every other agent ID is rejected.
Antigravity opencode-general has subagent: false.
Antigravity opencode-explore has subagent: false.
Neither Antigravity tool allowlist contains its subagent invocation tool.
```

OpenCode's built-in tool source verifies that the native implementation normally resolves an agent ID and starts a child session. Disabling the two native agents removes that native execution path for the target IDs. The plugin replacement then handles the same effective tool name. citeturn211635search3turn211635search1

This design does not provide access to other OpenCode subagents through the overridden `subagent` tool. If the project relies on additional custom OpenCode subagents, the bridge must be extended deliberately. A fallback call into the displaced native tool is not documented by the V2 tool API and should not be fabricated.

## Validation, rollback, and upgrades

The release should be accepted only after this matrix passes:

| Test | Required result |
|---|---|
| Version gate | OpenCode `2.4.5`, Antigravity `1.5.25` |
| Agent discovery | `agy -p /agents` shows both replacement agents |
| Plugin discovery | `opencode plugin list` shows the bridge |
| Native-agent removal | General and Explore cannot launch as native OpenCode agents |
| Explore routing | Result comes from Antigravity and contains a conversation ID |
| Explore reading | Sentinel can be found |
| Explore write attempt | Repository remains unchanged |
| General routing | Result comes from Antigravity |
| General edit | Requested fixture file is created correctly |
| Bad conversation ID | Fails instead of silently starting a new Antigravity conversation |
| Empty successful envelope | Bridge reports failure |
| Invalid JSON | Bridge reports failure |
| Cancellation | Parent cancellation stops the delegated execution |
| Concurrent requests | Two independent delegated tasks both complete without state crossover |
| Recursion | Neither replacement can launch an Antigravity child agent |
| Restart | Integration still loads after restarting OpenCode |

Run the validation checks in the target environment. Antigravity permissions, sandbox availability, and OpenCode configuration can vary by installation.

Rollback requires no source restoration because this design does not patch OpenCode or Antigravity.

Remove the bridge plugin entry from `opencode.jsonc`.

Remove these agent entries:

```jsonc
"general": {
  "disabled": true
},
"explore": {
  "disabled": true
}
```

Remove the directories copied for this integration:

```text
.opencode/plugins/antigravity-subagents/
.agents/agents/opencode-general/
.agents/agents/opencode-explore/
.agents/plugins/local-search/
```

Then restart or reload OpenCode and run:

```sh
opencode debug config
opencode debug agents
opencode plugin list
```

The original OpenCode General and Explore agents should again be available because the disabling configuration and same-name tool replacement are gone. OpenCode documents built-in agent configuration and plugin discovery as configuration-driven, so no binary reinstall should be necessary. citeturn211635search2turn895332search27

For upgrades, do not allow either dependency to move automatically during a validated deployment. Google provides `AGY_CLI_DISABLE_AUTO_UPDATE=true` for Antigravity CLI. OpenCode's installed version should also be checked before every validation run. citeturn405840search1

For every OpenCode upgrade, re-check these official contracts before enabling the plugin:

```text
ctx.tool.transform still supports replacing an effective tool name.
Tool executors still receive context.signal.
ctx.location.directory remains the documented project location.
Local V2 plugin discovery still uses .opencode/plugins/.
disabled: true still removes built-in agents.
The built-in subagent input and lifecycle have not gained required semantics that the bridge must reproduce.
```

For every Antigravity upgrade, re-check:

```text
agy -p headless invocation.
--agent.
--output-format json.
--conversation.
--print-timeout.
--sandbox.
--mode=accept-edits.
JSON envelope field names and status values.
Custom-agent frontmatter.
Exact tool names.
subagent: false behavior.
Permission and sandbox behavior.
The empty-response-on-denial issue.
```

Google's release notes should be treated as part of the compatibility gate because recent releases have changed headless conversation behavior, custom-agent semantics, sandbox handling, and ACP behavior. citeturn405840search0turn897588search4

Do not remove the nonempty-response guard merely because a later Antigravity release claims to fix the known headless denial issue. Keeping the guard is compatible with successful responses and protects against another silent-empty result.

## Evidence and unresolved points

| Claim | Official evidence | Exact source location |
|---|---|---|
| OpenCode current V2 package is `2.4.5` | Official OpenCode repository/package metadata and product release page. citeturn895332search3turn895332search9 | `anomalyco/opencode`, root `package.json`, `version`; OpenCode terminal release listing for Dec. 4, 2026 |
| V2 differs from V1 and uses `.opencode/plugins/` for new local plugins | Official migration documentation. citeturn211635search5 | OpenCode docs, `Migrate from V1`, local-plugin discovery section |
| General is broad and cannot spawn subagents | Official agents and permissions docs. citeturn211635search2turn211635search7 | OpenCode docs, `Agents > Built-ins`; `Permissions > Defaults` |
| Explore is described as non-editing but currently allows shell | Official agents and permissions docs. citeturn211635search2turn211635search7 | OpenCode docs, `Agents > Built-ins`; `Permissions > Defaults` |
| Built-ins can be disabled | Official agents docs. citeturn211635search2 | OpenCode docs, `Agents > Disabled` |
| Native subagents are background child sessions and return `sessionID` immediately | Official tools docs and source. citeturn211635search4turn211635search3 | `services/site/src/docs/content/tools.mdx`, `Subagent`; `packages/core/src/tool/plugin/subagent.ts` |
| The native subagent implementation resolves an agent and checks `subagent` permission | Official source. citeturn211635search3 | `packages/core/src/tool/plugin/subagent.ts`, agent resolution and `Permission.evaluate`/assertion logic |
| V2 plugins can replace a same-name effective tool | Official plugin server docs. citeturn211635search1 | OpenCode docs, `Building plugins > Server`, tool transform registration |
| V2 tool executors receive cancellation signal | Official plugin server docs. citeturn211635search1 | Same page, Promise tool executor section |
| V2 plugin project location is `ctx.location.directory` | Official migration docs. citeturn211635search0 | OpenCode docs, `Migrate plugins from V1`, context API mapping |
| `opencode run` is the supported automation interface | Official CLI docs. citeturn895332search0turn895332search1 | OpenCode docs, `CLI intro > Automation`; `CLI commands > run` |
| Antigravity CLI current release is `1.5.25`, commit `c639628` | Official Google repository release. citeturn405840search0 | `google-antigravity/antigravity-cli`, Releases, `1.5.25` |
| `agy -p` is supported headless execution | Official Google CLI reference. citeturn897588search1 | Antigravity docs, `CLI commands`, global print flags |
| JSON, conversation resume, timeout, sandbox and permission-skip flags are documented | Official Google CLI reference. citeturn897588search1 | Same reference, `--output-format`, `--conversation`, `--print-timeout`, `--sandbox`, `--dangerously-skip-permissions` |
| Custom agents support `mainAgent`, `subagent`, `tools`, `model`, and command policy | Official Google custom-agent docs. citeturn897588search0turn897588search6 | Antigravity docs, `Custom subagents`; `Build plugins`, agent frontmatter table |
| Omitting edit and shell tools is Google's documented method for a read-only custom agent | Official Google plugin docs. citeturn897588search6 | Antigravity docs, `Build plugins`, `tools` field description |
| Antigravity sandbox uses permission-derived filesystem and network restrictions | Official sandbox docs. citeturn897588search3 | Antigravity docs, `Terminal sandbox > Permissions integration` |
| `--sandbox` can have no effect if sandbox support is unavailable | Official CLI and sandbox docs. citeturn897588search1turn897588search3 | Antigravity CLI reference, `--sandbox`; terminal sandbox documentation |
| Headless tool denial can return exit zero, `SUCCESS`, and an empty response | Reproducible issue in Google's official repository. citeturn897588search5 | `google-antigravity/antigravity-cli` issue `#794` |
| Unknown conversation IDs now fail rather than silently creating a new conversation | Official release notes. citeturn405840search0 | Antigravity CLI `1.5.22` release notes, included in `1.5.25` |
| `agy acp` is an official ACP stdio server | Official changelog. citeturn405840search19 | Antigravity changelog, CLI `1.5.0` ACP addition |
| Antigravity auto-update can be disabled with `AGY_CLI_DISABLE_AUTO_UPDATE=true` | Official troubleshooting docs. citeturn405840search1 | Antigravity docs, `CLI troubleshooting > Resolve self-updater locks and failures` |

Several points remain unverified and should stay explicit.

The first unknown is exact asynchronous lifecycle parity. No official OpenCode interface found in this research defines an external-agent adapter that can assume ownership of the native background subagent lifecycle. The proposed blocking plugin therefore does not claim such parity. citeturn211635search4turn211635search1

The second unknown is a documented OpenCode-to-Antigravity ACP client path. Antigravity's ACP server is official, but no official OpenCode documentation reviewed here shows a mechanism for assigning an external ACP server to the built-in `subagent` tool. citeturn405840search19

The third unknown is a native Antigravity provider endpoint suitable for OpenCode's model provider system. No current official Antigravity source reviewed here documents such an endpoint. The plan therefore does not invent one.

The fourth unknown is an official Antigravity installer command that pins an arbitrary exact historical CLI version. Google's public installer documentation gives current-version installers, while official releases provide versioned artifacts. The release gate is consequently `agy --version == 1.5.25`, followed by disabling auto-update. citeturn405840search5turn405840search0turn405840search1

The resulting recommendation is therefore precise: use OpenCode's supported V2 same-name tool override to replace `subagent`, disable the two native agent IDs so the setup fails closed, execute Google's supported headless `agy` interface through two explicit custom-agent profiles, make Explore stricter than OpenCode's current shell-enabled policy by exposing no mutating tools, and retain strict process, JSON, status, empty-response, cancellation, and conversation-ID checks. This replaces the model engine used for General and Explore without maintaining an OpenCode fork. It does not reproduce OpenCode's native asynchronous child-session scheduler, and it should not be described as a complete lifecycle drop-in until that difference is implemented and verified.
