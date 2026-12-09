# opencode-agy-subagent

Run OpenCode's `general` and `explore` subagents in Antigravity CLI. The plugin adds an `antigravity` model provider and runs both agents on it, so OpenCode's own `subagent` tool starts them like any other subagent. Each one is a child session: it shows in the Subagents tab while it runs, streams its answer and Antigravity's tool steps into its transcript, can be interrupted, and the parent receives a `<subagent>` message when it goes idle. Continue a child by passing its `sessionID`. The child resumes its Antigravity conversation. If you continue it with the other agent, OpenCode switches the child's agent, and that agent starts its own Antigravity conversation from the child's transcript, under its own profile and restrictions.

## Use in a project

1. Put OpenCode `2.4.6`, Antigravity CLI `1.5.26`, Node.js 24.12 or later, and ripgrep (`rg`) on your `PATH`. Node runs the search server's TypeScript directly. Sign in to Antigravity with `agy`.
2. Copy `.agents/agents/opencode-general/`, `.agents/agents/opencode-explore/`, `.agents/plugins/local-search/`, and `.opencode/plugins/antigravity-subagents/` into the same paths in your project. OpenCode loads plugins in `.opencode/plugins/` automatically, so your config needs no entry.
3. From your project, run `opencode debug agents` and check that `general` and `explore` use the `antigravity` provider.
4. Run `agy -p /agents` and look for `opencode-general` and `opencode-explore`.

General can edit workspace files. Explore has no file-editing or shell tools, unlike OpenCode's own Explore, which may run shell commands. Both can search visible workspace files with `search_workspace`, which respects ripgrep ignore rules. OpenCode's `subagent` permission controls whether the caller can launch each agent, and `experimental.subagent_depth` applies as it does to other subagents. To restore OpenCode's own General and Explore, delete `.opencode/plugins/antigravity-subagents/` or add `"-antigravity-subagents"` to `plugins` in your config.

Each turn runs with session-only Antigravity settings, whatever your saved Antigravity permission preset. Antigravity's file tools cannot read or write outside the workspace. General's terminal commands run in Antigravity's terminal sandbox, which blocks your home directory outside the workspace but allows reading system files and reading and writing temporary directories. Delegates can also read, but not change, the folders of the skills OpenCode has registered, such as another plugin's instructions installed outside the workspace. Before each turn the plugin lists the workspace's `.env` and `.env.*` files, except `.env.example`, and denies reading them to file tools and terminal commands. A file created during the turn is not covered until the next turn. A turn that Antigravity reports with a denied action fails with the denied tool named, even if Antigravity also replied. OpenCode does not retry a failed Antigravity turn, because a retry would repeat its file edits.

The provider is named **Antigravity (General & Explore)** in the model list, and its models are the Antigravity CLI models with their effort levels as variants. They are for these two agents only. Another agent or a main session on an Antigravity model fails its first turn and says to choose another model.

General defaults to `antigravity/gemini-4-neon#medium` and Explore to `antigravity/gemini-4-hydrogen#medium`. Choose another model and effort as for any OpenCode agent, for example in your project config:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "explore": { "model": "antigravity/gemini-4-hydrogen#high" },
  },
}
```

The configured model applies on every call. A `model` field in a `subagent` call does not change it, and the result says so. If you set General or Explore to a model outside the Antigravity provider, that agent runs in OpenCode as usual. A main session cannot run on these models, including one started with the General agent.

Before starting General or Explore, the plugin reads `agy usage` for the quota group of the agent's model. A reading with quota left is reused for a minute, and an exhausted one until its reset time. A turn that fails on quota clears the reading. If that quota is at 0%, the agent runs in OpenCode instead, on the `model` from the `subagent` call when one is given and on the parent session's model and variant otherwise. The tool result starts with a notice that names the exhausted limit, its reset time, and the model used, and asks the parent agent to tell you. A child continued while out of quota moves to OpenCode with its transcript, and Antigravity's tool steps reach the new model as text. A child that ran in OpenCode stays there.

Other subagents, including agents from other plugins, are unaffected.

## Release

[GitHub Releases](https://github.com/just-joshn/opencode-agy-subagent/releases) provides a project bundle and `SHA256SUMS.txt` for each published version. Verify the tarball with `shasum -a 256 -c SHA256SUMS.txt` and extract it into a temporary directory. The `package/` directory contains the files listed in the installation steps. npm distribution, when enabled, provides the same bundle; it is not an OpenCode `plugins` registry entry.

To prepare a release:

1. Set the next SemVer version in `package.json` and refresh `package-lock.json`. Omit build metadata such as `+build.5`, which npm removes. Add a nonempty `## <version>` section in `CHANGELOG.md`. The release notes end at the next `##` heading outside a fenced code block.
2. Run `npm ci`, `npm test`, `npm run lint`, and `npm run fmt:check`. `npm test` type-checks the TypeScript with `tsc` and then runs the tests. Oxlint lints with type information, and Oxfmt checks the formatting. For a release preview, push a `release/**` branch. The Release workflow uploads the tarball and checksum as an Actions artifact and tests the downloaded tarball with the pinned OpenCode CLI. These checks use local fixtures and do not require model credentials.
3. Merge the version change to `main`. The Release workflow verifies the artifact and publishes that exact tarball to GitHub Releases. It skips a `main` push with an unchanged version. Rerun the original workflow to retry publication from its commit. A manual **Release** dispatch with **Publish** checked uses the current `main` commit. It can resume a draft only if the draft targets that commit. Prereleases do not replace the latest stable GitHub release.

### Enable npm publishing

GitHub Releases works without npm registry credentials. Before enabling the optional npm mirror, publish the first audited tarball under `@justjoshn/opencode-agy-subagent` if the package does not exist and configure its [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/) to allow `npm publish`. Use repository `just-joshn/opencode-agy-subagent`, workflow `release.yml`, and environment `release`. Then set the repository Actions variable `NPM_PUBLISH_ENABLED` to `true` for future releases. The workflow uses OIDC without an npm token. It puts stable releases on `latest` and prereleases on their named channel or `next`.
