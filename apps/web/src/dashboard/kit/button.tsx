import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type ComponentProps, type ReactNode, useContext } from "react";
import { Button as ButtonPrimitive } from "../components/ui/button.tsx";
import { cn } from "../lib/utils.ts";
import { READ_ONLY, RoleContext } from "./role.tsx";
import { Tooltip } from "./tooltip.tsx";

type ButtonProps = Omit<ComponentProps<typeof ButtonPrimitive>, "asChild"> & {
  busy?: boolean;
  busyLabel?: ReactNode;
};

export function Button({
  busy = false,
  busyLabel,
  children,
  className,
  disabled,
  title,
  type = "button",
  ...props
}: ButtonProps) {
  const button = (
    <ButtonPrimitive
      {...props}
      type={type}
      disabled={disabled || busy}
      data-disabled-reason={disabled ? title : undefined}
      aria-busy={busy || undefined}
      className={cn("aria-busy:cursor-progress aria-busy:opacity-100", className)}
    >
      <span className={busy ? "opacity-55" : undefined}>
        {busy ? (busyLabel ?? children) : children}
      </span>
      {busy ? (
        <span
          className="size-3 rounded-full border-[1.5px] border-current border-r-transparent motion-safe:animate-[spin_700ms_linear_infinite]"
          aria-hidden="true"
        />
      ) : null}
    </ButtonPrimitive>
  );
  return (
    <Tooltip content={title} disabledTrigger={Boolean(disabled || busy)}>
      {button}
    </Tooltip>
  );
}

export function WriteButton({ disabled, title, ...props }: ButtonProps) {
  const { canWrite } = useContext(RoleContext);
  return (
    <Button {...props} disabled={disabled || !canWrite} title={canWrite ? title : READ_ONLY} />
  );
}

export function CloseButton({
  onClick,
  disabled = false,
}: {
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label="Close"
      className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-full text-muted enabled:hover:bg-hover enabled:hover:text-fg disabled:cursor-default disabled:opacity-50"
      disabled={disabled}
      onClick={onClick}
    >
      <HugeiconsIcon icon={Cancel01Icon} size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}
