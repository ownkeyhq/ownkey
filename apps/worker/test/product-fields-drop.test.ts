import { env } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { seal } from "../../../packages/core/src/crypto/secretbox";
import { api } from "./helpers";
import {
  deliverPolar,
  event,
  fakeProviders,
  licenseOfOrder,
  order,
  seedPolarWorld,
  subscription,
} from "./polar";

it("P-F1: product operations and purchase and account reads survive the legacy column drop", async () => {
  const legacyColumns = await env.DB.prepare(
    "SELECT name FROM pragma_table_info('products') WHERE name IN ('kind', 'wp_slug')",
  ).all();
  expect(legacyColumns.results).toEqual([]);

  const { seller, brand, product, plan, connection } = await seedPolarWorld();
  fakeProviders();
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  vi.spyOn(env.EMAIL_QUEUE, "send").mockResolvedValue(undefined as never);
  await api(seller.admin, "PATCH", `/v1/brands/${brand.id}`, {
    domain: "fixture.example",
    account_url: "https://fixture.example/purchase/",
    embed_origins: ["https://fixture.example"],
  });
  const orderId = "ord_product_fields";
  await deliverPolar(
    connection,
    event("order.paid", order(orderId, { subscription: subscription("sub_product_fields", {}) })),
  );
  const license = await licenseOfOrder(seller.sellerId, orderId);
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

  const { body: session } = await api(
    seller.admin,
    "POST",
    `/v1/customers/${license.customer_id}/sessions`,
  );
  expect(await api(session.token, "GET", `/v1/account?brand=${brand.id}`)).toMatchObject({
    status: 200,
    body: { licenses: [{ id: license.id, product: { id: product.id, name: product.name } }] },
  });
  expect(
    await api(session.token, "POST", `/v1/account/licenses/${license.id}/manage`, {
      return_url: "https://fixture.example/purchase/",
    }),
  ).toMatchObject({
    status: 200,
    body: { url: "https://sandbox.polar.sh/portal/session_1" },
  });
  const scope = await seal(env.CREDENTIALS_KEY, license.id, `ownkey:purchase:v1:${brand.id}`);
  const logo_url = "https://fixture.example/product-logo.png";
  await env.DB.prepare("UPDATE products SET logo_url = ? WHERE id = ?")
    .bind(logo_url, product.id)
    .run();
  expect(await api(session.token, "GET", `/v1/account?brand=${brand.id}`)).toMatchObject({
    status: 200,
    body: { licenses: [{ id: license.id, product: { logo_url } }] },
  });
  expect(
    await api(null, "POST", `/app/account/${brand.id}/purchase/link`, { scope }),
  ).toMatchObject({
    status: 200,
    body: { purchase: { product: { name: product.name, logo_url, install_instructions } } },
  });
  expect(
    await api(session.token, "POST", `/app/account/${brand.id}/purchase/license`, { scope }),
  ).toMatchObject({
    status: 200,
    body: { purchase: { product: { name: product.name, logo_url, install_instructions } } },
  });
  await env.DB.prepare("ALTER TABLE products DROP COLUMN logo_url").run();
  expect(await api(session.token, "GET", `/v1/account?brand=${brand.id}`)).toMatchObject({
    status: 200,
    body: { licenses: [{ id: license.id, product: { logo_url: null } }] },
  });
  expect(
    await api(null, "POST", `/app/account/${brand.id}/purchase/link`, { scope }),
  ).toMatchObject({
    status: 200,
    body: { purchase: { product: { name: product.name, logo_url: null, install_instructions } } },
  });
});

it("keeps the existing install field readable and writable before the activation migration", async () => {
  const { seller, brand } = await seedPolarWorld();
  await env.DB.prepare("ALTER TABLE products DROP COLUMN activate_instructions").run();
  const created = await api(seller.admin, "POST", "/v1/products", {
    brand: brand.id,
    slug: "before-activation-migration",
    name: "Fixture",
    install_instructions: "Unpack the ZIP.",
    activate_instructions: " ",
  });
  expect(created).toMatchObject({
    status: 200,
    body: { install_instructions: "Unpack the ZIP.", activate_instructions: null },
  });
  const product = `/v1/products/${created.body.id}`;
  expect(
    await api(seller.admin, "PATCH", product, {
      install_instructions: "Open the ZIP.",
      activate_instructions: null,
    }),
  ).toMatchObject({
    status: 200,
    body: { install_instructions: "Open the ZIP.", activate_instructions: null },
  });
  expect(
    await api(seller.admin, "PATCH", product, {
      install_instructions: "This write must be atomic.",
      activate_instructions: "Paste the key.",
    }),
  ).toMatchObject({
    status: 503,
    body: { error: { code: "activate_instructions_unavailable" } },
  });
  expect(await api(seller.read, "GET", product)).toMatchObject({
    status: 200,
    body: { install_instructions: "Open the ZIP.", activate_instructions: null },
  });
});

it("keeps pre-migration key delivery enabled and rejects an unavailable hide atomically", async () => {
  const { seller, product } = await seedPolarWorld();
  const path = `/v1/products/${product.id}`;
  await env.DB.prepare("ALTER TABLE products DROP COLUMN key_visible").run();
  expect(
    await api(seller.read, "GET", path, undefined, { "X-Ownkey-Key-Visibility": "1" }),
  ).toMatchObject({
    status: 200,
    body: { key_visible: true },
  });
  expect(
    await api(seller.admin, "PATCH", path, { name: "Example", key_visible: true }),
  ).toMatchObject({
    status: 200,
    body: { name: "Example", key_visible: true },
  });
  expect(
    await api(seller.admin, "PATCH", path, { name: "Discard this edit", key_visible: false }),
  ).toMatchObject({
    status: 503,
    body: { error: { code: "key_visibility_unavailable" } },
  });
  expect((await api(seller.read, "GET", path)).body.name).toBe("Example");
});
