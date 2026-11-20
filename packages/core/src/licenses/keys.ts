export function newLicenseKey(prefix: string | null): string {
  return `${prefix || "OK"}-${crypto.randomUUID().toUpperCase()}`;
}
