import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("GET /health", () => {
  it("returns the deployed commit and environment", async () => {
    const res = await SELF.fetch("https://api-staging.ownkey.dev/health");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: true,
      commit: "test-commit",
      env: "staging",
      release_file_write_gate: 1,
    });
  });

  it("answers HEAD without a body", async () => {
    const res = await SELF.fetch("https://api-staging.ownkey.dev/health", { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });
});

describe("unknown routes", () => {
  it.each([
    ["GET", "/nope"],
    ["POST", "/health"],
    ["GET", "/health/extra"],
    ["GET", "//health"],
    ["GET", "/%E0%A4%A"],
  ])("%s %s returns the JSON 404", async (method, path) => {
    const res = await SELF.fetch(`https://api-staging.ownkey.dev${path}`, { method });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
  });
});
