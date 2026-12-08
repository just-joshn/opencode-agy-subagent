# Changelog

## 0.1.0

- Route `general` and `explore` from OpenCode `2.4.5` to Antigravity CLI `1.5.25`. OpenCode waits for the result. The project disables native fallback for both roles.
- Allow General to edit files and run commands under its Antigravity policy. Explore can read and search without file-editing or shell tools. Both roles can search visible workspace files with `search_workspace`, which requires Node.js and ripgrep.
- Enforce OpenCode’s `subagent` permission before delegation. Return a conversation ID that can be resumed by the same role, OpenCode session, and workspace. Reject blank, unknown, or mismatched IDs.
- Pass delegated prompts as text, including inputs such as `--version` and `/agents`. Reject failed subprocesses, invalid or unsuccessful replies, empty responses, and invalid conversation IDs. Stop delegated processes on cancellation.
- Document installation and discovery. Add a verification skill for setup, delegation, search, continuation, permissions, errors, and cancellation.
- Build and test the project bundle in GitHub Actions. Verify the same tarball before publishing it with checksums to GitHub Releases. Support npm Trusted Publishing once configured.
