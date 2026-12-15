# Contributing to Ownkey

Open a pull request that describes the problem, your change, and how you checked it. Include a
test for a bug fix or a change to the rules in [SPEC.md](SPEC.md). Use synthetic data in tests
and examples. Follow [AGENTS.md](AGENTS.md) for the repository's conventions.

For a change sellers, buyers, or developers will notice, include a short English
[release note](.changeset/README.md) in the same pull request.

## Sign the contributor license agreement

Every outside contributor must read the [Ownkey CLA](CLA.md) and post this comment from their
own GitHub account on the pull request:

```text
I have read and agree to the Ownkey CLA v1
```

The agreement lets you keep ownership of your work and gives Devoice LLC the rights to run the
hosted service and distribute your contribution under other license terms. The check remembers
your signature for future pull requests covered by this version. If you open the pull request,
include a commit authored with an email linked to your GitHub account. Keep each pull request to
at most 100 commits so the check can see every contributor. Post `recheck` as a new comment if the
check needs to run again.

## Run the checks locally

Use the Node.js version in [`.nvmrc`](.nvmrc) and the pnpm version in [`package.json`](package.json).

```sh
pnpm install --frozen-lockfile
pnpm check
```

After committing, run `pnpm ci:local` from a clean worktree before opening or updating the pull
request. See [checks and commands](AGENTS.md#checks-and-commands) for regenerating migrations, API
types, and Worker bindings.
