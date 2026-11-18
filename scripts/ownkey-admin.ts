import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { parseArgs } from "node:util";

const crockford = "0123456789abcdefghjkmnpqrstvwxyz";

function random(length: number): string {
  return [...randomBytes(length)].map((b) => crockford[b & 31]).join("");
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    env: { type: "string" },
    email: { type: "string" },
    seller: { type: "string", default: "nK" },
    name: { type: "string" },
  },
});

if (positionals[0] !== "bootstrap" || positionals.length !== 1) {
  fail(
    "usage: pnpm ownkey-admin bootstrap --env staging|production --email <email> [--seller <name>] [--name <name>]",
  );
}
const env = values.env;
if (env !== "staging" && env !== "production") fail("--env must be staging or production");
const email = (values.email ?? "").trim().toLowerCase();
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
  fail("--email must be an email");
const seller = values.seller.trim();
if (seller.length === 0 || seller.length > 120) fail("--seller must be 1 to 120 characters");
const name = values.name?.trim() || null;

const key = `ok_${env === "production" ? "live" : "test"}_${random(32)}`;
const hash = createHash("sha256").update(key).digest("hex");
const now = new Date().toISOString();
const ids = {
  seller: `sel_${random(20)}`,
  user: `usr_${random(20)}`,
  member: `sus_${random(20)}`,
  key: `apk_${random(20)}`,
};
const owner = `SELECT su.seller_id FROM seller_users su JOIN users u ON u.id = su.user_id WHERE u.email = ${quote(email)} AND su.role = 'owner'`;

const sql = `
INSERT INTO users (id, email, name, created_at, updated_at) VALUES (${quote(ids.user)}, ${quote(email)}, ${name === null ? "NULL" : quote(name)}, ${quote(now)}, ${quote(now)}) ON CONFLICT (email) DO NOTHING;
INSERT INTO sellers (id, name, created_at, updated_at) SELECT ${quote(ids.seller)}, ${quote(seller)}, ${quote(now)}, ${quote(now)} WHERE NOT EXISTS (${owner});
INSERT INTO seller_users (id, seller_id, user_id, role, created_at, updated_at) SELECT ${quote(ids.member)}, ${quote(ids.seller)}, u.id, 'owner', ${quote(now)}, ${quote(now)} FROM users u WHERE u.email = ${quote(email)} AND EXISTS (SELECT 1 FROM sellers WHERE id = ${quote(ids.seller)}) AND NOT EXISTS (${owner});
INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope, created_at, updated_at) SELECT ${quote(ids.key)}, (${owner} LIMIT 1), ${quote(`bootstrap ${now.slice(0, 10)}`)}, ${quote(key.slice(0, 12))}, ${quote(hash)}, 'admin', ${quote(now)}, ${quote(now)} WHERE EXISTS (${owner});
SELECT s.id AS seller_id, s.name AS seller, k.prefix FROM api_keys k JOIN sellers s ON s.id = k.seller_id WHERE k.id = ${quote(ids.key)};
`;

const out = execFileSync(
  "pnpm",
  [
    ...["--filter", "@ownkey/worker", "exec", "wrangler", "d1", "execute", `ownkey-${env}`],
    ...["--remote", "--env", env, "--json", "--command", sql],
  ],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const results = JSON.parse(out) as {
  results: { seller_id: string; seller: string; prefix: string }[];
}[];
const row = results.flatMap((r) => r.results).find((r) => r.prefix === key.slice(0, 12));
if (!row) fail("the key was not written; nothing to print");
process.stdout.write(
  `seller ${row.seller} (${row.seller_id}), owner ${email}\nadmin key, shown once:\n${key}\n`,
);
