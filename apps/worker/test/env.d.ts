declare namespace Cloudflare {
  interface Env {
    EMAIL: SendEmail;
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    TEST_MIGRATION_DB: D1Database;
  }
}

declare module "*?raw" {
  const content: string;
  export default content;
}

interface ImportMeta {
  glob<T>(pattern: string, options: { eager: true; import: "default" }): Record<string, T>;
}
