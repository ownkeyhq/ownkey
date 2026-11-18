const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function newLicenseKey(prefix: string | null, random = crypto.getRandomValues.bind(crypto)) {
  const bytes = random(new Uint8Array(10));
  let bits = 0;
  let value = 0;
  let body = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      body += crockford[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  const groups = body.match(/.{4}/g) as string[];
  return [...(prefix ? [prefix] : []), ...groups].join("-");
}
