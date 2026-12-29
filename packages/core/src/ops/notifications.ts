import { and, count, desc, eq, isNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import { notificationKinds, notifications, pushSubscriptions, sellerUsers } from "../db/schema";
import { fromBase64Url } from "../encoding";
import { newId } from "../ids";
import { notificationViews, pushKeys, pushTo } from "../notifications/delivery";
import type { OpContext } from "./context";
import { defineOp, Refusal } from "./registry";
import { id, nowIso } from "./shared";

const pushHosts = [
  "fcm.googleapis.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com",
];

function userOf(ctx: OpContext) {
  const prefix = "user:";
  if (!ctx.auth.apiKeyId.startsWith(prefix)) {
    throw new Refusal("forbidden", "Notifications belong to a signed-in dashboard user", 403);
  }
  return { sellerId: ctx.auth.sellerId, userId: ctx.auth.apiKeyId.slice(prefix.length) };
}

const key = (bytes: number) =>
  z
    .string()
    .max(200)
    .refine((value) => fromBase64Url(value)?.length === bytes, `${bytes} bytes in base64url`);

const endpoint = z
  .url({ protocol: /^https$/ })
  .max(2000)
  .refine((value) => {
    const { hostname: host, port } = new URL(value);
    return port === "" && pushHosts.some((known) => host === known || host.endsWith(`.${known}`));
  }, "a browser push service address");

/** Devices of one person that get pushes. Older ones make room for a new one. */
const maxDevices = 20;

const notificationOut = z.object({
  id: z.string(),
  kind: z.enum(notificationKinds),
  title: z.string(),
  body: z.string(),
  url: z.string(),
  amount: z.int().nullable(),
  currency: z.string().nullable(),
  created_at: z.string(),
  read_at: z.string().nullable(),
});

const events = z.object({
  sales: z.boolean(),
  renewals: z.boolean(),
  refunds: z.boolean(),
  subscriptions: z.boolean(),
});

const deviceOut = z.object({
  id: z.string(),
  endpoint: z.string(),
  user_agent: z.string().nullable(),
  created_at: z.string(),
});

const settingsOut = z.object({
  events,
  devices: z.array(deviceOut),
  push_key: z.string().nullable(),
});

type DeviceRow = typeof pushSubscriptions.$inferSelect;

function toDevice(row: DeviceRow): z.input<typeof deviceOut> {
  return {
    id: row.id,
    endpoint: row.endpoint,
    user_agent: row.userAgent,
    created_at: row.createdAt,
  };
}

async function unread(ctx: OpContext, user: ReturnType<typeof userOf>) {
  const [row] = await ctx.db
    .select({ n: count() })
    .from(notifications)
    .where(
      and(
        eq(notifications.sellerId, user.sellerId),
        eq(notifications.userId, user.userId),
        isNull(notifications.readAt),
      ),
    );
  return row?.n ?? 0;
}

async function settings(ctx: OpContext): Promise<z.input<typeof settingsOut>> {
  const user = userOf(ctx);
  const [member] = await ctx.db
    .select()
    .from(sellerUsers)
    .where(and(eq(sellerUsers.sellerId, user.sellerId), eq(sellerUsers.userId, user.userId)))
    .limit(1);
  if (!member) throw new Refusal("forbidden", "This user has left the seller", 403);
  const devices = await ctx.db
    .select()
    .from(pushSubscriptions)
    .where(
      and(eq(pushSubscriptions.sellerId, user.sellerId), eq(pushSubscriptions.userId, user.userId)),
    )
    .orderBy(desc(pushSubscriptions.createdAt));
  return {
    events: {
      sales: member.notifySales,
      renewals: member.notifyRenewals,
      refunds: member.notifyRefunds,
      subscriptions: member.notifySubscriptions,
    },
    devices: devices.map(toDevice),
    push_key: (await pushKeys(ctx))?.publicKey ?? null,
  };
}

async function requireDevice(ctx: OpContext, device: string) {
  const user = userOf(ctx);
  const [row] = await ctx.db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.sellerId, user.sellerId),
        eq(pushSubscriptions.userId, user.userId),
        eq(pushSubscriptions.id, device),
      ),
    )
    .limit(1);
  if (!row) throw new Refusal("not_found", `No device "${device}"`, 404);
  return row;
}

const path = (name: string) => ({ method: "POST" as const, path: `/app/ops/${name}` as const });

export const notificationOps = [
  defineOp({
    name: "notifications.list",
    summary: "List the signed-in user's notifications, newest first, with the unread count.",
    scope: "read",
    input: z.object({
      before: id("notification").optional().describe("id of the last notification shown"),
      limit: z.int().min(1).max(100).default(30),
    }),
    output: z.object({ notifications: z.array(notificationOut), unread: z.int() }),
    http: path("notifications.list"),
    handler: async (ctx, input) => {
      const user = userOf(ctx);
      const [list, unreadCount] = await Promise.all([
        notificationViews(ctx.d1, { ...user, before: input.before }, input.limit),
        unread(ctx, user),
      ]);
      return { notifications: list, unread: unreadCount };
    },
  }),
  defineOp({
    name: "notifications.markRead",
    summary: "Mark one notification as read, or all of them when none is named.",
    scope: "read",
    input: z.object({ notification: id("notification").optional() }),
    output: z.object({ unread: z.int() }),
    http: path("notifications.markRead"),
    handler: async (ctx, input) => {
      const user = userOf(ctx);
      const now = nowIso(ctx);
      await ctx.db
        .update(notifications)
        .set({ readAt: now, updatedAt: now })
        .where(
          and(
            eq(notifications.sellerId, user.sellerId),
            eq(notifications.userId, user.userId),
            isNull(notifications.readAt),
            input.notification === undefined ? undefined : eq(notifications.id, input.notification),
          ),
        );
      return { unread: await unread(ctx, user) };
    },
  }),
  defineOp({
    name: "notifications.getSettings",
    summary: "Read which events push to the signed-in user and the devices that receive them.",
    scope: "read",
    input: z.object({}),
    output: settingsOut,
    http: path("notifications.getSettings"),
    handler: (ctx) => settings(ctx),
  }),
  defineOp({
    name: "notifications.updateSettings",
    summary: "Turn push for an event on or off for the signed-in user.",
    scope: "read",
    input: events.partial(),
    output: settingsOut,
    http: path("notifications.updateSettings"),
    handler: async (ctx, input) => {
      const user = userOf(ctx);
      const changes = {
        ...(input.sales === undefined ? {} : { notifySales: input.sales }),
        ...(input.renewals === undefined ? {} : { notifyRenewals: input.renewals }),
        ...(input.refunds === undefined ? {} : { notifyRefunds: input.refunds }),
        ...(input.subscriptions === undefined ? {} : { notifySubscriptions: input.subscriptions }),
      };
      if (Object.keys(changes).length > 0) {
        await ctx.db
          .update(sellerUsers)
          .set({ ...changes, updatedAt: nowIso(ctx) })
          .where(and(eq(sellerUsers.sellerId, user.sellerId), eq(sellerUsers.userId, user.userId)));
      }
      return settings(ctx);
    },
  }),
  defineOp({
    name: "notifications.registerDevice",
    summary: "Save this browser's push subscription so it receives the signed-in user's pushes.",
    scope: "read",
    input: z.object({
      endpoint,
      p256dh: key(65),
      auth: key(16),
      user_agent: z.string().max(300).optional(),
    }),
    output: deviceOut,
    http: path("notifications.registerDevice"),
    handler: async (ctx, input) => {
      const user = userOf(ctx);
      await crypto.subtle
        .importKey(
          "raw",
          fromBase64Url(input.p256dh) ?? new Uint8Array(),
          { name: "ECDH", namedCurve: "P-256" },
          false,
          [],
        )
        .catch(() => {
          throw new Refusal("invalid_input", "p256dh: a P-256 public key", 400);
        });
      const now = nowIso(ctx);
      const [row] = await ctx.db
        .insert(pushSubscriptions)
        .values({
          id: newId("psb"),
          sellerId: user.sellerId,
          userId: user.userId,
          endpoint: input.endpoint,
          p256dh: input.p256dh,
          auth: input.auth,
          userAgent: input.user_agent ?? null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [pushSubscriptions.sellerId, pushSubscriptions.endpoint],
          set: {
            userId: user.userId,
            p256dh: input.p256dh,
            auth: input.auth,
            userAgent: sql`coalesce(excluded.user_agent, ${pushSubscriptions.userAgent})`,
            updatedAt: now,
          },
        })
        .returning();
      if (!row) throw new Error("the device was not saved");
      const mine = and(
        eq(pushSubscriptions.sellerId, user.sellerId),
        eq(pushSubscriptions.userId, user.userId),
      );
      // A browser that gets a new address leaves the old one behind.
      await ctx.db
        .delete(pushSubscriptions)
        .where(
          and(
            mine,
            notInArray(
              pushSubscriptions.id,
              ctx.db
                .select({ id: pushSubscriptions.id })
                .from(pushSubscriptions)
                .where(mine)
                .orderBy(desc(pushSubscriptions.updatedAt), desc(sql`rowid`))
                .limit(maxDevices),
            ),
          ),
        );
      return toDevice(row);
    },
  }),
  defineOp({
    name: "notifications.removeDevice",
    summary: "Stop pushes to one of the signed-in user's devices.",
    scope: "read",
    input: z.object({ device: id("device") }),
    output: z.object({ removed: z.literal(true) }),
    http: path("notifications.removeDevice"),
    handler: async (ctx, input) => {
      const row = await requireDevice(ctx, input.device);
      await ctx.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, row.id));
      return { removed: true as const };
    },
  }),
  defineOp({
    name: "notifications.testDevice",
    summary: "Send a test push to one of the signed-in user's devices.",
    scope: "read",
    input: z.object({ device: id("device") }),
    output: z.object({ result: z.enum(["delivered", "removed", "failed"]), status: z.int() }),
    http: path("notifications.testDevice"),
    handler: async (ctx, input) => {
      const row = await requireDevice(ctx, input.device);
      const keys = await pushKeys(ctx);
      if (keys === null) {
        throw new Refusal(
          "push_unavailable",
          "Push notifications are not set up on this server",
          503,
        );
      }
      const sent = await pushTo(ctx, keys, row, {
        title: "Test notification",
        body: "Push notifications work on this device.",
        url: "/settings/notifications",
        tag: `test:${row.id}`,
      });
      const result = {
        delivered: "delivered",
        gone: "removed",
        retry: "failed",
        rejected: "failed",
      } as const;
      return { result: result[sent.result], status: sent.status };
    },
  }),
];
