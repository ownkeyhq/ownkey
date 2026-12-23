import worker from "../../../apps/worker/src/index";

export { D1BackupWorkflow } from "../../../apps/worker/src/index";

// A local D1 call takes no network time, so a request that makes six of them in a row looks as
// fast as one that makes a single call. This adds the round trip a deployed Worker pays per call.
function withRoundTrip(db: D1Database, ms: number): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const trip = async <T>(call: () => Promise<T>) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return call();
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        if (name === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        return (...args: unknown[]) => trip(() => Reflect.apply(value, target, args));
      },
    });
    originals.set(wrapped, statement);
    return wrapped;
  };
  return new Proxy(db, {
    get(target, name) {
      if (name === "prepare") return (query: string) => wrap(target.prepare(query));
      if (name === "batch") {
        return (statements: D1PreparedStatement[]) =>
          trip(() =>
            target.batch(statements.map((statement) => originals.get(statement) ?? statement)),
          );
      }
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

type BenchEnv = Parameters<typeof worker.fetch>[1] & { BENCH_D1_MS: string };

// A deployed Worker sees the same binding on every request.
let db: D1Database | undefined;

export default {
  ...worker,
  fetch: (request: Request, env: BenchEnv, ctx: ExecutionContext) => {
    db ??= withRoundTrip(env.DB, Number(env.BENCH_D1_MS));
    return worker.fetch(request, { ...env, DB: db }, ctx);
  },
};
