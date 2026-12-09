import { migratedLicenseTable, migratedPlanTable } from "./schema";

export * from "./schema";

export const licenses = migratedLicenseTable();
export const plans = migratedPlanTable();
