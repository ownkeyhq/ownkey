import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "../../lib/utils.ts";

const buttonVariants = cva(
  "relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-2 rounded-full border border-border bg-bg font-(--button-weight) leading-none whitespace-nowrap transition-[background-color,opacity] duration-[120ms] enabled:hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-40",
  {
    variants: {
      variant: {
        primary:
          "border-primary bg-primary text-primary-fg enabled:hover:bg-primary enabled:hover:opacity-85",
        secondary: "",
        ghost: "border-transparent bg-transparent",
        danger: "text-danger",
      },
      size: {
        md: "h-9 px-4",
        sm: "h-[30px] px-3 text-[13px]",
      },
    },
    defaultVariants: { variant: "secondary", size: "md" },
  },
);

export function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: ComponentProps<"button"> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot.Root : "button";
  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  );
}
