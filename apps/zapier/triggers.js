import { invalidResponse, request } from "./api.js";
import {
  activation,
  catalog,
  customer,
  inputOf,
  license,
  outputs,
  product,
  release,
  resultOf,
} from "./fields.js";

const term = {
  ...product,
  customer_id: customer.id,
  license_id: license.id,
  plan_id: license.plan_id,
  paid_until: license.paid_until,
};
const site = {
  ...product,
  license_id: license.id,
  activation_id: activation.id,
  kind: "production",
};
const machine = { ...site, kind: "machine" };
const version = { ...product, release_id: release.id, version: release.version };
const payment = {
  ...product,
  payment_id: "pay_sample",
  customer_id: customer.id,
  license_id: license.id,
  payment_kind: "new",
  currency: "USD",
  amount: 4900,
};

function hook(event, label, description, details) {
  const key = event.replace(".", "_");
  const noun = label.split(" ")[0];
  const inputFields = [catalog("brand"), catalog("product")];
  const sample = {
    id: `evt_${key}`,
    event,
    occurred_at: "2026-06-01T09:00:00Z",
    origin: "ownkey",
    ...details,
  };
  const outputFields = outputs(sample);
  function filters(bundle) {
    return { event, ...inputOf(bundle, inputFields) };
  }
  function records(z, bundle, data) {
    if (!Array.isArray(data.items)) throw invalidResponse(z);
    const expected = filters(bundle);
    return data.items.map((row) => {
      if (Object.entries(expected).some(([field, value]) => row?.[field] !== value))
        throw invalidResponse(z);
      return resultOf(z, row, outputFields);
    });
  }
  return [
    key,
    {
      key,
      noun,
      display: { label, description: `Triggers when ${description}.` },
      operation: {
        type: "hook",
        inputFields,
        sample,
        outputFields,
        performSubscribe: async (z, bundle) => {
          if (
            typeof bundle.targetUrl !== "string" ||
            !/^https:\/\/hooks\.zapier\.com(?:\/[\w-]+){2,}\/?$/.test(bundle.targetUrl)
          ) {
            throw new z.errors.Error(
              "Zapier did not supply a supported HTTPS callback. Reconnect the trigger.",
              "invalid_callback",
              400,
            );
          }
          const { id } = await request(z, bundle, "hooks/subscribe", {
            ...filters(bundle),
            target_url: bundle.targetUrl,
          });
          if (typeof id !== "string" || !/^whe_[a-z0-9]+$/.test(id)) throw invalidResponse(z);
          return { id };
        },
        performUnsubscribe: async (z, bundle) => {
          const id = bundle.subscribeData?.id;
          if (typeof id !== "string" || !/^whe_[a-z0-9]+$/.test(id)) throw invalidResponse(z);
          await request(z, bundle, "hooks/unsubscribe", { id });
          return {};
        },
        performList: async (z, bundle) => {
          const data = await request(z, bundle, "hooks/recent", filters(bundle));
          return records(z, bundle, data);
        },
        perform: async (z, bundle) => {
          // A callback is only a notification. Never run later steps on fields supplied by the sender.
          const delivery = bundle.cleanedRequest?.delivery_id;
          const id = bundle.subscribeData?.id;
          if (
            typeof delivery !== "string" ||
            !/^whd_[a-z0-9]{1,40}$/.test(delivery) ||
            typeof id !== "string" ||
            !/^whe_[a-z0-9]+$/.test(id)
          )
            return [];
          const data = await request(z, bundle, "hooks/resolve", { id, delivery_id: delivery });
          if (data.items?.length > 1) throw invalidResponse(z);
          return records(z, bundle, data);
        },
      },
    },
  ];
}

export const triggers = Object.fromEntries([
  hook("license.created", "License Created", "a license is issued", term),
  hook("license.renewed", "License Renewed", "a renewal extends a license", {
    ...term,
    paid_until: "2028-06-01T09:00:00Z",
  }),
  hook("license.suspended", "License Suspended", "access to a license is suspended", term),
  hook(
    "license.reinstated",
    "License Reinstated",
    "access to a suspended license is restored",
    term,
  ),
  hook(
    "license.expiring",
    "License Expiring",
    "a license has seven days of access left, including any grace period",
    { ...term, paid_until: "2026-06-08T09:00:00Z", access_until: "2026-06-08T09:00:00Z" },
  ),
  hook("license.expired", "License Expired", "license access ends after any grace period", {
    ...term,
    paid_until: "2026-06-01T09:00:00Z",
    access_until: "2026-06-01T09:00:00Z",
  }),
  hook("customer.created", "Customer Created", "a new customer is added", {
    customer_id: customer.id,
    brand_id: product.brand_id,
    product_id: product.product_id,
  }),
  hook("site.activated", "Site Activated", "a site activates a license", site),
  hook("site.deactivated", "Site Deactivated", "a site activation ends", site),
  hook("machine.activated", "Machine Activated", "a machine activates a license", machine),
  hook("machine.deactivated", "Machine Deactivated", "a machine activation ends", machine),
  hook("release.created", "Release Created", "a new release is created, including a draft", {
    ...version,
    channel: "beta",
  }),
  hook(
    "release.published",
    "Release Published",
    "a release becomes available on the stable channel",
    { ...version, channel: "stable" },
  ),
  hook(
    "payment.received",
    "Payment Received",
    "a provider confirms a purchase, renewal or upgrade",
    payment,
  ),
  hook("payment.refunded", "Payment Refunded", "a provider confirms a partial or full refund", {
    ...payment,
    amount: 1200,
    refund_id: "ref_sample",
    refund_kind: "partial",
  }),
]);
