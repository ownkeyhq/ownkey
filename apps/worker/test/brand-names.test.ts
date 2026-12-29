import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { api, seedSeller } from "./helpers";

let seq = 0;
async function brand() {
  seq += 1;
  const seller = await seedSeller(`Brand names ${seq}`);
  const created = await api(seller.admin, "POST", "/v1/brands", { slug: "shop", name: "Shop" });
  const path = `/v1/brands/${created.body.id}`;
  const change = (body: object) => api(seller.admin, "PATCH", path, body);
  return { seller, id: created.body.id as string, change };
}

it.each([
  "Ownkey",
  "OWNKEY",
  "OwnKey Support",
  "Own Key",
  "own-key",
  "ownkey.dev",
  "The Ownkey Team",
  "O w n k e y",
  "0wnk3y",
  "Оwnkеу",
  "Ówn​key",
  "ᴏᴡɴᴋᴇʏ",
  "🅞🅦🅝🅚🅔🅨",
  "Øwnĸey Support",
  "ΟWΝΚΕΥ",
  "Own Key2",
  "OVVNKEY Support",
  "Օwnkey",
  "ꓳꓪꓠꓗꓰꓬ",
  "OᎳNᏦEY",
  "ⲞWNKEY",
  "Ownƙɇy",
  "🇴🇼🇳🇰🇪🇾",
  "Your OwnKey",
])("refuses %s as a brand name, a sender name and the start of a new brand", async (name) => {
  const { seller, change } = await brand();
  const refused = { status: 400, body: { error: { code: "invalid_input" } } };
  expect(await change({ name })).toMatchObject(refused);
  expect(await change({ from_name: name })).toMatchObject(refused);
  expect(await api(seller.admin, "POST", "/v1/brands", { slug: "second", name })).toMatchObject(
    refused,
  );
});

it.each([
  "Brown Keys",
  "Own Keyboard",
  "OwnKeyboard",
  "Bring Your Own Key",
  "🇺🇸your own key",
  "Unknown Key Studio",
  "Known Key",
  "Keyown",
  "Ключи",
  "鍵",
])("accepts %s", async (name) => {
  const { change } = await brand();
  expect(await change({ name, from_name: name })).toMatchObject({
    status: 200,
    body: { name, from_name: name },
  });
});

it("keeps the name of an existing brand when its other fields change", async () => {
  const { id, change } = await brand();
  await env.DB.prepare("UPDATE brands SET name = 'Ownkey', from_name = 'Ownkey Shop' WHERE id = ?")
    .bind(id)
    .run();
  const saved = await change({
    name: "Ownkey",
    from_name: "Ownkey Shop",
    from_email: "shop@example.test",
  });
  expect(saved).toMatchObject({
    status: 200,
    body: { name: "Ownkey", from_name: "Ownkey Shop", from_email: "shop@example.test" },
  });
  expect((await change({ name: "Ownkey Shop" })).status).toBe(400);
});

it("accepts a slug that only starts with the same letters", async () => {
  const { seller } = await brand();
  const created = { slug: "ownkeyboard", name: "OwnKeyboard" };
  expect(await api(seller.admin, "POST", "/v1/brands", created)).toMatchObject({ status: 200 });
});
