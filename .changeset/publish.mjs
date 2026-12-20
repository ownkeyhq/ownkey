import { execFileSync } from "node:child_process";
import {
  git,
  githubReleases,
  requireAncestor,
  requireCommit,
  requireVersion,
  serviceRelease,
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

function publishService(commit, version, preview) {
  requireCommit(commit);
  requireVersion(version);
  requireAncestor(commit, "refs/remotes/origin/main", "The target must belong to origin/main.");
  const releases = githubReleases();
  const release = serviceRelease(releases, commit);
  if (!release) {
    process.stdout.write("No new service notes.\n");
    return;
  }
  if (release.existing) {
    process.stdout.write(
      `A service release already exists for this commit (${release.existing}).\n`,
    );
    return;
  }
  if (version !== release.version) {
    throw new Error(
      `The requested version is stale or incorrect (expected ${release.version}). Preview again.`,
    );
  }
  if (preview !== release.preview) {
    throw new Error("The Preview ID does not match the current release. Preview again.");
  }

  const tag = `v${version}`;
  if (releases.some(({ tag_name }) => tag_name === tag)) {
    throw new Error(
      `A GitHub release already exists for ${tag}. Check that release before retrying.`,
    );
  }
  const existingTag = git("tag", "--list", tag);
  if (existingTag && git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`) !== commit) {
    throw new Error(`Tag ${tag} points to a different commit.`);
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
    `Ownkey ${version}`,
    release.body,
    ...(existingTag ? ["--verify-tag"] : ["--target", commit]),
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
  if (lane === "service" && args.length === 3) {
    publishService(...args);
  } else if (lane === "tools" && args.length === 3) {
    publishTools(...args);
  } else {
    throw new Error(
      "Usage: publish.mjs service <commit> <version> <preview> | tools <tag> <version> <commit>",
    );
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
