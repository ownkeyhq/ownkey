import { allowedParent, type ParentMessage, readParentMessage, takeCode } from "@ownkey/embed";
import { readConfig } from "../shared/config.ts";

export interface Brand {
  slug: string;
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
  const taken = takeCode(location.href);
  if (taken !== null) history.replaceState(history.state, "", taken.href);
  const back = embedded ? search.get("return") : location.href;
  return {
    brand: {
      slug: text(brand.slug),
      name: text(brand.name),
      logoUrl: text(brand.logo_url) || null,
      primary: colors.primary,
    },
    embedded,
    parentOrigin: embedded ? allowedParent(location.search, embedOrigins) : null,
    returnUrl: back !== null && back !== "" && back.length <= 1000 ? back : null,
    initialCode: taken?.code ?? null,
  };
}

const inbox: ParentMessage[] = [];
let deliver: ((message: ParentMessage) => void) | null = null;

export function listenToParent(parentOrigin: string | null): void {
  window.addEventListener("message", (event) => {
    const message = readParentMessage(event, parentOrigin, window.parent);
    if (message === null) return;
    if (deliver === null) inbox.push(message);
    else deliver(message);
  });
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
