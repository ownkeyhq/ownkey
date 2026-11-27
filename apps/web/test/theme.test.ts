import { describe, expect, it } from "vitest";
import { nextTheme, readTheme, type ThemeMode } from "../src/dashboard/theme.ts";

describe("nextTheme", () => {
  it.each([
    ["system", "light", "dark"],
    ["system", "dark", "light"],
    ["light", "light", "dark"],
    ["light", "dark", "system"],
    ["dark", "light", "system"],
    ["dark", "dark", "light"],
  ] as const)("flips %s with the system %s to %s", (mode, system, next) => {
    expect(nextTheme(mode, system)).toBe(next);
  });

  it("alternates the visible scheme on every click", () => {
    for (const system of ["light", "dark"] as const) {
      let mode: ThemeMode = "system";
      const shown = [];
      for (let click = 0; click < 10; click++) {
        mode = nextTheme(mode, system);
        shown.push(mode === "system" ? system : mode);
      }
      const opposite = system === "dark" ? "light" : "dark";
      expect(shown).toEqual(Array.from({ length: 10 }, (_, i) => (i % 2 ? system : opposite)));
      expect(mode).toBe("system");
    }
  });
});

describe("readTheme", () => {
  it("keeps a stored light or dark choice", () => {
    expect(readTheme(() => "light")).toBe("light");
    expect(readTheme(() => "dark")).toBe("dark");
  });

  it.each([null, "", "DARK", "system", '{"theme":"dark"}'])("reads %j as system", (value) => {
    expect(readTheme(() => value)).toBe("system");
  });

  it("reads a storage that throws as system", () => {
    expect(
      readTheme(() => {
        throw new DOMException("denied", "SecurityError");
      }),
    ).toBe("system");
  });
});
