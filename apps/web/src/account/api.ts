import type { BrowserOperation } from "@ownkey/embed";
import type { Output } from "@ownkeyhq/sdk";
import { ApiError, parseResponse } from "../shared/errors.ts";

export type Account = Output<"account.get">;
export type License = Account["licenses"][number];
export type BundleDownload = NonNullable<License["bundle_downloads"]>[number];
export type Release = Output<"account.releases">["releases"][number];
export type CheckoutState = "processing" | "paid" | "unavailable";
export type AccountAccess =
  | { kind: "browser"; parentOrigin: string; sessionId: string }
  | { kind: "bearer"; token: string };

type PurchaseProduct = Omit<License["product"], "id">;
export type PurchaseLink = {
  product: PurchaseProduct;
  reference: string;
  state: "ready" | "expired" | "unavailable";
  download_url: string | null;
  version: string | null;
  bundle_downloads: (BundleDownload & { url: string })[] | null;
};
export type PurchaseLicense = {
  product: PurchaseProduct;
  id: string;
  key: string;
  downloadable: boolean;
  version: string | null;
  bundle_downloads: BundleDownload[] | null;
};

async function call(method: "GET" | "POST", path: string, token: string | null, body?: object) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init: RequestInit = { method, headers, credentials: "omit", cache: "no-store" };
  if (body !== undefined) init.body = JSON.stringify(body);
  return parseResponse(await fetch(path, init));
}

const id = encodeURIComponent;

async function browserCall(parentOrigin: string, operation: BrowserOperation, input = {}) {
  const channel = new MessageChannel();
  try {
    const reply = await new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const timer = window.setTimeout(
        () => reject(new ApiError(503, "bridge_timeout", "")),
        25_000,
      );
      channel.port1.onmessage = (event) => {
        window.clearTimeout(timer);
        const reply = event.data as { status?: unknown; body?: unknown } | null;
        if (
          reply === null ||
          typeof reply !== "object" ||
          typeof reply.status !== "number" ||
          !Number.isInteger(reply.status) ||
          reply.status < 200 ||
          reply.status > 599
        ) {
          reject(new ApiError(503, "invalid_reply", ""));
        } else {
          resolve({ status: reply.status, body: reply.body });
        }
      };
      window.parent.postMessage(
        { type: "ownkey:browser-request", operation, input },
        parentOrigin,
        [channel.port2],
      );
    });
    return parseResponse(new Response(JSON.stringify(reply.body), { status: reply.status }));
  } finally {
    channel.port1.close();
  }
}

function authenticated(
  access: AccountAccess,
  operation: BrowserOperation,
  method: "GET" | "POST",
  path: string,
  input?: object,
) {
  return access.kind === "browser"
    ? browserCall(access.parentOrigin, operation, input)
    : call(method, path, access.token, input);
}

async function browserSessionId(
  parentOrigin: string,
  operation: "browserSession.exchange" | "browserSession.status",
  input?: { code: string },
) {
  const data = await browserCall(parentOrigin, operation, input);
  if (
    typeof data !== "object" ||
    data === null ||
    !("session_id" in data) ||
    typeof data.session_id !== "string"
  ) {
    throw new ApiError(503, "invalid_reply", "");
  }
  return data.session_id;
}

export const api = {
  requestSignIn: (
    { brand, ...input }: { brand: string; email: string; return_url?: string },
    parentOrigin: string | null,
  ) =>
    (parentOrigin === null
      ? call("POST", "/v1/account/sign-in-links", null, { brand, ...input })
      : call(
          "POST",
          `/app/account/${id(brand)}/browser-session/sign-in-links`,
          null,
          input,
        )) as Promise<Output<"account.requestSignIn">>,
  createSession: async (code: string) => {
    const data = await call("POST", "/v1/account/sessions", null, { code });
    if (
      typeof data !== "object" ||
      data === null ||
      !("token" in data) ||
      typeof data.token !== "string" ||
      data.token === ""
    ) {
      throw new ApiError(503, "invalid_reply", "");
    }
    return { token: data.token };
  },
  exchangeBrowser: (parentOrigin: string, code: string) =>
    browserSessionId(parentOrigin, "browserSession.exchange", { code }),
  browserStatus: (parentOrigin: string) => browserSessionId(parentOrigin, "browserSession.status"),
  logoutBrowser: (parentOrigin: string, sessionId: string) =>
    browserCall(parentOrigin, "browserSession.logout", { session_id: sessionId }),
  get: (access: AccountAccess, brand: string) =>
    authenticated(
      access,
      "account.get",
      "GET",
      `/v1/account?brand=${id(brand)}`,
    ) as Promise<Account>,
  checkoutStatus: async (brand: string, reference: string): Promise<CheckoutState> => {
    const result = await call(
      "GET",
      `/app/account/${id(brand)}/checkout/status?checkout=${id(reference)}`,
      null,
    );
    if (typeof result === "object" && result !== null && "state" in result) {
      const { state } = result;
      if (state === "processing" || state === "paid" || state === "unavailable") return state;
    }
    throw new Error("Invalid checkout status response");
  },
  purchaseLink: (brand: string, scope: string) =>
    call("POST", `/app/account/${id(brand)}/purchase/link`, null, { scope }) as Promise<{
      purchase: PurchaseLink | null;
    }>,
  purchaseLicense: (access: AccountAccess, brand: string, scope: string) =>
    authenticated(
      access,
      "purchase.recover",
      "POST",
      `/app/account/${id(brand)}/purchase/license`,
      { scope },
    ) as Promise<{
      purchase: PurchaseLicense | null;
    }>,
  deactivateSite: (access: AccountAccess, activation: string) =>
    (access.kind === "browser"
      ? browserCall(access.parentOrigin, "account.deactivateSite", { activation })
      : call(
          "POST",
          `/v1/account/activations/${id(activation)}/deactivate`,
          access.token,
          {},
        )) as Promise<Output<"account.deactivateSite">>,
  deactivateDevice: (access: AccountAccess, activation: string) =>
    (access.kind === "browser"
      ? browserCall(access.parentOrigin, "account.deactivateDevice", { activation })
      : call(
          "POST",
          `/v1/account/devices/${id(activation)}/deactivate`,
          access.token,
          {},
        )) as Promise<Output<"account.deactivateDevice">>,
  releases: (access: AccountAccess, license: string) =>
    (access.kind === "browser"
      ? browserCall(access.parentOrigin, "account.releases", { license })
      : call("GET", `/v1/account/licenses/${id(license)}/releases`, access.token)) as Promise<
      Output<"account.releases">
    >,
  downloadLink: (access: AccountAccess, license: string, product?: string, version?: string) =>
    (access.kind === "browser"
      ? browserCall(access.parentOrigin, "account.downloadLink", { license, product, version })
      : call("POST", `/v1/account/licenses/${id(license)}/download-link`, access.token, {
          product,
          version,
        })) as Promise<Output<"account.downloadLink">>,
  receiptLink: (access: AccountAccess, payment: string) =>
    (access.kind === "browser"
      ? browserCall(access.parentOrigin, "account.receiptLink", { payment })
      : call(
          "POST",
          `/v1/account/payments/${id(payment)}/receipt-link`,
          access.token,
          {},
        )) as Promise<Output<"account.receiptLink">>,
  renew: (access: AccountAccess, license: string) =>
    (access.kind === "browser"
      ? browserCall(access.parentOrigin, "account.renew", { license })
      : call("POST", `/v1/account/licenses/${id(license)}/renew`, access.token, {})) as Promise<
      Output<"account.renew">
    >,
  manage: (access: AccountAccess, license: string, returnUrl: string | null) => {
    const input = returnUrl === null ? {} : { return_url: returnUrl };
    return (
      access.kind === "browser"
        ? browserCall(access.parentOrigin, "account.manageSubscription", { license, ...input })
        : call("POST", `/v1/account/licenses/${id(license)}/manage`, access.token, input)
    ) as Promise<Output<"account.manageSubscription">>;
  },
};
