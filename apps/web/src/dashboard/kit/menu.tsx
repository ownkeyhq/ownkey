import { MoreHorizontalIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { ChevronDown } from "lucide-react";
import { useRef } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";
import { Button } from "./button.tsx";
import { READ_ONLY, type Role } from "./role.tsx";

export type MenuItem = {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  reason?: string;
  danger?: boolean;
  readOnly?: boolean;
};

export function Menu({
  items,
  label = "More actions",
  inline = false,
  primary = false,
}: {
  items: readonly MenuItem[];
  label?: string;
  inline?: boolean;
  /** Shows the label on a primary button. */
  primary?: boolean;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const picked = useRef<(() => void) | undefined>(undefined);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {primary ? (
          <Button ref={trigger} variant="primary">
            {label}
            <ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" className="-mr-1" />
          </Button>
        ) : (
          <Button
            ref={trigger}
            aria-label={label}
            variant={inline ? "ghost" : "secondary"}
            className={inline ? "h-8 w-8 px-0 text-muted" : "w-9 px-0"}
          >
            <HugeiconsIcon
              icon={MoreHorizontalIcon}
              size={16}
              strokeWidth={1.5}
              aria-hidden="true"
            />
          </Button>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        onCloseAutoFocus={(event) => {
          const action = picked.current;
          if (!action) return;
          picked.current = undefined;
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
          action();
        }}
      >
        {items.map((item) => (
          <DropdownMenuItem
            key={item.label}
            {...(item.disabled === undefined ? {} : { disabled: item.disabled })}
            className={item.danger ? "text-danger" : undefined}
            aria-description={item.readOnly ? READ_ONLY : undefined}
            onSelect={() => {
              picked.current = item.onSelect;
            }}
          >
            <span>{item.label}</span>
            {item.disabled && item.reason && !item.readOnly ? (
              <span className="col-span-full text-[12.5px] text-muted">{item.reason}</span>
            ) : null}
          </DropdownMenuItem>
        ))}
        {items.some((item) => item.readOnly) ? (
          <p className="border-t border-border px-2.5 pt-2 pb-1 text-[12.5px] text-muted">
            {READ_ONLY}
          </p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function writeItem({ canWrite, confirmed }: Role, item: MenuItem): MenuItem {
  if (!canWrite) return { ...item, disabled: true, reason: READ_ONLY, readOnly: true };
  return confirmed ? item : { ...item, disabled: true };
}
