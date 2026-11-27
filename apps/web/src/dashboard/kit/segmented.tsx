import { RadioGroup } from "radix-ui";
import { cn } from "../lib/utils.ts";

export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: NoInfer<T>;
  onChange: (value: T) => void;
}) {
  return (
    <RadioGroup.Root
      aria-label={label}
      orientation="horizontal"
      value={value}
      onValueChange={(next) => {
        const option = options.find((item) => item.value === next);
        if (option) onChange(option.value);
      }}
      className="inline-flex h-9 items-center gap-0.5 rounded-(--radius-pill) border border-border p-0.5"
    >
      {options.map((option) => (
        <RadioGroup.Item
          key={option.value}
          value={option.value}
          className={cn(
            "h-full cursor-pointer rounded-(--radius-pill) px-3 text-muted hover:text-fg focus-visible:outline-offset-0",
            option.value === value && "bg-well text-fg",
          )}
        >
          {option.label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}
