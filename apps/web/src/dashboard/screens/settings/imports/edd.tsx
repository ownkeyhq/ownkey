import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { type FormEvent, useContext, useId, useState } from "react";
import { ApiError } from "../../../../shared/errors.ts";
import type { Output } from "../../../api.ts";
import {
  Button,
  Drawer,
  Empty,
  Field,
  Input,
  ProviderLabel,
  providerName,
  RoleContext,
  Section,
  Select,
  Table,
  Truncate,
  useBusyAction,
  WriteButton,
} from "../../../kit/index.ts";
import { useOp, useOpMutation } from "../../../query.ts";
import { LoadFailure } from "../../customers/load-failure.tsx";
import { EddImport } from "./edd-import.tsx";
import { importError } from "./import-error.ts";

type Brand = Output<"brands.list">["brands"][number];

const jobKey = (source: string) => `ownkey.edd-job.${source}`;

function rememberedJob(source: string) {
  try {
    return localStorage.getItem(jobKey(source)) ?? undefined;
  } catch {
    return undefined;
  }
}

function rememberJob(source: string, job: string | undefined) {
  try {
    if (job) localStorage.setItem(jobKey(source), job);
    else localStorage.removeItem(jobKey(source));
  } catch {}
}

export function EddStores({
  brands,
  sidebarBrand,
}: {
  brands: readonly Brand[];
  sidebarBrand: string | undefined;
}) {
  const { id, source, job } = useSearch({ from: "/settings/imports" });
  const navigate = useNavigate({ from: "/settings/imports" });
  const [adding, setAdding] = useState(false);
  const { canWrite } = useContext(RoleContext);
  const { data, error, refetch } = useOp("imports.edd.listSources", {});
  const stores = data?.sources.filter(({ brand_id }) => !sidebarBrand || brand_id === sidebarBrand);
  const selected = data?.sources.find((store) => store.id === source);
  const defaultBrand =
    sidebarBrand ??
    brands.find((brand) => !data?.sources.some((store) => store.brand_id === brand.id))?.id ??
    brands[0]?.id;

  function open(next?: string) {
    void navigate({
      search: (previous) => ({
        ...previous,
        id: undefined,
        source: next,
        job: next && canWrite ? rememberedJob(next) : undefined,
      }),
    });
  }

  const loading = error ? (
    <LoadFailure error={error} retry={() => void refetch()} />
  ) : (
    <p className="text-muted" role="status">
      Loading imports…
    </p>
  );
  const add = (size?: "sm") => (
    <WriteButton size={size} onClick={() => setAdding(true)}>
      Add EDD store
    </WriteButton>
  );

  return (
    <>
      <Section title={providerName("edd", "full")} aside={defaultBrand && add("sm")}>
        {!stores ? (
          loading
        ) : stores.length ? (
          <Table
            chevron
            head={[{ key: "store", label: "Store", wide: true, className: "w-full" }]}
            rows={stores.map((store) => ({
              key: store.id,
              onOpen: () => open(store.id),
              cells: [
                <div key="store">
                  <ProviderLabel provider="edd" suffix={` · ${store.slug}`} />
                  {!sidebarBrand && (
                    <span className="block pl-[22px] text-[13px] font-normal text-muted">
                      <Truncate>
                        {brands.find((brand) => brand.id === store.brand_id)?.name}
                      </Truncate>
                    </span>
                  )}
                </div>,
              ],
            }))}
          />
        ) : (
          <Empty
            title="No EDD store added"
            text={
              defaultBrand
                ? "Add your EDD store once. Each import then uploads a fresh export from it."
                : "Add a brand first, then add its EDD store."
            }
            action={defaultBrand ? add() : <Link to="/settings/brands">Open brands</Link>}
          />
        )}
      </Section>
      {adding && defaultBrand ? (
        <AddEddStore
          brands={brands}
          defaultBrand={defaultBrand}
          onClose={() => setAdding(false)}
          onCreated={(store) => {
            setAdding(false);
            open(store);
          }}
        />
      ) : !id && selected ? (
        <EddImport
          key={selected.id}
          source={selected.id}
          slug={selected.slug}
          brand={brands.find((brand) => brand.id === selected.brand_id)?.name ?? "—"}
          job={job}
          onClose={open}
          setJob={(next) => {
            if (next || rememberedJob(selected.id) === job) rememberJob(selected.id, next);
            return navigate({
              replace: true,
              search: (previous) =>
                previous.source === selected.id ? { ...previous, job: next } : previous,
            });
          }}
        />
      ) : !id && source ? (
        <Drawer key={source} title="Import from EDD" onClose={() => open()}>
          {data ? <Empty title="This store was not found" /> : loading}
        </Drawer>
      ) : null}
    </>
  );
}

function AddEddStore({
  brands,
  defaultBrand,
  onClose,
  onCreated,
}: {
  brands: readonly Brand[];
  defaultBrand: string;
  onClose: () => void;
  onCreated: (source: string) => void;
}) {
  const form = useId();
  const { canWrite } = useContext(RoleContext);
  const [brand, setBrand] = useState(defaultBrand);
  const [slugError, setSlugError] = useState<string>();
  const { busy, error, run, setError } = useBusyAction();
  const create = useOpMutation("imports.edd.registerSource", { invalidates: ["imports"] });

  function clearErrors() {
    setSlugError(undefined);
    setError(null);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !canWrite) return;
    const slug = String(new FormData(event.currentTarget).get("slug") ?? "").trim();
    clearErrors();
    if (slug.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      setSlugError("Use lowercase letters, numbers and dashes.");
      return;
    }

    const result = await run(async () => {
      try {
        return await create.mutateAsync({ brand, slug });
      } catch (failure) {
        if (failure instanceof ApiError && failure.status === 409) {
          setSlugError("Another brand uses this slug.");
          return;
        }
        throw importError(failure);
      }
    });
    if (result.ok && result.value) onCreated(result.value.id);
  }

  return (
    <Drawer
      title="Add EDD store"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          {error && (
            <p className="ok-error basis-full wrap-anywhere" role="alert">
              {error}
            </p>
          )}
          <div className="ml-auto flex flex-wrap gap-2">
            <Button onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <WriteButton
              type="submit"
              form={form}
              variant="primary"
              busy={busy}
              busyLabel="Adding…"
            >
              Add store
            </WriteButton>
          </div>
        </>
      }
    >
      <form id={form} noValidate onSubmit={submit} className="grid gap-5">
        <p className="text-muted">The slug names this store in every import from it.</p>
        <Field label="Brand">
          {(attrs) => (
            <Select
              {...attrs}
              options={brands.map(({ id, name }) => ({ value: id, label: name }))}
              value={brand}
              disabled={busy}
              onChange={(value) => {
                setBrand(value);
                clearErrors();
              }}
            />
          )}
        </Field>
        <Field
          label="Store slug"
          help="Lowercase letters, numbers and dashes, such as my-store."
          error={slugError}
        >
          {(attrs) => (
            <Input
              {...attrs}
              name="slug"
              className="font-mono"
              spellCheck={false}
              readOnly={busy}
              onChange={clearErrors}
            />
          )}
        </Field>
      </form>
    </Drawer>
  );
}
