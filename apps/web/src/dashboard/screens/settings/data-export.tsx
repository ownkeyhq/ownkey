import { type ReactNode, useRef, useState } from "react";
import { ApiError } from "../../../shared/errors.ts";
import { formatDateTime } from "../../../shared/format.ts";
import { type Output, op } from "../../api.ts";
import { Button } from "../../components/ui/button.tsx";
import { Page, useBusyAction, WriteButton } from "../../kit/index.ts";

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
      <div className="border-y border-border">
        <ExportRow
          title="Seller data"
          text="Catalog, customers, licenses and payment history across all brands."
        >
          <WriteButton busy={busy} busyLabel="Preparing…" onClick={() => void createExport()}>
            Create export
          </WriteButton>
        </ExportRow>
        <div aria-live="polite">
          {result ? (
            <div className="border-t border-border">
              <ExportRow
                title="Export is ready"
                text={`Available until ${formatDateTime(result.expires_at)}.`}
              >
                <Button className="hover:bg-subtle" asChild>
                  <a href={result.json.dashboard_url} download>
                    Download JSON
                  </a>
                </Button>
                <Button className="hover:bg-subtle" asChild>
                  <a href={result.csv.dashboard_url} download>
                    Download CSV
                  </a>
                </Button>
              </ExportRow>
            </div>
          ) : null}
        </div>
      </div>
      {error ? (
        <p className="ok-error mt-3 wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
    </Page>
  );
}

function ExportRow({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3 py-4">
      <div className="min-w-0 flex-[1_1_320px]">
        <h2>{title}</h2>
        <p className="mt-0.5 text-muted">{text}</p>
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </div>
  );
}
