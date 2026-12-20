import { type BrowserRequest, readBrowserRequest } from "./browser-session.ts";

export { type BrowserOperation, browserSessionPath } from "./browser-session.ts";
export {
  type CelebrateOptions,
  type Celebration,
  celebrate,
  multicolor,
  prefersReducedMotion,
  sideBursts,
} from "./celebrate.ts";

export interface MessageLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export type FrameMessage =
  | { type: "resize"; height: number }
  | { type: "close" }
  | { type: "purchase-ready" }
  | { type: "purchase-completed"; reference: string }
  | { type: "celebrate" }
  | { type: "ready"; handoffs: number }
  | { type: "open-account"; url: string }
  | { type: "navigate"; license: string | null }
  | { type: "browser-request"; request: BrowserRequest };
export type ParentMessage =
  | { type: "code"; code: string }
  | { type: "session"; token: string }
  | { type: "purchase"; scope: string }
  | { type: "license"; license: string | null }
  | { type: "browser-session-changed"; hideAccount: boolean };

const codeParam = "ownkey_code";
const purchaseParam = "ownkey_purchase";
const maxPurchaseScope = 600;
const maxHeight = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function licenseId(value: unknown): string | null {
  return typeof value === "string" && /^lic_[a-z0-9]{1,40}$/.test(value) ? value : null;
}

export function parseAbsoluteUrl(href: string): URL | null {
  try {
    return new URL(href);
  } catch {
    return null;
  }
}

export function withLicense(href: string, license: string | null): string {
  const url = new URL(href);
  const parts = url.search
    .slice(1)
    .split("&")
    .filter((part) => {
      const keys = new URLSearchParams(`&${part}`);
      return part !== "" && !keys.has("checkout") && !keys.has("license");
    });
  if (license !== null) parts.push(`license=${license}`);
  url.search = parts.join("&");
  return url.href;
}

function takeFragment(
  href: string,
  allowPurchase: boolean,
): { code: string | null; purchase: string | null; href: string } | null {
  const url = new URL(href);
  const params = new URLSearchParams(url.hash.slice(1));
  const code = params.get(codeParam);
  const purchase = allowPurchase ? params.get(purchaseParam) : null;
  if (code === null && purchase === null) return null;
  params.delete(codeParam);
  if (allowPurchase) params.delete(purchaseParam);
  url.hash = params.toString();
  return {
    code,
    purchase: purchase !== null && purchase.length > maxPurchaseScope ? "" : purchase,
    href: url.href,
  };
}

export function takeCode(href: string): { code: string; href: string } | null {
  const taken = takeFragment(href, false);
  return taken !== null && taken.code !== null ? { code: taken.code, href: taken.href } : null;
}

export function takeAccountFragment(href: string) {
  return takeFragment(href, true);
}

export function savedPurchase(value: unknown): string | null {
  return typeof value === "string" && value !== "" && value.length <= maxPurchaseScope
    ? value
    : null;
}

export function withoutHash(href: string): string {
  const url = new URL(href);
  url.hash = "";
  return url.href;
}

function checkoutReference(value: unknown): string | null {
  return typeof value === "string" && /^chk_[0-9a-hjkmnp-tv-z]{20}$/.test(value) ? value : null;
}

export function prepareCheckoutReturn(href: string, saved: unknown) {
  const url = new URL(href);
  const references = url.searchParams.getAll("checkout");
  const reference =
    references.length === 0
      ? checkoutReference(saved)
      : references.length === 1
        ? checkoutReference(references[0])
        : null;
  if (references.length === 0 && reference === null) {
    return { reference, publicUrl: href, frameReturn: withoutHash(href) };
  }
  if (references.length > 0) {
    const remaining = url.search
      .slice(1)
      .split("&")
      .filter((part) => !new URLSearchParams(`&${part}`).has("checkout"));
    url.search = remaining.join("&");
  }
  const publicUrl = url.href;
  url.hash = "";
  if (reference !== null) {
    url.search += `${url.search ? "&" : "?"}checkout=${reference}`;
  }
  return { reference, publicUrl, frameReturn: url.href };
}

export function arrivedWithLink(href: string, saved: unknown): boolean {
  return (
    takeAccountFragment(href) !== null ||
    new URL(href).searchParams.has("checkout") ||
    checkoutReference(saved) !== null
  );
}

export function accountTarget(url: string, href: string): string | null {
  const target = parseAbsoluteUrl(url);
  const current = new URL(href);
  return target !== null &&
    target.protocol === "https:" &&
    target.origin === current.origin &&
    target.pathname !== current.pathname
    ? target.href
    : null;
}

export function frameSrc(
  ownkeyOrigin: string,
  brand: string,
  parentOrigin: string,
  returnUrl: string,
  purchase = false,
  browserSession = false,
  purchaseEvents = false,
  navigation = false,
): string {
  const url = new URL(`/account/${encodeURIComponent(brand)}`, ownkeyOrigin);
  url.searchParams.set("embed", "1");
  url.searchParams.set("parent", parentOrigin);
  url.searchParams.set("return", returnUrl);
  if (purchase) url.searchParams.set("purchase", "1");
  if (browserSession) url.searchParams.set("browser_session", "1");
  if (purchaseEvents) url.searchParams.set("purchase_events", "1");
  if (navigation) url.searchParams.set("nav", "1");
  return url.href;
}

export function clampHeight(height: number): number {
  return Math.min(maxHeight, Math.max(0, Math.ceil(height)));
}

export function frameMinHeight(top: number): string {
  return `max(480px, calc(100svh - ${Math.max(0, Math.round(top))}px))`;
}

export function readFrameMessage(
  event: MessageLike,
  ownkeyOrigin: string,
  frameWindow: unknown,
): FrameMessage | null {
  if (event.origin !== ownkeyOrigin || frameWindow == null || event.source !== frameWindow) {
    return null;
  }
  const data = event.data;
  if (!isRecord(data)) return null;
  if (data.type === "ownkey:resize" && typeof data.height === "number") {
    if (!Number.isFinite(data.height)) return null;
    return { type: "resize", height: clampHeight(data.height) };
  }
  if (data.type === "ownkey:close") return { type: "close" };
  if (data.type === "ownkey:purchase-ready") return { type: "purchase-ready" };
  if (data.type === "ownkey:purchase-completed") {
    const reference = checkoutReference(data.reference);
    return reference === null ? null : { type: "purchase-completed", reference };
  }
  if (data.type === "ownkey:celebrate") return { type: "celebrate" };
  if (data.type === "ownkey:ready") {
    const handoffs = data.handoffs;
    return {
      type: "ready",
      handoffs: typeof handoffs === "number" && Number.isSafeInteger(handoffs) ? handoffs : 0,
    };
  }
  if (data.type === "ownkey:open-account" && typeof data.url === "string") {
    return { type: "open-account", url: data.url };
  }
  if (data.type === "ownkey:navigate" && (data.license === null || licenseId(data.license))) {
    return { type: "navigate", license: licenseId(data.license) };
  }
  if (data.type === "ownkey:browser-request") {
    const request = readBrowserRequest(data);
    return request === null ? null : { type: "browser-request", request };
  }
  return null;
}

export function allowedParent(search: string, embedOrigins: readonly string[]): string | null {
  const parent = new URLSearchParams(search).get("parent");
  return parent !== null && embedOrigins.includes(parent) ? parent : null;
}

export function readParentMessage(
  event: MessageLike,
  parentOrigin: string | null,
  parentWindow: unknown,
): ParentMessage | null {
  if (parentOrigin === null || event.origin !== parentOrigin || event.source !== parentWindow) {
    return null;
  }
  const data = event.data;
  if (!isRecord(data)) return null;
  if (data.type === "ownkey:code" && typeof data.code === "string") {
    return { type: "code", code: data.code };
  }
  if (data.type === "ownkey:session" && typeof data.token === "string" && data.token !== "") {
    return { type: "session", token: data.token };
  }
  if (data.type === "ownkey:browser-session-changed" && typeof data.hideAccount === "boolean") {
    return { type: "browser-session-changed", hideAccount: data.hideAccount };
  }
  if (
    data.type === "ownkey:purchase" &&
    typeof data.scope === "string" &&
    data.scope.length <= maxPurchaseScope
  ) {
    return { type: "purchase", scope: data.scope };
  }
  if (data.type === "ownkey:license" && (data.license === null || licenseId(data.license))) {
    return { type: "license", license: licenseId(data.license) };
  }
  return null;
}
