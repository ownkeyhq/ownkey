import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { type Statement, statement } from "../licenses/ledger";

const iso3166Alpha2 = new Set(
  `AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
   BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
   CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ
   DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR
   GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
   HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP
   KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY
   MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
   NA NC NE NF NG NI NL NO NP NR NU NZ OM
   PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
   SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ
   TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ
   VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/),
);

export const countryCode = z
  .unknown()
  .optional()
  .transform((value) => {
    if (typeof value !== "string") return undefined;
    const code = value.trim();
    if (!/^[A-Za-z]{2}$/.test(code)) return undefined;
    const upper = code.toUpperCase();
    return iso3166Alpha2.has(upper) ? upper : undefined;
  });

type Scope = { d1: D1Database; sellerId: string; now: string };

export function linkedCustomerId(
  { sellerId, connectionId }: Scope & { connectionId: string },
  externalId: string,
): SQL {
  return sql`(SELECT customer_id FROM customer_accounts WHERE seller_id = ${sellerId}
    AND connection_id = ${connectionId} AND external_customer_id = ${externalId})`;
}

export function fillCustomerCountry(
  { d1, sellerId, now }: Scope,
  customerId: SQL,
  country: string | undefined,
  onlyIf: SQL = sql`1`,
): Statement[] {
  if (country === undefined) return [];
  return [
    statement(
      d1,
      sql`UPDATE customers SET country = ${country}, updated_at = ${now}
        WHERE seller_id = ${sellerId} AND id = ${customerId} AND ${onlyIf}
          AND nullif(trim(country, char(9, 10, 11, 12, 13, 32)), '') IS NULL`,
    ),
  ];
}
