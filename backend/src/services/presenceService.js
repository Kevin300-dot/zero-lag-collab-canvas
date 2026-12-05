import { CONNECTION_STATES } from '../config.js';
import { newId } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';

/**
 * Tracks multi-user, multi-session presence (active users, multiple browser tabs/sessions,
 * avatars, live cursors, selected objects) and manages connection & sync state transitions
 * (`ONLINE`, `OFFLINE`, `RECONNECTING`, `SYNCHRONISING`, `SYNCHRONISED`) plus offline edit
 * queueing & auto-sync flush.
 */
export class PresenceAndSyncService {
  constructor(db, yjsManager) {
    this.db = db;
    this.yjsManager = yjsManager;
    // Map<workspaceId, Map<sessionId, SessionPresenceState>>
    this.rooms = new Map();
    this.listeners = new Set();
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event) {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  _getRoom(workspaceId) {
    if (!this.rooms.has(workspaceId)) {
      this.rooms.set(workspaceId, new Map());
    }
    return this.rooms.get(workspaceId);
  }

  _getUserSessions(workspaceId, userId) {
    const room = this._getRoom(workspaceId);
    const out = [];
    for (const s of room.values()) {
      if (s.user_id === userId) out.push(s);
    }
    return out;
  }

  join(workspaceId, { userId, sessionId = null, cursorX = 0, cursorY = 0 }) {
    const resolvedSessionId = sessionId || newId('SESS');
    const user = this.db.prepare('SELECT * FROM users WHERE user_id = ?').get(userId);
    const room = this._getRoom(workspaceId);
    const ts = nowIso();
    const hadPriorSessions = this._getUserSessions(workspaceId, userId).length > 0;

    const state = {
      workspace_id: workspaceId,
      user_id: userId,
      session_id: resolvedSessionId,
      display_name: user?.display_name || userId,
      color_hex: user?.color_hex || '#2563EB',
      avatar_url: user?.avatar_url || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(userId)}`,
      cursor_x: Number(cursorX),
      cursor_y: Number(cursorY),
      selected_object_id: null,
      connection_state: 'ONLINE',
      pending_queue_count: this.getPendingOfflineCount(workspaceId, userId),
      last_seen_utc: ts
    };

    room.set(resolvedSessionId, state);
    if (!hadPriorSessions) {
      this._recordConnectionState(workspaceId, resolvedSessionId, userId, 'ONLINE', 'workspace_join', ts);
    }

    this.emit({
      type: 'presence:updated',
      workspaceId,
      presence: this.getWorkspacePresence(workspaceId),
      actor: state
    });
    return state;
  }

  leave(workspaceId, userId, sessionId = null) {
    const room = this._getRoom(workspaceId);
    let removedAny = false;

    if (sessionId) {
      if (room.has(sessionId)) {
        room.delete(sessionId);
        removedAny = true;
      }
    } else {
      for (const [sid, entry] of room.entries()) {
        if (entry.user_id === userId) {
          room.delete(sid);
          removedAny = true;
        }
      }
    }

    if (!removedAny) return { left: false, userId, sessionId };

    const remaining = this._getUserSessions(workspaceId, userId);
    if (remaining.length === 0) {
      this._recordConnectionState(workspaceId, sessionId || 'SESSION_END', userId, 'OFFLINE', 'workspace_leave', nowIso());
      this.emit({
        type: 'presence:left',
        workspaceId,
        userId,
        sessionId,
        presence: this.getWorkspacePresence(workspaceId)
      });
    } else {
      this.emit({
        type: 'presence:updated',
        workspaceId,
        userId,
        closedSessionId: sessionId,
        remainingSessions: remaining.length,
        presence: this.getWorkspacePresence(workspaceId)
      });
    }

    return { left: remaining.length === 0, userId, sessionId, remaining_sessions: remaining.length };
  }

  updateCursor(workspaceId, userId, { cursorX, cursorY, sessionId = null }) {
    const room = this._getRoom(workspaceId);
    let entry = sessionId ? room.get(sessionId) : this._getUserSessions(workspaceId, userId)[0];
    if (!entry) {
      entry = this.join(workspaceId, { userId, sessionId });
    }
    entry.cursor_x = Number(cursorX ?? entry.cursor_x);
    entry.cursor_y = Number(cursorY ?? entry.cursor_y);
    entry.last_seen_utc = nowIso();
    this.emit({
      type: 'presence:cursor',
      workspaceId,
      userId,
      sessionId: entry.session_id,
      cursor_x: entry.cursor_x,
      cursor_y: entry.cursor_y
    });
    return entry;
  }

  selectObject(workspaceId, userId, selectedObjectId = null, sessionId = null) {
    const room = this._getRoom(workspaceId);
    let entry = sessionId ? room.get(sessionId) : this._getUserSessions(workspaceId, userId)[0];
    if (!entry) {
      entry = this.join(workspaceId, { userId, sessionId });
    }
    entry.selected_object_id = selectedObjectId;
    entry.last_seen_utc = nowIso();
    this.emit({
      type: 'presence:selection',
      workspaceId,
      userId,
      sessionId: entry.session_id,
      selected_object_id: selectedObjectId
    });
    return entry;
  }

  setConnectionState(workspaceId, userId, newState, reason = 'status_update', sessionId = null) {
    if (!CONNECTION_STATES.has(newState)) {
      throw new Error(`Invalid connection state: ${newState}`);
    }
    const room = this._getRoom(workspaceId);
    let targets = sessionId && room.has(sessionId) ? [room.get(sessionId)] : this._getUserSessions(workspaceId, userId);
    if (targets.length === 0) {
      targets = [this.join(workspaceId, { userId, sessionId })];
    }

    const ts = nowIso();
    const previousState = targets[0].connection_state;
    for (const entry of targets) {
      entry.connection_state = newState;
      entry.last_seen_utc = ts;
    }

    this._recordConnectionState(workspaceId, targets[0].session_id, userId, newState, reason, ts);

    this.emit({
      type: 'connection:state',
      workspaceId,
      userId,
      sessionId: targets[0].session_id,
      previousState,
      newState,
      reason,
      pendingQueueCount: targets[0].pending_queue_count,
      timestampUtc: ts
    });

    return targets[0];
  }

  /**
   * Returns aggregated active user presence (preserving multi-session counts)
   * so one user with multiple tabs/sessions stays online until all sessions close.
   */
  getWorkspacePresence(workspaceId) {
    const room = this._getRoom(workspaceId);
    const byUser = new Map();

    for (const s of room.values()) {
      const existing = byUser.get(s.user_id);
      if (!existing) {
        byUser.set(s.user_id, {
          ...s,
          session_count: 1,
          session_ids: [s.session_id]
        });
      } else {
        existing.session_count += 1;
        existing.session_ids.push(s.session_id);
        if (s.last_seen_utc >= existing.last_seen_utc) {
          existing.cursor_x = s.cursor_x;
          existing.cursor_y = s.cursor_y;
          existing.selected_object_id = s.selected_object_id ?? existing.selected_object_id;
          existing.last_seen_utc = s.last_seen_utc;
        }
        if (s.connection_state === 'ONLINE') {
          existing.connection_state = 'ONLINE';
        }
      }
    }

    return Array.from(byUser.values());
  }

  getWorkspaceSessions(workspaceId) {
    return Array.from(this._getRoom(workspaceId).values());
  }

  getPendingOfflineCount(workspaceId, userId) {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM offline_queue_events WHERE workspace_id = ? AND user_id = ? AND queue_status = 'PENDING'")
      .get(workspaceId, userId);
    return row?.cnt || 0;
  }

  /**
   * Queues an offline canvas operation or Yjs binary update made while disconnected.
   */
  enqueueOfflineEdit(
    workspaceId,
    userId,
    { operation, objectId, objectType, patch, yjsUpdateB64, timestampUtc = nowIso(), causalParentEventIds = [] }
  ) {
    const sessions = this._getUserSessions(workspaceId, userId);
    const active = sessions[0] || this.join(workspaceId, { userId });
    if (active.connection_state !== 'OFFLINE') {
      this.setConnectionState(workspaceId, userId, 'OFFLINE', 'offline_edit_enqueued');
    }

    const existingCount = this.getPendingOfflineCount(workspaceId, userId);
    const queueEventId = newId('Q');
    const canvasEventId = newId('EVT-OFF');
    const payload = { operation, objectId, objectType, patch, timestampUtc, causalParentEventIds };
    const payloadStr = JSON.stringify(payload);

    this.db.prepare(`
      INSERT INTO offline_queue_events (
        queue_event_id, workspace_id, user_id, canvas_event_id, enqueued_at_utc,
        queue_order, queue_status, payload_bytes_estimate, yjs_update_b64, event_payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
    `).run(
      queueEventId,
      workspaceId,
      userId,
      canvasEventId,
      timestampUtc,
      existingCount + 1,
      Buffer.byteLength(yjsUpdateB64 || payloadStr, 'utf8'),
      yjsUpdateB64 || null,
      payloadStr
    );

    for (const s of this._getUserSessions(workspaceId, userId)) {
      s.pending_queue_count = existingCount + 1;
    }

    this.yjsManager.saveCheckpoint(workspaceId, 'OFFLINE_CHECKPOINT', userId);

    this.emit({
      type: 'offline:queued',
      workspaceId,
      userId,
      queueEventId,
      pendingQueueCount: existingCount + 1
    });

    return {
      queue_event_id: queueEventId,
      canvas_event_id: canvasEventId,
      queue_order: existingCount + 1,
      queue_status: 'PENDING',
      pending_queue_count: existingCount + 1
    };
  }

  listOfflineQueue(workspaceId, userId = null) {
    if (userId) {
      return this.db
        .prepare('SELECT * FROM offline_queue_events WHERE workspace_id = ? AND user_id = ? ORDER BY queue_order ASC')
        .all(workspaceId, userId);
    }
    return this.db
      .prepare('SELECT * FROM offline_queue_events WHERE workspace_id = ? ORDER BY enqueued_at_utc ASC, queue_order ASC')
      .all(workspaceId);
  }

  /**
   * Transitions user OFFLINE -> RECONNECTING -> SYNCHRONISING -> SYNCHRONISED -> ONLINE,
   * flushes all queued offline edits in order through Yjs CRDT + Conflict Detector,
   * and records sync latency metrics.
   */
  flushOfflineQueue(workspaceId, userId, networkMetrics = {}) {
    const startMs = Date.now();
    this.setConnectionState(workspaceId, userId, 'RECONNECTING', 'network_restored');
    this.setConnectionState(workspaceId, userId, 'SYNCHRONISING', 'flushing_offline_queue');

    const pending = this.db
      .prepare("SELECT * FROM offline_queue_events WHERE workspace_id = ? AND user_id = ? AND queue_status = 'PENDING' ORDER BY queue_order ASC")
      .all(workspaceId, userId);

    const batchId = newId('SYNCB');
    const flushedResults = [];
    const conflictsDetected = [];
    const rttMs = Number(networkMetrics.rttMs ?? 15);
    const jitterMs = Number(networkMetrics.jitterMs ?? 2);
    const packetLossPct = Number(networkMetrics.packetLossPct ?? 0);

    for (const item of pending) {
      const enqueuedAt = new Date(item.enqueued_at_utc).getTime();
      const nowMs = Date.now();
      const queueWaitSec = Number(Math.max(0, (nowMs - enqueuedAt) / 1000).toFixed(3));
      const payload = item.event_payload_json ? JSON.parse(item.event_payload_json) : {};

      let opResult = null;
      if (item.yjs_update_b64) {
        opResult = this.yjsManager.applyRawUpdate(workspaceId, item.yjs_update_b64, userId, {
          canvasEventId: item.canvas_event_id,
          isOffline: true,
          transportStatus: 'SYNCED_AFTER_RECONNECT'
        });
      }
      if (payload.operation) {
        opResult = this.yjsManager.applyCanvasOperation(workspaceId, {
          userId,
          operation: payload.operation,
          objectId: payload.objectId,
          objectType: payload.objectType,
          patch: payload.patch || {},
          connectionState: 'SYNCHRONISING',
          isOffline: true,
          causalParentEventIds: payload.causalParentEventIds || [],
          timestampUtc: payload.timestampUtc || item.enqueued_at_utc
        });
        if (opResult.conflictAnalysis?.conflictDetected) {
          conflictsDetected.push(opResult.conflictAnalysis.conflict);
        }
      }

      const flushTs = nowIso();
      const syncLatencyEstMs = Number((rttMs + jitterMs * 1.5 + (Date.now() - startMs)).toFixed(2));

      this.db.prepare(`
        UPDATE offline_queue_events
        SET queue_status = 'SYNCED_AFTER_RECONNECT', reconnect_batch_id = ?, queue_wait_seconds = ?
        WHERE queue_event_id = ?
      `).run(batchId, queueWaitSec, item.queue_event_id);

      this.db.prepare(`
        INSERT INTO sync_events (
          sync_event_id, workspace_id, user_id, canvas_event_id, event_origin_state, sync_status,
          network_rtt_input_ms, jitter_input_ms, packet_loss_input_pct, queue_wait_seconds,
          sync_latency_estimate_ms, sent_or_flushed_at_utc, reconnect_batch_id
        ) VALUES (?, ?, ?, ?, 'OFFLINE', 'SYNCED_AFTER_RECONNECT', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('SYNC'),
        workspaceId,
        userId,
        opResult?.eventId || item.canvas_event_id,
        rttMs,
        jitterMs,
        packetLossPct,
        queueWaitSec,
        syncLatencyEstMs,
        flushTs,
        batchId
      );

      flushedResults.push({
        queue_event_id: item.queue_event_id,
        result: opResult,
        queue_wait_seconds: queueWaitSec,
        sync_latency_estimate_ms: syncLatencyEstMs
      });
    }

    for (const s of this._getUserSessions(workspaceId, userId)) {
      s.pending_queue_count = 0;
    }

    this.yjsManager.saveCheckpoint(workspaceId, 'RECONNECT_FLUSH', userId);
    this.setConnectionState(workspaceId, userId, 'SYNCHRONISED', 'queue_flushed');
    this.setConnectionState(workspaceId, userId, 'ONLINE', 'sync_complete');

    const summary = {
      workspaceId,
      userId,
      reconnect_batch_id: batchId,
      flushed_count: flushedResults.length,
      conflicts_detected: conflictsDetected,
      flushed: flushedResults,
      final_state: 'ONLINE'
    };

    this.emit({ type: 'sync:flushed', ...summary });
    return summary;
  }

  _recordConnectionState(workspaceId, sessionId, userId, newState, reason, ts) {
    if (!this.db?.isOpen) return;
    this.db.prepare(`
      INSERT INTO connection_state_events (
        connection_event_id, workspace_id, session_id, user_id, event_timestamp_utc, new_state, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(newId('CONN'), workspaceId, sessionId, userId, ts, newState, reason);
  }
}
