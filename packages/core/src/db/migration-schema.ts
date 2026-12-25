import {
  migratedActivationTable,
  migratedLicenseTable,
  migratedPaymentTable,
  migratedPlanTable,
  migratedSubscriptionTable,
} from "./schema";

export * from "./schema";

export const activations = migratedActivationTable();
export const licenses = migratedLicenseTable();
export const payments = migratedPaymentTable();
export const plans = migratedPlanTable();
export const subscriptions = migratedSubscriptionTable();
