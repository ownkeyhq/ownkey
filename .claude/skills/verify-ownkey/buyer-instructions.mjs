import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openPage, screenshot, settle, withBrowser } from "./browser.mjs";
import { d1, wrangler } from "./local.mjs";

const brand = "brd_verifystudio";
const product = "prd_verifyblocks";
const license = "lic_verify02";
const customer = "cus_verify01";
const buyer = "buyer@example.test";
const storefront = "https://instructions.localhost";
const embeddedApi = "https://api.instructions.localhost";
const release = "rel_verifyinstructions";
const asset = "ast_verifyinstructions";
const object = "ownkey-staging/verify/instructions.zip";

async function outbox(config, messageId) {
  const url = new URL(
    "/cdn-cgi/local/explorer/api/local/email/sending",
    `http://127.0.0.1:${config.port}`,
  );
  if (messageId) url.searchParams.set("email_id", messageId);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Local outbox returned HTTP ${response.status}`);
  return (await response.json()).result;
}

async function captureEmail(config, subject, send) {
  const before = new Set((await outbox(config)).map(({ messageId }) => messageId));
  const response = await send();
  if (!response.ok()) throw new Error(`Send ${subject} returned HTTP ${response.status()}`);
  for (let attempt = 0; attempt < 40; attempt++) {
    const messages = await outbox(config);
    const match = messages.find(
      (mail) =>
        !before.has(mail.messageId) && subject.test(mail.subject) && mail.to.includes(buyer),
    );
    if (match) return (await outbox(config, match.messageId)).html;
    await delay(500);
  }
  throw new Error(`No ${subject} email in the local outbox`);
}

async function checkSteps(view) {
  await view
    .locator('ul li a[href="https://example.test/setup)"] strong', {
      hasText: "Unpack the archive.",
    })
    .waitFor();
  await view
    .locator(
      String.raw`ul li a[href="https://example.test/guide"][title='Setup & &copy; "guide" \\ manual']`,
    )
    .waitFor();
  await view.getByText("Paste the key.", { exact: true }).waitFor();
}

async function noHorizontalScroll(view) {
  if (await view.locator("html").evaluate((html) => html.scrollWidth > html.clientWidth)) {
    throw new Error("The instructions overflow the viewport horizontally");
  }
}

export async function checkBuyerInstructions(config, options, out) {
  mkdirSync(config.state, { recursive: true, mode: 0o700 });
  const zip = join(config.state, "instructions.zip");
  writeFileSync(zip, Buffer.from("UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==", "base64"));
  await d1(config, [
    "--command",
    `
    UPDATE brands SET domain = 'instructions.localhost', account_url = '${storefront}/purchase/',
      embed_origins = '["${storefront}"]' WHERE id = '${brand}';
    INSERT OR IGNORE INTO releases (id, seller_id, product_id, version, channel, released_at)
      VALUES ('${release}', 'sel_verifyfull', '${product}', '9.8.7', 'stable', datetime('now'));
    INSERT OR IGNORE INTO release_assets (id, seller_id, release_id, filename, r2_key, sha256, size)
      VALUES ('${asset}', 'sel_verifyfull', '${release}', 'instructions.zip',
        'verify/instructions.zip', '${"0".repeat(64)}', 22);
  `,
  ]);

  try {
    await wrangler(config, ["r2", "object", "put", object, "--local", "--file", zip]);
    await withBrowser(config, async (browser) => {
      const { context, page, failures } = await openPage(browser, config, options);
      const account = `${config.api}/account/${brand}`;
      const send = (operation, data) =>
        page.request.post(`${config.app}/app/ops/${operation}`, {
          data,
          headers: { Origin: config.app },
        });
      await page.route("https://assets.example.test/**", (route) => route.abort());
      try {
        const mail = await captureEmail(config, /^Layout Blocks is ready$/, () =>
          send("emails.resendLicense", { license }),
        );
        await page.goto("about:blank");
        await page.setContent(mail);
        await checkSteps(page);
        await noHorizontalScroll(page);
        const download = page.getByRole("link", { name: "Download Layout Blocks" });
        const purchase = new URL(await download.getAttribute("href"));
        await screenshot(page, join(out, "instructions-email.png"));
        await page.goto(account + purchase.hash);
        await checkSteps(page);
        await page.getByRole("button", { name: "Download Layout Blocks" }).waitFor();
        await noHorizontalScroll(page);
        await settle(page);
        await screenshot(page, join(out, "instructions-purchase.png"));

        await page.route(`${embeddedApi}/**`, async (route) => {
          const { pathname, search } = new URL(route.request().url());
          const response = await route.fetch({ url: `${config.api}${pathname}${search}` });
          await route.fulfill({ response });
        });
        await page.route(`${storefront}/purchase/`, (route) =>
          route.fulfill({
            contentType: "text/html",
            body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}</style>
            <ownkey-account></ownkey-account><script src="${embeddedApi}/embed.js" data-brand="${brand}"></script>`,
          }),
        );
        await page.goto(purchase.href);
        try {
          const frame = page.frameLocator("iframe");
          await checkSteps(frame);
          await noHorizontalScroll(frame);
        } catch (error) {
          await screenshot(page, join(out, "instructions-embed-failure.png"));
          throw error;
        }
        await noHorizontalScroll(page);

        const login = await captureEmail(config, /^Sign in to /, () =>
          send("emails.sendSignInLink", { brand, customer }),
        );
        await page.goto("about:blank");
        await page.setContent(login);
        const signIn = await page
          .getByRole("link", { name: "Sign in", exact: true })
          .getAttribute("href");
        await page.goto(signIn);
        await page.getByRole("heading", { name: "Purchases." }).waitFor();
        await page.getByRole("link", { name: /Layout Blocks/ }).click();
        await page.getByRole("button", { name: "Download options" }).click();
        await page.getByRole("menuitem", { name: "Installation steps" }).click();
        await checkSteps(page.getByRole("region", { name: "Installation steps" }));
        await noHorizontalScroll(page);
        await settle(page);
        await screenshot(page, join(out, "instructions-account.png"));
        await page.keyboard.press("Escape");
        await page.getByRole("region", { name: "Installation steps" }).waitFor({ state: "hidden" });
        if (failures.length) throw new Error(failures.join("; "));
      } finally {
        await context.close();
      }
    });
  } finally {
    await d1(config, [
      "--command",
      `
      DELETE FROM release_assets WHERE id = '${asset}';
      DELETE FROM releases WHERE id = '${release}';
      UPDATE brands SET domain = NULL, account_url = NULL, embed_origins = '[]' WHERE id = '${brand}';
    `,
    ]);
    await wrangler(config, ["r2", "object", "delete", object, "--local"]);
    rmSync(zip, { force: true });
  }
}
