import { readFileSync } from "node:fs";

const fixture = new URL("../../../packages/core/test/fixtures/edd/source-v1.json", import.meta.url);

export function eddEnvelope() {
  const snapshot = JSON.parse(readFileSync(fixture, "utf8"));
  const [license] = snapshot.licenses;
  const [order] = snapshot.orders;
  const [item] = snapshot.order_items;

  snapshot.licenses = [license];
  snapshot.license_meta = snapshot.license_meta.filter(
    ({ license_id }) => license_id === license.id,
  );
  license.expiration = String(Date.parse("2099-04-05T07:59:59.000Z") / 1000);

  for (const skipped of snapshot.orders.slice(1)) skipped.mode = "test";
  Object.assign(order, { subtotal: "22", discount: "2", tax: "1" });
  Object.assign(item, { subtotal: "22", discount: "2", tax: "1", total: "21" });

  return {
    name: "edd-envelope.json",
    mimeType: "application/json",
    buffer: Buffer.from(
      JSON.stringify({
        snapshot: JSON.stringify(snapshot),
        customers: [{ sourceCustomerId: license.customer_id, customerId: "cus_verify01" }],
        products: [
          {
            downloadId: license.download_id,
            priceId: license.price_id,
            productId: "prd_verifyblocks",
            planId: "pln_verifyblocks",
          },
        ],
        licenseDates: { timeZone: snapshot.source.timezone, expiration: "unix" },
      }),
    ),
  };
}
