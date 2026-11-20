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
