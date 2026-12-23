import { Menu01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Me } from "../api.ts";
import { SheetContent, SheetTitle } from "../components/ui/sheet.tsx";
import { READ_ONLY, RoleContext } from "../kit/index.ts";
import { queryClient } from "../query.ts";
import { useBrandSelection } from "./brand.ts";
import { Palette } from "./palette.tsx";
import { OrganizationScope, Sidebar, ThemeButton, Wordmark } from "./sidebar.tsx";

const narrowViewport = "(width < 760px)";
const sidebarLayout = "min-h-0 flex-col gap-4 overflow-y-auto px-3 pt-4 pb-3";

export function Shell({
  user,
  confirmed,
  children,
}: {
  user: Me;
  /** False while the role is only remembered from the last visit, which allows no writes. */
  confirmed: boolean;
  children: ReactNode;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mobileQuery, setMobileQuery] = useState("");
  const [mobilePanel, setMobilePanel] = useState<HTMLDivElement | null>(null);
  const mobileField = useRef<HTMLInputElement>(null);
  const mobileTrigger = useRef<HTMLButtonElement>(null);
  const pendingSearch = useRef<(() => void) | null>(null);
  const focusMobileSearch = useRef(false);
  const scroll = useRef<HTMLElement>(null);
  const section = useRouterState({
    select: (state) => state.matches.at(-1)?.routeId.replace(/\/\$id$/, ""),
  });
  const { requested, brands, selected } = useBrandSelection();
  const navigate = useNavigate();
  const readOnly = user.role === "support";
  const canWrite = confirmed && !readOnly;

  useEffect(() => {
    if (brands && requested !== undefined && !selected) {
      void navigate({
        to: ".",
        unsafeRelative: "path",
        search: (previous) => ({ ...previous, brand: undefined }),
        replace: true,
      });
    }
  }, [brands, requested, selected, navigate]);

  useEffect(() => {
    if (section) scroll.current?.scrollTo({ top: 0 });
  }, [section]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const refresh = (event: MessageEvent) => {
      if (event.data?.type !== "ownkey/notification") return;
      void queryClient.invalidateQueries({
        predicate: ({ queryKey: [key] }) =>
          typeof key === "string" && key.startsWith("notifications."),
      });
    };
    navigator.serviceWorker.addEventListener("message", refresh);
    return () => navigator.serviceWorker.removeEventListener("message", refresh);
  }, []);

  useEffect(() => {
    const media = matchMedia(narrowViewport);
    const closeOnWide = (event: MediaQueryListEvent) => {
      if (event.matches) setPaletteOpen(false);
      else setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (event.repeat) return;
        if (media.matches) {
          if (mobileField.current) mobileField.current.focus({ preventScroll: true });
          else {
            focusMobileSearch.current = true;
            setMenuOpen(true);
          }
        } else {
          setPaletteOpen((open) => !open);
        }
      }
    };
    const closeOnBack = () => setMenuOpen(false);
    media.addEventListener("change", closeOnWide);
    window.addEventListener("popstate", closeOnBack);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      media.removeEventListener("change", closeOnWide);
      window.removeEventListener("popstate", closeOnBack);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  function openPalette() {
    setPaletteOpen(true);
  }

  return (
    <RoleContext.Provider value={{ canWrite }}>
      <div className="sb-shell">
        <aside className={`sb-desktop border-r border-border bg-plate ${sidebarLayout}`}>
          <Sidebar user={user} onSearch={openPalette} />
        </aside>
        <Dialog.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <header className="sb-topbar items-center gap-2 border-b border-border px-4 py-2.5">
            <span className="mr-auto">
              <Wordmark />
            </span>
            <ThemeButton />
            <Dialog.Trigger asChild>
              <button
                type="button"
                className="grid size-9 cursor-pointer place-items-center rounded-input border border-border hover:bg-hover"
                ref={mobileTrigger}
                aria-label="Menu"
              >
                <HugeiconsIcon icon={Menu01Icon} size={18} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </Dialog.Trigger>
          </header>
          <SheetContent
            ref={setMobilePanel}
            className={`ok-mobile-menu right-auto left-0 w-[min(360px,calc(100%-16px))] border-r border-border bg-plate max-[640px]:w-[min(360px,calc(100%-16px))] ${sidebarLayout} px-4`}
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              if (!focusMobileSearch.current) return;
              focusMobileSearch.current = false;
              event.preventDefault();
              mobileField.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              setMobileQuery("");
              mobileTrigger.current?.focus({ preventScroll: true });
              const action = pendingSearch.current;
              pendingSearch.current = null;
              action?.();
            }}
            onEscapeKeyDown={(event) => {
              if (!mobileQuery) return;
              event.preventDefault();
              setMobileQuery("");
              mobileField.current?.focus({ preventScroll: true });
            }}
          >
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <Sidebar
              user={user}
              mobile={{
                field: mobileField,
                panel: mobilePanel,
                query: mobileQuery,
                onQuery: setMobileQuery,
                onChoose: (action) => {
                  pendingSearch.current = action;
                  setMenuOpen(false);
                },
                onClose: () => setMenuOpen(false),
              }}
            />
          </SheetContent>
        </Dialog.Root>
        <div className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] min-[760px]:grid-rows-[auto_minmax(0,1fr)]">
          <header className="hidden border-b border-border min-[760px]:block">
            <div className="mx-auto flex min-h-14 max-w-[1200px] items-center px-(--page-pad) py-2.5 [&>div]:w-full">
              <OrganizationScope name={user.seller_name} />
            </div>
          </header>
          <main ref={scroll} className="min-h-0 min-w-0 overflow-auto">
            {readOnly ? (
              <div className="border-b border-border">
                <p
                  role="note"
                  className="mx-auto max-w-[1200px] px-(--page-pad) py-2 text-[13px] text-muted max-[760px]:px-4"
                >
                  {READ_ONLY}
                </p>
              </div>
            ) : null}
            {children}
          </main>
        </div>
      </div>
      {paletteOpen ? <Palette onClose={() => setPaletteOpen(false)} /> : null}
    </RoleContext.Provider>
  );
}
