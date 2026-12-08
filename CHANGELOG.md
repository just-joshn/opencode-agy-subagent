# Changelog

## 0.1.0 (2026-12-07)

- Route OpenCode `general` and `explore` calls to Antigravity CLI `1.5.25` through a project plugin for OpenCode `2.4.5`.
- Allow General to edit workspace files. Limit Explore to read and search tools. Disable native fallback for both agents.
- Return a completed response and a conversation ID for follow-up calls. Reject failed subprocesses, invalid or unsuccessful replies, and empty responses.
