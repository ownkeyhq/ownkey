import { expect, test } from "vitest";
import { cn } from "../src/dashboard/lib/utils.ts";

test("a font size without a line-height modifier keeps the earlier leading, as in Tailwind CSS v4", () => {
  expect(cn("leading-[1.1]", "text-(length:--stat-size)")).toBe(
    "leading-[1.1] text-(length:--stat-size)",
  );
  expect(cn("leading-6", "text-lg")).toBe("leading-6 text-lg");
  expect(cn("leading-6", "text-lg/7")).toBe("text-lg/7");
});
