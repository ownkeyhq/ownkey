import type { Output } from "@ownkey/sdk";
import { parseResponse } from "../shared/errors.ts";

export type Account = Output<"account.get">;
export type License = Account["licenses"][number];
export type BundleDownload = NonNullable<License["bundle_downloads"]>[number];
export type CheckoutState = "processing" | "paid" | "unavailable";

type PurchaseProduct = { name: string; install_instructions: string | null };
export type PurchaseLink = {
  product: PurchaseProduct;
  reference: string;
  state: "ready" | "expired" | "unavailable";
  download_url: string | null;
  bundle_downloads: (BundleDownload & { url: string })[] | null;
};
export type PurchaseLicense = {
  product: PurchaseProduct;
  id: string;
  key: string;
  downloadable: boolean;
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

export const api = {
  requestSignIn: (input: { brand: string; email: string; return_url?: string }) =>
    call("POST", "/v1/account/sign-in-links", null, input) as Promise<
      Output<"account.requestSignIn">
    >,
  createSession: (code: string) =>
    call("POST", "/v1/account/sessions", null, { code }) as Promise<
      Output<"account.createSession">
    >,
  get: (token: string, brand: string) =>
    call("GET", `/v1/account?brand=${id(brand)}`, token) as Promise<Account>,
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
  purchaseLicense: (token: string, brand: string, scope: string) =>
    call("POST", `/app/account/${id(brand)}/purchase/license`, token, { scope }) as Promise<{
      purchase: PurchaseLicense | null;
    }>,
  deactivateSite: (token: string, activation: string) =>
    call("POST", `/v1/account/activations/${id(activation)}/deactivate`, token, {}) as Promise<
      Output<"account.deactivateSite">
    >,
  downloadLink: (token: string, license: string, product?: string) =>
    call("POST", `/v1/account/licenses/${id(license)}/download-link`, token, {
      product,
    }) as Promise<Output<"account.downloadLink">>,
  renew: (token: string, license: string) =>
    call("POST", `/v1/account/licenses/${id(license)}/renew`, token, {}) as Promise<
      Output<"account.renew">
    >,
  manage: (token: string, license: string, returnUrl: string | null) =>
    call(
      "POST",
      `/v1/account/licenses/${id(license)}/manage`,
      token,
      returnUrl === null ? {} : { return_url: returnUrl },
    ) as Promise<Output<"account.manageSubscription">>,
};
