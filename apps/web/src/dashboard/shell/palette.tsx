import { Search01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useNavigate } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Avatar } from "../../shared/Avatar.tsx";
import { errorText } from "../../shared/errors.ts";
import { formatMaskedKey } from "../../shared/format.ts";
import { Truncate } from "../kit/index.ts";
import { preloadCustomer, preloadLicense, preloadProduct } from "../preload.ts";
import { useOp } from "../query.ts";
import { useCustomerSearch } from "../screens/customers/index.tsx";
import { useBrandSelection } from "./brand.ts";

const groups = ["Customers", "Licenses", "Products"] as const;
type Result = {
  group: (typeof groups)[number];
  id: string;
  label: string;
  detail?: string;
  identity?: { name: string | null; email: string };
  preload: () => void;
  open: () => void;
};

export function Palette({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState("");
  const opener = useRef<HTMLElement | null>(null);
  const pending = useRef<(() => void) | null>(null);
  const field = useRef<HTMLInputElement>(null);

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
          className="ok-palette fixed top-[min(14vh,120px)] left-1/2 z-50 w-[calc(100%-32px)] max-w-[600px] -translate-x-1/2 overflow-hidden rounded-frame border border-border bg-frame outline-none"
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
          <SellerSearch
            field={field}
            text={text}
            onText={setText}
            onChoose={(action) => {
              pending.current = action;
              onClose();
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function SellerSearch({
  field,
  text,
  onText,
  onChoose,
  between,
}: {
  field?: RefObject<HTMLInputElement | null>;
  text: string;
  onText: (next: string) => void;
  onChoose: (action: () => void) => void;
  between?: ReactNode;
}) {
  const navigate = useNavigate();
  const { filter: brand, filterReady } = useBrandSelection();
  const [selected, setSelected] = useState<string>();
  const mobile = between !== undefined;
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();

  const query = text.trim();
  const lookup = useCustomerSearch(query);
  const products = useOp("products.list", brand ? { brand } : {}, { enabled: filterReady });
  const results: Result[] = [];
  const licenses: Result[] = [];
  for (const { customer, matched, license_id, license_key } of lookup.results ?? []) {
    if (license_id && license_key) {
      licenses.push({
        group: "Licenses",
        id: license_id,
        label: formatMaskedKey(license_key),
        detail: customer.email,
        preload: () => preloadLicense(license_id),
        open: () => void navigate({ to: "/licenses/$id", params: { id: license_id } }),
      });
    }
    if (matched === "email" || matched === "name") {
      results.push({
        group: "Customers",
        id: customer.id,
        label: customer.name || customer.email,
        identity: { name: customer.name, email: customer.email },
        ...(customer.name && { detail: customer.email }),
        preload: () => preloadCustomer(customer.id, brand),
        open: () =>
          void navigate({
            to: "/customers/$id",
            params: { id: customer.id },
            search: (previous) => ({ q: previous.q }),
          }),
      });
    }
  }
  results.push(...licenses);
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
        preload: () => preloadProduct(product.id),
        open: () => void navigate({ to: "/products/$id", params: { id: product.id } }),
      });
    }
  }
  const index = Math.max(
    0,
    results.findIndex((result) => result.id === selected),
  );
  const active = results[index];
  const activeId = active ? `${listId}-${active.id}` : undefined;
  const searching = lookup.searching || (query !== "" && products.isFetching);
  const lookupError = products.error ?? lookup.error;
  const showResults = !mobile || query !== "";

  const preload = searching ? undefined : active?.preload;
  const preloadActive = useRef(preload);
  useEffect(() => {
    preloadActive.current = preload;
  });
  const settledId = preload && active?.id;
  useEffect(() => {
    if (settledId) preloadActive.current?.();
  }, [settledId]);

  function choose(result: Result | undefined) {
    if (!result) return;
    onChoose(result.open);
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
    <>
      <div
        className={
          mobile
            ? "ok-mobile-search flex min-w-0 items-center gap-2 rounded-(--radius-pill) border border-border px-3 text-muted"
            : "flex items-center gap-3 border-b border-border pr-3.5 pl-[18px] text-muted"
        }
      >
        <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={1.5} aria-hidden="true" />
        <input
          ref={field}
          role="combobox"
          aria-label="Find a customer, key or product"
          aria-expanded={showResults}
          aria-controls={showResults ? listId : undefined}
          aria-activedescendant={activeId}
          aria-autocomplete="list"
          placeholder={mobile ? "Search" : "Find a customer, key or product"}
          className={
            mobile
              ? "h-9 min-w-0 flex-1 text-fg outline-none placeholder:text-muted"
              : "h-[52px] min-w-0 flex-1 text-[15px] text-fg outline-none placeholder:text-muted"
          }
          value={text}
          onChange={(event) => {
            onText(event.target.value);
            setSelected(undefined);
          }}
          onKeyDown={onKeyDown}
        />
        {mobile ? null : <kbd>esc</kbd>}
      </div>
      {between}
      {showResults && !searching ? (
        lookupError ? (
          <p role="alert" className="ok-error px-4 py-4">
            {errorText(lookupError)}
          </p>
        ) : results.length === 0 ? (
          <p role="status" className="wrap-anywhere px-4 py-4 text-muted">
            {mobile
              ? `No results for "${query}".`
              : query.length < 3
                ? "Type at least 3 characters to find customers and keys."
                : "Nothing found."}
          </p>
        ) : null
      ) : null}
      {showResults ? (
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
                      className={
                        result.group === "Licenses"
                          ? "min-w-0 font-mono"
                          : "flex min-w-0 items-center gap-2"
                      }
                    >
                      {result.identity ? <Avatar {...result.identity} size={22} /> : null}
                      <Truncate>{result.label}</Truncate>
                    </span>
                    {result.detail ? (
                      <Truncate className="max-w-1/2 text-[13px] text-muted">
                        {result.detail}
                      </Truncate>
                    ) : null}
                  </button>
                ))}
              </fieldset>
            ) : null;
          })}
        </div>
      ) : null}
    </>
  );
}
