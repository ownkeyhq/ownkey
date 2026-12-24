import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

const script = join(import.meta.dirname, "prepare-d1-restore.mjs");
const history =
  "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);\nINSERT INTO d1_migrations VALUES (1, '0000');\nDELETE FROM sqlite_sequence;\nINSERT INTO sqlite_sequence VALUES ('d1_migrations', 7);\n";

function prepare(t, dump) {
  const dir = mkdtempSync(join(tmpdir(), "d1-restore-"));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, "export.sql"), dump);
  execFileSync(process.execPath, [script, join(dir, "export.sql"), join(dir, "import.sql")], {
    stdio: "pipe",
  });
  return readFileSync(join(dir, "import.sql"), "utf8");
}

test("each statement of a prepared backup is valid on its own and keeps every value", (t) => {
  const long = "é🎉;\n'".repeat(30_000);
  const restored = new DatabaseSync(":memory:");
  const prepared = prepare(
    t,
    `PRAGMA defer_foreign_keys=TRUE;
${history}CREATE TABLE brands (id TEXT PRIMARY KEY, connection TEXT REFERENCES connections(id));
INSERT INTO brands VALUES ('b1', 'c1'), ('b2', NULL);
CREATE TABLE connections (id TEXT PRIMARY KEY, brand TEXT NOT NULL REFERENCES brands(id));
INSERT INTO connections VALUES ('c1', 'b2');
CREATE TABLE subscriptions (id TEXT PRIMARY KEY, next TEXT REFERENCES subscriptions(id), body TEXT, size INTEGER);
INSERT INTO subscriptions VALUES ('s1', 's2', 'a;\nCREATE TABLE x (y);\n', 9007199254740993);
INSERT INTO subscriptions VALUES ('s2', NULL, 'before\0after', 1);
INSERT INTO subscriptions VALUES ('s3', NULL, '${long.replaceAll("'", "''")}', 1);
CREATE INDEX subscriptions_size ON subscriptions (size);
CREATE TRIGGER no_updates BEFORE UPDATE ON subscriptions BEGIN
  SELECT RAISE(ABORT, 'refused');
END;`,
  );
  restored.exec(prepared);

  for (const line of prepared.split("\n")) assert.ok(Buffer.byteLength(line) <= 100_001);
  const all = (sql) => {
    const query = restored.prepare(sql);
    query.setReadBigInts(true);
    return query.all().map((row) => Object.values(row));
  };
  assert.deepEqual(all("SELECT * FROM brands"), [
    ["b1", "c1"],
    ["b2", null],
  ]);
  assert.deepEqual(all("SELECT id, next, hex(body), size FROM subscriptions"), [
    ["s1", "s2", hex("a;\nCREATE TABLE x (y);\n"), 9007199254740993n],
    ["s2", null, hex("before\0after"), 1n],
    ["s3", null, hex(long), 1n],
  ]);
  assert.deepEqual(all("SELECT name, seq FROM sqlite_sequence"), [["d1_migrations", 7n]]);
  assert.deepEqual(
    all("SELECT name FROM sqlite_schema WHERE type IN ('index', 'trigger') AND sql > ''"),
    [["subscriptions_size"], ["no_updates"]],
  );
});

const hex = (text) => Buffer.from(text).toString("hex").toUpperCase();

test("a backup of the current schema can be prepared", (t) => {
  const migrations = join(import.meta.dirname, "../apps/worker/migrations");
  const current = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations)
    .filter((entry) => entry.endsWith(".sql"))
    .sort())
    current.exec(readFileSync(join(migrations, file), "utf8"));
  const schema = current
    .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid")
    .all()
    .map(({ sql }) => `${sql};\n`);
  new DatabaseSync(":memory:").exec(prepare(t, history + schema.join("")));
});

test("a backup that stops inside a statement is refused", (t) => {
  assert.throws(() =>
    prepare(t, `${history}CREATE TABLE a (id TEXT);\nINSERT INTO a VALUES ('cut`),
  );
  const index =
    "CREATE TABLE a (id TEXT, gone TEXT);\nCREATE UNIQUE INDEX a_id ON a (id) WHERE gone";
  assert.throws(() => prepare(t, history + index), /stops inside a statement/);
  prepare(t, `${history}${index} IS NULL;`);
});
