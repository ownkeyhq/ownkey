const currencyExponents = new Map(
  (
    [
      [0, "BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF"],
      [
        2,
        "AED AFN ALL AMD AOA ARS AUD AWG AZN BAM BBD BDT BMD BND BOB BOV BRL BSD BTN BWP BYN BZD CAD CDF CHE CHF CHW CNY COP COU CRC CUP CVE CZK DKK DOP DZD EGP ERN ETB EUR FJD FKP GBP GEL GHS GIP GMD GTQ GYD HKD HNL HTG HUF IDR ILS INR IRR JMD KES KGS KHR KPW KYD KZT LAK LBP LKR LRD LSL MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR MWK MXN MXV MYR MZN NAD NGN NIO NOK NPR NZD PAB PEN PGK PHP PKR PLN QAR RON RSD RUB SAR SBD SCR SDG SEK SGD SHP SLE SOS SRD SSP STN SVC SYP SZL THB TJS TMT TOP TRY TTD TWD TZS UAH USD USN UYU UZS VED VES WST XAD XCD XCG YER ZAR ZMW ZWG",
      ],
      [3, "BHD IQD JOD KWD LYD OMR TND"],
      [4, "CLF UYW"],
    ] as const
  ).flatMap(([exponent, codes]) => codes.split(" ").map((code) => [code, exponent] as const)),
);

const scale = 9;

function decimal(value: string): bigint | null {
  const [whole = "", fractional = ""] = value.split(".", 2);
  const significant = fractional.replace(/0+$/, "");
  if (whole.length > 19 || significant.length > scale) return null;
  return BigInt(whole + significant.padEnd(scale, "0"));
}

export function decimalAmount(amount: number, currency: string): string | null {
  const exponent = currencyExponents.get(currency);
  if (exponent === undefined || !Number.isSafeInteger(amount) || amount < 0) return null;
  if (exponent === 0) return String(amount);
  const digits = String(amount).padStart(exponent + 1, "0");
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}

export function eddAmountBeforeTax(total: string, tax: string, currency: string) {
  if (!/^[A-Za-z]{3}$/.test(currency)) return null;
  const code = currency.toUpperCase();
  const exponent = currencyExponents.get(code);
  if (exponent === undefined) return null;
  const gross = decimal(total);
  const taxAmount = decimal(tax);
  if (gross === null || taxAmount === null || taxAmount < 0n || gross < taxAmount) return null;
  const net = gross - taxAmount;
  const divisor = 10n ** BigInt(scale - exponent);
  const amount = Number(net / divisor);
  if (net % divisor !== 0n || !Number.isSafeInteger(amount)) return null;
  return { amount, currency: code };
}

export function eddOrderTotalsMatch(
  order: { total: string; tax: string },
  items: { total: string; tax: string }[],
): boolean {
  let gross = 0n;
  let tax = 0n;
  for (const item of items) {
    const itemGross = decimal(item.total);
    const itemTax = decimal(item.tax);
    if (itemGross === null || itemTax === null || itemTax < 0n || itemGross < itemTax) return false;
    gross += itemGross;
    tax += itemTax;
  }
  return gross === decimal(order.total) && tax === decimal(order.tax);
}

const utcDatePattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/;
const dayMs = 86_400_000;

function isoDate(ms: number): string | null {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return null;
  const iso = date.toISOString();
  return utcDatePattern.test(iso) && !iso.startsWith("0000-") ? iso : null;
}

export function eddUtcDate(value: string | null): string | null {
  if (value === null) return null;
  const iso = isoDate(Date.parse(`${value.replace(" ", "T")}Z`));
  return iso?.slice(0, 19).replace("T", " ") === value ? iso : null;
}

export function eddEpochDate(value: string): string | null {
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds > 0 ? isoDate(seconds * 1000) : null;
}

function offsetMs(value: string): number | null {
  const match = /^([+-])([0-9]{2}):([0-9]{2})(?::([0-9]{2}))?$/.exec(value);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  const seconds = Number(match[4] ?? "0");
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  return (match[1] === "-" ? -1 : 1) * (hours * 3600 + minutes * 60 + seconds) * 1000;
}

export function eddLocalDateConverter(timeZone: string) {
  const fixed = offsetMs(timeZone);
  let formatter: Intl.DateTimeFormat | undefined;
  if (!/^[+-]/.test(timeZone)) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  function offsetAt(ms: number): number | null {
    const name = formatter?.formatToParts(ms).find((part) => part.type === "timeZoneName")?.value;
    return name === "GMT" ? 0 : offsetMs(name?.slice(3) ?? "");
  }
  return (wallUtc: string): string | null => {
    const wall = Date.parse(wallUtc);
    if (fixed !== null) return isoDate(wall - fixed);
    if (formatter === undefined) return null;

    // Round-trip both sides of a timezone transition to reject skipped and repeated wall times.
    const offsets = new Set([offsetAt(wall - dayMs), offsetAt(wall), offsetAt(wall + dayMs)]);
    const matches = [...offsets].filter(
      (offset) => offset !== null && offsetAt(wall - offset) === offset,
    );
    return matches.length === 1 && matches[0] != null ? isoDate(wall - matches[0]) : null;
  };
}
