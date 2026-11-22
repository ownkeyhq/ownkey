import { type FormEvent, useContext, useId, useState } from "react";
import { ApiError, errorText } from "../../../shared/errors.ts";
import type { DashboardInput, Output } from "../../api.ts";
import {
  Button,
  Drawer,
  DrawerForm,
  Field,
  Input,
  RoleContext,
  useBusyAction,
  WriteButton,
} from "../../kit/index.ts";
import { useOpMutation } from "../../query.ts";
import { nativeSelectClass } from "../customers/action-form.tsx";

type Brand = Output<"brands.list">["brands"][number];
type Product = Output<"products.get">;
const maxLengths = { name: 120, slug: 64, key_prefix: 8, install_instructions: 2000 };
type ProductField = keyof typeof maxLengths;
export type EditableProductField = Exclude<ProductField, "slug">;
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
  const update = useOpMutation("products.update", { invalidates: ["products"] });
  const { busy, error, run, setError } = useBusyAction();
  const [brand, setBrand] = useState(creating?.defaultBrand ?? "");
  const [draft, setDraft] = useState<Record<ProductField, string>>({
    name: product?.name ?? "",
    slug: "",
    key_prefix: product?.key_prefix ?? "",
    install_instructions: product?.install_instructions ?? "",
  });
  const [slugEdited, setSlugEdited] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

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
    const input = {
      name: draft.name.trim(),
      key_prefix: draft.key_prefix.trim() || null,
      install_instructions: draft.install_instructions.trim() || null,
    } satisfies Omit<DashboardInput<"products.create">, "brand" | "slug">;
    const changes: Omit<DashboardInput<"products.update">, "product"> = {};
    if (product) {
      if (input.name !== product.name.trim()) changes.name = input.name;
      if (input.key_prefix !== (product.key_prefix?.trim() || null)) {
        changes.key_prefix = input.key_prefix;
      }
      if (input.install_instructions !== (product.install_instructions?.trim() || null)) {
        changes.install_instructions = input.install_instructions;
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

  function field(name: Exclude<ProductField, "install_instructions">, label: string, help: string) {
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
            <select
              {...attrs}
              name="brand"
              className={nativeSelectClass}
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
          )}
        </Field>
      ) : null}
      {field("name", "Name", "Buyers see it in emails and on the account page.")}
      {creating
        ? field(
            "slug",
            "Slug",
            "Used in the API, the CLI and download paths. It can't be changed later.",
          )
        : null}
      {field(
        "key_prefix",
        "Key prefix",
        "New license keys start with it. Leave empty to start them with OK.",
      )}
      <Field
        label="Installation instructions"
        help="Buyers see this after they buy. Leave empty to show: Unzip the download and follow the product's installation instructions."
      >
        {(attrs) => (
          <textarea
            {...attrs}
            name="install_instructions"
            rows={4}
            maxLength={maxLengths.install_instructions}
            className={nativeSelectClass}
            data-autofocus={editing?.focus === "install_instructions" || undefined}
            value={draft.install_instructions}
            readOnly={busy}
            onChange={(event) => change("install_instructions", event.target.value)}
          />
        )}
      </Field>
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
