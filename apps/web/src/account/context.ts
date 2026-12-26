import {
  allowedParent,
  licenseId,
  type ParentMessage,
  parseAbsoluteUrl,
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
  browserSession: boolean;
  parentOrigin: string | null;
  returnUrl: string | null;
  deviceReturn: string | null;
  initialCode: string | null;
  initialPurchase: string | null;
  purchaseUrl: string | null;
  waitingForPurchase: boolean;
  checkout: { reference: string | null; conversionOrigin: string | null } | null;
  renewal: { license: string; reference: string } | null;
  navigation: boolean;
  accountUrl: string | null;
  supportUrl: string | null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function renewalReturn(href: string | null): Page["renewal"] {
  const search = href === null ? null : parseAbsoluteUrl(href)?.searchParams;
  const license = licenseId(search?.get("license"));
  const reference = search?.get("checkout") ?? "";
  return license !== null && /^chk_[0-9a-hjkmnp-tv-z]{20}$/.test(reference)
    ? { license, reference }
    : null;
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
  const checkoutReturnUrl = text(config.checkout_return_url);
  const checkoutPage =
    parentOrigin !== null &&
    back !== null &&
    checkoutReturnUrl !== "" &&
    new URL(checkoutReturnUrl).origin === parentOrigin &&
    (back === checkoutReturnUrl || back.startsWith(`${checkoutReturnUrl}?`));
  const checkoutReferences = checkoutPage
    ? new URLSearchParams(back.slice(checkoutReturnUrl.length)).getAll("checkout")
    : [];
  const [reference] = checkoutReferences;
  const returnUrl = back !== null && back !== "" && back.length <= 1000 ? back : null;
  const renewal = checkoutPage || (embedded && parentOrigin === null) ? null : renewalReturn(back);
  const navigation =
    embedded &&
    parentOrigin !== null &&
    search.get("nav") === "1" &&
    !checkoutPage &&
    !(purchaseAllowed && search.get("purchase") === "1");
  const pageLicense = navigation
    ? licenseId(parseAbsoluteUrl(back ?? "")?.searchParams.get("license"))
    : null;
  const initialLicense = pageLicense ?? renewal?.license ?? null;
  if (initialLicense !== null && search.get("license") === null) {
    const own = new URL(location.href);
    own.searchParams.set("license", initialLicense);
    history.replaceState(history.state, "", own.href);
  }
  return {
    brand: {
      id: text(brand.id),
      name: text(brand.name),
      logoUrl: text(brand.logo_url) || null,
      primary: colors.primary,
    },
    embedded,
    browserSession:
      parentOrigin !== null &&
      returnUrl !== null &&
      parseAbsoluteUrl(returnUrl)?.origin === parentOrigin &&
      search.get("browser_session") === "1",
    parentOrigin,
    returnUrl,
    deviceReturn:
      !embedded && window.parent === window && search.get("device") === "1"
        ? new URL("?device=1", location.href).href
        : null,
    initialCode: taken?.code ?? null,
    initialPurchase: purchaseAllowed && !embedded ? (taken?.purchase ?? null) : null,
    purchaseUrl: purchaseAllowed ? purchaseUrl : null,
    waitingForPurchase: purchaseAllowed && embedded && search.get("purchase") === "1",
    checkout: checkoutPage
      ? {
          reference: checkoutReferences.length === 1 && reference?.length === 24 ? reference : null,
          conversionOrigin: search.get("purchase_events") === "1" ? parentOrigin : null,
        }
      : null,
    renewal,
    navigation,
    accountUrl: text(config.buyer_account_url) || null,
    supportUrl: text(config.buyer_support_url) || null,
  };
}

export const pageLicenseEvent = "ownkey:page-license";

const inbox: ParentMessage[] = [];
let deliver: ((message: ParentMessage) => void) | null = null;

export function listenToParent(page: Page): void {
  if (page.parentOrigin === null) return;
  window.addEventListener("message", (event) => {
    const message = readParentMessage(event, page.parentOrigin, window.parent);
    if (message === null || (message.type === "purchase" && page.purchaseUrl === null)) return;
    if (message.type === "license") {
      if (!page.navigation) return;
      const own = new URL(location.href);
      if (message.license === null) own.searchParams.delete("license");
      else own.searchParams.set("license", message.license);
      history.replaceState(history.state, "", own.href);
      window.dispatchEvent(new Event(pageLicenseEvent));
      return;
    }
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

const handOffTypes = new Set(["ownkey:code", "ownkey:session", "ownkey:purchase"]);

export function reportReady(parentOrigin: string): void {
  let timer = 0;
  let posted = false;
  let handoffs = 0;
  const check = () => {
    window.clearTimeout(timer);
    const root = document.getElementById("root");
    if (root?.firstElementChild == null || document.querySelector("[data-pending]") !== null) {
      posted = false;
      return;
    }
    if (posted) return;
    timer = window.setTimeout(() => {
      posted = true;
      window.parent.postMessage({ type: "ownkey:ready", handoffs }, parentOrigin);
    }, 120);
  };
  window.addEventListener("message", (event) => {
    if (event.origin !== parentOrigin || event.source !== window.parent) return;
    if (!handOffTypes.has((event.data as { type?: unknown } | null)?.type as string)) return;
    handoffs += 1;
    posted = false;
    check();
  });
  new MutationObserver(check).observe(document.body, { childList: true, subtree: true });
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
