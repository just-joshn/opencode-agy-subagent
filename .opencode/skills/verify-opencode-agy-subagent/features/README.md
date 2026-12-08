# OpenCode–Antigravity verification map

Use [the verification skill](../SKILL.md) to launch and check the fixture. Run `"$verify" all` for the full map. Read the matched feature page for its entry points and proof requirements.

| Feature | Command | User-visible result |
| --- | --- | --- |
| [Setup and discovery](setup.md) | `"$verify" setup` | Installed profiles and the bridge load; native agents are absent; delegation still works after restart. |
| [Delegate work](delegation.md) | `"$verify" delegation` | General edits and runs commands; Explore reads without editing or using a terminal; neither delegates recursively. |
| [Search the workspace](search.md) | `"$verify" search` | Both roles find a file by literal contents without a known path or terminal command. |
| [Continue a conversation](conversations.md) | `"$verify" conversations` | Both roles recall previous work and preserve their IDs across restart; independent calls stay distinct. |
| [Permissions and failure reporting](safeguards.md) | `"$verify" safeguards` | Denials prevent delegation, approvals allow it, and invalid requests or failed replies remain errors. |
| [Cancel a delegation](cancellation.md) | `"$verify" cancellation` | A live interrupt stops delegated work and leaves the OpenCode server available. |

Start from the seeded workspace and a passing Doctor. Check the recorded events and side effects for every entry point driven. Keep boundary-only, blocked, and live results separate. Do not infer sandbox confinement, web search availability, or platform support from a green local run.
