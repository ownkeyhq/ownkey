# Connect Ownkey to MCP and publish a release

Use Ownkey's seller MCP server to inspect your catalog, check storage usage, and publish
releases. The production endpoint is `https://api.ownkey.dev/mcp`. It uses stateless
Streamable HTTP with JSON-RPC POST requests. For staging, use
`https://api-staging.ownkey.dev/mcp` and a staging key.

## Create an API key

As an owner or admin, open **Settings → API keys** and select **Create API key**.

- Choose **Read only** to inspect your catalog, releases, and storage. The tools for writing
  releases require a different key.
- Choose **Admin** for a client that publishes releases. This key can also perform other
  seller admin operations, so keep it in a dedicated publishing environment.
- **Update proxy** keys are for registered update servers. The seller MCP endpoint rejects them.

Copy the key when it appears and save it in your secret store. Load it as
`OWNKEY_API_KEY` in the environment of the client process. Ownkey authenticates each request
with `Authorization: Bearer <key>`. Use a production `ok_live_…` key or a staging
`ok_test_…` key for the corresponding endpoint. Keep the value out of chats, config files,
command arguments, and logs. Keys stay valid until revoked. Revoke a dedicated publishing key
when that client no longer needs access.

## Configure your client

### mcporter

Run this in the project where you want mcporter to save its server configuration. Single quotes
preserve the environment variable reference for mcporter to resolve.

```sh
mcporter config add ownkey --url https://api.ownkey.dev/mcp \
  --header 'Authorization=Bearer ${OWNKEY_API_KEY}'
mcporter list ownkey --schema
mcporter call ownkey.releases_storageUsage
```

[mcporter configuration reference](https://github.com/openclaw/mcporter/blob/main/docs/config.md)

### Codex

Run this with the environment variable available to Codex, then start a new session and use
`/mcp` to see the server.

```sh
codex mcp add ownkey --url https://api.ownkey.dev/mcp \
  --bearer-token-env-var OWNKEY_API_KEY
codex mcp list
```

[Codex MCP documentation](https://developers.openai.com/codex/mcp)

### Claude Code

Add the `ownkey` entry to `mcpServers` in your project's `.mcp.json`. Start Claude Code with
the environment variable set, approve the project server if prompted, and check it in `/mcp`.

```json
{
  "mcpServers": {
    "ownkey": {
      "type": "http",
      "url": "https://api.ownkey.dev/mcp",
      "headers": {
        "Authorization": "Bearer ${OWNKEY_API_KEY}"
      }
    }
  }
}
```

[Claude Code MCP documentation](https://code.claude.com/docs/en/mcp)

### Cursor

Add this entry to `mcpServers` in `.cursor/mcp.json` for the project or
`~/.cursor/mcp.json` for your account. Launch Cursor with the environment variable available
to the app and check that Ownkey's tools appear in MCP settings.

```json
{
  "mcpServers": {
    "ownkey": {
      "url": "https://api.ownkey.dev/mcp",
      "headers": {
        "Authorization": "Bearer ${env:OWNKEY_API_KEY}"
      }
    }
  }
}
```

[Cursor MCP documentation](https://cursor.com/docs/mcp)

## Check storage before uploading

Call `releases_storageUsage` with `{}` or open **Settings → Usage**. The tool returns
`committed_bytes`, `reserved_bytes`, `available_bytes`, `file_limit_bytes`, and
`storage_limit_bytes`, with a breakdown by product. The storage pool is shared across your
brands, products, and releases. Confirmed files and live reservations consume it, including
beta and yanked files for as long as they are stored. Bundle access shares the same file.

| Hosted tier | Maximum per file | Total storage |
| --- | ---: | ---: |
| Trial | 1 GB | 5 GB |
| Start | 5 GB | 25 GB |
| Indie | 5 GB | 50 GB |
| Grow | 5 GB | 100 GB |
| Studio | 5 GB | 150 GB |
| Pro | 5 GB | 250 GB |
| Business | 5 GB | 400 GB |
| Scale | 5 GB | 600 GB |
| Scale 100K | 5 GB | 1,000 GB |

Limits use decimal units. If an upload exceeds either limit, Ownkey refuses it before
issuing a transfer grant. A downgrade can leave the account above its new limit. Existing
downloads keep their eligibility, and uploads that would exceed the limit are blocked.
Operator-managed accounts have no hosted storage quota. The direct upload API still caps a
file at 5 GB.

## Publish verified files

Run steps 1 through 5 in a trusted local release program with an Admin key, or use the
checkout CLI below. Reserve the prepare call for that program. Agent sessions and interactive
`mcporter call` commands expose the prepare response, which contains a short-lived R2
credential. Pass it directly to the upload code in the same process and keep it out of chats,
terminal output, logs, and error reports.

1. Call `releases_create` with `product` (ID or slug), `version`, and `channel: "beta"`.
   Save the returned release `id`. Use a new version for each stable release.
2. For each file, compute its byte length and full SHA-256 locally. Call
   `releases_prepareUpload` with `release`, `filename`, a caller-generated UUID
   `request_id`, `size` in bytes, and `sha256` as 64 lowercase hex characters. Optional
   `plan_ids` restricts the file to those plans. To replace a shared file for those plans,
   supply both `plan_ids` and `replaces`, the filename of a confirmed shared file on this release.
3. If `transfer` is present, PUT the raw file directly to `transfer.url` with the returned
   `content-type` and `if-none-match` headers and the exact signed `Content-Length`.
   Keep the Ownkey Bearer header on Ownkey requests only. The grant lasts up to
   30 minutes. Use `transfer.expires_at` as the deadline. Preparing again with the same UUID
   and file metadata can refresh the grant within the original 24-hour reservation. If a
   retry PUT returns 412 or `transfer` is null, proceed to confirmation.
4. Call `releases_confirmUpload` with `release` and `asset` set to the returned
   `asset_id`. Ownkey verifies the exact byte length and full SHA-256 before registering
   the immutable file. Check the returned `size` and `sha256` against the local file.
   If the response is lost, repeat confirmation with the same IDs. To abandon an unfinished
   upload, call `releases_cancelUpload` with `release` and `request_id`.
5. When every intended file is confirmed, call `releases_publish` with `release` and
   `assets`, the array of all intended asset IDs. Ownkey checks the IDs you supply before
   moving the release to stable. Keep your own list of expected files.
6. Call `releases_latest` with `product` and, for a plan-specific build, `plan`. A Read only
   key is enough. Compare the returned release version and asset SHA-256 to the build you
   expect buyers to receive. This lookup selects the highest eligible stable, unyanked
   release. For multiple files, also use `releases_list` with `product` to check the
   published release's complete asset list.

The inline MCP tool `releases_addAsset` accepts a `content_base64` field for files up to
15 MB before encoding. The binary REST upload accepts files up to 100 MB. Use direct transfer
for larger files or whenever the file should stay outside MCP. Every upload path shares the
same hosted storage allowance.

### Upload with the checkout CLI

From the Ownkey repository, run `pnpm install`. Load an Admin key as `OWNKEY_API_KEY` and
set `OWNKEY_API_URL` to the matching API origin, without `/mcp`. Replace the product slug,
version, and file path in this example.

```sh
pnpm ownkey releases push sample-app 1.2.3 dist/sample-app.zip --channel beta --json
```

The CLI uploads one file and compares its SHA-256 to the local digest. It uses direct R2
transfer above 100 MB. `--channel beta` applies when the CLI creates the release. Use a new
version or check that the existing release is already beta before uploading. Save each returned
asset's `id` and `release_id`. Once every upload has succeeded, use those IDs to publish.
Pass the asset IDs as a comma-separated list if there are several.

```sh
pnpm ownkey releases publish "$release_id" --assets "$asset_ids" --json
pnpm ownkey releases latest sample-app --json
```

## Free storage from an older release

Open the older release and confirm **Remove file**. For MCP, call the
`releases_removeAsset` tool with the release ID in `release`, the file ID in
`asset`, and `confirm: true`.

Downloads of that archive stop permanently. A newer stable release must serve
an equivalent file with the same filename, plan coverage, platform and
architecture. Ownkey also checks that other files and their download choices
remain available. If an upload or removal is still in progress for the same
product, finish it before retrying. Storage becomes available after the
removal succeeds. Yanking a release keeps its bytes in storage.

## Check the available operations

Use your client's tool list for the schema available to your key. MCP tool names replace dots
in operation IDs with underscores and preserve case. For example, `releases.prepareUpload`
becomes `releases_prepareUpload`. Read only keys see read and public tools. Admin keys also
see seller admin tools.

The [live OpenAPI contract](https://api.ownkey.dev/openapi.json) describes the REST routes and
fields. Seller MCP omits operations that require an authenticated buyer session and the
registered proxy's `licenses.eddLegacy`. Buyers stop renewal reminders through the signed
link in their email (`reminders.stop` in REST). Public buyer sign-in operations and admin
operations for sending sign-in links or creating embed sessions remain available to their
respective scopes.
EDD snapshot uploads and cutover writes use REST. The CLI also supports snapshot uploads.
MCP can reserve an EDD job and use its ID to check status, preflight, and continue. MCP's
`apiKeys_create` accepts `read` and `admin` scopes.
