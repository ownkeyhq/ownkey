import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { hasTable } from "../db/migrated";
import { releaseAssets, releases } from "../db/schema";
import { fromBase64 } from "../encoding";
import { newId } from "../ids";
import { statement } from "../licenses/ledger";
import { readNativeFile } from "../releases/native-updates";
import { noPendingRemoval } from "../releases/removal";
import { defineOp, Refusal } from "./registry";
import { filename, purgeLatest } from "./releases";
import { id, nowIso } from "./shared";

// SHA-512 digests and raw Sparkle EdDSA signatures are both 64 bytes.
const base64Bytes64 = z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/);

function tauriSignature(value: string) {
  // The .sig file is itself base64, wrapping a four-line minisign signature.
  if (value.length > 4096) return false;
  const bytes = fromBase64(value);
  if (!bytes || btoa(String.fromCharCode(...bytes)) !== value) return false;
  const lines = new TextDecoder().decode(bytes).trimEnd().split(/\r?\n/);
  const [comment, signature, trusted, global] = lines;
  if (
    lines.length !== 4 ||
    !comment?.startsWith("untrusted comment: ") ||
    !trusted?.startsWith("trusted comment: ") ||
    !base64Bytes64.safeParse(global).success
  )
    return false;
  const packet = fromBase64(signature ?? "");
  return (
    packet?.length === 74 &&
    packet[0] === 0x45 &&
    (packet[1] === 0x44 || packet[1] === 0x64) &&
    btoa(String.fromCharCode(...packet)) === signature
  );
}

const inputSchema = z.strictObject({
  asset: id("asset"),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe("The SHA-256 of the stored release file"),
  platform: z.enum(["windows", "darwin", "linux"]),
  arch: z.enum(["x64", "arm64", "ia32", "arm", "x86_64", "aarch64", "i686", "armv7"]),
  electron_sha512: base64Bytes64.optional().describe("Base64 SHA-512 from electron-builder"),
  tauri_signature: z
    .string()
    .max(4096)
    .refine(tauriSignature, "Expected the contents of a Tauri .sig file")
    .optional(),
  sparkle_signature: base64Bytes64
    .optional()
    .describe("The sparkle:edSignature value from sign_update"),
  sparkle_version: z
    .string()
    .max(32)
    .regex(/^\d+(?:\.\d+){0,2}$/)
    .optional()
    .describe("CFBundleVersion"),
});

function validateBuild(input: z.output<typeof inputSchema>, name: string, version: string) {
  const { platform, electron_sha512, sparkle_signature, sparkle_version, tauri_signature } = input;
  if (!electron_sha512 && !sparkle_signature && !tauri_signature)
    throw new Refusal("invalid_input", "Supply at least one updater checksum or signature");
  if (!!sparkle_signature !== !!sparkle_version)
    throw new Refusal("invalid_input", "Supply both sparkle_signature and sparkle_version");
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version))
    throw new Refusal("invalid_input", "Native releases need a stable version such as 2.1.0");
  const electron = { windows: /\.exe$/i, darwin: /\.zip$/i, linux: /\.AppImage$/i };
  const tauri = { windows: /\.(exe|msi)$/i, darwin: /\.app\.tar\.gz$/i, linux: /\.AppImage$/i };
  if (
    !filename.safeParse(name).success ||
    (electron_sha512 && !electron[platform].test(name)) ||
    (tauri_signature && !tauri[platform].test(name)) ||
    (sparkle_signature && (platform !== "darwin" || !/\.(zip|dmg|tar\.gz)$/i.test(name)))
  )
    throw new Refusal("invalid_input", "The file does not match this platform and updater");
}

export const nativeUpdateOps = [
  defineOp({
    name: "releases.setNativeUpdate",
    summary:
      "Set the exact platform, architecture and native updater metadata for a stored release file. Send every applicable signature or checksum; omitted formats are cleared.",
    scope: "admin",
    http: { method: "PUT", path: "/v1/assets/{asset}/native-update" },
    input: inputSchema,
    output: z.object({ updated: z.literal(true) }),
    handler: async (ctx, input) => {
      if (!(await hasTable(ctx.d1, "native_update_assets")))
        throw new Refusal("unavailable", "Native updates are not available yet", 503);
      const { sellerId } = ctx.auth;
      const [file] = await ctx.db
        .select({
          filename: releaseAssets.filename,
          sha256: releaseAssets.sha256,
          size: releaseAssets.size,
          r2Key: releaseAssets.r2Key,
          planIds: releaseAssets.planIds,
          replaces: releaseAssets.replaces,
          version: releases.version,
          productId: releases.productId,
        })
        .from(releaseAssets)
        .innerJoin(releases, eq(releases.id, releaseAssets.releaseId))
        .where(
          and(
            eq(releaseAssets.id, input.asset),
            eq(releaseAssets.sellerId, sellerId),
            eq(releases.sellerId, sellerId),
          ),
        );
      if (!file) throw new Refusal("not_found", "No such release file", 404);
      if (file.sha256 !== input.sha256)
        throw new Refusal("conflict", "The stored SHA-256 does not match", 409);
      if (file.planIds && !file.replaces)
        throw new Refusal(
          "invalid_input",
          "Plan-only extras are not updates; use replaces on a plan build",
        );
      validateBuild(input, file.filename, file.version);
      const body = await readNativeFile(ctx, file, input.electron_sha512 !== undefined);
      if (body) {
        const digest = new crypto.DigestStream("SHA-512");
        await body.pipeTo(digest);
        if (
          btoa(String.fromCharCode(...new Uint8Array(await digest.digest))) !==
          input.electron_sha512
        )
          throw new Refusal("conflict", "The stored file does not match electron_sha512", 409);
      }

      // A replacement can keep the ID while the publisher is computing signatures. Fence both writes.
      const guard = sql`id = ${input.asset} AND seller_id = ${sellerId} AND sha256 = ${input.sha256}
        AND (${(await noPendingRemoval(ctx, file.productId)) ?? sql`1`})`;
      const [updated] = await ctx.d1.batch([
        statement(
          ctx.d1,
          sql`UPDATE release_assets SET platform = ${input.platform}, arch = ${input.arch},
          updated_at = ${nowIso(ctx)} WHERE ${guard} RETURNING id`,
        ),
        statement(
          ctx.d1,
          sql`INSERT INTO native_update_assets
          (id, seller_id, asset_id, sha256, electron_sha512, tauri_signature, sparkle_signature, sparkle_version)
          SELECT ${newId("nua")}, seller_id, id, sha256, ${input.electron_sha512 ?? null}, ${input.tauri_signature ?? null},
            ${input.sparkle_signature ?? null}, ${input.sparkle_version ?? null}
          FROM release_assets WHERE ${guard}
          ON CONFLICT (asset_id) DO UPDATE SET sha256 = excluded.sha256, updated_at = ${nowIso(ctx)},
            electron_sha512 = excluded.electron_sha512, tauri_signature = excluded.tauri_signature,
            sparkle_signature = excluded.sparkle_signature, sparkle_version = excluded.sparkle_version`,
        ),
      ]);
      if (!updated?.results.length)
        throw new Refusal("conflict", "The release files changed; refresh before retrying", 409);
      await purgeLatest(ctx, file.productId);
      return { updated: true as const };
    },
  }),
];
