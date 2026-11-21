export async function hasCheckoutOffers(d1: D1Database): Promise<boolean> {
  return (
    (await d1
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'checkout_offers'")
      .first()) !== null
  );
}
