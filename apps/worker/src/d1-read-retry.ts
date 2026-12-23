// The daily export locks D1 for several seconds, and Cloudflare refuses each query meanwhile with
// one of these messages.
const lockMessage = /long-running export|internal error/i;
const readOnly =
  /^\s*(?:select\b|pragma\s+table_info\b|with\b(?!.*\b(?:insert|update|delete|replace)\b))/is;
const retryEveryMs = 500;
// Callers such as the plugin update API give up after ten seconds.
const retryForMs = 8_000;

async function retryRead<T>(read: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + retryForMs;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      const locked = error instanceof Error && lockMessage.test(error.message);
      if (!locked || Date.now() + retryEveryMs > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryEveryMs));
    }
  }
}

const wrappers = new WeakMap<D1Database, D1Database>();

/**
 * Repeats reads refused during an export. "internal error" does not say whether a write ran, so
 * writes and batches that contain one fail as before. One binding always gives the same wrapper,
 * because callers remember by it which migrations the database has.
 */
export function withReadRetry(db: D1Database): D1Database {
  const wrapper = wrappers.get(db) ?? retryingReads(db);
  wrappers.set(db, wrapper);
  return wrapper;
}

function retryingReads(db: D1Database): D1Database {
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const retrying = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = new Proxy(statement, {
      get(target, name) {
        const value = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        if (name === "bind") return (...values: unknown[]) => retrying(target.bind(...values));
        return (...args: unknown[]) => retryRead(async () => Reflect.apply(value, target, args));
      },
    });
    originals.set(wrapped, statement);
    return wrapped;
  };
  return new Proxy(db, {
    get(target, name) {
      if (name === "prepare") {
        return (query: string) => {
          const statement = target.prepare(query);
          return readOnly.test(query) ? retrying(statement) : statement;
        };
      }
      if (name === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const run = () =>
            target.batch(statements.map((statement) => originals.get(statement) ?? statement));
          return statements.every((statement) => originals.has(statement)) ? retryRead(run) : run();
        };
      }
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
