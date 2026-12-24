// Rewrites a D1 export so that an empty D1 database can import it.
// Usage: node scripts/prepare-d1-restore.mjs <export.sql> <import.sql>
//
// D1 cannot import its own export: rows come before the tables they refer to. A large import runs
// as several transactions, so deferred foreign keys do not help, and each statement written here
// has to be valid on its own.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const maxStatementBytes = 100_000;

const [source, target] = process.argv.slice(2);
if (!source || !target) throw new Error("Usage: prepare-d1-restore.mjs <export.sql> <import.sql>");

// D1 exports a NUL inside text as is, and SQL ends at a NUL.
const nul = `nul-${randomUUID()}`;
const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
const dump = readFileSync(source, "utf8");
// SQLite runs a last statement without its semicolon, so a cut one could pass for a shorter one.
if (!dump.trimEnd().endsWith(";")) throw new Error("The backup stops inside a statement.");
db.exec(dump.replaceAll("\0", nul));

const file = openSync(target, "w", 0o600);
const write = (sql) => {
  if (Buffer.byteLength(sql) > maxStatementBytes) throw new Error("A row is too long for D1.");
  writeSync(file, `${sql};\n`);
};
const name = (value) => `"${value.replaceAll('"', '""')}"`;
const literal = (value) => {
  if (value === null) return "NULL";
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  if (typeof value !== "string") return String(value);
  const text = value.replaceAll(nul, "\0");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters to encode.
  return /[\0-\x1f]/.test(text)
    ? `CAST(X'${Buffer.from(text).toString("hex")}' AS TEXT)`
    : `'${text.replaceAll("'", "''")}'`;
};
const own = "name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'";

const tables = db
  .prepare(`SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND ${own} ORDER BY rowid`)
  .all()
  .map((table) => ({
    ...table,
    columns: db.prepare("SELECT * FROM pragma_table_info(?)").all(table.name),
    parents: db.prepare('SELECT "table", "from" FROM pragma_foreign_key_list(?)').all(table.name),
  }));
for (const { sql } of tables) write(sql);

function writeRows(table, held) {
  const updates = [];
  const rows = db.prepare(`SELECT * FROM ${name(table.name)}`);
  rows.setReadBigInts(true);
  for (const row of rows.iterate()) {
    const update = (column, value) =>
      `UPDATE ${name(table.name)} SET ${name(column)} = ${value} WHERE ${table.columns
        .filter(({ pk }) => pk)
        .map((key) => `${name(key.name)} = ${literal(row[key.name])}`)
        .join(" AND ")}`;
    const insert = (values) =>
      `INSERT INTO ${name(table.name)} (${Object.keys(values).map(name).join(",")}) VALUES (${Object.values(values).map(literal).join(",")})`;

    const values = { ...row };
    for (const column of held) {
      values[column] = null;
      if (row[column] !== null) updates.push(update(column, literal(row[column])));
    }
    const long =
      Buffer.byteLength(insert(values)) > maxStatementBytes
        ? Object.keys(values).filter((column) => values[column]?.length > 1_000)
        : [];
    for (const column of long) values[column] = "";
    write(insert(values));
    for (const column of long) {
      const text = row[column].replaceAll(nul, "\0");
      for (const piece of text.match(/[\s\S]{1,10000}/gu))
        write(update(column, `${name(column)} || ${literal(piece)}`));
    }
  }
  return updates;
}

// Parents come first. Where tables refer to each other, an optional column is filled in at the end.
const pending = new Set(tables);
const updates = [];
while (pending.size > 0) {
  const waiting = new Set(Array.from(pending, (table) => table.name));
  const [next] = Array.from(pending, (table) => ({
    table,
    held: table.parents.filter((parent) => waiting.has(parent.table)).map(({ from }) => from),
  }))
    .filter(({ table, held }) =>
      table.columns.every((column) => !column.notnull || !held.includes(column.name)),
    )
    .sort((a, b) => a.held.length - b.held.length);
  if (!next) throw new Error(`Required references form a loop: ${[...waiting].join(", ")}`);
  updates.push(...writeRows(next.table, next.held));
  pending.delete(next.table);
}
for (const update of updates) write(update);

write("DELETE FROM sqlite_sequence");
for (const row of db.prepare("SELECT name, seq FROM sqlite_sequence").all())
  write(`INSERT INTO sqlite_sequence (name, seq) VALUES (${literal(row.name)}, ${row.seq})`);
for (const { sql } of db
  .prepare(`SELECT sql FROM sqlite_schema WHERE type <> 'table' AND ${own} ORDER BY rowid`)
  .all())
  write(sql);
closeSync(file);

const { objects } = db.prepare(`SELECT count(*) AS objects FROM sqlite_schema WHERE ${own}`).get();
process.stdout.write(`The restored database must have ${objects} objects.\n`);
