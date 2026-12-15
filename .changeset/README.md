# Ownkey GitHub Releases

## Write a note

Add a uniquely named Markdown file in this directory in the same PR as each
change sellers, buyers, or developers will notice. Write one or two sentences
in English about what they can do or what now works. Use one target per file.

```markdown
---
"ownkey": minor
---

Connect your Stripe account to sell subscriptions through Stripe Checkout.
```

Use `ownkey` for the hosted service, including its API, dashboard, and customer
account. Use `"@ownkeyhq/cli"` or `"@ownkeyhq/sdk"` for changes to the npm tools.
When a PR affects both audiences, give each audience its own note. Choose
`patch` for a fix, `minor` for an addition, or `major` for a breaking change.
These labels describe the change. The release operator chooses the package
version during the existing npm release preparation.

## Preview

From the repository root, use `gh auth login` if needed and fetch the service
release tags with `git fetch origin main --tags`. The preview prints Markdown.
It reads the last published service tag through GitHub and leaves files and
versions intact. For a fork, set `GH_REPO=ownkeyhq/ownkey` for the service preview.

```sh
node .changeset/preview.mjs service             # Pending service notes in this worktree
node .changeset/preview.mjs service "$commit"   # Service notes at a full commit SHA
node .changeset/preview.mjs tools               # Pending CLI and SDK notes in this worktree
node .changeset/preview.mjs tools 0.6.0         # Exact version sections in the package changelogs
```

Run `node .changeset/preview.mjs check` to validate the front matter locally.
Release-note checks run separately from CI for the production deploy, so a
malformed note can be corrected without holding up a deployment. Run the
release fixture tests with `node --test .changeset/release.test.mjs`.

## Publish Ownkey service notes

1. Merge the changes you want to announce into `main` and wait for their
   production deploy. The first release includes the Stripe Billing and Managed
   Payments note and any other service notes present in the selected commit.
2. Read the commit from production and preview that snapshot.

   ```sh
   git fetch origin main --tags
   commit=$(curl -fsS https://api.ownkey.dev/health | jq -er 'select(.ok and .env == "production").commit')
   node .changeset/preview.mjs service "$commit"
   ```

3. In GitHub Actions, run **Publish Ownkey release notes** from `main` with that
   full SHA. Use `gh` for the same dispatch from a terminal.

   ```sh
   gh workflow run release-ownkey.yml --ref main -f commit="$commit"
   ```

The workflow checks the exact production commit before creating a release.
If production has moved, preview the new deployed commit before dispatching
again. GitHub may also require the deployed commit to be current on `main` when
a newer commit changes a workflow file. In that case, wait for the newer deploy.

Service releases use `ownkey-YYYY-MM-DD` in UTC, with a suffix such as `-2` for
another release that day. They become Latest in GitHub Releases. The last
published service tag is the boundary for new notes, so keep service notes and
their filenames in Git. Empty and repeated batches create no release.
Reserve `ownkey-*` tags for this workflow. Dispatching it publishes notes for
the selected deployment and does not trigger a deploy.

## Publish CLI and TypeScript SDK notes

In the npm version PR, run the pending tools preview. Move each bullet under
the new `## X.Y.Z` section in its package's `CHANGELOG.md` and delete the tool
notes you moved in the same PR. Give both packages a non-empty section for
the paired version. Release `0.6.0` can start from its two versioned changelog
sections directly.

Preview the chosen version after the changelog edits. Then follow the existing
npm release process. The release commit on `main` must contain the paired
version and both changelog sections. Once approved, create and push its
`npm-vX.Y.Z` tag. The **Publish npm packages** workflow publishes SDK and CLI
first, then creates one GitHub Release at the same tag with both sections and
install commands. The service keeps GitHub's Latest label.

If publication was interrupted, rerun the failed jobs. To retry from a new
workflow run, dispatch **Publish npm packages** from `main` with the existing
tag as `release_tag`. The npm job accepts packages already published with
matching integrity, and the release job reuses an existing published release.
