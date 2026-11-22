import { Link } from "@tanstack/react-router";
import { formatDate, fractionDigits } from "../../../shared/format.ts";
import type { Output } from "../../api.ts";
import { Stats } from "../../kit/index.ts";
import { paymentPeriods } from "../payments/filters.ts";

type Summary = Output<"overview.summary">;

const tiers = {
  start: "Start tier, up to 500",
  grow: "Grow tier, up to 2,500",
  pro: "Pro tier, up to 10,000",
  scale: "Scale tier, up to 40,000",
  above_scale: "Above the Scale tier",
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

function change(current: number, previous: number, period: string) {
  if (previous === 0) return current === 0 ? null : `None in the previous ${period}`;
  const difference = ((current - previous) / Math.abs(previous)) * 100;
  const percent = Math.sign(difference) * Math.round(Math.abs(difference));
  if (percent === 0) return `Same as the previous ${period}`;
  return `${signedCount.format(percent).replace("-", "−")}% from the previous ${period}`;
}

export function OverviewStats({
  summary,
  hasProvider,
}: {
  summary: Summary;
  hasProvider: boolean;
}) {
  const [main, ...others] = summary.revenue;
  const period = periodWords(summary.period);
  const revenueChange = main && change(main.amount, main.previous_amount, period);
  const moreRevenue = others.map(({ amount, currency }) => formatWholeMoney(amount, currency));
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
                  {signedCount.format(licenses.count - licenses.at_period_start).replace("-", "−")}{" "}
                  since{" "}
                  <time dateTime={summary.from.slice(0, 10)} title={formatDate(summary.from)}>
                    {formatShortDate(summary.from)}
                  </time>
                </div>
              )}
              <div>{tiers[licenses.tier]}</div>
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
