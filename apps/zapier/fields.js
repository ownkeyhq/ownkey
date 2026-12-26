import { invalidResponse, request } from "./api.js";

export function inputOf(bundle, fields) {
  const data = bundle.inputData ?? {};
  return Object.fromEntries(
    fields.flatMap(({ key }) => {
      const value = data[key];
      return value == null || value === "" ? [] : [[key, value]];
    }),
  );
}

export function catalog(kind, required = false) {
  const parents = { brand: [], product: ["brand_id"], plan: ["brand_id", "product_id"] }[kind];
  return {
    key: `${kind}_id`,
    label: { brand: "Brand", product: "Product", plan: "Plan" }[kind],
    type: "string",
    ...(required && { required: true }),
    ...(parents.length && { dependsOn: parents }),
    choices: {
      perform: async (z, bundle) => {
        const filters = inputOf(
          bundle,
          parents.map((key) => ({ key })),
        );
        if (parents.some((key) => !filters[key])) return { results: [], paging_token: null };
        const { items, next } = await request(z, bundle, "catalog", {
          kind,
          ...filters,
          cursor: bundle.meta?.paging_token,
          query: bundle.meta?.search,
        });
        if (!Array.isArray(items) || (next !== null && typeof next !== "string"))
          throw invalidResponse(z);
        return {
          results: items.map((item) => {
            if (!item?.id || typeof item.id !== "string" || typeof item.name !== "string")
              throw invalidResponse(z);
            return { id: item.id, label: `${item.name} (${item.id})` };
          }),
          paging_token: next,
        };
      },
    },
  };
}

const labels = {
  id: "ID",
  amount: "Amount (Minor Units)",
  size: "Size (Bytes)",
  currency: "Currency (ISO 4217)",
  paid_until: "Paid Until (Empty for Lifetime)",
  activation_limit: "Activation Limit (Empty for Unlimited)",
  access_until: "Access Until (Including Grace)",
};

export function outputs(sample) {
  return Object.entries(sample).map(([key, value]) => {
    const label =
      labels[key] ??
      key
        .split("_")
        .map((word) => (word === "id" ? "ID" : word[0].toUpperCase() + word.slice(1)))
        .join(" ");
    if (Array.isArray(value)) return { key, label, list: true, children: outputs(value[0]) };
    const type = /_(at|until)$/.test(key)
      ? "datetime"
      : typeof value === "number"
        ? "integer"
        : typeof value;
    return { key, label, type };
  });
}

// Only declared fields reach Zap history, including inside bundle line items.
export function resultOf(z, row, fields) {
  if (!row || typeof row !== "object" || Array.isArray(row)) throw invalidResponse(z);
  const result = {};
  for (const { key, type, children } of fields) {
    const value = row[key];
    if (children) {
      if (!Array.isArray(value)) throw invalidResponse(z);
      result[key] = value.map((item) => resultOf(z, item, children));
    } else {
      const valid =
        type === "integer"
          ? Number.isSafeInteger(value)
          : type === "datetime"
            ? typeof value === "string" &&
              /(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
              Number.isFinite(Date.parse(value))
            : typeof value === type;
      if (!valid && value !== null) throw invalidResponse(z);
      result[key] = value;
    }
  }
  if ("id" in result && !result.id) throw invalidResponse(z);
  return result;
}

export const product = {
  brand_id: "brd_studio",
  product_id: "prd_notes",
  product_name: "Studio Notes",
};
export const customer = { id: "cus_sample", created_at: "2026-06-01T09:00:00Z" };
export const license = {
  id: "lic_sample",
  ...product,
  customer_id: customer.id,
  plan_id: "pln_year",
  plan_name: "Personal",
  status: "valid",
  paid_until: "2027-06-01T09:00:00Z",
  activation_limit: 2,
};
export const activation = {
  id: "act_sample",
  ...product,
  license_id: license.id,
  kind: "production",
  active: true,
};
export const release = {
  id: "rel_sample",
  ...product,
  version: "2.1.0",
  channel: "stable",
  yanked: false,
};
