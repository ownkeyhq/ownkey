import { type BrowserOperation, licenseId } from "@ownkey/embed";
import type { Input, Output } from "@ownkeyhq/sdk";
import { ApiError, parseResponse } from "../shared/errors.ts";
import { requestLink } from "../shared/link-request.ts";

export type Account = Output<"account.getForBuyer">;
export type License = Account["licenses"][number];
export type ManagePage = NonNullable<License["subscription"]>["manage_pages"][number];
export type BundleDownload = NonNullable<License["bundle_downloads"]>[number];
export type Release = Output<"account.releases">["releases"][number];
export type CheckoutState = "processing" | "paid" | "unavailable";
export type AccountAccess =
  { kind: "browser"; parentOrigin: string; sessionId: string } | { kind: "bearer"; token: string };

type PurchaseProduct = Omit<License["product"], "id">;
export type PurchaseLink = {
  product: PurchaseProduct;
  reference: string;
  state: "ready" | "expired" | "unavailable";
  key_visible: boolean;
  download_url: string | null;
  version: string | null;
  bundle_downloads: (BundleDownload & { url: string })[] | null;
  test_purchase?: true;
};
export type PurchaseLicense = {
  product: PurchaseProduct;
  id: string;
  key_visible: boolean;
  key?: string;
  downloadable: boolean;
  version: string | null;
  bundle_downloads: BundleDownload[] | null;
  test_purchase?: true;
};

async function request(method: "GET" | "POST", path: string, token: string | null, body?: object) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const init: RequestInit = { method, headers, credentials: "omit", cache: "no-store" };
  if (body !== undefined) init.body = JSON.stringify(body);
  return fetch(path, init);
}

function call(method: "GET" | "POST", path: string, token: string | null, body?: object) {
  return request(method, path, token, body).then(parseResponse);
}

const id = encodeURIComponent;

async function browserRequest(parentOrigin: string, operation: BrowserOperation, input = {}) {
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
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  } finally {
    channel.port1.close();
  }
}

function browserCall(parentOrigin: string, operation: BrowserOperation, input = {}) {
  return browserRequest(parentOrigin, operation, input).then(parseResponse);
}

function buyerAuthenticated(
  access: AccountAccess,
  operation: BrowserOperation,
  method: "GET" | "POST",
  path: string,
  input?: object,
) {
  return access.kind === "browser"
    ? browserCall(access.parentOrigin, operation, { ...input, buyer_view: true })
    : call(method, path, access.token, input);
}

async function readSessionField(response: Response, field: "token" | "session_id") {
  const data = await parseResponse(response);
  const value =
    typeof data === "object" && data !== null ? (data as Record<string, unknown>)[field] : null;
  if (typeof value !== "string" || value === "") {
    throw new ApiError(503, "invalid_reply", "", { attempt: null, status: response.status });
  }
  return value;
}

export const api = {
  requestSignIn: (
    { brand, ...input }: { brand: string; email: string; return_url?: string },
    parentOrigin: string | null,
    slot: HTMLElement | null,
  ) =>
    parentOrigin === null
      ? requestLink(slot, "buyer_signin", "/v1/account/sign-in-links", { brand, ...input })
      : requestLink(
          slot,
          "buyer_signin",
          `/app/account/${id(brand)}/browser-session/sign-in-links`,
          input,
        ),
  createSession: async (code: string) =>
    readSessionField(await request("POST", "/v1/account/sessions", null, { code }), "token"),
  exchangeBrowser: async (parentOrigin: string, code: string) =>
    readSessionField(
      await browserRequest(parentOrigin, "browserSession.exchange", { code }),
      "session_id",
    ),
  browserStatus: async (parentOrigin: string) =>
    readSessionField(await browserRequest(parentOrigin, "browserSession.status"), "session_id"),
  logoutBrowser: (parentOrigin: string, sessionId: string) =>
    browserCall(parentOrigin, "browserSession.logout", { session_id: sessionId }),
  get: (access: AccountAccess, brand: string) =>
    buyerAuthenticated(
      access,
      "account.get",
      "GET",
      `/app/account/${id(brand)}/view`,
    ) as Promise<Account>,
  checkoutStatus: async (
    brand: string,
    reference: string,
    conversion: boolean,
  ): Promise<{ state: CheckoutState; purchaseCompleted: boolean; license: string | null }> => {
    const result = await call(
      "GET",
      `/app/account/${id(brand)}/checkout/status?checkout=${id(reference)}${conversion ? "&signal=purchase-completed" : ""}`,
      null,
    );
    if (typeof result === "object" && result !== null && "state" in result) {
      const { state } = result;
      if (state === "processing" || state === "paid" || state === "unavailable") {
        return {
          state,
          purchaseCompleted:
            conversion &&
            state === "paid" &&
            "purchase_completed" in result &&
            result.purchase_completed === true,
          license: state === "paid" && "license_id" in result ? licenseId(result.license_id) : null,
        };
      }
    }
    throw new Error("Invalid checkout status response");
  },
  purchaseLink: (brand: string, scope: string) =>
    call("POST", `/app/account/${id(brand)}/purchase/link`, null, { scope }) as Promise<{
      purchase: PurchaseLink | null;
    }>,
  purchaseLicense: (access: AccountAccess, brand: string, scope: string) =>
    buyerAuthenticated(
      access,
      "purchase.recover",
      "POST",
      `/app/account/${id(brand)}/purchase/view`,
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
  inspectDevice: (token: string, input: Input<"account.inspectDevice">) =>
    call("POST", "/v1/account/devices/inspect", token, input) as Promise<
      Output<"account.inspectDevice">
    >,
  approveDevice: (token: string, input: Input<"account.approveDevice">) =>
    call("POST", "/v1/account/devices/approve", token, input) as Promise<
      Output<"account.approveDevice">
    >,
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
  manage: (access: AccountAccess, license: string, returnUrl: string | null, page: ManagePage) => {
    const input = { page, ...(returnUrl === null ? {} : { return_url: returnUrl }) };
    return (
      access.kind === "browser"
        ? browserCall(access.parentOrigin, "account.manageSubscription", { license, ...input })
        : call("POST", `/v1/account/licenses/${id(license)}/manage`, access.token, input)
    ) as Promise<Output<"account.manageSubscription">>;
  },
};
