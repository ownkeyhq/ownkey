import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import type { Output } from "../../api.ts";
import { count, providerName, Section } from "../../kit/index.ts";
import { rowPress } from "../../kit/table.tsx";
import { cn } from "../../lib/utils.ts";
import type { ActivityConnection } from "../activity/connections.tsx";
import { lemonLegacyDate } from "../settings/imports/lemon-connection.tsx";

type AttentionResult = Output<"overview.attention">;
type AttentionItem = {
  id: string;
  text: string;
  action: string;
  link:
    | { to: "/events"; search: { status: "failed" | "pending" } }
    | { to: "/match-queue" }
    | { to: "/licenses"; search: { status: "past_due" } }
    | { to: "/settings/connections"; search?: { id: string } }
    | { to: "/settings/brands"; search: { id: string } };
};

const fullDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

export function attentionItems(
  data: AttentionResult,
  connections: ReadonlyMap<string, ActivityConnection> | undefined,
  brandId?: string,
) {
  const items: AttentionItem[] = [];
  const {
    failed_events: failed,
    pending_events: pending,
    open_matches: matches,
    past_due_licenses: pastDue,
    closing_connections: closing,
  } = data;

  if (failed) {
    items.push({
      id: "failed",
      text: `${count(failed, "provider event")} failed to process.`,
      action: "Review events",
      link: { to: "/events", search: { status: "failed" } },
    });
  }
  if (pending) {
    items.push({
      id: "pending",
      text: `${count(pending, "event")} ${pending === 1 ? "has" : "have"} waited more than 10 minutes.`,
      action: "Open pending",
      link: { to: "/events", search: { status: "pending" } },
    });
  }
  if (matches) {
    items.push({
      id: "matches",
      text: `${count(matches, "moved subscription")} could not be matched to a license.`,
      action: "Match them",
      link: { to: "/match-queue" },
    });
  }
  if (pastDue) {
    items.push({
      id: "past-due",
      text: `${count(pastDue, "license")} ${pastDue === 1 ? "has" : "have"} a past-due subscription. The provider is still retrying.`,
      action: "See licenses",
      link: { to: "/licenses", search: { status: "past_due" } },
    });
  }

  const firstClosing = closing[0];
  if (firstClosing) {
    if (closing.length === 1) {
      const { id, provider, closes_at } = firstClosing;
      items.push({
        id,
        text: `${connections?.get(id)?.label ?? providerName(provider)} stops processing on ${fullDate.format(new Date(closes_at))}.`,
        action: "Open connection",
        link: { to: "/settings/connections", search: { id } },
      });
    } else {
      const providers = [...new Set(closing.map(({ provider }) => providerName(provider)))];
      const date = firstClosing.closes_at.slice(0, 10);
      const formattedDate = fullDate.format(new Date(date));
      const deadline = closing.every(({ closes_at }) => closes_at.startsWith(date))
        ? ` on ${formattedDate}`
        : `, the first on ${formattedDate}`;
      items.push({
        id: "closing",
        text: `${count(closing.length, `${providers.join(" and ")} connection`)} stop processing${deadline}.`,
        action: "Open connections",
        link: { to: "/settings/connections" },
      });
    }
  }

  for (const connection of connections?.values() ?? []) {
    if (
      connection.provider !== "lemonsqueezy" ||
      connection.state !== "active" ||
      (brandId && connection.brand_id !== brandId)
    )
      continue;
    items.push({
      id: `legacy-${connection.id}`,
      text: `${connection.label} needs to be switched to legacy mode by ${lemonLegacyDate}.`,
      action: "Open connection",
      link: { to: "/settings/connections", search: { id: connection.id } },
    });
  }

  for (const { id, name } of data.brands_without_checkout) {
    items.push({
      id,
      text: `${name} has no active checkout connection, so it cannot take new purchases.`,
      action: "Set checkout",
      link: { to: "/settings/brands", search: { id } },
    });
  }

  for (const { id, provider } of data.connections_without_secret) {
    const secret = provider === "paddle_classic" ? "public key" : "webhook secret";
    items.push({
      id: `secret-${id}`,
      text: `${connections?.get(id)?.label ?? providerName(provider)} has no ${secret}, so its events cannot be verified.`,
      action: "Add secret",
      link: { to: "/settings/connections", search: { id } },
    });
  }

  return items;
}

export function Attention({ items }: { items: AttentionItem[] }) {
  return (
    <Section title="Needs attention">
      <ul className="ok-action-list">
        {items.map(({ id, text, action, link }) => (
          <li
            key={id}
            className="ok-action-row relative flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b py-(--row-pad) max-[760px]:flex-col max-[760px]:items-start"
          >
            <span
              className={cn(
                "min-w-0 flex-[1_1_340px] wrap-anywhere before:mr-2.5 before:mb-px before:inline-block before:size-1.5 before:rounded-full max-[760px]:flex-auto",
                id === "failed" ? "before:bg-danger" : "before:bg-warn",
              )}
            >
              {text}
            </span>
            <Link
              {...link}
              {...rowPress}
              className="ok-row-link inline-flex shrink-0 items-center gap-1 text-muted hover:text-fg max-[760px]:pl-4"
            >
              {action}
              <ChevronRight size={16} aria-hidden="true" />
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  );
}
