# Setup and discovery

The user copies the bridge and profiles into a project and verifies that OpenCode will route General and Explore to Antigravity.

## Sub-features

- `setup-discover` lists the bridge and both Antigravity profiles.
- `setup-provider` confirms General and Explore run on the `antigravity` provider.
- `setup-restart` verifies a fresh server can still delegate.

## How to get to it (user POV)

- Follow the repository [installation steps](../../../../README.md#use-in-a-project).
- Run `opencode debug agents`, `opencode plugin list`, and `agy -p /agents` in the project.
- Restart the OpenCode server and submit an Explore delegation.

## Driving it with verify.py

Preconditions: the pinned CLIs, Node.js, ripgrep, and Antigravity sign-in are available.

- **Discover and restart.** Run `"$verify" setup`. Inspect `doctor-agents.json`, `doctor-plugins.json`, and `doctor-agy-agents.json`. Expect `antigravity-subagents`, both `opencode-*` profiles, and `general` and `explore` on `antigravity/gemini-4-neon#medium` and `antigravity/gemini-4-hydrogen#medium`.
- **Delegate after restart.** Check `after-restart.json` for a completed Explore call and `after-restart-child.json` for an `antigravity` child whose answer has `VERIFY_READ_ONLY_C31` from the fixture. Opening a fresh port alone is insufficient.

## Gotchas

- A cold `opencode plugin list` may appear empty on the pinned version. Follow the documented ordering.
- `agy agents` can exit successfully without listing the project profiles. Check the content of `agy -p /agents`.
