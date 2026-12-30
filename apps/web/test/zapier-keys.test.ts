import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { DashboardOutput, Output } from "../src/dashboard/api.ts";
import { RoleContext } from "../src/dashboard/kit/role.tsx";
import { TooltipProvider } from "../src/dashboard/kit/tooltip.tsx";
import { ApiKeys } from "../src/dashboard/screens/settings/api-keys.tsx";

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}) }));

const created = "2026-06-01T10:00:00Z";
const key = {
  id: "apk_example",
  name: "Order renewals",
  prefix: "ok_test_demo",
  scope: "automation_read",
  created_at: created,
  updated_at: created,
  last_used_at: null,
  revoked_at: null,
} satisfies Output<"apiKeys.list">["api_keys"][number];
const delivery = {
  id: "whd_example",
  event_id: "evt_example",
  api_key_id: key.id,
  event: "license.renewed",
  created_at: created,
  updated_at: created,
  next_attempt_at: null,
  attempts: 1,
  status: "failed" as const,
  can_retry: true,
} satisfies DashboardOutput<"automation.history">["items"][number];

function render({ canWrite = true, confirmed = true, revoked = false } = {}) {
  const client = new QueryClient();
  client.setQueryData(["apiKeys.list", {}], {
    api_keys: [{ ...key, revoked_at: revoked ? created : null }],
  });
  const items = [
    { ...delivery, target_url: "https://example.test/private", payload: "private data" },
    {
      ...delivery,
      id: "whd_inactive",
      event: "site.activated",
      status: "canceled",
      can_retry: false,
    },
  ];
  client.setQueryDefaults(["automation.history"], {
    initialData: { pages: [{ items, next: null }], pageParams: [undefined] },
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        RoleContext.Provider,
        { value: { canWrite, owner: false, confirmed } },
        createElement(TooltipProvider, null, createElement(ApiKeys)),
      ),
    ),
  );
}

it("rule-15: Zapier delivery history shows only metadata and retryable deliveries have an action", () => {
  const page = render();
  expect(page).toContain("Zapier read");
  expect(page).toContain("Retry license.renewed");
  expect(page).toContain("Copy event ID");
  expect(page).toContain("site.activated");
  expect(page).toContain("Canceled");
  expect(page).not.toContain("Retry site.activated");
  expect(page).toContain("1 attempt");
  expect(page).not.toMatch(/private|whd_example|evt_example|apk_example/);
});

it("keeps history without retry when a key was revoked before deliveries refreshed", () => {
  const page = render({ revoked: true });
  expect(page).toContain("license.renewed");
  expect(page).not.toContain("Retry license.renewed");
});

it("rule-15: support cannot see cached keys or Zapier setup, and history waits for a confirmed role", () => {
  expect(render({ canWrite: false })).not.toMatch(/Zapier|license\.renewed|ok_test_demo/);
  expect(render({ confirmed: false })).not.toContain("license.renewed");
});
