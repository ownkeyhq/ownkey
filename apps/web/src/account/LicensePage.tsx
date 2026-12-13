import { parseAbsoluteUrl, withLicense } from "@ownkey/embed";
import { ArrowUpRight, Ellipsis, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { BusySwap } from "../shared/BusySwap.tsx";
import { CopyButton } from "../shared/CopyButton.tsx";
import { ApiError } from "../shared/errors.ts";
import { formatDate, formatMoney } from "../shared/format.ts";
import { Menu } from "../shared/Menu.tsx";
import { ProviderMark, providerName } from "../shared/provider-mark.tsx";
import { Status } from "../shared/Status.tsx";
import { Activations } from "./Activations.tsx";
import { type AccountAccess, api, type License, type ManagePage, type Release } from "./api.ts";
import { BundleDownloads } from "./BundleDownloads.tsx";
import type { Page } from "./context.ts";
import { InstructionText } from "./InstructionText.tsx";
import { licenseState, renewalUnavailable, renewalUnavailableCodes } from "./license-state.ts";
import { ProductLogo } from "./ProductLogo.tsx";
import type { RenewalPhase } from "./renewal-confirm.ts";

type Action =
  | "download"
  | "renew"
  | "manage"
  | `site:${string}`
  | `device:${string}`
  | `file:${string}`
  | `receipt:${string}`
  | `version:${string}`;
type Feedback =
  | { action: Action; kind: "error"; message: string }
  | { action: Action; kind: "status"; message: string }
  | { action: Action; kind: "blocked"; url: string; label: string }
  | { action: Action; kind: "unavailable" };
type Panel = "install" | "versions";
type ReleaseLoad =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; releases: Release[] };

const paymentKinds = { new: "Purchase", renewal: "Renewal", upgrade: "Upgrade" };

export function LicensePage({
  license,
  access,
  page,
  renewal,
  back,
  titleAside,
  onActivationRemoved,
  onRenewed,
  onError,
}: {
  license: License;
  access: AccountAccess;
  page: Page;
  renewal: RenewalPhase | null;
  back: ReactNode;
  titleAside: ReactNode;
  onActivationRemoved: (id: string) => void;
  onRenewed: () => void;
  onError: (error: unknown) => string;
}) {
  const [busy, setBusy] = useState<Action | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [releaseLoad, setReleaseLoad] = useState<ReleaseLoad>({ kind: "loading" });
  const action = useRef<Action | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelClose = useRef<HTMLButtonElement>(null);
  const panelTitle = useId();
  const alive = useRef(true);
  const [initialDevices] = useState(license.devices.length > 0);
  const [initialSites] = useState(license.sites.length > 0);
  const keyVisible = license.key_visible === true;
  const key = keyVisible ? license.key : undefined;
  const hasDevices = license.devices.length > 0 || (keyVisible && initialDevices);
  const hasSites = license.sites.length > 0 || (keyVisible && (initialSites || !hasDevices));

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function run(next: Action, work: () => Promise<void>) {
    if (action.current !== null) return false;
    action.current = next;
    setBusy(next);
    setFeedback(null);
    try {
      await work();
      return true;
    } catch (error) {
      setFeedback({ action: next, kind: "error", message: onError(error) });
      return false;
    } finally {
      action.current = null;
      setBusy(null);
    }
  }

  function openTab(url: string, label: string, source: Action) {
    if (!alive.current) return;
    const tab = window.open(url, "_blank");
    if (tab === null) setFeedback({ action: source, kind: "blocked", url, label });
    else tab.opener = null;
  }

  const subscription = license.subscription;
  const provider = subscription ? providerName(subscription.provider) : null;
  const state = licenseState(license, provider);
  const billedBy = state.providerLeft ? null : subscription;
  const licenseReturn =
    page.returnUrl !== null && parseAbsoluteUrl(page.returnUrl) !== null
      ? withLicense(page.returnUrl, license.id)
      : null;
  const manageReturn =
    licenseReturn !== null && licenseReturn.length <= 1000 ? licenseReturn : null;
  const canRenew = state.canRenew && renewal !== "confirming" && renewal !== "late";
  const bundle = license.bundle_downloads;
  const release = license.latest_release;
  const instructionSteps = [
    { label: "Install", html: license.product.install_html },
    { label: "Activate", html: keyVisible ? license.product.activate_html : null },
  ].filter((step) => step.html);
  const showDownload = release !== null;
  const showManage = billedBy?.manageable;
  const paymentPrimary = license.status !== "disabled" && state.updatePayment && showManage;
  const billingPrimary = state.renewPrimary || paymentPrimary;
  const renewPrice = license.renewal_price;
  const interval = license.plan.interval;
  const count = license.plan.interval_count;
  const period =
    interval === null ? "" : count === 1 ? ` a ${interval}` : ` every ${count} ${interval}s`;
  const renewLabel =
    renewPrice === null
      ? "Renew"
      : `Renew for ${formatMoney(renewPrice.amount, renewPrice.currency)}${period}`;

  useEffect(() => {
    if (panel === null) return;
    panelClose.current?.focus({ preventScroll: true });
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      setPanel(null);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [panel]);

  function closePanel() {
    setPanel(null);
    trigger.current?.focus({ preventScroll: true });
  }

  function loadReleases() {
    setReleaseLoad({ kind: "loading" });
    void api.releases(access, license.id).then(
      ({ releases }) => setReleaseLoad({ kind: "ready", releases }),
      (error: unknown) => setReleaseLoad({ kind: "error", message: onError(error) }),
    );
  }

  function download(source: Action, product?: string, version?: string) {
    void run(source, async () => {
      const { url } = await api.downloadLink(access, license.id, product, version);
      if (alive.current) location.assign(url);
    });
  }

  function actionFeedback(...sources: Action[]) {
    if (feedback === null || !sources.includes(feedback.action)) return null;
    if (feedback.kind === "status") {
      return (
        <p className="muted small" role="status">
          {feedback.message}
        </p>
      );
    }
    if (feedback.kind === "unavailable") return unavailableNote("small wrap");
    return feedback.kind === "error" ? (
      <p className="error small" role="alert">
        {feedback.message}
      </p>
    ) : (
      <p className="small" role="status">
        The browser blocked a new tab.{" "}
        <a href={feedback.url} target="_blank" rel="noopener noreferrer">
          {feedback.label}
        </a>
      </p>
    );
  }

  function unavailableNote(className: string) {
    return (
      <p className={className} role="status">
        {renewalUnavailable(license)}
        {page.supportUrl !== null && (
          <>
            {" "}
            <a href={page.supportUrl} target="_top">
              Contact support
            </a>{" "}
            to renew it.
          </>
        )}
      </p>
    );
  }

  function openReceipt(payment: string) {
    const source = `receipt:${payment}` as const;
    void run(source, async () => {
      const tab = window.open("about:blank", "_blank");
      if (tab !== null) tab.opener = null;
      try {
        const { url } = await api.receiptLink(access, payment);
        if (!alive.current) {
          tab?.close();
        } else if (tab === null || tab.closed) {
          setFeedback({ action: source, kind: "blocked", url, label: "Open receipt" });
        } else {
          tab.location.replace(url);
        }
      } catch (error) {
        tab?.close();
        if (!alive.current) return;
        if (!(error instanceof ApiError) || error.code !== "receipt_pending") throw error;
        setFeedback({ action: source, kind: "status", message: error.message });
      }
    });
  }

  const statePrimary =
    state.status === null
      ? null
      : canRenew && state.renewPrimary
        ? "renew"
        : paymentPrimary
          ? "manage"
          : null;

  function renewButton(primary: boolean) {
    const resume = state.resumePage;
    return (
      <button
        type="button"
        className={`btn${primary ? " btn-primary" : ""}`}
        disabled={busy !== null}
        aria-busy={busy === "renew" || undefined}
        onClick={() =>
          void run("renew", async () => {
            if (resume !== null) {
              const { url } = await api.manage(access, license.id, manageReturn, resume);
              openTab(url, "Open the payment method page", "renew");
              return;
            }
            let url: string;
            try {
              ({ url } = await api.renew(access, license.id));
            } catch (error) {
              if (!(error instanceof ApiError) || !renewalUnavailableCodes.has(error.code)) {
                throw error;
              }
              if (alive.current) setFeedback({ action: "renew", kind: "unavailable" });
              return;
            }
            if (page.embedded) openTab(url, "Open the checkout", "renew");
            else if (alive.current) location.assign(url);
          })
        }
      >
        <BusySwap busy={busy === "renew"} label="Opening…">
          {resume !== null ? `Renew in ${provider}` : renewLabel}
        </BusySwap>
      </button>
    );
  }

  function openManage(target: ManagePage) {
    void run("manage", async () => {
      const { url } = await api.manage(access, license.id, manageReturn, target);
      openTab(
        url,
        target === "cancel"
          ? "Open the cancellation page"
          : target === "update_payment" || state.updatePayment
            ? "Open the payment method page"
            : "Open the subscription page",
        "manage",
      );
    });
  }

  function manageButton(primary: boolean) {
    if (!subscription) return null;
    const pages = subscription.manage_pages;
    const [first] = pages;
    if (first === undefined) return null;
    const className = `btn${primary ? " btn-primary" : ""}`;
    const manageLabel = `Manage in ${provider}`;
    if (pages.length > 1 && !state.updatePayment) {
      const labels = {
        portal: manageLabel,
        update_payment: "Update payment method",
        cancel: "Cancel subscription",
      };
      return (
        <Menu
          role="menu"
          label={manageLabel}
          triggerClassName={className}
          disabled={busy !== null}
          trigger={
            <BusySwap busy={busy === "manage"} label="Opening…">
              <ProviderMark provider={subscription.provider} className="provider-mark" />
              {manageLabel}
            </BusySwap>
          }
          items={pages.map((target) => ({
            label: labels[target],
            onSelect: () => openManage(target),
          }))}
        />
      );
    }
    return (
      <button
        type="button"
        className={className}
        disabled={busy !== null}
        aria-busy={busy === "manage" || undefined}
        onClick={() => openManage(first)}
      >
        <BusySwap busy={busy === "manage"} label="Opening…">
          <ProviderMark provider={subscription.provider} className="provider-mark" />
          {state.updatePayment || first === "update_payment"
            ? "Update payment method"
            : manageLabel}
          <ArrowUpRight size={16} strokeWidth={1.75} aria-hidden="true" />
        </BusySwap>
      </button>
    );
  }

  const renewalStatus =
    renewal === "paid" && state.status?.tone === "danger"
      ? null
      : renewal === "paid"
        ? {
            tone: "ok" as const,
            label: "Renewed",
            text:
              license.paid_until === null
                ? "Renewed."
                : `Renewed until ${formatDate(license.paid_until)}.`,
          }
        : renewal === "late"
          ? {
              tone: "info" as const,
              label: "Processing",
              text: "Payment received. Your license will update within a few minutes.",
            }
          : renewal === "confirming"
            ? { tone: "info" as const, label: "Confirming", text: "Payment received, confirming…" }
            : null;
  const renewed = renewal === "paid" && renewalStatus !== null;
  useEffect(() => {
    if (renewed) onRenewed();
  }, [renewed, onRenewed]);

  const stateBlock =
    renewalStatus !== null ? (
      <div className="license-state">
        <div className="license-state-text">
          <Status tone={renewalStatus.tone}>{renewalStatus.label}</Status>
          <p className="wrap" role="status">
            {renewalStatus.text}
          </p>
        </div>
      </div>
    ) : (
      state.status !== null && (
        <div className="license-state">
          <div className="license-state-text">
            <Status tone={state.status.tone}>{state.status.label}</Status>
            {state.notice && <p className="wrap">{state.notice}</p>}
          </div>
          {statePrimary === "renew" && renewButton(true)}
          {statePrimary === "manage" && manageButton(true)}
          {statePrimary !== null && actionFeedback(statePrimary)}
        </div>
      )
    );

  const menuItems = [
    ...(showDownload && license.status === "valid"
      ? [
          {
            label: "All versions",
            onSelect: () => {
              setPanel("versions");
              loadReleases();
            },
          },
        ]
      : []),
    ...(instructionSteps.length > 0
      ? [{ label: "Installation steps", onSelect: () => setPanel("install") }]
      : []),
  ];
  const showActions =
    key !== undefined ||
    (bundle === null ? showDownload || menuItems.length > 0 : bundle.length > 0);
  const showPanel = panel !== null && (panel !== "install" || instructionSteps.length > 0);

  return (
    <div className="account-view">
      <div className="section-stack">
        {back && <div className="spread">{back}</div>}
        <div className="spread title-row">
          <div className="spread license-title">
            <h1 className="wrap product-identity" ref={title} tabIndex={-1}>
              <ProductLogo url={license.product.logo_url} />
              <span>
                {license.product.name}. <span className="muted">{license.plan.name}.</span>
              </span>
            </h1>
          </div>
          {titleAside}
        </div>
        {stateBlock}
      </div>

      <div className="stack license-panels" hidden={!showActions && !showPanel}>
        <section className="raised-card action-stack" hidden={!showActions}>
          {key !== undefined && (
            <div className="section-stack">
              <h2 className="small muted">License key</h2>
              <div className="keybox">
                <span className="mono">{key}</span>
                <CopyButton value={key} />
              </div>
            </div>
          )}
          {bundle !== null
            ? bundle.length > 0 && (
                <BundleDownloads
                  downloads={bundle}
                  heading="h3"
                  busy={busy?.startsWith("file:") ? busy.slice(5) : null}
                  disabled={busy !== null}
                  onDownload={(product) => download(`file:${product}`, product)}
                  feedback={(product) => actionFeedback(`file:${product}`)}
                />
              )
            : (showDownload || menuItems.length > 0) && (
                <div className="section-stack">
                  <div className="download-row">
                    {showDownload && (
                      <button
                        type="button"
                        className={`btn btn-large purchase-download${billingPrimary ? "" : " btn-primary"}`}
                        disabled={busy !== null}
                        aria-busy={busy === "download" || undefined}
                        onClick={() => download("download")}
                      >
                        <BusySwap busy={busy === "download"} label="Preparing…">
                          {`Download ${release.version}`}
                        </BusySwap>
                      </button>
                    )}
                    <div className="row download-extras">
                      {showDownload && (
                        <span className="muted small">
                          Released {formatDate(release.released_at)}
                        </span>
                      )}
                      {menuItems.length > 0 && (
                        <Menu
                          role="menu"
                          label="Download options"
                          triggerRef={trigger}
                          trigger={<Ellipsis size={16} strokeWidth={1.75} aria-hidden="true" />}
                          metadata={
                            showDownload && (
                              <>
                                <div>
                                  Version <span className="mono">{release.version}</span>
                                </div>
                                <div>Released {formatDate(release.released_at)}</div>
                              </>
                            )
                          }
                          items={menuItems}
                        />
                      )}
                    </div>
                  </div>
                  {actionFeedback("download")}
                </div>
              )}
        </section>
        {showPanel && (
          <section className="list-card" aria-labelledby={panelTitle}>
            <div className="spread list-row panel-heading">
              <h2 id={panelTitle}>{panel === "install" ? "Installation steps" : "All versions"}</h2>
              <button
                type="button"
                className="icon-button"
                aria-label={panel === "install" ? "Close installation steps" : "Close all versions"}
                ref={panelClose}
                onClick={closePanel}
              >
                <X size={16} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
            {panel === "install" ? (
              <ol className="list-rows">
                {instructionSteps.map(
                  ({ label, html }, index) =>
                    html && (
                      <li className="list-row step-row" key={label}>
                        <span className="step-number" aria-hidden="true">
                          {index + 1}
                        </span>
                        <div>
                          <h3>{label}</h3>
                          <InstructionText html={html} />
                        </div>
                      </li>
                    ),
                )}
              </ol>
            ) : releaseLoad.kind === "loading" ? (
              <p className="list-row muted small" role="status">
                Loading versions…
              </p>
            ) : releaseLoad.kind === "error" ? (
              <div className="list-row spread">
                <p className="error small" role="alert">
                  {releaseLoad.message}
                </p>
                <button type="button" className="btn btn-small" onClick={loadReleases}>
                  Try again
                </button>
              </div>
            ) : releaseLoad.releases.length === 0 ? (
              <p className="list-row muted small">No versions available.</p>
            ) : (
              <ul className="list-rows">
                {releaseLoad.releases.map((item, index) => (
                  <li key={item.version} className="list-row">
                    <div className="spread release-row">
                      <div>
                        <p className="row">
                          <span className="mono">{item.version}</span>
                          {index === 0 && (
                            <span className="muted small release-latest">Latest</span>
                          )}
                        </p>
                        <p className="muted small">
                          {formatDate(item.released_at)}
                          {item.notes_summary && ` · ${item.notes_summary}`}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn-small"
                        aria-label={`Download ${item.version}`}
                        disabled={busy !== null}
                        aria-busy={busy === `version:${item.version}` || undefined}
                        onClick={() => download(`version:${item.version}`, undefined, item.version)}
                      >
                        <BusySwap busy={busy === `version:${item.version}`} label="Preparing…">
                          Download
                        </BusySwap>
                      </button>
                    </div>
                    {actionFeedback(`version:${item.version}`)}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      {hasSites && (
        <Activations
          license={license}
          noun="site"
          sharedUsage={hasDevices}
          busy={busy !== null}
          emptyFocus={title}
          onDeactivate={(id) =>
            run(`site:${id}`, async () => {
              await api.deactivateSite(access, id);
            })
          }
          onDone={onActivationRemoved}
          errorFor={(id) =>
            feedback?.kind === "error" && feedback.action === `site:${id}` ? feedback.message : null
          }
        />
      )}
      {hasDevices && (
        <Activations
          license={license}
          noun="device"
          sharedUsage={hasSites}
          busy={busy !== null}
          emptyFocus={title}
          onDeactivate={(id) =>
            run(`device:${id}`, async () => {
              await api.deactivateDevice(access, id);
            })
          }
          onDone={onActivationRemoved}
          errorFor={(id) =>
            feedback?.kind === "error" && feedback.action === `device:${id}`
              ? feedback.message
              : null
          }
        />
      )}

      <section className="section-stack billing">
        <h2>Billing</h2>
        <p className="wrap">{state.billing}</p>
        {state.billingNotice && renewal === null && (
          <p className="billing-note small muted wrap">{state.billingNotice}</p>
        )}
        {state.renewalUnavailable &&
          feedback?.kind !== "unavailable" &&
          unavailableNote("billing-note small muted wrap")}
        {(billedBy || license.support_until) && (
          <div className="row small muted provider-line">
            {billedBy && (
              <>
                <span>Billed by</span>
                <ProviderMark provider={billedBy.provider} className="provider-mark" />
                <span>{provider}</span>
              </>
            )}
            {license.support_until && (
              <span>
                {billedBy ? "· " : ""}Support until {formatDate(license.support_until)}
              </span>
            )}
          </div>
        )}
        {((canRenew && statePrimary !== "renew") || (showManage && statePrimary !== "manage")) && (
          <div className="row">
            {canRenew && statePrimary !== "renew" && renewButton(state.renewPrimary)}
            {showManage && statePrimary !== "manage" && manageButton(Boolean(paymentPrimary))}
          </div>
        )}
        {actionFeedback(...(["renew", "manage"] as const).filter((item) => item !== statePrimary))}
      </section>

      <section className="section-stack">
        <h2>Payments</h2>
        <ul className="list-card">
          {license.payments.length === 0 && (
            <li className="list-row muted small">No payments yet.</li>
          )}
          {license.payments.map((payment) => {
            const source = `receipt:${payment.id}` as const;
            const paid = formatDate(payment.paid_at);
            const receiptLabel = `Receipt for ${paymentKinds[payment.kind].toLowerCase()} on ${paid}`;
            const receiptContent = (
              <>
                <BusySwap busy={busy === source} label="Opening…">
                  <ProviderMark className="provider-mark" provider={payment.provider} />
                  Receipt
                  <ArrowUpRight size={14} aria-hidden="true" />
                </BusySwap>
              </>
            );
            return (
              <li key={payment.id} className="list-row payment-row">
                <div className="spread">
                  <div>
                    <p>{paid}</p>
                    <p className="small muted">
                      {paymentKinds[payment.kind]}
                      <span aria-hidden="true">{" · "}</span>
                      {providerName(payment.provider)}
                    </p>
                  </div>
                  <div className="payment-actions">
                    <p className="payment-amount">
                      {formatMoney(payment.amount, payment.currency)}
                      {payment.refunded_amount > 0 && (
                        <span className="muted small payment-refund">
                          Refund {formatMoney(payment.refunded_amount, payment.currency)}
                        </span>
                      )}
                    </p>
                    {payment.receipt === "stored" && payment.receipt_url && (
                      <a
                        className="btn btn-small btn-ghost"
                        href={payment.receipt_url}
                        aria-label={receiptLabel}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {receiptContent}
                      </a>
                    )}
                    {payment.receipt === "on_request" && (
                      <button
                        className="btn btn-small btn-ghost"
                        type="button"
                        aria-label={receiptLabel}
                        aria-busy={busy === source}
                        disabled={busy !== null}
                        onClick={() => openReceipt(payment.id)}
                      >
                        {receiptContent}
                      </button>
                    )}
                  </div>
                </div>
                {actionFeedback(source)}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
