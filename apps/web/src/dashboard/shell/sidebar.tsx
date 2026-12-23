import {
  CreditCardIcon,
  DashboardSquare01Icon,
  Key01Icon,
  Moon02Icon,
  Notification03Icon,
  PackageIcon,
  Pulse01Icon,
  Search01Icon,
  Settings01Icon,
  Sun03Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Link, useRouter, useRouterState } from "@tanstack/react-router";
import { type RefObject, useState } from "react";
import type { Me } from "../api.ts";
import { signOut } from "../auth/session-state.ts";
import { BrandLogoTile } from "../kit/brand-logo.tsx";
import { CloseButton } from "../kit/button.tsx";
import { FilterMenu } from "../kit/filter-menu.tsx";
import { count, Truncate } from "../kit/index.ts";
import { OwnkeyLogo } from "../kit/ownkey-logo.tsx";
import { Tooltip } from "../kit/tooltip.tsx";
import { queryClient, useOp } from "../query.ts";
import { usePendingMarks } from "../screens/notifications/mark-read.ts";
import { withRead } from "../screens/notifications/read-state.ts";
import { flipTheme, useScheme } from "../theme.ts";
import { useBrandSelection, useChangeBrand } from "./brand.ts";
import { SellerSearch } from "./palette.tsx";

const nav = [
  { to: "/overview", label: "Overview", icon: DashboardSquare01Icon },
  { to: "/customers", label: "Customers", icon: UserIcon },
  { to: "/licenses", label: "Licenses", icon: Key01Icon },
  { to: "/payments", label: "Payments", icon: CreditCardIcon },
  { to: "/products", label: "Products", icon: PackageIcon },
  { to: "/events", label: "Activity", icon: Pulse01Icon },
  { to: "/notifications", label: "Notifications", icon: Notification03Icon },
  { to: "/settings", label: "Settings", icon: Settings01Icon },
] as const;

const settingsNav = [
  ["/settings/brands", "Brands"],
  ["/settings/connections", "Connections"],
  ["/settings/imports", "Imports"],
  ["/settings/data-export", "Data export"],
  ["/settings/api-keys", "API keys"],
  ["/settings/usage", "Usage"],
  ["/settings/notifications", "Notifications"],
] as const;

export function ThemeButton({ className = "" }: { className?: string }) {
  const scheme = useScheme();
  const label = scheme === "dark" ? "Switch to light" : "Switch to dark";
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        className={`grid size-9 shrink-0 cursor-pointer place-items-center rounded-input text-muted hover:bg-hover hover:text-fg ${className}`}
        onClick={flipTheme}
      >
        <HugeiconsIcon
          icon={scheme === "dark" ? Moon02Icon : Sun03Icon}
          size={16}
          strokeWidth={1.5}
          aria-hidden="true"
        />
      </button>
    </Tooltip>
  );
}

const roleLabel = { owner: "Owner", admin: "Admin", support: "Support" };
const listLimit = 200;

export function Wordmark({ onClick }: { onClick?: (() => void) | undefined }) {
  return (
    <Link to="/overview" onClick={onClick}>
      <OwnkeyLogo />
    </Link>
  );
}

function BrandSwitcher({ portal }: { portal?: HTMLElement | null }) {
  const { brands = [], selected } = useBrandSelection();
  const router = useRouter();
  const changeBrand = useChangeBrand(selected?.id);
  const [announcement, setAnnouncement] = useState("");
  const options = brands
    .toSorted((left, right) => left.name.localeCompare(right.name))
    .map((brand) => ({
      value: brand.id,
      label: brand.name,
      icon: <BrandLogoTile brand={brand} />,
    }));

  return (
    <>
      <FilterMenu
        label="Brand"
        showLabel={false}
        portal={portal}
        options={[{ value: "", label: "All brands" }, ...options]}
        value={selected?.id ?? ""}
        onIntent={(value) =>
          void router.preloadRoute({
            to: ".",
            search: (previous) => ({ ...previous, brand: value || undefined }),
          })
        }
        onChange={(value) => {
          void changeBrand(value || undefined).then((changed) => {
            if (!changed) return;
            const name = options.find((option) => option.value === value)?.label;
            setAnnouncement(name ? `Showing ${name}.` : "Showing all brands.");
          });
        }}
      />
      <span className="sr-only" role="status">
        {announcement}
      </span>
    </>
  );
}

export function OrganizationScope({ name, portal }: { name: string; portal?: HTMLElement | null }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3">
      <p className="min-w-0 wrap-anywhere text-muted">{name}</p>
      <BrandSwitcher portal={portal ?? null} />
    </div>
  );
}

function ActivityCount() {
  const failed =
    useOp("providerEvents.list", { status: "failed", limit: listLimit }).data?.events.length ?? 0;
  const open = useOp("matchQueue.list", { resolved: false }).data?.items.length ?? 0;
  const total = failed + open;
  if (total === 0) return null;

  const capped = failed === listLimit || open === listLimit;
  const title = [
    failed === listLimit ? `${listLimit}+ failed events` : failed && count(failed, "failed event"),
    open === listLimit
      ? `${listLimit}+ open matches`
      : open && count(open, "open match", "open matches"),
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <Tooltip content={title}>
      <span className="rounded-full bg-plate px-1.5 text-xs tabular-nums text-muted">
        <span className="sr-only">{title}: </span>
        {capped ? `${listLimit}+` : total}
      </span>
    </Tooltip>
  );
}

function NotificationCount() {
  const marks = usePendingMarks();
  const { data } = useOp("notifications.list", { limit: 1 }, { refetchInterval: 60_000 });
  const unread = data ? withRead(data, marks).unread : 0;
  if (unread === 0) return null;
  const title = count(unread, "unread notification");
  return (
    <Tooltip content={title}>
      <span className="rounded-full bg-plate px-1.5 text-xs tabular-nums text-muted">
        <span className="sr-only">{title}: </span>
        {unread}
      </span>
    </Tooltip>
  );
}

type MobileMenu = {
  field: RefObject<HTMLInputElement | null>;
  panel: HTMLElement | null;
  query: string;
  onQuery: (next: string) => void;
  onChoose: (action: () => void) => void;
  onClose: () => void;
};

export function Sidebar({
  user,
  onSearch,
  mobile,
}: {
  user: Me;
  onSearch?: () => void;
  mobile?: MobileMenu;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const inSettings = pathname.startsWith("/settings/");
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";
  const onNavigate = mobile?.onClose;

  return (
    <>
      <div className="flex items-center justify-between gap-2 px-2">
        <Wordmark onClick={onNavigate} />
        {mobile ? <CloseButton onClick={mobile.onClose} /> : <ThemeButton className="-my-1.5" />}
      </div>
      {mobile ? (
        <SellerSearch
          field={mobile.field}
          text={mobile.query}
          onText={mobile.onQuery}
          onChoose={mobile.onChoose}
          between={<OrganizationScope name={user.seller_name} portal={mobile.panel} />}
        />
      ) : (
        <button
          type="button"
          className="flex h-9 shrink-0 cursor-pointer items-center gap-2 rounded-(--radius-pill) border border-border bg-bg pr-1.5 pl-2.5 text-muted hover:text-fg"
          aria-label="Search"
          aria-keyshortcuts="Meta+K Control+K"
          onClick={onSearch}
        >
          <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={1.5} aria-hidden="true" />
          <span className="flex-1 text-left">Search</span>
          <kbd className="px-1 text-[12px]">{shortcut}</kbd>
        </button>
      )}
      <nav aria-label="Main" className="grid gap-px" hidden={Boolean(mobile?.query.trim())}>
        {nav.map(({ to, label, icon }) => (
          <div key={to}>
            <Link
              to={to}
              className="sb-nav-item"
              activeOptions={{ exact: to === "/settings", includeSearch: false }}
              onClick={onNavigate}
              aria-current={
                (to === "/settings" && inSettings) ||
                (to === "/events" && /^\/match-queue(\/|$)/.test(pathname))
                  ? "true"
                  : undefined
              }
            >
              <HugeiconsIcon
                icon={icon}
                size={16}
                strokeWidth={1.5}
                className="shrink-0"
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">{label}</span>
              {to === "/events" ? <ActivityCount /> : null}
              {to === "/notifications" ? <NotificationCount /> : null}
            </Link>
            {to === "/settings" && inSettings ? (
              <div className="mt-px mb-1 grid gap-px">
                {settingsNav.map(([section, text]) => (
                  <Link
                    key={section}
                    to={section}
                    className="sb-nav-item sb-nav-sub"
                    activeOptions={{ includeSearch: false }}
                    onClick={onNavigate}
                  >
                    {text}
                  </Link>
                ))}
              </div>
            ) : null}
          </div>
        ))}
      </nav>
      <div className="mt-auto grid border-t border-border px-2 pt-3 pb-1 text-[13px]">
        <Truncate>{user.email}</Truncate>
        <span className="text-muted">{roleLabel[user.role]}</span>
        <button
          type="button"
          className="mt-2 cursor-pointer justify-self-start text-muted underline underline-offset-3 hover:text-fg"
          onClick={() => void signOut(() => queryClient.clear())}
        >
          Sign out
        </button>
      </div>
    </>
  );
}
