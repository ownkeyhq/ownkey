import { type ComponentProps, useId } from "react";
import {
  SelectContent,
  SelectItem,
  Select as SelectPrimitive,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import { FilterMenu, type FilterOption } from "./filter-menu.tsx";
import { Tooltip } from "./tooltip.tsx";

type SelectProps = Pick<
  ComponentProps<typeof SelectTrigger>,
  "id" | "aria-label" | "aria-describedby" | "aria-invalid" | "title"
> & {
  options: readonly FilterOption[];
  value: string;
  onChange: (value: string) => void;
  onIntent?: ((value: string) => void) | undefined;
  label?: string;
  name?: string;
  placeholder?: string;
  disabled?: boolean;
};

export function Select({
  options,
  value,
  onChange,
  onIntent,
  label,
  name,
  placeholder,
  disabled,
  title,
  id,
  ...props
}: SelectProps) {
  const generated = useId();
  const fieldId = id ?? generated;
  if (label !== undefined) {
    return (
      <FilterMenu
        label={label}
        options={options}
        value={value}
        onChange={(next) => {
          if (next !== value) onChange(next);
        }}
        onIntent={onIntent}
        id={fieldId}
        disabled={disabled}
        {...props}
      />
    );
  }
  return (
    <SelectPrimitive
      {...(name !== undefined ? { name } : {})}
      value={value}
      onValueChange={onChange}
      {...(disabled !== undefined ? { disabled } : {})}
    >
      <Tooltip content={title} disabledTrigger={Boolean(disabled)}>
        <SelectTrigger
          {...props}
          id={fieldId}
          data-disabled-reason={disabled ? title : undefined}
          className="min-h-10 w-full px-3 py-2 focus:border-fg focus:outline-none [&>span]:truncate"
        >
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
      </Tooltip>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </SelectPrimitive>
  );
}
