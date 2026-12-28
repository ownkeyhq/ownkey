import { parseAbsoluteUrl } from "@ownkey/embed";
import { formatDate, formatMoney, paymentGraceNotice } from "../shared/format.ts";
import type { License } from "./api.ts";

type Status = { label: string; tone: "warn" | "danger" };

function renewalTerms(
  { plan, key_visible, test_purchase }: Pick<License, "plan" | "key_visible" | "test_purchase">,
  end: string,
) {
  if (plan.interval === null) return "";
  const one = plan.interval_count === 1;
  const every = one ? plan.interval : `${plan.interval_count} ${plan.interval}s`;
  // A live payment does not start after time bought through a sandbox connection.
  const added = test_purchase
    ? `${one ? "a " : ""}${every} of updates ${one ? "starts" : "start"} on the payment date`
    : `another ${every} ${one ? "is" : "are"} added after ${end}`;
  const key = key_visible === true ? ", and you keep the same key" : "";
  return `You pay now, ${added}${key}. Then it renews every ${every} until you cancel.`;
}

export function licenseState(license: License, providerLabel: string | null = null) {
  const subscription = license.subscription;
  const paid = license.paid_until;
  const days = paid === null ? Infinity : Math.ceil((Date.parse(paid) - Date.now()) / 86_400_000);
  const end = paid === null ? null : formatDate(paid);
  const renews = license.renew_blocked_by === "subscription_active";
  const pastDue =
    license.renew_blocked_by === "past_due" || license.payment_grace_until !== undefined;
  const paused = subscription?.status === "paused";
  const resumePage = paused ? (subscription?.renew_page ?? null) : null;
  const online = license.renewable && license.renewal_price !== null;
  const canRenew = online || resumePage !== null;
  const resumeNotice =
    "Renewing charges the card on file at once and resumes the paused subscription.";
  const periodEnd = subscription?.current_period_end;
  const price =
    subscription?.amount != null && subscription.currency
      ? formatMoney(subscription.amount, subscription.currency)
      : null;
  const renewal = periodEnd ? formatDate(periodEnd) : end;
  const providerLeft =
    license.renewable &&
    (subscription?.status === "active" || subscription?.status === "past_due") &&
    !subscription.cancel_at_period_end;
  const unavailable =
    !license.trial &&
    license.status !== "disabled" &&
    !pastDue &&
    resumePage === null &&
    !online &&
    (license.renewable || license.renew_blocked_by === null);

  let status: Status | null = null;
  let notice: string | null = null;
  let billingNotice: string | null = null;
  let billing: string;

  if (license.status === "disabled") {
    status = { label: "Disabled", tone: "danger" };
    billing =
      license.disabled_reason !== "refund" && license.disabled_reason !== "chargeback"
        ? "This license was disabled. Contact support if this is a mistake."
        : "This license was disabled after a refund or a chargeback. Contact support if this is a mistake.";
    notice = billing;
  } else if (license.trial && end !== null) {
    const expired = license.status === "expired";
    status = { label: expired ? "Trial expired" : "Trial", tone: "warn" };
    notice = `Trial access and downloads ${expired ? "ended" : "end"} on ${end}.`;
    billing = "Free trial. No charge or automatic renewal.";
  } else if (pastDue) {
    status = { label: "Payment failed", tone: "danger" };
    notice = license.payment_grace_until
      ? paymentGraceNotice(license.payment_grace_until)
      : subscription?.manageable
        ? "The last payment failed. Update the payment method to keep updates."
        : "The last payment failed.";
    billing = "The last payment failed.";
  } else if (license.status === "expired" && end !== null) {
    status = { label: "Expired", tone: "warn" };
    const hasDownload =
      license.latest_release !== null || (license.bundle_downloads?.length ?? 0) > 0;
    notice = `Ended on ${end}.`;
    if (hasDownload) notice += ` You can still download ${license.product.name}.`;
    if (resumePage !== null) notice += ` ${resumeNotice}`;
    else if (!hasDownload && online) {
      notice += ` Renew to keep using ${license.product.name} with updates and support.`;
      if (license.key_visible === true) notice += " The key stays the same.";
    }
    billing = `Ended on ${end}.`;
  } else if (paused) {
    billing = "Paused.";
    if (resumePage !== null) billingNotice = resumeNotice;
  } else if (renews && renewal !== null) {
    billing = `Renews on ${renewal}${price === null ? "" : ` for ${price}`}.`;
  } else if (end !== null) {
    const stops = providerLeft
      ? `${providerLabel ? `Your ${providerLabel} subscription` : "Your subscription"} will not charge again.`
      : "This license does not renew by itself.";
    const terms = renewalTerms(license, end);
    if (days <= 30) {
      status = { label: `Ends in ${days} ${days === 1 ? "day" : "days"}`, tone: "warn" };
      notice = online
        ? `${providerLeft ? `${stops} ` : ""}Renew before ${end} to keep updates. Renewing early loses nothing.`
        : `Updates stop on ${end}.`;
      if (online) billingNotice = terms;
    } else if (online) {
      billingNotice = license.test_purchase
        ? terms
        : `${stops} Renew before ${end} to keep updates. ${terms}`;
    }
    billing =
      subscription?.status === "canceled" || subscription?.cancel_at_period_end
        ? `Canceled. ${license.test_purchase ? "Paid" : "Updates continue"} until ${end}.`
        : `Paid until ${end}.`;
  } else {
    billing = `One-time purchase.${license.test_purchase ? "" : " Updates never stop."}`;
  }
  if (license.test_purchase) {
    status = { label: "Test purchase", tone: "warn" };
    notice = testPurchaseNotice;
  }

  return {
    status,
    notice,
    billing,
    billingNotice,
    term:
      license.trial && end !== null
        ? `Trial ${license.status === "expired" ? "ended" : "ends"} ${end}`
        : license.status === "expired" && end !== null
          ? `Expired ${end}`
          : renews && renewal !== null
            ? `Renews ${renewal}`
            : end === null
              ? license.test_purchase
                ? "One-time purchase"
                : "Lifetime updates"
              : `Paid until ${end}`,
    renewPrimary: canRenew && (license.status === "expired" || days <= 30),
    providerLeft,
    renewalUnavailable: unavailable,
    canRenew,
    resumePage,
    updatePayment: subscription?.status === "past_due",
  };
}

export const testPurchaseNotice =
  "This is a test purchase. Downloads and updates open after a live payment.";

export const renewalUnavailableCodes = new Set([
  "plan_not_mapped",
  "no_price",
  "no_checkout_connection",
]);

export function renewalUnavailable(
  license: Pick<License, "status" | "paid_until" | "test_purchase">,
) {
  const unavailable = "Online renewal is not available for this license.";
  return license.status === "valid" && license.paid_until !== null && !license.test_purchase
    ? `${unavailable} Updates continue until ${formatDate(license.paid_until)}.`
    : unavailable;
}

export function activationUsage(license: Pick<License, "sites" | "devices" | "site_exemption">) {
  const free = license.site_exemption
    ? license.sites.filter((site) => site.kind !== "production").length
    : 0;
  return { free, paidSites: license.sites.length - free, devices: license.devices.length };
}

export function usageText(
  count: number,
  limit: number | null,
  noun: string,
  perProduct: boolean,
  unlimited = "",
) {
  const total = `${count} ${noun}${count === 1 ? "" : "s"}`;
  if (limit === null) return total + unlimited;
  if (perProduct) return `${total} · ${limit} per product`;
  return `${count} of ${limit} ${noun}${limit === 1 ? "" : "s"}`;
}

export function siteLabel(address: string) {
  const url = parseAbsoluteUrl(address);
  if (!url?.host) return address;
  return url.host + (url.pathname === "/" ? "" : url.pathname);
}
