import { registry } from "@ownkey/core";
import { beforeAll, describe, expect, it } from "vitest";
import { toolName } from "../src/mcp";
import { api, callTool, mcp, type Seller, seedSeller } from "./helpers";

let seller: Seller;
beforeAll(async () => {
  seller = await seedSeller();
});

describe("operation registry", () => {
  it("publishes every operation in /openapi.json without a key", async () => {
    const res = await api(null, "GET", "/openapi.json");
    expect(res.status).toBe(200);
    const ids: string[] = [];
    for (const methods of Object.values(
      res.body.paths as Record<string, Record<string, { operationId: string }>>,
    )) {
      for (const operation of Object.values(methods)) ids.push(operation.operationId);
    }
    expect(ids.sort()).toEqual([...registry.keys()].sort());
    expect(res.body.servers).toEqual([{ url: "https://api-staging.ownkey.dev" }]);
  });

  it.each([
    ["/v1/licenses", ["q", "product", "sort", "before_sites"], ["products", "statuses"]],
    ["/v1/payments", ["q", "product", "sort", "currency"], ["products", "providers", "types"]],
  ])("documents optional filters and sorts for GET %s", async (path, scalars, arrays) => {
    const { body } = await api(null, "GET", "/openapi.json");
    const parameters = body.paths[path].get.parameters;
    for (const name of scalars) {
      expect(parameters).toContainEqual(
        expect.objectContaining({ name, in: "query", required: false }),
      );
    }
    for (const name of arrays) {
      expect(parameters).toContainEqual(
        expect.objectContaining({
          name,
          in: "query",
          required: false,
          style: "form",
          explode: true,
        }),
      );
    }
  });

  it("lists the seller operations available through MCP for an admin key", async () => {
    const res = await mcp(seller.admin, "tools/list");
    expect(res.status).toBe(200);
    const names = (res.body.result.tools as { name: string }[]).map((t) => t.name).sort();
    const sellerOps = [...registry.values()].filter(
      (op) => op.scope !== "customer" && op.mcp !== false,
    );
    expect(names).toEqual(sellerOps.map((op) => toolName(op.name)).sort());
    expect(names).not.toContain("account_get");
    expect(names).not.toContain("licenses_eddLegacy");
    expect(names).not.toContain("imports_edd_upload");
    const tools = res.body.result.tools as { name: string; inputSchema: unknown }[];
    expect(tools).toContainEqual(
      expect.objectContaining({
        name: "releases_addAsset",
        inputSchema: expect.objectContaining({
          required: expect.arrayContaining(["content_base64"]),
        }),
      }),
    );
    expect(tools.filter((tool) => /imports_edd_(status|plan|run)/.test(tool.name))).toEqual(
      ["status", "plan", "run"].map((op) =>
        expect.objectContaining({
          name: `imports_edd_${op}`,
          inputSchema: expect.objectContaining({
            properties: { job: expect.any(Object) },
            required: ["job"],
          }),
        }),
      ),
    );
  });

  it("lists only read and public operations as MCP tools for a read key", async () => {
    const res = await mcp(seller.read, "tools/list");
    const names = (res.body.result.tools as { name: string }[]).map((t) => t.name).sort();
    const reads = [...registry.values()]
      .filter((op) => op.scope !== "admin" && op.scope !== "customer" && op.mcp !== false)
      .map((op) => toolName(op.name));
    expect(names).toEqual(reads.sort());
    expect(names).not.toContain("brands_create");
  });

  it("refuses a write operation to a read key over REST with 403", async () => {
    const res = await api(seller.read, "POST", "/v1/brands", { slug: "x", name: "X" });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("forbidden");
    expect((await api(seller.read, "GET", "/v1/brands")).status).toBe(200);
  });

  it("refuses a write operation to a read key over MCP", async () => {
    const res = await callTool(seller.read, "brands_create", { slug: "x", name: "X" });
    expect(res.isError).toBe(true);
    expect(res.data.error.code).toBe("forbidden");
  });

  it("runs the same operation through REST and MCP with the same result", async () => {
    const rest = await api(seller.admin, "POST", "/v1/brands", {
      slug: "ghost-kit",
      name: "Ghost Kit",
    });
    expect(rest.status).toBe(200);
    const tool = await callTool(seller.admin, "brands_get", { brand: "ghost-kit" });
    expect(tool.isError).toBe(false);
    expect(tool.data).toEqual(rest.body);
  });

  it("returns invalid_input with the field for a bad body", async () => {
    const res = await api(seller.admin, "POST", "/v1/brands", { slug: "Not A Slug", name: "" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("invalid_input");
    expect(res.body.error.message).toMatch(/slug/);
    expect(res.body.error.message).toMatch(/name/);
  });
});
