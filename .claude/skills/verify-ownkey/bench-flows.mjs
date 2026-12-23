import { benchBrand } from "./bench-seed.mjs";

const drawer = '[data-slot="sheet-content"]';
const row = (index) => `main tbody tr:nth-child(${index}) .ok-row-link`;
const nav = (path) => `.sb-desktop a[href^="${path}"]`;
const heading = (text) => ({ selector: "main h1", text });
const rows = "main tbody tr:nth-child(3)";
const stats = ".ok-stats div:last-child dd:has(svg)";
const drawerText = (text) => ({ selector: drawer, text });

const customerReady = [drawerText("Emails"), `${drawer} [data-drawer-opener]`];
const licenseReady = [`${drawer} article`, drawerText("Subscriptions")];
const overviewReady = [stats, "main .recharts-surface, main [data-chart], main svg", "main table"];

async function choose(page, trigger, option) {
  await page.locator(trigger).click();
  await page.getByRole("menuitemradio", { name: option, exact: true }).waitFor();
  return page.getByRole("menuitemradio", { name: option, exact: true });
}

const listFlow = (id, from, path, title) => ({
  id,
  open: from,
  click: nav(path),
  ready: [heading(title), rows],
});

// `open` is the page a flow starts on, `prepare` brings it to the state before the measured
// action, and `ready` is what a person came for.
export const flows = [
  { id: "open-cold", cold: true, goto: "/overview", ready: overviewReady },
  { id: "open-again", open: "/overview", goto: "/overview", ready: overviewReady },
  { id: "open-customers-again", open: "/overview", goto: "/customers", ready: [rows] },
  {
    id: "open-license-link",
    open: "/overview",
    goto: "/licenses/lic_bench05400",
    ready: licenseReady,
  },
  listFlow("to-customers", "/overview", "/customers", "Customers"),
  listFlow("to-licenses", "/overview", "/licenses", "Licenses"),
  listFlow("to-payments", "/overview", "/payments", "Payments"),
  listFlow("to-products", "/overview", "/products", "Products"),
  listFlow("to-activity", "/overview", "/events", "Activity"),
  listFlow("to-notifications", "/overview", "/notifications", "Notifications"),
  {
    id: "to-settings",
    open: "/overview",
    click: nav("/settings"),
    ready: [heading("Brands"), "main tbody tr, main li"],
  },
  {
    id: "to-connections",
    open: "/settings/brands",
    click: nav("/settings/connections"),
    ready: [heading("Connections"), "main tbody tr, main li"],
  },
  { id: "to-overview", open: "/customers", click: nav("/overview"), ready: overviewReady },
  {
    id: "back-to-list",
    open: "/customers",
    prepare: async (page) => {
      await page.locator(nav("/licenses")).click();
      await page.locator(rows).waitFor();
    },
    click: nav("/customers"),
    ready: [heading("Customers"), rows],
  },
  { id: "customer", open: "/customers", click: row(3), ready: customerReady },
  {
    id: "next-customer",
    open: "/customers",
    prepare: async (page) => {
      await page.locator(row(3)).click();
      await page.locator(`${drawer} [data-drawer-opener]`).first().waitFor();
      await page.keyboard.press("Escape");
      await page.locator(drawer).waitFor({ state: "detached" });
    },
    click: row(4),
    ready: customerReady,
  },
  {
    id: "customer-license",
    open: "/customers/cus_bench04990",
    prepare: (page) => page.locator(`${drawer} [data-drawer-opener^="lic_"]`).first().waitFor(),
    click: `${drawer} [data-drawer-opener^="lic_"]`,
    ready: licenseReady,
  },
  {
    id: "close-customer",
    open: "/customers",
    prepare: async (page) => {
      await page.locator(row(3)).click();
      await page.locator(`${drawer} [data-drawer-opener]`).first().waitFor();
    },
    click: `${drawer} button[aria-label="Close"]`,
    ready: [rows],
    gone: drawer,
  },
  { id: "license", open: "/licenses", click: row(3), ready: licenseReady },
  { id: "payment", open: "/payments", click: row(3), ready: [drawerText("BENCH-")] },
  {
    id: "product",
    open: "/products",
    click: row(2),
    ready: [drawerText("Annual"), drawerText("1.14.0")],
  },
  { id: "event", open: "/events", click: row(3), ready: [drawerText("Attempts")] },
  {
    id: "filter-licenses",
    open: "/licenses",
    prepare: (page) => page.locator('main button[aria-label^="Status"]').click(),
    click: '[role="menuitemcheckbox"][aria-label="Disabled"]',
    ready: [{ selector: "main tbody tr:first-child", text: "Disabled" }, rows],
  },
  {
    id: "sort-payments",
    open: "/payments",
    click: (page) => choose(page, 'main button[aria-label^="Sort"]', "Oldest first"),
    ready: [{ selector: "main tbody tr:first-child", text: "2y ago" }, rows],
  },
  {
    id: "period",
    open: "/overview",
    click: (page) => choose(page, 'main button[aria-label^="Period"]', "Last 90 days"),
    ready: [{ selector: "main figure p", text: "Last 90 days" }, ...overviewReady],
  },
  {
    id: "brand",
    open: "/licenses",
    click: (page) => choose(page, 'header button[aria-label^="Brand"]', "Bench Studio"),
    ready: [rows],
    url: `brand=${benchBrand}`,
  },
  {
    id: "load-more",
    open: "/payments",
    prepare: (page) => page.getByRole("button", { name: "Load more" }).scrollIntoViewIfNeeded(),
    click: 'main button:has-text("Load more")',
    ready: ["main tbody tr:nth-child(75)"],
  },
  {
    id: "search-customers",
    open: "/customers",
    prepare: (page) => page.locator('main input[type="search"], main input').first().click(),
    type: "bench-buyer-0123",
    ready: [{ selector: "main tbody tr:first-child", text: "0123" }],
  },
  {
    id: "palette-open",
    open: "/customers",
    click: '.sb-desktop button[aria-label="Search"]',
    ready: [".ok-palette input"],
  },
  {
    id: "palette-search",
    open: "/customers",
    prepare: async (page) => {
      await page.keyboard.press("Control+k");
      await page.locator(".ok-palette input").waitFor();
    },
    type: "bench-buyer-0123",
    ready: ['.ok-palette [role="option"]'],
  },
  {
    id: "mark-read",
    open: "/notifications",
    click: 'main button:has-text("Mark all as read")',
    ready: [],
    gone: { selector: "main tbody tr", text: "Unread:" },
    writes: "UPDATE notifications SET read_at = NULL WHERE id < 'ntf_bench00006';",
  },
  { id: "buyer-open", buyer: true, ready: [".list-card li:nth-child(2)"] },
  {
    id: "buyer-license",
    buyer: true,
    click: ".list-card li:nth-child(1) a",
    after: ".list-card li:nth-child(2)",
    ready: [".keybox", ".billing"],
  },
];
