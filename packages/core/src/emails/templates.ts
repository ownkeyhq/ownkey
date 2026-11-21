export interface Rendered {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function layout(brandName: string, body: string): string {
  return `<!doctype html><html><body style="margin:0;padding:32px 16px;background:#f6f6f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b"><div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:32px"><p style="margin:0 0 24px;font-size:14px;color:#71717a">${escapeHtml(brandName)}</p>${body}</div></body></html>`;
}

export function licenseIssued(input: {
  brandName: string;
  productName: string;
  key: string;
  accountUrl: string;
}): Rendered {
  const { brandName, productName, key, accountUrl } = input;
  const subject = `Your ${productName} license key`;
  const thanks = `Thank you for buying ${productName}.`;
  const accountAction = "Open your account";
  const accountInstructions =
    "Sign in with the email address you used at checkout. Then download your files from the account page.";
  const activationInstructions =
    "If your product asks for a license key after installation, enter the key below.";
  return {
    subject,
    text: [
      thanks,
      "",
      accountAction,
      accountUrl,
      accountInstructions,
      "",
      activationInstructions,
      key,
    ].join("\n"),
    html: layout(
      brandName,
      `<h1 style="margin:0 0 16px;font-size:20px;font-weight:600">${escapeHtml(subject)}</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.5">${escapeHtml(thanks)}</p>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.5">${accountInstructions}</p>
      <p style="margin:0 0 24px"><a href="${escapeHtml(accountUrl)}" style="display:inline-block;padding:10px 18px;background:#18181b;color:#ffffff;border-radius:8px;text-decoration:none;font-size:15px">${accountAction}</a></p>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.5">${activationInstructions}</p>
      <p style="margin:0;padding:12px 16px;background:#f4f4f5;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:15px;letter-spacing:0.02em">${escapeHtml(key)}</p>`,
    ),
  };
}

export function purchaseReady(input: {
  brandName: string;
  productName: string;
  key: string;
  url: string;
  canReply: boolean;
  bundle: boolean;
}): Rendered {
  const { brandName, productName, key, url, canReply, bundle } = input;
  const subject = `${productName} is ready`;
  const action = bundle ? "View downloads" : `Download ${productName}`;
  const help = "Questions? Reply to this email.";
  const wrappedKey = escapeHtml(key).replaceAll("-", "-<wbr>");
  return {
    subject,
    text: [
      brandName,
      "",
      subject,
      "",
      action,
      url,
      "",
      "License key",
      key,
      ...(canReply ? ["", help] : []),
    ].join("\n"),
    html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title>
<style>html,body{margin:0;padding:0}*{box-sizing:border-box}.btn-cell a:focus-visible{outline:2px solid #18181b;outline-offset:3px}@media(max-width:480px){.card-cell{padding:28px 20px!important}.btn-table{width:100%!important}.btn-cell a{display:block!important;text-align:center}}</style></head>
<body style="margin:0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%"><tr><td align="center" style="padding:0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:480px;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px">
<tr><td class="card-cell" style="padding:36px 32px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b">
  <p style="margin:0 0 28px;font-size:14px;font-weight:500;color:#52525b">${escapeHtml(brandName)}</p>
  <h1 style="margin:0 0 24px;font-size:20px;line-height:1.3;font-weight:600">${escapeHtml(subject)}</h1>
  <table role="presentation" class="btn-table" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 32px"><tr><td class="btn-cell" bgcolor="#18181b" style="border-radius:8px"><a href="${escapeHtml(url)}" style="display:inline-block;min-height:44px;padding:13px 22px;font-size:15px;line-height:18px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:8px">${escapeHtml(action)}</a></td></tr></table>
  <p style="margin:0 0 6px;font-size:13px;color:#71717a">License key</p>
  <p style="margin:0;padding:12px 14px;background:#f4f4f5;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px;line-height:1.5;color:#18181b;overflow-wrap:anywhere;word-wrap:break-word;-webkit-hyphens:none;hyphens:none">${wrappedKey}</p>
  ${canReply ? `<p style="margin:32px 0 0;font-size:13px;line-height:1.5;color:#71717a">${help}</p>` : ""}
</td></tr></table>
</td></tr></table>
</body></html>`,
  };
}

export function loginLink(input: { brandName: string; link: string; signup?: boolean }): Rendered {
  const { brandName, link, signup } = input;
  const subject = signup ? "Start your Ownkey trial" : `Sign in to ${brandName}`;
  const action = signup ? "Start trial" : "Sign in";
  const intro = signup
    ? "Open this link to confirm your email and start your 14-day trial."
    : `Open this link to sign in to your ${brandName} account.`;
  return {
    subject,
    text: [
      `${intro} It works once, for 15 minutes.`,
      "",
      link,
      "",
      "If you did not ask for it, ignore this email.",
    ].join("\n"),
    html: layout(
      brandName,
      `<h1 style="margin:0 0 16px;font-size:20px;font-weight:600">${escapeHtml(subject)}</h1><p style="margin:0 0 24px;font-size:15px;line-height:1.5">This link works once, for 15 minutes.</p><p style="margin:0 0 24px"><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#18181b;color:#ffffff;border-radius:8px;text-decoration:none;font-size:15px">${action}</a></p><p style="margin:0;font-size:13px;color:#71717a">If you did not ask for it, ignore this email.</p>`,
    ),
  };
}
