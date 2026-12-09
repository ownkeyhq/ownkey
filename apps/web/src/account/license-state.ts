import { parseAbsoluteUrl } from "@ownkey/embed";
import { formatDate, formatMoney, paymentGraceNotice } from "../shared/format.ts";
import type { License } from "./api.ts";

type Status = { label: string; tone: "warn" | "danger" };

export function licenseState(license: License) {
  const subscription = license.subscription;
  const paid = license.paid_until;
  const days = paid === null ? Infinity : Math.ceil((Date.parse(paid) - Date.now()) / 86_400_000);
  const end = paid === null ? null : formatDate(paid);
  const renews = license.renew_blocked_by === "subscription_active";
  const pastDue =
    license.renew_blocked_by === "past_due" || license.payment_grace_until !== undefined;
  const paused = subscription?.status === "paused";
  const resumePage = paused ? (subscription?.renew_page ?? null) : null;
  const canRenew = license.renewable || resumePage !== null;
  const resumeNotice =
    "Renewing charges the card on file at once and resumes the paused subscription.";
  const periodEnd = subscription?.current_period_end;
  const price =
    subscription?.amount != null && subscription.currency
      ? formatMoney(subscription.amount, subscription.currency)
      : null;
  const renewal = periodEnd ? formatDate(periodEnd) : end;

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
    else if (!hasDownload && license.renewable) {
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
    if (days <= 30) {
      status = { label: `Ends in ${days} ${days === 1 ? "day" : "days"}`, tone: "warn" };
      notice = license.renewable
        ? `Renew before ${end} to keep updates. Renewing early loses nothing.`
        : `Updates stop on ${end}.`;
    }
    if (license.renewable) {
      billingNotice = `This license does not renew by itself. Renew before ${end} to keep updates. Renewing early loses nothing.`;
    }
    billing =
      subscription?.status === "canceled" || subscription?.cancel_at_period_end
        ? `Canceled. Updates continue until ${end}.`
        : `Paid until ${end}.`;
  } else {
    billing = "One-time purchase. Updates never stop.";
  }

  return {
    status,
    notice,
    billing,
    billingNotice,
    term:
      license.status === "expired" && end !== null
        ? `Expired ${end}`
        : renews && renewal !== null
          ? `Renews ${renewal}`
          : end === null
            ? "Lifetime updates"
            : `Paid until ${end}`,
    renewPrimary: canRenew && (license.status === "expired" || days <= 30),
    canRenew,
    resumePage,
    updatePayment: subscription?.status === "past_due",
  };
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
