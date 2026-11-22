import { type ReactNode, useEffect, useRef, useState } from "react";
import { CopyButton } from "../shared/CopyButton.tsx";
import { ApiError } from "../shared/errors.ts";
import { api, type PurchaseLicense, type PurchaseLink } from "./api.ts";
import { BundleDownloads } from "./BundleDownloads.tsx";

type Load =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "link"; purchase: PurchaseLink | null }
  | { kind: "license"; purchase: PurchaseLicense | null };

const install = {
  plugin:
    "In WordPress, go to Plugins → Add New Plugin → Upload Plugin. Upload the ZIP and activate the plugin.",
  theme: "Open your site's theme settings, upload the ZIP, and activate the theme.",
  app: "Unzip the download and follow the product’s installation instructions.",
};

export function PurchaseView({
  brand,
  scope,
  token,
  endSession,
  signIn,
}: {
  brand: string;
  scope: string;
  token: string | null;
  endSession: () => void;
  signIn: (reference: string, secondary: boolean) => ReactNode;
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
      token === null
        ? api
            .purchaseLink(brand, scope)
            .then(({ purchase }) => ({ kind: "link", purchase }) as const)
        : api
            .purchaseLicense(token, brand, scope)
            .then(({ purchase }) => ({ kind: "license", purchase }) as const);
    request.then(
      (result) => {
        if (active) setLoad(result);
      },
      (error: unknown) => {
        if (!active) return;
        if (token !== null && error instanceof ApiError && error.status === 401) endSession();
        else setLoad({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, [brand, endSession, loading, scope, token]);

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
        load.kind === "license" && load.purchase !== null && token !== null
          ? (await api.downloadLink(token, load.purchase.id, productId)).url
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
      if (token !== null && error instanceof ApiError && error.status === 401) endSession();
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
      <p role="status" className="muted">
        Loading your purchase…
      </p>
    );
  }
  if (load.kind === "failed") {
    return (
      <section className="stack">
        <h1>Your purchase</h1>
        <p role="status">Your purchase did not load.</p>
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

  const product = load.purchase.product;
  const bundle = load.purchase.bundle_downloads;
  const available =
    load.kind === "link" ? load.purchase.state === "ready" : load.purchase.downloadable;
  return (
    <section className="stack">
      <h1 className="wrap">{product.name}</h1>
      {available ? (
        <div>
          {bundle ? (
            <BundleDownloads
              downloads={bundle}
              heading="h2"
              busy={busy}
              disabled={busy !== null}
              onDownload={download}
            />
          ) : (
            <button
              type="button"
              className="btn btn-primary purchase-download"
              disabled={busy !== null}
              onClick={() => download()}
            >
              {busy ? "Preparing download…" : `Download ${product.name}`}
            </button>
          )}
          {downloadFailed && (
            <p role="status" className="muted">
              The download did not start. Try again.
            </p>
          )}
        </div>
      ) : (
        <p role="status" className="notice">
          {load.kind === "link" && load.purchase.state === "expired"
            ? "This download link expired."
            : bundle
              ? "The bundle downloads are currently unavailable."
              : "The ZIP is currently unavailable."}
        </p>
      )}
      {available && (bundle === null || bundle.some((file) => file.source === "included")) && (
        <div>
          <h2>Install</h2>
          <p className="muted">{install[product.kind]} If asked, enter your license key.</p>
        </div>
      )}
      {load.kind === "license" ? (
        <>
          <div>
            <h2>License key</h2>
            <div className="keybox">
              <span className="mono">{load.purchase.key}</span>
              <CopyButton value={load.purchase.key} />
            </div>
          </div>
          {!available && (
            <div>
              <button type="button" className="btn" onClick={recheck}>
                Check again
              </button>
            </div>
          )}
        </>
      ) : available ? (
        <details className="purchase-sign-in">
          <summary>Find your license key</summary>
          {signIn(load.purchase.reference, true)}
        </details>
      ) : (
        signIn(load.purchase.reference, false)
      )}
    </section>
  );
}
