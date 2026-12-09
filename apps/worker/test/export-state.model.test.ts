import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { exportState } from "../../../packages/core/src/exports/export-state";
import { explore, type World } from "./explore";

it("publishes only the current writer's complete pair, even after an abandoned attempt", async () => {
  const leaseMs = 10;
  type Pair = { json: string; csv: string };
  const make = async (): Promise<World> => {
    const key = `test-export-state/${crypto.randomUUID()}`;
    const state = exportState(env.FILES, key, (value) => value as Pair);
    const attempts = new Map<number, (pair: Pair) => Promise<unknown>>();
    const written = new Set<number>();
    let time = 0;
    let active = 0;
    let deadline = 0;
    let latest = 0;
    let ready: Pair | null = null;
    let expected: Pair | null = null;
    let invalidAcquisition = false;
    const steps: World["steps"] = {
      async acquire() {
        const result = await state.acquire(leaseMs, () => new Date(time));
        if (result.status !== "acquired") return;
        invalidAcquisition ||= ready !== null || (active > 0 && time < deadline);
        deadline = time + leaseMs;
        latest += 1;
        active = latest;
        attempts.set(latest, result.publish);
      },
      expire() {
        time += leaseMs;
      },
      ...Object.fromEntries(
        [1, 2].map((id) => [
          `finish writer ${id}`,
          async () => {
            const publish = attempts.get(id);
            if (!publish || written.has(id)) return;
            const pair = { json: `json-${id}`, csv: `csv-${id}` };
            if (id === active) expected ??= pair;
            await publish(pair);
            written.add(id);
            ready = await state.readReady();
          },
        ]),
      ),
    };
    return {
      steps,
      checks: {
        "a live unfinished writer keeps its slot": () => !invalidAcquisition,
        "an older writer never replaces the complete pair": () =>
          ready?.json === expected?.json && ready?.csv === expected?.csv,
      },
      fingerprint: () => JSON.stringify([time, active, deadline, latest, [...written], ready]),
    };
  };
  expect(await explore(make, 5)).toMatchObject({ ok: true });
});

it("recovers a completed publication when R2 stores the PUT but its response is lost", async () => {
  const key = `test-export-state/${crypto.randomUUID()}`;
  const state = exportState(
    {
      get: (name) => env.FILES.get(name),
      async put(name, value, options) {
        expect(await env.FILES.put(name, value, options)).not.toBeNull();
        throw new Error("Synthetic lost PUT response");
      },
    },
    key,
    (value) => value as { json: string; csv: string },
  );
  const result = await state.acquire(60_000, () => new Date());
  expect(result.status).toBe("acquired");
  if (result.status !== "acquired") return;
  const pair = { json: "stored JSON", csv: "stored CSV" };
  expect(await result.publish(pair)).toEqual({ status: "published", result: pair });
  expect(await state.readReady()).toEqual(pair);
});

it("keeps a progressing writer through its original expiry and publishes with the renewed ETag", async () => {
  const key = `test-export-state/${crypto.randomUUID()}`;
  type Pair = { json: string; csv: string };
  const state = exportState(env.FILES, key, (value) => value as Pair);
  let time = 0;
  const now = () => new Date(time);
  const original = await state.acquire(10, now);
  expect(original.status).toBe("acquired");
  if (original.status !== "acquired") return;

  time = 6;
  expect(await original.renew()).toBe(true);
  time = 11;
  expect(await state.acquire(10, now)).toEqual({ status: "busy" });
  const pair = { json: "complete JSON", csv: "complete CSV" };
  expect(await original.publish(pair)).toEqual({ status: "published", result: pair });
  expect(await state.readReady()).toEqual(pair);
});

it("cannot renew a lease after another writer takes over", async () => {
  const key = `test-export-state/${crypto.randomUUID()}`;
  type Pair = { json: string; csv: string };
  const state = exportState(env.FILES, key, (value) => value as Pair);
  let time = 0;
  const now = () => new Date(time);
  const old = await state.acquire(10, now);
  time = 10;
  const next = await state.acquire(10, now);
  expect(old.status).toBe("acquired");
  expect(next.status).toBe("acquired");
  if (old.status !== "acquired" || next.status !== "acquired") return;
  expect(await old.renew()).toBe(false);
  await expect(old.publish({ json: "old JSON", csv: "old CSV" })).resolves.toMatchObject({
    status: "superseded",
  });
  const pair = { json: "new JSON", csv: "new CSV" };
  expect(await next.publish(pair)).toEqual({ status: "published", result: pair });
});

it("continues after R2 stores the renewal but its response is lost", async () => {
  const key = `test-export-state/${crypto.randomUUID()}`;
  type Pair = { json: string; csv: string };
  let puts = 0;
  const state = exportState(
    {
      get: (name) => env.FILES.get(name),
      async put(name, value, options) {
        const object = await env.FILES.put(name, value, options);
        if (++puts === 2) throw new Error("Synthetic lost renewal response");
        return object;
      },
    },
    key,
    (value) => value as Pair,
  );
  let time = 0;
  const now = () => new Date(time);
  const writer = await state.acquire(10, now);
  expect(writer.status).toBe("acquired");
  if (writer.status !== "acquired") return;

  time = 6;
  expect(await writer.renew()).toBe(true);
  time = 11;
  expect(await state.acquire(10, now)).toEqual({ status: "busy" });
  const pair = { json: "complete JSON", csv: "complete CSV" };
  expect(await writer.publish(pair)).toEqual({ status: "published", result: pair });
});
