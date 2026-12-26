import { hostedTiers } from "@ownkey/core/billing/tiers";
import { sparklineBucket } from "@ownkey/core/report-buckets";
import { Link } from "@tanstack/react-router";
import { TrendingDown, TrendingUp } from "lucide-react";
import { formatMoney } from "../../../shared/format.ts";
import type { OverviewChart, OverviewSummary } from "../../api.ts";
import { loadingStat, Stats, Truncate } from "../../kit/index.ts";
import { formatDates, formatDay, rollingPeriods } from "../../kit/period.ts";
import { StatSparkline } from "../../kit/sparkline.tsx";
import { cn } from "../../lib/utils.ts";

type Summary = OverviewSummary;
type Trend = { text: string; delta?: number; suffix?: string };

type Tier = Summary["valid_licenses"]["tier"];

const signedCount = new Intl.NumberFormat("en", { signDisplay: "always" });
/** What a report covers and compares with, in words for a rolling period, else in dates. */
export function spanWords(report: OverviewChart) {
  const rolling = rollingPeriods.find(({ value }) => value === report.period)?.label;
  return rolling
    ? { span: rolling, prior: rolling.replace("Last", "prior") }
    : {
        span: formatDates(report.from, report.to),
        prior: formatDates(report.previous_from, report.previous_to),
      };
}

const signed = ({ delta = 0, suffix = "" }: Trend) =>
  `${signedCount.format(delta).replace("-", "−")}${suffix}`;

/** A change that is not zero, in the color and with the icon of its direction. */
export function Delta({ trend }: { trend: Trend }) {
  const isUp = (trend.delta ?? 0) > 0;
  const Icon = isUp ? TrendingUp : TrendingDown;
  return (
    <span className={cn("whitespace-nowrap", isUp ? "text-ok" : "text-danger")}>
      <Icon size={14} className="mr-1 inline align-[-0.15em]" aria-hidden="true" />
      {signed(trend)}
    </span>
  );
}

/** The change comes first, because a narrow card cuts the end. */
function statHint(trend: Trend | undefined, details: string[] = []) {
  if (!trend && !details.length) return undefined;
  const change = trend?.delta ? signed(trend) : "";
  const words = [trend?.text, ...details].filter(Boolean).join(" · ");
  const title = `${change ? `${change} ` : ""}${words}`;
  return (
    <Truncate title={title} className="line-clamp-2 whitespace-normal">
      {trend?.delta ? (
        <>
          <Delta trend={trend} />{" "}
        </>
      ) : null}
      {words}
    </Truncate>
  );
}

export function change(current: number, previous: number, none = "No prior activity") {
  if (previous === 0) return current === 0 ? undefined : { text: none };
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
  validHistory,
  siteHistory,
  brand,
  hasProvider,
}: {
  summary: Summary;
  validHistory: History;
  siteHistory: History;
  brand: string | undefined;
  hasProvider: boolean;
}) {
  const bucket = sparklineBucket(summary.from, summary.to);
  const [main, ...others] = summary.revenue;
  const othersWithTransactions = others.filter(({ has_transactions }) => has_transactions);
  const revenueChange =
    main && statHint(change(main.amount, main.previous_amount, "No prior revenue"));
  const newLicenses = summary.new_licenses;
  const licenses = summary.valid_licenses;
  // The summary counts licenses and sites as of now, and a past period ends on its last day.
  const { ongoing } = summary;
  const validCount = ongoing ? licenses.count : validHistory?.at(-1)?.count;
  const siteCount = ongoing ? summary.production_sites : siteHistory?.at(-1)?.count;
  const valid = validCount?.toLocaleString("en") ?? "—";
  const scope = [
    ...(ongoing ? [] : [`On ${formatDay(summary.to)}`]),
    ...(hasProvider ? ["All providers"] : []),
  ];
  const sinceStart = (count: number | undefined, history: History): Trend | undefined => {
    // A single day has no earlier one to count from.
    const atStart = history && history.length > 1 ? history[0]?.count : undefined;
    if (count === undefined || atStart === undefined) return undefined;
    const delta = count - atStart;
    return { delta, text: `${delta === 0 ? "0 " : ""}since ${formatDay(summary.from)}` };
  };
  const items = [
    {
      label: "Revenue",
      value: main ? formatMoney(main.amount, main.currency) : "0",
      hint:
        revenueChange || othersWithTransactions.length ? (
          <>
            {revenueChange}
            {othersWithTransactions.map(({ amount, previous_amount, currency }) => {
              const trend = change(amount, previous_amount);
              return (
                <span key={currency} className="block">
                  {formatMoney(amount, currency)} {trend?.delta ? <Delta trend={trend} /> : null}
                </span>
              );
            })}
          </>
        ) : undefined,
      trend: main && (
        <StatSparkline
          color="var(--chart)"
          bucket={bucket}
          label="Revenue"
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
        <StatSparkline
          color="var(--series-new)"
          bucket={bucket}
          label="New licenses"
          points={newLicenses.daily.map(({ date, count }) => ({ date, value: count }))}
        />
      ),
    },
    {
      label: "Valid licenses",
      // The Licenses page lists today's.
      value: !ongoing ? (
        valid
      ) : (
        <Link
          to="/licenses"
          search={{ status: "valid" }}
          aria-label={`Valid licenses (${valid})`}
          className="rounded-sm hover:text-muted"
        >
          {valid}
        </Link>
      ),
      hint: statHint(sinceStart(validCount, validHistory), [
        ...scope,
        ...(ongoing ? [tierHint(licenses.tier, brand !== undefined)] : []),
      ]),
      trend: validHistory && (
        <StatSparkline
          color="var(--re-chart-violet)"
          bucket={bucket}
          label="Valid licenses"
          points={validHistory.map(({ date, count }) => ({ date, value: count }))}
        />
      ),
    },
    {
      label: "Production sites",
      value: siteCount?.toLocaleString("en") ?? "—",
      hint: statHint(sinceStart(siteCount, siteHistory), scope),
      trend: siteHistory && (
        <StatSparkline
          color="var(--re-chart-orange)"
          bucket={bucket}
          label="Production sites"
          points={siteHistory.map(({ date, count }) => ({ date, value: count }))}
        />
      ),
    },
  ] as const;

  return <Stats items={items} />;
}
