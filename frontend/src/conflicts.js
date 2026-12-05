// Semantic Conflict Detector.
// Each log entry says who changed what, and what that person had already seen.
// Two edits are "concurrent" when neither person had seen the other's edit.
// This file is used by the browser AND by the server (server.cjs imports it).

// How many log entries from each browser are in this log
export function seenFrom(entries) {
  const seen = {};
  for (const e of entries) seen[e.client] = Math.max(seen[e.client] || 0, e.n);
  return seen;
}

const saw = (later, earlier) => (later.seen[earlier.client] || 0) >= earlier.n;
export const concurrent = (a, b) => a.client !== b.client && !saw(a, b) && !saw(b, a);

export function findConflicts(entries) {
  const byTarget = new Map();
  for (const e of entries) {
    if (!byTarget.has(e.target)) byTarget.set(e.target, []);
    byTarget.get(e.target).push(e);
  }

  const found = new Map();
  byTarget.forEach(function (list, target) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        if (!concurrent(a, b)) continue;

        let kind = null;
        if (a.field === "deleted" && b.field !== "deleted") kind = "deleted";
        else if (b.field === "deleted" && a.field !== "deleted") kind = "deleted";
        else if (a.field === b.field && a.field !== "deleted") {
          if (a.field === "text") kind = "text";
          else if (JSON.stringify(a.to) !== JSON.stringify(b.to)) kind = "value";
        }
        if (!kind) continue;

        const field = kind === "deleted" ? "deleted" : a.field;
        const pair = [a.client, b.client].sort().join("+");
        const key = target + "|" + field + "|" + pair;
        const old = found.get(key);
        // keep only the newest pair, so one disagreement shows as one card
        if (!old || a.time + b.time >= old.a.time + old.b.time) {
          // "settled" = somebody changed it again after seeing both versions
          const settled = list.some((c) => c !== a && c !== b && (c.field === a.field || c.field === b.field) && saw(c, a) && saw(c, b));
          found.set(key, { id: key + "|" + a.id + "|" + b.id, kind, field, target, a, b, settled });
        }
      }
    }
  });
  return [...found.values()].sort((x, y) => Math.max(y.a.time, y.b.time) - Math.max(x.a.time, x.b.time));
}

// Adds a status and the current value to every conflict.
//   detected   = found in the last 15 seconds
//   unresolved = found earlier and nobody settled it
//   resolved   = settled by a later edit, or resolved from the Inspector
// currentOf(target, field) returns the value on the board now (undefined if the object is gone).
export function enrichConflicts(entries, currentOf, resolutions, now) {
  const t = now || Date.now();
  const strip = (e) => ({
    name: e.name, color: e.color, offline: !!e.offline, field: e.field,
    from: e.from, to: e.to, time: e.time, label: e.label, snapshot: e.snapshot || null,
  });
  return findConflicts(entries).map(function (c) {
    const res = (resolutions && resolutions[c.id]) || null;
    const resolved = c.settled || !!res;
    const age = t - Math.max(c.a.time, c.b.time);
    return {
      id: c.id, kind: c.kind, field: c.field, target: c.target,
      label: c.a.label || c.b.label,
      a: strip(c.a), b: strip(c.b),
      status: resolved ? "resolved" : age < 15000 ? "detected" : "unresolved",
      settled: c.settled, resolution: res,
      current: currentOf(c.target, c.field),
    };
  });
}
