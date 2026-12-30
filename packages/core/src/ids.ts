const crockford = "0123456789abcdefghjkmnpqrstvwxyz";

const idPrefixes = [
  "sel",
  "usr",
  "sus",
  "sgn",
  "brd",
  "con",
  "prd",
  "pln",
  "pgr",
  "ppr",
  "cus",
  "cac",
  "lic",
  "per",
  "pay",
  "ref",
  "sub",
  "chk",
  "mtq",
  "act",
  "lai",
  "rel",
  "ast",
  "evt",
  "eml",
  "emd",
  "apk",
  "ses",
  "whe",
  "whd",
  "acm",
  "aor",
  "usd",
  "usl",
  "shb",
  "sip",
  "imp",
  "xrf",
  "lrr",
  "lrm",
  "lre",
  "ntf",
  "psb",
  "moi",
  "dpl",
  "dch",
  "dss",
  "nua",
  "seu",
] as const;

export type IdPrefix = (typeof idPrefixes)[number];

export function newId(prefix: IdPrefix): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let out = "";
  for (const byte of bytes) out += crockford[byte & 31];
  return `${prefix}_${out}`;
}
