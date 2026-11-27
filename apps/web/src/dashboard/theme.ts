import { useSyncExternalStore } from "react";

export type ThemeMode = "system" | "light" | "dark";
export type Scheme = "light" | "dark";

const storageKey = "ownkey-theme";
const darkQuery = "(prefers-color-scheme: dark)";
const listeners = new Set<() => void>();
let mode: ThemeMode = "system";
let media: MediaQueryList | undefined;

export function readTheme(read: () => string | null): ThemeMode {
  try {
    const value = read();
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

export function nextTheme(current: ThemeMode, system: Scheme): ThemeMode {
  const shown = current === "system" ? system : current;
  const target: Scheme = shown === "dark" ? "light" : "dark";
  return target === system ? "system" : target;
}

function stored() {
  return readTheme(() => localStorage.getItem(storageKey));
}

export function themeMode() {
  return mode;
}

function systemScheme(): Scheme {
  media ??= matchMedia(darkQuery);
  return media.matches ? "dark" : "light";
}

function apply(next: ThemeMode) {
  if (next === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = next;
}

function emit() {
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== null && event.key !== storageKey) return;
  mode = stored();
  apply(mode);
  emit();
}

function setTheme(next: ThemeMode) {
  mode = next;
  try {
    if (next === "system") localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, next);
  } catch {}
  apply(next);
  emit();
}

export function flipTheme() {
  setTheme(nextTheme(mode, systemScheme()));
}

export function startTheme() {
  mode = stored();
  apply(mode);
  media ??= matchMedia(darkQuery);
  media.addEventListener("change", emit);
  window.addEventListener("storage", onStorage);
}

export function subscribeToTheme(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useScheme(): Scheme {
  const current = useSyncExternalStore(subscribeToTheme, themeMode);
  const system = useSyncExternalStore(subscribeToTheme, systemScheme);
  return current === "system" ? system : current;
}
