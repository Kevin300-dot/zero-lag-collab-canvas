import { test } from "node:test";
import assert from "node:assert/strict";
import { fingerprintBytes, diffStateVectors, WriteBatcher, StallDetector, explainRecovery } from "../src/syncTools.js";

test("fingerprint is stable and sensitive", () => {
  const a = new Uint8Array([1, 2, 3]), b = new Uint8Array([1, 2, 4]);
  assert.equal(fingerprintBytes(a), fingerprintBytes(new Uint8Array([1, 2, 3])));
  assert.notEqual(fingerprintBytes(a), fingerprintBytes(b));
  assert.equal(fingerprintBytes(a).length, 16);
});

test("state vector diff counts pending and incoming", () => {
  const l = new Map([[1, 10], [2, 5]]), r = new Map([[1, 7], [2, 9], [3, 2]]);
  assert.deepEqual(diffStateVectors(l, r), { incoming: 6, pending: 3, converged: false });
  assert.equal(diffStateVectors(l, new Map(l)).converged, true);
});

test("WriteBatcher merges many pushes into one flush", () => {
  let t = 0; const timers = []; const got = [];
  const b = new WriteBatcher((items) => got.push(items), { now: () => t, schedule: (fn) => { timers.push(fn); return timers.length; }, cancel: () => {} });
  for (let i = 0; i < 50; i++) b.push(i, 40);
  assert.equal(timers.length, 1);          // one timer, not 50
  t = 40; timers[0]();
  assert.equal(got.length, 1); assert.equal(got[0].length, 50);
  b.push(99, 40); assert.equal(b.flush(), 1); assert.equal(got.length, 2); // manual flush (pointer-up)
  assert.equal(b.flush(), 0);
});

test("StallDetector: ok while progressing, stalled when stuck", () => {
  const d = new StallDetector({ connectMs: 5000, progressMs: 6000 });
  const base = { shouldBeOnline: true, wsConnected: true, synced: true };
  assert.equal(d.observe({ ...base, now: 0, pending: 10 }).state, "ok");
  assert.equal(d.observe({ ...base, now: 3000, pending: 6 }).state, "ok");        // shrinking = progress
  assert.equal(d.observe({ ...base, now: 8000, pending: 6 }).state, "ok");        // 5s since progress
  const s = d.observe({ ...base, now: 10000, pending: 6 });
  assert.equal(s.state, "stalled"); assert.match(s.reason, /not reaching the server/);
  assert.equal(d.observe({ ...base, now: 11000, pending: 0 }).state, "ok");       // drained
});

test("StallDetector: never-finished handshake and offline-by-choice", () => {
  const d = new StallDetector({ connectMs: 5000 });
  assert.equal(d.observe({ now: 0, shouldBeOnline: true, wsConnected: true, synced: false }).state, "ok");
  assert.equal(d.observe({ now: 6000, shouldBeOnline: true, wsConnected: true, synced: false }).state, "stalled");
  assert.equal(d.observe({ now: 7000, shouldBeOnline: false, wsConnected: false, synced: false }).state, "idle");
  assert.equal(d.observe({ now: 8000, shouldBeOnline: true, wsConnected: false, synced: false }).state, "ok"); // reconnecting is not a stall
});

test("explainRecovery is readable", () => {
  assert.match(explainRecovery({ step: "progress", reason: "3 changes stuck", result: "converged" }), /match/);
});
