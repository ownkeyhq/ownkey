import { z } from "zod";

const storedState = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending"), attemptId: z.uuidv4(), expiresAt: z.iso.datetime() }),
  z.object({ state: z.literal("ready"), attemptId: z.uuidv4(), result: z.unknown() }),
]);

type Occupied<T> = { status: "busy" } | { status: "ready"; result: T };
type Publication<T> =
  | { status: "published"; result: T }
  | { status: "superseded"; current: Occupied<T> }
  | { status: "unconfirmed"; error: unknown };
type Lease<T> = {
  status: "acquired";
  attemptId: string;
  publish(result: T): Promise<Publication<T>>;
};
type SlotBucket = {
  get(key: string): Promise<R2ObjectBody | null>;
  put(
    key: string,
    value: string,
    options: R2PutOptions & { onlyIf: R2Conditional },
  ): Promise<R2Object | null>;
};

export function exportState<T extends object>(
  bucket: SlotBucket,
  slotKey: string,
  parseReady: (value: unknown, attemptId: string) => T,
) {
  async function read() {
    const object = await bucket.get(slotKey);
    if (!object) return null;
    const state = storedState.parse(await object.json());
    return {
      etag: object.etag,
      state:
        state.state === "ready"
          ? { ...state, result: parseReady(state.result, state.attemptId) }
          : state,
    };
  }

  function put(value: object, onlyIf: R2Conditional) {
    return bucket.put(slotKey, JSON.stringify(value), {
      onlyIf,
      httpMetadata: { contentType: "application/json" },
    });
  }

  function acquired(attemptId: string, etag: string): Lease<T> {
    return {
      status: "acquired",
      attemptId,
      async publish(result) {
        let failure: unknown;
        try {
          if (await put({ state: "ready", attemptId, result }, { etagMatches: etag })) {
            return { status: "published", result };
          }
        } catch (error) {
          failure = error;
        }

        try {
          const observed = (await read())?.state;
          if (observed && observed.attemptId !== attemptId) {
            const current =
              observed.state === "ready"
                ? { status: "ready" as const, result: observed.result }
                : { status: "busy" as const };
            return { status: "superseded", current };
          }
          if (observed?.state === "ready") {
            return { status: "published", result: observed.result };
          }
        } catch (error) {
          return {
            status: "unconfirmed",
            error: failure
              ? new AggregateError([failure, error], "Export publication is unconfirmed")
              : error,
          };
        }
        // A read can precede an in-flight R2 PUT whose response was lost.
        return {
          status: "unconfirmed",
          error: failure ?? new Error("Export publication is unconfirmed"),
        };
      },
    };
  }

  return {
    async readReady(): Promise<T | null> {
      const state = (await read())?.state;
      return state?.state === "ready" ? state.result : null;
    },

    async acquire(leaseMs: number, now: () => Date): Promise<Lease<T> | Occupied<T>> {
      if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
        throw new RangeError("An export lease requires a positive duration in milliseconds");
      }
      const current = await read();
      if (current?.state.state === "ready")
        return { status: "ready", result: current.state.result };
      const time = now().getTime();
      if (current && Date.parse(current.state.expiresAt) > time) return { status: "busy" };

      const attemptId = crypto.randomUUID();
      const expiresAt = new Date(time + leaseMs).toISOString();
      let failure: { error: unknown } | undefined;
      try {
        const lease = await put(
          { state: "pending", attemptId, expiresAt },
          current ? { etagMatches: current.etag } : { etagDoesNotMatch: "*" },
        );
        if (lease) return acquired(attemptId, lease.etag);
      } catch (error) {
        failure = { error };
      }

      const observed = await read();
      if (observed?.state.state === "ready")
        return { status: "ready", result: observed.state.result };
      if (observed?.state.attemptId === attemptId) return acquired(attemptId, observed.etag);
      if (failure) throw failure.error;
      return { status: "busy" };
    },
  };
}
