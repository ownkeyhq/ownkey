import type { FormEvent, ReactNode } from "react";
import { Button, DrawerForm, useBusyAction, useDrawerView, WriteButton } from "../../kit/index.ts";

export function ActionForm({
  title,
  lead,
  submit,
  busyLabel = "Saving…",
  onSave,
  onSaved,
  children,
}: {
  title: string;
  lead?: ReactNode;
  submit: string;
  busyLabel?: string;
  onSave: (fields: FormData) => Promise<unknown>;
  onSaved?: () => void;
  children: (error: string | null) => ReactNode;
}) {
  const { back } = useDrawerView();
  const { busy, error, run } = useBusyAction();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const fields = new FormData(form);
    const result = await run(() => onSave(fields));
    if (result.ok) {
      onSaved?.();
      if (form.isConnected) back();
    }
  }

  return (
    <DrawerForm
      title={title}
      lead={lead}
      busy={busy}
      onSubmit={handleSubmit}
      footer={
        <div className="ml-auto flex flex-wrap gap-2">
          <Button onClick={back} disabled={busy}>
            Cancel
          </Button>
          <WriteButton type="submit" variant="primary" busy={busy} busyLabel={busyLabel}>
            {submit}
          </WriteButton>
        </div>
      }
    >
      {children(error)}
    </DrawerForm>
  );
}

export const nativeSelectClass =
  "min-h-10 w-full rounded-input border border-border bg-bg px-3 py-2 text-fg focus:border-fg focus:outline-none";
