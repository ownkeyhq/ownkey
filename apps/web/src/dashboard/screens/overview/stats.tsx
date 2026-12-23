import { hostedTiers } from "@ownkey/core/billing/tiers";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import { formatMoney } from "../../../shared/format.ts";
import type { OverviewSummary } from "../../api.ts";
import { loadingStat, Stats, Truncate } from "../../kit/index.ts";
import { LinkedSparkline, SparklineGroup } from "../../kit/sparkline.tsx";
import { cn } from "../../lib/utils.ts";
import { paymentPeriods } from "../payments/filters.ts";

type Summary = OverviewSummary;
type Trend = { text: string; delta?: number; suffix?: string };

type Tier = Summary["valid_licenses"]["tier"];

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

function tierHint(tier: Tier, hasBrand: boolean) {
  if (tier === "custom") {
    const top = Math.max(...Object.values(hostedTiers).map((t) => t.licenses)).toLocaleString("en");
    return hasBrand ? "Account on the Custom tier" : `Custom tier >${top}`;
  }
  const { name, licenses } = hostedTiers[tier];
  return hasBrand
    ? `Account on the ${name} tier`
    : `${name} tier ≤${licenses.toLocaleString("en")}`;
}

export function OverviewLoading() {
  // On a phone two cards share a row, and the hints of the first two take one line.
  const stat = (label: string, hint = "h-[39px]") => ({
    ...loadingStat(label),
    hint: <span className={cn("block", hint)} />,
  });
  const oneLine = "h-[39px] max-[760px]:h-5";
  return (
    <>
      <span role="status" className="ok-skeleton sr-only">
        Loading overview…
      </span>
      <div aria-hidden="true">
        <Stats
          items={[
            stat("Revenue", oneLine),
            stat("New licenses", oneLine),
            stat("Valid licenses"),
            stat("Production sites"),
          ]}
        />
        <div className="h-[377px] rounded-frame border border-border" />
      </div>
    </>
  );
}

type History = { date: string; count: number }[] | undefined;

export function OverviewStats({
  summary,
  validHistory: validDays,
  siteHistory: siteDays,
  brand,
  hasProvider,
  color,
}: {
  summary: Summary;
  validHistory: History;
  siteHistory: History;
  brand: string | undefined;
  hasProvider: boolean;
  color: string;
}) {
  // The histories load beside the summary, so one of them can still cover the previous period.
  const ofPeriod = (days: History) =>
    days?.[0]?.date === summary.from.slice(0, 10) ? days : undefined;
  const validHistory = ofPeriod(validDays);
  const siteHistory = ofPeriod(siteDays);
  const [main, ...others] = summary.revenue;
  const othersWithTransactions = others.filter(({ has_transactions }) => has_transactions);
  const revenueChange =
    main && main.previous_amount !== 0 && !main.missing_count && !main.previous_missing_count
      ? statHint(change(main.amount, main.previous_amount))
      : undefined;
  const newLicenses = summary.new_licenses;
  const licenses = summary.valid_licenses;
  const valid = licenses.count.toLocaleString("en");
  const scope = hasProvider ? "All providers" : undefined;
  const atStart = validHistory?.[0]?.count;
  const validDelta = atStart === undefined ? undefined : licenses.count - atStart;
  const validChange =
    validDelta === undefined
      ? undefined
      : {
          delta: validDelta,
          text: `${validDelta === 0 ? "0 " : ""}since ${formatShortDate(summary.from)}`,
        };
  const sparkline = { from: summary.from, to: summary.to, color };
  const count = (noun: string) => (value: number) => `${value.toLocaleString("en")} ${noun}`;
  const items = [
    {
      label: "Revenue",
      value: main ? formatMoney(main.amount, main.currency) : "0",
      hint:
        revenueChange || othersWithTransactions.length ? (
          <>
            {revenueChange}
            {othersWithTransactions.map(({ amount, currency }) => (
              <span key={currency} className="block">
                {formatMoney(amount, currency)}
              </span>
            ))}
          </>
        ) : undefined,
      trend: main && (
        <LinkedSparkline
          {...sparkline}
          label={`Daily revenue in ${main.currency}`}
          points={main.daily.map(({ date, amount }) => ({ date, value: amount }))}
          format={(value) => formatMoney(value, main.currency)}
        />
      ),
    },
    {
      label: "New licenses",
      value: newLicenses.count.toLocaleString("en"),
      hint: statHint(change(newLicenses.count, newLicenses.previous_count)),
      trend: (
        <LinkedSparkline
          {...sparkline}
          label="Daily new license counts"
          points={newLicenses.daily.map(({ date, count }) => ({ date, value: count }))}
          format={count("new licenses")}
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
      hint: statHint(validChange, [tierHint(licenses.tier, brand !== undefined)], scope),
      trend: validHistory && (
        <LinkedSparkline
          {...sparkline}
          label="Daily valid license counts"
          points={validHistory.map(({ date, count }) => ({ date, value: count }))}
          format={count("valid")}
        />
      ),
    },
    {
      label: "Production sites",
      value: summary.production_sites.toLocaleString("en"),
      hint: scope,
      trend: siteHistory && (
        <LinkedSparkline
          {...sparkline}
          label="Daily production site counts"
          points={siteHistory.map(({ date, count }) => ({ date, value: count }))}
          format={count("production sites")}
        />
      ),
    },
  ] as const;

  return (
    <SparklineGroup>
      <Stats items={items} />
    </SparklineGroup>
  );
}
