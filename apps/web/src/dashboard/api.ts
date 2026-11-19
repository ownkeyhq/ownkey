import type { OpName, Output } from "@ownkey/sdk";
// The SDK's Input type keeps an empty body's Record<string, never>, which rejects the path
// fields of body-less operations; this mirrors it without that until packages/sdk fixes it.
import type { operations } from "../../../../packages/sdk/src/openapi.ts";
import { ApiError, parseResponse } from "../shared/errors.ts";

export type { Output };

type Part<T> = [T] extends [never] ? object : T extends undefined ? object : NonNullable<T>;
type Body<O> = O extends { requestBody: { content: { "application/json": infer B } } }
  ? B extends Record<string, never>
    ? object
    : B
  : object;
type Input<N extends OpName> = Part<operations[N]["parameters"]["path"]> &
  Part<operations[N]["parameters"]["query"]> &
  Body<operations[N]>;

export interface Me {
  email: string;
  role: "owner" | "admin" | "support";
  seller_id: string;
}

let signedOut: (() => void) | null = null;

export function onSignedOut(handler: () => void): void {
  signedOut = handler;
}

async function send(method: "GET" | "POST" | "DELETE", path: string, body?: object) {
  const init: RequestInit = { method, credentials: "same-origin", cache: "no-store" };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return parseResponse(await fetch(path, init));
}

interface DashboardOps {
  "connections.listPriceWarnings": {
    input: Record<string, never>;
    output: { connection_ids: string[] };
  };
  "payments.listByCustomerWithMoney": {
    input: { customer: string };
    output: { payments: (Output<"payments.listByCustomer">["payments"][number] & PaymentMoney)[] };
  };
}

type DashboardOpName = OpName | keyof DashboardOps;
type DashboardInput<N extends DashboardOpName> = N extends keyof DashboardOps
  ? DashboardOps[N]["input"]
  : N extends OpName
    ? Input<N>
    : never;
export type DashboardOutput<N extends DashboardOpName> = N extends keyof DashboardOps
  ? DashboardOps[N]["output"]
  : N extends OpName
    ? Output<N>
    : never;

interface PaymentMoney {
  tax_amount: number | null;
  fee_amount: number | null;
  net_amount: number | null;
}

export async function op<N extends DashboardOpName>(
  name: N,
  input: DashboardInput<N>,
): Promise<DashboardOutput<N>> {
  try {
    return (await send("POST", `/app/ops/${name}`, input)) as DashboardOutput<N>;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) signedOut?.();
    throw error;
  }
}

export async function me(): Promise<Me | null> {
  try {
    return (await send("GET", "/app/me")) as Me;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}

export const session = {
  requestLink: (email: string) => send("POST", "/app/sign-in", { email }),
  requestSignupLink: (email: string, sellerName: string) =>
    send("POST", "/app/sign-up", { email, seller_name: sellerName }),
  exchange: (code: string) => send("POST", "/app/session", { code }),
  exchangeSignup: (code: string) => send("POST", "/app/sign-up/session", { code }),
  end: () => send("DELETE", "/app/session"),
};
