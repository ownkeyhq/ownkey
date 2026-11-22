import { type BrowserRequest, readBrowserRequest } from "./browser-session.ts";

export { type BrowserOperation, browserSessionPath } from "./browser-session.ts";

export interface MessageLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export type FrameMessage =
  | { type: "resize"; height: number }
  | { type: "close" }
  | { type: "purchase-ready" }
  | { type: "browser-request"; request: BrowserRequest };
export type ParentMessage =
  | { type: "code"; code: string }
  | { type: "session"; token: string }
  | { type: "purchase"; scope: string }
  | { type: "browser-session-changed"; hideAccount: boolean };

const codeParam = "ownkey_code";
const purchaseParam = "ownkey_purchase";
const maxPurchaseScope = 600;
const maxHeight = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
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

export function withoutHash(href: string): string {
  const url = new URL(href);
  url.hash = "";
  return url.href;
}

export function frameSrc(
  ownkeyOrigin: string,
  brand: string,
  parentOrigin: string,
  returnUrl: string,
  purchase = false,
  browserSession = false,
): string {
  const url = new URL(`/account/${encodeURIComponent(brand)}`, ownkeyOrigin);
  url.searchParams.set("embed", "1");
  url.searchParams.set("parent", parentOrigin);
  url.searchParams.set("return", returnUrl);
  if (purchase) url.searchParams.set("purchase", "1");
  if (browserSession) url.searchParams.set("browser_session", "1");
  return url.href;
}

export function clampHeight(height: number): number {
  return Math.min(maxHeight, Math.max(0, Math.ceil(height)));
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
  return null;
}
