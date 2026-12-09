import type { Mutant } from "../mutate.mts";

export default [
  {
    promise: "release",
    file: "scripts/release.mts",
    find: 'if (!match || match[4]?.split(".").some((id) => /^0\\d+$/.test(id))) {',
    replace: "if (!match) {",
    why: "Accepts numeric prerelease identifiers with leading zeros.",
  },
  {
    promise: "release",
    file: "scripts/release.mts",
    find: "if (match[5]) {",
    replace: "if (false) {",
    why: "Accepts versions whose build metadata npm strips.",
  },
  {
    promise: "release",
    file: "scripts/release.mts",
    find: "${fence[0]}{${fence.length},}",
    replace: "${fence[0]}{3,}",
    why: "Closes longer code fences with only three markers.",
  },
  {
    promise: "release",
    file: "scripts/release.mts",
    find: "if (matching.length !== 1 || !notes) {",
    replace: "if (matching.length < 1 || !notes) {",
    why: "Accepts multiple headings for the same version.",
  },
  {
    promise: "release",
    file: "scripts/release.mts",
    find: "publish: dispatch || (versionPush && !unchanged),",
    replace: "publish: dispatch || versionPush,",
    why: "Publishes a main push even when the version is unchanged.",
  },
] satisfies Mutant[];
