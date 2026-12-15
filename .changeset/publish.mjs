import { execFileSync } from "node:child_process";
import {
  git,
  githubReleases,
  requireAncestor,
  requireCommit,
  requireVersion,
  section,
  serviceNotes,
  serviceTagPattern,
  toolsNotes,
} from "./notes.mjs";

function createRelease(tag, title, body, ...flags) {
  process.stdout.write(
    execFileSync(
      "gh",
      ["release", "create", tag, "--title", title, "--notes-file", "-", ...flags],
      {
        encoding: "utf8",
        input: body,
      },
    ),
  );
}

function publishService(commit) {
  requireCommit(commit);
  requireAncestor(commit, "refs/remotes/origin/main", "The target must belong to origin/main.");
  const releases = githubReleases();
  const notes = serviceNotes(releases, commit);
  if (!notes) {
    process.stdout.write("No new service notes.\n");
    return;
  }

  const date = new Date().toISOString().slice(0, 10);
  const baseTag = `ownkey-${date}`;
  const releaseTags = new Set(releases.map(({ tag_name }) => tag_name));
  // GitHub can create a tag before a failed release request is retried.
  const reservedTag = git("tag", "--list", "ownkey-*", "--points-at", commit)
    .split("\n")
    .find((tag) => serviceTagPattern.test(tag) && !releaseTags.has(tag));
  const usedTags = new Set([...git("tag", "--list", `${baseTag}*`).split("\n"), ...releaseTags]);
  let tag = reservedTag ?? baseTag;
  for (let suffix = 2; !reservedTag && usedTags.has(tag); suffix++) {
    tag = `${baseTag}-${suffix}`;
  }

  const health = JSON.parse(
    execFileSync(
      "curl",
      [
        "--disable",
        "--fail",
        "--silent",
        "--show-error",
        "--max-time",
        "15",
        "https://api.ownkey.dev/health",
      ],
      { encoding: "utf8" },
    ),
  );
  if (health.ok !== true || health.env !== "production" || health.commit !== commit) {
    throw new Error(
      `Production is not serving ${commit}. Check https://api.ownkey.dev/health and retry.`,
    );
  }

  createRelease(
    tag,
    `Ownkey ${tag.slice("ownkey-".length)}`,
    section("ownkey", notes),
    ...(reservedTag ? ["--verify-tag"] : ["--target", commit]),
    "--latest",
  );
}

function publishTools(tag, version, commit) {
  requireCommit(commit);
  requireVersion(version);
  if (tag !== `npm-v${version}` && tag !== `npm-v${version}-ownkeyhq`) {
    throw new Error("The npm tag must match the published package version.");
  }
  if (git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`) !== commit) {
    throw new Error("The npm tag moved after the packages were packed.");
  }
  const existing = githubReleases().find(
    ({ tag_name }) => tag_name === `npm-v${version}` || tag_name === `npm-v${version}-ownkeyhq`,
  );
  if (existing?.draft) {
    throw new Error(`A draft already exists for ${existing.tag_name}.`);
  }
  if (existing) {
    process.stdout.write(`A release already exists for ${existing.tag_name}.\n`);
    return;
  }
  createRelease(
    tag,
    `Ownkey CLI and TypeScript SDK ${version}`,
    toolsNotes(version, commit),
    "--verify-tag",
    "--latest=false",
  );
}

const [lane, ...args] = process.argv.slice(2);

try {
  if (lane === "service" && args.length === 1) {
    publishService(...args);
  } else if (lane === "tools" && args.length === 3) {
    publishTools(...args);
  } else {
    throw new Error("Usage: publish.mjs service <commit> | tools <tag> <version> <commit>");
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
