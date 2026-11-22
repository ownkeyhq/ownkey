import { type ComponentProps, useId } from "react";
import {
  SelectContent,
  SelectItem,
  Select as SelectPrimitive,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import { cn } from "../lib/utils.ts";

type SelectProps = Pick<
  ComponentProps<typeof SelectTrigger>,
  "id" | "aria-label" | "aria-describedby" | "aria-invalid" | "title"
> & {
  options: readonly { value: string; label: string; disabled?: boolean }[];
  value: string;
  onChange: (value: string) => void;
  label?: string;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
};

export function Select({
  options,
  value,
  onChange,
  label,
  name,
  placeholder,
  disabled,
  id,
  ...props
}: SelectProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  const trigger = (
    <SelectPrimitive
      {...(name !== undefined ? { name } : {})}
      value={value}
      onValueChange={onChange}
      {...(disabled !== undefined ? { disabled } : {})}
    >
      <SelectTrigger
        {...props}
        id={fieldId}
        className={cn(
          "[&>span]:truncate",
          label === undefined
            ? "min-h-10 w-full px-3 py-2 focus:border-fg focus:outline-none"
            : "h-9 w-full gap-1 border-0 bg-transparent p-0 focus-visible:outline-none",
        )}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </SelectPrimitive>
  );
  return label === undefined ? (
    trigger
  ) : (
    <div className="inline-flex h-9 min-w-0 items-center gap-1 rounded-input border border-border pr-1 pl-3 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-primary">
      <label htmlFor={fieldId} className="shrink-0 font-normal text-muted">
        {label}
      </label>
      <div className="min-w-0 max-w-[180px]">{trigger}</div>
    </div>
  );
}
