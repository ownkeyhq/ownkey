import { z } from "zod";

export const eddLegacyAction = z.enum([
  "activate_license",
  "deactivate_license",
  "check_license",
  "get_version",
]);

export const eddLegacyCheck = z.discriminatedUnion("success", [
  z.strictObject({
    success: z.literal(true),
    license: z.enum(["valid", "expired", "disabled", "site_inactive"]),
    expires: z.union([z.iso.datetime(), z.literal("lifetime")]),
  }),
  z.strictObject({ success: z.literal(false), license: z.literal("invalid") }),
]);
