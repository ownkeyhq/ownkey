import { getSubdomain, parse } from "tldts";

export type SiteKind = "production" | "staging" | "local";

export const localTlds = ["test", "local", "localhost", "example", "invalid", "loc"] as const;

export const localHostSuffixes = ["ddev.site", "lndo.site"] as const;

export const stagingLabels = /^(dev|local|test|testing|stage|staging|staging\d+|stg|sandbox)$/;

export const stagingHostSuffixes = [
  "wpengine.com",
  "wpenginepowered.com",
  "cloudwaysapps.com",
  "flywheelstaging.com",
  "flywheelsites.com",
  "wpcomstaging.com",
  "mystagingwebsite.com",
  "myftpupload.com",
  "tempurl.host",
  "wpmudev.host",
  "instawp.xyz",
  "instawp.co",
  "instawp.link",
  "instawp.app",
  "tastewp.com",
  "ngrok.io",
  "ngrok-free.app",
] as const;

export const stagingHostPrefixes: Record<string, readonly string[]> = {
  "pantheonsite.io": ["dev-", "test-"],
  "kinsta.cloud": ["stg-", "staging-", "env-"],
  "kinsta.com": ["stg-", "staging-", "env-"],
};

export const stagingHosts = ["playground.wordpress.net"] as const;

const ipv4Local: [number, number][] = [
  [0x7f000000, 8],
  [0x0a000000, 8],
  [0xac100000, 12],
  [0xc0a80000, 16],
  [0xa9fe0000, 16],
  [0x64400000, 10],
];

function ipv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

function inIpv4Range(ip: number, [base, bits]: [number, number]): boolean {
  const size = 2 ** (32 - bits);
  return ip >= base && ip < base + size;
}

function isLocalIpv6(ip: string): boolean {
  if (ip === "::1") return true;
  const first = Number.parseInt(ip.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;
}

function hasSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

function siteHost(input: string): string | null {
  const raw = input.trim();
  if (raw === "") return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return host === "" ? null : host;
}

function kindOfHost(host: string): SiteKind {
  if (host.includes(":")) return isLocalIpv6(host.replace(/^\[|\]$/g, "")) ? "local" : "production";
  const ip = ipv4(host);
  if (ip !== null)
    return ipv4Local.some((range) => inIpv4Range(ip, range)) ? "local" : "production";
  if (!host.includes(".")) return "local";
  const tld = host.slice(host.lastIndexOf(".") + 1);
  if ((localTlds as readonly string[]).includes(tld)) return "local";
  if (localHostSuffixes.some((suffix) => hasSuffix(host, suffix))) return "local";

  if ((stagingHosts as readonly string[]).includes(host)) return "staging";
  if (stagingHostSuffixes.some((suffix) => host.endsWith(`.${suffix}`))) return "staging";
  for (const [domain, prefixes] of Object.entries(stagingHostPrefixes)) {
    if (!host.endsWith(`.${domain}`)) continue;
    const label =
      host
        .slice(0, -domain.length - 1)
        .split(".")
        .pop() ?? "";
    if (prefixes.some((prefix) => label.startsWith(prefix))) return "staging";
  }
  const subdomain = getSubdomain(host);
  if (subdomain?.split(".").some((label) => stagingLabels.test(label))) {
    return "staging";
  }
  return "production";
}

export function siteKind(siteUrl: string): SiteKind {
  const host = siteHost(siteUrl);
  return host === null ? "production" : kindOfHost(host);
}

export function faviconDomain(host: string): string | null {
  if (host.length > 253 || !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d-]{2,63}$/.test(host)) {
    return null;
  }
  const { isIcann, domain } = parse(host);
  return isIcann && domain !== null && siteKind(host) === "production" ? host : null;
}

export function normalizeSiteUrl(input: string): string {
  const raw = input.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL | null = null;
  try {
    url = new URL(withScheme);
  } catch {}
  if (url === null || url.hostname === "") return raw.toLowerCase().replace(/\/+$/, "");
  let host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("www.")) host = host.slice(4);
  const port = url.port === "" ? "" : `:${url.port}`;
  return `${host}${port}${url.pathname.replace(/\/+$/, "")}`;
}
