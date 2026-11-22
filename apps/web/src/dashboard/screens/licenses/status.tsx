import type { Output } from "../../api.ts";
import { Status } from "../../kit/index.ts";

export type LicenseState = Output<"licenses.list">["licenses"][number]["state"];

export const licenseStates = {
  valid: { label: "Valid", tone: "ok" },
  expiring: { label: "Expiring", tone: "warn" },
  past_due: { label: "Past due", tone: "warn" },
  expired: { label: "Expired", tone: "muted" },
  disabled: { label: "Disabled", tone: "danger" },
} as const satisfies Record<LicenseState, { label: string; tone: string }>;

export function parseLicenseState(value: unknown): LicenseState | undefined {
  return typeof value === "string" && Object.hasOwn(licenseStates, value)
    ? (value as LicenseState)
    : undefined;
}

export function LicenseStatus({ state }: { state: LicenseState }) {
  const { label, tone } = licenseStates[state];
  return state === "valid" ? null : <Status tone={tone}>{label}</Status>;
}

export function licenseState(license: Output<"licenses.get">): LicenseState {
  if (license.disabled_at !== null) return "disabled";
  if (license.subscriptions.some(({ status }) => status === "past_due")) return "past_due";
  if (license.paid_until === null) return "valid";
  const remaining = Date.parse(license.paid_until) - Date.now();
  if (remaining <= 0) return "expired";
  if (remaining <= 30 * 86_400_000) return "expiring";
  return "valid";
}
