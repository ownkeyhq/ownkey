import {
  allowedParent,
  type ParentMessage,
  readParentMessage,
  takeAccountFragment,
} from "@ownkey/embed";
import { readConfig } from "../shared/config.ts";

export interface Brand {
  id: string;
  name: string;
  logoUrl: string | null;
  primary: unknown;
}

export interface Page {
  brand: Brand;
  embedded: boolean;
  parentOrigin: string | null;
  returnUrl: string | null;
  initialCode: string | null;
  initialPurchase: string | null;
  purchaseUrl: string | null;
  waitingForPurchase: boolean;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function readPage(): Page {
  const config = readConfig();
  const brand = (config.brand ?? {}) as Record<string, unknown>;
  const colors = (brand.colors ?? {}) as Record<string, unknown>;
  const embedOrigins = Array.isArray(config.embed_origins)
    ? config.embed_origins.filter((o): o is string => typeof o === "string")
    : [];
  const search = new URLSearchParams(location.search);
  const embedded = search.get("embed") === "1";
  const taken = takeAccountFragment(location.href);
  if (taken !== null) history.replaceState(history.state, "", taken.href);
  const back = embedded ? search.get("return") : location.href;
  const parentOrigin =
    embedded && window.parent !== window ? allowedParent(location.search, embedOrigins) : null;
  const purchaseUrl = text(config.purchase_account_url);
  const purchaseAllowed =
    purchaseUrl !== "" &&
    (!embedded ||
      (parentOrigin !== null &&
        back === purchaseUrl &&
        new URL(purchaseUrl).origin === parentOrigin));
  return {
    brand: {
      id: text(brand.id),
      name: text(brand.name),
      logoUrl: text(brand.logo_url) || null,
      primary: colors.primary,
    },
    embedded,
    parentOrigin,
    returnUrl: back !== null && back !== "" && back.length <= 1000 ? back : null,
    initialCode: taken?.code ?? null,
    initialPurchase: purchaseAllowed && !embedded ? (taken?.purchase ?? null) : null,
    purchaseUrl: purchaseAllowed ? purchaseUrl : null,
    waitingForPurchase: purchaseAllowed && embedded && search.get("purchase") === "1",
  };
}

const inbox: ParentMessage[] = [];
let deliver: ((message: ParentMessage) => void) | null = null;

export function listenToParent(page: Page): void {
  if (page.parentOrigin === null) return;
  window.addEventListener("message", (event) => {
    const message = readParentMessage(event, page.parentOrigin, window.parent);
    if (message === null || (message.type === "purchase" && page.purchaseUrl === null)) return;
    if (deliver === null) inbox.push(message);
    else deliver(message);
  });
  if (page.waitingForPurchase) {
    window.parent.postMessage({ type: "ownkey:purchase-ready" }, page.parentOrigin);
  }
}

export function onParentMessage(handler: (message: ParentMessage) => void): () => void {
  deliver = handler;
  for (const message of inbox.splice(0)) handler(message);
  return () => {
    deliver = null;
  };
}

export function reportHeight(parentOrigin: string): void {
  let last = -1;
  new ResizeObserver(() => {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height === last) return;
    last = height;
    window.parent.postMessage({ type: "ownkey:resize", height }, parentOrigin);
  }).observe(document.body);
}
