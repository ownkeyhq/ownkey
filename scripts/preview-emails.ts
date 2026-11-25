import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  licenseExpired,
  licenseIssued,
  loginLink,
  purchaseReady,
  renewReminder,
  subscriptionCanceled,
} from "../packages/core/src/emails/templates.ts";

const output = process.argv[2];
if (!output) throw new Error("Usage: pnpm exec tsx scripts/preview-emails.ts <output-directory>");

const brands = [
  { slug: "ghost-kit", brandName: "Ghost Kit", productName: "Ghost Kit Pro", primary: "#2e1645" },
  {
    slug: "lazy-blocks",
    brandName: "Lazy Blocks",
    productName: "Lazy Blocks Pro",
    primary: "#ef442d",
  },
  {
    slug: "visual-portfolio",
    brandName: "Visual Portfolio",
    productName: "Visual Portfolio Pro",
    primary: "#2540cc",
  },
  {
    slug: "priority-vision",
    brandName: "Priority Vision",
    productName: "Aspect",
    primary: "#000000",
  },
];
const recipient = "buyer@example.test";
await mkdir(output, { recursive: true });
for (const { slug, brandName, productName, primary } of brands) {
  const domain = `${slug}.example.test`;
  const accountUrl = `https://${domain}/account/`;
  const identity = {
    brandName,
    primary,
    accountUrl,
    recipient,
    replyTo: slug === "priority-vision" ? null : `support@${domain}`,
  };
  const license = {
    ...identity,
    productName,
    key: "DEMO-00000000-0000-0000-0000-000000000000",
    installInstructions:
      slug === "priority-vision"
        ? null
        : "In WordPress, open Plugins → Add New → Upload Plugin. Choose the ZIP and press Install Now.",
    activateInstructions:
      slug === "priority-vision" ? null : "Open the plugin settings and paste your license key.",
  };
  const renewal = {
    ...identity,
    productName,
    planName: "Personal",
    keySuffix: "ABCD",
    optOutUrl: "https://api.example.test/app/reminders/stop?signature=demo",
    licenseUrl: `${accountUrl}?license=lic_demo`,
    updatesExpire: slug !== "priority-vision",
    supportUntil: "2027-04-04T12:00:00Z",
    paidUntil: "2027-04-04T12:00:00Z",
    interval: "year" as const,
    intervalCount: 1,
    price: { amount: 3900, currency: "USD" },
  };
  const samples = {
    "purchase-ready": purchaseReady({
      ...license,
      url: `https://${domain}/purchase/#ownkey_purchase=demo`,
      bundle: false,
      timedDownload: true,
    }),
    "license-issued": licenseIssued(license),
    ...Object.fromEntries(
      ([30, 7, 1] as const).map((days) => [
        `renew-reminder-${days}`,
        renewReminder({
          ...renewal,
          days,
          closing: { provider: "Lemon Squeezy", date: "2027-03-31" },
          canceled: false,
          sites: 2,
          limit: 3,
        }),
      ]),
    ),
    "license-expired": licenseExpired(renewal),
    "license-expired-30": licenseExpired(renewal, true),
    "subscription-canceled": subscriptionCanceled(renewal),
    "buyer-login": loginLink({
      ...identity,
      link: `${accountUrl}#ownkey_code=demo`,
      kind: "buyer",
    }),
  };
  for (const [template, mail] of Object.entries(samples)) {
    await writeFile(join(output, `${slug}-${template}.html`), mail.html);
  }
}

const ownkey = { brandName: "Ownkey", accountUrl: "https://ownkey.example.test/", recipient };
await writeFile(
  join(output, "ownkey-seller-login.html"),
  loginLink({ ...ownkey, link: `${ownkey.accountUrl}#ownkey_code=demo`, kind: "seller" }).html,
);
await writeFile(
  join(output, "ownkey-seller-signup.html"),
  loginLink({
    ...ownkey,
    link: `${ownkey.accountUrl}signup/confirm#ownkey_code=demo`,
    kind: "signup",
  }).html,
);
