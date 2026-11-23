import {
  CreditCardIcon,
  DashboardSquare01Icon,
  Key01Icon,
  PackageIcon,
  Pulse01Icon,
  Search01Icon,
  Settings01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { Me } from "../api.ts";
import { signOut } from "../auth/session-state.ts";
import { DropdownMenuContent, DropdownMenuTrigger } from "../components/ui/dropdown-menu.tsx";
import { count, Truncate } from "../kit/index.ts";
import { cn } from "../lib/utils.ts";
import { queryClient, useOp } from "../query.ts";
import { useBrandSelection } from "./brand.ts";

const nav = [
  { to: "/overview", label: "Overview", icon: DashboardSquare01Icon },
  { to: "/customers", label: "Customers", icon: UserIcon },
  { to: "/licenses", label: "Licenses", icon: Key01Icon },
  { to: "/payments", label: "Payments", icon: CreditCardIcon },
  { to: "/products", label: "Products", icon: PackageIcon },
  { to: "/events", label: "Activity", icon: Pulse01Icon },
  { to: "/settings", label: "Settings", icon: Settings01Icon },
] as const;

const settingsNav = [
  ["/settings/brands", "Brands"],
  ["/settings/connections", "Connections"],
  ["/settings/imports", "Imports"],
  ["/settings/api-keys", "API keys"],
  ["/settings/usage", "Usage"],
] as const;

const roleLabel = { owner: "Owner", admin: "Admin", support: "Support" };
const listLimit = 200;

export function Wordmark({ onClick }: { onClick?: (() => void) | undefined }) {
  return (
    <Link to="/overview" className="sb-wordmark justify-self-start" onClick={onClick}>
      Ownkey
    </Link>
  );
}

function BrandSwitcher() {
  const navigate = useNavigate();
  const { brands: options = [], selected } = useBrandSelection();
  const label = selected?.name ?? "All brands";

  return (
    <DropdownMenu.Root>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Brand: ${label}`}
          className={cn(
            "flex min-w-0 cursor-pointer items-center gap-1 rounded-md px-1 py-0.5 hover:bg-hover",
            !selected && "shrink-0",
          )}
        >
          <Truncate>{label}</Truncate>
          <ChevronDown size={14} strokeWidth={1.5} className="shrink-0" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenu.RadioGroup
          value={selected?.id ?? ""}
          onValueChange={(value) => {
            void navigate({
              to: ".",
              search: (previous) => ({ ...previous, brand: value || undefined }),
            });
          }}
        >
          {[{ id: "", name: "All brands" }, ...options].map(({ id, name }) => (
            <DropdownMenu.RadioItem
              key={id}
              value={id}
              className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-[7px] outline-none data-highlighted:bg-hover"
            >
              <span className="flex-1 truncate" title={name}>
                {name}
              </span>
              <DropdownMenu.ItemIndicator className="size-1.5 shrink-0 rounded-full bg-fg" />
            </DropdownMenu.RadioItem>
          ))}
        </DropdownMenu.RadioGroup>
      </DropdownMenuContent>
    </DropdownMenu.Root>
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
    <span title={title} className="rounded-full bg-plate px-1.5 text-xs tabular-nums text-muted">
      <span className="sr-only">{title}: </span>
      {capped ? `${listLimit}+` : total}
    </span>
  );
}

export function Sidebar({
  user,
  onSearch,
  onNavigate,
}: {
  user: Me;
  onSearch: () => void;
  onNavigate?: () => void;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const inSettings = pathname.startsWith("/settings/");
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl K";

  return (
    <>
      <div className="grid gap-2.5 px-2 pt-1">
        <Wordmark onClick={onNavigate} />
        <div className="-ml-2 flex min-w-0 items-center gap-1">
          <div className="max-w-[60%] min-w-0 pl-2 text-muted">
            <Truncate>{user.seller_name}</Truncate>
          </div>
          <span className="shrink-0 text-border" aria-hidden="true">
            /
          </span>
          <BrandSwitcher />
        </div>
      </div>
      <button
        type="button"
        className="flex h-[34px] shrink-0 cursor-pointer items-center gap-2 rounded-input border border-border bg-bg pr-1.5 pl-2.5 text-muted hover:text-fg"
        aria-label="Search"
        aria-keyshortcuts="Meta+K Control+K"
        onClick={onSearch}
      >
        <HugeiconsIcon icon={Search01Icon} size={16} strokeWidth={1.5} aria-hidden="true" />
        <span className="flex-1 text-left">Search</span>
        <kbd className="max-[760px]:hidden">{shortcut}</kbd>
      </button>
      <nav aria-label="Main" className="grid gap-px">
        {nav.map(({ to, label, icon }) => (
          <div key={to}>
            <Link
              to={to}
              className="sb-nav-item"
              activeOptions={{ exact: true, includeSearch: false }}
              onClick={onNavigate}
              aria-current={
                (to === "/settings" && inSettings) ||
                (to === "/events" && pathname === "/match-queue")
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
            </Link>
            {to === "/settings" && inSettings ? (
              <div className="mt-px mb-1 grid gap-px">
                {settingsNav.map(([section, text]) => (
                  <Link
                    key={section}
                    to={section}
                    className="sb-nav-item sb-nav-sub"
                    activeOptions={{ exact: true, includeSearch: false }}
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
