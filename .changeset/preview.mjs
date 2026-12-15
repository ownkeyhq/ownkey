import {
  bullets,
  changesets,
  githubReleases,
  requireCommit,
  requireVersion,
  section,
  serviceRelease,
  toolsNotes,
} from "./notes.mjs";

const [lane = "service", ref, ...extra] = process.argv.slice(2);

try {
  if (extra.length) {
    throw new Error("Provide at most one commit or version.");
  }
  switch (lane) {
    case "service": {
      if (ref) requireCommit(ref);
      const release = serviceRelease(githubReleases(), ref);
      if (!release || release.existing) {
        const status = release
          ? `A service release already exists for this commit (${release.existing}).`
          : "No pending service notes.";
        process.stdout.write(section("ownkey", status));
        break;
      }
      const confirmation = release.preview ? `Preview ID \`${release.preview}\`\n\n` : "";
      process.stdout.write(`# Ownkey ${release.version}\n\n${confirmation}${release.body}`);
      break;
    }
    case "tools": {
      if (ref) {
        requireVersion(ref);
        process.stdout.write(toolsNotes(ref));
        break;
      }
      const pending = changesets();
      process.stdout.write(
        ["@ownkeyhq/cli", "@ownkeyhq/sdk"]
          .map((target) => section(target, bullets(pending, target) || "No pending notes."))
          .join("\n"),
      );
      break;
    }
    case "check":
      if (ref) throw new Error("The changeset check takes no additional arguments.");
      changesets();
      break;
    default:
      throw new Error("Usage: preview.mjs [service [commit] | tools [version] | check]");
  }
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
