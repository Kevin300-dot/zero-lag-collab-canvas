// Adaptive Sync Scheduler + Network-Aware Performance Optimiser + Intelligent Sync Recovery.
// Critical Yjs document updates and local canvas rendering are never throttled here.
import * as Y from "yjs";
import { fingerprintBytes, diffStateVectors, StallDetector, explainRecovery } from "./syncTools.js";

const $ = (id) => document.getElementById(id);
const MODES = ["Normal", "Reduced", "Survival"];

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(test, timeoutMs, stepMs = 200) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (test()) return true; await sleep(stepMs); }
  return test();
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function createHealth({
  doc,
  provider,
  awareness,
  idb,
  apiBase = "",
  workspaceId,
  userId,
  sessionId,
  ensureMembership = async () => true,
  getCanvasMetrics = () => ({}),
  toast = () => {},
  isOnline = () => navigator.onLine,
  isManualOffline = () => false,
}) {
  const perf = {
    level: 0,
    fps: null,
    serverRtt: null,
    peerRtt: null,
    syncDelayMs: null,
    optimiser: true,
    pendingBytes: 0,
    offlineEdits: 0,
    redundant: 0,
    converge: "Waiting for peers",
    backendMode: "BALANCED",
    schedulerPolicy: null,
    backendConnected: false,
    recoveryStatus: "Idle",
    pendingUpload: 0,      // updates this browser has that the server lacks (state-vector diff)
    incoming: 0,           // updates the server has that this browser lacks
    digestOk: false,       // false when the server digest could not be fetched
    stall: "ok",
    stallReason: "",
    hashMatch: null,       // full-state fingerprint (includes deletions) equals the server's
    autoRecovery: true,
    recoveries: 0,
  };
  const stallDetector = new StallDetector();
  let lastRecoveryAt = 0;
  let hashMismatchPolls = 0;

  const events = [];
  const pingSamples = [];
  let fpsSource = () => null;
  let busySource = () => false;
  let onLevel = () => {};
  let onPolicy = () => {};
  let backendPolicy = null;
  let membershipReady = false;
  let membershipPromise = null;
  let wasConnected = false;
  let wasDown = false;
  let syncingSince = 0;
  let lastReconnectAt = 0;
  let lastLocalEdit = 0;
  let fpDirty = true;
  let localFingerprint = "";
  let timer = null;
  let pending = {};
  let pingFailures = 0;
  let lastServerRtt = null;
  let serverRttJitter = 0;
  let recoveryInFlight = false;

  const pill = $("health-pill");
  const panel = $("health-panel");
  const rows = $("health-rows");
  const logBox = $("health-log");
  const toggle = $("health-opt");
  const closeButton = $("health-close");

  function explain(message) {
    events.unshift({ t: Date.now(), text: message });
    if (events.length > 8) events.pop();
    paint();
  }

  async function api(path, { method = "GET", body } = {}) {
    const headers = { "x-user-id": userId };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${apiBase}/api${path}`, {
      method,
      headers,
      cache: "no-store",
      body: body === undefined ? undefined : JSON.stringify({ ...body, userId }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Backend request failed (${response.status})`);
    return data;
  }

  async function ensureMember() {
    if (membershipReady) return true;
    if (membershipPromise) return membershipPromise;
    membershipPromise = (async () => {
      await ensureMembership();
      membershipReady = true;
      perf.backendConnected = true;
      paint();
      return true;
    })().catch((error) => {
      perf.backendConnected = false;
      explain(`Backend workspace registration pending: ${error.message}`);
      return false;
    }).finally(() => { membershipPromise = null; });
    return membershipPromise;
  }

  // Adaptive Sync Scheduler: only awareness/presence is coalesced. Yjs document
  // updates, local PixiJS rendering and the user's own editing remain immediate.
  const peers = () => Math.max(0, awareness.getStates().size - 1);
  const measuredRtt = () => Math.max(perf.serverRtt || 0, perf.peerRtt || 0);
  const dragMs = () => {
    const local = Math.round((measuredRtt() < 80 ? 30 : measuredRtt() < 200 ? 50 : 80) * [1, 1.6, 2.5][perf.level]);
    const server = Number(backendPolicy?.cursor_update_hz) > 0 ? 1000 / Number(backendPolicy.cursor_update_hz) : 0;
    return Math.max(local, server);
  };
  const cursorMs = () => perf.optimiser
    ? Math.max([30, 100, 250][perf.level] * (peers() > 4 ? 2 : 1), dragMs())
    : 30;
  const presenceMs = () => perf.optimiser
    ? Math.max([60, 250, 700][perf.level], Number(backendPolicy?.awareness_coalesce_ms) || 0)
    : 60;
  const pingMs = () => [3000, 5000, 8000][perf.level];
  const showCursors = () => perf.level < 2;

  function flushPresence() {
    clearTimeout(timer);
    timer = null;
    const batch = pending;
    pending = {};
    if (busySource()) {
      const hold = {};
      for (const key of ["view", "selected", "fp"]) {
        if (key in batch) { hold[key] = batch[key]; delete batch[key]; }
      }
      if (Object.keys(hold).length) {
        pending = { ...hold, ...pending };
        timer = setTimeout(flushPresence, Math.max(250, presenceMs()));
      }
    }
    const keys = Object.keys(batch);
    if (!keys.length) return;
    const current = awareness.getLocalState() || {};
    if (!keys.some((key) => JSON.stringify(current[key]) !== JSON.stringify(batch[key]))) return;
    awareness.setLocalState(Object.assign({}, current, batch));
  }

  function queuePresence(field, value, immediate = false) {
    pending[field] = value;
    if (immediate) flushPresence();
    else if (!timer) timer = setTimeout(flushPresence, presenceMs());
  }

  function paint() {
    if (!pill) return;
    pill.textContent = `Health: ${perf.optimiser ? MODES[perf.level] : "Optimiser off"}${Number.isFinite(perf.fps) ? ` | ${Math.round(perf.fps)} fps` : ""}`;
    pill.className = `pill health l${perf.optimiser ? perf.level : 0}`;
    if (!panel || panel.hidden || !rows) return;
    const metrics = [
      ["Mode", `${MODES[perf.level]}${perf.optimiser ? "" : " (off)"}`],
      ["Browser FPS", Number.isFinite(perf.fps) ? `${Math.round(perf.fps)} (measured)` : "Waiting for renderer"],
      ["Server RTT", perf.serverRtt == null ? "-" : `${perf.serverRtt} ms (measured)`],
      ["Teammate RTT", perf.peerRtt == null ? "-" : `${Math.round(perf.peerRtt)} ms (measured)`],
      ["Sync delay", perf.syncDelayMs == null ? "-" : `${perf.syncDelayMs} ms (estimated: half of measured RTT)`],
      ["RTT jitter", `${Math.round(serverRttJitter)} ms (probe variation)`],
      ["Pending upload", perf.digestOk ? `${perf.pendingUpload} update(s) not yet on the server` : "unknown (server digest unavailable)"],
      ["Incoming", perf.digestOk ? `${perf.incoming} update(s) not yet received` : "unknown"],
      ["Duplicate / no-op updates", `${perf.redundant} received and ignored`],
      ["Socket buffered bytes", `${perf.pendingBytes} B`],
      ["Updates made while offline", String(perf.offlineEdits)],
      ["Sync health", perf.stall === "stalled" ? `STALLED: ${perf.stallReason}` : perf.stall === "idle" ? "Offline" : "OK"],
      ["Auto recoveries", `${perf.recoveries}${perf.autoRecovery ? "" : " (paused after a persistent mismatch)"}`],
      ["Backend policy", perf.backendMode],
      ["Presence coalescing", perf.schedulerPolicy ? `${perf.schedulerPolicy.awarenessCoalesceMs} ms` : "Waiting"],
      ["Recommended cursor rate", perf.schedulerPolicy ? `${perf.schedulerPolicy.cursorUpdateHz} Hz` : "Waiting"],
      ["Document updates", perf.schedulerPolicy?.documentUpdates || "Immediate (default)"],
      ["Backend connection", perf.backendConnected ? "Connected" : "Not connected"],
      ["Recovery", perf.recoveryStatus],
      ["Replica check", perf.converge],
    ];
    rows.textContent = "";
    for (const [label, value] of metrics) {
      const row = document.createElement("div");
      row.className = "hrow";
      const a = document.createElement("span"); a.textContent = label;
      const b = document.createElement("b"); b.textContent = value;
      row.append(a, b); rows.append(row);
    }
    if (logBox) {
      logBox.textContent = "";
      if (!events.length) logBox.textContent = "No performance or recovery events yet.";
      for (const event of events) {
        const item = document.createElement("div");
        item.className = "hlog";
        item.textContent = `${new Date(event.t).toLocaleTimeString()}  ${event.text}`;
        logBox.append(item);
      }
    }
  }

  pill?.addEventListener("click", () => { if (panel) panel.hidden = !panel.hidden; paint(); });
  closeButton?.addEventListener("click", () => { if (panel) panel.hidden = true; });
  toggle?.addEventListener("change", () => {
    perf.optimiser = toggle.checked;
    if (!perf.optimiser) { perf.level = 0; onLevel(0); }
    explain(perf.optimiser ? "Performance optimiser enabled." : "Performance optimiser disabled; background presence returns to normal rates.");
  });

  function applyBackendPolicy(result) {
    const optimization = result?.optimization || result?.decision || result;
    const policy = optimization?.policy || optimization?.decision?.policy || null;
    if (!policy) return;
    backendPolicy = policy;
    perf.backendMode = policy.mode || optimization.mode || "BALANCED";
    perf.schedulerPolicy = optimization.scheduler_policy || null;
    onPolicy(policy.client_directives || {}, policy);
    paint();
  }

  function evaluate() {
    const value = Number(fpsSource());
    perf.fps = Number.isFinite(value) && value > 0 ? value : null;
    if (!perf.optimiser || document.hidden || !Number.isFinite(perf.fps)) return paint();
    const rtt = measuredRtt();
    let desired = 0;
    if (perf.fps < 30 || rtt > 400) desired = 1;
    if (perf.fps < 18 || rtt > 1000) desired = 2;
    if (desired > perf.level) {
      perf.level = desired;
      onLevel(desired);
      explain(`Switched to ${MODES[desired]} mode (${Math.round(perf.fps)} FPS, ${Math.round(rtt)} ms RTT). Document updates remain immediate.`);
    } else if (desired < perf.level) {
      calmDown += 1;
      if (calmDown >= 5) { perf.level -= 1; calmDown = 0; onLevel(perf.level); explain(`Conditions improved. Returned to ${MODES[perf.level]} mode.`); }
    } else calmDown = 0;
    paint();
  }
  let calmDown = 0;
  setInterval(evaluate, 1000);

  async function pingServer() {
    if (isOnline() && !document.hidden) {
      const start = performance.now();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3500);
      try {
        const response = await fetch(`${apiBase}/api/ping?t=${Date.now()}`, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        perf.serverRtt = Math.round(performance.now() - start);
        pingFailures = 0;
        if (lastServerRtt !== null) {
          const diff = Math.abs(perf.serverRtt - lastServerRtt);
          pingSamples.push(diff); if (pingSamples.length > 8) pingSamples.shift();
          serverRttJitter = pingSamples.reduce((a, b) => a + b, 0) / pingSamples.length;
        }
        lastServerRtt = perf.serverRtt;
      } catch {
        perf.serverRtt = null;
        pingFailures += 1;
      } finally { clearTimeout(timeout); paint(); }
    } else { perf.serverRtt = null; }
    setTimeout(pingServer, pingMs());
  }
  pingServer();

  setInterval(() => {
    perf.pendingBytes = provider.ws?.bufferedAmount || 0;
    paint();
  }, 1000);

  doc.on("update", (_update, origin) => {
    fpDirty = true;
    if (origin === provider || origin === idb || origin === "recovery") return;
    lastLocalEdit = performance.now();
    if (!provider.wsconnected || !provider.synced) perf.offlineEdits += 1;
  });
  doc.on("afterTransaction", (transaction) => {
    if (transaction.origin === provider && transaction.changed.size === 0 && transaction.deleteSet.clients.size === 0) {
      perf.redundant += 1;
    }
  });

  function fullFingerprint() {
    // state vector + delete set, so a difference in *deletions* is detected too
    return fingerprintBytes(Y.encodeSnapshot(Y.snapshot(doc)));
  }

  async function verifyRecovery(reason, step = "reconnect") {
    if (!membershipReady && !(await ensureMember())) return null;
    try {
      const started = await api(`/workspaces/${encodeURIComponent(workspaceId)}/sync-recovery/start`, {
        method: "POST",
        body: { sessionId, reason, lastKnownSequenceNo: null },
      });
      const recoveryId = started.recovery?.recovery_id;
      if (!recoveryId) throw new Error("Recovery session was not returned by the backend");
      perf.recoveryStatus = "Verifying";
      paint();
      // y-websocket already exchanges pending IndexedDB/Yjs updates; this records and checks the outcome.
      const checked = await api(`/workspaces/${encodeURIComponent(workspaceId)}/sync-recovery/${encodeURIComponent(recoveryId)}/verify`, {
        method: "POST",
        body: { clientStateVectorB64: bytesToBase64(Y.encodeStateVector(doc)), clientStateHash: fullFingerprint() },
      });
      const result = checked.result || {};
      perf.recoveryStatus = result.converged ? "Converged" : "Not converged";
      explain(explainRecovery({ step, reason: reason.toLowerCase().replaceAll("_", " "), result: result.converged ? "converged" : "diverged" }));
      return result;
    } catch (error) {
      perf.recoveryStatus = "Backend verification unavailable";
      explain(`Recovery check could not be recorded: ${error.message}`);
      return null;
    } finally { paint(); }
  }

  // ---- Pending/incoming counts from the server's state vector (cheap digest endpoint) ----
  async function fetchDigest() {
    const d = await api(`/workspaces/${encodeURIComponent(workspaceId)}/yjs/digest`);
    const serverSv = Y.decodeStateVector(base64ToBytes(d.stateVectorB64));
    const localSv = Y.decodeStateVector(Y.encodeStateVector(doc)); // taken AFTER the response, so fresh edits don't look missing
    return { ...diffStateVectors(localSv, serverSv), serverHash: d.stateHash, serverSv };
  }

  async function pollDigest() {
    if (!isOnline() || isManualOffline() || !provider.wsconnected || document.hidden) {
      perf.pendingUpload = 0; perf.incoming = 0; perf.digestOk = false; return;
    }
    if (!(await ensureMember())) return;
    try {
      const d = await fetchDigest();
      perf.pendingUpload = d.pending; perf.incoming = d.incoming; perf.digestOk = true;
      const quiet = performance.now() - lastLocalEdit > 2000;
      if (d.converged && quiet) {
        const same = d.serverHash === fullFingerprint();
        perf.hashMatch = same;
        hashMismatchPolls = same ? 0 : hashMismatchPolls + 1;
      } else if (!d.converged) { perf.hashMatch = null; hashMismatchPolls = 0; }
    } catch { perf.digestOk = false; perf.pendingUpload = 0; perf.incoming = 0; }
    paint();
  }
  setInterval(pollDigest, 3000);

  // ---- Recovery: reconnect -> (if still different) full two-way resync -> verify -> explain ----
  async function recover(step, reason) {
    if (recoveryInFlight || !perf.autoRecovery || Date.now() - lastRecoveryAt < 15000) return;
    lastRecoveryAt = Date.now();
    recoveryInFlight = true;
    perf.recoveries += 1;
    perf.recoveryStatus = "Recovering";
    explain(`Sync problem detected: ${reason}. Reconnecting and re-exchanging changes with the server.`);
    try {
      provider.disconnect();
      await sleep(250);
      if (!isManualOffline()) provider.connect();
      await waitFor(() => provider.wsconnected && provider.synced, 8000);
      let d = null;
      try { d = await fetchDigest(); } catch { /* handled below */ }
      const stillDifferent = !d || !d.converged || d.serverHash !== fullFingerprint();
      if (stillDifferent && provider.wsconnected) {
        // full two-way resync over REST: pull what we lack, push what the server lacks
        const localSv = bytesToBase64(Y.encodeStateVector(doc));
        const state = await api(`/workspaces/${encodeURIComponent(workspaceId)}/yjs/state?stateVectorB64=${encodeURIComponent(localSv)}`);
        Y.applyUpdate(doc, base64ToBytes(state.updateB64), "recovery");
        const upload = Y.encodeStateAsUpdate(doc, base64ToBytes(state.stateVectorB64));
        await api(`/workspaces/${encodeURIComponent(workspaceId)}/yjs/sync`, {
          method: "POST",
          body: { updateB64: bytesToBase64(upload), meta: { reason: "client_recovery" } },
        });
        await sleep(400);
      }
      const result = await verifyRecovery(reason, step);
      if (result && !result.converged && step === "hash") {
        perf.autoRecovery = false; // fingerprints still differ after a full resync: stop retrying, tell the user
        explain("Fingerprints still differ after a full resync, so automatic recovery was paused to avoid a loop. Please reload this tab.");
      }
    } catch (error) {
      perf.recoveryStatus = "Recovery failed";
      explain(`Automatic recovery failed: ${error.message}`);
    } finally { recoveryInFlight = false; paint(); }
  }

  // Stall watchdog: runs every second
  setInterval(() => {
    const verdict = stallDetector.observe({
      now: performance.now(),
      shouldBeOnline: isOnline() && !isManualOffline() && !document.hidden,
      wsConnected: provider.wsconnected,
      synced: provider.synced,
      pending: perf.digestOk ? perf.pendingUpload : 0,
      incoming: perf.digestOk ? perf.incoming : 0,
    });
    if (verdict.state !== perf.stall) { perf.stall = verdict.state; perf.stallReason = verdict.reason; paint(); }
    if (verdict.state === "stalled") {
      perf.stallReason = verdict.reason;
      stallDetector.reset();
      recover(/never completed/.test(verdict.reason) ? "connect" : "progress", verdict.reason);
    } else if (hashMismatchPolls >= 2 && !recoveryInFlight) {
      hashMismatchPolls = 0;
      recover("hash", "replicas have the same updates but different deletions");
    }
  }, 1000);

  provider.on("status", async (event) => {
    if (event.status === "connected") {
      wasConnected = true;
      await ensureMember();
    } else if (event.status === "disconnected" && wasConnected) {
      wasDown = true;
      perf.recoveryStatus = "Waiting for reconnect";
      paint();
    }
  });

  provider.on("sync", async (synced) => {
    if (!synced) return;
    await ensureMember();
    if (wasDown) {
      wasDown = false;
      const edits = perf.offlineEdits;
      perf.offlineEdits = 0;
      explain(`Reconnected and synchronised. ${edits} locally counted edit(s) were made while offline.`);
      setTimeout(() => verifyRecovery("RECONNECT_AFTER_OFFLINE", "reconnect"), 450);
    }
  });

  let lastTelemetryAt = 0;
  async function sendTelemetry() {
    if (!provider.wsconnected || !provider.synced || !isOnline() || isManualOffline()) return;
    if (!(await ensureMember())) return;
    const fps = Number(fpsSource());
    if (!Number.isFinite(fps) || fps < 0.1) return;
    const canvas = getCanvasMetrics() || {};
    const peerRtt = Number.isFinite(perf.peerRtt) ? perf.peerRtt : null;
    const delayBasis = peerRtt !== null ? peerRtt : (Number.isFinite(perf.serverRtt) ? perf.serverRtt : null);
    const syncDelay = delayBasis === null ? 0 : Math.round(delayBasis / 2); // explicitly an estimate (half an RTT)
    perf.syncDelayMs = delayBasis === null ? null : syncDelay;
    const payload = {
      fps: Math.max(0.1, Math.min(500, fps)),
      frame_time_ms: Math.max(0.1, Math.min(10000, 1000 / fps)),
      object_count: Math.max(0, Number(canvas.objectCount || 0)),
      concurrent_users: Math.max(1, Number(canvas.concurrentUsers || 1)),
      pending_remote_updates: Math.max(0, perf.pendingUpload + perf.incoming),
      rtt_ms: Math.max(0, Number(Math.max(perf.serverRtt || 0, peerRtt || 0))),
      jitter_ms: Math.max(0, Number(serverRttJitter || 0)),
      sync_delay_ms: syncDelay,
      source_origin: "live_browser",
      sync_delay_source: delayBasis === null ? "unavailable" : (peerRtt !== null ? "estimated_from_peer_rtt" : "estimated_from_server_rtt"),
      userId,
    };
    try {
      const result = await api(`/workspaces/${encodeURIComponent(workspaceId)}/performance/telemetry`, { method: "POST", body: payload });
      perf.backendConnected = true;
      applyBackendPolicy(result);
      lastTelemetryAt = Date.now();
    } catch (error) {
      perf.backendConnected = false;
      if (Date.now() - lastTelemetryAt > 15000) explain(`Performance telemetry unavailable: ${error.message}`);
    }
    paint();
  }
  setInterval(sendTelemetry, 5000);

  // Full-state fingerprint (state vector + deletions) for a lightweight peer consistency indicator.
  // A 64-bit non-cryptographic hash: a sanity check, not a proof.
  setInterval(() => {
    if (!fpDirty) return;
    fpDirty = false;
    localFingerprint = fullFingerprint();
    queuePresence("fp", localFingerprint);
  }, 2000);

  awareness.on("change", () => {
    const others = [];
    awareness.getStates().forEach((state, clientId) => {
      if (clientId !== doc.clientID && state.fp) others.push(state.fp);
    });
    if (!others.length) perf.converge = "No peers to compare yet";
    else if (others.every((value) => value === localFingerprint)) perf.converge = `Full state matches ${others.length} teammate(s)`;
    else perf.converge = "Differs from a teammate or still synchronising";
    paint();
  });

  // Retry workspace registration once the auto-created Yjs room exists.
  provider.on("status", (event) => {
    if (event.status === "connected") ensureMember();
  });

  if (provider.wsconnected) ensureMember();
  paint();
  return {
    perf,
    dragMs,
    cursorMs,
    presenceMs,
    pingMs,
    showCursors,
    queuePresence,
    flushPresence,
    paint,
    setFpsSource: (source) => { fpsSource = source; },
    setBusySource: (source) => { busySource = source; },
    setOnLevel: (callback) => { onLevel = callback; },
    setOnPolicy: (callback) => { onPolicy = callback; },
    setPeerRtt: (value) => { perf.peerRtt = value == null || value === "" ? null : (Number.isFinite(Number(value)) ? Number(value) : null); paint(); },
  };
}
