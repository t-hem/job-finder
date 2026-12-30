import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { createServices } from "../src/services.js";
import { JobsWorker } from "../src/worker.js";
import { readOnlyMarker } from "../src/health.js";
import type { HttpClient } from "../src/http.js";

const offline: HttpClient = { async get() { throw new Error("worker fixture must not use the network"); } };

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-worker-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  const clock = { now: 1_800_000_000_000 };
  const services = createServices({ port: 7797, token: "worker-fixture-token-0123456789", allowedOrigins: [] }, store, dir, { now: () => clock.now, http: offline, capture: null });
  const workers: JobsWorker[] = [];
  t.after(async () => { for (const worker of workers) await worker.stop(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // Each pass's dispatch is counted, and can be held open to see what overlaps it.
  const dispatch = { calls: 0, hold: null as Promise<void> | null };
  services.engine.dispatch = async () => { dispatch.calls++; if (dispatch.hold) await dispatch.hold; return undefined as never; };
  const worker = (owner: string) => { const w = new JobsWorker(services, { owner, leaseMs: 30_000 }); workers.push(w); return w; };
  return { dir, services, clock, dispatch, worker };
}

test("only the worker holding the scheduler lease dispatches; the lease is renewed each pass and freed on stop", async (t) => {
  const { clock, dispatch, worker } = fixture(t);
  const first = worker("first"), second = worker("second");
  await first.tick(); await first.idle();
  assert.equal(dispatch.calls, 1);
  const lease = first.currentLease()!;
  assert.equal(lease.owner, "first");
  await second.tick();
  assert.equal(dispatch.calls, 1, "the second worker does nothing while the first holds the lease");
  assert.equal(second.currentLease(), null);
  // A pass 20 s later renews the lease, so it outlives its first expiry.
  clock.now += 20_000;
  await first.tick(); await first.idle();
  assert.equal(dispatch.calls, 2);
  assert.ok(first.currentLease()!.expiresAt > lease.expiresAt, "renewed");
  clock.now += 20_000;
  assert.ok(first.currentLease(), "still held past the first expiry");
  // Stopping releases it at once: the second worker takes over without waiting for it to expire.
  await first.stop();
  assert.equal(first.currentLease(), null);
  await second.tick(); await second.idle();
  assert.equal(dispatch.calls, 3);
  assert.equal(second.currentLease()!.owner, "second");
});

test("a pass never overlaps another, and stop waits for the one in flight and starts no more", async (t) => {
  const { dispatch, worker } = fixture(t);
  const w = worker("only");
  let release!: () => void;
  dispatch.hold = new Promise(resolve => { release = resolve; });
  const running = w.tick();
  await w.tick();
  assert.equal(dispatch.calls, 1, "an overlapping tick returns without a second dispatch");
  let stopped = false;
  const stopping = w.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, false, "stop waits for the pass in flight");
  release();
  await running; await stopping;
  assert.equal(stopped, true);
  dispatch.hold = null;
  await w.tick();
  assert.equal(dispatch.calls, 1, "no pass after stop");
  assert.equal(w.currentLease(), null);
});

test("a restored read-only copy dispatches nothing and takes no lease", async (t) => {
  const { dir, dispatch, worker } = fixture(t);
  fs.writeFileSync(readOnlyMarker(dir), JSON.stringify({ restoredFrom: "fixture" }));
  const w = worker("restored");
  await w.tick(); await w.idle();
  assert.equal(dispatch.calls, 0);
  assert.equal(w.currentLease(), null);
});
