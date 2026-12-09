import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const version = manifest.version;
const semver =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const match = typeof version === "string" && semver.exec(version);
if (!match || match[4]?.split(".").some((id) => /^0\d+$/.test(id))) {
  throw new Error(`Invalid release version: ${version}`);
}
if (match[5]) {
  throw new Error(
    `Release version ${version} has build metadata "+${match[5]}". ` +
      "npm removes build metadata. Use a version without it in package.json and CHANGELOG.md.",
  );
}

const tag = `v${version}`;
const prerelease = Boolean(match[4]);
let distTag = "latest";
if (prerelease) {
  const channel = match[4].split(".")[0];
  const validChannel =
    /^[a-zA-Z][0-9a-zA-Z-]*$/.test(channel) && !/^(?:latest|v?\d+|v?x)$/i.test(channel);
  distTag = validChannel ? channel : "next";
}

interface Section {
  readonly title: string;
  readonly lines: string[];
}

function changelogNotes(): string {
  const sections: Section[] = [];
  let fenceEnd: RegExp | undefined;
  for (const line of readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/)) {
    if (fenceEnd) {
      if (fenceEnd.test(line)) fenceEnd = undefined;
    } else {
      const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line)?.[1];
      const heading = /^ {0,3}##(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
      if (fence) {
        fenceEnd = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
      } else if (heading) {
        sections.push({ title: heading[1] ?? "", lines: [] });
        continue;
      }
    }
    sections.at(-1)?.lines.push(line);
  }
  const matching = sections.filter((section) => section.title === version);
  const notes = matching[0]?.lines.join("\n").trim();
  if (matching.length !== 1 || !notes) {
    throw new Error(
      `CHANGELOG.md must contain exactly one nonempty section titled "## ${version}"`,
    );
  }
  return `${notes}\n`;
}

function output(values: Record<string, string | boolean>) {
  console.log(JSON.stringify(values));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      Object.entries(values)
        .map(([key, value]) => `${key}=${value}\n`)
        .join(""),
    );
  }
}

function previousVersion(before: string | undefined): string | undefined {
  if (!before || /^0+$/.test(before)) return undefined;
  if (!/^[a-f0-9]{40}$/.test(before))
    throw new Error("Expected a commit SHA for the previous revision");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  if (!git("ls-tree", before, "--", "package.json")) return undefined;
  return JSON.parse(git("show", `${before}:package.json`)).version;
}

function plan() {
  changelogNotes();
  const { GITHUB_REF, GITHUB_EVENT_NAME, BEFORE, RELEASE_REQUESTED } = process.env;
  const onMain = GITHUB_REF === "refs/heads/main";
  const versionPush = onMain && GITHUB_EVENT_NAME === "push";
  const dispatch =
    onMain && GITHUB_EVENT_NAME === "workflow_dispatch" && RELEASE_REQUESTED === "true";
  const unchanged = versionPush && previousVersion(BEFORE) === version;
  output({
    build: !unchanged,
    publish: dispatch || (versionPush && !unchanged),
    version,
    tag,
    prerelease,
    dist_tag: distTag,
  });
}

function pack(destination: string | undefined) {
  if (!destination) throw new Error("Usage: node scripts/release.mts pack <destination>");
  const notes = changelogNotes();
  const directory = resolve(destination);
  mkdirSync(directory, { recursive: true });
  const [{ filename, version: packedVersion }]: { filename: string; version: string }[] =
    JSON.parse(
      execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], {
        encoding: "utf8",
      }),
    );
  if (basename(filename) !== filename || packedVersion !== version) {
    throw new Error("The packed tarball does not match the release manifest");
  }
  const sha256 = createHash("sha256")
    .update(readFileSync(join(directory, filename)))
    .digest("hex");
  writeFileSync(join(directory, "SHA256SUMS.txt"), `${sha256}  ${filename}\n`);
  writeFileSync(join(directory, "release-notes.md"), notes);
  output({
    tarball: filename,
    sha256,
    artifact: `release-${process.env.GITHUB_RUN_ATTEMPT ?? "local"}`,
  });
}

switch (process.argv[2]) {
  case "plan":
    plan();
    break;
  case "pack":
    pack(process.argv[3]);
    break;
  default:
    throw new Error("Usage: node scripts/release.mts <plan | pack destination>");
}
