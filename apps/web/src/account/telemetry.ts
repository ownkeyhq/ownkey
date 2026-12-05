import type { BuyerAccountEntry } from "@ownkey/core/telemetry";
import { getCurrentScope } from "@sentry/react";
import { startTelemetry } from "../shared/telemetry.ts";
import type { Page } from "./context.ts";

export const renderErrorOptions = startTelemetry("buyer_account");

export function setBuyerAccountEntry(
  page: Pick<Page, "initialPurchase" | "waitingForPurchase" | "checkout" | "renewal" | "embedded">,
) {
  const entry: BuyerAccountEntry =
    page.initialPurchase !== null || page.waitingForPurchase
      ? "purchase_return"
      : page.checkout !== null
        ? "checkout_return"
        : page.renewal !== null
          ? "renewal_return"
          : page.embedded
            ? "embedded_account"
            : "hosted_account";
  getCurrentScope().setTag("account_entry", entry);
}
