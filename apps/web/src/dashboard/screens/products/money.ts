import { fractionDigits } from "../../../shared/format.ts";

export const currencyPattern = /^[A-Z]{3}$/;

export function parseMinor(text: string, currency: string): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match?.[1] || !currencyPattern.test(currency)) return null;

  const digits = fractionDigits(currency);
  const decimals = match[2] ?? "";
  if (decimals.length > digits) return null;

  const amount = Number(match[1] + decimals.padEnd(digits, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
}

export function formatMinor(amount: number, currency: string): string {
  const digits = fractionDigits(currency);
  if (digits === 0) return String(amount);

  const absolute = String(Math.abs(amount)).padStart(digits + 1, "0");
  const sign = amount < 0 ? "-" : "";
  return `${sign}${absolute.slice(0, -digits)}.${absolute.slice(-digits)}`;
}

export function moneyExample(currency: string): string {
  const digits = fractionDigits(currency);
  return digits === 0 ? "4900" : `49.${"0".repeat(digits)}`;
}

export function isPriceAmount(amount: number | null): amount is number {
  return amount !== null && amount <= 100_000_000;
}
