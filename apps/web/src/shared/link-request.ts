import { readConfig } from "./config.ts";
import { ApiError, parseResponse } from "./errors.ts";

type Action = "seller_signup" | "seller_signin" | "buyer_signin";

declare global {
  interface Window {
    turnstile?: { render(container: HTMLElement, options: Record<string, unknown>): void };
  }
}

async function challenge(container: HTMLElement, sitekey: string, action: Action) {
  const failure = new ApiError(
    403,
    "verification_failed",
    "Verification failed. Please try again.",
  );
  const frame = document.createElement("iframe");
  frame.title = "Verification";
  frame.src = "/link-verification";
  frame.style.cssText = "display:block;width:100%;border:0";
  container.hidden = false;
  const compact = container.clientWidth < 300;
  frame.height = compact ? "140" : "65";
  let timer: number | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(failure);
      timer = window.setTimeout(fail, 15_000);
      frame.onload = () => {
        const doc = frame.contentDocument;
        if (!doc) return fail();
        const script = doc.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.onload = () => resolve();
        script.onerror = fail;
        doc.head.append(script);
      };
      container.append(frame);
    });
    window.clearTimeout(timer);
    const widget = frame.contentWindow?.turnstile;
    const body = frame.contentDocument?.body;
    if (!widget || !body || !container.isConnected) throw failure;
    return await new Promise<string>((resolve, reject) => {
      const fail = () => reject(failure);
      timer = window.setTimeout(fail, 120_000);
      widget.render(body, {
        sitekey,
        action,
        size: compact ? "compact" : "flexible",
        retry: "never",
        "response-field": false,
        callback: resolve,
        "error-callback": fail,
        "expired-callback": fail,
        "timeout-callback": fail,
        "unsupported-callback": fail,
      });
    });
  } finally {
    window.clearTimeout(timer);
    frame.remove();
    container.hidden = true;
  }
}

export async function requestLink(
  container: HTMLElement | null,
  action: Action,
  path: string,
  input: object,
) {
  const send = (token?: string) =>
    fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { "X-Ownkey-Turnstile": token } : {}),
      },
      body: JSON.stringify(input),
      credentials: action === "buyer_signin" ? "omit" : "same-origin",
      cache: "no-store",
    }).then(parseResponse);

  const sitekey = readConfig().turnstile_site_key;
  if (typeof sitekey !== "string" || !sitekey) return send();
  if (action !== "seller_signup") {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "verification_required") throw error;
    }
  }
  if (!container?.isConnected) throw new Error("Verification is unavailable.");
  const token = await challenge(container, sitekey, action);
  if (!container.isConnected) throw new Error("Verification canceled.");
  return send(token);
}
