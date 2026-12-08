# opencode-agy-subagent

Run OpenCode's `general` and `explore` subagents in Antigravity CLI. The plugin adds an `antigravity` model provider and runs both agents on it, so OpenCode's own `subagent` tool starts them like any other subagent. Each one is a child session: it shows in the Subagents tab while it runs, streams its answer and Antigravity's tool steps into its transcript, can be interrupted, and reports back to the parent with a background result. Continue a child by passing its `sessionID` to the same agent. The child resumes its Antigravity conversation.

## Use in a project

1. Put OpenCode `2.4.5`, Antigravity CLI `1.5.26`, Node.js, and ripgrep (`rg`) on your `PATH`. Sign in to Antigravity with `agy`.
2. Copy `.agents/agents/opencode-general/`, `.agents/agents/opencode-explore/`, `.agents/plugins/local-search/`, and `.opencode/plugins/antigravity-subagents/` into the same paths in your project. Add the plugin entry from [`opencode.jsonc`](opencode.jsonc) to your project config.
3. From your project, run `opencode debug agents` and check that `general` and `explore` use the `antigravity` provider. Then run `opencode plugin list` and look for `antigravity-subagents`.
4. Run `agy -p /agents` and look for `opencode-general` and `opencode-explore`.

General can edit workspace files. Explore has no file-editing or shell tools. Both can search visible workspace files with `search_workspace`, which respects ripgrep ignore rules. OpenCode's `subagent` permission controls whether the caller can launch each agent, and `experimental.subagent_depth` applies as it does to other subagents. Removing the plugin restores OpenCode's own General and Explore.

Each turn runs with session-only Antigravity settings, whatever your saved Antigravity permission preset. Reads and writes outside the workspace are denied, and Antigravity's protection for sensitive files such as `.env` stays on. A denied action fails the turn with the denied tool named. OpenCode does not retry a failed Antigravity turn, because a retry would repeat its file edits.

General always runs `gemini-4-neon-medium` and Explore always runs `gemini-4-hydrogen-medium`. The provider passes the model on every call, so neither your saved Antigravity model nor a `model` field in the `subagent` call changes it. Changing either model takes a plugin update. When a call includes `model`, the result says that Antigravity ran its own model instead.

Before starting General or Explore, the plugin reads `agy usage`. A reading with quota left is reused for a minute, and an exhausted one until its reset time. A turn that fails on quota clears the reading. If the Gemini quota is at 0%, the task runs as a hidden copy of OpenCode's own General or Explore. It uses the `model` from the `subagent` call when one is given, and the parent session's model and variant otherwise. The tool result starts with a notice that names the exhausted limit, its reset time, and the model used, and asks the parent agent to tell you. Continuing an Antigravity child while out of quota moves it to OpenCode with its transcript. Antigravity's tool steps reach the new model as text.

Other subagents, including agents from other plugins, are unaffected. The `antigravity` models also appear in the model picker. They are meant for these two agents.

## Release

[GitHub Releases](https://github.com/just-joshn/opencode-agy-subagent/releases) provides a project bundle and `SHA256SUMS.txt` for each published version. Verify the tarball with `shasum -a 256 -c SHA256SUMS.txt` and extract it into a temporary directory. The `package/` directory contains the files listed in the installation steps. Merge `opencode.jsonc` rather than replacing an existing project config. npm distribution, when enabled, provides the same bundle; it is not an OpenCode `plugins` registry entry.

To prepare a release:

1. Set the next SemVer version in `package.json` and refresh `package-lock.json`. Omit build metadata such as `+build.5`, which npm removes. Add a nonempty `## <version>` section in `CHANGELOG.md`. The release notes end at the next `##` heading outside a fenced code block.
2. Run `npm ci` and `npm test`. For a release preview, push a `release/**` branch. The Release workflow uploads the tarball and checksum as an Actions artifact and tests the downloaded tarball with the pinned OpenCode CLI. These checks use local fixtures and do not require model credentials.
3. Merge the version change to `main`. The Release workflow verifies the artifact and publishes that exact tarball to GitHub Releases. It skips a `main` push with an unchanged version. Rerun the original workflow to retry publication from its commit. A manual **Release** dispatch with **Publish** checked uses the current `main` commit. It can resume a draft only if the draft targets that commit. Prereleases do not replace the latest stable GitHub release.

### Enable npm publishing

GitHub Releases works without npm registry credentials. Before enabling the optional npm mirror, publish the first audited tarball under `@justjoshn/opencode-agy-subagent` if the package does not exist and configure its [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) to allow `npm publish`. Use repository `just-joshn/opencode-agy-subagent`, workflow `release.yml`, and environment `release`. Then set the repository Actions variable `NPM_PUBLISH_ENABLED` to `true` for future releases. The workflow uses OIDC without an npm token. It puts stable releases on `latest` and prereleases on their named channel or `next`.
