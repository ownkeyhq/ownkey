import { type BrowserRequest, browserSessionPath } from "./browser-session.ts";
import { celebrate, sideBursts } from "./celebrate.ts";
import {
  accountTarget,
  arrivedWithLink,
  frameMinHeight,
  frameSrc,
  licenseId,
  prepareCheckoutReturn,
  readFrameMessage,
  savedPurchase,
  takeAccountFragment,
  withLicense,
  withoutHash,
} from "./messages.ts";

const script = document.currentScript;
const ownkeyOrigin = script instanceof HTMLScriptElement ? new URL(script.src).origin : "";
const brand = script instanceof HTMLScriptElement ? (script.dataset.brand ?? "") : "";
const browserSession =
  script instanceof HTMLScriptElement &&
  script.dataset.browserSession === "1" &&
  window.top === window &&
  location.protocol === "https:" &&
  navigator.locks !== undefined &&
  typeof BroadcastChannel !== "undefined";
const sessionPath =
  script instanceof HTMLScriptElement && script.dataset.browserSessionPath === "/ownkey/session/"
    ? "/ownkey/session/"
    : browserSessionPath;
const sessionChannel = "ownkey:buyer-session";
const revealAfterMs = 8_000;
const handOffTypes = new Set(["ownkey:code", "ownkey:session", "ownkey:purchase"]);
const placeholderStyle = `
:host { display: block; position: relative; container-type: inline-size; }
iframe { opacity: 0; transition: opacity 200ms ease; }
iframe[data-ready] { opacity: 1; }
.placeholder { position: absolute; inset: 0 0 auto; display: grid; gap: 12px; width: min(100% - 32px, 440px); margin: 62px auto 0; transition: opacity 200ms ease; pointer-events: none; }
.placeholder[data-done] { opacity: 0; }
.label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.placeholder > span { height: 12px; border-radius: 6px; background: currentColor; opacity: 0.07; animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite; }
.placeholder > span:first-of-type { width: 45%; height: 20px; margin-bottom: 8px; }
.placeholder > span:nth-of-type(3) { width: 85%; }
.placeholder > span:nth-of-type(4) { width: 65%; }
@keyframes pulse { 50% { opacity: 0.035; } }
@container (max-width: 639px) { .placeholder { margin-top: 46px; } }
@media (prefers-reduced-motion: reduce) {
  iframe, .placeholder { transition: none; }
  .placeholder > span { animation: none; }
}
`;

function takeCurrentFragment() {
  const taken = takeAccountFragment(location.href);
  if (taken !== null) {
    const saved: unknown = history.state;
    // A storefront router may keep a non-object state that spreading would corrupt.
    const state =
      taken.purchase === null || (saved !== null && typeof saved !== "object")
        ? saved
        : { ...saved, ownkeyPurchase: taken.purchase };
    history.replaceState(state, "", taken.href);
  }
  return taken;
}

let arrivedWithLinkOrReference =
  arrivedWithLink(location.href, history.state?.ownkeyCheckoutReference) ||
  savedPurchase(history.state?.ownkeyPurchase) !== null;
const taken = takeCurrentFragment();
const checkoutReturn =
  script instanceof HTMLScriptElement && script.dataset.purchaseEvents === "1"
    ? prepareCheckoutReturn(location.href, history.state?.ownkeyCheckoutReference)
    : null;
if (checkoutReturn !== null) {
  history.replaceState(
    { ...history.state, ownkeyCheckoutReference: checkoutReturn.reference },
    "",
    checkoutReturn.publicUrl,
  );
}
let pendingCode = taken?.code ?? null;
let pendingPurchase = taken?.purchase ?? savedPurchase(history.state?.ownkeyPurchase);

function failedBrowserRequest(code: string, observedStatus?: number) {
  return {
    status: 503,
    body: {
      error: { code, message: "Your account did not respond. Try again." },
      ...(observedStatus === undefined ? {} : { observed_status: observedStatus }),
    },
  };
}

async function browserRequest(request: BrowserRequest) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15_000);
  try {
    return await navigator.locks.request(
      sessionChannel,
      { signal: controller.signal },
      async () => {
        const response = await fetch(new URL(sessionPath, location.origin), {
          method: "POST",
          // Fetch keeps Origin on CORS requests under a no-referrer policy.
          mode: "cors",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(request),
          signal: controller.signal,
        });
        try {
          return { status: response.status, body: (await response.json()) as unknown };
        } catch {
          return failedBrowserRequest(
            controller.signal.aborted ? "storefront_timeout" : "storefront_invalid_reply",
            response.status,
          );
        }
      },
    );
  } catch {
    return failedBrowserRequest(
      controller.signal.aborted ? "storefront_timeout" : "storefront_network",
    );
  } finally {
    window.clearTimeout(timer);
  }
}

class OwnkeyAccount extends HTMLElement {
  #frame: HTMLIFrameElement | null = null;
  #placeholder: HTMLElement | null = null;
  #revealTimer = 0;
  #handoffs = 0;
  #layout: ResizeObserver | null = null;
  #loaded = false;
  #outbox: unknown[] = [];
  #purchase: string | null = null;
  #sessionChannel: BroadcastChannel | null = null;

  #sessionChanged(hideAccount: boolean) {
    this.#post({ type: "ownkey:browser-session-changed", hideAccount });
  }

  #onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) this.#sessionChanged(false);
  };

  #onVisibilityChange = () => {
    if (document.visibilityState === "visible") this.#sessionChanged(false);
  };

  #onHashChange = () => {
    const taken = takeCurrentFragment();
    if (taken === null) return;
    arrivedWithLinkOrReference = true;
    if (taken.purchase !== null) {
      this.#purchase = taken.purchase;
      this.#post({ type: "ownkey:purchase", scope: taken.purchase });
    }
    if (taken.code !== null) this.#post({ type: "ownkey:code", code: taken.code });
  };

  #fill = () => {
    if (this.#frame === null) return;
    const top = this.getBoundingClientRect().top + window.scrollY;
    this.#frame.style.minHeight = frameMinHeight(top);
  };

  #reveal() {
    window.clearTimeout(this.#revealTimer);
    const placeholder = this.#placeholder;
    if (this.#frame === null || placeholder === null) return;
    this.#placeholder = null;
    this.#frame.inert = false;
    this.#frame.dataset.ready = "";
    placeholder.dataset.done = "";
    window.setTimeout(() => placeholder.remove(), 250);
  }

  #onPopState = () => {
    const license = licenseId(new URLSearchParams(location.search).get("license"));
    this.#post({ type: "ownkey:license", license });
  };

  #onMessage = (event: MessageEvent) => {
    const message = readFrameMessage(event, ownkeyOrigin, this.#frame?.contentWindow);
    if (message === null || this.#frame === null) return;
    if (message.type === "resize") this.#frame.style.height = `${message.height}px`;
    else if (message.type === "ready") {
      if (message.handoffs >= this.#handoffs) this.#reveal();
    } else if (message.type === "close") {
      this.dispatchEvent(new CustomEvent("ownkey:close", { bubbles: true }));
    } else if (message.type === "purchase-completed") {
      if (message.reference === checkoutReturn?.reference) {
        this.dispatchEvent(
          new CustomEvent("ownkey:purchase-completed", {
            bubbles: true,
            detail: { reference: message.reference },
          }),
        );
      }
    } else if (message.type === "celebrate") {
      celebrate(document.body, sideBursts);
    } else if (message.type === "open-account") {
      const target = accountTarget(message.url, location.href);
      if (target !== null && !arrivedWithLinkOrReference) location.replace(target);
    } else if (message.type === "navigate") {
      const next = withLicense(location.href, message.license);
      if (next !== location.href) history.pushState(null, "", next);
    } else if (message.type === "browser-request") {
      const [reply] = event.ports;
      if (browserSession && reply !== undefined) void this.#reply(message.request, reply);
    } else if (this.#purchase !== null) {
      this.#post({ type: "ownkey:purchase", scope: this.#purchase });
    }
  };

  set token(token: string) {
    this.#post({ type: "ownkey:session", token });
  }

  connectedCallback() {
    window.addEventListener("message", this.#onMessage);
    window.addEventListener("hashchange", this.#onHashChange);
    window.addEventListener("popstate", this.#onPopState);
    if (browserSession) {
      this.#sessionChannel = new BroadcastChannel(sessionChannel);
      this.#sessionChannel.onmessage = () => this.#sessionChanged(true);
      window.addEventListener("pageshow", this.#onPageShow);
      document.addEventListener("visibilitychange", this.#onVisibilityChange);
    }
    this.#layout = new ResizeObserver(this.#fill);
    this.#layout.observe(document.body);
    if (this.#frame !== null || ownkeyOrigin === "" || brand === "") return;
    const frame = document.createElement("iframe");
    this.#purchase = pendingPurchase;
    pendingPurchase = null;
    frame.src = frameSrc(
      ownkeyOrigin,
      brand,
      location.origin,
      checkoutReturn?.frameReturn ?? withoutHash(location.href),
      this.#purchase !== null,
      browserSession,
      checkoutReturn?.reference != null,
      true,
    );
    frame.title = "Account";
    frame.allow = "clipboard-write";
    frame.addEventListener("load", () => {
      this.#loaded = true;
      for (const message of this.#outbox.splice(0)) this.#deliver(message);
    });
    if (pendingCode !== null) {
      this.#post({ type: "ownkey:code", code: pendingCode });
      pendingCode = null;
    }
    frame.style.cssText = "display:block;width:100%;height:480px;min-height:480px;border:0";
    const placeholder = document.createElement("div");
    placeholder.className = "placeholder";
    placeholder.setAttribute("role", "status");
    const label = document.createElement("p");
    label.className = "label";
    label.textContent = "Loading your account…";
    placeholder.append(label, ...Array.from({ length: 4 }, () => document.createElement("span")));
    frame.inert = true;
    this.#frame = frame;
    this.#placeholder = placeholder;
    const shadow = this.attachShadow({ mode: "open" });
    // Constructed sheets are exempt from a storefront's style-src CSP; a <style> element is not.
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(placeholderStyle);
    shadow.adoptedStyleSheets = [sheet];
    shadow.append(placeholder, frame);
    this.#revealTimer = window.setTimeout(() => this.#reveal(), revealAfterMs);
  }

  disconnectedCallback() {
    window.removeEventListener("message", this.#onMessage);
    window.removeEventListener("hashchange", this.#onHashChange);
    window.removeEventListener("popstate", this.#onPopState);
    this.#layout?.disconnect();
    this.#layout = null;
    window.removeEventListener("pageshow", this.#onPageShow);
    document.removeEventListener("visibilitychange", this.#onVisibilityChange);
    this.#sessionChannel?.close();
    this.#sessionChannel = null;
  }

  async #reply(request: BrowserRequest, reply: MessagePort) {
    try {
      const response = await browserRequest(request);
      if (
        response.status === 200 &&
        (request.operation === "browserSession.logout" ||
          request.operation === "browserSession.exchange")
      ) {
        this.#sessionChannel?.postMessage(null);
      }
      reply.postMessage(response);
    } catch {
      reply.postMessage(failedBrowserRequest("storefront_invalid_reply"));
    } finally {
      reply.close();
    }
  }

  #post(message: { type: string; [field: string]: unknown }) {
    if (handOffTypes.has(message.type)) this.#handoffs += 1;
    if (!this.#loaded || this.#frame?.contentWindow == null) this.#outbox.push(message);
    else this.#deliver(message);
  }

  #deliver(message: unknown) {
    this.#frame?.contentWindow?.postMessage(message, ownkeyOrigin);
  }
}

if (customElements.get("ownkey-account") === undefined) {
  customElements.define("ownkey-account", OwnkeyAccount);
}
