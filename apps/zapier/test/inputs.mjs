const product = { brand_id: "brd_other", product_id: "prd_2" };
const order = {
  source: "Shopify",
  store_id: "store-A",
  order_id: "00042",
  line_id: "2",
  subscription_id: "S-2",
};
const time = { occurred_at: "2028-02-29T23:45:00+03:00" };
const change = { ...time, operation_id: "change-91" };
const license = { license_id: "lic_second" };
const email = { email: "example+buyer@example.invalid" };

export const inputs = {
  find_customer: email,
  find_license: order,
  find_activation: { ...license, ...product, site_url: "https://example.invalid/subsite" },
  find_release: { ...product, version: "2.1.0" },
  find_release_asset: { release_id: "rel_9", filename: "example.zip" },
  list_license_entitlements: license,
  create_customer: email,
  create_license: { ...order, ...product, ...email, ...time, plan_id: "pln_b", send_email: false },
  renew_license: { ...license, ...time, invoice_id: "INV-322" },
  suspend_license: { ...license, ...change },
  reinstate_license: { ...license, ...change },
  update_license_limit: { ...license, ...change, activation_limit: 0, unlimited: false },
  deactivate_site: { ...product, ...change, activation_id: "act_3" },
};
