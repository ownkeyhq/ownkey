import type { ReactNode } from "react";
import type { BundleDownload } from "./api.ts";

export function BundleDownloads({
  downloads,
  heading: Heading,
  busy,
  disabled,
  onDownload,
  feedback,
}: {
  downloads: BundleDownload[];
  heading: "h2" | "h3";
  busy: string | null;
  disabled: boolean;
  onDownload: (product: string) => void;
  feedback?: (product: string) => ReactNode;
}) {
  const groups = [
    { title: "Included products", files: downloads.filter((file) => file.source === "included") },
    { title: "Bundle files", files: downloads.filter((file) => file.source === "bundle") },
  ].filter((group) => group.files.length > 0);
  return (
    <div className="download-groups">
      {groups.map((group) => (
        <div key={group.title}>
          <div className="section-stack">
            <Heading>{group.title}</Heading>
          </div>
          <ul className="list-rows" aria-label={group.title}>
            {group.files.map((file) => {
              const included = file.source === "included";
              const label = included ? file.name : file.filename;
              return (
                <li key={file.product_id} className="list-row download-item">
                  <div className="spread">
                    <div>
                      <p className="wrap">{label}</p>
                      <p className="muted small wrap">
                        {included ? file.filename : `Version ${file.version}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-small purchase-download"
                      aria-label={`Download ${label}`}
                      disabled={disabled}
                      onClick={() => onDownload(file.product_id)}
                    >
                      {busy === file.product_id ? "Preparing…" : "Download"}
                    </button>
                  </div>
                  {feedback?.(file.product_id)}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}
