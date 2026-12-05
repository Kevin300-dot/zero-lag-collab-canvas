import { newId } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';

/**
 * Network-Aware Performance Optimiser.
 * Converts real browser/network telemetry into a compact, versioned policy.
 * The backend publishes recommendations; canvas rendering adaptations are
 * applied by the frontend. Document/CRDT updates always remain immediate.
 */
export class NetworkAwarePerformanceOptimizer {
  constructor(db, syncScheduler, options = {}) {
    this.db = db;
    this.syncScheduler = syncScheduler;
    this.persistIntervalMs = options.persistIntervalMs ?? 1500;
    this.lastPersistedAt = new Map();
    this.lastPolicySignature = new Map();
    this.listeners = new Set();
  }

  onPolicy(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event) {
    for (const fn of this.listeners) {
      try { fn(event); } catch { /* isolate listeners */ }
    }
  }

  evaluate(workspaceId, telemetry = {}) {
    const fps = validNumber(telemetry.fps, null);
    const frameTimeMs = validNumber(telemetry.frame_time_ms, fps ? 1000 / fps : null);
    const rttMs = validNumber(telemetry.rtt_ms, 0);
    const jitterMs = validNumber(telemetry.jitter_ms, 0);
    const packetLossPct = validNumber(telemetry.packet_loss_pct, 0);
    const syncDelayMs = validNumber(telemetry.sync_delay_ms, 0);
    const pendingUpdates = Math.max(0, Math.round(validNumber(telemetry.pending_remote_updates, 0)));
    const objectCount = Math.max(0, Math.round(validNumber(telemetry.object_count, 0)));
    const visibleObjectCount = Math.max(0, Math.round(validNumber(telemetry.visible_object_count, objectCount)));

    const reasons = [];
    const renderPressure = fps !== null && fps < 50;
    const severeRenderPressure = fps !== null && fps < 35;
    const networkDegraded = rttMs > 180 || jitterMs > 55 || packetLossPct > 2;
    const syncBacklog = pendingUpdates > 30 || syncDelayMs > 750;

    if (renderPressure) reasons.push('LOW_BROWSER_FPS');
    if (networkDegraded) reasons.push('NETWORK_DEGRADED');
    if (syncBacklog) reasons.push('SYNC_BACKLOG');
    if (objectCount > 500 || visibleObjectCount > 350) reasons.push('LARGE_CANVAS');

    let mode = 'BALANCED';
    if (severeRenderPressure || (networkDegraded && syncBacklog)) mode = 'PROTECT_RESPONSIVENESS';
    else if (renderPressure) mode = 'RENDER_PRESSURE';
    else if (syncBacklog) mode = 'SYNC_BACKLOG';
    else if (networkDegraded) mode = 'NETWORK_DEGRADED';
    else if (reasons.includes('LARGE_CANVAS')) mode = 'LARGE_CANVAS';

    // This is a client policy, not a false claim that the backend can control PixiJS.
    const awarenessCoalesceMs = syncBacklog ? 140 : networkDegraded ? 90 : renderPressure ? 65 : 40;
    const cursorUpdateHz = syncBacklog ? 8 : networkDegraded ? 12 : renderPressure ? 15 : 25;
    const backgroundBatchMs = syncBacklog ? 650 : networkDegraded ? 400 : 180;
    const policy = {
      mode,
      revision: 1,
      generated_at_utc: nowIso(),
      valid_for_ms: 5000,
      document_updates: 'IMMEDIATE',
      awareness_coalesce_ms: awarenessCoalesceMs,
      cursor_update_hz: cursorUpdateHz,
      background_batch_ms: backgroundBatchMs,
      pause_nonessential_background_work: syncBacklog,
      client_directives: {
        keep_local_edits_responsive: true,
        use_viewport_culling: true,
        reduce_nonessential_animations: renderPressure,
        reduce_expensive_canvas_effects: severeRenderPressure,
        defer_offscreen_rendering: renderPressure || reasons.includes('LARGE_CANVAS'),
        recommended_presence_rate_hz: cursorUpdateHz
      }
    };

    const observed = {
      fps,
      frame_time_ms: frameTimeMs,
      rtt_ms: rttMs,
      jitter_ms: jitterMs,
      packet_loss_pct: packetLossPct,
      sync_delay_ms: syncDelayMs,
      pending_remote_updates: pendingUpdates,
      object_count: objectCount,
      visible_object_count: visibleObjectCount,
      source_origin: telemetry.source_origin === 'synthetic_benchmark_fixture' ? 'synthetic_benchmark_fixture' : 'live_browser'
    };

    const schedulerPolicy = this.syncScheduler.setWorkspacePolicy(workspaceId, {
      mode,
      awarenessCoalesceMs,
      backgroundBatchMs,
      cursorUpdateHz,
      backgroundWorkPaused: syncBacklog
    });

    const signature = JSON.stringify({ mode, awarenessCoalesceMs, cursorUpdateHz, backgroundBatchMs, syncBacklog, renderPressure });
    const previousSignature = this.lastPolicySignature.get(workspaceId);
    const changed = previousSignature !== signature;
    const lastPersisted = this.lastPersistedAt.get(workspaceId) || 0;
    const shouldPersist = changed || (Date.now() - lastPersisted >= this.persistIntervalMs);
    let decisionId = null;

    if (shouldPersist) {
      decisionId = newId('OPT');
      this.db.prepare(`
        INSERT INTO performance_optimizer_decisions (
          decision_id, workspace_id, user_id, recorded_at_utc, performance_mode,
          reason_codes_json, observed_metrics_json, policy_json, source_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        decisionId, workspaceId, telemetry.user_id || telemetry.userId || null, nowIso(), mode,
        JSON.stringify(reasons), JSON.stringify(observed), JSON.stringify(policy), observed.source_origin
      );
      this.lastPersistedAt.set(workspaceId, Date.now());
      this.lastPolicySignature.set(workspaceId, signature);
    }

    const result = {
      decision_id: decisionId,
      workspace_id: workspaceId,
      changed,
      mode,
      reasons,
      observed_metrics: observed,
      policy,
      scheduler_policy: schedulerPolicy,
      note: 'Document/CRDT updates remain immediate. Client rendering directives must be applied by the frontend.'
    };

    if (changed) this.emit({ type: 'performance:policy', workspaceId, decision: result });
    return result;
  }

  getLatest(workspaceId) {
    const row = this.db.prepare(`
      SELECT * FROM performance_optimizer_decisions
      WHERE workspace_id = ? ORDER BY recorded_at_utc DESC LIMIT 1
    `).get(workspaceId);
    if (!row) return { workspace_id: workspaceId, mode: 'BALANCED', policy: this.syncScheduler.getPolicy(workspaceId), decision: null };
    return {
      workspace_id: workspaceId,
      mode: row.performance_mode,
      decision: {
        ...row,
        reason_codes: safeParse(row.reason_codes_json, []),
        observed_metrics: safeParse(row.observed_metrics_json, {}),
        policy: safeParse(row.policy_json, {})
      },
      scheduler_policy: this.syncScheduler.getPolicy(workspaceId)
    };
  }

  listDecisions(workspaceId, limit = 20) {
    return this.db.prepare(`
      SELECT decision_id, user_id, recorded_at_utc, performance_mode,
             reason_codes_json, observed_metrics_json, policy_json, source_origin
      FROM performance_optimizer_decisions
      WHERE workspace_id = ? ORDER BY recorded_at_utc DESC LIMIT ?
    `).all(workspaceId, limit).map((row) => ({
      ...row,
      reason_codes: safeParse(row.reason_codes_json, []),
      observed_metrics: safeParse(row.observed_metrics_json, {}),
      policy: safeParse(row.policy_json, {})
    }));
  }
}

function validNumber(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function safeParse(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}
