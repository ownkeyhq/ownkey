# Working on Ownkey

[SPEC.md](SPEC.md) is the product contract. Follow it and its linked domain guides, or update the
contract with an intentional behavior change. Keep the [product rule IDs](SPEC.md#product-rules)
stable and use them in the matching test names.

| Task | Read | Start in |
|---|---|---|
| Operations, REST, MCP, CLI, or permissions | [Architecture](docs/architecture.md) | [Operation registry](packages/core/src/ops/index.ts), [Worker](apps/worker/src), [SDK](packages/sdk), [CLI](packages/cli) |
| Keys, activation limits, grace, or renewal dates | [Licensing](docs/licensing.md) | [Licenses](packages/core/src/licenses), [Sites](packages/core/src/sites), [activation tests](apps/worker/test/activations.test.ts) |
| Checkout, incoming events, or importing a store | [Adapter guide](docs/providers.md), [integration reference](docs/provider-reference.md), [EDD import](scripts/edd/README.md) | [Provider adapters](packages/core/src/providers), [Checkouts](packages/core/src/billing/checkouts.ts) |
| Seller usage, billing, or release quotas | [Billing](docs/billing.md), [Releases](docs/releases.md) | [Billing](packages/core/src/billing), [Releases](packages/core/src/releases) |
| Seller dashboard, account, or embed | [Design](DESIGN.md), [Customer account](docs/customer-account.md) | [Web](apps/web/src), [Embed](packages/embed/src), [local verification](.claude/skills/verify-ownkey/SKILL.md) |
| Email, notifications, or scheduled work | [Email](docs/email.md), [operator runbooks](docs/runbooks/README.md) | [Email](packages/core/src/emails), [Queue and cron handlers](apps/worker/src/queues.ts) |
| Persistence or portable data | [Data model](docs/architecture.md#data), [Export format](docs/data-export.md) | [Schema](packages/core/src/db/schema.ts), [migrations](apps/worker/migrations) |
| User-facing changes and GitHub Releases | [Release notes](.changeset/README.md) | [Changesets](.changeset/) |

## Checks and commands

- From the root, run one file with `pnpm --filter @ownkey/core test test/tiers.test.ts` or `pnpm --filter @ownkey/worker test test/health.test.ts`. Substitute a package-relative path and append `-t 'test name'` to narrow it further. The Worker command builds the web assets first.
- Follow [local development](README.md#local-development) to install and run `pnpm check`.
- Run `pnpm ci:local` from a committed, clean tree before opening or updating a pull request.
- Times in an Amp orb (4 CPUs):

  | Command | Time |
  | --- | --- |
  | `pnpm install --frozen-lockfile` | 5 s |
  | `pnpm lint` | 1 s |
  | `pnpm typecheck` (`bun check` per package) | 1 s |
  | `pnpm --filter @ownkey/web build` | 2 s |
  | `pnpm test` | 1 min, almost all of it the Worker tests |
  | `pnpm check` | 1 min |
  | `pnpm ci:local` | 1 min |
- [CI](.github/workflows/ci.yml) splits `pnpm ci:local` over five runners. When an `explore()` model
  check is slow and keeps all its state in D1 and local variables, give its world a `save()`, as in
  [webhooks.model.test.ts](apps/worker/test/webhooks.model.test.ts).
- In an orb, `amp orb services ensure` starts the local Worker from
  [.amp/services.yaml](.amp/services.yaml). The Dashboard portal serves the app and the API portal
  serves the API, each on its own host as in production. Seed and sign in with the
  [verifier](.claude/skills/verify-ownkey/SKILL.md), passing `OWNKEY_PORT=3790` and the two portal
  origins as `OWNKEY_APP_ORIGIN` and `OWNKEY_API_ORIGIN`.
- Regenerate migrations with `pnpm --filter @ownkey/core db:generate` after a schema change,
  API definitions with `pnpm openapi` after a registry change, and bindings with
  `pnpm --filter @ownkey/worker types` after changing Worker configuration.
- Tests that use D1, R2, Queues, or the Worker run in [apps/worker/test](apps/worker/test).
  Use the existing fixture helpers or `newId()` to give each parameterized Worker case distinct
  D1 primary keys. Keep pure tests in their packages. Use synthetic data.
- The [deploy workflow](.github/workflows/deploy.yml) is the production release path from
  `main`. On the hosted project, `pnpm deploy:staging` deploys a clean commit and checks its health.
