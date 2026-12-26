import {
  type FormEvent,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiError, errorText } from "../../../shared/errors.ts";
import type { DashboardInput, Output } from "../../api.ts";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
import {
  Button,
  Choice,
  Drawer,
  DrawerForm,
  Field,
  Input,
  RoleContext,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { Skeleton } from "../../kit/skeleton.tsx";
import { useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";

import { instructionTemplates } from "./instruction-templates.ts";

type InstructionEditorLoad =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; Editor: typeof import("./instruction-editor.tsx").default };

type Brand = Output<"brands.list">["brands"][number];
type Product = Output<"products.get">;
const maxLengths = { name: 120, slug: 64, key_prefix: 8 };
const instructionFields = ["install_instructions", "activate_instructions"] as const;
type InstructionField = (typeof instructionFields)[number];
type ProductField = keyof typeof maxLengths | InstructionField;
export type EditableProductField =
  "name" | "key_prefix" | "key_visible" | "instructions" | "sales_only";
type FieldErrors = Partial<Record<ProductField, string>>;
type ProductFormProps = { onClose: () => void } & (
  | { product: Product; focus: EditableProductField }
  | { brands: Brand[]; defaultBrand: string; onCreated: (id: string) => void }
);

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const keyPrefixPattern = /^[A-Z][A-Z0-9]{1,7}$/;

export function ProductForm(props: ProductFormProps) {
  const { onClose } = props;
  const editing = "product" in props ? props : undefined;
  const creating = "brands" in props ? props : undefined;
  const product = editing?.product;
  const formId = useId();
  const { canWrite } = useContext(RoleContext);
  const create = useOpMutation("products.create", { invalidates: ["products"] });
  const update = useOpMutation("products.update", { invalidates: ["products", "licenses"] });
  const { busy, error, run, setError } = useBusyAction();
  const [brand, setBrand] = useState(creating?.defaultBrand ?? "");
  const selectedBrand = creating?.brands.find(({ id }) => id === brand);
  const [salesOnly, setSalesOnly] = useState(product?.sales_only ?? false);
  const [keyVisible, setKeyVisible] = useState(product?.key_visible ?? true);
  const [draft, setDraft] = useState<Record<ProductField, string>>({
    name: product?.name ?? "",
    slug: "",
    key_prefix: product?.key_prefix ?? "",
    install_instructions: product?.install_instructions ?? "",
    activate_instructions: product?.activate_instructions ?? "",
  });
  const [slugEdited, setSlugEdited] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [editorLoad, setEditorLoad] = useState<InstructionEditorLoad>({ kind: "loading" });
  useEffect(() => {
    let active = true;
    void import("./instruction-editor.tsx").then(
      ({ default: Editor }) => {
        if (active) setEditorLoad({ kind: "ready", Editor });
      },
      () => {
        if (active) setEditorLoad({ kind: "failed" });
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const InstructionEditor = editorLoad.kind === "ready" ? editorLoad.Editor : null;
  const instructionsSection = useRef<HTMLFieldSetElement>(null);
  const templateInput = useRef<HTMLSelectElement>(null);
  useLayoutEffect(() => {
    if (InstructionEditor && document.activeElement === instructionsSection.current) {
      templateInput.current?.focus();
    }
  }, [InstructionEditor]);
  const [template, setTemplate] = useState<{
    name: string;
    previous: Pick<typeof draft, InstructionField>;
  } | null>(null);

  function fillInstructions(instructions: Pick<typeof draft, InstructionField>) {
    setDraft((previous) => ({ ...previous, ...instructions }));
    setFieldErrors(
      ({ install_instructions: _install, activate_instructions: _activate, ...rest }) => rest,
    );
    setError(null);
  }

  function change(field: ProductField, value: string) {
    const suggestSlug = creating && !slugEdited && field === "name";
    if (field === "slug") setSlugEdited(true);
    setDraft((previous) => ({
      ...previous,
      [field]: value,
      ...(suggestSlug
        ? {
            slug: value
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-/, "")
              .slice(0, maxLengths.slug)
              .replace(/-$/, ""),
          }
        : {}),
    }));
    setFieldErrors((previous) => {
      const next = { ...previous };
      delete next[field];
      if (suggestSlug) delete next.slug;
      return next;
    });
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;

    const slug = draft.slug.trim();
    const licensed = {
      key_prefix: draft.key_prefix.trim() || null,
      key_visible: keyVisible,
      install_instructions: draft.install_instructions.trim() || null,
      activate_instructions: draft.activate_instructions.trim() || null,
    };
    const input: Omit<DashboardInput<"products.create">, "brand" | "slug"> = {
      name: draft.name.trim(),
      sales_only: salesOnly,
      ...(salesOnly ? {} : licensed),
    };
    const changes: Omit<DashboardInput<"products.update">, "product"> = {};
    if (product) {
      if (input.name !== product.name.trim()) changes.name = input.name;
      if (salesOnly !== product.sales_only) changes.sales_only = salesOnly;
      if (!salesOnly) {
        if (licensed.key_prefix !== (product.key_prefix?.trim() || null)) {
          changes.key_prefix = licensed.key_prefix;
        }
        if (licensed.key_visible !== product.key_visible)
          changes.key_visible = licensed.key_visible;
        for (const field of instructionFields) {
          if (licensed[field] !== (product[field]?.trim() || null))
            changes[field] = licensed[field];
        }
      }
    }

    const submitted = product ? changes : input;
    const errors: FieldErrors = {};
    if (submitted.name === "" || (submitted.name?.length ?? 0) > maxLengths.name) {
      errors.name = "Enter the product name.";
    }
    if (creating && !slugPattern.test(slug)) {
      errors.slug = "Use lower-case letters, digits and single dashes.";
    }
    if (submitted.key_prefix && !keyPrefixPattern.test(submitted.key_prefix)) {
      errors.key_prefix = "Use 2 to 8 capital letters or digits, starting with a letter.";
    }
    for (const field of instructionFields) {
      if ((submitted[field]?.length ?? 0) > 2000) errors[field] = "Use 2,000 characters or fewer.";
    }
    setFieldErrors(errors);
    setError(null);
    if (Object.keys(errors).length) return;

    if (product && Object.keys(changes).length === 0) {
      onClose();
      return;
    }

    const result = await run(async () => {
      try {
        return product
          ? await update.mutateAsync({ product: product.id, ...changes })
          : await create.mutateAsync({ brand, slug, ...input });
      } catch (failure) {
        if (creating && failure instanceof ApiError && failure.status === 409) {
          setFieldErrors({ slug: "Another product uses this slug. Pick another." });
        } else {
          setError(errorText(failure));
        }
        return null;
      }
    });
    if (!result.ok || !result.value) return;
    if (creating) creating.onCreated(result.value.id);
    else onClose();
  }

  function field(name: keyof typeof maxLengths, label: string, help?: string) {
    return (
      <Field label={label} help={help} error={fieldErrors[name]}>
        {(attrs) => (
          <Input
            {...attrs}
            name={name}
            className={name === "name" ? undefined : "font-mono"}
            data-autofocus={editing?.focus === name || undefined}
            value={draft[name]}
            maxLength={maxLengths[name]}
            required={name !== "key_prefix"}
            readOnly={busy}
            onChange={(event) =>
              change(
                name,
                name === "key_prefix" ? event.target.value.toUpperCase() : event.target.value,
              )
            }
          />
        )}
      </Field>
    );
  }

  const fields = (
    <div className="grid gap-5 wrap-anywhere">
      {creating && creating.brands.length > 1 ? (
        <Field label="Brand">
          {(attrs) => (
            <div className="flex min-w-0 items-center gap-2">
              {selectedBrand ? <BrandLogoTile brand={selectedBrand} /> : null}
              <select
                {...attrs}
                name="brand"
                className={`${nativeSelectClass} min-w-0`}
                value={brand}
                disabled={busy}
                onChange={(event) => {
                  setBrand(event.target.value);
                  setError(null);
                }}
              >
                {creating.brands.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </Field>
      ) : null}
      {field(
        "name",
        "Name",
        salesOnly ? undefined : "Buyers see it in emails and on the account page.",
      )}
      {creating
        ? field(
            "slug",
            "Slug",
            "Used in the API, the CLI and download paths. It can't be changed later.",
          )
        : null}
      <Choice
        legend="Type"
        focused={editing?.focus === "sales_only"}
        value={salesOnly ? "sales" : "licensed"}
        onChange={(type) => {
          setSalesOnly(type === "sales");
          setError(null);
        }}
        options={[
          {
            value: "licensed",
            label: "With licenses",
            hint: "Buyers get a key and downloads",
            disabled: busy || !canWrite,
          },
          {
            value: "sales",
            label: "Sales only",
            hint: "Polar sales in statistics and notifications",
            disabled: busy || !canWrite,
          },
        ]}
      />
      {salesOnly ? null : (
        <>
          {field(
            "key_prefix",
            "Key prefix",
            "New license keys start with it. Leave empty to start them with OK.",
          )}
          <div className="grid gap-1.5">
            <label className="flex w-fit items-center gap-2 font-normal">
              <input
                type="checkbox"
                name="key_visible"
                className="size-4 shrink-0 accent-(--primary)"
                aria-describedby={`${formId}-key-visibility`}
                data-autofocus={editing?.focus === "key_visible" || undefined}
                checked={keyVisible}
                disabled={busy || !canWrite}
                onChange={(event) => {
                  setKeyVisible(event.target.checked);
                  setError(null);
                }}
              />
              Show license keys to buyers
            </label>
            <p id={`${formId}-key-visibility`} className="text-[13px] text-muted">
              Applies to existing and future purchases. A bundle shows its key if any product in it
              has this setting on.
            </p>
          </div>
          <fieldset
            className="grid min-w-0 gap-4 border-t border-border pt-4"
            ref={instructionsSection}
            tabIndex={-1}
            data-autofocus={editing?.focus === "instructions" || undefined}
          >
            <legend className="pr-2 font-medium">Buyer instructions</legend>
            <Field label="Template">
              {(attrs) => (
                <select
                  {...attrs}
                  className={nativeSelectClass}
                  value={template?.name ?? ""}
                  disabled={busy || !canWrite || !InstructionEditor}
                  ref={templateInput}
                  onChange={(event) => {
                    const starter = instructionTemplates.find(
                      (item) => item.name === event.target.value,
                    );
                    if (!starter) return;
                    setTemplate({
                      name: starter.name,
                      previous: {
                        install_instructions: draft.install_instructions,
                        activate_instructions: draft.activate_instructions,
                      },
                    });
                    fillInstructions({
                      install_instructions: starter.install,
                      activate_instructions: starter.activate,
                    });
                  }}
                >
                  <option value="" disabled>
                    Choose what you sell…
                  </option>
                  {instructionTemplates.map(({ name }) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              )}
            </Field>
            {template && (
              <div className="flex flex-wrap items-center gap-1 text-[13px] text-muted">
                <span role="status">Filled from {template.name}.</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy || !canWrite}
                  onClick={() => {
                    fillInstructions(template.previous);
                    setTemplate(null);
                  }}
                >
                  Undo
                </Button>
              </div>
            )}
            {InstructionEditor ? (
              <>
                <InstructionEditor
                  label="Install"
                  help="Leave empty to skip the step."
                  error={fieldErrors.install_instructions}
                  value={draft.install_instructions}
                  onChange={(value) => change("install_instructions", value)}
                  readOnly={busy || !canWrite}
                />
                <InstructionEditor
                  label="Activate"
                  help={
                    keyVisible
                      ? "Leave empty when buyers don't need to enter a key."
                      : "Buyers only see these instructions when their license key is shown."
                  }
                  error={fieldErrors.activate_instructions}
                  value={draft.activate_instructions}
                  onChange={(value) => change("activate_instructions", value)}
                  readOnly={busy || !canWrite}
                />
              </>
            ) : editorLoad.kind === "failed" ? (
              <p className="ok-error" role="alert">
                The instruction editor did not load. Reload the page to edit instructions.
              </p>
            ) : (
              <Skeleton label="Loading instructions…" />
            )}
          </fieldset>
        </>
      )}
    </div>
  );

  const footer = (
    <>
      {error ? (
        <p className="ok-error basis-full wrap-anywhere" role="alert">
          {error}
        </p>
      ) : null}
      <div className="ml-auto flex flex-wrap gap-2">
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <WriteButton
          type="submit"
          form={creating ? formId : undefined}
          variant="primary"
          busy={busy}
          busyLabel={creating ? "Creating…" : "Saving…"}
        >
          {creating ? "Create product" : "Save changes"}
        </WriteButton>
      </div>
    </>
  );

  return creating ? (
    <Drawer title="Create product" onClose={onClose} busy={busy} footer={footer}>
      <form id={formId} noValidate onSubmit={submit}>
        {fields}
      </form>
    </Drawer>
  ) : (
    <DrawerForm title="Edit product" busy={busy} onSubmit={submit} footer={footer}>
      {fields}
    </DrawerForm>
  );
}
