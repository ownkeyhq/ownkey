# Ownkey

License keys, site activations, releases and update delivery for software sellers. The payment
provider only takes the money. [SPEC.md](SPEC.md) is the product contract.

## Layout

```
apps/worker      Cloudflare Worker: API, webhooks, downloads, MCP, queues and cron
apps/web         seller dashboard and customer account
packages/core    operation registry, D1 schema, license rules and provider adapters
packages/embed   embeddable customer account
packages/sdk     openapi.json dumped from the operation registry, its types, a fetch client
packages/cli     the ownkey command line, built from the SDK's operation list
```

## Seller documentation

The [Help Center](https://ownkey.dev/docs) covers using Ownkey, including the
[CLI](https://ownkey.dev/docs/cli-reference-4q7g0),
[MCP](https://ownkey.dev/docs/mcp-server-6kxtq) and
[publishing releases](https://ownkey.dev/docs/releases-and-updates-au92r).

## Develop

```sh
pnpm install
pnpm check            # lint, typecheck, tests (Vitest in the Workers runtime)
```

Run `pnpm ci:local` from a committed worktree before opening or updating a pull request. It also
checks the deployment scripts, npm packages, and generated files. GitHub Actions runs the same
checks on pushes to `main` before production deployment.

After a change to `packages/core/src/db/schema.ts`, generate the next migration and commit it:

```sh
pnpm --filter @ownkey/core db:generate
```

After a change to an operation in `packages/core/src/ops/`, regenerate `packages/sdk/openapi.json`
and its types, and commit them:

```sh
pnpm openapi
```

Run the CLI from the checkout with `pnpm ownkey <command>`, for example:

```sh
pnpm ownkey login --key ok_test_… --url https://api-staging.ownkey.dev
pnpm ownkey brands list
pnpm ownkey releases push sample-plugin 1.2.3 dist/sample-plugin.zip --channel beta
pnpm ownkey help
```

Use a staging key with `https://api-staging.ownkey.dev/mcp` to test MCP. The CLI accepts
`OWNKEY_API_KEY` and `OWNKEY_API_URL` for scripted use.

After a change to `apps/worker/wrangler.jsonc`, regenerate the binding types:

```sh
pnpm --filter @ownkey/worker types
```

## Environments

| Env | API | Dashboard | D1 and R2 |
|---|---|---|---|
| staging | `api-staging.ownkey.dev` | `app-staging.ownkey.dev` | `ownkey-staging` |
| production | `api.ownkey.dev` | `app.ownkey.dev` | `ownkey-production` |

`scripts/provision.sh` creates the D1 databases, R2 buckets, queues and secrets of both
environments, and prints a line only for what it creates. Each domain production sends email from
also needs a delivery event subscription, see
[delivery tracking](packages/core/src/emails/README.md#delivery-tracking). `pnpm deploy:staging` applies pending
migrations to staging, deploys the committed head, and waits until
`https://api-staging.ownkey.dev/health` reports it. Production deploys only from GitHub Actions,
after CI passes on `main` (`.github/workflows/deploy.yml`).

## Technical documentation

- [Payment provider adapters and store migrations](docs/providers.md)
- [Portable export format and self-hosted migration](docs/data-export.md)
- [Operator runbooks](docs/runbooks)

## License

Ownkey is licensed under [AGPL-3.0-only](LICENSE). The TypeScript SDK and CLI are licensed under
MIT. See [LICENSING.md](LICENSING.md) for details.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks and how to sign the contributor license
agreement on a pull request.
