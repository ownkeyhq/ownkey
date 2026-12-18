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
    owner: { type: "string" },
    role: { type: "string" },
  },
});

const command = positionals[0];
if ((command !== "bootstrap" && command !== "member") || positionals.length !== 1) {
  fail(
    [
      "usage: pnpm ownkey-admin bootstrap --env staging|production --email <email> [--seller <name>] [--name <name>]",
      "       pnpm ownkey-admin member --env staging|production --owner <owner email> --email <email> --role admin|support [--name <name>]",
    ].join("\n"),
  );
}
const env = values.env;
if (env !== "staging" && env !== "production") fail("--env must be staging or production");

function emailOption(option: string, value: string | undefined): string {
  const email = (value ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)
    fail(`--${option} must be an email`);
  return email;
}

function d1<Row>(sql: string): Row[] {
  const out = execFileSync(
    "pnpm",
    [
      ...["--filter", "@ownkey/worker", "exec", "wrangler", "d1", "execute", `ownkey-${env}`],
      ...["--remote", "--env", env, "--json", "--command", sql],
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  return (JSON.parse(out) as { results: Row[] }[]).flatMap((r) => r.results);
}

const email = emailOption("email", values.email);
const name = values.name?.trim() || null;
const now = new Date().toISOString();
const userName = name === null ? "NULL" : quote(name);

if (command === "member") {
  const ownerEmail = emailOption("owner", values.owner);
  const role = values.role;
  if (role !== "admin" && role !== "support") fail("--role must be admin or support");
  const sellers = d1<{ seller_id: string; seller: string }>(
    `SELECT s.id AS seller_id, s.name AS seller FROM seller_users su JOIN users u ON u.id = su.user_id JOIN sellers s ON s.id = su.seller_id WHERE u.email = ${quote(ownerEmail)} AND su.role = 'owner';`,
  );
  const target = sellers[0];
  if (!target || sellers.length > 1)
    fail(`${ownerEmail} must own exactly one seller; it owns ${sellers.length}`);
  const sellerId = quote(target.seller_id);
  const memberId = `sus_${random(20)}`;
  const member = `SELECT 1 FROM seller_users su JOIN users u ON u.id = su.user_id WHERE su.seller_id = ${sellerId} AND u.email = ${quote(email)}`;
  const rows = d1<{ id: string; role: string }>(`
INSERT INTO users (id, email, name, created_at, updated_at) VALUES (${quote(`usr_${random(20)}`)}, ${quote(email)}, ${userName}, ${quote(now)}, ${quote(now)}) ON CONFLICT (email) DO NOTHING;
INSERT INTO seller_users (id, seller_id, user_id, role, created_at, updated_at) SELECT ${quote(memberId)}, ${sellerId}, u.id, ${quote(role)}, ${quote(now)}, ${quote(now)} FROM users u WHERE u.email = ${quote(email)} AND NOT EXISTS (${member});
SELECT su.id, su.role FROM seller_users su JOIN users u ON u.id = su.user_id WHERE su.seller_id = ${sellerId} AND u.email = ${quote(email)};
`);
  const current = rows.at(-1);
  if (!current) fail("the member was not written");
  process.stdout.write(
    current.id === memberId
      ? `seller ${target.seller} (${target.seller_id}), ${role} ${email}\n`
      : `${email} is already the ${current.role} of seller ${target.seller_id}; nothing changed\n`,
  );
  process.exit(0);
}

const seller = values.seller.trim();
if (seller.length === 0 || seller.length > 120) fail("--seller must be 1 to 120 characters");

const key = `ok_${env === "production" ? "live" : "test"}_${random(32)}`;
const hash = createHash("sha256").update(key).digest("hex");
const ids = {
  seller: `sel_${random(20)}`,
  user: `usr_${random(20)}`,
  member: `sus_${random(20)}`,
  key: `apk_${random(20)}`,
};
const owner = `SELECT su.seller_id FROM seller_users su JOIN users u ON u.id = su.user_id WHERE u.email = ${quote(email)} AND su.role = 'owner'`;

const sql = `
INSERT INTO users (id, email, name, created_at, updated_at) VALUES (${quote(ids.user)}, ${quote(email)}, ${userName}, ${quote(now)}, ${quote(now)}) ON CONFLICT (email) DO NOTHING;
INSERT INTO sellers (id, name, created_at, updated_at) SELECT ${quote(ids.seller)}, ${quote(seller)}, ${quote(now)}, ${quote(now)} WHERE NOT EXISTS (${owner});
INSERT INTO seller_users (id, seller_id, user_id, role, created_at, updated_at) SELECT ${quote(ids.member)}, ${quote(ids.seller)}, u.id, 'owner', ${quote(now)}, ${quote(now)} FROM users u WHERE u.email = ${quote(email)} AND EXISTS (SELECT 1 FROM sellers WHERE id = ${quote(ids.seller)}) AND NOT EXISTS (${owner});
INSERT INTO api_keys (id, seller_id, name, prefix, hash, scope, created_at, updated_at) SELECT ${quote(ids.key)}, (${owner} LIMIT 1), ${quote(`bootstrap ${now.slice(0, 10)}`)}, ${quote(key.slice(0, 12))}, ${quote(hash)}, 'admin', ${quote(now)}, ${quote(now)} WHERE EXISTS (${owner});
SELECT s.id AS seller_id, s.name AS seller, k.prefix FROM api_keys k JOIN sellers s ON s.id = k.seller_id WHERE k.id = ${quote(ids.key)};
`;

const row = d1<{ seller_id: string; seller: string; prefix: string }>(sql).find(
  (r) => r.prefix === key.slice(0, 12),
);
if (!row) fail("the key was not written; nothing to print");
process.stdout.write(
  `seller ${row.seller} (${row.seller_id}), owner ${email}\nadmin key, shown once:\n${key}\n`,
);
