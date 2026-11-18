# Ownkey

License keys, site activations, releases and update delivery for software sellers. The payment
provider only takes the money. [SPEC.md](SPEC.md) is the product contract.

## Layout

```
apps/worker      Cloudflare Worker (Hono): /health today; /v1, /wp, /download, /webhooks, /mcp later
packages/core    D1 schema (Drizzle), ids, time, the redacting log()
```

## Develop

```sh
pnpm install
pnpm check            # lint, typecheck, tests (Vitest in the Workers runtime)
```

After a change to `packages/core/src/db/schema.ts`, generate the next migration and commit it:

```sh
pnpm --filter @ownkey/core db:generate
```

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
environments, and prints a line only for what it creates. `pnpm deploy:staging` applies pending
migrations to staging, deploys the committed head, and waits until
`https://api-staging.ownkey.dev/health` reports it. Production deploys only from GitHub Actions,
after CI passes on `main` (`.github/workflows/deploy.yml`).
