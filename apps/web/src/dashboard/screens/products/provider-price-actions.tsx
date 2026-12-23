import { MoreHorizontalIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { Check, ChevronRight } from "lucide-react";
import { DropdownMenu as RadixMenu } from "radix-ui";
import { type FormEvent, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "../../../shared/errors.ts";
import type { Output } from "../../api.ts";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu.tsx";
import { Button, Field, Input, RoleContext, useBusyAction, WriteButton } from "../../kit/index.ts";
import { queryClient, useOpMutation } from "../../query.ts";

type Plan = Output<"plans.list">["plans"][number];
type Price = Plan["provider_prices"][number];
export type MappingAction =
  { kind: "replace"; newPlan: Plan } | { kind: "correct" } | { kind: "remove" };

export function PriceMappingMenu({
  plan,
  plans,
  label,
  id,
  onAction,
}: {
  plan: Plan;
  plans: Plan[];
  label: string;
  id: string;
  onAction: (action: MappingAction) => void;
}) {
  const { canWrite, confirmed } = useContext(RoleContext);
  const trigger = useRef<HTMLButtonElement>(null);
  const picked = useRef<MappingAction | null>(null);
  const currentPlan = useRef<HTMLDivElement>(null);
  const [choosingPlan, setChoosingPlan] = useState(false);

  useLayoutEffect(() => {
    if (choosingPlan) currentPlan.current?.focus();
  }, [choosingPlan]);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={!canWrite || !confirmed}>
        <WriteButton
          id={id}
          ref={trigger}
          aria-label={label}
          size="sm"
          variant="ghost"
          className="w-8 px-0"
        >
          <HugeiconsIcon icon={MoreHorizontalIcon} size={16} strokeWidth={1.5} aria-hidden="true" />
        </WriteButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        collisionPadding={8}
        aria-label={choosingPlan ? "Plans" : undefined}
        onCloseAutoFocus={(event) => {
          setChoosingPlan(false);
          const action = picked.current;
          if (!action) return;
          picked.current = null;
          event.preventDefault();
          trigger.current?.focus({ preventScroll: true });
          onAction(action);
        }}
      >
        {choosingPlan ? (
          <RadixMenu.RadioGroup value={plan.id}>
            {plans.map((target) => (
              <RadixMenu.RadioItem
                key={target.id}
                value={target.id}
                ref={target.id === plan.id ? currentPlan : null}
                className="grid cursor-pointer grid-cols-[minmax(0,1fr)_1rem] items-center gap-2 rounded-lg px-2.5 py-[7px] text-left wrap-anywhere outline-none data-highlighted:bg-hover"
                onSelect={() => {
                  if (target.id !== plan.id) picked.current = { kind: "replace", newPlan: target };
                }}
              >
                {target.name}
                <RadixMenu.ItemIndicator>
                  <Check size={14} aria-hidden="true" />
                </RadixMenu.ItemIndicator>
              </RadixMenu.RadioItem>
            ))}
          </RadixMenu.RadioGroup>
        ) : (
          <>
            <DropdownMenuItem
              onSelect={(event) => {
                event.preventDefault();
                setChoosingPlan(true);
              }}
            >
              Replace plan…
              <ChevronRight aria-hidden="true" size={14} />
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                picked.current = { kind: "correct" };
              }}
            >
              Correct provider IDs…
            </DropdownMenuItem>
            <DropdownMenuItem
              className="text-danger"
              onSelect={() => {
                picked.current = { kind: "remove" };
              }}
            >
              Remove mapping
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type FieldErrors = { product?: string; price?: string };

function editedId(value: string, current: string | null) {
  const original = current ?? "";
  const trimmed = value.trim();
  return value === original || trimmed === original ? undefined : trimmed;
}

export function PriceMappingDialog({
  action,
  plan,
  price,
  provider,
  priceName,
  onClose,
  onSuccess,
  focusAfterClose,
}: {
  action: MappingAction;
  plan: Plan;
  price: Price;
  provider: string;
  priceName: string;
  onClose: () => void;
  onSuccess: () => void;
  focusAfterClose: () => HTMLElement | null;
}) {
  const correct = useOpMutation("plans.correctProviderPriceIds", { invalidates: ["plans"] });
  const replace = useOpMutation("plans.replaceProviderPricePlan", { invalidates: ["plans"] });
  const remove = useOpMutation("plans.removeProviderPrice", { invalidates: ["plans"] });
  const { busy, error, run, setError } = useBusyAction();
  const content = useRef<HTMLDivElement>(null);
  const [productId, setProductId] = useState(price.external_product_id ?? "");
  const [priceId, setPriceId] = useState(price.external_price_id ?? "");
  const [fields, setFields] = useState<FieldErrors>({});
  const isCorrection = action.kind === "correct";
  const nextProductId = editedId(productId, price.external_product_id);
  const nextPriceId = editedId(priceId, price.external_price_id);
  const changed = nextProductId !== undefined || nextPriceId !== undefined;

  useEffect(() => {
    // The drawer also sees Escape under a nested Radix AlertDialog (radix-ui 1.8.1).
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || !content.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (!busy && !event.repeat) onClose();
    }
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [busy, onClose]);

  const copy =
    action.kind === "replace"
      ? {
          title: `Replace plan for ${priceName}?`,
          intro: `This price will map to ${action.newPlan.name} instead of ${plan.name}.`,
          button: "Replace plan",
          busy: "Replacing…",
          error: "Couldn't replace the plan. The mapping is unchanged. Try again.",
        }
      : action.kind === "remove"
        ? {
            title: `Remove mapping for ${priceName}?`,
            intro: "This price will no longer map to a plan.",
            button: "Remove mapping",
            busy: "Removing…",
            error: "Couldn't remove the mapping. Try again.",
          }
        : {
            title: `Correct ${provider} IDs`,
            intro: `The plan stays ${plan.name}. Only the IDs saved on this mapping change.`,
            button: "Save IDs",
            busy: "Saving…",
            error: "Couldn't save the IDs. The mapping is unchanged. Try again.",
          };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isCorrection && !changed) return;
    const input = { plan: plan.id, mapping: price.id, revision: price.revision };
    const result = await run(async () => {
      try {
        if (action.kind === "replace") {
          await replace.mutateAsync({ ...input, new_plan: action.newPlan.id });
        } else if (action.kind === "remove") {
          await remove.mutateAsync(input);
        } else {
          const errors: FieldErrors = {};
          if (nextProductId === "") errors.product = `Enter the ${provider} product ID.`;
          if (nextPriceId === "") errors.price = `Enter the ${provider} price ID.`;
          setFields(errors);
          if (errors.product || errors.price) return false;
          await correct.mutateAsync({
            ...input,
            ...(nextProductId === undefined ? {} : { external_product_id: nextProductId }),
            ...(nextPriceId === undefined ? {} : { external_price_id: nextPriceId }),
          });
        }
      } catch (failure) {
        if (failure instanceof ApiError) {
          if (failure.code === "mapping_changed") {
            void queryClient.invalidateQueries({ queryKey: ["plans.list"] });
            throw new Error("The mapping changed. Close this dialog and try again.");
          }
          if (action.kind === "replace" && failure.code === "ambiguous_plan_mapping") {
            throw new Error(failure.message);
          }
          if (isCorrection && failure.code === "duplicate_price_id") {
            setFields({ price: failure.message });
            return false;
          }
          if (isCorrection && failure.code === "duplicate_product_id") {
            setFields({ product: failure.message });
            return false;
          }
          if (isCorrection && failure.code === "unknown_price_id") {
            setFields({ price: `${provider} has no price with this ID.` });
            return false;
          }
        }
        throw new Error(copy.error);
      }
      return true;
    });
    if (result.ok && result.value) onSuccess();
  }

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <AlertDialogContent
        ref={content}
        onCloseAutoFocus={(event) => {
          const target = focusAfterClose();
          if (!target) return;
          event.preventDefault();
          target.focus({ preventScroll: true });
        }}
      >
        <form onSubmit={submit}>
          <header className="px-6 pt-5 max-[760px]:px-4">
            <AlertDialogTitle className="text-[18px] leading-[1.5] tracking-[-0.015em] wrap-anywhere">
              {copy.title}
            </AlertDialogTitle>
            <AlertDialogDescription className="pt-1.5 text-muted wrap-anywhere">
              {copy.intro}
            </AlertDialogDescription>
          </header>
          {isCorrection ? (
            <div className="grid gap-4 px-6 pt-4 max-[760px]:px-4">
              <Field label={`${provider} product ID`} error={fields.product}>
                {(attrs) => (
                  <Input
                    {...attrs}
                    className="font-mono"
                    maxLength={120}
                    readOnly={busy}
                    value={productId}
                    onChange={(event) => {
                      setProductId(event.target.value);
                      setFields(({ product: _, ...rest }) => rest);
                      setError(null);
                    }}
                  />
                )}
              </Field>
              <Field label={`${provider} price ID`} error={fields.price}>
                {(attrs) => (
                  <Input
                    {...attrs}
                    className="font-mono"
                    maxLength={120}
                    readOnly={busy}
                    value={priceId}
                    onChange={(event) => {
                      setPriceId(event.target.value);
                      setFields(({ price: _, ...rest }) => rest);
                      setError(null);
                    }}
                  />
                )}
              </Field>
            </div>
          ) : null}
          <footer className="mt-6 grid gap-3 border-t border-border px-6 py-3.5 max-[760px]:px-4">
            {error ? (
              <p className="ok-error text-[13px] wrap-anywhere" role="alert">
                {error}
              </p>
            ) : null}
            <div className="flex flex-row-reverse gap-2 max-[480px]:flex-col">
              <WriteButton
                type="submit"
                variant={action.kind === "remove" ? "danger" : "primary"}
                disabled={isCorrection && !changed}
                busy={busy}
                busyLabel={copy.busy}
              >
                {copy.button}
              </WriteButton>
              <AlertDialogCancel asChild>
                <Button disabled={busy}>Cancel</Button>
              </AlertDialogCancel>
            </div>
          </footer>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
