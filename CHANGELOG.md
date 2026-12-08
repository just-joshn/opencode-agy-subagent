# Changelog

## 0.1.0

- Route `general` and `explore` from OpenCode `2.4.5` to Antigravity CLI `1.5.26`. OpenCode waits for the result. The project disables the native agents for both roles. Other subagents, such as those from other plugins, still run as OpenCode child sessions.
- Allow General to edit files and run commands under its Antigravity policy. Explore can read and search without file-editing or shell tools. Both roles can search visible workspace files with `search_workspace`, which requires Node.js and ripgrep.
- Run each delegation with session-only Antigravity settings that deny file access outside the workspace and keep Antigravity's protections for sensitive files such as `.env`, regardless of the user's saved permission preset. Run General on `gemini-4-neon-medium` and Explore on `gemini-4-hydrogen-medium` on every call, regardless of the user's saved Antigravity model or a `model` in the call. The result says when a requested model was not used.
- When Antigravity's Gemini quota is exhausted, run General and Explore as OpenCode subagents on the requested model, or on the parent session's model and variant. The result tells the parent agent what happened so it can tell the user.
- Enforce OpenCode’s `subagent` permission before delegation. Return a conversation ID that can be resumed by the same role, OpenCode session, and workspace. Reject blank, unknown, or mismatched IDs.
- Pass delegated prompts as text, including inputs such as `--version` and `/agents`. Reject failed subprocesses, invalid or unsuccessful replies, empty responses, and invalid conversation IDs. Stop delegated processes on cancellation.
- Document installation and discovery. Add a verification skill for setup, delegation, search, continuation, permissions, errors, and cancellation.
- Build and test the project bundle in GitHub Actions. Verify the same tarball before publishing it with checksums to GitHub Releases. Support npm Trusted Publishing once configured.
