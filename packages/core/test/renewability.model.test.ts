import { describe, expect, it } from "vitest";
import { licenseRenewability, subscriptionRenewability } from "../src/billing/checkouts";

const cutoff = "2027-03-31T00:00:00.000Z";
const before = "2027-03-30T23:59:59.999Z";
const after = "2027-03-31T00:00:00.001Z";
const equivalent = "2027-03-31T00:00:00.000000Z";
type Subscription = Parameters<typeof subscriptionRenewability>[0][number];
const preCutoff = new Date(before);
const renewability = (subs: Subscription[]) => subscriptionRenewability(subs, preCutoff);
const active: Subscription = {
  status: "active",
  cancelAtPeriodEnd: false,
  provider: "lemonsqueezy",
  state: "legacy",
  closesAt: cutoff,
  currentPeriodEnd: cutoff,
};

describe("subscription renewal eligibility", () => {
  it("allows renewal without a subscription", () => {
    expect(renewability([])).toEqual({ renewable: true, reason: null });
  });

  it.each([
    ["canceled subscription", { status: "canceled" }],
    ["ended subscription", { status: "ended" }],
    ["cancellation at period end", { cancelAtPeriodEnd: true }],
    ["period end after the cutoff", { currentPeriodEnd: after }],
  ] satisfies [string, Partial<Subscription>][])("allows renewal for %s", (_, changes) => {
    expect(renewability([{ ...active, ...changes }])).toEqual({ renewable: true, reason: null });
  });

  it.each([
    ["no cutoff", { closesAt: null, currentPeriodEnd: after }],
    ["no period end", { currentPeriodEnd: null }],
    ["period end before the cutoff", { currentPeriodEnd: before }],
    ["period end at the cutoff", {}],
    ["equivalent ISO timestamps", { closesAt: equivalent }],
  ] satisfies [string, Partial<Subscription>][])("blocks renewal for %s", (_, changes) => {
    expect(renewability([{ ...active, ...changes }])).toEqual({
      renewable: false,
      reason: "subscription_active",
    });
  });

  it.each([
    ["after the cutoff", { currentPeriodEnd: after }],
    ["with cancellation scheduled", { cancelAtPeriodEnd: true }],
  ] satisfies [string, Partial<Subscription>][])("blocks a provider retry %s", (_, changes) => {
    expect(renewability([{ ...active, ...changes, status: "past_due" }])).toEqual({
      renewable: false,
      reason: "past_due",
    });
  });

  it.each([
    ["the cutoff instant", {}, cutoff, false],
    ["a future cutoff", {}, before, false],
    ["an elapsed cutoff", {}, after, true],
    ["an elapsed cutoff with an earlier period end", { currentPeriodEnd: before }, after, false],
    ["an elapsed cutoff with equal period end", { currentPeriodEnd: cutoff }, after, false],
    ["an elapsed cutoff on a legacy connection", { state: "legacy" }, after, false],
    ["an elapsed cutoff on another provider", { provider: "polar" }, after, false],
    ["a closed connection without a cutoff", { closesAt: null }, after, false],
  ] satisfies [string, Partial<Subscription>, string, boolean][])(
    "handles a past-due snapshot at %s",
    (_, changes, now, renewable) => {
      const sub = {
        ...active,
        status: "past_due",
        state: "closed",
        currentPeriodEnd: after,
        ...changes,
      } as const;
      expect(subscriptionRenewability([sub], new Date(now))).toEqual({
        renewable,
        reason: renewable ? null : "past_due",
      });
    },
  );

  it("rule-10: a retry, a charging subscription or a pause blocks any order of two snapshots", () => {
    const states: { sub: Subscription; retry: boolean; charges: boolean }[] = [];
    for (const status of ["active", "past_due", "canceled", "ended"] as const) {
      for (const cancelAtPeriodEnd of [false, true]) {
        for (const provider of ["lemonsqueezy", "polar"] as const) {
          for (const closesAt of [null, cutoff, equivalent]) {
            for (const [currentPeriodEnd, afterCutoff] of [
              [null, false],
              [before, false],
              [cutoff, false],
              [equivalent, false],
              [after, true],
            ] as const) {
              const sub = {
                status,
                cancelAtPeriodEnd,
                provider,
                state: "legacy" as const,
                closesAt,
                currentPeriodEnd,
              };
              const stops = closesAt !== null && afterCutoff;
              states.push({
                sub,
                retry: status === "past_due",
                charges: status === "active" && !cancelAtPeriodEnd && !stops,
              });
            }
          }
        }
      }
    }
    const paused = (["legacy", "closed"] as const).map(
      (state): Subscription => ({
        ...active,
        status: "paused",
        provider: "paddle_classic",
        state,
        currentPeriodEnd: null,
      }),
    );
    const reason = (a: (typeof states)[number], b = a) =>
      a.retry || b.retry
        ? "past_due"
        : a.sub.status === "paused" || b.sub.status === "paused"
          ? "subscription_paused"
          : a.charges || b.charges
            ? "subscription_active"
            : null;
    states.push(...paused.map((sub) => ({ sub, retry: false, charges: false })));
    for (const a of states) {
      expect(renewability([a.sub]).reason, JSON.stringify([a.sub])).toBe(reason(a));
      for (const b of states) {
        const subs = [a.sub, b.sub];
        const expected = reason(a, b);
        const actual = renewability(subs);
        if (actual.reason !== expected || actual.renewable !== (expected === null)) {
          expect(actual, JSON.stringify(subs)).toEqual({
            renewable: expected === null,
            reason: expected,
          });
        }
      }
    }
  });
});

describe("license renewal eligibility", () => {
  const year = { disabledAt: null, interval: "year", eddBound: 0 } as const;
  const edd = { ...year, eddBound: 1 };
  const classic = (changes: Partial<Subscription>) => ({
    ...active,
    provider: "paddle_classic" as const,
    state: "active" as const,
    closesAt: null,
    currentPeriodEnd: after,
    providerUpdatedAt: null,
    ...changes,
  });

  it.each([
    ["an active Classic subscription", edd, [classic({})], "subscription_active"],
    ["a paused Classic subscription", edd, [classic({ status: "paused" })], "subscription_paused"],
    ["a past-due Classic subscription", edd, [classic({ status: "past_due" })], "past_due"],
    [
      "a canceled Classic subscription",
      edd,
      [classic({ status: "canceled" })],
      "edd_billing_unverified",
    ],
    [
      "a scheduled cancellation",
      edd,
      [classic({ cancelAtPeriodEnd: true })],
      "edd_billing_unverified",
    ],
    ["no subscription", edd, [], "edd_billing_unverified"],
    ["a disabled EDD license", { ...edd, disabledAt: before }, [classic({})], "disabled"],
    ["a lifetime EDD license", { ...edd, interval: null }, [], "lifetime"],
    ["a license outside EDD", year, [], null],
    [
      "a Lemon cancellation hold on an EDD license",
      edd,
      [
        {
          ...active,
          status: "canceled",
          state: "active",
          closesAt: null,
          currentPeriodEnd: after,
          providerUpdatedAt: before,
        },
      ],
      "subscription_active",
    ],
  ] satisfies [
    string,
    Parameters<typeof licenseRenewability>[0],
    Parameters<typeof licenseRenewability>[1],
    string | null,
  ][])("answers %s", (_, license, subs, reason) => {
    expect(licenseRenewability(license, subs, preCutoff)).toEqual({
      renewable: reason === null,
      reason,
    });
  });
});
