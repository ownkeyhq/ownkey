import { Menu01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Dialog } from "radix-ui";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Me } from "../api.ts";
import { SheetContent, SheetTitle } from "../components/ui/sheet.tsx";
import { READ_ONLY, RoleContext } from "../kit/index.ts";
import { useBrandSelection } from "./brand.ts";
import { Palette } from "./palette.tsx";
import { Sidebar, Wordmark } from "./sidebar.tsx";

const narrowViewport = "(width < 760px)";
const sidebarLayout = "min-h-0 flex-col gap-4 overflow-y-auto px-3 pt-4 pb-3";

export function Shell({ user, children }: { user: Me; children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const scroll = useRef<HTMLElement>(null);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { requested, brands, selected } = useBrandSelection();
  const navigate = useNavigate();
  const canWrite = user.role !== "support";

  useEffect(() => {
    if (brands && requested !== undefined && !selected) {
      void navigate({
        to: ".",
        search: (previous) => ({ ...previous, brand: undefined }),
        replace: true,
      });
    }
  }, [brands, requested, selected, navigate]);

  useEffect(() => {
    if (pathname) scroll.current?.scrollTo({ top: 0 });
  }, [pathname]);

  useEffect(() => {
    const media = matchMedia(narrowViewport);
    const closeOnWide = (event: MediaQueryListEvent) => {
      if (!event.matches) setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (!event.repeat) setPaletteOpen((open) => !open);
      }
    };
    media.addEventListener("change", closeOnWide);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      media.removeEventListener("change", closeOnWide);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  function openPalette() {
    setPaletteOpen(true);
  }

  return (
    <RoleContext.Provider value={{ canWrite }}>
      <div className="sb-shell">
        <aside className={`sb-desktop border-r border-border ${sidebarLayout}`}>
          <Sidebar user={user} onSearch={openPalette} />
        </aside>
        <Dialog.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <header className="sb-topbar items-center justify-between border-b border-border px-4 py-2.5">
            <Wordmark />
            <Dialog.Trigger asChild>
              <button
                type="button"
                className="grid size-9 cursor-pointer place-items-center rounded-input border border-border hover:bg-hover"
                aria-label="Menu"
              >
                <HugeiconsIcon icon={Menu01Icon} size={18} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </Dialog.Trigger>
          </header>
          <SheetContent
            className={`ok-mobile-menu right-auto left-0 w-60 border-r border-border max-[640px]:w-60 ${sidebarLayout}`}
            aria-describedby={undefined}
          >
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <Sidebar user={user} onSearch={openPalette} onNavigate={() => setMenuOpen(false)} />
          </SheetContent>
        </Dialog.Root>
        <main ref={scroll} className="min-h-0 min-w-0 overflow-auto">
          {canWrite ? null : (
            <div className="border-b border-border">
              <p
                role="note"
                className="mx-auto max-w-[1200px] px-(--page-pad) py-2 text-[13px] text-muted max-[760px]:px-4"
              >
                {READ_ONLY}
              </p>
            </div>
          )}
          {children}
        </main>
      </div>
      {paletteOpen ? <Palette onClose={() => setPaletteOpen(false)} /> : null}
    </RoleContext.Provider>
  );
}
