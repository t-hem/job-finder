import assert from "node:assert/strict";
import test from "node:test";

test("requests to Switchboard go out one at a time, at least the gap apart, even after one fails", async () => {
  const { paced } = await import("../src/adapters/spawner.js");
  const started: number[] = [];
  const lane = `test-lane-${Math.random()}`;
  const send = (fail = false) => paced(lane, async () => { started.push(Date.now()); if (fail) throw new Error("refused"); return started.length; }, 50);
  const results = await Promise.allSettled([send(), send(true), send(), send()]);
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected", "fulfilled", "fulfilled"]);
  for (let i = 1; i < started.length; i++) assert.ok(started[i]! - started[i - 1]! >= 45, `request ${i} waited its turn (${started[i]! - started[i - 1]!} ms)`);
});
