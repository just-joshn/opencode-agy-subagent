# Changelog

## 0.1.0

- Run OpenCode `2.4.5`'s `general` and `explore` subagents in Antigravity CLI `1.5.26` through an `antigravity` model provider. OpenCode's own `subagent` tool starts them as child sessions that show in the Subagents tab, stream their answer and Antigravity's tool steps, can be interrupted, and report back with a background result. Continuing a child resumes its Antigravity conversation. Other subagents are unaffected, and removing the plugin restores OpenCode's own agents.
- Allow General to edit files and run commands under its Antigravity policy. Explore can read and search without file-editing or shell tools. Both roles can search visible workspace files with `search_workspace`, which requires Node.js and ripgrep.
- Run each turn with session-only Antigravity settings that deny file access outside the workspace and keep Antigravity's protections for sensitive files such as `.env`, regardless of the user's saved permission preset. Do not retry a failed Antigravity turn.
- List the Antigravity CLI models, with their effort levels as variants, under an **Antigravity (General & Explore)** provider. General defaults to `gemini-4-neon#medium` and Explore to `gemini-4-hydrogen#medium`, and either can be set to another model and effort in the OpenCode config. A `model` in a `subagent` call does not override it, and the result says so. Other agents cannot run on these models.
- When the quota for the agent's Antigravity model is exhausted, run General or Explore in OpenCode on the requested model, or on the parent session's model and variant. The result tells the parent agent what happened so it can tell the user. A child continued while out of quota moves to OpenCode with its transcript.
- Pass delegated prompts as text, including inputs such as `--version` and `/agents`. Fail a turn on a failed subprocess, an unsuccessful or empty reply, or a denied action. Stop delegated processes on interruption.
- Document installation and discovery. Add a verification skill for setup, delegation, search, continuation, permissions, errors, and cancellation.
- Build and test the project bundle in GitHub Actions. Verify the same tarball before publishing it with checksums to GitHub Releases. Support npm Trusted Publishing once configured.
