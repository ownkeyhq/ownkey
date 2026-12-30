import { z } from "zod";
import {
  hostedBillingCheckout,
  hostedBillingPortal,
  hostedBillingStatus,
  hostedBillingStatusSchema,
} from "../billing/hosted";
import { trialLimits, trialLimitsSchema } from "../billing/trial-limits";
import { defineOp } from "./registry";

const link = z.object({ url: z.url() });

export const hostedBillingOps = [
  defineOp({
    name: "hostedBilling.get",
    summary: "Read the signed-in owner's hosted subscription options.",
    scope: "read",
    http: { method: "GET", path: "/app/hosted-billing" },
    input: z.object({}),
    output: hostedBillingStatusSchema,
    handler: hostedBillingStatus,
  }),
  defineOp({
    name: "hostedBilling.trialLimits",
    summary: "Read what a trial seller uses of its trial limits.",
    scope: "read",
    http: { method: "GET", path: "/app/hosted-billing/trial-limits" },
    input: z.object({}),
    output: trialLimitsSchema,
    handler: trialLimits,
  }),
  defineOp({
    name: "hostedBilling.checkout",
    summary: "Open a Polar checkout for the owner's current hosted tier.",
    scope: "admin",
    http: { method: "POST", path: "/app/hosted-billing/checkout" },
    input: z.object({ check_payment: z.boolean().optional() }),
    output: link,
    handler: (ctx, input) => hostedBillingCheckout(ctx, input.check_payment === true),
  }),
  defineOp({
    name: "hostedBilling.portal",
    summary: "Open the owner's Polar billing portal.",
    scope: "admin",
    http: { method: "POST", path: "/app/hosted-billing/portal" },
    input: z.object({}),
    output: link,
    handler: hostedBillingPortal,
  }),
] as const;
