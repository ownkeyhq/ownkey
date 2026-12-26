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
sdk="$artifacts/ownkeyhq-sdk-$version.tgz"
cli="$artifacts/ownkeyhq-cli-$version.tgz"
pnpm --filter @ownkeyhq/sdk pack --out "$sdk"
pnpm --filter @ownkeyhq/cli pack --out "$cli"

check_contents() {
  local archive="$1"
  shift
  printf '%s\n' package/{CHANGELOG.md,LICENSE,package.json} "$@" | LC_ALL=C sort > "$scratch/expected"
  tar -tzf "$archive" | LC_ALL=C sort > "$scratch/actual"
  diff -u "$scratch/expected" "$scratch/actual"
}

check_contents "$sdk" package/README.md package/dist/openapi.json package/dist/src/{client,devices,index}.{js,d.ts} package/dist/src/openapi.d.ts
check_contents "$cli" package/dist/bin/ownkey.mjs package/dist/src/{args,commands,context,main,output}.{js,d.ts}
tar -xzOf "$sdk" package/LICENSE | cmp - packages/sdk/LICENSE
tar -xzOf "$cli" package/LICENSE | cmp - packages/cli/LICENSE
echo 'Both npm archives match their exact file lists and ship their own LICENSE.'

mkdir "$scratch/install"
cd "$scratch/install"
printf '{}\n' > package.json
export NODE_OPTIONS=--no-experimental-strip-types
export npm_config_cache="$PWD/.npm-cache"
export npm_config_userconfig="$scratch/user-npmrc" npm_config_globalconfig=/dev/null
npm install --offline --ignore-scripts --no-audit --no-fund "$sdk" "$cli"
npx --offline --no @ownkeyhq/cli login --help | grep -F 'Usage: ownkey login --key <key>'
npx --offline --no @ownkeyhq/cli imports edd upload --help | grep -Fx 'Usage: ownkey imports edd upload <job> <file>'
npx --offline --no @ownkeyhq/cli provider-events list --help | grep -Fx 'Usage: ownkey provider-events list'
npx --offline --no @ownkeyhq/cli provider-events get --help | grep -Fx 'Usage: ownkey provider-events get <event>'
npx --offline --no @ownkeyhq/cli provider-events replay --help | grep -Fx 'Usage: ownkey provider-events replay <event>'
npx --offline --no @ownkeyhq/cli connections create --help | grep -F -- '--stripe-mode <billing|managed_payments>'
npx --offline --no @ownkeyhq/cli payments list --help | grep -F 'paddle_billing|stripe|edd'

node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { run } from '@ownkeyhq/cli';
import { createClient, putReleaseFile } from '@ownkeyhq/sdk';
import { createDeviceClient } from '@ownkeyhq/sdk/devices';
import spec from '@ownkeyhq/sdk/openapi.json' with { type: 'json' };

const baseUrl = 'https://example.invalid';
assert.equal(typeof createDeviceClient({baseUrl, productId: 'prd_test', fingerprint: 'test'}).start, 'function');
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

const receiptBytes = new TextEncoder().encode('%PDF-1.7\nSynthetic receipt\n%%EOF');
const cliOutput = [];
const uploadArgs = ['lemon-receipts', 'upload', 'con_fixture', 'pay_fixture', '--file', 'receipt.pdf', '--json'];
const uploadIo = {
  env: { OWNKEY_API_URL: baseUrl, OWNKEY_API_KEY: 'synthetic-seller-key' },
  readConfig: async () => null,
  writeConfig: async () => assert.fail('upload does not write config'),
  openFile: async (path) => {
    assert.equal(path, 'receipt.pdf');
    return { stream: new Blob([receiptBytes]).stream(), size: receiptBytes.length };
  },
  fetch: async (url, init) => {
    assert.equal(url, `${baseUrl}/v1/connections/con_fixture/lemon-receipts/pay_fixture`);
    const request = new Request(url, init);
    assert.equal(request.method, 'PUT');
    assert.equal(request.headers.get('content-length'), String(receiptBytes.length));
    assert.deepEqual(new Uint8Array(await request.arrayBuffer()), receiptBytes);
    return Response.json({ copied: true });
  },
  stdout: (text) => cliOutput.push(text),
  stderr: (text) => assert.fail(text),
  sleep: async () => {},
};
assert.equal(await run(uploadArgs, uploadIo), 0);
assert.deepEqual(JSON.parse(cliOutput.join('')), { copied: true });
const cliErrors = [];
assert.equal(await run([...uploadArgs, '--file', 'replacement.pdf'], {
  ...uploadIo,
  openFile: async () => assert.fail('duplicate file flag must fail before opening a file'),
  fetch: async () => assert.fail('duplicate file flag must fail before sending a request'),
  stderr: (text) => cliErrors.push(text),
}), 2);
assert.match(cliErrors.join(''), /--file takes one value/);

const publicUpdate = '/v1/products/{product_id}/update';
assert.equal(spec.paths[publicUpdate].post.operationId, 'releases.checkUpdate');
assert.deepEqual(spec.paths[publicUpdate].post.security, []);
const update = { version: '1.2.3', notes: 'Synthetic release', download_link: null };
const license = { valid: false, status: 'not_found', paid_until: null, activation_limit: null, activation: null };
const product = { product_id: 'prd_fixture' };
const key = { key: 'SYNTHETIC-LICENSE' };
const site = { site_url: 'https://site.example.com' };
const instance = { instance_id: 'synthetic-instance' };
const device = { fingerprint: 'synthetic-fingerprint' };
const siteActivation = { ...site, ...instance, kind: 'production' };
const deviceActivation = { ...instance, kind: 'machine' };
const found = { valid: true, status: 'valid', paid_until: null, activation_limit: 1 };
const cases = [
  ['licenses.validate', '/licenses/validate', key, license],
  ['licenses.validate', '/licenses/validate', { ...key, ...site }, { ...found, activation: siteActivation }],
  ['licenses.validate', '/licenses/validate', { ...key, ...instance }, { ...found, activation: siteActivation }],
  ['licenses.activate', '/licenses/activate', { ...key, ...site, environment: 'production' }, { ...siteActivation, created: true }],
  ['licenses.deactivate', '/licenses/deactivate', { ...key, ...site }, { deactivated: true }],
  ['licenses.deactivate', '/licenses/deactivate', { ...key, ...instance }, { deactivated: true }],
  ['licenses.activateMachine', '/licenses/machines/activate', { ...key, ...device }, { ...deviceActivation, created: true }],
  ['licenses.validateMachine', '/licenses/machines/validate', { ...key, ...instance }, { ...found, activation: deviceActivation }],
  ['licenses.validateMachine', '/licenses/machines/validate', { ...key, ...device }, { ...found, activation: deviceActivation }],
  ['licenses.deactivateMachine', '/licenses/machines/deactivate', { ...key, ...instance, ...device }, { deactivated: true }],
  ['releases.checkUpdate', '/update', { platform: 'linux', arch: 'arm64' }, update],
];
const requests = cases.values();
const publicClient = createClient({
  baseUrl,
  fetch: async (url, init) => {
    const [, path, input, output] = requests.next().value;
    const request = new Request(url, init);
    assert.equal(request.url, `${baseUrl}/v1/products/${product.product_id}${path}`);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), null);
    assert.equal(request.headers.get('content-type'), 'application/json');
    assert.deepEqual(await request.json(), input);
    return Response.json(output);
  },
});
for (const [name, path, input, output] of cases) {
  const operation = spec.paths[`/v1/products/{product_id}${path}`].post;
  assert.equal(operation.operationId, name);
  assert.deepEqual(operation.security, []);
  assert.deepEqual(await publicClient.call(name, { ...product, ...input }), output);
}
assert.equal(requests.next().done, true);
process.stdout.write('Installed SDK passed brands.list, six public license operations and releases.checkUpdate.\n');

const file = new Blob(['synthetic archive']);
await putReleaseFile({
  url: 'https://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.r2.cloudflarestorage.com/fixture/file.zip',
  headers: { 'content-type': 'application/zip', 'if-none-match': '*' },
}, { body: file.stream(), length: file.size }, async (url, init) => {
  const request = new Request(url, init);
  assert.equal(request.method, 'PUT');
  assert.equal(request.headers.get('authorization'), null);
  assert.equal(request.headers.get('if-none-match'), '*');
  assert.equal(request.headers.get('content-length'), String(file.size));
  assert.equal(await request.text(), 'synthetic archive');
  return new Response(null, { status: 200 });
});
process.stdout.write('Installed SDK streamed a release asset to the private transfer destination.\n');

const job = 'imp_fixture';
const receipt = { id: job, status: 'ready', phase: 'entitlements', counts: {}, expiresAt: '2026-01-01T00:00:00Z' };
const envelope = '{"snapshot":"synthetic fixture"}';
const bytes = new TextEncoder().encode(envelope);
const end = `${baseUrl}/v1/imports/edd/jobs/${job}/snapshot`;
let output = '';
assert.equal(await run(['imports', 'edd', 'upload', job, 'envelope.json', '--json'], {
  stdout: (text) => { output += text; },
  stderr: (text) => assert.fail(text),
  env: {},
  readConfig: async () => ({ url: baseUrl, key: 'synthetic-seller-key' }),
  openFile: async (path) => {
    assert.equal(path, 'envelope.json');
    return { stream: new Blob([bytes]).stream(), size: bytes.length };
  },
  fetch: async (url, init) => {
    const request = new Request(url, init);
    assert.equal(request.url, end);
    assert.equal(request.method, 'PUT');
    assert.equal(request.headers.get('authorization'), 'Bearer synthetic-seller-key');
    assert.equal(request.headers.get('content-type'), 'application/octet-stream');
    assert.equal(request.headers.get('content-length'), String(bytes.length));
    assert.equal(await request.text(), envelope);
    return Response.json(receipt);
  },
}), 0);
assert.deepEqual(JSON.parse(output), receipt);
process.stdout.write('Installed CLI sent the private EDD envelope as the binary body.\n');

output = '';
assert.equal(await run(['releases', 'remove-asset', 'rel_fixture', '--asset', 'ast_fixture', '--confirm', '--json'], {
  stdout: (text) => { output += text; },
  stderr: (text) => assert.fail(text),
  env: {},
  readConfig: async () => ({ url: baseUrl, key: 'synthetic-seller-key' }),
  fetch: async (url, init) => {
    const request = new Request(url, init);
    assert.equal(request.url, `${baseUrl}/v1/releases/rel_fixture/remove-asset`);
    assert.equal(request.method, 'POST');
    assert.deepEqual(await request.json(), { asset: 'ast_fixture', confirm: true });
    return Response.json({ ok: true });
  },
}), 0);
assert.deepEqual(JSON.parse(output), { ok: true });
process.stdout.write('Installed CLI transmitted explicit release file removal confirmation.\n');
JS

cat > types.mts <<'TS'
import { run, type Io } from '@ownkeyhq/cli';
import { createClient, type Input, type OpName, type Output } from '@ownkeyhq/sdk';
import type { operations, paths } from './node_modules/@ownkeyhq/sdk/dist/src/openapi.js';

declare const io: Io;
const exitCode: Promise<number> = run(['login', '--help'], io);
const client = createClient({ baseUrl: 'https://example.invalid' });
const product = { product_id: 'prd_fixture' };
const license = { ...product, key: 'SYNTHETIC-LICENSE' };
const site = { site_url: 'https://example.invalid' };
const instance = { instance_id: 'synthetic-instance' };
const device = { fingerprint: 'synthetic-fingerprint' };
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
  ? true : false;
type Assert<T extends true> = T;
type OldValidate = { key: string; site_url?: string; instance_id?: string };
type RawValidate = operations['licenses.validate']['requestBody']['content']['application/json'];
type PathValidate = paths['/v1/products/{product_id}/licenses/validate']['post']['requestBody']['content']['application/json'];
type OriginalValidateOperation = Assert<Equal<RawValidate, OldValidate>>;
type OriginalValidatePath = Assert<Equal<PathValidate, OldValidate>>;
type Properties<T> = { [K in keyof T]: T[K] };
type OriginalValidateInput = Assert<Equal<
  Properties<Input<'licenses.validate'>>,
  Properties<typeof product & OldValidate>
>>;
type SiteKind = 'production' | 'staging' | 'local';
type OriginalSiteActivation = Assert<Equal<
  NonNullable<Output<'licenses.validate'>['activation']>,
  { instance_id: string; site_url: string; kind: SiteKind }
>>;
type MachineActivation = Assert<Equal<
  NonNullable<Output<'licenses.validateMachine'>['activation']>,
  { instance_id: string; kind: 'machine' }
>>;
type MachineCreated = Assert<Equal<
  Output<'licenses.activateMachine'>,
  { instance_id: string; kind: 'machine'; created: boolean }
>>;
const keyOnly: Output<'licenses.validate'> = await client.call('licenses.validate', license);
const bySite: typeof keyOnly = await client.call('licenses.validate', { ...license, ...site });
const byInstance: typeof keyOnly = await client.call('licenses.validate', { ...license, ...instance });
const byBoth: typeof keyOnly = await client.call('licenses.validate', { ...license, ...site, ...instance });
const siteOn: Output<'licenses.activate'> = await client.call('licenses.activate', {
  ...license, ...site, environment: 'production',
});
const removedSite: Output<'licenses.deactivate'> = await client.call('licenses.deactivate', { ...license, ...site });
const removedInstance: typeof removedSite = await client.call('licenses.deactivate', { ...license, ...instance });
const machineOn: Output<'licenses.activateMachine'> = await client.call('licenses.activateMachine', {
  ...license, ...device,
});
const machineByInstance: Output<'licenses.validateMachine'> = await client.call('licenses.validateMachine', {
  ...license, ...instance,
});
const machineByFingerprint: typeof machineByInstance = await client.call('licenses.validateMachine', {
  ...license, ...device,
});
const machineOff: Output<'licenses.deactivateMachine'> = await client.call('licenses.deactivateMachine', {
  ...license, ...instance, ...device,
});
// @ts-expect-error A machine lookup needs a target.
await client.call('licenses.validateMachine', license);
// @ts-expect-error The machine activation response has no fingerprint.
machineOn.fingerprint;
const update: Output<'releases.checkUpdate'> = await client.call('releases.checkUpdate', product);
const targeted: typeof update = await client.call('releases.checkUpdate', {
  ...license, platform: 'linux', arch: 'arm64',
});
const licensePath: Input<'licenses.enable'> = { license: 'lic_fixture' };
await client.call('licenses.enable', licensePath);
await client.call('releases.yank', { release: 'rel_fixture' } as const);
// @ts-expect-error The API requires a release path parameter.
await client.call('releases.yank', {});
// @ts-expect-error The API accepts no JSON fields for this operation.
await client.call('licenses.enable', { ...licensePath, disabled: false });
const job: Input<'imports.edd.run'> = { job: 'imp_fixture' };
const receipt: Output<'imports.edd.run'> = await client.call('imports.edd.run', job);
const upload: typeof receipt = await client.call('imports.edd.upload', job, {
  body: new Uint8Array([1]), length: 1,
});

const paddle: Input<'payments.list'> = { provider: 'paddle_billing' };
const polar: Input<'payments.list'> = { provider: 'polar' };
const stripe: Input<'payments.list'> = { provider: 'stripe' };
const readonlyProviders = { providers: ['paddle_billing', 'polar', 'stripe'] } as const;
const combinedProviders: Input<'payments.list'> = { providers: [...readonlyProviders.providers] };
function appendProvider(filters: Input<'payments.list'>) {
  if ('providers' in filters) filters.providers?.push('polar');
}
appendProvider(combinedProviders);
const frozenProviders = Object.freeze(['polar'] as const);
const paymentTypes: 'new'[] = ['new'];
const omittedProvider: Input<'payments.list'> = { provider: undefined };
await client.call('payments.list', paddle);
await client.call('payments.list', polar);
await client.call('payments.list', stripe);
await client.call('payments.list', readonlyProviders);
await client.call('payments.list', { providers: frozenProviders, types: paymentTypes });
await client.call('payments.list', { providers: combinedProviders.providers, types: ['new'] as const });
function callWithInput<N extends OpName>(name: N, input: Input<N>): Promise<Output<N>> {
  return client.call<N>(name, input);
}
await callWithInput('payments.list', combinedProviders);
await client.call('payments.list', omittedProvider);
await client.call('payments.list', {});
// @ts-expect-error Copy a readonly array before storing it in a mutable Input.
const frozenInput: Input<'payments.list'> = { providers: frozenProviders };
const unsupportedProvider = { provider: 'dodo' } as const;
// @ts-expect-error The API only accepts supported payment providers.
const unsupportedFilter: Input<'payments.list'> = unsupportedProvider;
// @ts-expect-error The installed client must reject the same provider.
await client.call('payments.list', unsupportedProvider);
// @ts-expect-error Input also checks individual provider array elements.
const unsupportedProviders: Input<'payments.list'> = { providers: ['dodo'] };
// @ts-expect-error Arrays of provider filters only accept supported providers.
await client.call('payments.list', { providers: ['dodo'] } as const);
const customerQuery: Input<'customers.find'> = { email: 'buyer@example.invalid' };
await client.call('customers.find', customerQuery);
// @ts-expect-error The API requires a customer email.
const missingEmail: Input<'customers.find'> = {};
// @ts-expect-error The installed client requires the same email.
await client.call('customers.find', {});
// @ts-expect-error The API requires a product path parameter.
const missingProduct: Input<'releases.checkUpdate'> = {};
// @ts-expect-error The installed client requires the same product path parameter.
await client.call('releases.checkUpdate', {});
const readonlyPlanIds = ['pln_fixture'] as const;
const releaseAsset = { release: 'rel_fixture', filename: 'fixture.zip' };
const assetUpload = { body: new Uint8Array([1]), length: 1 };
function uploadWithSortedPlans(...args: Parameters<typeof client.call<'releases.addAsset'>>) {
  args[1].plan_ids?.sort();
  return client.call(...args);
}
await uploadWithSortedPlans('releases.addAsset', { ...releaseAsset, plan_ids: [...readonlyPlanIds] }, assetUpload);
await client.call('releases.addAsset', { ...releaseAsset, plan_ids: readonlyPlanIds }, assetUpload);
// @ts-expect-error The API requires a filename alongside the optional plan IDs.
await client.call('releases.addAsset', { release: releaseAsset.release, plan_ids: readonlyPlanIds }, assetUpload);
TS
check_types() {
  "$root/node_modules/.bin/bun" check --target=ES2023 --module=NodeNext --moduleResolution=NodeNext \
    --lib=ES2023,DOM,DOM.Iterable "$@" types.mts
}
echo 'Checking installed CLI and SDK declarations with default TypeScript settings.'
check_types
echo 'Checking installed CLI and SDK declarations with strict TypeScript settings.'
check_types --strict
echo 'Checking installed CLI and SDK declarations with exact optional property types.'
check_types --strict --exactOptionalPropertyTypes
echo 'Bun resolved installed CLI and SDK declarations in all three modes.'
