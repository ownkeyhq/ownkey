import {
  acceptHostedPolarWebhook,
  applyHostedSubscription,
  hostedBillingReady,
  Refusal,
} from "@ownkey/core";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { type AppEnv, hostedPolarOf, refusal } from "./context";

const limit = bodyLimit({
  maxSize: 1_000_000,
  onError: (c) => c.json({ error: { code: "too_large", message: "The body is over 1 MB" } }, 413),
});

export const hostedPolarWebhook = createMiddleware<AppEnv>(async (c) => {
  const config = hostedPolarOf(c.env);
  if (!config || new URL(c.req.url).host !== new URL(c.env.API_ORIGIN).host) return c.notFound();
  await limit(c, async () => {
    try {
      const now = new Date();
      const sub = await acceptHostedPolarWebhook(
        config,
        {
          id: c.req.header("webhook-id") ?? "",
          timestamp: c.req.header("webhook-timestamp") ?? "",
          signature: c.req.header("webhook-signature") ?? "",
        },
        await c.req.text(),
        now,
      );
      if (sub) {
        if (!(await hostedBillingReady(c.env.DB))) {
          throw new Refusal(
            "billing_unavailable",
            "Hosted billing is temporarily unavailable",
            503,
          );
        }
        await applyHostedSubscription(c.env.DB, config, sub, now);
      }
      c.res = c.json({ received: true });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      c.res = refusal(c, error);
    }
  });
});
