import { z } from "zod";
import { open, seal } from "../crypto/secretbox";
import { fromBase64Url, toBase64Url } from "../encoding";

const context = "ownkey:download:edd:v1";
const claims = z.tuple([
  z.string().regex(/^ast_[0-9a-z]{1,40}$/),
  z.string().regex(/^lic_[0-9a-z]{1,40}$/),
  z.string().regex(/^act_[0-9a-z]{1,40}$/),
]);

export interface EddDownloadGrant {
  assetId: string;
  licenseId: string;
  activationId: string;
}

export function sealEddDownloadGrant(key: string, grant: EddDownloadGrant): Promise<string> {
  const ids = claims.parse([grant.assetId, grant.licenseId, grant.activationId]);
  return seal(key, JSON.stringify(ids), context);
}

export async function openEddDownloadGrant(
  key: string,
  token: string,
): Promise<EddDownloadGrant | null> {
  if (token.length > 256) return null;
  const [version, iv, ciphertext, extra] = token.split(".");
  if (version !== "v1" || iv?.length !== 16 || !ciphertext || extra !== undefined) return null;
  const sealed = fromBase64Url(ciphertext);
  if (!sealed || sealed.length <= 16 || toBase64Url(sealed) !== ciphertext) return null;
  try {
    const result = claims.safeParse(JSON.parse(await open(key, token, context)));
    if (!result.success) return null;
    const [assetId, licenseId, activationId] = result.data;
    return { assetId, licenseId, activationId };
  } catch {
    return null;
  }
}
