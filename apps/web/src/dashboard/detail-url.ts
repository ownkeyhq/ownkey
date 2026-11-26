import { defaultStringifySearch } from "@tanstack/react-router";

const detailSections = [
  "/customers",
  "/licenses",
  "/payments",
  "/products",
  "/events",
  "/match-queue",
  "/settings/brands",
  "/settings/connections",
  "/settings/imports",
  "/settings/api-keys",
] as const;

export function identifier(value: unknown) {
  return typeof value === "string" && /^[\w-]{1,80}$/.test(value) ? value : undefined;
}

export function legacyDetailHref(pathname: string, search: Record<string, unknown>) {
  const section = detailSections.find((path) => path === pathname.replace(/\/$/, ""));
  if (!section || !Object.hasOwn(search, "id")) return;
  const { id, ...rest } = search;
  const valid = identifier(id);
  return (valid ? `${section}/${valid}` : section) + defaultStringifySearch(rest);
}
