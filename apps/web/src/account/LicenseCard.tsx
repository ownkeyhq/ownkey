import { useState } from "react";
import { CopyButton } from "../shared/CopyButton.tsx";
import { formatDate } from "../shared/format.ts";
import { type AccountAccess, api, type License } from "./api.ts";
import { BundleDownloads } from "./BundleDownloads.tsx";
import type { Page } from "./context.ts";

const statusWord = {
  valid: ["Valid", "status-ok"],
  expired: ["Expired", "status-warn"],
  disabled: ["Disabled", "status-danger"],
} as const;

const kindWord = { production: "Production", staging: "Staging", local: "Local" } as const;

type Action = "download" | "renew" | "manage" | `site:${string}` | `download:${string}`;
type Blocked = { url: string; label: string } | null;

export function LicenseCard({
  license,
  access,
  page,
  onChanged,
  onError,
}: {
  license: License;
  access: AccountAccess;
  page: Page;
  onChanged: () => void;
  onError: (error: unknown) => string;
}) {
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<Blocked>(null);

  const run = (action: Action, work: () => Promise<void>) => {
    setBusy(action);
    setError(null);
    setBlocked(null);
    work().then(
      () => setBusy(null),
      (failure: unknown) => {
        setBusy(null);
        setError(onError(failure));
      },
    );
  };

  const openTab = (url: string, label: string) => {
    const tab = window.open(url, "_blank");
    if (tab === null) setBlocked({ url, label });
    else tab.opener = null;
  };

  const [status, statusClass] = statusWord[license.status];
  const production = license.sites.filter((site) => site.kind === "production").length;
  const pastDue = license.renew_blocked_by === "past_due";
  const updatePayment = license.subscription?.status === "past_due";
  const hasActions =
    license.latest_version !== null ||
    license.renewable ||
    license.subscription?.manageable ||
    pastDue;

  return (
    <section className="panel license" aria-labelledby={`license-${license.id}`}>
      <div className="spread">
        <div>
          <h2 id={`license-${license.id}`} className="wrap">
            {license.product.name}
          </h2>
          <p className="muted wrap">
            {[
              license.plan.name,
              license.paid_until === null
                ? "Lifetime"
                : `Paid until ${formatDate(license.paid_until)}`,
              license.support_until === null
                ? null
                : `Support until ${formatDate(license.support_until)}`,
            ]
              .filter((part) => part !== null)
              .join(" · ")}
          </p>
          {license.subscription?.status === "paused" && (
            <p className="muted small">Subscription paused</p>
          )}
        </div>
        <span className={`status ${statusClass}`}>{status}</span>
      </div>

      <div className="keybox">
        <span className="mono">{license.key}</span>
        <CopyButton value={license.key} />
      </div>

      <div className="sites">
        <div className="spread sites-head">
          <h3>Sites</h3>
          {license.activation_limit !== null && (
            <span className="muted small">
              {production} of {license.activation_limit} sites
            </span>
          )}
        </div>
        {license.sites.length === 0 ? (
          <p className="muted small">
            No sites yet. The key activates on a site from the plugin's settings.
          </p>
        ) : (
          <ul className="site-list">
            {license.sites.map((site) => (
              <li key={site.id} className="spread site">
                <div>
                  <p className="wrap">{site.site_url}</p>
                  <p className="muted small">{kindWord[site.kind]}</p>
                </div>
                <button
                  type="button"
                  className="btn btn-small btn-danger"
                  disabled={busy !== null}
                  onClick={() =>
                    run(`site:${site.id}`, async () => {
                      await api.deactivateSite(access, site.id);
                      onChanged();
                    })
                  }
                >
                  {busy === `site:${site.id}` ? "Deactivating…" : "Deactivate"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {license.bundle_downloads && license.bundle_downloads.length > 0 && (
        <BundleDownloads
          downloads={license.bundle_downloads}
          heading="h3"
          busy={busy?.startsWith("download:") ? busy.slice("download:".length) : null}
          disabled={busy !== null}
          onDownload={(product) =>
            run(`download:${product}`, async () => {
              const { url } = await api.downloadLink(access, license.id, product);
              location.assign(url);
            })
          }
        />
      )}

      {hasActions && (
        <div className="row license-actions">
          {license.renewable && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy !== null}
              onClick={() =>
                run("renew", async () => {
                  const { url } = await api.renew(access, license.id);
                  if (page.embedded) openTab(url, "Open the checkout");
                  else location.assign(url);
                })
              }
            >
              {busy === "renew" ? "Opening…" : "Renew"}
            </button>
          )}
          {license.latest_version !== null && (
            <button
              type="button"
              className="btn"
              disabled={busy !== null}
              onClick={() =>
                run("download", async () => {
                  const { url } = await api.downloadLink(access, license.id);
                  location.assign(url);
                })
              }
            >
              <span className="wrap">
                {busy === "download" ? "Preparing…" : `Download ${license.latest_version}`}
              </span>
            </button>
          )}
          {license.subscription?.manageable && (
            <button
              type="button"
              className="btn"
              disabled={busy !== null}
              onClick={() =>
                run("manage", async () => {
                  const { url } = await api.manage(access, license.id, page.returnUrl);
                  openTab(
                    url,
                    updatePayment ? "Open the payment method page" : "Open the subscription page",
                  );
                })
              }
            >
              {busy === "manage"
                ? "Opening…"
                : updatePayment
                  ? "Update payment method"
                  : "Manage subscription"}
            </button>
          )}
          {pastDue && (
            <p className="warn small">
              The last payment failed.
              {updatePayment &&
                license.subscription?.manageable &&
                " Update the payment method to keep updates."}
            </p>
          )}
        </div>
      )}
      {error !== null && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      {blocked !== null && (
        <p className="small" role="status">
          The browser blocked a new tab.{" "}
          <a href={blocked.url} target="_blank" rel="noopener">
            {blocked.label}
          </a>
        </p>
      )}
    </section>
  );
}
