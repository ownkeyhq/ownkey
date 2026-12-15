import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const targets = { ownkey: "Ownkey", "@ownkeyhq/cli": "CLI", "@ownkeyhq/sdk": "TypeScript SDK" };
const noteHeader =
  /^---\n\s*("ownkey"|'ownkey'|ownkey|"@ownkeyhq\/(?:cli|sdk)"|'@ownkeyhq\/(?:cli|sdk)'):\s*(?:major|minor|patch)[ \t]*\n---\n/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const serviceTagPattern = /^ownkey-\d{4}-\d{2}-\d{2}(?:-\d+)?$/;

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

export function changesets(commit, previousTag) {
  const previous = new Set(previousTag ? notePaths(`refs/tags/${previousTag}`) : []);
  return notePaths(commit)
    .filter((path) => !previous.has(path))
    .map((path) => {
      const file = read(path, commit);
      const header = file.match(noteHeader);
      const body = header && file.slice(header[0].length).trim();
      if (!body) {
        throw new Error(`${JSON.stringify(path)} needs one supported changeset target and a note.`);
      }
      return { target: header[1].replace(/['"]/g, ""), body };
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

export function serviceNotes(releases, commit) {
  const previous = releases
    .filter(
      ({ tag_name, draft, prerelease }) =>
        serviceTagPattern.test(tag_name) && !draft && !prerelease,
    )
    .sort((a, b) => b.published_at.localeCompare(a.published_at) || b.id - a.id)[0]?.tag_name;
  if (previous && commit) {
    requireAncestor(
      `refs/tags/${previous}`,
      commit,
      `The target must include the previous service release (${previous}). Fetch the release tags and check the deployed commit.`,
    );
  }
  return bullets(changesets(commit, previous), "ownkey");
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
