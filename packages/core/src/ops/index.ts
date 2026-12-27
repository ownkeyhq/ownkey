import { automationActions } from "../automation/actions";
import { automationConnection } from "../automation/connection";
import { queueAutomation } from "../automation/delivery";
import { automationHooks, dashboardAutomationOps } from "../automation/hooks";
import { automationSearches } from "../automation/searches";
import { stopReminders } from "../emails/opt-out";
import { log } from "../log";
import { accountOps } from "./account";
import { apiKeyOps } from "./api-keys";
import { brandOps } from "./brands";
import { checkoutOps } from "./checkouts";
import { connectionOps, dashboardConnectionOps } from "./connections";
import { customerOps, dashboardCustomerOps } from "./customers";
import { desktopPlanOps } from "./desktop-plans";
import { deviceOps } from "./devices";
import { eddLegacyOp } from "./edd-legacy";
import { exportRun } from "./exports";
import { hostedBillingOps } from "./hosted-billing";
import { importOps } from "./imports";
import { eddImportOps } from "./imports-edd";
import {
  lemonReceiptsDeleteOp,
  lemonReceiptsListOp,
  lemonReceiptsUploadOp,
} from "./lemon-receipts";
import { lemonReconciliationOp } from "./lemon-reconciliation";
import { dashboardLicenseOps, licenseOps } from "./licenses";
import { mailingOptInOps } from "./mailing-opt-in";
import { nativeUpdateOps } from "./native-updates";
import { notificationOps } from "./notifications";
import { dashboardOverviewOps, overviewOps } from "./overview";
import { paddleClassicOps } from "./paddle-classic";
import { dashboardPaymentOps, paymentOps } from "./payments";
import { planOps } from "./plans";
import { dashboardProductOps, productOps } from "./products";
import { dashboardEventOps, providerEventOps } from "./provider-events";
import { publicLicenseOps } from "./public-licenses";
import { createRegistry, type Op } from "./registry";
import { releaseOps } from "./releases";
import { switchToolOps } from "./switch-tools";

// These writes can leave a delivery in the transactional outbox. The scheduled
// sweep covers a missed wake-up, including a caller lost after commit.
const producers = new Set([
  "licenses.activate",
  "licenses.deactivate",
  "licenses.activateMachine",
  "licenses.deactivateMachine",
  "licenses.issueTrial",
  "licenses.addPeriod",
  "licenses.disable",
  "licenses.enable",
  "activations.deactivate",
  "devices.activate",
  "devices.deactivate",
  "devices.release",
  "account.deactivateDevice",
  "account.deactivateSite",
  "releases.create",
  "releases.setChannel",
  "releases.publish",
]);

function wakeDeliveries(op: Op): Op {
  if (op.scope !== "automation_write" && !producers.has(op.name)) return op;
  return {
    ...op,
    async handler(ctx, input, upload) {
      const result = await op.handler(ctx, input, upload);
      ctx.waitUntil(
        queueAutomation(ctx, ctx.auth.sellerId || null).catch(() =>
          log("warn", "Automation queue unavailable"),
        ),
      );
      return result;
    },
  };
}

export const registry = createRegistry(
  [
    ...apiKeyOps,
    automationConnection,
    ...automationSearches,
    ...automationActions,
    ...automationHooks,
    ...brandOps,
    ...productOps,
    ...planOps,
    ...desktopPlanOps,
    ...deviceOps,
    ...nativeUpdateOps,
    ...connectionOps,
    ...mailingOptInOps,
    lemonReceiptsDeleteOp,
    lemonReceiptsListOp,
    lemonReceiptsUploadOp,
    lemonReconciliationOp,
    ...paddleClassicOps,
    ...releaseOps,
    exportRun,
    ...importOps,
    ...switchToolOps,
    ...eddImportOps,
    eddLegacyOp,
    ...publicLicenseOps,
    ...providerEventOps,
    ...licenseOps,
    ...customerOps,
    ...paymentOps,
    ...overviewOps,
    ...checkoutOps,
    ...accountOps,
    stopReminders,
  ].map(wakeDeliveries),
);

export const dashboardRegistry = createRegistry([
  ...registry.values(),
  ...dashboardAutomationOps,
  ...hostedBillingOps,
  ...dashboardConnectionOps,
  ...dashboardCustomerOps,
  ...dashboardEventOps,
  ...dashboardLicenseOps,
  ...dashboardOverviewOps,
  ...dashboardProductOps,
  ...dashboardPaymentOps,
  ...notificationOps,
]);
