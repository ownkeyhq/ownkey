import assert from "node:assert/strict";
import { test } from "node:test";
import { gravatarUrl } from "../src/shared/gravatar.ts";
import { changeHold } from "../src/shared/hold.ts";

const idle = { kind: "idle" };
const pending = { kind: "pending" };
const confirmed = { kind: "confirmed" };
const pointer = { type: "press", source: 1 };

function play(...events) {
  return events.reduce(changeHold, idle);
}

test("releasing early, leaving, blurring or pressing Escape cancels a hold", () => {
  for (const cancel of [{ type: "release", source: 1 }, { type: "cancel" }]) {
    assert.deepEqual(play(pointer, cancel, { type: "elapsed" }), idle);
  }
});

test("matching keyboard release cancels a hold and an auto-repeat cannot restart it", () => {
  for (const source of ["Enter", " "]) {
    assert.deepEqual(
      play(
        { type: "press", source },
        { type: "release", source },
        { type: "press", source, repeat: true },
        { type: "elapsed" },
      ),
      idle,
    );
  }
});

test("one confirmation survives subsequent presses, releases, timers and clicks", () => {
  const confirmedHold = play(pointer, { type: "elapsed" }, { type: "confirmed" });
  assert.deepEqual(confirmedHold, confirmed);
  const repeat = [
    pointer,
    { type: "press", source: " ", repeat: true },
    { type: "release", source: 1 },
    { type: "cancel" },
    { type: "elapsed" },
    { type: "assistive" },
    { type: "confirmed" },
  ];
  for (const first of repeat) {
    for (const second of repeat) {
      for (const third of repeat) {
        assert.deepEqual([first, second, third].reduce(changeHold, confirmedHold), confirmed);
      }
    }
  }
  assert.deepEqual(changeHold(confirmedHold, { type: "reset" }), idle);
  assert.deepEqual(play({ type: "assistive" }), pending);
});

test("the Gravatar URL hashes the trimmed lowercase address and asks for a 404 fallback", async () => {
  assert.equal(
    await gravatarUrl("  MyEmailAddress@example.com  "),
    "https://www.gravatar.com/avatar/84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee?s=72&d=404",
  );
});
