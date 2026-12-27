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
The highest pending service bump determines the suggested service version.
From `0.1.0`, a patch suggests `0.1.1`, a minor suggests `0.2.0`, and an
intentional breaking release suggests `1.0.0`. The npm release operator still
chooses the package version during npm release preparation.

## Preview

From the repository root, use `gh auth login` if needed and fetch the service
release tags with `git fetch origin main --tags`. The service preview prints
the suggested version and notes from GitHub's published release history. A
preview at a full commit SHA also prints a Preview ID for publication. For a
fork, set `GH_REPO=ownkeyhq/ownkey` for the service preview.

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
   production deploy.
2. Read the commit from production and preview that snapshot using the release
   scripts from current `main`.

   ```sh
   git fetch origin main --tags
   commit=$(curl -fsS https://api.ownkey.dev/health | jq -er 'select(.ok and .env == "production").commit')
   node .changeset/preview.mjs service "$commit"
   ```

3. In GitHub Actions, run **Publish Ownkey release notes** from `main`. Enter the
   full SHA as `commit`, the version printed next to Ownkey as `version`, and
   the Preview ID as `preview`. For a breaking release, explicitly confirm the
   suggested major version in the same `version` field. With those values in
   `commit`, `version`, and `preview`, the equivalent terminal command is

   ```sh
   gh workflow run release-ownkey.yml --ref main \
     -f commit="$commit" -f version="$version" -f preview="$preview"
   ```

The workflow recomputes the preview and checks the exact production commit
before publishing. If production moves or another service release changes
the notes, preview the current deployed commit before dispatching again.
GitHub may also require the deployed commit to be current on `main` when a
newer commit changes a workflow file. In that case, wait for the newer deploy.

The first hosted release is `Ownkey 0.1.0` at `v0.1.0`. Its original date tag
stays at the same commit as an alias. While the existing release is still
listed under its date tag, the preview treats it as `0.1.0` and excludes its
published notes. Subsequent releases use `vX.Y.Z` and become Latest in GitHub
Releases. The highest published service version marks the boundary for new
notes, so keep service notes and their filenames in Git.

Reserve `vX.Y.Z` tags for hosted releases. The workflow skips empty batches
and commits already released. After an interrupted publish, retry with the
same inputs. The workflow can reuse a bare tag at the approved commit.
Publication and deployment run separately.

## Release native SDK changes

When releasing native clients, use the service release that contains them. Before tagging,
match the Cargo and NuGet versions and the SDK install examples to the service preview.
Run the Native SDKs workflow on the release commit. Swift Package Manager and Cargo use
the service tag directly. Go needs a module tag, and .NET uses a NuGet release asset.

From a clean checkout of the published tag, with `version` set to the version without `v`:

```sh
set -eu
test "$(git rev-parse HEAD)" = "$(git rev-parse "v$version^{commit}")"
out=$(mktemp -d)
dotnet pack sdks/dotnet/Ownkey --output "$out"
pkg="$out/Ownkey.$version.nupkg"
unzip -p "$pkg" LICENSE | cmp - sdks/dotnet/LICENSE
gh release upload "v$version" "$pkg"
git push origin "HEAD:refs/tags/sdks/go/v$version"
```

On a retry, inspect the existing tag and asset first. Never move a tag or replace an
asset. Complete only missing steps. Follow each SDK README from a clean app and confirm
the Go module zip and NuGet package include the client's MIT notice.

## Publish CLI and TypeScript SDK notes

In the npm version PR, run the pending tools preview. Move each bullet under
the new `## X.Y.Z` section in its package's `CHANGELOG.md` and delete the tool
notes you moved in the same PR. Give both packages a non-empty section for
the paired version. Release `0.6.0` can start from its two versioned changelog
sections directly.

Preview the chosen version after the changelog edits. Then follow the existing
npm release process. The release commit on `main` must contain the paired
version and both changelog sections. Once approved, create and push its
`npm-vX.Y.Z` tag. The **Publish npm packages** workflow publishes the SDK,
waits until it installs from the public registry with an empty cache, and does
the same for the CLI. It then creates one GitHub Release at the same tag with
both sections and install commands. The service keeps GitHub's Latest label.

If publication was interrupted, rerun the failed jobs. To retry from a new
workflow run, dispatch **Publish npm packages** from `main` with the existing
tag as `release_tag`. The npm job accepts packages already published with
matching integrity, and the release job reuses an existing published release.
