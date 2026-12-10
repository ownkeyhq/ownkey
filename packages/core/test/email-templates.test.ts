import { expect, it } from "vitest";
import {
  licenseExpired,
  licenseIssued,
  loginLink,
  purchaseReady,
  renewReminder,
} from "../src/emails/templates";

const brand = {
  brandName: "Studio & Co",
  primary: "#2e1645",
  recipient: "buyer@example.test",
  accountUrl: "https://studio.example.test/account/",
};
const license = {
  productName: "Studio Toolkit",
  key: "DEMO-SYNTHETIC-KEY",
  installInstructions: "Unpack the ZIP.\nRestart the plugin.",
  activateInstructions: "- Enter the **key** &amp; run the app.",
};
const purchaseUrl = "https://studio.example.test/purchase/#example-grant";

it("shows the purchase action, key, instructions and recovery in reading order", () => {
  const { text, html } = purchaseReady({
    ...brand,
    ...license,
    url: purchaseUrl,
    bundle: false,
    timedDownload: true,
    replyTo: "support@example.test",
  });
  expect(text).toBe(
    `Studio & Co

Studio Toolkit is ready.

Download Studio Toolkit
${purchaseUrl}

License key
DEMO-SYNTHETIC-KEY

Install
Unpack the ZIP.
Restart the plugin.

Activate
- Enter the **key** & run the app.

The download link works for one hour. After that, sign in to your account with this email to download your files.

Questions? Reply to this email or write to support@example.test.
Sent by Studio & Co to buyer@example.test because you bought Studio Toolkit.
https://studio.example.test/account/`,
  );
  expect(html).toMatch(
    /Studio Toolkit is ready\.<\/h1>[\s\S]+href="https:\/\/studio\.example\.test\/purchase\/#example-grant"[^>]+>Download Studio Toolkit<\/a>[\s\S]+DEMO-<wbr>SYNTHETIC-<wbr>KEY[\s\S]+>Install<\/h2><p[^>]*>Unpack the ZIP\.<br>Restart the plugin\.<\/p>[\s\S]+>Activate<\/h2><ul[^>]*><li>Enter the <strong>key<\/strong> &amp; run the app\.<\/li><\/ul>[\s\S]+The download link works for one hour\.[\s\S]+href="https:\/\/studio\.example\.test\/account\/"[^>]+>sign in to your account<\/a>[\s\S]+href="mailto:support@example\.test"/,
  );
  expect(html).toContain('bgcolor="#2e1645"');
  expect(html).toContain(".button-cell{background-color:#f4f4f5!important}");
});

it("shows bundle downloads and omits absent instructions and support contact", () => {
  const { text, html } = purchaseReady({
    ...brand,
    ...license,
    installInstructions: " ",
    activateInstructions: null,
    url: purchaseUrl,
    bundle: true,
    timedDownload: true,
  });
  expect(text).toContain(`View downloads\n${purchaseUrl}`);
  expect(text).toContain("Download each product separately.");
  expect(text).not.toMatch(/^(?:Install|Activate)$|Questions\?/m);
  expect(html).toContain(">View downloads</a>");
  expect(html).not.toMatch(/(?:Install|Activate)<\/h2>|Questions\?|mailto:/);
});

it("escapes untrusted display text and attributes in the license email", () => {
  const { subject, html } = licenseIssued({
    brandName: "A & B",
    recipient: "buyer&friend@example.test",
    accountUrl: 'https://studio.example.test/account/?a=1&label="two"',
    replyTo: "support&team@example.test",
    productName: "<Studio>",
    key: "DEMO-<&\"'>",
    installInstructions: "<b>Unpack</b>",
    activateInstructions: "Paste the **key**.",
  });
  expect(subject).toBe("Your <Studio> license key");
  expect(html).toContain("A &amp; B");
  expect(html).toContain("You received this because you bought &lt;Studio&gt;.");
  expect(html).toContain(
    'href="https://studio.example.test/account/?a=1&amp;label=&quot;two&quot;"',
  );
  expect(html).toContain('href="mailto:support&amp;team@example.test"');
  expect(html).toContain(">Open your account</a>");
  expect(html).toContain("Your &lt;Studio&gt; license key.");
  expect(html).toContain("DEMO-<wbr>&lt;&amp;&quot;&#39;&gt;");
  expect(html).toContain("&lt;b&gt;Unpack&lt;/b&gt;</p>");
  expect(html).toContain("Paste the <strong>key</strong>.");
  expect(html).not.toContain("<Studio>");
  expect(html).not.toContain("<b>Unpack</b>");
});

it.each([
  ["buyer", "Sign in to Studio & Co", "Sign in", "Your Studio & Co keys, downloads and sites."],
  ["seller", "Sign in to Ownkey", "Sign in", "Access your Ownkey dashboard."],
  ["signup", "Start your Ownkey trial", "Start trial", "start your 14-day trial."],
] as const)(
  "renders the %s login email with its original destination",
  (kind, subject, label, lead) => {
    const link = "https://studio.example.test/account/#code=example&extra=one";
    const mail = loginLink({
      ...brand,
      brandName: kind === "buyer" ? brand.brandName : "Ownkey",
      link,
      kind,
    });
    expect(mail.subject).toBe(subject);
    expect(mail.text).toContain(lead);
    expect(mail.text).toContain(`${label}\n${link}\n\n`);
    expect(mail.text).toContain(
      `works once and expires after ${kind === "signup" ? "15 minutes" : "one hour"}.`,
    );
    expect(mail.html).toContain(
      `href="https://studio.example.test/account/#code=example&amp;extra=one"`,
    );
    expect(mail.html).toContain(`>${label}</a>`);
  },
);

it.each([
  ["#ffffff", "#0b0b0c"],
  ["#808080", "#767676"],
])("keeps the name and action visible for brand color %s", (primary, buttonColor) => {
  const { html } = loginLink({
    ...brand,
    primary,
    link: brand.accountUrl,
    kind: "buyer",
  });
  expect(html).toMatch(/<td class="brand" style="[^"]*color:#0b0b0c">Studio &amp; Co<\/td>/);
  expect(html).toContain(`class="button-cell" bgcolor="${buttonColor}"`);
});

const renewal = {
  ...brand,
  productName: "Studio <Toolkit>",
  planName: "Personal",
  keySuffix: "ABCD",
  optOutUrl: "https://api.example.test/app/reminders/stop?signature=demo",
  licenseUrl: `${brand.accountUrl}?license=lic_demo`,
  updatesExpire: true,
  supportUntil: "2027-04-04T12:00:00Z",
  paidUntil: "2027-04-04T00:00:00.000Z",
  interval: "month" as const,
  intervalCount: 3,
  price: { amount: 1200, currency: "JPY" },
};

it("renders the renewal reason before the action and uses currency minor units and interval count", () => {
  const mail = renewReminder({ ...renewal, canceled: true, sites: 0, limit: null });
  expect(mail.text).toMatch(
    /Your subscription was canceled\.[\s\S]+Renew for ¥1,200 every 3 months[\s\S]+Sites: 0 of unlimited/,
  );
  expect(mail.html).toMatch(
    /Your subscription was canceled\.[\s\S]+href="https:\/\/studio\.example\.test\/account\/\?license=lic_demo"[^>]+>Renew for ¥1,200 every 3 months<\/a>[\s\S]+Studio &lt;Toolkit&gt;, Personal/,
  );
});

it("uses the same license target when the expired license has no recorded price", () => {
  const mail = licenseExpired({ ...renewal, price: null });
  expect(mail.text).toContain(
    `Renew\n${renewal.licenseUrl}\n\nProduct: Studio <Toolkit>, Personal`,
  );
  expect(mail.html).toContain("Your license ended on Apr 4, 2027.");
  expect(mail.html).toContain(`href="${renewal.licenseUrl}"`);
  expect(mail.html).toContain(">Renew</a>");
});

it.each([String.raw`\\server\share`, String.raw`\\\\server\\share`])(
  "keeps a network path copyable in both email formats",
  (path) => {
    const email = licenseIssued({
      ...brand,
      ...license,
      installInstructions: `Copy to ${path}.`,
    });
    expect(email.text).toContain(String.raw`Copy to \\server\share.`);
    expect(email.html).toContain(String.raw`Copy to \\server\share.</p>`);
  },
);

it("keeps a configured logo next to the sender and uses contrasting white text on red", () => {
  const logoUrl = "https://studio.example.test/logo.png?a=1&b=2";
  const { html } = licenseIssued({ ...brand, ...license, logoUrl, primary: "#ef442d" });
  expect(html).toContain(
    '<img src="https://studio.example.test/logo.png?a=1&amp;b=2" width="22" height="22" alt=""',
  );
  expect(html).toMatch(/bgcolor="#d23c28"[^>]*>[\s\S]*?class="button-link"[^>]*color:#ffffff/);
  expect(
    licenseIssued({ ...brand, ...license, logoUrl: "javascript:alert(1)" }).html,
  ).not.toContain("<img");
});
