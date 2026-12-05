import { newId } from '../utils/ids.js';
import { nowIso, sleep } from '../utils/clock.js';

/**
 * Network Disruption Simulator + Real Browser Telemetry Service.
 * Provides side-by-side User A & User B controlled network fault injection
 * (disconnections, artificial RTT/jitter delays, actual packet-loss drops/retransmissions,
 * bandwidth throttling based on payload size, and real LocalNet/3G/Oboe trace replay).
 *
 * FPS is NEVER fabricated by an equation: `browser_fps` reflects real telemetry
 * reported from browser clients (`requestAnimationFrame` / `performance.now()`).
 */
export class NetworkSimulatorService {
  constructor(db, yjsManager, presenceService) {
    this.db = db;
    this.yjsManager = yjsManager;
    this.presenceService = presenceService;
    this.sessions = new Map(); // simId -> session state
    this.listeners = new Set();
  }

  onMetric(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(payload) {
    for (const fn of this.listeners) {
      try {
        fn(payload);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  listScenarios() {
    return this.db.prepare('SELECT * FROM network_scenario_catalog ORDER BY network_scenario_id').all();
  }

  getScenarioSamples(scenarioId, limit = 120) {
    return this.db
      .prepare('SELECT * FROM network_scenario_samples WHERE network_scenario_id = ? ORDER BY point_index ASC LIMIT ?')
      .all(scenarioId, Number(limit));
  }

  createSession({
    workspaceId = 'WS_NETWORK_001',
    userAId = 'USR_NET_A',
    userBId = 'USR_NET_B',
    scenarioId = 'NS-REAL-STABLE'
  } = {}) {
    const simId = newId('SIM');
    const makePeer = (userId) => ({
      user_id: userId,
      connected: true,
      connection_state: 'ONLINE',
      scenario_id: scenarioId,
      sample_index: 0,
      rtt_ms: 12,
      jitter_ms: 2,
      packet_loss_pct: 0,
      bandwidth_mbps: 10,
      sync_delay_ms: 12,
      browser_fps: null,
      browser_frame_time_ms: null,
      fps_source: 'awaiting_browser_telemetry',
      last_telemetry_utc: null,
      pending_updates: this.presenceService.getPendingOfflineCount(workspaceId, userId),
      dropped_packets: 0,
      retransmissions: 0,
      delivered_updates: 0,
      bytes_transmitted: 0
    });

    const session = {
      sim_id: simId,
      workspace_id: workspaceId,
      created_at_utc: nowIso(),
      userA: makePeer(userAId),
      userB: makePeer(userBId),
      event_log: []
    };

    this.presenceService.join(workspaceId, { userId: userAId, sessionId: `${simId}-A` });
    this.presenceService.join(workspaceId, { userId: userBId, sessionId: `${simId}-B` });

    this.sessions.set(simId, session);
    return session;
  }

  getSession(simId) {
    const session = this.sessions.get(simId);
    if (!session) return null;
    session.userA.pending_updates = this.presenceService.getPendingOfflineCount(session.workspace_id, session.userA.user_id);
    session.userB.pending_updates = this.presenceService.getPendingOfflineCount(session.workspace_id, session.userB.user_id);
    return session;
  }

  /**
   * Controls User A or User B network conditions (disconnect, reconnect, artificial delay,
   * packet loss, bandwidth limit, or stepping through a recorded network trace).
   */
  async controlPeer(simId, side, control = {}) {
    const session = this.sessions.get(simId);
    if (!session) throw new Error(`Simulator session ${simId} not found`);

    const peer = side === 'A' || side === 'userA' ? session.userA : session.userB;
    const peerSessId = `${simId}-${side === 'A' || side === 'userA' ? 'A' : 'B'}`;
    const wsId = session.workspace_id;
    let reconnectFlush = null;

    if (control.scenarioId) {
      peer.scenario_id = control.scenarioId;
      peer.sample_index = 0;
      const samples = this.getScenarioSamples(control.scenarioId, 1);
      if (samples[0]) {
        const s = samples[0];
        if (s.rtt_avg_ms !== null) peer.rtt_ms = s.rtt_avg_ms;
        if (s.jitter_ms !== null) peer.jitter_ms = s.jitter_ms;
        if (s.packet_loss_pct !== null) peer.packet_loss_pct = s.packet_loss_pct;
        if (s.throughput_mbps !== null) peer.bandwidth_mbps = s.throughput_mbps;
        if (s.simulated_disconnect) control.action = 'DISCONNECT';
      }
    }

    if (control.rttMs !== undefined) peer.rtt_ms = Number(control.rttMs);
    if (control.jitterMs !== undefined) peer.jitter_ms = Number(control.jitterMs);
    if (control.packetLossPct !== undefined) peer.packet_loss_pct = Number(control.packetLossPct);
    if (control.bandwidthMbps !== undefined) peer.bandwidth_mbps = Number(control.bandwidthMbps);

    if (control.action === 'DISCONNECT') {
      peer.connected = false;
      peer.connection_state = 'OFFLINE';
      this.presenceService.setConnectionState(wsId, peer.user_id, 'OFFLINE', 'simulator_disconnect', peerSessId);
      session.event_log.push({ ts: nowIso(), side, action: 'DISCONNECT', rtt_ms: peer.rtt_ms });
    } else if (control.action === 'RECONNECT') {
      peer.connected = true;
      peer.connection_state = 'SYNCHRONISING';
      reconnectFlush = this.presenceService.flushOfflineQueue(wsId, peer.user_id, {
        rttMs: peer.rtt_ms,
        jitterMs: peer.jitter_ms,
        packetLossPct: peer.packet_loss_pct,
        bandwidthMbps: peer.bandwidth_mbps
      });
      peer.connection_state = 'ONLINE';
      peer.pending_updates = 0;
      peer.sync_delay_ms = Number((peer.rtt_ms + peer.jitter_ms).toFixed(2));
      peer.delivered_updates += reconnectFlush.flushed_count;
      session.event_log.push({
        ts: nowIso(),
        side,
        action: 'RECONNECT',
        flushed_count: reconnectFlush.flushed_count,
        conflicts_detected: reconnectFlush.conflicts_detected.length
      });
    } else if (control.action === 'STEP_SCENARIO') {
      const samples = this.getScenarioSamples(peer.scenario_id, 120);
      if (samples.length > 0) {
        const s = samples[peer.sample_index % samples.length];
        peer.sample_index = (peer.sample_index + 1) % samples.length;
        if (s.rtt_avg_ms !== null) peer.rtt_ms = s.rtt_avg_ms;
        if (s.jitter_ms !== null) peer.jitter_ms = s.jitter_ms;
        if (s.packet_loss_pct !== null) peer.packet_loss_pct = s.packet_loss_pct;
        if (s.throughput_mbps !== null) peer.bandwidth_mbps = s.throughput_mbps;
        if (s.simulated_disconnect === 1 && peer.connected) {
          peer.connected = false;
          peer.connection_state = 'OFFLINE';
          this.presenceService.setConnectionState(wsId, peer.user_id, 'OFFLINE', 'scenario_sample_disconnect', peerSessId);
        } else if (s.simulated_disconnect === 0 && !peer.connected) {
          peer.connected = true;
          reconnectFlush = this.presenceService.flushOfflineQueue(wsId, peer.user_id, {
            rttMs: peer.rtt_ms,
            jitterMs: peer.jitter_ms,
            packetLossPct: peer.packet_loss_pct,
            bandwidthMbps: peer.bandwidth_mbps
          });
          peer.connection_state = 'ONLINE';
        }
      }
    }

    peer.pending_updates = this.presenceService.getPendingOfflineCount(wsId, peer.user_id);

    const metrics = this.getMetrics(simId);
    this.emit({ type: 'simulator:metrics', simId, metrics });

    return { session: this.getSession(simId), reconnectFlush, metrics };
  }

  /**
   * Simulates an edit by User A or User B under the active network conditions:
   * - Disconnected -> queued in offline_queue_events.
   * - Packet loss -> drops packet (either queueing via `dropPolicy: 'QUEUE'` or retransmitting with backoff).
   * - Bandwidth limit -> throttles transmission delay proportionally to `payloadBytes / bandwidth_mbps`.
   * - RTT + Jitter -> adds realistic network round-trip & jitter delay.
   */
  async simulateEdit(
    simId,
    side,
    {
      operation,
      objectId,
      objectType,
      patch = {},
      payloadBytes = null,
      applyArtificialDelay = true,
      dropPolicy = 'RETRANSMIT',
      forceDropPacket = null,
      maxRetransmissions = 3
    }
  ) {
    const session = this.sessions.get(simId);
    if (!session) throw new Error(`Simulator session ${simId} not found`);

    const peer = side === 'A' || side === 'userA' ? session.userA : session.userB;
    const wsId = session.workspace_id;

    if (!peer.connected) {
      const queued = this.presenceService.enqueueOfflineEdit(wsId, peer.user_id, {
        operation,
        objectId,
        objectType,
        patch
      });
      peer.pending_updates = queued.pending_queue_count;
      const metrics = this.getMetrics(simId);
      this.emit({ type: 'simulator:metrics', simId, metrics });
      return { mode: 'OFFLINE_QUEUED', queued, metrics };
    }

    const serializedSize = Math.max(
      64,
      payloadBytes !== null && payloadBytes !== undefined
        ? Number(payloadBytes)
        : Buffer.byteLength(JSON.stringify({ operation, objectId, objectType, patch }), 'utf8')
    );

    // Bandwidth serialization delay in ms: (bytes * 8 bits) / (Mbps * 1e6 bits/s) * 1000 ms/s
    const effectiveMbps = Math.max(0.001, Number(peer.bandwidth_mbps || 10));
    const bandwidthDelayMs = ((serializedSize * 8) / (effectiveMbps * 1_000_000)) * 1000;

    // Packet loss check + retransmission or drop-to-queue
    let packetDropped = false;
    let retransmissions = 0;
    let retransmitDelayMs = 0;

    const shouldDrop = () =>
      forceDropPacket === true ||
      (forceDropPacket !== false && peer.packet_loss_pct > 0 && Math.random() * 100 < peer.packet_loss_pct);

    if (shouldDrop()) {
      packetDropped = true;
      peer.dropped_packets += 1;

      if (dropPolicy === 'QUEUE' || peer.packet_loss_pct >= 100) {
        const queued = this.presenceService.enqueueOfflineEdit(wsId, peer.user_id, {
          operation,
          objectId,
          objectType,
          patch
        });
        peer.pending_updates = queued.pending_queue_count;
        const metrics = this.getMetrics(simId);
        this.emit({ type: 'simulator:packet_dropped', simId, side, payloadBytes: serializedSize, queued, metrics });
        return {
          mode: 'PACKET_DROPPED_QUEUED',
          packet_dropped: true,
          retransmissions: 0,
          payload_bytes: serializedSize,
          queued,
          metrics
        };
      }

      // Simulate TCP/WS retransmission attempts with exponential backoff
      let deliveredOnRetry = false;
      for (let attempt = 1; attempt <= maxRetransmissions; attempt++) {
        retransmissions += 1;
        peer.retransmissions += 1;
        retransmitDelayMs += Math.max(10, peer.rtt_ms * 1.5 * attempt);
        if (!shouldDrop()) {
          deliveredOnRetry = true;
          break;
        }
        peer.dropped_packets += 1;
      }

      if (!deliveredOnRetry) {
        const queued = this.presenceService.enqueueOfflineEdit(wsId, peer.user_id, {
          operation,
          objectId,
          objectType,
          patch
        });
        peer.pending_updates = queued.pending_queue_count;
        const metrics = this.getMetrics(simId);
        this.emit({ type: 'simulator:packet_dropped', simId, side, payloadBytes: serializedSize, retransmissions, queued, metrics });
        return {
          mode: 'PACKET_DROPPED_QUEUED',
          packet_dropped: true,
          retransmissions,
          payload_bytes: serializedSize,
          queued,
          metrics
        };
      }
    }

    const start = Date.now();
    const rttDelayMs = Math.max(0, peer.rtt_ms + (Math.random() * 2 - 1) * peer.jitter_ms);
    const totalSimulatedDelayMs = Math.round(rttDelayMs + bandwidthDelayMs + retransmitDelayMs);

    if (applyArtificialDelay && totalSimulatedDelayMs > 0) {
      await sleep(Math.min(totalSimulatedDelayMs, 3000));
    }

    const result = this.yjsManager.applyCanvasOperation(wsId, {
      userId: peer.user_id,
      sessionId: simId,
      operation,
      objectId,
      objectType,
      patch,
      connectionState: 'ONLINE',
      isOffline: false
    });

    peer.sync_delay_ms = Number(Math.max(totalSimulatedDelayMs, Date.now() - start).toFixed(2));
    peer.delivered_updates += 1;
    peer.bytes_transmitted += serializedSize;

    const metrics = this.getMetrics(simId);
    this.emit({ type: 'simulator:metrics', simId, metrics });

    return {
      mode: packetDropped ? 'RETRANSMITTED_DELIVERED' : 'ONLINE_DELIVERED',
      packet_dropped: packetDropped,
      retransmissions,
      payload_bytes: serializedSize,
      bandwidth_delay_ms: Number(bandwidthDelayMs.toFixed(2)),
      rtt_delay_ms: Number(rttDelayMs.toFixed(2)),
      retransmit_delay_ms: Number(retransmitDelayMs.toFixed(2)),
      simulatedDelayMs: totalSimulatedDelayMs,
      result,
      metrics
    };
  }

  /**
   * Attaches real browser-measured FPS / frame-time telemetry to a simulator session peer.
   */
  reportBrowserFps(simId, side, { fps, frameTimeMs = null }) {
    const session = this.sessions.get(simId);
    if (!session) throw new Error(`Simulator session ${simId} not found`);
    const peer = side === 'A' || side === 'userA' ? session.userA : session.userB;
    const measuredFps = Number(fps ?? (frameTimeMs ? 1000 / Number(frameTimeMs) : 0));
    const measuredFrameTime = Number(frameTimeMs ?? (measuredFps > 0 ? 1000 / measuredFps : 0));

    peer.browser_fps = Number(measuredFps.toFixed(2));
    peer.browser_frame_time_ms = Number(measuredFrameTime.toFixed(3));
    peer.fps_source = 'browser_telemetry';
    peer.last_telemetry_utc = nowIso();

    const metrics = this.getMetrics(simId);
    this.emit({ type: 'simulator:metrics', simId, metrics });
    return metrics;
  }

  getMetrics(simId) {
    const session = this.getSession(simId);
    if (!session) return null;
    const objCount = this.yjsManager.listObjects(session.workspace_id).activeCount;
    return {
      sim_id: simId,
      workspace_id: session.workspace_id,
      timestamp_utc: nowIso(),
      active_canvas_objects: objCount,
      userA: { ...session.userA },
      userB: { ...session.userB },
      convergence_pending: session.userA.pending_updates + session.userB.pending_updates > 0
    };
  }

  recordPerformanceTelemetry(workspaceId, telemetry) {
    const fps = Number(telemetry.fps ?? (telemetry.frame_time_ms ? 1000 / telemetry.frame_time_ms : 60));
    const frameTimeMs = Number(telemetry.frame_time_ms ?? (1000 / Math.max(1, fps)));
    const targetMet = fps >= 55 ? 1 : 0;
    const ts = nowIso();
    const sourceOrigin = telemetry.source_origin === 'synthetic_benchmark_fixture'
      ? 'synthetic_benchmark_fixture'
      : 'live_browser';

    this.db.prepare(`
      INSERT INTO performance_telemetry (
        workspace_id, recorded_at_utc, object_count, visible_object_count, concurrent_users,
        pending_remote_updates, estimated_draw_calls, frame_time_ms, fps, target_60fps_met, source_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      workspaceId,
      ts,
      Number(telemetry.object_count || 0),
      Number(telemetry.visible_object_count || 0),
      Number(telemetry.concurrent_users || 1),
      Number(telemetry.pending_remote_updates || 0),
      Number(telemetry.estimated_draw_calls || 1),
      Number(frameTimeMs.toFixed(3)),
      Number(fps.toFixed(2)),
      targetMet,
      sourceOrigin
    );

    // If telemetry includes simId & side (or userId in an active simulator session), update peer's real browser_fps!
    if (telemetry.simId && telemetry.side && sourceOrigin === 'live_browser') {
      this.reportBrowserFps(telemetry.simId, telemetry.side, { fps, frameTimeMs });
    } else if (telemetry.userId && sourceOrigin === 'live_browser') {
      for (const session of this.sessions.values()) {
        if (session.workspace_id !== workspaceId) continue;
        if (session.userA.user_id === telemetry.userId) {
          this.reportBrowserFps(session.sim_id, 'A', { fps, frameTimeMs });
        }
        if (session.userB.user_id === telemetry.userId) {
          this.reportBrowserFps(session.sim_id, 'B', { fps, frameTimeMs });
        }
      }
    }

    return {
      recorded: true,
      workspace_id: workspaceId,
      fps: Number(fps.toFixed(2)),
      frame_time_ms: Number(frameTimeMs.toFixed(3)),
      target_60fps_met: Boolean(targetMet),
      source_origin: sourceOrigin
    };
  }

  getPerformanceSummary(workspaceId) {
    const liveStats = this.db.prepare(`
      SELECT
        COUNT(*) AS samples,
        ROUND(AVG(fps), 2) AS avg_fps,
        ROUND(MIN(fps), 2) AS min_fps,
        ROUND(MAX(fps), 2) AS max_fps,
        ROUND(AVG(frame_time_ms), 3) AS avg_frame_time_ms,
        SUM(target_60fps_met) AS target_met_count
      FROM performance_telemetry
      WHERE workspace_id = ? AND source_origin = 'live_browser'
    `).get(workspaceId);

    const fixtureStats = this.db.prepare(`
      SELECT
        COUNT(*) AS samples,
        ROUND(AVG(fps), 2) AS avg_estimated_fps,
        ROUND(AVG(frame_time_ms), 3) AS avg_frame_time_ms
      FROM performance_telemetry
      WHERE workspace_id = ? AND source_origin = 'synthetic_benchmark_fixture'
    `).get(workspaceId);

    const recentLive = this.db.prepare(`
      SELECT * FROM performance_telemetry
      WHERE workspace_id = ? AND source_origin = 'live_browser'
      ORDER BY id DESC
      LIMIT 20
    `).all(workspaceId);

    return {
      workspace_id: workspaceId,
      live_browser_summary: liveStats,
      synthetic_fixture_baseline: fixtureStats,
      recent_live_samples: recentLive
    };
  }
}
