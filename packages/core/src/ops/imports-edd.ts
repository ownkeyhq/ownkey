import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { connections } from "../db/schema";
import { newId } from "../ids";
import { eddActivationInput, reconcileEddActivation } from "../providers/edd/activation";
import { catchUpEddLicense, eddCatchUpInput } from "../providers/edd/catch-up";
import { eddSource, eddSourceFields, selectEddSources } from "../providers/edd/connection";
import {
  advanceEddJob,
  eddJobHistory,
  eddJobPlan,
  eddJobReceipt,
  listEddJobs,
  planEddJob,
  reserveEddJob,
  statusOfEddJob,
  uploadEddJob,
} from "../providers/edd/jobs";
import { defineOp, Refusal } from "./registry";
import { findBrand, id, ref, slug } from "./shared";

const jobInput = z.object({ job: id("EDD import job") });

export const eddImportOps = [
  defineOp({
    name: "imports.edd.registerSource",
    summary: "Register an EDD import source for a brand by its stable seller-chosen slug.",
    scope: "admin",
    input: z.object({ brand: ref("brand"), slug }),
    output: eddSource,
    http: { method: "POST", path: "/v1/imports/edd/sources" },
    handler: async (ctx, input) => {
      const brand = await findBrand(ctx, input.brand);
      const sellerId = ctx.auth.sellerId;
      await ctx.db.run(sql`
        INSERT INTO connections (id, seller_id, brand_id, provider, mode, state, credentials, external_store_id)
        VALUES (${newId("con")}, ${sellerId}, ${brand.id}, ${eddSourceFields.provider},
                ${eddSourceFields.mode}, ${eddSourceFields.state}, ${eddSourceFields.credentials}, ${input.slug})
        ON CONFLICT (seller_id, provider, mode, external_store_id) DO NOTHING
      `);
      const [source] = await selectEddSources(
        ctx.db,
        sellerId,
        and(eq(connections.brandId, brand.id), eq(connections.externalStoreId, input.slug)),
      );
      if (!source) throw new Refusal("conflict", "This EDD source slug is already in use", 409);
      return eddSource.parse(source);
    },
  }),
  defineOp({
    name: "imports.edd.listSources",
    summary: "List the seller's EDD import sources, optionally for one brand.",
    scope: "read",
    input: z.object({ brand: ref("brand").optional() }),
    output: z.object({ sources: z.array(eddSource) }),
    http: { method: "GET", path: "/v1/imports/edd/sources" },
    handler: async (ctx, input) => {
      const brand = input.brand === undefined ? null : await findBrand(ctx, input.brand);
      const rows = await selectEddSources(
        ctx.db,
        ctx.auth.sellerId,
        brand === null ? undefined : eq(connections.brandId, brand.id),
      ).orderBy(asc(connections.createdAt), asc(connections.id));
      const sources = rows.flatMap((row) => {
        const parsed = eddSource.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      });
      return { sources };
    },
  }),
  defineOp({
    name: "imports.edd.listJobs",
    summary: "List the saved EDD import jobs for a source, newest first.",
    scope: "read",
    input: z.object({
      source: id("EDD source"),
      before: id("EDD import job").optional().describe("id of the last job of the previous page"),
      limit: z.int().min(1).max(200).default(50),
    }),
    output: z.object({ jobs: z.array(eddJobHistory) }),
    http: { method: "GET", path: "/v1/imports/edd/sources/{source}/jobs" },
    handler: (ctx, input) => listEddJobs(ctx, input),
  }),
  defineOp({
    name: "imports.edd.reserve",
    summary: "Reserve a 24-hour private EDD import job for a registered source.",
    scope: "admin",
    input: z.object({ source: id("EDD source") }),
    output: eddJobReceipt,
    http: { method: "POST", path: "/v1/imports/edd/jobs" },
    handler: (ctx, { source }) => reserveEddJob(ctx, source),
  }),
  defineOp({
    name: "imports.edd.upload",
    summary: "Upload one immutable EDD snapshot and mapping envelope as a binary body.",
    scope: "admin",
    input: jobInput,
    output: eddJobReceipt,
    upload: true,
    mcp: false,
    http: { method: "PUT", path: "/v1/imports/edd/jobs/{job}/snapshot" },
    handler: (ctx, { job }, upload) => {
      if (upload === null) throw new Refusal("invalid_input", "An EDD snapshot is required");
      return uploadEddJob(ctx, job, upload);
    },
  }),
  defineOp({
    name: "imports.edd.status",
    summary: "Read the saved progress and expiration of an EDD import job.",
    scope: "admin",
    input: jobInput,
    output: eddJobReceipt,
    http: { method: "GET", path: "/v1/imports/edd/jobs/{job}" },
    handler: (ctx, { job }) => statusOfEddJob(ctx, job),
  }),
  defineOp({
    name: "imports.edd.plan",
    summary: "Read the preflight counts and issue codes for an uploaded EDD import job.",
    scope: "admin",
    input: jobInput,
    output: eddJobPlan,
    http: { method: "GET", path: "/v1/imports/edd/jobs/{job}/plan" },
    handler: (ctx, { job }) => planEddJob(ctx, job),
  }),
  defineOp({
    name: "imports.edd.run",
    summary: "Advance one bounded slice of an EDD import from its saved progress.",
    scope: "admin",
    input: jobInput,
    output: eddJobReceipt,
    http: { method: "POST", path: "/v1/imports/edd/jobs/{job}/run", body: false },
    handler: (ctx, { job }) => advanceEddJob(ctx, job),
  }),
  defineOp({
    name: "imports.edd.catchUp",
    summary: "Apply verified cutover expiry and payment coverage to one imported EDD license.",
    scope: "admin",
    input: eddCatchUpInput,
    output: z.object({ outcome: z.enum(["applied", "replayed"]) }),
    mcp: false,
    http: { method: "POST", path: "/v1/imports/edd/licenses/{license}/catch-up" },
    handler: catchUpEddLicense,
  }),
  defineOp({
    name: "imports.edd.reconcileActivation",
    summary: "Apply a verified cutover observation to one imported EDD site activation.",
    scope: "admin",
    input: eddActivationInput,
    output: z.object({ outcome: z.enum(["applied", "replayed"]) }),
    mcp: false,
    http: {
      method: "POST",
      path: "/v1/imports/edd/licenses/{license}/activations/{source_site}/reconcile",
    },
    handler: reconcileEddActivation,
  }),
];
