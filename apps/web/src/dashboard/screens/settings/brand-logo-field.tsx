import { useContext, useLayoutEffect, useRef, useState } from "react";
import { readConfig } from "../../../shared/config.ts";
import { ApiError } from "../../../shared/errors.ts";
import { type Output, op, upload } from "../../api.ts";
import { BrandLogoTile } from "../../kit/brand-logo.tsx";
import {
  Confirm,
  RoleContext,
  useBusyAction,
  useDrawerView,
  WriteButton,
} from "../../kit/index.ts";
import { handleError, queryClient } from "../../query.ts";
import { formatBytes } from "../products/format-bytes.ts";

type Brand = Output<"brands.get">;
export type CatalogLogoOwner = {
  id: string;
  name: string;
  logo_url: string | null;
  updated_at: string;
};
type CatalogKind = "brand" | "product";
type Candidate = { file: File; expected: string };

const imageTypes = ["image/png", "image/jpeg", "image/webp"];
const maxSize = 1_000_000;
const invalidImage = "This file couldn't be read as an image. Try another file.";
const uploadFailed = "Upload failed. Your current logo is unchanged.";

async function previewOf(file: File) {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const image = new Image();
  image.src = url;
  await image.decode();
  return url;
}

const brandsListKey = ["brands.list", {}] as const;

async function showSavedLogo(saved: Brand) {
  await queryClient.cancelQueries({ queryKey: brandsListKey });
  queryClient.setQueryData<Output<"brands.list">>(
    brandsListKey,
    (current) =>
      current && {
        brands: current.brands.map((brand) =>
          brand.id === saved.id
            ? { ...brand, logo_url: saved.logo_url, updated_at: saved.updated_at }
            : brand,
        ),
      },
  );
  void queryClient.invalidateQueries({ queryKey: brandsListKey });
}

export function BrandLogoField({ brand }: { brand: Brand }) {
  return <CatalogLogoField kind="brand" owner={brand} />;
}

export function CatalogLogoField({ kind, owner }: { kind: CatalogKind; owner: CatalogLogoOwner }) {
  const conflict = `The ${kind} logo changed. Check the current logo and try again.`;
  const { canWrite } = useContext(RoleContext);
  const { setFormBusy } = useDrawerView();
  const input = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const { busy, error, run, setError } = useBusyAction();
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);
  const currentUrl = owner.logo_url ?? "";
  const link = URL.parse(currentUrl);
  const source =
    link &&
    !(
      link.origin === readConfig().api_origin &&
      link.pathname.startsWith(`/${kind}-logos/${owner.id}/`)
    )
      ? link.host
      : null;

  useLayoutEffect(() => {
    setFormBusy(busy || confirming);
    return () => setFormBusy(false);
  }, [busy, confirming, setFormBusy]);

  function refresh() {
    return kind === "brand"
      ? queryClient.invalidateQueries({ queryKey: brandsListKey })
      : queryClient.invalidateQueries({
          predicate: ({ queryKey: [key] }) =>
            typeof key === "string" && key.startsWith("products."),
        });
  }

  async function showSaved(saved: Output<"brands.uploadLogo"> | Output<"products.uploadLogo">) {
    if ("domain" in saved) await showSavedLogo(saved);
    else {
      queryClient.setQueryData(["products.get", { product: saved.id }], saved);
      await refresh();
    }
  }

  async function save(next: Candidate) {
    const result = await run(async () => {
      try {
        setPreview(await previewOf(next.file));
      } catch {
        throw new Error(invalidImage);
      }
      try {
        const saved =
          kind === "brand"
            ? await upload(
                "brands.uploadLogo",
                { brand: owner.id, expected_updated_at: next.expected },
                next.file,
              )
            : await upload(
                "products.uploadLogo",
                { product: owner.id, expected_updated_at: next.expected },
                next.file,
              );
        await showSaved(saved);
      } catch (failure) {
        handleError(failure);
        if (failure instanceof ApiError) {
          if (failure.code === "invalid_image") throw new Error(invalidImage);
          if (failure.code === "unsupported_image")
            throw new Error("Use a PNG, JPEG or WebP file.");
          if (failure.status === 409) {
            await refresh();
            throw new Error(conflict);
          }
        }
        throw new Error(uploadFailed);
      } finally {
        setPreview(null);
      }
    });
    if (result.ok) setCandidate(null);
  }

  async function remove() {
    setError(null);
    setCandidate(null);
    try {
      const saved =
        kind === "brand"
          ? await op("brands.removeLogo", {
              brand: owner.id,
              expected_updated_at: owner.updated_at,
            })
          : await op("products.removeLogo", {
              product: owner.id,
              expected_updated_at: owner.updated_at,
            });
      await showSaved(saved);
    } catch (failure) {
      handleError(failure);
      if (failure instanceof ApiError && failure.status === 409) {
        await refresh();
        throw new Error(conflict);
      }
      throw new Error("Couldn't remove the logo. Try again.");
    }
  }

  function select(file: File | undefined) {
    if (!file || !canWrite || busy) return;
    setCandidate(null);
    if (!imageTypes.includes(file.type)) {
      setError("Use a PNG, JPEG or WebP file.");
      return;
    }
    if (file.size > maxSize) {
      setError(`This file is ${formatBytes(file.size, 1000)}. Use a file up to 1 MB.`);
      return;
    }
    const next = { file, expected: owner.updated_at };
    setCandidate(next);
    void save(next);
  }

  const displayed = { name: owner.name, logo_url: preview ?? owner.logo_url };

  return (
    <div className="grid gap-3">
      <div className="flex gap-3">
        {(["Light", "Dark"] as const).map((theme) => (
          <div key={theme} className="grid justify-items-center gap-1 text-xs text-muted">
            <BrandLogoTile
              brand={displayed}
              size={48}
              plate
              className={
                theme === "Light"
                  ? "[--logo-fg:#0b0b0c] [--logo-plate:#fff] [--logo-ring:rgb(0_0_0/8%)]"
                  : "[--logo-fg:#f4f4f5] [--logo-plate:#0a0a0b] [--logo-ring:rgb(255_255_255/12%)]"
              }
              onError={() => {
                if (!preview) setBroken(currentUrl);
              }}
            />
            <span>{theme}</span>
          </div>
        ))}
      </div>
      {!canWrite && !currentUrl ? <p className="text-muted">No logo</p> : null}
      {source ? (
        broken === currentUrl && canWrite ? (
          <p className="text-[13px] text-warn">
            We couldn't load the logo from {source}. Upload a file to replace it.
          </p>
        ) : (
          <p className="text-[13px] text-muted">Linked from {source}</p>
        )
      ) : null}
      <input
        ref={input}
        type="file"
        accept={imageTypes.join(",")}
        hidden
        disabled={!canWrite || busy}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          select(file);
        }}
      />
      <div className="flex flex-wrap gap-2">
        <WriteButton
          ref={uploadButton}
          size="sm"
          className="w-[118px]"
          busy={busy}
          busyLabel="Uploading…"
          onClick={() => input.current?.click()}
        >
          {currentUrl ? "Replace" : "Upload logo"}
        </WriteButton>
        <Confirm
          title="Remove logo?"
          text={
            kind === "brand"
              ? "Buyers and this admin will show the brand initial instead."
              : "The product will use its brand logo where available."
          }
          confirm="Remove logo"
          busyLabel="Removing…"
          variant="danger"
          fallbackFocus={() => uploadButton.current}
          open={confirming}
          onOpenChange={setConfirming}
          onConfirm={remove}
          {...(currentUrl && {
            trigger: (
              <WriteButton size="sm" disabled={busy}>
                Remove
              </WriteButton>
            ),
          })}
        />
      </div>
      {canWrite ? (
        <p className="text-[13px] text-muted">
          PNG, JPEG or WebP, up to 1 MB. A square image at least 128 × 128 px with a solid
          background reads best in both themes.
        </p>
      ) : null}
      {error ? (
        <p className="ok-error text-[13px]" role="alert">
          {error}
        </p>
      ) : null}
      {candidate && (error === uploadFailed || error === conflict) ? (
        <div>
          <WriteButton
            size="sm"
            onClick={() =>
              void save(
                error === conflict ? { ...candidate, expected: owner.updated_at } : candidate,
              )
            }
          >
            Try again
          </WriteButton>
        </div>
      ) : null}
    </div>
  );
}
