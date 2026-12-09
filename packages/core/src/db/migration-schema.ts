import { migratedLicenseTable, migratedPlanTable, migratedSubscriptionTable } from "./schema";

export * from "./schema";

export const licenses = migratedLicenseTable();
export const plans = migratedPlanTable();
export const subscriptions = migratedSubscriptionTable();
