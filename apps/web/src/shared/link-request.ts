import { readConfig } from "./config.ts";
import { ApiError, parseResponse } from "./errors.ts";

type Action = "seller_signup" | "seller_signin" | "buyer_signin";

interface Turnstile {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

async function challenge(container: HTMLElement, sitekey: string, action: Action) {
  const failure = new ApiError(
    403,
    "verification_failed",
    "Verification failed. Please try again.",
  );
  if (!window.turnstile) {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    let timer: number | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        timer = window.setTimeout(() => reject(failure), 15_000);
        script.onload = () => resolve();
        script.onerror = () => reject(failure);
        document.head.append(script);
      });
    } catch (error) {
      script.remove();
      throw error;
    } finally {
      window.clearTimeout(timer);
    }
  }
  const widget = window.turnstile;
  if (!widget || !container.isConnected) throw failure;
  container.hidden = false;
  let id: string | undefined;
  let timer: number | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      const fail = () => reject(failure);
      timer = window.setTimeout(fail, 120_000);
      id = widget.render(container, {
        sitekey,
        action,
        size: container.clientWidth < 300 ? "compact" : "flexible",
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
    container.hidden = true;
    if (id !== undefined) widget.remove(id);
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
