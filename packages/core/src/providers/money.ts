export type TaxBehavior = "exclusive" | "inclusive";

export interface ProviderMoney {
  amount: number | null;
  taxAmount: number | null;
  feeAmount: number | null;
  netAmount: number | null;
  currency: string | null;
  taxBehavior: TaxBehavior | null;
}

export function currencyCode(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : null;
}

export function minorUnits(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
