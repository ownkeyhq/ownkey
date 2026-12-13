import {
  type HostedBillingInterval,
  type HostedTierId,
  hostedTierPrice,
  hostedTiers,
  nextHostedTier,
} from "../billing/tiers";
import { usageLimitDeadline } from "../billing/usage-limits";
import { accentColors, contrastRatio } from "../color";
import { instructionText } from "../instruction-text";
import { escapeHtml, renderInstructions } from "../markdown";

export interface Rendered {
  subject: string;
  text: string;
  html: string;
}

interface EmailBrand {
  brandName: string;
  logoUrl?: string | null | undefined;
  primary?: string | null | undefined;
  replyTo?: string | null | undefined;
  recipient: string;
  accountUrl: string;
}

interface EmailBlock {
  text: string;
  html: string;
}

interface EmailLayout extends EmailBrand {
  subject: string;
  title: string;
  lead?: string;
  beforeAction?: EmailBlock;
  action?: { label: string; url: string };
  body: EmailBlock[];
  facts?: { label: string; value: string }[];
  reason?: string;
  optOutUrl?: string;
}

const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
const ink = "#0b0b0c";
const muted = "#6b6b73";
const footerInk = "#6f6f77";
const border = "#e6e6e9";
const plate = "#f4f4f5";
const frame = "#ffffff";
const darkPlate = "#0a0a0b";
const darkFrame = "#18181b";
const darkInk = "#f4f4f5";
const wrap = "word-wrap:break-word;overflow-wrap:anywhere";
const table = 'cellpadding="0" cellspacing="0" border="0"';

function link(url: string, label: string, color = muted): string {
  return `<a class="muted" href="${escapeHtml(url)}" style="color:${color};${wrap}">${escapeHtml(label)}</a>`;
}

function paragraph(text: string): EmailBlock {
  return { text, html: `<p style="margin:0">${escapeHtml(text)}</p>` };
}

function keyBlock(key: string): EmailBlock {
  return {
    text: `License key\n${key}`,
    html: `<p class="muted" style="margin:0 0 6px;font-size:13px;color:${muted}">License key</p>
<p class="key" style="margin:0;padding:14px 16px;background:#f7f7f8;border-radius:10px;font:400 14px/1.5 ${mono};${wrap}">${escapeHtml(key).replaceAll("-", "-<wbr>")}</p>`,
  };
}

function licenseBlocks({
  key,
  installInstructions,
  activateInstructions,
}: LicenseEmail): EmailBlock[] {
  const instructions = (
    [
      ["Install", installInstructions],
      ["Activate", key === null ? null : activateInstructions],
    ] as const
  ).flatMap(([label, markdown]) => {
    const html = renderInstructions(markdown, "email");
    return html === null
      ? []
      : [
          {
            text: `${label}\n${instructionText(markdown?.trim() ?? "")}`,
            html: `<div style="margin:20px 0 0"><h2 style="margin:0 0 6px;font-size:14px;line-height:1.5;font-weight:500">${label}</h2>${html}</div>`,
          },
        ];
  });
  return key === null ? instructions : [keyBlock(key), ...instructions];
}

function factsTable(facts: NonNullable<EmailLayout["facts"]>): EmailBlock {
  return {
    text: facts.map(({ label, value }) => `${label}: ${value}`).join("\n"),
    html: `<table width="100%" ${table} style="border-collapse:collapse">${facts
      .map(
        ({ label, value }) =>
          `<tr><th class="fact muted" scope="row" width="120" style="padding:10px 8px 10px 0;border-top:1px solid ${border};color:${muted};text-align:left;font-weight:400">${escapeHtml(label)}</th><td class="fact" style="padding:10px 0;border-top:1px solid ${border}">${escapeHtml(value)}</td></tr>`,
      )
      .join("")}</table>`,
  };
}

function emailButtonColors(primary: unknown) {
  const color = accentColors(primary);
  if (!color || color.text === frame) return color;
  const channels = [1, 3, 5].map((start) =>
    Number.parseInt(color.accent.slice(start, start + 2), 16),
  );
  for (const scale of [0.96, 0.92, 0.88]) {
    const accent = `#${channels
      .map((channel) =>
        Math.round(channel * scale)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;
    if (contrastRatio(accent, frame) >= 4.5) return { accent, text: frame };
  }
  return color;
}

function layout(input: EmailLayout): Rendered {
  const {
    brandName,
    logoUrl,
    recipient,
    accountUrl,
    replyTo,
    subject,
    title,
    lead,
    beforeAction,
    action,
    facts,
    reason,
    optOutUrl,
  } = input;
  const accent = accentColors(input.primary);
  const button = emailButtonColors(input.primary);
  const light =
    button && contrastRatio(button.accent, frame) >= 3 ? button : { accent: ink, text: frame };
  const dark =
    button && contrastRatio(button.accent, darkFrame) >= 3
      ? button
      : { accent: darkInk, text: ink };
  const logo =
    logoUrl && URL.canParse(logoUrl) && new URL(logoUrl).protocol === "https:" ? logoUrl : null;
  const brandLight = accent && contrastRatio(accent.accent, frame) >= 4.5 ? accent.accent : ink;
  const brandDark =
    accent && contrastRatio(accent.accent, darkFrame) >= 4.5 ? accent.accent : darkInk;
  const optOutLabel = "Stop reminders for this license";
  const footer: EmailBlock | undefined = reason
    ? {
        text: [
          ...(replyTo ? [`Questions? Reply to this email or write to ${replyTo}.`] : []),
          `Sent by ${brandName} to ${recipient} because ${reason}.`,
          accountUrl,
          ...(optOutUrl ? [optOutLabel, optOutUrl] : []),
        ].join("\n"),
        html: `<p style="margin:0 0 4px">You received this because ${escapeHtml(reason)}.</p>${replyTo ? `${link(`mailto:${replyTo}`, "Support", footerInk)} · ` : ""}${link(accountUrl, "Account", footerInk)}${optOutUrl ? ` · ${link(optOutUrl, optOutLabel, footerInk)}` : ""}`,
      }
    : undefined;
  const body = facts?.length ? [...input.body, factsTable(facts)] : input.body;
  return {
    subject,
    text: [
      brandName,
      lead ? `${title}\n${lead}` : title,
      ...(beforeAction ? [beforeAction.text] : []),
      ...(action ? [`${action.label}\n${action.url}`] : []),
      ...body.map((block) => block.text),
      ...(footer ? [footer.text] : []),
    ].join("\n\n"),
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><title>${escapeHtml(subject)}</title>
<style>
:root{color-scheme:light dark}
@media(max-width:520px){.card{padding:28px 22px!important}.heading{font-size:26px!important}.button{width:100%!important}.button-link{display:block!important;text-align:center}}
@media(prefers-color-scheme:dark){
  .plate{background-color:${darkPlate}!important}
  .brand{color:${brandDark}!important}
  .card{background-color:${darkFrame}!important;color:${darkInk}!important}
  .card,.fact{border-color:#343439!important}
  .muted{color:#9b9ba3!important}
  .email-footer,.email-footer a{color:#888890!important}
  .key{background-color:#1c1c1f!important}
  .button-cell{background-color:${dark.accent}!important}
  .button-link{color:${dark.text}!important}
}
</style></head>
<body class="plate" style="margin:0;background-color:${plate}">
<table class="plate" role="presentation" width="100%" ${table} bgcolor="${plate}"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" ${table} style="table-layout:fixed;max-width:560px;text-align:left;font-family:${font};${wrap}">
<tr><td class="card" bgcolor="${frame}" style="padding:40px;color:${ink};border:1px solid ${border};border-radius:24px;font:400 14px/1.5 ${font}">
<table role="presentation" ${table} style="margin:0 0 20px"><tr>${logo ? `<td style="padding-right:8px"><img src="${escapeHtml(logo)}" width="22" height="22" alt="" style="display:block;border-radius:6px;object-fit:contain"></td>` : ""}<td class="brand" style="font-size:14px;font-weight:500;color:${brandLight}">${escapeHtml(brandName)}</td></tr></table>
<h1 class="heading" style="margin:0 0 ${lead ? 8 : 20}px;font-size:30px;font-weight:400;line-height:1.2;letter-spacing:-0.02em">${escapeHtml(title)}</h1>
${lead ? `<p class="muted" style="margin:0 0 ${beforeAction ? 12 : 20}px;color:${muted}">${escapeHtml(lead)}</p>` : ""}
${beforeAction ? `<div style="margin:0 0 20px">${beforeAction.html}</div>` : ""}
${
  action
    ? `<table class="button" role="presentation" ${table} style="margin:0 0 24px;max-width:100%"><tr><td class="button-cell" bgcolor="${light.accent}" style="border-radius:999px">
<a class="button-link" href="${escapeHtml(action.url)}" style="display:inline-block;padding:13px 24px;max-width:100%;box-sizing:border-box;border-radius:999px;font:500 15px/18px ${font};color:${light.text};text-decoration:none;${wrap}">${escapeHtml(action.label)}</a>
</td></tr></table>`
    : ""
}
${body.map((block) => block.html).join("\n")}
</td></tr>
${footer ? `<tr><td class="email-footer" align="center" style="padding:16px 4px 0;text-align:center;font:400 12px/1.6 ${font};color:${footerInk}">${footer.html}</td></tr>` : ""}
</table></td></tr></table></body></html>`,
  };
}

interface LicenseEmail extends EmailBrand {
  productName: string;
  key: string | null;
  installInstructions: string | null;
  activateInstructions: string | null;
}

export function licenseIssued(input: LicenseEmail): Rendered {
  const subject = `Your ${input.productName} ${input.key === null ? "purchase" : "license key"}`;
  return layout({
    ...input,
    subject,
    title: `${subject}.`,
    lead: "Sign in with the email you used at checkout to download your files.",
    action: { label: "Open your account", url: input.accountUrl },
    body: licenseBlocks(input),
    reason: `you bought ${input.productName}`,
  });
}

export function purchaseReady(
  input: LicenseEmail & { url: string; bundle: boolean; timedDownload: boolean },
): Rendered {
  const { productName, url, bundle, accountUrl, timedDownload } = input;
  const subject = `${productName} is ready`;
  const recoveryLead = timedDownload ? "The download link works for one hour. After that, " : "";
  const recoveryAction = timedDownload ? "sign in to your account" : "Sign in to your account";
  const recoveryEnd = timedDownload
    ? " with this email to download your files."
    : " with this email to view your purchase.";
  return layout({
    ...input,
    subject,
    title: `${subject}.`,
    ...(bundle ? { lead: "Download each product separately." } : {}),
    action: { label: bundle ? "View downloads" : `Download ${productName}`, url },
    body: [
      ...licenseBlocks(input),
      {
        text: `${recoveryLead}${recoveryAction}${recoveryEnd}`,
        html: `<p class="muted" style="margin:20px 0 0;color:${muted}">${recoveryLead}${link(accountUrl, recoveryAction)}${recoveryEnd}</p>`,
      },
    ],
    reason: `you bought ${productName}`,
  });
}

export function loginLink(
  input: EmailBrand & { link: string; kind: "buyer" | "seller" | "signup" },
): Rendered {
  const signup = input.kind === "signup";
  const subject = signup ? "Start your Ownkey trial" : `Sign in to ${input.brandName}`;
  const life = signup ? "15 minutes" : "one hour";
  const ignore = "If you did not ask for it, ignore this email.";
  return layout({
    ...input,
    subject,
    title: signup ? subject : "Sign in to your account.",
    lead: signup
      ? "Open this link to confirm your email and start your 14-day trial."
      : input.kind === "buyer"
        ? `Your ${input.brandName} keys, downloads and sites.`
        : "Access your Ownkey dashboard.",
    action: { label: signup ? "Start trial" : "Sign in", url: input.link },
    body: [paragraph(`This link works once and expires after ${life}. ${ignore}`)],
    reason: signup
      ? "someone requested an Ownkey trial with this address"
      : "someone asked to sign in with this address",
  });
}

interface RenewalEmail extends EmailBrand {
  licenseUrl: string;
  optOutUrl: string;
  productName: string;
  planName: string;
  keySuffix: string;
  paidUntil: string;
  updatesExpire: boolean;
  supportUntil: string | null;
  interval: "month" | "year";
  intervalCount: number;
  price: { amount: number; currency: string } | null;
}

const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

const countFormat = new Intl.NumberFormat("en-US");
const hostedPriceFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

export function usageLimitNotice(
  identity: EmailBrand,
  tier: HostedTierId,
  count: number,
  sentAt: Date,
  interval: HostedBillingInterval,
): Rendered {
  const { name, licenses } = hostedTiers[tier];
  const subject = `Your Ownkey account is over the ${name} plan limit`;
  const lead = `Your account has ${countFormat.format(count)} valid license keys. The ${name} plan includes up to ${countFormat.format(licenses)}. Nothing stops working.`;
  const nextId = nextHostedTier(tier);
  const next = nextId === undefined ? undefined : hostedTiers[nextId];
  const body =
    nextId && next
      ? `If you are still over the limit on ${dateFormat.format(usageLimitDeadline(sentAt))}, your plan moves to ${next.name}, which includes up to ${countFormat.format(next.licenses)} keys for ${hostedPriceFormat.format(hostedTierPrice(nextId, interval) / 100)} a ${interval}. Questions: reply to this email.`
      : `Accounts above ${countFormat.format(licenses)} keys are priced by agreement. Reply to this email and we will set up a plan.`;
  return layout({ ...identity, subject, title: subject, lead, body: [paragraph(body)] });
}

function renewalAction({ price, interval, intervalCount, licenseUrl }: RenewalEmail) {
  if (price === null) return { label: "Renew", url: licenseUrl };
  const formatter = new Intl.NumberFormat("en", { style: "currency", currency: price.currency });
  const digits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
  const amount = formatter.format(price.amount / 10 ** digits);
  const priceLabel =
    intervalCount === 1 ? `${amount}/${interval}` : `${amount} every ${intervalCount} ${interval}s`;
  return { label: `Renew for ${priceLabel}`, url: licenseUrl };
}

function renewalFacts({
  productName,
  planName,
  keySuffix,
  updatesExpire,
  paidUntil,
  supportUntil,
}: RenewalEmail) {
  const end = dateFormat.format(new Date(paidUntil));
  return [
    { label: "Product", value: `${productName}, ${planName}` },
    { label: "Key", value: `•••• ${keySuffix}` },
    ...(updatesExpire ? [{ label: "Updates until", value: end }] : []),
    ...(supportUntil
      ? [{ label: "Support until", value: dateFormat.format(new Date(supportUntil)) }]
      : []),
  ];
}

export function renewReminder(
  input: RenewalEmail & {
    closing?: { provider: string; date: string };
    canceled: boolean;
    days?: 30 | 7 | 1;
    sites: number;
    limit: number | null;
  },
): Rendered {
  const { productName, closing, canceled, sites, limit } = input;
  const end = dateFormat.format(new Date(input.paidUntil));
  const period = input.intervalCount === 1 ? input.interval : "period";
  const reason = closing
    ? `${closing.provider} closes on ${dateFormat.format(new Date(closing.date))}. Your subscription there will not renew. Use our new checkout to renew.`
    : canceled
      ? "Your subscription was canceled."
      : "Your license has no active subscription.";
  return layout({
    ...input,
    subject: input.days === 1 ? "Your license ends soon" : "Renew your license",
    title: `Renew your ${productName} license.`,
    lead: `Your paid period ends on ${end}.`,
    beforeAction: paragraph(
      `${reason} You keep your key and active sites. If you renew early, your new ${period} starts when this one ends.`,
    ),
    action: renewalAction(input),
    body: [],
    facts: [
      ...renewalFacts(input),
      { label: "Sites", value: `${sites} of ${limit ?? "unlimited"}` },
    ],
    reason: `your ${productName} license ends soon`,
  });
}

export function licenseExpired(input: RenewalEmail, final = false): Rendered {
  const { productName } = input;
  const end = dateFormat.format(new Date(input.paidUntil));
  const period = input.intervalCount === 1 ? input.interval : "period";
  const benefits = [
    ...(input.updatesExpire ? ["updates"] : []),
    ...(input.supportUntil ? ["support"] : []),
  ].join(" and ");
  const renewal = benefits ? `Renew for ${benefits}` : "Renew for a new paid period";
  const subject = final ? renewal : "Your license expired";
  return layout({
    ...input,
    subject,
    title: final ? `Renew ${productName}.` : `Your ${productName} license expired.`,
    lead: `Your license ended on ${end}.`,
    beforeAction: paragraph(
      `${renewal}. You keep the same key and the new ${period} starts on the day you pay.`,
    ),
    action: renewalAction(input),
    body: [],
    facts: renewalFacts(input),
    reason: `your ${productName} license expired`,
  });
}

export function subscriptionCanceled(input: RenewalEmail): Rendered {
  const end = dateFormat.format(new Date(input.paidUntil));
  return layout({
    ...input,
    subject: "Your subscription is canceled",
    title: "Your subscription is canceled.",
    lead: `Your paid period ends on ${end}.`,
    action: renewalAction(input),
    body: [],
    facts: renewalFacts(input),
    reason: `your ${input.productName} subscription was canceled`,
  });
}
