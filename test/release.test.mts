import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

const planner = fileURLToPath(new URL("../scripts/release.mts", import.meta.url));
const publisher = fileURLToPath(new URL("../scripts/publish-release.mts", import.meta.url));
const project = "just-joshn/opencode-agy-subagent";
const revision = "a".repeat(40);

function scratch(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "agy-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("only a version change or explicit main dispatch can publish", (t) => {
  const cwd = scratch(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const plan = ({ ref = "main", event = "push", before = "", requested = "" } = {}): Record<
    string,
    unknown
  > =>
    JSON.parse(
      execFileSync(process.execPath, [planner, "plan"], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: "",
          GITHUB_REF: `refs/heads/${ref}`,
          GITHUB_EVENT_NAME: event,
          BEFORE: before,
          RELEASE_REQUESTED: requested,
        },
      }),
    );
  const setVersion = (version: string) => {
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(cwd, "CHANGELOG.md"), `# Changelog\n\n## ${version}\n\n- Release notes.\n`);
  };

  git("init", "-q");
  const commit = (...args: string[]) =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      ...args,
    );
  commit("--allow-empty", "-qm", "Before adding the package");
  const beforePackage = git("rev-parse", "HEAD");
  setVersion("0.1.0");
  git("add", "package.json", "CHANGELOG.md");
  commit("-qm", "Previous version");
  const before = git("rev-parse", "HEAD");
  assert.equal(plan({ before: beforePackage }).publish, true);
  assert.equal(plan({ before }).build, false);
  assert.equal(plan({ event: "workflow_dispatch" }).publish, false);
  assert.equal(plan({ event: "workflow_dispatch", requested: "true" }).publish, true);
  assert.equal(
    plan({ ref: "release/v0.1.0", event: "workflow_dispatch", requested: "true" }).publish,
    false,
  );

  setVersion("0.2.0-rc.1");
  assert.deepEqual(plan({ before }), {
    build: true,
    publish: true,
    version: "0.2.0-rc.1",
    tag: "v0.2.0-rc.1",
    prerelease: true,
    dist_tag: "rc",
  });
  assert.equal(plan({ ref: "release/v0.2.0", before }).publish, false);
  setVersion("0.2.0-1");
  assert.equal(plan({ before }).dist_tag, "next");
  setVersion("0.2.0-latest.1");
  assert.equal(plan({ before }).dist_tag, "next");
  assert.equal(plan({ before: "0".repeat(40) }).publish, true);
  const invalid = spawnSync(process.execPath, [planner, "plan"], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_NAME: "push",
      BEFORE: "HEAD",
    },
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Expected a commit SHA for the previous revision/);
});

test("invalid versions and missing or duplicate changelog notes fail planning", (t) => {
  const cwd = scratch(t);
  const plan = () => spawnSync(process.execPath, [planner, "plan"], { cwd, encoding: "utf8" });
  writeFileSync(join(cwd, "package.json"), '{"version":"0.1.0-01"}');
  assert.match(plan().stderr, /Invalid release version/);
  writeFileSync(join(cwd, "package.json"), '{"version":1}');
  assert.match(plan().stderr, /Invalid release version/);

  writeFileSync(join(cwd, "package.json"), '{"version":"0.1.0"}');
  for (const changelog of [
    "## 0.2.0\n- Other version",
    "## 0.1.0\n",
    "## 0.1.0\n- One\n## 0.1.0\n- Two",
    "##\n- An untitled section is not release notes.",
  ]) {
    writeFileSync(join(cwd, "CHANGELOG.md"), changelog);
    const result = plan();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /exactly one nonempty section/);
  }
});

test("build metadata fails planning and packing before npm drops it", (t) => {
  const cwd = scratch(t);
  writeFileSync(
    join(cwd, "package.json"),
    '{"name":"fixture-pkg","version":"0.2.0+build.5","files":["CHANGELOG.md"]}',
  );
  writeFileSync(join(cwd, "CHANGELOG.md"), "## 0.2.0+build.5\n- Notes.\n");
  for (const args of [["plan"], ["pack", "out"]]) {
    const result = spawnSync(process.execPath, [planner, ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /build metadata "\+build\.5"/);
  }
});

test("packing preserves fenced release notes and appends the verified bundle to workflow outputs", (t) => {
  const cwd = scratch(t);
  writeFileSync(
    join(cwd, "package.json"),
    '{"name":"fixture-pkg","version":"0.1.0","files":["CHANGELOG.md"]}',
  );
  const notes = [
    "Configuration with comments:",
    "",
    "```sh",
    "## Set up the project",
    "printf '%s\\n' ready",
    "```",
    "",
    "~~~~md",
    "## 0.1.0",
    "```",
    "## Still code",
    "~~~~",
    "",
    "This paragraph belongs to 0.1.0.",
    "    ## indented code, not a heading",
  ].join("\n");
  const changelog = [
    "# Changelog",
    "",
    "## Unreleased",
    "",
    "```",
    "## 0.1.0",
    "```",
    "",
    "## 0.1.0 ##",
    "",
    notes,
    "",
    "##   0.0.9",
    "",
    "Older notes.",
    "",
  ].join("\n");
  writeFileSync(join(cwd, "CHANGELOG.md"), changelog);
  const output = join(cwd, "github-output");
  writeFileSync(output, "previous=value\n");
  const result = spawnSync(process.execPath, [planner, "pack", "out"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_RUN_ATTEMPT: "2" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, "out/release-notes.md"), "utf8"), `${notes}\n`);
  const tarball = "fixture-pkg-0.1.0.tgz";
  const sha256 = createHash("sha256")
    .update(readFileSync(join(cwd, "out", tarball)))
    .digest("hex");
  assert.equal(readFileSync(join(cwd, "out/SHA256SUMS.txt"), "utf8"), `${sha256}  ${tarball}\n`);
  assert.deepEqual(JSON.parse(result.stdout), { tarball, sha256, artifact: "release-2" });
  assert.deepEqual(
    readFileSync(output, "utf8").trimEnd().split("\n").sort(),
    [`tarball=${tarball}`, `sha256=${sha256}`, "artifact=release-2", "previous=value"].sort(),
  );
  const local = spawnSync(process.execPath, [planner, "pack", "local"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_RUN_ATTEMPT: undefined },
  });
  assert.equal(local.status, 0, local.stderr);
  assert.equal(JSON.parse(local.stdout).artifact, "release-local");
});

test("the release CLI reports usage for an unknown command or missing pack destination", (t) => {
  const cwd = scratch(t);
  writeFileSync(join(cwd, "package.json"), '{"version":"0.1.0"}');
  for (const [args, usage] of [
    [["publish"], /Usage: node scripts\/release\.mts <plan \| pack destination>/],
    [["pack"], /Usage: node scripts\/release\.mts pack <destination>/],
  ] as const) {
    const result = spawnSync(process.execPath, [planner, ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, usage);
  }
});

test("packing rejects a different version or a tarball outside the bundle", (t) => {
  const cwd = scratch(t);
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(cwd, "package.json"), '{"name":"fixture-pkg","version":"0.1.0"}');
  writeFileSync(join(cwd, "CHANGELOG.md"), "## 0.1.0\n- Notes.\n");
  writeFileSync(
    join(bin, "npm"),
    `#!${process.execPath}\nconsole.log(process.env.FIXTURE_PACK)\n`,
    { mode: 0o700 },
  );
  writeFileSync(join(cwd, "github-output"), "");
  for (const pack of [
    { filename: "fixture-pkg-0.2.0.tgz", version: "0.2.0" },
    { filename: "../fixture-pkg-0.1.0.tgz", version: "0.1.0" },
  ]) {
    const result = spawnSync(process.execPath, [planner, "pack", "out"], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        FIXTURE_PACK: JSON.stringify([pack]),
        GITHUB_OUTPUT: join(cwd, "github-output"),
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /packed tarball does not match the release manifest/);
    assert.equal(readFileSync(join(cwd, "github-output"), "utf8"), "");
  }
});

function publicationFixture(t: TestContext, version = "0.1.0") {
  const cwd = scratch(t);
  const bin = join(cwd, "bin");
  const log = join(cwd, "calls.jsonl");
  const tag = `v${version}`;
  const tarball = `justjoshn-opencode-agy-subagent-${version}.tgz`;
  mkdirSync(bin);
  mkdirSync(join(cwd, "package"));
  writeFileSync(
    join(cwd, "package/package.json"),
    JSON.stringify({
      name: "@justjoshn/opencode-agy-subagent",
      version,
      repository: { url: `git+https://github.com/${project}.git` },
    }),
  );
  writeFileSync(join(cwd, "release-notes.md"), "- Release notes.\n");
  execFileSync("tar", ["-czf", tarball, "package"], { cwd });
  const bytes = readFileSync(join(cwd, tarball));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const fake = `#!${process.execPath}
const fs = require("node:fs")
const command = require("node:path").basename(process.argv[1])
const args = process.argv.slice(2)
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify([command, ...args]) + "\\n")
if (command === "git") {
  if (process.env.FIXTURE_TAG_SHA) console.log(process.env.FIXTURE_TAG_SHA + "\\trefs/tags/" + process.env.TAG)
  if (process.env.FIXTURE_PEELED_SHA) console.log(process.env.FIXTURE_PEELED_SHA + "\\trefs/tags/" + process.env.TAG + "^{}")
}
if (command === "gh" && args[0] === "api") {
  const pages = JSON.parse(process.env.FIXTURE_RELEASES)
  console.log(args.includes("--slurp") ? JSON.stringify(pages) : pages.map((page) => JSON.stringify(page)).join(""))
}
if (command === "curl") {
  fs.writeFileSync(args[args.indexOf("-o") + 1], process.env.FIXTURE_REGISTRY)
  process.stdout.write(process.env.FIXTURE_STATUS)
}
`;
  for (const name of ["git", "gh", "curl", "npm"])
    writeFileSync(join(bin, name), fake, { mode: 0o700 });
  const invoke = (overrides: Record<string, string | undefined> = {}, args = [cwd]) => {
    writeFileSync(log, "");
    const result = spawnSync(process.execPath, [publisher, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        FIXTURE_LOG: log,
        GITHUB_REF: "refs/heads/main",
        GITHUB_SHA: revision,
        GH_REPO: project,
        TARBALL: tarball,
        SHA256: hash,
        TAG: tag,
        PRERELEASE: "false",
        DIST_TAG: "latest",
        NPM_PUBLISH_ENABLED: "false",
        FIXTURE_TAG_SHA: "",
        FIXTURE_PEELED_SHA: "",
        FIXTURE_RELEASES: "[[]]",
        FIXTURE_STATUS: "404",
        FIXTURE_REGISTRY: "{}",
        ...overrides,
      },
    });
    const calls: string[][] = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { ...result, calls };
  };
  return { invoke, tarball, hash, bytes };
}

test("publishes the verified asset through a draft and only mirrors npm when enabled", (t) => {
  const { invoke, tarball } = publicationFixture(t);
  for (const enabled of ["false", "true"]) {
    const result = invoke({ NPM_PUBLISH_ENABLED: enabled });
    assert.equal(result.status, 0, result.stderr);
    const calls = result.calls.filter(([command, action]) => command !== "git" && action !== "api");
    assert.deepEqual(calls[0].slice(0, 7), [
      "gh",
      "release",
      "create",
      "v0.1.0",
      tarball,
      "SHA256SUMS.txt",
      "--draft",
    ]);
    assert.deepEqual(calls.at(-1), [
      "gh",
      "release",
      "edit",
      "v0.1.0",
      "--draft=false",
      "--latest=true",
    ]);
    assert.deepEqual(
      calls.filter(([command]) => command === "npm"),
      enabled === "true"
        ? [["npm", "publish", `./${tarball}`, "--ignore-scripts", "--tag", "latest"]]
        : [],
    );
  }
});

test("release retry rejects a wrong digest, branch, or tag and skips an identical published release", (t) => {
  const { invoke, tarball, hash } = publicationFixture(t);
  const rejected: Record<string, string>[] = [
    { SHA256: "b".repeat(64) },
    { GITHUB_REF: "refs/heads/release/v0.1.0" },
    { FIXTURE_TAG_SHA: "b".repeat(40) },
  ];
  for (const overrides of rejected) {
    const result = invoke(overrides);
    assert.notEqual(result.status, 0);
    assert.ok(
      result.calls.every(([command]) => command === "git"),
      JSON.stringify(result.calls),
    );
  }
  const released = invoke({
    FIXTURE_TAG_SHA: "b".repeat(40),
    FIXTURE_PEELED_SHA: revision,
    FIXTURE_RELEASES: JSON.stringify([
      [{ tag_name: "v0.0.9", name: 'Older release ["stable"]' }],
      [{ tag_name: "v0.1.0", draft: false, assets: [{ name: tarball, digest: `sha256:${hash}` }] }],
    ]),
  });
  assert.equal(released.status, 0, released.stderr);
  assert.match(released.stdout, /already contains the verified tarball/);
  assert.deepEqual(
    released.calls.map(([command, action]) => [command, action]),
    [
      ["git", "ls-remote"],
      ["gh", "api"],
    ],
  );
});

test("a draft retries with the same asset and stays unpublished if npm fails", (t) => {
  const { invoke, tarball } = publicationFixture(t);
  const result = invoke({
    NPM_PUBLISH_ENABLED: "true",
    FIXTURE_RELEASES: JSON.stringify([
      [{ tag_name: "v0.1.0", draft: true, target_commitish: revision }],
    ]),
    FIXTURE_STATUS: "503",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /npm registry lookup returned HTTP 503/);
  assert.deepEqual(
    result.calls.filter(([command, action]) => command === "gh" && action === "release"),
    [["gh", "release", "upload", "v0.1.0", tarball, "SHA256SUMS.txt", "--clobber"]],
  );
});

test("a prerelease publishes under its npm channel without replacing GitHub latest", (t) => {
  const { invoke, tarball } = publicationFixture(t, "0.2.0-rc.1");
  const tag = "v0.2.0-rc.1";
  const result = invoke({ PRERELEASE: "true", DIST_TAG: "rc", NPM_PUBLISH_ENABLED: "true" });
  assert.equal(result.status, 0, result.stderr);
  const create = result.calls.find(
    ([command, action, verb]) => command === "gh" && action === "release" && verb === "create",
  );
  assert.equal(create?.[3], tag);
  assert.ok(create?.includes("--prerelease"));
  assert.deepEqual(
    result.calls.filter(([command]) => command === "npm"),
    [["npm", "publish", `./${tarball}`, "--ignore-scripts", "--tag", "rc"]],
  );
  assert.deepEqual(result.calls.at(-1), [
    "gh",
    "release",
    "edit",
    tag,
    "--draft=false",
    "--latest=false",
  ]);
});

test("a retry promotes the GitHub draft without republishing matching npm bytes", (t) => {
  const { invoke, bytes } = publicationFixture(t);
  const result = invoke({
    NPM_PUBLISH_ENABLED: "true",
    FIXTURE_RELEASES: JSON.stringify([
      [{ tag_name: "v0.1.0", draft: true, target_commitish: revision }],
    ]),
    FIXTURE_STATUS: "200",
    FIXTURE_REGISTRY: JSON.stringify({
      dist: { integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` },
    }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /@justjoshn\/opencode-agy-subagent@0\.1\.0 already contains the verified tarball/,
  );
  assert.deepEqual(
    result.calls.filter(([command]) => command === "npm"),
    [],
  );
  assert.deepEqual(result.calls.at(-1), [
    "gh",
    "release",
    "edit",
    "v0.1.0",
    "--draft=false",
    "--latest=true",
  ]);
});

test("a retry leaves the GitHub draft unpublished when npm integrity disagrees or is missing", (t) => {
  const { invoke, tarball } = publicationFixture(t);
  for (const [registry, error] of [
    [
      {
        dist: {
          integrity: `sha512-${createHash("sha512").update("different tarball").digest("base64")}`,
        },
      },
      /is on npm with different bytes/,
    ],
    [{}, /registry returned no integrity/],
  ] as const) {
    const result = invoke({
      NPM_PUBLISH_ENABLED: "true",
      FIXTURE_RELEASES: JSON.stringify([
        [{ tag_name: "v0.1.0", draft: true, target_commitish: revision }],
      ]),
      FIXTURE_STATUS: "200",
      FIXTURE_REGISTRY: JSON.stringify(registry),
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(
      result.calls.filter(
        ([command, action]) => command === "npm" || (command === "gh" && action === "release"),
      ),
      [["gh", "release", "upload", "v0.1.0", tarball, "SHA256SUMS.txt", "--clobber"]],
    );
  }
});

test("publication refuses a draft targeting another commit or a published asset with different bytes", (t) => {
  const { invoke, tarball } = publicationFixture(t);
  for (const [release, error] of [
    [{ draft: true, target_commitish: "b".repeat(40) }, /Draft v0\.1\.0 targets another commit/],
    [
      { draft: false, assets: [{ name: tarball, digest: `sha256:${"b".repeat(64)}` }] },
      /already published with a different commit or asset/,
    ],
    [{ draft: false }, /already published with a different commit or asset/],
  ] as const) {
    const result = invoke({
      FIXTURE_TAG_SHA: revision,
      FIXTURE_RELEASES: JSON.stringify([[{ tag_name: "v0.1.0", ...release }]]),
      NPM_PUBLISH_ENABLED: "true",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(
      result.calls.map(([command, action]) => [command, action]),
      [
        ["git", "ls-remote"],
        ["gh", "api"],
      ],
    );
  }
});

test("publication rejects missing workflow inputs and a bundle for another release", (t) => {
  const { invoke } = publicationFixture(t);
  for (const [result, error] of [
    [invoke({ GITHUB_REF: undefined }), /Only main can publish a release/],
    [invoke({}, []), /Usage: node scripts\/publish-release\.mts <bundle directory>/],
    [invoke({ SHA256: undefined }), /SHA256 is not set/],
    [invoke({ TAG: "v0.2.0" }), /is not version 0\.2\.0/],
    [
      invoke({ GH_REPO: "example/another-project" }),
      /is not version 0\.1\.0 of example\/another-project/,
    ],
  ] as const) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(result.calls, []);
  }
});
