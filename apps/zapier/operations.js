import { invalidResponse, request } from "./api.js";
import {
  activation,
  catalog,
  customer,
  inputOf,
  license,
  outputs,
  release,
  resultOf,
} from "./fields.js";

const email = {
  key: "email",
  label: "Customer Email",
  type: "string",
  helpText: "Use the exact address from the order. Existing customers keep their details.",
};
const customerId = {
  key: "customer_id",
  label: "Customer",
  type: "string",
  helpText: "Map a customer ID from an earlier step instead of an email.",
};
const licenseId = {
  key: "license_id",
  label: "License",
  type: "string",
  helpText: "Map the ID from Find License or a license event. Never enter a license key.",
};
const activationId = {
  key: "activation_id",
  label: "Activation",
  type: "string",
  helpText: "Map the activation ID, never a machine fingerprint.",
};
const order = [
  {
    key: "source",
    label: "Order Source",
    type: "string",
    helpText:
      "Use the same external platform name for every order, for example Shopify. Do not use a connected payment provider.",
  },
  {
    key: "store_id",
    label: "Store",
    type: "string",
    helpText: "Map the permanent store identifier, not its display name.",
  },
  {
    key: "order_id",
    label: "Original Order",
    type: "string",
    helpText: "Map the first purchase, not a renewal invoice.",
  },
  {
    key: "line_id",
    label: "Order Line Item",
    type: "string",
    helpText: "Map a unique line reference per license. For a single license per order, use 1.",
  },
];
const subscription = {
  key: "subscription_id",
  label: "External Subscription",
  type: "string",
  helpText: "Map this to find the same license on the next invoice.",
};
const occurred = {
  key: "occurred_at",
  label: "Event Time",
  type: "datetime",
  required: true,
  helpText: "Map the original event time with its time zone. Do not use the time this Zap runs.",
};
const change = [
  {
    key: "operation_id",
    label: "Change Reference",
    type: "string",
    required: true,
    helpText: "Map a unique event reference. Reuse it on retry, including after an editor test.",
  },
  occurred,
];
const selected = { ...licenseId, required: true };
const chooseProduct = [catalog("brand", true), catalog("product", true)];

function operation(key, noun, label, description, inputFields, sample) {
  const outputFields = outputs(sample);
  const search = key.startsWith("find_") || key.startsWith("list_");
  const perform = async (z, bundle) => {
    const data = await request(z, bundle, key.replaceAll("_", "-"), inputOf(bundle, inputFields));
    if (!search) return resultOf(z, data, outputFields);
    if (!Array.isArray(data.items)) throw invalidResponse(z);
    if (data.items.length > 1)
      throw new z.errors.Error(
        "More than one match. Add an exact reference before continuing.",
        "ambiguous",
        409,
      );
    return data.items.map((row) => resultOf(z, row, outputFields));
  };
  return [
    key,
    {
      key,
      noun,
      display: { label, description },
      operation: { inputFields, outputFields, sample, perform },
    },
  ];
}

export const searches = Object.fromEntries([
  operation(
    "find_customer",
    "Customer",
    "Find Customer",
    "Finds a customer by exact email or customer ID.",
    [email, customerId],
    customer,
  ),
  operation(
    "find_license",
    "License",
    "Find License",
    "Finds one license by its ID or by the source, store and original order or subscription.",
    [licenseId, ...order, subscription],
    license,
  ),
  operation(
    "find_activation",
    "Activation",
    "Find Activation",
    "Finds an activation by ID or by license, product and site.",
    [
      activationId,
      licenseId,
      catalog("brand"),
      catalog("product"),
      {
        key: "site_url",
        label: "Site Address",
        type: "string",
        helpText:
          "Include the site path for a multisite installation. Omit credentials, query parameters and fragments.",
      },
    ],
    activation,
  ),
  operation(
    "find_release",
    "Release",
    "Find Release",
    "Finds a product release by its exact version.",
    [
      ...chooseProduct,
      {
        key: "version",
        label: "Version",
        type: "string",
        required: true,
        placeholder: "2.1.0",
      },
    ],
    release,
  ),
  operation(
    "find_release_asset",
    "Asset",
    "Find Release Asset",
    "Finds file details by release and filename without generating a download link.",
    [
      {
        key: "release_id",
        label: "Release",
        type: "string",
        required: true,
        helpText: "Map the ID from Find Release or a release event.",
      },
      {
        key: "filename",
        label: "Filename",
        type: "string",
        required: true,
        placeholder: "studio-notes.zip",
      },
    ],
    { id: "ast_sample", release_id: release.id, filename: "studio-notes.zip", size: 241000 },
  ),
  operation(
    "list_license_entitlements",
    "License",
    "List License Entitlements",
    "Lists the products and access granted by one license, including bundle products.",
    [selected],
    {
      id: license.id,
      paid_until: license.paid_until,
      products: [
        {
          product_id: license.product_id,
          product_name: license.product_name,
          access: true,
          downloads: true,
          access_until: license.paid_until,
        },
      ],
    },
  ),
]);

export const creates = Object.fromEntries([
  operation(
    "create_customer",
    "Customer",
    "Create Customer",
    "Creates a customer or returns the existing customer without changing their details.",
    [{ ...email, required: true }],
    customer,
  ),
  operation(
    "create_license",
    "License",
    "Create License",
    "Issues a license for an external order line without recording a payment.",
    [
      ...chooseProduct,
      catalog("plan", true),
      ...order.map((field) => ({ ...field, required: true })),
      occurred,
      email,
      customerId,
      subscription,
      {
        key: "send_email",
        label: "Send Delivery Email",
        type: "boolean",
        default: "false",
        helpText:
          "A test creates a real license. Choose Yes only to send the buyer an email through Ownkey, including during a test.",
      },
    ],
    license,
  ),
  operation(
    "renew_license",
    "License",
    "Renew License",
    "Adds one plan period for an external invoice without charging the customer.",
    [
      selected,
      {
        key: "invoice_id",
        label: "Renewal Invoice",
        type: "string",
        required: true,
        helpText:
          "Map a distinct invoice or renewal number for each period. Do not reuse the subscription number.",
      },
      occurred,
    ],
    { ...license, paid_until: "2028-06-01T09:00:00Z" },
  ),
  operation(
    "suspend_license",
    "License",
    "Suspend License",
    "Suspends access without changing the term or canceling billing.",
    [selected, ...change],
    { ...license, status: "disabled" },
  ),
  operation(
    "reinstate_license",
    "License",
    "Reinstate License",
    "Lifts an automation suspension without overriding a manual block, refund or chargeback.",
    [selected, ...change],
    license,
  ),
  operation(
    "update_license_limit",
    "License",
    "Update License Limit",
    "Changes only the activation limit of a license.",
    [
      selected,
      ...change,
      {
        key: "activation_limit",
        label: "Activation Limit",
        type: "integer",
        helpText: "Enter 0 to 1000000 or select Unlimited. Zero allows no counted activations.",
      },
      { key: "unlimited", label: "Unlimited", type: "boolean", default: "false" },
    ],
    { ...license, activation_limit: 5 },
  ),
  operation(
    "deactivate_site",
    "Activation",
    "Deactivate Site",
    "Deactivates one site for the selected product without affecting other sites or machines.",
    [{ ...activationId, required: true }, ...chooseProduct, ...change],
    { ...activation, active: false },
  ),
]);
