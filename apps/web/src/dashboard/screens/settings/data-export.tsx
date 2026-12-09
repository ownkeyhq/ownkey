import { useRef, useState } from "react";
import { ApiError } from "../../../shared/errors.ts";
import { formatDateTime } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import { Page, Rows, useBusyAction, WriteButton } from "../../kit/index.ts";

export function DataExport() {
  const { busy, error, run } = useBusyAction();
  const requestId = useRef<string | null>(null);
  const [result, setResult] = useState<Output<"export.run"> | null>(null);

  async function createExport() {
    await run(async () => {
      requestId.current ??= crypto.randomUUID();
      try {
        setResult(await op("export.run", { run_id: requestId.current }));
        requestId.current = null;
      } catch (failure) {
        if (failure instanceof ApiError && failure.code === "expired") requestId.current = null;
        throw failure;
      }
    });
  }

  return (
    <Page title="Data export">
      <Rows
        items={[
          {
            label: "Seller data",
            value:
              "Download your catalog, customers, licenses, and payment history across all brands.",
            action: (
              <WriteButton busy={busy} busyLabel="Preparing…" onClick={() => void createExport()}>
                Create export
              </WriteButton>
            ),
          },
        ]}
      />
      {error ? (
        <p className="mt-3 wrap-anywhere text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div aria-live="polite">
        {result ? (
          <Rows
            items={[
              {
                label: "Download export",
                value: (
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <a href={result.json.dashboard_url} download>
                      JSON
                    </a>
                    <a href={result.csv.dashboard_url} download>
                      CSV ZIP
                    </a>
                  </div>
                ),
                help: `Available until ${formatDateTime(result.expires_at)}.`,
              },
            ]}
          />
        ) : null}
      </div>
    </Page>
  );
}
