import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

const targets = { ownkey: "Ownkey", "@ownkeyhq/cli": "CLI", "@ownkeyhq/sdk": "TypeScript SDK" };
const noteHeader =
  /^---\n\s*("ownkey"|'ownkey'|ownkey|"@ownkeyhq\/(?:cli|sdk)"|'@ownkeyhq\/(?:cli|sdk)'):\s*(major|minor|patch)[ \t]*\n---\n/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const calendarTagPattern = /^ownkey-\d{4}-\d{2}-\d{2}(?:-\d+)?$/;
const initialServiceVersion = "0.1.0";
const versionParts = { major: 0, minor: 1, patch: 2 };

export function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trimEnd();
}

export function requireCommit(commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Use a full 40-character commit SHA.");
  }
}

export function requireVersion(version) {
  if (!versionPattern.test(version)) {
    throw new Error("Use a package version in X.Y.Z form.");
  }
}

export function requireAncestor(ancestor, commit, message) {
  try {
    git("merge-base", "--is-ancestor", ancestor, commit);
  } catch {
    throw new Error(message);
  }
}

export function githubReleases() {
  const output = execFileSync(
    "gh",
    [
      "api",
      "repos/{owner}/{repo}/releases?per_page=100",
      "--paginate",
      "--jq",
      ".[] | {tag_name, draft, prerelease, published_at, id}",
    ],
    { encoding: "utf8" },
  ).trim();
  return output ? output.split("\n").map((line) => JSON.parse(line)) : [];
}

function notePaths(commit) {
  const paths = commit
    ? git("ls-tree", "-r", "--name-only", "-z", commit, "--", ".changeset/").split("\0")
    : readdirSync(".changeset", { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => `.changeset/${entry.name}`);
  return paths
    .filter((path) => /^\.changeset\/[^/]+\.md$/.test(path) && path !== ".changeset/README.md")
    .sort();
}

function read(path, commit) {
  return (commit ? git("show", `${commit}:${path}`) : readFileSync(path, "utf8")).replaceAll(
    "\r\n",
    "\n",
  );
}

export function changesets(commit, previousCommit) {
  const previous = new Set(previousCommit ? notePaths(previousCommit) : []);
  return notePaths(commit)
    .filter((path) => !previous.has(path))
    .map((path) => {
      const file = read(path, commit);
      const header = file.match(noteHeader);
      const body = header && file.slice(header[0].length).trim();
      if (!body) {
        throw new Error(`${JSON.stringify(path)} needs one supported changeset target and a note.`);
      }
      return { target: header[1].replace(/['"]/g, ""), bump: header[2], body };
    });
}

export function section(target, body) {
  return `## ${targets[target]}\n\n${body}\n`;
}

export function bullets(notes, target) {
  return notes
    .filter((note) => note.target === target)
    .map((note) => `- ${note.body.replace(/\n(?=.)/g, "\n  ")}`)
    .join("\n");
}

function serviceVersion(tag) {
  return tag.startsWith("v") && versionPattern.test(tag.slice(1)) ? tag.slice(1) : null;
}

function nextVersion(previous, pending) {
  if (!previous) return initialServiceVersion;
  const bump = pending.reduce((highest, note) => Math.min(highest, versionParts[note.bump]), 2);
  return previous
    .split(".")
    .map((part, index) => {
      if (index < bump) return part;
      return index === bump ? BigInt(part) + 1n : 0;
    })
    .join(".");
}

export function serviceRelease(releases, commit) {
  const published = releases.filter(
    ({ tag_name, draft, prerelease }) =>
      !draft && !prerelease && (serviceVersion(tag_name) || calendarTagPattern.test(tag_name)),
  );
  if (commit) {
    const targetTags = git("tag", "--points-at", commit).split("\n");
    const existing = published.find(({ tag_name }) => targetTags.includes(tag_name));
    if (existing) return { existing: existing.tag_name };
  }

  const semantic = published
    .filter(({ tag_name }) => serviceVersion(tag_name))
    .sort((a, b) => b.tag_name.localeCompare(a.tag_name, "en", { numeric: true }))[0];
  const previous =
    semantic ??
    published.sort((a, b) => b.published_at.localeCompare(a.published_at) || b.id - a.id)[0];
  const previousCommit = previous
    ? git("rev-parse", "--verify", `refs/tags/${previous.tag_name}^{commit}`)
    : null;
  if (previousCommit && commit) {
    requireAncestor(
      previousCommit,
      commit,
      `The target must include the previous service release (${previous.tag_name}). Fetch the release tags and check the deployed commit.`,
    );
  }

  const pending = changesets(commit, previousCommit).filter(({ target }) => target === "ownkey");
  if (!pending.length) return null;

  const baseline = semantic ? serviceVersion(semantic.tag_name) : previous && initialServiceVersion;
  const version = nextVersion(baseline, pending);
  const body = section("ownkey", bullets(pending, "ownkey"));
  const preview = commit
    ? createHash("sha256")
        .update(JSON.stringify([commit, previousCommit, version, body]))
        .digest("hex")
    : null;
  return { version, body, preview };
}

export function toolsNotes(version, commit) {
  return ["cli", "sdk"]
    .map((name) => {
      const path = `packages/${name}/CHANGELOG.md`;
      const [, ...sections] = read(path, commit).split(/^## /m);
      const body = sections
        .find((entry) => entry.split("\n", 1)[0].trimEnd() === version)
        ?.slice(version.length)
        .trim();
      if (!body) {
        throw new Error(`${path} needs a non-empty section for ${version}.`);
      }
      const target = `@ownkeyhq/${name}`;
      const install = name === "cli" ? "npm install -g" : "npm install";
      return section(target, `${body}\n\nInstall with \`${install} ${target}@${version}\`.`);
    })
    .join("\n");
}
