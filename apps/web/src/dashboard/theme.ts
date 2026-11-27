import { useSyncExternalStore } from "react";

export type ThemeMode = "system" | "light" | "dark";
export type Scheme = "light" | "dark";

const storageKey = "ownkey-theme";
const darkQuery = "(prefers-color-scheme: dark)";
const listeners = new Set<() => void>();
let mode: ThemeMode | undefined;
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

function currentMode() {
  mode ??= stored();
  return mode;
}

function systemScheme(): Scheme {
  return matchMedia(darkQuery).matches ? "dark" : "light";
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

export function setTheme(next: ThemeMode) {
  mode = next;
  try {
    if (next === "system") localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, next);
  } catch {}
  apply(next);
  emit();
}

export function subscribeToTheme(listener: () => void) {
  if (listeners.size === 0) {
    media = matchMedia(darkQuery);
    media.addEventListener("change", emit);
    window.addEventListener("storage", onStorage);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    media?.removeEventListener("change", emit);
    window.removeEventListener("storage", onStorage);
  };
}

export function useTheme() {
  const current = useSyncExternalStore(subscribeToTheme, currentMode);
  const system = useSyncExternalStore(subscribeToTheme, systemScheme);
  return { mode: current, system, scheme: current === "system" ? system : current };
}
