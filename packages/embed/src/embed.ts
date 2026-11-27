import { type BrowserRequest, browserSessionPath } from "./browser-session.ts";
import { celebrate, sideBursts } from "./celebrate.ts";
import {
  accountTarget,
  arrivedWithLink,
  frameSrc,
  licenseId,
  prepareCheckoutReturn,
  readFrameMessage,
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

function takeCurrentFragment() {
  const taken = takeAccountFragment(location.href);
  if (taken !== null) history.replaceState(history.state, "", taken.href);
  return taken;
}

let arrivedWithLinkOrReference = arrivedWithLink(
  location.href,
  history.state?.ownkeyCheckoutReference,
);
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
let pendingPurchase = taken?.purchase ?? null;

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

  #onPopState = () => {
    const license = licenseId(new URLSearchParams(location.search).get("license"));
    this.#post({ type: "ownkey:license", license });
  };

  #onMessage = (event: MessageEvent) => {
    const message = readFrameMessage(event, ownkeyOrigin, this.#frame?.contentWindow);
    if (message === null || this.#frame === null) return;
    if (message.type === "resize") this.#frame.style.height = `${message.height}px`;
    else if (message.type === "close") {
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
    frame.style.cssText = "display:block;width:100%;height:480px;min-height:480px;border:0";
    frame.addEventListener("load", () => {
      this.#loaded = true;
      for (const message of this.#outbox.splice(0)) this.#post(message);
    });
    if (pendingCode !== null) {
      this.#outbox.push({ type: "ownkey:code", code: pendingCode });
      pendingCode = null;
    }
    this.#frame = frame;
    this.attachShadow({ mode: "open" }).append(frame);
  }

  disconnectedCallback() {
    window.removeEventListener("message", this.#onMessage);
    window.removeEventListener("hashchange", this.#onHashChange);
    window.removeEventListener("popstate", this.#onPopState);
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

  #post(message: unknown) {
    const target = this.#frame?.contentWindow;
    if (!this.#loaded || target == null) this.#outbox.push(message);
    else target.postMessage(message, ownkeyOrigin);
  }
}

if (customElements.get("ownkey-account") === undefined) {
  customElements.define("ownkey-account", OwnkeyAccount);
}
