import assert from "node:assert/strict";
import { test } from "node:test";
import { driveLemonImport } from "../src/dashboard/screens/settings/imports/lemon-loop.ts";

const events = {
  advance: { progress: "advanced" },
  wait: { progress: "waiting", seconds: 37 },
  "retry immediately": { progress: "waiting", seconds: 0 },
  "pause during call": { progress: "advanced", abort: "call", stop: true },
  "pause during wait": { progress: "waiting", seconds: 37, abort: "wait", stop: true },
  stall: { progress: "stalled", stop: true },
  finish: { progress: "done", stop: true },
};

function* paths(depth, path = []) {
  yield [...path, "finish"];
  if (!depth) return;
  for (const name of Object.keys(events)) yield* paths(depth - 1, [...path, name]);
}

test("Lemon Squeezy polls only after progress or a provider wait", async () => {
  for (const path of paths(3)) {
    const controller = new AbortController();
    const trace = [];
    let position = 0;
    await driveLemonImport(
      controller.signal,
      async () => {
        const name = path[position++];
        const event = events[name];
        trace.push(name);
        if (event.abort === "call") controller.abort();
        return {
          done: event.progress === "done",
          progress: event.progress,
          wait_seconds: event.seconds ?? null,
        };
      },
      async (seconds) => {
        trace.push(seconds);
        if (events[path[position - 1]].abort === "wait") controller.abort();
      },
    );
    const expected = [];
    for (const name of path) {
      expected.push(name);
      if (events[name].seconds) expected.push(37);
      if (events[name].stop) break;
    }
    assert.deepEqual(trace, expected, path.join(" → "));
  }
});
