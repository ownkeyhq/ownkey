import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { seal } from "../../../packages/core/src/crypto/secretbox";
import { api, seedCatalog, seedSeller } from "./helpers";

it("P-F1: product operations and purchase and account reads survive the legacy column drop", async () => {
  const seller = await seedSeller();
  const { brand, product, plan } = await seedCatalog(seller);
  await api(seller.admin, "PATCH", `/v1/brands/${brand.id}`, {
    domain: "fixture.example",
    account_url: "https://fixture.example/purchase/",
    embed_origins: ["https://fixture.example"],
  });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO customers (id, seller_id, email) VALUES ('cus_fields', ?, 'buyer@example.test')",
    ).bind(seller.sellerId),
    env.DB.prepare(
      "INSERT INTO licenses (id, seller_id, key, key_normalized, product_id, plan_id, customer_id, source) VALUES ('lic_fields', ?, 'TEST-FIELDS', 'TEST-FIELDS', ?, ?, 'cus_fields', 'manual')",
    ).bind(seller.sellerId, product.id, plan.id),
    env.DB.prepare("ALTER TABLE products DROP COLUMN kind"),
    env.DB.prepare("ALTER TABLE products DROP COLUMN wp_slug"),
  ]);

  const path = "/v1/products";
  const install_instructions = "Unpack the ZIP.";
  const patched = await api(seller.admin, "PATCH", `${path}/${product.id}`, {
    install_instructions,
  });
  expect(patched).toMatchObject({ status: 200, body: { id: product.id, install_instructions } });
  expect(await api(seller.read, "GET", `${path}/${product.slug}`)).toMatchObject({
    status: 200,
    body: { id: product.id, install_instructions },
  });
  expect(await api(seller.read, "GET", path)).toMatchObject({
    status: 200,
    body: { products: [{ id: product.id, install_instructions }] },
  });

  const input = {
    brand: brand.id,
    slug: "new-after-drop",
    name: "New Product",
    install_instructions,
  };
  expect(await api(seller.admin, "POST", path, input)).toMatchObject({
    status: 200,
    body: { slug: input.slug, install_instructions },
  });
  expect(await api(seller.admin, "POST", path, input)).toMatchObject({ status: 409 });
  expect(await api(seller.read, "GET", `/v1/plans?product=${product.id}`)).toMatchObject({
    status: 200,
    body: { plans: [{ id: plan.id }] },
  });
  expect(await api(null, "POST", `${path}/${product.id}/update`, {})).toMatchObject({
    status: 200,
    body: { version: null },
  });

  const { body: session } = await api(seller.admin, "POST", "/v1/customers/cus_fields/sessions");
  expect(await api(session.token, "GET", `/v1/account?brand=${brand.id}`)).toMatchObject({
    status: 200,
    body: { licenses: [{ id: "lic_fields", product: { id: product.id, name: product.name } }] },
  });
  const scope = await seal(env.CREDENTIALS_KEY, "lic_fields", `ownkey:purchase:v1:${brand.id}`);
  expect(
    await api(null, "POST", `/app/account/${brand.id}/purchase/link`, { scope }),
  ).toMatchObject({
    status: 200,
    body: { purchase: { product: { name: product.name, install_instructions } } },
  });
});
