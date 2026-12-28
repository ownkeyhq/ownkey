import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { BusySwap } from "../shared/BusySwap.tsx";
import { CopyButton } from "../shared/CopyButton.tsx";
import { ApiError } from "../shared/errors.ts";
import { type AccountAccess, api, type PurchaseLicense, type PurchaseLink } from "./api.ts";
import { BundleDownloads } from "./BundleDownloads.tsx";
import { InstructionText } from "./InstructionText.tsx";
import { testPurchaseNotice } from "./license-state.ts";
import { ProductLogo } from "./ProductLogo.tsx";

type Load =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "link"; purchase: PurchaseLink | null }
  | { kind: "license"; purchase: PurchaseLicense | null };

export function PurchaseView({
  brand,
  scope,
  access,
  endSession,
  signIn,
  accountUrl,
}: {
  brand: string;
  scope: string;
  access: AccountAccess | null;
  endSession: () => void;
  signIn: (reference: string) => ReactNode;
  accountUrl: string | null;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [busy, setBusy] = useState<string | null>(null);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const action = useRef<AbortController | null>(null);
  const loading = load.kind === "loading";

  useEffect(() => {
    if (!loading) return;
    let active = true;
    const request =
      access === null
        ? api
            .purchaseLink(brand, scope)
            .then(({ purchase }) => ({ kind: "link", purchase }) as const)
        : api
            .purchaseLicense(access, brand, scope)
            .then(({ purchase }) => ({ kind: "license", purchase }) as const);
    request.then(
      (result) => {
        if (active) setLoad(result);
      },
      (error: unknown) => {
        if (!active) return;
        if (access !== null && error instanceof ApiError && error.status === 401) endSession();
        else setLoad({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [brand, endSession, loading, scope, access]);

  useEffect(() => () => action.current?.abort(), []);

  const recheck = () => setLoad({ kind: "loading" });

  const download = async (productId?: string) => {
    if (action.current !== null || load.kind === "loading" || load.kind === "failed") return;
    const controller = new AbortController();
    action.current = controller;
    setBusy(productId ?? "single");
    setDownloadFailed(false);
    try {
      const url =
        load.kind === "license" && load.purchase !== null && access !== null
          ? (await api.downloadLink(access, load.purchase.id, productId)).url
          : load.kind === "link"
            ? productId === undefined
              ? load.purchase?.download_url
              : load.purchase?.bundle_downloads?.find((file) => file.product_id === productId)?.url
            : null;
      if (!url || controller.signal.aborted) return;
      const response = await fetch(url, {
        method: "HEAD",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (response.ok) location.assign(url);
      else {
        setDownloadFailed(true);
        recheck();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (access !== null && error instanceof ApiError && error.status === 401) endSession();
      else {
        setDownloadFailed(true);
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) recheck();
      }
    } finally {
      action.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  };

  if (load.kind === "loading") {
    return (
      <p role="status" className="muted" data-pending>
        Loading your purchase…
      </p>
    );
  }
  if (load.kind === "failed") {
    return (
      <section className="stack">
        <h1>
          Your purchase did not load. <span className="muted">The link still works.</span>
        </h1>
        <div>
          <button type="button" className="btn" onClick={recheck}>
            Try again
          </button>
        </div>
      </section>
    );
  }
  if (load.purchase === null) {
    return (
      <section className="stack">
        <h1>Your purchase</h1>
        <p className="muted">
          {load.kind === "license"
            ? "This purchase is unavailable with this sign-in. Sign out and use your purchase email."
            : "Open the original link from your purchase email."}
        </p>
      </section>
    );
  }

  const { product, bundle_downloads: bundle, version } = load.purchase;
  const available =
    load.kind === "link" ? load.purchase.state === "ready" : load.purchase.downloadable;
  if (load.kind === "link" && load.purchase.state === "expired") {
    return (
      <section className="raised-card stack">
        <h1>This download link expired.</h1>
        <p className="muted">Email links work for one hour. Sign in to get fresh downloads.</p>
        {signIn(load.purchase.reference)}
      </section>
    );
  }

  const keyVisible = load.purchase.key_visible === true;
  const key = load.kind === "license" && keyVisible ? load.purchase.key : undefined;
  const { install_html: install, activate_html: activate } = product;
  const showInstall =
    install && available && (bundle === null || bundle.some((file) => file.source === "included"));
  return (
    <section className="account-view">
      <div className="section-stack">
        <p className="muted small">Thank you for your purchase</p>
        <h1 className="wrap product-identity">
          <ProductLogo url={product.logo_url} />
          <span>
            {available ? (
              <>
                {product.name} is ready. <span className="muted">Here is how to set it up.</span>
              </>
            ) : (
              <>
                Your purchase. <span className="muted">{product.name}.</span>
              </>
            )}
          </span>
        </h1>
      </div>
      <ol className="list-card">
        <li className="list-row step-row">
          <span className="step-number" aria-hidden="true">
            1
          </span>
          <div>
            <h3>Download</h3>
            {available ? (
              bundle ? (
                <BundleDownloads
                  downloads={bundle}
                  heading="h3"
                  busy={busy}
                  disabled={busy !== null}
                  onDownload={download}
                />
              ) : (
                <div className="download-row">
                  <button
                    type="button"
                    className="btn btn-primary btn-large purchase-download"
                    disabled={busy !== null}
                    aria-busy={busy !== null || undefined}
                    onClick={() => download()}
                  >
                    <BusySwap busy={busy !== null} label="Preparing download…">
                      {`Download ${product.name}`}
                    </BusySwap>
                  </button>
                  {version && (
                    <span className="small muted">
                      Version <span className="mono">{version}</span>
                    </span>
                  )}
                </div>
              )
            ) : (
              <p role="status" className="notice">
                {load.purchase.test_purchase
                  ? testPurchaseNotice
                  : bundle
                    ? "The bundle downloads are currently unavailable."
                    : "The ZIP is currently unavailable."}
              </p>
            )}
            {downloadFailed && (
              <p role="status" className="muted small">
                The download did not start. Try again.
              </p>
            )}
            {!available && load.kind === "license" && (
              <button type="button" className="btn btn-small" onClick={recheck}>
                Check again
              </button>
            )}
            {!available && load.kind === "link" && !keyVisible && signIn(load.purchase.reference)}
          </div>
        </li>
        {showInstall && (
          <li className="list-row step-row">
            <span className="step-number" aria-hidden="true">
              2
            </span>
            <div>
              <h3>Install</h3>
              <InstructionText html={install} />
            </div>
          </li>
        )}
        {keyVisible && (load.kind === "link" || key !== undefined || activate) && (
          <li className="list-row step-row">
            <span className="step-number" aria-hidden="true">
              {showInstall ? 3 : 2}
            </span>
            <div>
              <h3>{activate ? "Activate" : "License key"}</h3>
              {activate && <InstructionText html={activate} />}
              {key !== undefined && (
                <div className="keybox">
                  <span className="mono">{key}</span>
                  <CopyButton value={key} />
                </div>
              )}
              {load.kind === "link" && (
                <>
                  <p className="muted">The key is in your purchase email.</p>
                  {available ? (
                    <details className="purchase-sign-in">
                      <summary>
                        Can't find the email?
                        <ChevronDown size={15} aria-hidden="true" className="disclosure-chevron" />
                      </summary>
                      {signIn(load.purchase.reference)}
                    </details>
                  ) : (
                    signIn(load.purchase.reference)
                  )}
                </>
              )}
            </div>
          </li>
        )}
      </ol>
      {accountUrl !== null && (
        <div className="spread purchase-footer">
          <p className="small muted">Find your purchases and receipts in your account.</p>
          <a className="btn" href={accountUrl} target="_top">
            Open your account
          </a>
        </div>
      )}
    </section>
  );
}
