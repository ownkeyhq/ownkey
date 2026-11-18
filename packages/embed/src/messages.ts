export interface MessageLike {
  origin: string;
  source: unknown;
  data: unknown;
}

export type FrameMessage = { type: "resize"; height: number } | { type: "close" };
export type ParentMessage = { type: "code"; code: string } | { type: "session"; token: string };

const codeParam = "ownkey_code";
const maxHeight = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function takeCode(href: string): { code: string; href: string } | null {
  const url = new URL(href);
  const params = new URLSearchParams(url.hash.slice(1));
  const code = params.get(codeParam);
  if (code === null) return null;
  params.delete(codeParam);
  url.hash = params.toString();
  return { code, href: url.href };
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
): string {
  const url = new URL(`/account/${encodeURIComponent(brand)}`, ownkeyOrigin);
  url.searchParams.set("embed", "1");
  url.searchParams.set("parent", parentOrigin);
  url.searchParams.set("return", returnUrl);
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
  return null;
}
