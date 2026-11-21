import type { BundleDownload } from "./api.ts";

export function BundleDownloads({
  downloads,
  busy,
  disabled,
  onDownload,
}: {
  downloads: BundleDownload[];
  busy: string | null;
  disabled: boolean;
  onDownload: (product: string) => void;
}) {
  return (
    <ul className="download-list" aria-label="Included downloads">
      {downloads.map((file) => (
        <li key={file.product_id} className="spread download-item">
          <div>
            <p className="wrap">{file.name}</p>
            <p className="muted small wrap">{file.filename}</p>
          </div>
          <button
            type="button"
            className="btn purchase-download"
            aria-label={`Download ${file.name}`}
            disabled={disabled}
            onClick={() => onDownload(file.product_id)}
          >
            {busy === file.product_id ? "Preparing…" : "Download"}
          </button>
        </li>
      ))}
    </ul>
  );
}
