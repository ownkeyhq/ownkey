import { stopReminders } from "../emails/opt-out";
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
import { createRegistry } from "./registry";
import { releaseOps } from "./releases";
import { switchToolOps } from "./switch-tools";

export const registry = createRegistry([
  ...apiKeyOps,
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
]);

export const dashboardRegistry = createRegistry([
  ...registry.values(),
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
