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

const fieldMessages = {
  name: "Enter the brand name.",
  slug: "Use lower-case letters, digits and single dashes.",
  domain: "Enter a host name such as example.com.",
  account_url: "Enter an HTTPS address such as https://example.com/account.",
  logo_url: "Enter an HTTPS image address.",
  primary: "Enter a hex color such as #1f6feb.",
  from_name: "Enter up to 120 characters.",
  from_email: "Enter an email address.",
};
type BrandField = keyof typeof fieldMessages | "embed_origins";
export type EditableBrandField = Exclude<BrandField, "slug">;
type Draft = Record<BrandField, string>;
type FieldErrors = Partial<Record<BrandField, string>>;

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const colorPattern = /^#[0-9a-f]{6}$/i;
const originPattern = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/;
const maxLengths = {
  name: 120,
  slug: 64,
  domain: 253,
  account_url: 500,
  logo_url: 500,
  from_name: 120,
  from_email: 254,
} satisfies Record<Exclude<BrandField, "primary" | "embed_origins">, number>;

function parseUrl(value: string) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function originError(line: string) {
  return `“${line}” is not an origin. Use the form https://example.com.`;
}

function normalizeOrigin(line: string) {
  const url = parseUrl(line);
  if (
    !url ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !originPattern.test(url.origin)
  ) {
    return null;
  }
  return url.origin;
}

function serverErrors(error: unknown, adding: boolean, origins: string[]) {
  if (adding && error instanceof ApiError && error.status === 409) {
    return { fields: { slug: "Another brand uses this slug. Pick another." }, footer: null };
  }

  const fields: FieldErrors = {};
  if (!(error instanceof ApiError) || error.code !== "invalid_input") {
    return { fields, footer: errorText(error) };
  }

  let footer = null;
  for (const issue of error.message.split("; ")) {
    const separator = issue.indexOf(": ");
    const [key, index] = separator < 0 ? [] : issue.slice(0, separator).split(".");
    const field = key === "colors" ? "primary" : key;
    if (field === "embed_origins") {
      const line = origins[Number(index)];
      fields.embed_origins ??= line === undefined ? issue.slice(separator + 2) : originError(line);
    } else if (field && (field !== "slug" || adding) && Object.hasOwn(fieldMessages, field)) {
      const name = field as keyof typeof fieldMessages;
      fields[name] = fieldMessages[name];
    } else {
      footer = errorText(error);
    }
  }
  return { fields, footer };
}

export function ColorSwatch({ color }: { color: string }) {
  return (
    <span
      aria-hidden="true"
      className="size-4 shrink-0 rounded-[6px] border border-border"
      style={{ backgroundColor: color }}
    />
  );
}

function LogoPreview({ url }: { url: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : (
    <img
      src={url}
      alt=""
      referrerPolicy="no-referrer"
      className="max-h-10 max-w-full object-contain"
      onError={() => setFailed(true)}
    />
  );
}

type BrandFormProps = { onClose: () => void } & (
  | { brand: Brand; focus: EditableBrandField }
  | { onCreated: (id: string) => void }
);

export function BrandForm(props: BrandFormProps) {
  const { onClose } = props;
  const brand = "brand" in props ? props.brand : undefined;
  const focus = "focus" in props ? props.focus : undefined;
  const formId = useId();
  const { canWrite } = useContext(RoleContext);
  const create = useOpMutation("brands.create", { invalidates: ["brands"] });
  const update = useOpMutation("brands.update", { invalidates: ["brands"] });
  const { busy, error, run, setError } = useBusyAction();
  const [draft, setDraft] = useState<Draft>({
    name: brand?.name ?? "",
    slug: "",
    domain: brand?.domain ?? "",
    account_url: brand?.account_url ?? "",
    embed_origins: brand?.embed_origins.join("\n") ?? "",
    logo_url: brand?.logo_url ?? "",
    primary: brand?.colors?.primary ?? "",
    from_name: brand?.from_name ?? "",
    from_email: brand?.from_email ?? "",
  });
  const [slugEdited, setSlugEdited] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  function change(field: BrandField, value: string) {
    const suggestSlug = !brand && !slugEdited && field === "name";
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
    const primary = draft.primary.trim();
    const origins = draft.embed_origins
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    let invalidLine: string | undefined;
    const normalizedOrigins = origins.map((line) => {
      const origin = normalizeOrigin(line);
      if (origin === null) invalidLine ??= line;
      return origin ?? line;
    });
    const colors = { ...brand?.colors };
    if (primary) colors.primary = primary;
    else delete colors.primary;
    const input = {
      name: draft.name.trim(),
      domain: draft.domain.trim() || null,
      account_url: draft.account_url.trim() || null,
      embed_origins: normalizedOrigins,
      logo_url: draft.logo_url.trim() || null,
      colors: Object.keys(colors).length ? colors : null,
      from_name: draft.from_name.trim() || null,
      from_email: draft.from_email.trim() || null,
    } satisfies Omit<DashboardInput<"brands.create">, "slug">;

    const changes: Omit<DashboardInput<"brands.update">, "brand"> = {};
    function includeChange<Field extends keyof typeof input>(field: Field, changed: boolean) {
      if (changed) changes[field] = input[field];
    }
    if (brand) {
      const fields = [
        "name",
        "domain",
        "account_url",
        "logo_url",
        "from_name",
        "from_email",
      ] as const;
      for (const field of fields) {
        includeChange(field, (input[field] ?? "") !== (brand[field] ?? "").trim());
      }
      const sameOrigins =
        brand.embed_origins.length === normalizedOrigins.length &&
        brand.embed_origins.every((value, index) => {
          const line = value.trim();
          return (normalizeOrigin(line) ?? line) === normalizedOrigins[index];
        });
      includeChange("embed_origins", !sameOrigins);
      includeChange("colors", primary !== (brand.colors?.primary ?? "").trim());
    }

    const submitted = brand ? changes : input;
    const errors: FieldErrors = {};
    if (submitted.name === "") errors.name = fieldMessages.name;
    if (!brand && !slugPattern.test(slug)) errors.slug = fieldMessages.slug;
    if (submitted.account_url && parseUrl(submitted.account_url)?.protocol !== "https:") {
      errors.account_url = fieldMessages.account_url;
    }
    if (submitted.logo_url && parseUrl(submitted.logo_url)?.protocol !== "https:")
      errors.logo_url = fieldMessages.logo_url;
    if (submitted.colors && primary && !colorPattern.test(primary)) {
      errors.primary = fieldMessages.primary;
    }
    if (submitted.embed_origins && invalidLine !== undefined) {
      errors.embed_origins = originError(invalidLine);
    }
    setFieldErrors(errors);
    setError(null);
    if (Object.keys(errors).length) return;

    if (brand && Object.keys(changes).length === 0) {
      onClose();
      return;
    }

    const result = await run(async () => {
      try {
        return brand
          ? await update.mutateAsync({ brand: brand.id, ...changes })
          : await create.mutateAsync({ ...input, slug });
      } catch (failure) {
        const { fields, footer } = serverErrors(failure, !brand, origins);
        setFieldErrors(fields);
        setError(footer);
        return null;
      }
    });
    if (!result.ok || !result.value) return;
    if ("onCreated" in props) props.onCreated(result.value.id);
    else onClose();
  }

  function field(
    name: keyof typeof maxLengths,
    label: string,
    help?: string,
    {
      mono,
      placeholder,
      type = "text",
    }: { mono?: boolean; placeholder?: string | undefined; type?: "text" | "email" } = {},
  ) {
    return (
      <Field label={label} help={help} error={fieldErrors[name]}>
        {(attrs) => (
          <Input
            {...attrs}
            name={name}
            type={type}
            className={mono ? "font-mono" : undefined}
            data-autofocus={focus === name || undefined}
            value={draft[name]}
            placeholder={placeholder}
            maxLength={maxLengths[name]}
            readOnly={busy}
            onChange={(event) => change(name, event.target.value)}
          />
        )}
      </Field>
    );
  }

  const preview = draft.logo_url.trim();
  const primary = draft.primary.trim();
  const brandName = draft.name.trim() || brand?.name;
  const fields = (
    <div className="grid gap-5 wrap-anywhere">
      {field("name", "Name", "Shown to buyers in emails and on the account page.")}
      {brand
        ? null
        : field("slug", "Slug", "Used in the hosted account page address.", { mono: true })}
      <p className="mt-2 text-[13px] font-medium text-muted">Account page</p>
      {field("domain", "Domain", "The brand's website, such as example.com.")}
      {field(
        "account_url",
        "Account URL",
        "The page on your site that embeds the account. Emails link here. Leave empty to use the page Ownkey hosts.",
      )}
      <Field
        label="Embed origins"
        help="Sites that may embed the account page, one per line, such as https://example.com."
        error={fieldErrors.embed_origins}
      >
        {(attrs) => (
          <textarea
            {...attrs}
            name="embed_origins"
            rows={3}
            className={`${nativeSelectClass} font-mono`}
            data-autofocus={focus === "embed_origins" || undefined}
            value={draft.embed_origins}
            readOnly={busy}
            onChange={(event) => change("embed_origins", event.target.value)}
          />
        )}
      </Field>
      <div className="grid gap-2">
        {field("logo_url", "Logo URL", "An HTTPS image shown at the top of the account page.")}
        {parseUrl(preview)?.protocol === "https:" ? (
          <LogoPreview key={preview} url={preview} />
        ) : null}
      </div>
      <Field
        label="Primary color"
        help="Buttons and links on the account page, such as #1f6feb. Leave empty for the default."
        error={fieldErrors.primary}
      >
        {(attrs) => (
          <div className="flex items-center gap-2">
            <Input
              {...attrs}
              name="primary"
              className="font-mono"
              data-autofocus={focus === "primary" || undefined}
              value={draft.primary}
              readOnly={busy}
              onChange={(event) => change("primary", event.target.value)}
            />
            {colorPattern.test(primary) ? <ColorSwatch color={primary} /> : null}
          </div>
        )}
      </Field>
      <p className="mt-2 text-[13px] font-medium text-muted">Email</p>
      {field(
        "from_name",
        "Sender name",
        `Shown as the From name on emails to buyers. Leave empty to use the brand name${brandName ? `, ${brandName}` : ""}.`,
        { placeholder: brandName },
      )}
      {field("from_email", "Reply-to address", "Buyers' replies to license emails go here.", {
        type: "email",
      })}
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
          form={brand ? undefined : formId}
          variant="primary"
          busy={busy}
          busyLabel={brand ? "Saving…" : "Adding…"}
        >
          {brand ? "Save changes" : "Add brand"}
        </WriteButton>
      </div>
    </>
  );

  return brand ? (
    <DrawerForm title="Edit brand" busy={busy} onSubmit={submit} footer={footer}>
      {fields}
    </DrawerForm>
  ) : (
    <Drawer title="Add brand" onClose={onClose} busy={busy} footer={footer}>
      <form id={formId} noValidate onSubmit={submit}>
        {fields}
      </form>
    </Drawer>
  );
}
