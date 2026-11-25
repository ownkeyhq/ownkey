import { Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ReactNode } from "react";
import { formatDate, fractionDigits } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Stats } from "../../kit/index.ts";
import { paymentPeriods } from "../payments/filters.ts";

type Summary = Output<"overview.summary">;

const tiers = {
  start: { name: "Start", limit: "500" },
  grow: { name: "Grow", limit: "2,500" },
  pro: { name: "Pro", limit: "10,000" },
  scale: { name: "Scale", limit: "40,000" },
};

const signedCount = new Intl.NumberFormat("en", { signDisplay: "always" });
const listFormat = new Intl.ListFormat("en-GB", { type: "conjunction" });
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

function formatWholeMoney(amount: number, currency: string) {
  const decimal = `${amount}e-${fractionDigits(currency)}` as Intl.StringNumericLiteral;
  return new Intl.NumberFormat("en", {
    style: "currency",
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(decimal);
}

function Trend({
  delta,
  suffix,
  children,
}: {
  delta: number;
  suffix?: string;
  children: ReactNode;
}) {
  if (!delta) return <>{children}</>;
  const Arrow = delta > 0 ? ArrowUp : ArrowDown;
  return (
    <>
      <span
        className={
          delta > 0
            ? "inline-flex items-center gap-0.5 text-ok"
            : "inline-flex items-center gap-0.5 text-danger"
        }
      >
        <Arrow size={12} aria-hidden="true" />
        {signedCount.format(delta).replace("-", "−")}
        {suffix}
      </span>
      {children}
    </>
  );
}

function change(current: number, previous: number, period: string) {
  if (previous === 0) return current === 0 ? null : `None in the previous ${period}`;
  const difference = ((current - previous) / Math.abs(previous)) * 100;
  const percent = Math.sign(difference) * Math.round(Math.abs(difference));
  if (percent === 0) return `Same as the previous ${period}`;
  return <Trend delta={percent} suffix="%">{` from the previous ${period}`}</Trend>;
}

export function hasRevenueActivity({ amount, daily }: Summary["revenue"][number]) {
  return amount !== 0 || daily.some((day) => day.amount !== 0);
}

function tierHint(tier: Summary["valid_licenses"]["tier"], hasBrand: boolean) {
  if (tier === "above_scale")
    return hasBrand ? "Account above the Scale tier" : "Above the Scale tier";
  const { name, limit } = tiers[tier];
  return hasBrand ? `Account on the ${name} tier` : `${name} tier, up to ${limit}`;
}

export function OverviewStats({
  summary,
  hasBrand,
  hasProvider,
}: {
  summary: Summary;
  hasBrand: boolean;
  hasProvider: boolean;
}) {
  const [main, ...others] = summary.revenue;
  const period = periodWords(summary.period);
  const revenueChange = main && change(main.amount, main.previous_amount, period);
  const moreRevenue = others
    .filter(hasRevenueActivity)
    .map(({ amount, currency }) => formatWholeMoney(amount, currency));
  const licenses = summary.valid_licenses;
  const valid = licenses.count.toLocaleString("en");
  const allProviders = hasProvider ? <div>All providers</div> : null;

  return (
    <Stats
      items={[
        {
          label: "Revenue",
          value: main ? formatWholeMoney(main.amount, main.currency) : "0",
          hint:
            revenueChange || moreRevenue.length ? (
              <>
                {revenueChange ? <div>{revenueChange}</div> : null}
                {moreRevenue.length ? <div>Also {listFormat.format(moreRevenue)}</div> : null}
              </>
            ) : undefined,
        },
        {
          label: "New licenses",
          value: summary.new_licenses.count.toLocaleString("en"),
          hint: change(summary.new_licenses.count, summary.new_licenses.previous_count, period),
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
          hint: (
            <>
              {allProviders}
              {licenses.at_period_start === null ? null : (
                <div>
                  <Trend delta={licenses.count - licenses.at_period_start}>
                    {licenses.count === licenses.at_period_start ? "0 " : " "}since{" "}
                    <time dateTime={summary.from.slice(0, 10)} title={formatDate(summary.from)}>
                      {formatShortDate(summary.from)}
                    </time>
                  </Trend>
                </div>
              )}
              <div>{tierHint(licenses.tier, hasBrand)}</div>
            </>
          ),
        },
        {
          label: "Production sites",
          value: summary.production_sites.toLocaleString("en"),
          hint: allProviders,
        },
      ]}
    />
  );
}
