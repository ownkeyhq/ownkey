import { Search01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type ReactNode, useId } from "react";
import { Input } from "../components/ui/input.tsx";
import { cn } from "../lib/utils.ts";

export { Input };

type ControlProps = { id: string; "aria-describedby"?: string; "aria-invalid"?: true };

export function Field({
  label,
  help,
  error,
  children,
  id,
}: {
  label: string;
  help?: ReactNode;
  error?: string | null | undefined;
  children: (props: ControlProps) => ReactNode;
  id?: string;
}) {
  const generated = useId();
  const fieldId = id ?? generated;
  const messageId = `${fieldId}-help`;
  return (
    <div className="grid min-w-0 gap-1.5">
      <label htmlFor={fieldId} className="text-[13px] font-medium">
        {label}
      </label>
      {children({
        id: fieldId,
        ...(help || error ? { "aria-describedby": messageId } : {}),
        ...(error ? { "aria-invalid": true } : {}),
      })}
      {error ? (
        <p id={messageId} className="ok-error" role="alert">
          {error}
        </p>
      ) : help ? (
        <p id={messageId} className="text-[13px] text-muted">
          {help}
        </p>
      ) : null}
    </div>
  );
}

export function Choice<T extends string>({
  legend,
  value,
  options,
  onChange,
  help,
  focused,
}: {
  legend: string;
  value: NoInfer<T>;
  options: readonly { value: T; label: ReactNode; hint?: string; disabled?: boolean }[];
  onChange: (value: T) => void;
  help?: ReactNode;
  /** Focus the chosen option when the form opens. */
  focused?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="grid min-w-0 gap-2" aria-describedby={help ? `${name}-help` : undefined}>
      <legend className="mb-2 text-[13px] font-medium">{legend}</legend>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(130px,1fr))] gap-2">
        {options.map((option) => (
          <label
            key={option.value}
            className={cn(
              "relative grid cursor-pointer content-start gap-px rounded-input border border-border px-3 py-2.5 font-normal hover:bg-subtle has-checked:border-fg has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-primary",
              option.disabled && "cursor-not-allowed text-muted",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              disabled={option.disabled}
              onChange={() => onChange(option.value)}
              data-autofocus={(focused && option.value === value) || undefined}
              className="sr-only"
            />
            <span className="font-medium">{option.label}</span>
            {option.hint ? <span className="text-[13px] text-muted">{option.hint}</span> : null}
          </label>
        ))}
      </div>
      {help ? (
        <p id={`${name}-help`} className="text-[13px] text-muted">
          {help}
        </p>
      ) : null}
    </fieldset>
  );
}

export function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  const id = useId();
  return (
    <label htmlFor={id} className="relative flex min-w-0 flex-[0_1_340px] items-center font-normal">
      <HugeiconsIcon
        icon={Search01Icon}
        size={15}
        strokeWidth={1.5}
        aria-hidden="true"
        className="pointer-events-none absolute left-3 text-muted"
      />
      <span className="sr-only">{placeholder}</span>
      <Input
        id={id}
        type="search"
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 min-h-0 py-0 pl-[34px] [&::-webkit-search-cancel-button]:appearance-none"
      />
    </label>
  );
}
