import { expect, it } from "vitest";
import { newLicenseKey } from "../src/licenses/keys";

it.each([
  ["GK", "GK"],
  [null, "OK"],
  ["", "OK"],
])("issues a UUIDv4 with the expected prefix for %s", (prefix, expectedPrefix) => {
  expect(newLicenseKey(prefix)).toMatch(
    new RegExp(
      `^${expectedPrefix}-[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$`,
    ),
  );
});
