import { frameSrc, readFrameMessage, takeAccountFragment, withoutHash } from "./messages.ts";

const script = document.currentScript;
const ownkeyOrigin = script instanceof HTMLScriptElement ? new URL(script.src).origin : "";
const brand = script instanceof HTMLScriptElement ? (script.dataset.brand ?? "") : "";

function takeCurrentFragment() {
  const taken = takeAccountFragment(location.href);
  if (taken !== null) history.replaceState(history.state, "", taken.href);
  return taken;
}

const taken = takeCurrentFragment();
let pendingCode = taken?.code ?? null;
let pendingPurchase = taken?.purchase ?? null;

class OwnkeyAccount extends HTMLElement {
  #frame: HTMLIFrameElement | null = null;
  #loaded = false;
  #outbox: unknown[] = [];
  #purchase: string | null = null;

  #onHashChange = () => {
    const taken = takeCurrentFragment();
    if (taken === null) return;
    if (taken.purchase !== null) {
      this.#purchase = taken.purchase;
      this.#post({ type: "ownkey:purchase", scope: taken.purchase });
    }
    if (taken.code !== null) this.#post({ type: "ownkey:code", code: taken.code });
  };

  #onMessage = (event: MessageEvent) => {
    const message = readFrameMessage(event, ownkeyOrigin, this.#frame?.contentWindow);
    if (message === null || this.#frame === null) return;
    if (message.type === "resize") this.#frame.style.height = `${message.height}px`;
    else if (message.type === "close") {
      this.dispatchEvent(new CustomEvent("ownkey:close", { bubbles: true }));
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
    if (this.#frame !== null || ownkeyOrigin === "" || brand === "") return;
    const frame = document.createElement("iframe");
    this.#purchase = pendingPurchase;
    pendingPurchase = null;
    frame.src = frameSrc(
      ownkeyOrigin,
      brand,
      location.origin,
      withoutHash(location.href),
      this.#purchase !== null,
    );
    frame.title = "Account";
    frame.allow = "clipboard-write";
    frame.style.cssText = "display:block;width:100%;height:480px;border:0";
    frame.addEventListener("load", () => {
      this.#loaded = true;
      for (const message of this.#outbox.splice(0)) this.#post(message);
    });
    if (pendingCode !== null) {
      this.#outbox.push({ type: "ownkey:code", code: pendingCode });
      pendingCode = null;
    }
    this.#frame = frame;
    this.append(frame);
  }

  disconnectedCallback() {
    window.removeEventListener("message", this.#onMessage);
    window.removeEventListener("hashchange", this.#onHashChange);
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
