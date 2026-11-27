import { expect, it } from "vitest";

type Scheme = "light" | "dark";
type Event = { kind: "click" } | { kind: "system" } | { kind: "other-tab"; value: string | null };

const store = new Map<string, string>();
const dataset: { theme?: string } = {};
const mediaListeners = new Set<() => void>();
const storageListeners = new Set<(event: { key: string | null }) => void>();
let systemDark = false;
let storageThrows = false;

const storage = {
  getItem: (key: string) => {
    if (storageThrows) throw new DOMException("denied", "SecurityError");
    return store.get(key) ?? null;
  },
  setItem: (key: string, value: string) => {
    if (storageThrows) throw new DOMException("denied", "SecurityError");
    store.set(key, value);
  },
  removeItem: (key: string) => {
    if (storageThrows) throw new DOMException("denied", "SecurityError");
    store.delete(key);
  },
};

Object.assign(globalThis, {
  document: { documentElement: { dataset } },
  localStorage: storage,
  matchMedia: () => ({
    get matches() {
      return systemDark;
    },
    addEventListener: (_: string, listener: () => void) => mediaListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => mediaListeners.delete(listener),
  }),
  window: {
    addEventListener: (_: string, listener: (event: { key: string | null }) => void) =>
      storageListeners.add(listener),
    removeEventListener: (_: string, listener: (event: { key: string | null }) => void) =>
      storageListeners.delete(listener),
  },
});

const theme = await import("../src/dashboard/theme.ts");

store.set("ownkey-theme", "dark");
theme.startTheme();

it("starts from the stored choice even when another tab wrote it after the boot script ran", () => {
  expect(dataset.theme).toBe("dark");
  expect(theme.themeMode()).toBe("dark");
});

const system = (): Scheme => (systemDark ? "dark" : "light");
const visible = (): Scheme =>
  dataset.theme === "light" || dataset.theme === "dark" ? dataset.theme : system();

function reset(dark: boolean, throws: boolean) {
  storageThrows = false;
  store.clear();
  systemDark = dark;
  for (const listener of storageListeners) listener({ key: null });
  storageThrows = throws;
}

function run(event: Event) {
  if (event.kind === "click") theme.flipTheme();
  else if (event.kind === "system") {
    systemDark = !systemDark;
    for (const listener of mediaListeners) listener();
  } else {
    if (event.value === null) store.delete("ownkey-theme");
    else store.set("ownkey-theme", event.value);
    for (const listener of storageListeners) listener({ key: "ownkey-theme" });
  }
}

const events: Event[] = [
  { kind: "click" },
  { kind: "system" },
  { kind: "other-tab", value: "light" },
  { kind: "other-tab", value: "dark" },
  { kind: "other-tab", value: null },
  { kind: "other-tab", value: "junk" },
];

function* sequences(length: number): Generator<Event[]> {
  if (length === 0) {
    yield [];
    return;
  }
  for (const head of sequences(length - 1)) for (const event of events) yield [...head, event];
}

it("keeps the theme properties over every sequence of five events", () => {
  let checked = 0;
  for (const throws of [false, true]) {
    for (const dark of [false, true]) {
      for (const sequence of sequences(5)) {
        reset(dark, throws);
        if (throws) {
          sequence.splice(
            0,
            sequence.length,
            ...sequence.filter(({ kind }) => kind !== "other-tab"),
          );
        }
        for (const [step, event] of sequence.entries()) {
          const before = visible();
          run(event);
          const where = { throws, dark, sequence: sequence.slice(0, step + 1) };
          if (event.kind === "click") {
            expect(visible(), "every click flips the visible scheme once").not.toBe(before);
            expect(store.get("ownkey-theme"), "a click never stores the system scheme").not.toBe(
              system(),
            );
          }
          expect(theme.themeMode(), "the button's mode agrees with the page").toBe(
            dataset.theme ?? "system",
          );
          if (!throws) {
            const stored = theme.readTheme(() => store.get("ownkey-theme") ?? null);
            expect(dataset.theme ?? "system", JSON.stringify(where)).toBe(stored);
          }
        }
        const rest = [1, 2].some(() => {
          run({ kind: "click" });
          return dataset.theme === undefined;
        });
        expect(rest, "two clicks at most lead back to following the system").toBe(true);
        checked++;
      }
    }
  }
  expect(checked).toBe(4 * 6 ** 5);
});
