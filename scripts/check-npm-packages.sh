#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
root="$PWD"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
artifacts="$scratch"
if [[ $# -gt 0 ]]; then
  mkdir -p -- "$1"
  artifacts="$(cd -- "$1" && pwd)"
fi

version=$(node -p 'require("./packages/sdk/package.json").version')
sdk="$artifacts/ownkey-sdk-$version.tgz"
cli="$artifacts/ownkey-cli-$version.tgz"
pnpm --filter @ownkey/sdk pack --out "$sdk"
pnpm --filter @ownkey/cli pack --out "$cli"

check_contents() {
  local archive="$1"
  shift
  printf '%s\n' package/{CHANGELOG.md,package.json} "$@" | LC_ALL=C sort > "$scratch/expected"
  tar -tzf "$archive" | LC_ALL=C sort > "$scratch/actual"
  diff -u "$scratch/expected" "$scratch/actual"
}

check_contents "$sdk" package/dist/openapi.json package/dist/src/{client,index}.{js,d.ts} package/dist/src/openapi.d.ts
check_contents "$cli" package/dist/bin/ownkey.mjs package/dist/src/{args,commands,context,main,output}.{js,d.ts}
echo 'Both npm archives match their exact file lists.'

mkdir "$scratch/install"
cd "$scratch/install"
printf '{}\n' > package.json
export NODE_OPTIONS=--no-experimental-strip-types
export npm_config_cache="$PWD/.npm-cache"
export npm_config_userconfig="$scratch/user-npmrc" npm_config_globalconfig=/dev/null
npm install --offline --ignore-scripts --no-audit --no-fund "$sdk" "$cli"
npx --offline --no @ownkey/cli login --help | grep -F 'Usage: ownkey login --key <key>'

node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { run } from '@ownkey/cli';
import { createClient } from '@ownkey/sdk';
import spec from '@ownkey/sdk/openapi.json' with { type: 'json' };

const baseUrl = 'https://example.invalid';
const seller = createClient({
  baseUrl,
  key: 'synthetic-seller-key',
  fetch: async (url, init) => {
    const request = new Request(url, init);
    assert.equal(request.url, `${baseUrl}/v1/brands`);
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.get('authorization'), 'Bearer synthetic-seller-key');
    return Response.json({ brands: [] });
  },
});
assert.equal(typeof run, 'function');
assert.deepEqual(await seller.call('brands.list', {}), { brands: [] });

const publicUpdate = '/v1/products/{product_id}/update';
assert.equal(spec.paths[publicUpdate].post.operationId, 'releases.checkUpdate');
assert.deepEqual(spec.paths[publicUpdate].post.security, []);
const update = { version: '1.2.3', notes: 'Synthetic release', download_link: null };
const license = { valid: false, status: 'not_found', paid_until: null, activation_limit: null, activation: null };
const publicClient = createClient({
  baseUrl,
  fetch: async (url, init) => {
    const request = new Request(url, init);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), null);
    assert.equal(request.headers.get('content-type'), 'application/json');
    if (request.url === `${baseUrl}/v1/products/prd_fixture/licenses/validate`) {
      assert.deepEqual(await request.json(), { key: 'SYNTHETIC-LICENSE' });
      return Response.json(license);
    }
    assert.equal(request.url, `${baseUrl}/v1/products/prd_fixture/update`);
    assert.deepEqual(await request.json(), { platform: 'linux', arch: 'arm64' });
    return Response.json(update);
  },
});
assert.deepEqual(await publicClient.call('licenses.validate', {
  product_id: 'prd_fixture', key: 'SYNTHETIC-LICENSE',
}), license);
assert.deepEqual(await publicClient.call('releases.checkUpdate', {
  product_id: 'prd_fixture', platform: 'linux', arch: 'arm64',
}), update);
process.stdout.write('Installed SDK passed brands.list, licenses.validate and releases.checkUpdate.\n');
JS

cat > types.mts <<'TS'
import { run, type Io } from '@ownkey/cli';
import { createClient, type Output } from '@ownkey/sdk';

declare const io: Io;
const exitCode: Promise<number> = run(['login', '--help'], io);
const update: Output<'releases.checkUpdate'> = await createClient({ baseUrl: 'https://example.invalid' })
  .call('releases.checkUpdate', { product_id: 'prd_fixture' });
TS
"$root/packages/sdk/node_modules/.bin/tsc" --noEmit --strict --target ES2023 --module NodeNext --lib ES2023,DOM,DOM.Iterable types.mts
echo 'TypeScript resolved installed CLI and SDK declarations.'
