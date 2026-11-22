import { Search01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useNavigate } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { ApiError, errorText } from "../../shared/errors.ts";
import { Truncate } from "../kit/index.ts";
import { useOp } from "../query.ts";
import { useBrandSelection } from "./brand.ts";

const groups = ["Customers", "Licenses", "Products"] as const;
type Result = {
  group: (typeof groups)[number];
  id: string;
  label: string;
  detail?: string;
  open: () => void;
};

function useDebounced(value: string) {
  const [settled, setSettled] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), 250);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

function maskKey(key: string) {
  return key.length > 4 ? `•••• ${key.slice(-4)}` : "••••";
}

export function Palette({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const { filter: brand, filterReady } = useBrandSelection();
  const [text, setText] = useState("");
  const [selected, setSelected] = useState<string>();
  const opener = useRef<HTMLElement | null>(null);
  const pending = useRef<(() => void) | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  const query = text.trim();
  const settled = useDebounced(query);
  const email = settled.toLowerCase();
  const exact = query === settled && query !== "";
  const canFindCustomer = settled.includes("@") && settled.length <= 320;
  const canFindLicense = settled.length <= 200;
  const customer = useOp("customers.find", { email }, { enabled: exact && canFindCustomer });
  const license = useOp("licenses.find", { key: settled }, { enabled: exact && canFindLicense });
  const products = useOp("products.list", brand ? { brand } : {}, { enabled: filterReady });
  const results: Result[] = [];
  const foundCustomer = exact && canFindCustomer && customer.data;
  if (foundCustomer)
    results.push({
      group: "Customers",
      id: foundCustomer.id,
      label: foundCustomer.email,
      ...(foundCustomer.name && { detail: foundCustomer.name }),
      open: () =>
        void navigate({
          to: "/customers",
          search: (previous) => ({ q: previous.q, id: foundCustomer.id }),
        }),
    });
  const foundLicense = exact && canFindLicense && license.data;
  if (foundLicense)
    results.push({
      group: "Licenses",
      id: foundLicense.id,
      label: maskKey(foundLicense.key),
      open: () =>
        void navigate({
          to: "/customers",
          search: { id: foundLicense.customer_id, tab: "licenses" },
        }),
    });
  if (query !== "") {
    const filter = query.toLowerCase();
    for (const product of products.data?.products ?? []) {
      if (
        !product.name.toLowerCase().includes(filter) &&
        !product.slug.toLowerCase().includes(filter)
      )
        continue;
      results.push({
        group: "Products",
        id: product.id,
        label: product.name,
        detail: product.slug,
        open: () => void navigate({ to: "/products", search: { id: product.id } }),
      });
    }
  }
  const index = Math.max(
    0,
    results.findIndex((result) => result.id === selected),
  );
  const active = results[index];
  const activeId = active ? `${listId}-${active.id}` : undefined;
  const searching =
    query !== "" &&
    (settled !== query ||
      (canFindCustomer && customer.isFetching) ||
      (canFindLicense && license.isFetching) ||
      products.isFetching);

  const lookupError =
    products.error ??
    [exact && canFindCustomer && customer.error, exact && canFindLicense && license.error].find(
      (error) => error && (!(error instanceof ApiError) || error.status !== 404),
    );

  function choose(result: Result | undefined) {
    if (!result) return;
    pending.current = result.open;
    onClose();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      choose(active);
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (results.length === 0) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next = (index + step + results.length) % results.length;
      setSelected(results[next]?.id);
      list.current?.querySelectorAll('[role="option"]')[next]?.scrollIntoView({ block: "nearest" });
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="ok-scrim fixed inset-0 z-50 bg-scrim" />
        <Dialog.Content
          className="ok-palette fixed top-[min(14vh,120px)] left-1/2 z-50 w-[calc(100%-32px)] max-w-[600px] -translate-x-1/2 overflow-hidden rounded-frame border border-border bg-frame outline-none max-[760px]:top-2 max-[760px]:w-[calc(100%-16px)]"
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            opener.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            event.preventDefault();
            field.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
            pending.current?.();
          }}
        >
          <Dialog.Title className="sr-only">Search</Dialog.Title>
          <div className="flex items-center gap-3 border-b border-border pr-3.5 pl-[18px] text-muted">
            <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={1.5} aria-hidden="true" />
            <input
              ref={field}
              role="combobox"
              aria-label="Find a customer, key or product"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={activeId}
              aria-autocomplete="list"
              placeholder="Find a customer, key or product"
              className="h-[52px] min-w-0 flex-1 text-[15px] text-fg outline-none placeholder:text-muted"
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setSelected(undefined);
              }}
              onKeyDown={onKeyDown}
            />
            <kbd className="max-[760px]:hidden">esc</kbd>
          </div>
          {query && !searching ? (
            lookupError ? (
              <p role="alert" className="ok-error px-4 py-4">
                {errorText(lookupError)}
              </p>
            ) : results.length === 0 ? (
              <p role="status" className="px-4 py-4 text-muted">
                Nothing found. Customers and keys need the exact email or key.
              </p>
            ) : null
          ) : null}
          <div
            ref={list}
            id={listId}
            role="listbox"
            aria-label="Results"
            aria-busy={searching || undefined}
            className="max-h-[min(380px,60vh)] overflow-y-auto px-1.5 pt-1 pb-2 empty:hidden"
          >
            {groups.map((group) => {
              const items = results.filter((result) => result.group === group);
              return items.length ? (
                <fieldset key={group}>
                  <legend className="pt-2.5 pr-2.5 pb-1 pl-2.5 text-xs text-muted">{group}</legend>
                  {items.map((result) => (
                    <button
                      key={result.id}
                      type="button"
                      tabIndex={-1}
                      id={`${listId}-${result.id}`}
                      role="option"
                      aria-selected={result === active}
                      className="flex w-full cursor-pointer items-center justify-between gap-4 rounded-lg px-2.5 py-2 text-left aria-selected:bg-hover"
                      onPointerMove={() => setSelected(result.id)}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => choose(result)}
                    >
                      <span
                        className={result.group === "Licenses" ? "min-w-0 font-mono" : "min-w-0"}
                      >
                        <Truncate>{result.label}</Truncate>
                      </span>
                      {result.detail ? (
                        <span
                          className="max-w-1/2 truncate text-[13px] text-muted"
                          title={result.detail}
                        >
                          {result.detail}
                        </span>
                      ) : null}
                    </button>
                  ))}
                </fieldset>
              ) : null;
            })}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
