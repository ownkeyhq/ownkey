import type { Output } from "../../api.ts";

type Plan = Output<"plans.list">["plans"][number];
type Brand = Output<"brands.list">["brands"][number];
type Connection = Output<"connections.list">["connections"][number];

export type ReadinessFix =
  { label: string; tab: "plans" | "releases" } | { label: string; brand: string };
type ReadinessIssue = { short: string; text: string; fix: ReadinessFix };

function blocked(issue: ReadinessIssue): CheckoutReadiness {
  return { state: "blocked", issue };
}

function checkoutPrice(plan: Plan, connection: Connection) {
  return plan.provider_prices.find(
    (price) =>
      price.connection_id === connection.id &&
      price.kind === "new" &&
      (connection.capabilities.price_mapping === "product"
        ? price.external_product_id
        : price.external_price_id) !== null,
  );
}

// An import adds its own plan next to the one on sale, and its licenses renew through that one.
// Matches the equivalent plans in docs/licensing.md#upgrades.
function soldAsEquivalent(plan: Plan, own: readonly Plan[], connection: Connection) {
  const name = (value: Plan) =>
    value.name.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return (
    plan.provider_prices.some(
      (price) =>
        price.connection_id !== connection.id &&
        (price.external_product_id ?? price.external_price_id) !== null,
    ) &&
    own.some(
      (other) =>
        name(other) === name(plan) &&
        other.kind === plan.kind &&
        other.interval === plan.interval &&
        other.interval_count === plan.interval_count &&
        checkoutPrice(other, connection),
    )
  );
}

function planBlock(plan: Plan, own: readonly Plan[], connection: Connection): string | null {
  const mapping = checkoutPrice(plan, connection);
  if (!mapping) {
    return soldAsEquivalent(plan, own, connection)
      ? null
      : "has no price on the brand's checkout connection";
  }
  if (!connection.capabilities.new_payments) return null;
  if (
    plan.price_amount !== null &&
    plan.renewal_amount !== null &&
    plan.price_amount !== plan.renewal_amount
  ) {
    return "has a first price that differs from its renewal price";
  }
  const amount =
    plan.interval !== null ? plan.renewal_amount : (plan.price_amount ?? mapping.amount);
  if (amount === null || amount < 0 || !(plan.currency ?? mapping.currency)) {
    return "has no fixed checkout price";
  }
  return null;
}

export type CheckoutReadiness =
  { state: "unknown" } | { state: "ready" } | { state: "blocked"; issue: ReadinessIssue };

// Polar sells these plans, so each one only has to be found by its Polar product.
function salesReadiness(own: readonly Plan[]): CheckoutReadiness {
  if (own.length === 0) {
    return blocked({
      short: "No plans",
      text: "Add a plan for each Polar product you sell.",
      fix: { label: "Create a plan", tab: "plans" },
    });
  }
  const unmapped = own.filter(
    (plan) =>
      !plan.provider_prices.some(
        (price) => price.kind === "new" && price.external_product_id !== null,
      ),
  );
  if (unmapped.length === 0) return { state: "ready" };
  return blocked({
    short: unmapped.length === 1 ? "1 plan not mapped" : `${unmapped.length} plans not mapped`,
    text: unmapped.map(({ name }) => `${name} has no Polar product.`).join(" "),
    fix: { label: "Open plans", tab: "plans" },
  });
}

export function checkoutReadiness(
  product: { id: string; brand_id: string; sales_only: boolean },
  data: {
    plans: readonly Plan[] | undefined;
    brands: readonly Brand[] | undefined;
    connections: readonly Connection[] | undefined;
  },
): CheckoutReadiness {
  const { plans, brands, connections } = data;
  const brand = brands?.find(({ id }) => id === product.brand_id);
  if (!plans || !brand || !connections) return { state: "unknown" };
  const own = plans.filter((plan) => plan.product_id === product.id);
  if (product.sales_only) return salesReadiness(own);
  const setUp = { label: "Set up checkout", brand: brand.id };
  if (brand.checkout_connection_id === null) {
    return blocked({
      short: "No checkout",
      text: `${brand.name} has no checkout connection, so buyers cannot check out.`,
      fix: setUp,
    });
  }
  const connection = connections.find(
    ({ id, brand_id }) => id === brand.checkout_connection_id && brand_id === brand.id,
  );
  if (connection?.state !== "active") {
    return blocked({
      short: "Checkout off",
      text: `${brand.name}'s checkout connection is not active, so buyers cannot check out.`,
      fix: setUp,
    });
  }
  if (own.length === 0) {
    return blocked({
      short: "No plans",
      text: "No plan to buy yet.",
      fix: { label: "Create a plan", tab: "plans" },
    });
  }
  const reasons = own.flatMap((plan) => {
    const reason = planBlock(plan, own, connection);
    return reason ? [`${plan.name} ${reason}.`] : [];
  });
  if (reasons.length === 0) return { state: "ready" };
  return blocked({
    short: reasons.length === 1 ? "1 plan can't sell" : `${reasons.length} plans can't sell`,
    text: reasons.join(" "),
    fix: { label: "Open plans", tab: "plans" },
  });
}
