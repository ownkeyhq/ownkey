#!/usr/bin/env bash
set -euo pipefail

# Go copies the repository license into a module zip if the module has none.
grep -Fxq 'MIT License' packages/sdk/LICENSE
for client in packages/cli sdks/*/; do
  test ! -L "${client%/}/LICENSE"
  cmp packages/sdk/LICENSE "${client%/}/LICENSE"
done
node <<'JS'
const assert = require('node:assert/strict');
for (const client of ['cli', 'sdk']) {
  assert.equal(require(`./packages/${client}/package.json`).license, 'MIT');
}
JS
grep -Fxq '// SPDX-License-Identifier: MIT' Package.swift
