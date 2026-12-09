#!/usr/bin/env node
import { type ExecFileSyncOptions, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

interface Asset {
  readonly name: string;
  readonly digest: string;
}

interface Release {
  readonly tag_name: string;
  readonly draft: boolean;
  readonly target_commitish?: string;
  readonly assets?: readonly Asset[];
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined) fail(`${name} is not set.`);
  return value;
}

const run = (command: string, args: string[], options: ExecFileSyncOptions = {}) =>
  execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    ...options,
  }).toString();

const publish = (command: string, args: string[]) => {
  execFileSync(command, args, { stdio: "inherit" });
};

// `gh api --paginate` prints one JSON array per page with nothing between them.
function pages(output: string): unknown[] {
  const values: unknown[] = [];
  let depth = 0;
  let start = -1;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < output.length; index++) {
    const character = output[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
    } else if (character === "[" || character === "{") {
      if (depth++ === 0) start = index;
    } else if (character === "]" || character === "}") {
      if (--depth === 0) values.push(JSON.parse(output.slice(start, index + 1)));
    }
  }
  return values;
}

if ((process.env.GITHUB_REF ?? "") !== "refs/heads/main") fail("Only main can publish a release.");

const bundle = process.argv[2];
if (bundle === undefined) fail("Usage: node scripts/publish-release.mts <bundle directory>");
const sha256 = required("SHA256");
const tarball = required("TARBALL");
const tag = required("TAG");
const repository = required("GH_REPO");
const commit = required("GITHUB_SHA");
const version = tag.replace(/^v/, "");
process.chdir(bundle);

const bytes = readFileSync(tarball);
if (createHash("sha256").update(bytes).digest("hex") !== sha256) fail(`${tarball}: FAILED`);
writeFileSync("SHA256SUMS.txt", `${sha256}  ${tarball}\n`);

const manifest = JSON.parse(run("tar", ["-xOzf", tarball, "package/package.json"])) as {
  name?: unknown;
  version?: unknown;
  repository?: { url?: unknown };
};
if (
  manifest.version !== version ||
  manifest.repository?.url !== `git+https://github.com/${repository}.git` ||
  typeof manifest.name !== "string"
) {
  fail(`${tarball} is not version ${version} of ${repository}.`);
}
const name = manifest.name;

const refs = run("git", [
  "ls-remote",
  `https://github.com/${repository}.git`,
  `refs/tags/${tag}`,
  `refs/tags/${tag}^{}`,
]);
let direct = "";
let peeled = "";
for (const line of refs.split("\n").filter(Boolean)) {
  const sha = line.split(/\s+/)[0] ?? "";
  if (line.endsWith("^{}")) peeled = sha;
  else direct = sha;
}
const tagSha = peeled || direct;
if (tagSha !== "" && tagSha !== commit) fail(`${tag} already points to ${tagSha}, not ${commit}.`);

const releases = pages(
  run("gh", ["api", "--paginate", `repos/${repository}/releases`]),
).flat() as Release[];
const release = releases.find(({ tag_name }) => tag_name === tag);
if (release) {
  if (!release.draft) {
    const same = release.assets?.some(
      (asset) => asset.name === tarball && asset.digest === `sha256:${sha256}`,
    );
    if (tagSha === commit && same) {
      console.log(`${tag} already contains the verified tarball.`);
      process.exit(0);
    }
    fail(`${tag} is already published with a different commit or asset.`);
  }
  if (release.target_commitish !== commit) fail(`Draft ${tag} targets another commit.`);
  publish("gh", ["release", "upload", tag, tarball, "SHA256SUMS.txt", "--clobber"]);
} else {
  const args = [
    "release",
    "create",
    tag,
    tarball,
    "SHA256SUMS.txt",
    "--draft",
    "--target",
    commit,
    "--title",
    tag,
    "--notes-file",
    "release-notes.md",
  ];
  if (process.env.PRERELEASE === "true") args.push("--prerelease");
  publish("gh", args);
}

if (process.env.NPM_PUBLISH_ENABLED === "true") {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const status = run("curl", [
    "-sS",
    "--max-time",
    "30",
    "-w",
    "%{http_code}",
    "-o",
    "registry-release.json",
    url,
  ]);
  if (status === "404") {
    publish("npm", ["publish", `./${tarball}`, "--ignore-scripts", "--tag", required("DIST_TAG")]);
  } else if (status === "200") {
    const published = (
      JSON.parse(readFileSync("registry-release.json", "utf8")) as {
        dist?: { integrity?: unknown };
      }
    ).dist?.integrity;
    if (typeof published !== "string")
      fail(`The npm registry returned no integrity for ${name}@${version}.`);
    if (published !== `sha512-${createHash("sha512").update(bytes).digest("base64")}`) {
      fail(`${name}@${version} is on npm with different bytes.`);
    }
    console.log(`${name}@${version} already contains the verified tarball.`);
  } else {
    fail(`npm registry lookup returned HTTP ${status}.`);
  }
}

publish("gh", [
  "release",
  "edit",
  tag,
  "--draft=false",
  `--latest=${process.env.PRERELEASE !== "true"}`,
]);
