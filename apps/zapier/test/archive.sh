#!/usr/bin/env bash
set -euo pipefail

# The CLI builds from its working directory. Keep both archives and all test
# dependencies outside the workspace packages and never copy local credentials.
mkdir -p ../../.amp/in
work=$(mktemp -d "$PWD/../../.amp/in/zapier-test.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
sdk=$(node --input-type=module -e 'import app from "./index.js"; console.log(app.platformVersion)')
mkdir "$work/app"
cp *.js package.json .gitignore "$work/app/"
cp test/packaged.mjs "$work/"
npm install --prefix "$work" --no-save --ignore-scripts --no-audit --no-fund "zapier-platform-cli@$sdk" nock@14.0.17
cd "$work/app"
npm install --save-exact --ignore-scripts --no-audit --no-fund "zapier-platform-core@$sdk"
for mode in test live; do
  OWNKEY_ENVIRONMENT=$mode ../node_modules/.bin/zapier-platform validate --without-style
  OWNKEY_ENVIRONMENT=$mode ../node_modules/.bin/zapier-platform build --skip-dep-install
  unzip -q build/build.zip -d ../extracted
  env -u OWNKEY_ENVIRONMENT node ../packaged.mjs "$mode"
  rm -r ../extracted
done
