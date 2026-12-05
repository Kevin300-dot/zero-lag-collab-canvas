// Pure, dependency-free helpers for the sync features (unit-tested in frontend/test/syncTools.test.mjs).

/** FNV-1a over bytes -> two 32-bit lanes -> 16 hex chars. Used as a cheap full-state fingerprint. */
export function fingerprintBytes(bytes) {
  let a = 0x811c9dc5, b = 0x01000193 ^ bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    a ^= bytes[i]; a = Math.imul(a, 16777619);
    b = Math.imul(b ^ bytes[i], 2246822519); b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** Compare two decoded state vectors (Map clientId -> clock). Missing = structs the other side has that we lack. */
export function diffStateVectors(local, remote) {
  let localMissing = 0, remoteMissing = 0; // localMissing: remote has more than us (incoming); remoteMissing: we have more (pending upload)
  for (const id of new Set([...local.keys(), ...remote.keys()])) {
    const l = local.get(id) || 0, r = remote.get(id) || 0;
    if (r > l) localMissing += r - l;
    if (l > r) remoteMissing += l - r;
  }
  return { incoming: localMissing, pending: remoteMissing, converged: localMissing === 0 && remoteMissing === 0 };
}

/**
 * Buffers high-frequency writes (e.g. pen points) and flushes them as ONE batch.
 * flush(items) is called at most once per interval, plus on demand (pointer-up).
 */
export class WriteBatcher {
  constructor(flush, { now = () => performance.now(), schedule = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t) } = {}) {
    Object.assign(this, { flushFn: flush, now, schedule, cancel });
    this.items = []; this.timer = null; this.last = 0; this.flushes = 0; this.added = 0;
  }
  push(item, intervalMs) {
    this.items.push(item); this.added++;
    if (this.timer) return;
    const wait = Math.max(0, intervalMs - (this.now() - this.last));
    this.timer = this.schedule(() => this.flush(), wait);
  }
  flush() {
    if (this.timer) { this.cancel(this.timer); this.timer = null; }
    if (!this.items.length) return 0;
    const batch = this.items; this.items = []; this.last = this.now(); this.flushes++;
    this.flushFn(batch);
    return batch.length;
  }
}

/**
 * Detects stalled synchronisation from observations taken every second.
 * Returns {state, reason} where state is one of: idle | ok | stalled.
 * Stalled when, while the socket is supposed to be up, either
 *   - the provider has not reached "synced" for `connectMs`, or
 *   - there has been pending outgoing/incoming work (per state-vector diff) that has not shrunk for `progressMs`.
 */
export class StallDetector {
  constructor({ connectMs = 8000, progressMs = 10000 } = {}) {
    this.connectMs = connectMs; this.progressMs = progressMs;
    this.unsyncedSince = null; this.lastWork = 0; this.lastProgressAt = null;
  }
  reset() { this.unsyncedSince = null; this.lastWork = 0; this.lastProgressAt = null; }
  observe({ now, shouldBeOnline, wsConnected, synced, pending = 0, incoming = 0 }) {
    if (!shouldBeOnline) { this.reset(); return { state: "idle", reason: "offline by choice or no network" }; }
    if (!wsConnected || !synced) {
      if (this.unsyncedSince === null) this.unsyncedSince = now;
      if (wsConnected && now - this.unsyncedSince > this.connectMs) {
        return { state: "stalled", reason: "connected to the server but the initial exchange never completed" };
      }
      return { state: "ok", reason: "connecting" };
    }
    this.unsyncedSince = null;
    const work = pending + incoming;
    if (work === 0) { this.lastProgressAt = null; this.lastWork = 0; return { state: "ok", reason: "nothing pending" }; }
    if (this.lastProgressAt === null || work < this.lastWork) this.lastProgressAt = now;
    this.lastWork = work;
    if (now - this.lastProgressAt > this.progressMs) {
      return { state: "stalled", reason: pending > 0 ? `${pending} local change(s) are not reaching the server` : `${incoming} change(s) from the server are not arriving` };
    }
    return { state: "ok", reason: "catching up" };
  }
}

/** Plain-language explanation for the user. */
export function explainRecovery({ reason, step, result }) {
  const why = {
    connect: "The connection opened but the first sync never finished",
    progress: "Changes stopped moving between your browser and the server",
    reconnect: "You were disconnected",
  }[step] || "Sync needed attention";
  const out = {
    converged: "Both copies of the board now match.",
    diverged: "The board still differs from the server, so a full resync was attempted.",
    unverified: "The server could not confirm the result.",
  }[result] || "";
  return `${why}${reason ? " (" + reason + ")" : ""}. ${out}`.trim();
}
