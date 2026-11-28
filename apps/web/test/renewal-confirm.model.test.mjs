import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmRenewal } from "../src/account/renewal-confirm.ts";

const statuses = {
  "status: processing": "processing",
  "status: paid": "paid",
  "status: unavailable": "unavailable",
  "status: error": null,
};
const events = [...Object.keys(statuses), "reload fails", "time: 60s", "time: 10min", "unmount"];

function* paths(depth, path = []) {
  yield path;
  if (!depth) return;
  for (const name of events) yield* paths(depth - 1, [...path, name]);
}

async function run(path) {
  const controller = new AbortController();
  const rest = [...path];
  let clock = 0;
  let reloadFails = false;
  let unmounted = false;
  let lastStatus = null;
  let reloaded = false;
  let calls = 0;
  let callsAfterStop = 0;
  const phases = [];
  const settled = await confirmRenewal(controller.signal, {
    status: async () => {
      calls += 1;
      if (clock >= 600_000 && lastStatus !== "paid") callsAfterStop += 1;
      while (rest.length > 0) {
        const name = rest.shift();
        if (name === "reload fails") reloadFails = true;
        else if (name === "time: 60s") clock += 60_000;
        else if (name === "time: 10min") clock += 600_000;
        else if (name === "unmount") {
          unmounted = true;
          controller.abort();
        } else {
          lastStatus = statuses[name];
          if (lastStatus === null) throw new Error("network");
          return lastStatus;
        }
      }
      unmounted = true;
      controller.abort();
      lastStatus = "processing";
      return lastStatus;
    },
    reload: async () => {
      if (reloadFails) {
        reloadFails = false;
        throw new Error("network");
      }
      reloaded = true;
    },
    wait: async (ms) => {
      clock += ms;
    },
    elapsed: () => clock,
    phase: (phase) => {
      phases.push({ phase, clock, lastStatus, reloaded, unmounted });
    },
  });
  return { settled, phases, calls, callsAfterStop, unmounted, lastStatus, reloaded, clock };
}

test("renewal confirmation keeps its promises over every order of answers, time and unmount", async () => {
  let explored = 0;
  for (const path of paths(5)) {
    explored += 1;
    const result = await run(path);
    const where = path.join(" → ") || "(no events)";
    for (const { phase, clock, lastStatus, reloaded, unmounted } of result.phases) {
      assert.equal(unmounted, false, `a phase changed after unmount: ${where}`);
      if (phase === "paid") {
        assert.ok(lastStatus === "paid" && reloaded, `Renewed before the reload: ${where}`);
      }
      if (phase === null)
        assert.equal(lastStatus, "unavailable", `cleared without cause: ${where}`);
      if (phase === "late") {
        assert.ok(clock >= 60_000 || lastStatus === "paid", `late before 60 seconds: ${where}`);
      }
    }
    const final = result.phases.at(-1)?.phase;
    if (result.settled) {
      assert.ok(
        (result.lastStatus === "unavailable" && final === null) ||
          (result.lastStatus === "paid" && result.reloaded && final === "paid"),
        `settled without fresh license data: ${where}`,
      );
    }
    if (!result.settled) {
      assert.ok(result.unmounted || result.clock >= 600_000, `stopped early: ${where}`);
      assert.ok(
        result.unmounted || result.lastStatus !== "paid",
        `gave up on a paid renewal: ${where}`,
      );
    }
    assert.ok(result.callsAfterStop <= 1, `kept polling after 10 minutes: ${where}`);
  }
  assert.ok(explored > 10_000);
});
