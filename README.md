# Ownkey

Ownkey manages license keys, site and machine activations, and release delivery for software
sellers. Connect a payment provider to issue or renew licenses from paid orders. Publish files once,
then let buyers download them from their account or receive updates in the software they use.

- [Help Center](https://ownkey.dev/docs) for sellers and buyers.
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

## Self-hosting

Ownkey runs on Cloudflare Workers with D1, private R2, Queues, and Email Sending. Use the
[Worker configuration](apps/worker/wrangler.jsonc) as the starting point for your own
account and configure separate HTTPS origins for the API and dashboard.

1. Provision D1, R2 and queues in your Cloudflare account. [`scripts/provision.sh resources production`](scripts/provision.sh)
   creates the main resources when you keep the default names. Point the D1 database IDs,
   bucket and queue bindings, routes, `API_ORIGIN`, `APP_ORIGIN` and email sender at your resources.
2. Configure `CREDENTIALS_KEY` and `DOWNLOAD_HMAC_KEY` as Worker secrets. Set up an authorized
   Email Sending domain and its [sender and delivery settings](packages/core/src/emails/README.md).
3. Build the dashboard with `pnpm --filter @ownkey/web build`. Apply
   [the D1 migrations](apps/worker/migrations) and deploy with Wrangler using your configuration.
   Verify `GET /health` on both origins.
4. Create the first seller and owner with [`pnpm ownkey-admin bootstrap`](scripts/ownkey-admin.ts)
   against your own D1 database. The script uses the default database names. Pass
   `--env production --email <owner-email> --seller <seller-name>` for your deployment.
   Keep the one-time API key it prints in your secret store.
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
| [`packages/cli`](packages/cli) | `ownkey` command line |

## License

Ownkey is licensed under [AGPL-3.0-only](LICENSE). The TypeScript SDK and CLI are licensed under
MIT. See [LICENSING.md](LICENSING.md) for details.
