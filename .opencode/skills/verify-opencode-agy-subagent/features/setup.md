# Setup and discovery

The user copies the bridge and profiles into a project and verifies that OpenCode will route General and Explore to Antigravity.

## Sub-features

- `setup-discover` lists the bridge and both Antigravity profiles.
- `setup-provider` confirms General and Explore run on the `antigravity` provider.
- `setup-restart` verifies a fresh server can still delegate.

## How to get to it (user POV)

- Follow the repository [installation steps](../../../../README.md#use-in-a-project).
- Run `opencode debug agents` and `agy -p /agents` in the project. `opencode api plugin.list` shows the bridge as `active`.
- Restart the OpenCode server and submit an Explore delegation.

## Driving it with verify.py

Preconditions: the pinned CLIs, Node.js, ripgrep, and Antigravity sign-in are available.

- **Discover and restart.** Run `"$verify" setup`. Inspect `doctor-agents.json`, `doctor-plugins.json`, and `doctor-agy-agents.json`. Expect `antigravity-subagents`, both `opencode-*` profiles, and `general` and `explore` on `antigravity/gemini-4-neon#medium` and `antigravity/gemini-4-hydrogen#medium`.
- **Delegate after restart.** Check `after-restart.json` for a completed Explore call and `after-restart-child.json` for an `antigravity` child whose answer has `VERIFY_READ_ONLY_C31` from the fixture. Opening a fresh port alone is insufficient.

## Gotchas

- `opencode plugin list` lists only global package plugins, so it never shows the bridge. A cold `opencode api plugin.list` can be empty until the project has loaded, so run `opencode debug agents` first.
- `agy agents` can exit successfully without listing the project profiles. Check the content of `agy -p /agents`.
