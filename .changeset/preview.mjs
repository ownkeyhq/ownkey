import {
  bullets,
  changesets,
  githubReleases,
  requireCommit,
  requireVersion,
  section,
  serviceNotes,
  toolsNotes,
} from "./notes.mjs";

const [lane = "service", ref, ...extra] = process.argv.slice(2);

try {
  if (extra.length) {
    throw new Error("Provide at most one commit or version.");
  }
  switch (lane) {
    case "service":
      if (ref) requireCommit(ref);
      process.stdout.write(
        section("ownkey", serviceNotes(githubReleases(), ref) || "No pending service notes."),
      );
      break;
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
