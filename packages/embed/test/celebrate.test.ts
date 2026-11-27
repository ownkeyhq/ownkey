import { afterEach, describe, expect, it, vi } from "vitest";
import { celebrate, sideBursts } from "../src/celebrate.ts";

function fakePage(reducedMotion: boolean) {
  const frames: FrameRequestCallback[] = [];
  const drawn: number[] = [];
  const children = new Set<object>();
  const body = { append: (node: object) => children.add(node) };
  const context = {
    globalAlpha: 1,
    fillStyle: "",
    setTransform: (...matrix: number[]) => drawn.push(matrix[4] ?? 0),
    clearRect: () => {},
    fillRect: () => {},
  };
  const created: { style: { cssText: string }; width: number; height: number }[] = [];
  vi.stubGlobal("window", {
    devicePixelRatio: 2,
    matchMedia: (query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion,
    }),
  });
  vi.stubGlobal("document", {
    body,
    documentElement: {},
    createElement: () => {
      const canvas = {
        style: { cssText: "" },
        width: 0,
        height: 0,
        setAttribute: () => {},
        getContext: () => context,
        getBoundingClientRect: () => ({ width: 800, height: 600 }),
        remove: () => children.delete(canvas),
      };
      created.push(canvas);
      return canvas;
    },
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  let now = performance.now();
  const run = (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 1000 / 60;
      frames.shift()?.(now);
    }
  };
  return { body: body as unknown as HTMLElement, children, created, drawn, frames, run };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("celebrate", () => {
  it("draws nothing when the visitor prefers reduced motion", async () => {
    const page = fakePage(true);
    const celebration = celebrate(page.body, sideBursts);
    expect(page.created).toHaveLength(0);
    expect(page.frames).toHaveLength(0);
    await expect(celebration.finished).resolves.toBeUndefined();
  });

  it("bursts from both sides on a fixed full-page canvas and removes it when the last piece falls", async () => {
    const page = fakePage(false);
    const celebration = celebrate(page.body, sideBursts);
    const [canvas] = page.created;
    expect(page.children.has(canvas as object)).toBe(true);
    expect(canvas?.style.cssText).toContain("position:fixed;inset:0");
    expect([canvas?.width, canvas?.height]).toEqual([1600, 1200]);

    page.run(10);
    expect(page.drawn.some((x) => x > 0 && x < 800)).toBe(true);
    expect(page.drawn.some((x) => x > 800 && x < 1600)).toBe(true);

    page.run(400);
    expect(page.frames).toHaveLength(0);
    expect(page.children.size).toBe(0);
    await expect(celebration.finished).resolves.toBeUndefined();
  });

  it("replaces a running celebration on the same page instead of stacking a second canvas", () => {
    const page = fakePage(false);
    const first = celebrate(page.body, sideBursts);
    celebrate(page.body, sideBursts);
    expect(page.created).toHaveLength(2);
    expect(page.children.size).toBe(1);
    first.stop();
    expect(page.children.size).toBe(1);
  });
});
