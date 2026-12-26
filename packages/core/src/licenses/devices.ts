import { and, eq, isNull, sql } from "drizzle-orm";
import { hasTable } from "../db/migrated";
import {
  activations,
  desktopPlans,
  deviceSessions,
  licenses,
  planGrants,
  products,
} from "../db/schema";
import { fromBase64, sha256Hex, toBase64Url } from "../encoding";
import type { OpContext } from "../ops/context";
import { Refusal } from "../ops/registry";
import { accessStateAt } from "./access";
import { fingerprintHash, touchStatement } from "./activations";
import { admit } from "./service";

export async function requireDesktopSchema(ctx: OpContext) {
  if (!(await hasTable(ctx.d1, "device_sessions"))) {
    throw new Refusal("devices_unavailable", "Device sign-in is temporarily unavailable", 503);
  }
}

export async function requireDeviceSession(
  ctx: OpContext,
  productId: string,
  token: string,
  fingerprint: string,
) {
  await admit(ctx, token);
  await requireDesktopSchema(ctx);
  const tokenHash = await sha256Hex(token);
  // A released activation can be reused. Read its token, rights and policy in one snapshot.
  const [row] = await ctx.db
    .select({
      activationId: activations.id,
      instanceId: activations.instanceId,
      fingerprintHash: activations.fingerprintHash,
      lastSeen: activations.lastSeenAt,
      product: { id: products.id, sellerId: products.sellerId, name: products.name },
      license: {
        id: licenses.id,
        planId: licenses.planId,
        source: licenses.source,
        paidUntil: licenses.paidUntil,
      },
      state: accessStateAt(ctx.now().toISOString()),
      granted: planGrants.id,
      features: desktopPlans.features,
      offlineDays: desktopPlans.offlineDays,
    })
    .from(deviceSessions)
    .innerJoin(activations, eq(activations.id, deviceSessions.activationId))
    .innerJoin(licenses, eq(licenses.id, activations.licenseId))
    .innerJoin(products, eq(products.id, activations.productId))
    .leftJoin(
      planGrants,
      and(eq(planGrants.planId, licenses.planId), eq(planGrants.productId, products.id)),
    )
    .leftJoin(desktopPlans, eq(desktopPlans.planId, licenses.planId))
    .where(
      and(
        eq(deviceSessions.tokenHash, tokenHash),
        eq(activations.productId, productId),
        eq(activations.kind, "machine"),
        isNull(activations.deactivatedAt),
        eq(licenses.sellerId, products.sellerId),
      ),
    );
  if (
    !row ||
    row.fingerprintHash !== (await fingerprintHash(row.license, productId, fingerprint))
  ) {
    throw new Refusal("invalid_device", "Activate this device again", 403);
  }
  const current = sql`id = ${row.activationId} AND EXISTS (SELECT 1 FROM device_sessions WHERE activation_id = activations.id AND token_hash = ${tokenHash})`;
  return { ...row, current };
}

export async function requireDevice(
  ctx: OpContext,
  productId: string,
  token: string,
  fingerprint: string,
) {
  const row = await requireDeviceSession(ctx, productId, token, fingerprint);
  if (row.state !== "valid" || !row.granted) {
    throw new Refusal("invalid_device", "Activate this device again", 403);
  }
  const now = ctx.now();
  if (Date.parse(row.lastSeen) < now.getTime() - 86_400_000) {
    await touchStatement(ctx.d1, row.current, now).run();
  }
  return row;
}

export async function signOfflineLicense(
  ctx: OpContext,
  access: {
    product_id: string;
    plan_id: string;
    instance_id: string;
    features: string[];
    paid_until: string | null;
    trial: boolean;
  },
  fingerprint: string,
  days: number,
) {
  if (!days || !ctx.offlineSigningKey) return null;
  const iat = Math.floor(ctx.now().getTime() / 1000);
  const exp = Math.min(
    iat + Math.min(days, 30) * 86400,
    access.paid_until === null ? Infinity : Math.floor(Date.parse(access.paid_until) / 1000),
  );
  if (!(exp > iat)) return null;
  const fingerprint_hash = await sha256Hex(`${access.instance_id}:${fingerprint}`);
  const encoder = new TextEncoder();
  const payload = toBase64Url(
    encoder.encode(JSON.stringify({ v: 1, ...access, fingerprint_hash, iat, exp })),
  );
  const key = fromBase64(ctx.offlineSigningKey);
  if (!key) throw new Refusal("misconfigured", "Invalid offline signing key", 503);
  const signer = await crypto.subtle
    .importKey("pkcs8", key, "Ed25519", false, ["sign"])
    .catch(() => {
      throw new Refusal("misconfigured", "Invalid offline signing key", 503);
    });
  const signature = await crypto.subtle.sign("Ed25519", signer, encoder.encode(payload));
  return `${payload}.${toBase64Url(signature)}`;
}
