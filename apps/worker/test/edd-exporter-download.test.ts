import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import exporter from "../../../scripts/edd/export.php?raw";
import { dashboard, seedDashboardUser, signIn } from "./dashboard-keys";

const path = "/app/imports/edd/export.php";

async function sessionAs(role: "owner" | "admin" | "support") {
  return signIn(await seedDashboardUser(role));
}

describe("EDD exporter download", () => {
  it("gives an owner or admin the repository exporter as a file to save", async () => {
    for (const role of ["owner", "admin"] as const) {
      const response = await dashboard(path, { method: "GET", cookie: await sessionAs(role) });

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(response.headers.get("content-disposition")).toBe('attachment; filename="export.php"');
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await response.text()).toBe(exporter);
    }
  });

  it("answers HEAD with the size and no body", async () => {
    const response = await dashboard(path, { method: "HEAD", cookie: await sessionAs("owner") });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(
      String(new TextEncoder().encode(exporter).byteLength),
    );
    expect(await response.text()).toBe("");
  });

  it("refuses visitors without a session and sellers without write access", async () => {
    const signedOut = await dashboard(path, { method: "GET" });
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("cache-control")).toBe("private, no-store");

    const support = await dashboard(path, { method: "GET", cookie: await sessionAs("support") });
    expect(support.status).toBe(403);
    expect(await support.text()).not.toContain("<?php");
  });

  it("is reachable only through the signed-in route", async () => {
    const cookie = await sessionAs("owner");
    for (const [host, url] of [
      [env.API_ORIGIN, path],
      [env.APP_ORIGIN, "/edd/export.php"],
      [env.API_ORIGIN, "/edd/export.php"],
    ] as const) {
      const response = await dashboard(url, { method: "GET", cookie, host });
      expect(response.status, `${host}${url}`).toBe(404);
      expect(await response.text()).not.toContain("<?php");
    }
  });
});
