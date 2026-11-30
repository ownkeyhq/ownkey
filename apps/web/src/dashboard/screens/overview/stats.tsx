import { hostedTiers } from "@ownkey/core/billing/tiers";
import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { OverviewSummary, ReportBasis } from "../../api.ts";
import { Stats, Truncate } from "../../kit/index.ts";
import { LinkedSparkline, SparklineGroup } from "../../kit/sparkline.tsx";
import { useOp } from "../../query.ts";
import { paymentPeriods } from "../payments/filters.ts";
import { formatRevenue, missingRevenue } from "../payments/net.ts";
import { reportLabels } from "../payments/report-basis.tsx";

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

export function OverviewStats({
  summary,
  basis,
  brand,
  hasProvider,
  color,
}: {
  summary: Summary;
  basis: ReportBasis;
  brand: string | undefined;
  hasProvider: boolean;
  color: string;
}) {
  const range = {
    from: summary.from.slice(0, 10),
    to: summary.to.slice(0, 10),
    ...(brand && { brand }),
  };
  const validHistory = useOp("overview.validLicenseHistory", range).data?.daily;
  const siteHistory = useOp("overview.productionSiteHistory", range).data?.daily;
  const [main, ...others] = summary.revenue;
  const coverage = main && missingRevenue(main.missing_count);
  const othersWithTransactions = others.filter(({ has_transactions }) => has_transactions);
  const revenueChange =
    main && main.previous_amount !== 0 && !main.missing_count && !main.previous_missing_count
      ? statHint(change(main.amount, main.previous_amount))
      : undefined;
  const dailyCoverage = new Map(main?.daily.map((day) => [day.date, day]));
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
      label: reportLabels[basis],
      value: main
        ? formatRevenue(main.amount, main.currency, main.known_count, main.missing_count)
        : "0",
      hint:
        coverage || revenueChange || othersWithTransactions.length ? (
          <>
            {coverage ? <span className="block">{coverage}</span> : revenueChange}
            {othersWithTransactions.map(({ amount, currency, missing_count, known_count }) => (
              <span key={currency} className="block">
                {known_count === 0 && missing_count > 0 ? `${currency} · ` : null}
                {formatRevenue(amount, currency, known_count, missing_count)}
                {missing_count > 0 ? ` · ${missingRevenue(missing_count)}` : null}
              </span>
            ))}
          </>
        ) : undefined,
      trend: main && (
        <LinkedSparkline
          {...sparkline}
          label={`Daily ${reportLabels[basis].toLowerCase()} in ${main.currency}`}
          points={main.daily.map(({ date, amount }) => ({ date, value: amount }))}
          format={(value, date) => {
            const point = dailyCoverage.get(date);
            const missing = point?.missing_count ?? 0;
            return [
              formatRevenue(value, main.currency, point?.known_count ?? 0, missing),
              missingRevenue(missing),
            ]
              .filter(Boolean)
              .join(" · ");
          }}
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
