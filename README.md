# opencode-agy-subagent

Run OpenCode's `general` and `explore` delegations through Antigravity CLI. OpenCode waits for each delegation and returns the answer and an Antigravity conversation ID. Pass that ID as `sessionID` with the same agent in the same OpenCode session. For IDs issued before the bridge recorded conversation ownership, start a new delegation.

## Use in a project

1. Put OpenCode `2.4.5`, Antigravity CLI `1.5.26`, Node.js, and ripgrep (`rg`) on your `PATH`. Sign in to Antigravity with `agy`.
2. Copy `.agents/agents/opencode-general/`, `.agents/agents/opencode-explore/`, `.agents/plugins/local-search/`, and `.opencode/plugins/antigravity-subagents/` into the same paths in your project. Merge the entries in [`opencode.jsonc`](opencode.jsonc) into your project config.
3. From your project, run `opencode debug agents` to initialize the project on the OpenCode service. Verify that `general` and `explore` are absent. Then run `opencode plugin list` and look for `antigravity-subagents`.
4. Run `agy -p /agents` and look for `opencode-general` and `opencode-explore`.

General can edit workspace files. Explore has no file-editing or shell tools. Both can search visible workspace files with `search_workspace`, which respects ripgrep ignore rules. OpenCode's `subagent` permission controls whether the caller can launch each agent. The project config disables both native agents.

Each delegation runs with session-only Antigravity settings, whatever your saved Antigravity permission preset. Reads and writes outside the workspace are denied, and Antigravity's protection for sensitive files such as `.env` stays on. A denied action makes the delegation fail with the denied tool named.

General always runs `gemini-4-neon-medium` and Explore always runs `gemini-4-hydrogen-medium` in Antigravity. The bridge passes the model on every call, so neither your saved Antigravity model nor a `model` field in the `subagent` call changes it. Changing either model takes a plugin update. When a call includes `model`, the result says that Antigravity ran its own model instead.

If an Antigravity call fails and `agy usage` shows the Gemini quota at 0%, the task runs as an OpenCode subagent instead. It uses the `model` from the `subagent` call when one is given, and the parent session's model and variant otherwise. The OpenCode subagent is a hidden copy of OpenCode's own General or Explore. The tool result starts with a notice that names the exhausted limit, its reset time, and the model used, and asks the parent agent to tell you. Continuing that session stays in OpenCode. An Antigravity conversation cannot continue in OpenCode, so continuing one while out of quota fails with that explanation. Other failures, such as a denied action, stay errors.

Other subagents, including agents from other plugins, still run as OpenCode child sessions. A General or Explore delegation creates no OpenCode child session. Its transcript stays in Antigravity under the returned conversation ID.

## Release

[GitHub Releases](https://github.com/just-joshn/opencode-agy-subagent/releases) provides a project bundle and `SHA256SUMS.txt` for each published version. Verify the tarball with `shasum -a 256 -c SHA256SUMS.txt` and extract it into a temporary directory. The `package/` directory contains the files listed in the installation steps. Merge `opencode.jsonc` rather than replacing an existing project config. npm distribution, when enabled, provides the same bundle; it is not an OpenCode `plugins` registry entry.

To prepare a release:

1. Set the next SemVer version in `package.json` and refresh `package-lock.json`. Omit build metadata such as `+build.5`, which npm removes. Add a nonempty `## <version>` section in `CHANGELOG.md`. The release notes end at the next `##` heading outside a fenced code block.
2. Run `npm ci` and `npm test`. For a release preview, push a `release/**` branch. The Release workflow uploads the tarball and checksum as an Actions artifact and tests the downloaded tarball with the pinned OpenCode CLI. These checks use local fixtures and do not require model credentials.
3. Merge the version change to `main`. The Release workflow verifies the artifact and publishes that exact tarball to GitHub Releases. It skips a `main` push with an unchanged version. Rerun the original workflow to retry publication from its commit. A manual **Release** dispatch with **Publish** checked uses the current `main` commit. It can resume a draft only if the draft targets that commit. Prereleases do not replace the latest stable GitHub release.

### Enable npm publishing

GitHub Releases works without npm registry credentials. Before enabling the optional npm mirror, publish the first audited tarball under `@justjoshn/opencode-agy-subagent` if the package does not exist and configure its [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) to allow `npm publish`. Use repository `just-joshn/opencode-agy-subagent`, workflow `release.yml`, and environment `release`. Then set the repository Actions variable `NPM_PUBLISH_ENABLED` to `true` for future releases. The workflow uses OIDC without an npm token. It puts stable releases on `latest` and prereleases on their named channel or `next`.
