import { z } from "zod";
import {
  sellerExportArtifactsPrefix,
  sellerExportLifetimeMs,
  sellerExportMaxBuildMs,
} from "./seller-export-slot";

const checkpointKey = "seller-exports/cleanup.json";
const checkpointState = z.object({ cursor: z.string().nullable(), revision: z.uuidv4() });

export async function sweepSellerExports(
  bucket: Pick<R2Bucket, "delete" | "get" | "list" | "put">,
  now: Date,
) {
  const checkpoint = await bucket.get(checkpointKey);
  const cursor = checkpoint ? checkpointState.parse(await checkpoint.json()).cursor : null;
  const page = await bucket.list({
    prefix: sellerExportArtifactsPrefix,
    limit: 500,
    ...(cursor === null ? {} : { cursor }),
  });

  // Keys are unique to each attempt. A completed export can be at most one hour newer than its files.
  const cutoff = now.getTime() - sellerExportLifetimeMs - sellerExportMaxBuildMs;
  const expired = page.objects.filter(({ uploaded }) => uploaded.getTime() <= cutoff);
  if (expired.length) await bucket.delete(expired.map(({ key }) => key));
  if (!checkpoint && !page.truncated) return;

  // A stale invocation must not replace a more recent cursor, including after a full pass.
  await bucket.put(
    checkpointKey,
    JSON.stringify({
      cursor: page.truncated ? page.cursor : null,
      revision: crypto.randomUUID(),
    }),
    {
      onlyIf: checkpoint ? { etagMatches: checkpoint.etag } : { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/json" },
    },
  );
}
