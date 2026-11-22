import { fractionDigits } from "../../../shared/format.ts";

const currencyNames = new Intl.DisplayNames("en", { type: "currency", fallback: "none" });

function currencyDigits(currency: string): number | null {
  if (!/^[A-Z]{3}$/.test(currency) || currencyNames.of(currency) === undefined) return null;
  try {
    return fractionDigits(currency);
  } catch {
    return null;
  }
}

export function isCurrency(currency: string): boolean {
  return currencyDigits(currency) !== null;
}

export function parseMinor(text: string, currency: string): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!match?.[1]) return null;

  const digits = currencyDigits(currency);
  const decimals = match[2] ?? "";
  if (digits === null || decimals.length > digits) return null;

  const amount = Number(match[1] + decimals.padEnd(digits, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function formatMinor(amount: number, currency: string): string {
  const digits = currencyDigits(currency) ?? 2;
  if (digits === 0) return String(amount);

  const absolute = String(Math.abs(amount)).padStart(digits + 1, "0");
  const sign = amount < 0 ? "-" : "";
  return `${sign}${absolute.slice(0, -digits)}.${absolute.slice(-digits)}`;
}

export function moneyExample(currency: string): string {
  const digits = currencyDigits(currency) ?? 2;
  return digits === 0 ? "4900" : `49.${"0".repeat(digits)}`;
}

export function isPriceAmount(amount: number | null): amount is number {
  return amount !== null && amount <= 100_000_000;
}
