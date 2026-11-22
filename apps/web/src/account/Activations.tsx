import { useState } from "react";
import { HoldButton } from "../shared/HoldButton.tsx";
import type { License } from "./api.ts";
import { usageText } from "./license-state.ts";

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const kindLabel = { production: "", staging: "Staging, free", local: "Local, free" };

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
  const production = license.sites.filter((site) => site.kind === "production");
  const free = license.sites.filter((site) => site.kind !== "production");
  const limit = license.activation_limit;
  const used = production.length + license.devices.length;
  const showUsage = !sharedUsage || isSite;
  const showFree = isSite && free.length > 0;
  const rows = isSite
    ? [...production, ...free].map((site) => ({
        id: site.id,
        label: URL.parse(site.site_url)?.host || site.site_url,
        detail: [kindLabel[site.kind], checked(site.last_seen_at)].filter(Boolean).join(" · "),
      }))
    : license.devices.map((device) => ({
        id: device.id,
        label: device.label,
        detail: [device.platform, checked(device.last_seen_at)].filter(Boolean).join(" · "),
      }));
  const visible = expanded ? rows : rows.slice(0, 10);
  const usage = usageText(
    used,
    limit,
    sharedUsage ? "paid activation" : isSite && limit !== null ? "production site" : noun,
    ", no limit",
  );

  return (
    <section className="section-stack">
      <h2>{isSite ? "Sites" : "Devices"}</h2>
      {(showUsage || showFree) && (
        <div className="spread small muted">
          {showUsage && <span>{usage}</span>}
          {showFree && <span>{free.length} staging and local, free</span>}
        </div>
      )}
      {showUsage && limit !== null && (
        <meter
          className="usage-meter"
          min={0}
          max={Math.max(1, limit)}
          value={used}
          data-full={used >= limit}
          aria-label={usage}
        />
      )}
      <ul className="list-card">
        {visible.map((row) => (
          <li className="list-row" key={row.id}>
            <div className="spread activation-row">
              <div>
                <p id={`label-${row.id}`}>{row.label}</p>
                <p className="small muted">{row.detail}</p>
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
        {rows.length === 0 && <li className="list-row small muted">No {noun}s yet.</li>}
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
    </section>
  );
}
