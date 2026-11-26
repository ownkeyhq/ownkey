import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import { formatMoney } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Stats, Truncate } from "../../kit/index.ts";
import { useOp } from "../../query.ts";
import { paymentPeriods } from "../payments/filters.ts";
import { Sparkline } from "./sparkline.tsx";

type Summary = Output<"overview.summary">;
type Trend = { text: string; delta?: number; suffix?: string };

type Tier = Summary["valid_licenses"]["tier"];

const tiers: Record<Exclude<Tier, "custom">, { name: string; limit: string }> = {
  start: { name: "Start", limit: "500" },
  indie: { name: "Indie", limit: "1,000" },
  grow: { name: "Grow", limit: "2,500" },
  studio: { name: "Studio", limit: "5,000" },
  pro: { name: "Pro", limit: "10,000" },
  business: { name: "Business", limit: "25,000" },
  scale: { name: "Scale", limit: "50,000" },
  scale_100k: { name: "Scale 100K", limit: "100,000" },
};

const signedCount = new Intl.NumberFormat("en", { signDisplay: "always" });
const shortDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

export function formatShortDate(date: string) {
  return shortDate.format(new Date(date));
}

export function periodWords(period: Summary["period"]) {
  return paymentPeriods.find(({ value }) => value === period)?.label.slice(5) ?? "30 days";
}

function statHint(trend: Trend | undefined, details: string[] = [], scope?: string) {
  if (!trend && !details.length && !scope) return undefined;
  const delta = trend?.delta ?? 0;
  const Arrow = delta > 0 ? ArrowUp : ArrowDown;
  const change = delta
    ? `${signedCount.format(delta).replace("-", "−")}${trend?.suffix ?? ""}`
    : "";
  const words = [trend?.text, ...details].filter(Boolean).join(" · ");
  const prefix = scope ? `${scope} · ` : "";
  const title = `${prefix}${change ? `${change} ` : ""}${words}`;
  return (
    <Truncate title={title} className="line-clamp-2 whitespace-normal">
      {prefix}
      {change ? (
        <>
          <span className={delta > 0 ? "text-ok" : "text-danger"}>
            <Arrow size={12} className="mr-0.5 inline align-[-0.125em]" aria-hidden="true" />
            {change}
          </span>{" "}
        </>
      ) : null}
      {words}
    </Truncate>
  );
}

function change(current: number, previous: number): Trend | undefined {
  if (previous === 0) return current === 0 ? undefined : { text: "No prior activity" };
  const difference = ((current - previous) / Math.abs(previous)) * 100;
  const delta = Math.sign(difference) * Math.round(Math.abs(difference));
  return delta === 0 ? { text: "Same as prior period" } : { delta, suffix: "%", text: "vs prior" };
}

export function hasRevenueActivity({ amount, daily }: Summary["revenue"][number]) {
  return amount !== 0 || daily.some((day) => day.amount !== 0);
}

function tierHint(tier: Tier, hasBrand: boolean) {
  if (tier === "custom") return hasBrand ? "Account on the Custom tier" : "Custom tier >100,000";
  const { name, limit } = tiers[tier];
  return hasBrand ? `Account on the ${name} tier` : `${name} tier ≤${limit}`;
}

export function OverviewStats({
  summary,
  hasBrand,
  hasProvider,
  color,
}: {
  summary: Summary;
  hasBrand: boolean;
  hasProvider: boolean;
  color: string;
}) {
  const history = useOp(
    "overview.validLicenseHistory",
    { from: summary.from.slice(0, 10), to: summary.to.slice(0, 10) },
    { enabled: !hasBrand },
  );
  const validHistory = hasBrand ? undefined : history.data?.daily;
  const [main, ...others] = summary.revenue;
  const newLicenses = summary.new_licenses;
  const licenses = summary.valid_licenses;
  const valid = licenses.count.toLocaleString("en");
  const scope = hasProvider ? "All providers" : undefined;
  const validDelta =
    licenses.at_period_start === null ? undefined : licenses.count - licenses.at_period_start;
  const validChange =
    validDelta === undefined
      ? undefined
      : {
          delta: validDelta,
          text: `${validDelta === 0 ? "0 " : ""}since ${formatShortDate(summary.from)}`,
        };
  const sparkline = { from: summary.from, to: summary.to, color };
  const items = [
    {
      label: "Revenue",
      value: main ? formatMoney(main.amount, main.currency) : "0",
      hint: statHint(
        main && change(main.amount, main.previous_amount),
        others
          .filter(hasRevenueActivity)
          .map(({ amount, currency }) => formatMoney(amount, currency)),
      ),
      trend: main && (
        <Sparkline
          {...sparkline}
          label={`Daily revenue in ${main.currency}`}
          points={main.daily.map(({ date, amount }) => ({ date, value: amount }))}
        />
      ),
    },
    {
      label: "New licenses",
      value: newLicenses.count.toLocaleString("en"),
      hint: statHint(change(newLicenses.count, newLicenses.previous_count)),
      trend: (
        <Sparkline
          {...sparkline}
          label="Daily new license counts"
          points={newLicenses.daily.map(({ date, count }) => ({ date, value: count }))}
        />
      ),
    },
    {
      label: "Valid licenses",
      value: (
        <Link
          to="/licenses"
          search={{ status: "valid" }}
          aria-label={`Valid licenses (${valid})`}
          className="rounded-sm hover:text-muted"
        >
          {valid}
        </Link>
      ),
      hint: statHint(validChange, [tierHint(licenses.tier, hasBrand)], scope),
      trend: validHistory && validHistory.length > 1 && (
        <Sparkline
          {...sparkline}
          label="Recorded daily valid license counts across all brands and providers"
          points={validHistory.map(({ date, count }) => ({ date, value: count }))}
        />
      ),
    },
    {
      label: "Production sites",
      value: summary.production_sites.toLocaleString("en"),
      hint: scope,
    },
  ] as const;

  return <Stats items={items} />;
}
