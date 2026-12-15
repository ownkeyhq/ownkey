import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scripts = fileURLToPath(new URL(".", import.meta.url));
const releaseDate = "2026-12-15";

const fakeGh = `#!${process.execPath}
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");

const state = JSON.parse(readFileSync("github.json", "utf8"));
const args = process.argv.slice(2);
if (args[0] === "api") {
  assert.equal(args[1], "repos/{owner}/{repo}/releases?per_page=100");
  assert.ok(args.includes("--paginate"));
  if (state.lookupFails) process.exit(1);
  if (!state.hideReleases) {
    process.stdout.write(state.releases.map((release) => JSON.stringify(release)).join("\\n"));
  }
} else {
  assert.deepEqual(args.slice(0, 2), ["release", "create"]);
  assert.equal(args[args.indexOf("--notes-file") + 1], "-");
  const tag = args[2];
  assert.ok(!state.releases.some((release) => release.tag_name === tag));
  if (args.includes("--verify-tag")) {
    execFileSync("git", ["show-ref", "--verify", "refs/tags/" + tag]);
  } else {
    execFileSync("git", ["tag", tag, args[args.indexOf("--target") + 1]]);
  }
  state.releases.push({
    tag_name: tag,
    draft: false,
    prerelease: false,
    id: state.releases.length + 1,
    published_at: new Date().toISOString(),
    body: readFileSync(0, "utf8"),
    args,
  });
  writeFileSync("github.json", JSON.stringify(state));
  if (state.loseResponse) process.exit(1);
  process.stdout.write("https://example.test/releases/" + tag + "\\n");
}
`;

const fakeCurl = `#!${process.execPath}
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");

assert.equal(process.argv.at(-1), "https://api.ownkey.dev/health");
process.stdout.write(readFileSync("health.json", "utf8"));
`;

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ownkey-releases-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  mkdirSync(join(cwd, ".changeset"));
  mkdirSync(join(cwd, "packages/cli"), { recursive: true });
  mkdirSync(join(cwd, "packages/sdk"));
  writeFileSync(join(bin, "gh"), fakeGh, { mode: 0o755 });
  writeFileSync(join(bin, "curl"), fakeCurl, { mode: 0o755 });
  const env = { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) };
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const write = (file, content) => writeFileSync(join(cwd, file), content);
  const clock = join(cwd, "clock.mjs");
  write(
    "clock.mjs",
    `import { mock } from "node:test";
mock.timers.enable({ apis: ["Date"], now: new Date("${releaseDate}T12:00:00Z") });`,
  );
  const github = (patch = {}) => write("github.json", JSON.stringify({ releases: [], ...patch }));
  const releases = () => JSON.parse(readFileSync(join(cwd, "github.json"), "utf8")).releases;
  const health = (commit, patch = {}) =>
    write("health.json", JSON.stringify({ ok: true, env: "production", commit, ...patch }));
  const note = (file, target, body) =>
    write(`.changeset/${file}.md`, `---\n"${target}": patch\n---\n\n${body}\n`);
  const commit = () => {
    git("add", ".changeset", "packages");
    git("commit", "-qm", "Fixture");
    const sha = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", sha);
    return sha;
  };
  const run = (script, ...args) =>
    spawnSync(process.execPath, ["--import", clock, join(scripts, `${script}.mjs`), ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  const changelog = (name, body) =>
    write(`packages/${name}/CHANGELOG.md`, `# Changelog\n\n${body}\n`);
  git("init", "-q", "--initial-branch=main");
  git("config", "user.name", "Release Test");
  git("config", "user.email", "release@example.test");
  git("config", "commit.gpgsign", "false");
  github();
  return { changelog, commit, git, github, health, note, releases, run, write };
}

function succeeded(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function refused(result, reason) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
}

test("previews pending service, CLI and SDK notes without changing the worktree", (t) => {
  const f = fixture(t);
  f.note("a-service", "ownkey", "Connect a payment provider.");
  f.note("b-cli", "@ownkeyhq/cli", "Use a new command.");
  f.note("c-sdk", "@ownkeyhq/sdk", "Read a new response field.");
  f.commit();
  f.note("d-service", "ownkey", "A pending note.");
  const status = f.git("status", "--porcelain");
  assert.equal(
    succeeded(f.run("preview", "service")),
    "## Ownkey\n\n- Connect a payment provider.\n- A pending note.\n",
  );
  assert.equal(
    succeeded(f.run("preview", "tools")),
    "## CLI\n\n- Use a new command.\n\n## TypeScript SDK\n\n- Read a new response field.\n",
  );
  assert.equal(f.git("status", "--porcelain"), status);
  assert.deepEqual(f.releases(), []);
});

test("publishes only new service notes from the selected deployed commit, once", (t) => {
  const f = fixture(t);
  const firstText = "Read `$(echo example)` in a note.";
  f.note("a-service", "ownkey", firstText);
  f.note("b-cli", "@ownkeyhq/cli", "A CLI note.");
  const first = f.commit();
  f.note("c-service", "ownkey", "A later service note.");
  const second = f.commit();

  f.health(first);
  succeeded(f.run("publish", "service", first));
  const [initial] = f.releases();
  assert.equal(initial.tag_name, `ownkey-${releaseDate}`);
  assert.equal(initial.body, `## Ownkey\n\n- ${firstText}\n`);
  assert.equal(initial.args[initial.args.indexOf("--target") + 1], first);
  assert.ok(initial.args.includes("--latest"));
  assert.match(succeeded(f.run("publish", "service", first)), /No new service notes/);

  f.health(second);
  assert.equal(
    succeeded(f.run("preview", "service", second)),
    "## Ownkey\n\n- A later service note.\n",
  );
  succeeded(f.run("publish", "service", second));
  const [, next] = f.releases();
  assert.equal(next.body, "## Ownkey\n\n- A later service note.\n");
  assert.equal(next.tag_name, `${initial.tag_name}-2`);
  refused(f.run("publish", "service", first), /previous service release/);
  assert.equal(f.releases().length, 2);
});

test("refuses a stale, non-production or unmerged service commit and skips an empty batch", (t) => {
  const f = fixture(t);
  f.note("tool", "@ownkeyhq/cli", "Tools only.");
  const empty = f.commit();
  f.health(empty);
  assert.match(succeeded(f.run("publish", "service", empty)), /No new service notes/);
  f.note("cloud", "ownkey", "Cloud change.");
  const target = f.commit();
  refused(f.run("publish", "service", target), /Production is not serving/);
  f.health(target, { env: "staging" });
  refused(f.run("publish", "service", target), /Production is not serving/);
  f.health(target);
  f.git("update-ref", "refs/remotes/origin/main", empty);
  refused(f.run("publish", "service", target), /origin\/main/);
  assert.deepEqual(f.releases(), []);
  assert.equal(f.git("tag"), "");
});

test("a draft and a bare service tag do not consume pending notes", (t) => {
  const f = fixture(t);
  f.note("tool", "@ownkeyhq/cli", "An earlier change.");
  const earlier = f.commit();
  f.note("cloud", "ownkey", "Pending service note.");
  const target = f.commit();
  f.health(target);
  const prefix = `ownkey-${releaseDate}`;
  f.git("tag", prefix, earlier);
  f.github({ releases: [{ tag_name: `${prefix}-2`, draft: true }] });
  succeeded(f.run("publish", "service", target));
  assert.equal(f.releases()[1].tag_name, `${prefix}-3`);
  assert.equal(f.releases()[1].body, "## Ownkey\n\n- Pending service note.\n");
});

test("fails closed on a GitHub read error and recovers after a lost create response", (t) => {
  const f = fixture(t);
  f.note("cloud", "ownkey", "Pending service note.");
  const target = f.commit();
  f.health(target);
  f.github({ lookupFails: true });
  refused(f.run("publish", "service", target), /gh api/);
  assert.deepEqual(f.releases(), []);
  f.github({ loseResponse: true });
  refused(f.run("publish", "service", target), /gh release create/);
  f.github({ releases: f.releases(), hideReleases: true });
  refused(f.run("publish", "service", target), /gh release create/);
  assert.equal(f.git("tag"), `ownkey-${releaseDate}`);
  f.github({ releases: f.releases() });
  assert.match(succeeded(f.run("publish", "service", target)), /No new service notes/);
  assert.equal(f.releases().length, 1);
});

test("publishes one CLI and SDK release using the matching changelogs without pending notes", (t) => {
  const f = fixture(t);
  f.changelog(
    "cli",
    "## 0.6.1\n\n- Future.\n\n## 0.6.0\n\n- Connect Stripe.\n\n## 0.5.1\n\n- Old CLI.",
  );
  f.changelog("sdk", "## 0.6.0\n\n- Pass the Stripe mode.\n\n## 0.5.1\n\n- Old SDK.");
  const target = f.commit();
  const tag = "npm-v0.6.0";
  f.git("tag", "-a", tag, "-m", "Tools", target);
  const preview = succeeded(f.run("preview", "tools", "0.6.0"));
  f.changelog("sdk", "## 0.6.0\n\n- Worktree-only edit.");
  succeeded(f.run("publish", "tools", tag, "0.6.0", target));
  const [release] = f.releases();
  assert.equal(release.body, preview);
  assert.equal(
    release.body,
    "## CLI\n\n- Connect Stripe.\n\nInstall with `npm install -g @ownkeyhq/cli@0.6.0`.\n\n" +
      "## TypeScript SDK\n\n- Pass the Stripe mode.\n\nInstall with `npm install @ownkeyhq/sdk@0.6.0`.\n",
  );
  assert.equal(release.tag_name, tag);
  assert.ok(release.args.includes("--verify-tag"));
  assert.ok(release.args.includes("--latest=false"));
  assert.match(succeeded(f.run("publish", "tools", tag, "0.6.0", target)), /already exists/);
  f.git("tag", `${tag}-ownkeyhq`, target);
  assert.match(
    succeeded(f.run("publish", "tools", `${tag}-ownkeyhq`, "0.6.0", target)),
    /already exists/,
  );
  assert.equal(f.releases().length, 1);
});

test("refuses missing, moved or incomplete package snapshots", (t) => {
  const f = fixture(t);
  f.changelog("cli", "## 0.6.0\n\n- CLI.");
  f.changelog("sdk", "## 0.6.0\n\n## 0.5.1\n\n- Old SDK.");
  const tag = "npm-v0.6.0";
  const target = f.commit();
  refused(f.run("publish", "tools", tag, "0.6.0", target), /refs\/tags\/npm-v0.6.0/);
  f.git("tag", tag, target);
  refused(f.run("publish", "tools", tag, "0.6.0", target), /non-empty section/);
  f.changelog("sdk", "## 0.6.0\n\n- SDK.");
  const moved = f.commit();
  f.git("tag", "--force", tag, moved);
  refused(f.run("publish", "tools", tag, "0.6.0", target), /tag moved/);
  assert.deepEqual(f.releases(), []);
});

test("checks one supported target and a non-empty Markdown body", (t) => {
  const f = fixture(t);
  f.note("valid", "ownkey", "A valid note.");
  succeeded(f.run("preview", "check"));
  f.note("empty", "@ownkeyhq/sdk", "");
  refused(f.run("preview", "check"), /empty.md/);
  f.write(".changeset/empty.md", '---\n"ownkey": minor\n"@ownkeyhq/sdk": patch\n---\n\nMixed.\n');
  refused(f.run("preview", "check"), /empty.md/);
});
