# Ownkey

Ownkey manages license keys, site and machine activations, and release delivery for software
sellers. Connect a payment provider to issue or renew licenses from paid orders. Publish files once,
then let buyers download them from their account or receive updates in the software they use.

- [Help Center](https://ownkey.dev/docs) for sellers and buyers.
- [Desktop apps](docs/desktop.md) for account activation, SDKs, offline licenses, trials and native updates.
- [CLI](https://ownkey.dev/docs/cli-reference-4q7g0),
  [MCP](https://ownkey.dev/docs/mcp-server-6kxtq), and [REST API](packages/sdk/openapi.json) for integrations.
- [Product contract](SPEC.md) for behavior and compatibility requirements.
- [Contributing](CONTRIBUTING.md) and [repository guidance](AGENTS.md) for changes to Ownkey.

## Local development

Use the Node.js version in [`.nvmrc`](.nvmrc) and the pnpm version in [`package.json`](package.json).

```sh
pnpm install --frozen-lockfile
pnpm check
```

To start a local Worker with a dashboard and synthetic data, run these from the repository root.

```sh
node .claude/skills/verify-ownkey/verify.mjs start
node .claude/skills/verify-ownkey/verify.mjs seed
node .claude/skills/verify-ownkey/verify.mjs signin --seller full --role owner
```

Open the sign-in link printed by the last command. Run the same script with `stop` when you finish.
See the [local verification guide](.claude/skills/verify-ownkey/SKILL.md) for ports and test data.
Try the CLI from the checkout with `pnpm ownkey help`.

To test [offline licenses](docs/desktop.md#enable-offline-checks), set a positive number of offline
days on the plan. After the first `start`, add `OFFLINE_SIGNING_KEY` (a test-only Ed25519 private
key in base64 PKCS#8 DER) to `apps/worker/.dev.vars`, keeping both generated keys. If you use
`.dev.vars.staging`, put all three keys there instead. Run `stop` and `start` to reload them.
Without a signing key, `devices.check` still works and returns `offline_license: null`.

## Self-hosting

Ownkey runs on Cloudflare Workers with D1, private R2, Queues, and Email Sending. Use the
[Worker configuration](apps/worker/wrangler.jsonc) as the starting point for your own
account and configure separate HTTPS origins for the API and dashboard. See the
[self-hosting guide](https://ownkey.dev/docs/self-hosting-e3rag) for the full setup.

1. From the repository root, run `scripts/provision.sh resources production` to create D1, the
   release bucket and the queues with the default names. In `apps/worker`, create the private
   backup bucket, which the Worker needs even when backups are off:

   ```bash
   pnpm exec wrangler r2 bucket create ownkey-backups-production
   ```

   If Wrangler offers to add the bucket to the configuration, decline. The binding is already
   there. Point the D1 database IDs, routes, `API_ORIGIN`, `APP_ORIGIN` and email sender in the
   `production` configuration at your resources. Set up an authorized Email Sending domain and
   its [sender and delivery settings](packages/core/src/emails/README.md).
2. Before the first deploy, create a private secrets file outside the repository. Generate
   these keys once and keep a copy in your secret store.

   ```bash
   (umask 077; printf 'CREDENTIALS_KEY=%s\nDOWNLOAD_HMAC_KEY=%s\n' "$(openssl rand -base64 32)" "$(openssl rand -base64 32)" > ~/ownkey-secrets.env)
   ```

3. In `apps/worker`, build the dashboard, apply [the D1 migrations](apps/worker/migrations)
   and pass the secrets to Wrangler with the first deploy:

   ```bash
   pnpm --filter @ownkey/web build
   pnpm exec wrangler d1 migrations apply ownkey-production --remote --env production
   pnpm exec wrangler deploy --env production --var COMMIT_SHA:$(git rev-parse HEAD) --secrets-file ~/ownkey-secrets.env
   ```

   Verify `GET /health` on both origins. Once the keys are in your secret store, delete the
   local secrets file. Cloudflare keeps the keys for later deploys, so omit `--secrets-file`
   on those deploys.
4. From the repository root, create the first seller and owner with
   [`pnpm ownkey-admin bootstrap`](scripts/ownkey-admin.ts) against your own D1 database.
   The script uses the default database names. Pass
   `--env production --email <owner-email> --seller <seller-name>` for your deployment.
   Keep the one-time API key it prints in your secret store. To let another person sign in to
   that seller's dashboard, run `pnpm ownkey-admin member --env production --owner <owner-email>
   --email <email> --role admin|support`.
   Use [the provider setup guide](https://ownkey.dev/docs/payment-providers-kzxty) to connect payments.

See the [operator runbooks](docs/runbooks/README.md) for backup, recovery, diagnostics, and
optional billing. See [seller data export](docs/data-export.md) for moving data between installations.

## Repository layout

| Path | Owns |
|---|---|
| [`apps/worker`](apps/worker) | Worker, APIs, webhook intake, downloads, queues, and cron |
| [`apps/web`](apps/web) | Seller dashboard and customer account |
| [`packages/core`](packages/core) | Operation registry, schema, licensing, and payment provider adapters |
| [`packages/embed`](packages/embed) | Account embed script |
| [`packages/sdk`](packages/sdk) | TypeScript client and generated OpenAPI |
| [`sdks`](sdks) | Swift, Go, Rust and C# device clients |
| [`packages/cli`](packages/cli) | `ownkey` command line |

## License

Ownkey is licensed under [AGPL-3.0-only](LICENSE). The TypeScript, Swift, Go, Rust and C# SDKs
and the CLI are licensed under [MIT](packages/sdk/LICENSE). See [LICENSING.md](LICENSING.md)
for the files covered by each license.
