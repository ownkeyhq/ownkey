import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { localWranglerConfig, wranglerBin } from "../.claude/skills/verify-ownkey/local.mjs";

const { unstable_getVarsForDev } = createRequire(wranglerBin)("wrangler");

test("rule-22: local Wrangler loads the offline signing secret only when supplied", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ownkey-dev-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const { vars, secrets } = localWranglerConfig().env.staging;
  assert.deepEqual(secrets.required, ["CREDENTIALS_KEY", "DOWNLOAD_HMAC_KEY"]);
  const file = join(dir, ".dev.vars");
  const load = () =>
    unstable_getVarsForDev(join(dir, "wrangler.json"), undefined, vars, "staging", true, secrets);
  const required = "CREDENTIALS_KEY=test\nDOWNLOAD_HMAC_KEY=test\n";
  writeFileSync(file, required);
  assert.ok(!load().OFFLINE_SIGNING_KEY?.value);
  writeFileSync(file, `${required}OFFLINE_SIGNING_KEY=local-only\nUNRELATED=ignored\n`);
  const bindings = load();
  assert.deepEqual(bindings.OFFLINE_SIGNING_KEY, { type: "secret_text", value: "local-only" });
  assert.equal(bindings.UNRELATED, undefined);
  writeFileSync(`${file}.staging`, required);
  assert.ok(!load().OFFLINE_SIGNING_KEY?.value);
});
