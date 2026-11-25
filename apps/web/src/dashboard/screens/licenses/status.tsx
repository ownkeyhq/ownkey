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

export function LicenseStatus({
  state,
  showValid = false,
}: {
  state: LicenseState;
  showValid?: boolean;
}) {
  const { label, tone } = licenseStates[state];
  return state === "valid" && !showValid ? null : <Status tone={tone}>{label}</Status>;
}
