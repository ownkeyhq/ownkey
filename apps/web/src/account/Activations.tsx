import { useState } from "react";
import { HoldButton } from "../shared/HoldButton.tsx";
import { SiteFavicon } from "../shared/SiteFavicon.tsx";
import type { License } from "./api.ts";
import { activationUsage, siteLabel, usageText } from "./license-state.ts";

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const kindLabel = { production: "", staging: "Staging", local: "Local" };

function checked(iso: string) {
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86_400_000));
  return `Checked ${relative.format(-days, "day")}`;
}

export function Activations({
  license,
  noun,
  sharedUsage,
  busy,
  onDeactivate,
  onDone,
  errorFor,
}: {
  license: License;
  noun: "site" | "device";
  sharedUsage: boolean;
  busy: boolean;
  onDeactivate: (id: string) => Promise<boolean>;
  onDone: (id: string) => void;
  errorFor: (id: string) => string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const isSite = noun === "site";
  const { paidSites, devices, free } = activationUsage(license);
  const limit = license.activation_limit;
  const perProduct = license.bundle_downloads !== null;
  const used = paidSites + devices;
  const showUsage = !sharedUsage || isSite;
  const showFree = isSite && free > 0;
  const rows = isSite
    ? [...license.sites]
        .sort(
          (first, second) =>
            Number(second.kind === "production") - Number(first.kind === "production"),
        )
        .map((site) => ({
          id: site.id,
          label: siteLabel(site.site_url),
          site: site.site_url,
          detail:
            site.kind === "production"
              ? checked(site.last_seen_at)
              : `${kindLabel[site.kind]}${license.site_exemption ? ", free" : ""} · ${checked(site.last_seen_at)}`,
        }))
    : license.devices.map((device) => ({
        id: device.id,
        label: device.label,
        site: null,
        detail: [device.platform, checked(device.last_seen_at)].filter(Boolean).join(" · "),
      }));
  const visible = expanded ? rows : rows.slice(0, 10);
  const usage = usageText(
    used,
    limit,
    sharedUsage
      ? "paid activation"
      : isSite && license.site_exemption && limit !== null
        ? "production site"
        : noun,
    perProduct,
    ", no limit",
  );

  return (
    <section className="section-stack">
      <div className="spread activation-heading">
        <h2>{isSite ? "Sites" : "Devices"}</h2>
        {(showUsage || showFree) && (
          <div className="row small muted activation-usage">
            {showUsage && <span>{usage}</span>}
            {showFree && <span>{free} staging and local, free</span>}
            {showUsage && !perProduct && limit !== null && (
              <meter
                className="usage-meter"
                min={0}
                max={Math.max(1, limit)}
                value={used}
                data-full={used >= limit}
                aria-label={usage}
              />
            )}
          </div>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="small muted">
          No {noun}s yet.
          {license.product.activate_html && ` A ${noun} appears here after you activate the key.`}
        </p>
      ) : (
        <ul className="list-card activation-list">
          {visible.map((row) => (
            <li className="list-row" key={row.id}>
              <div className="spread activation-row">
                <div className={row.site === null ? undefined : "activation-site"}>
                  {row.site !== null && <SiteFavicon site={row.site} />}
                  <div>
                    <p id={`label-${row.id}`}>{row.label}</p>
                    <p className="small muted">{row.detail}</p>
                  </div>
                </div>
                <HoldButton
                  disabled={busy}
                  description={`label-${row.id}`}
                  onConfirm={() => onDeactivate(row.id)}
                  onDone={() => onDone(row.id)}
                />
              </div>
              {errorFor(row.id) && (
                <p className="error small activation-message" role="alert">
                  {errorFor(row.id)}
                </p>
              )}
            </li>
          ))}
          {rows.length > 10 && (
            <li className="list-row">
              <button
                type="button"
                className="btn-link show-all"
                aria-expanded={expanded}
                onClick={() => setExpanded((value) => !value)}
              >
                {expanded ? "Show fewer" : `Show all ${rows.length}`}
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
