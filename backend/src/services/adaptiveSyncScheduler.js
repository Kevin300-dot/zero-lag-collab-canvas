import { createRequire } from 'node:module';
import { newId } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';

const require = createRequire(import.meta.url);
const encoding = require('lib0/encoding');
const awarenessProtocol = require('y-protocols/awareness');

const DEFAULT_POLICY = Object.freeze({
  mode: 'BALANCED',
  awarenessCoalesceMs: 40,
  backgroundBatchMs: 180,
  cursorUpdateHz: 25,
  documentUpdates: 'IMMEDIATE',
  backgroundWorkPaused: false
});

/**
 * Adaptive Sync Scheduler.
 *
 * The important design rule is that document/CRDT updates are NEVER delayed by
 * this scheduler. Only awareness/presence and non-critical diagnostic events
 * are coalesced or batched. This protects editing latency while reducing
 * high-frequency cursor and telemetry chatter.
 */
export class AdaptiveSyncScheduler {
  constructor(db, options = {}) {
    this.db = db;
    this.defaults = { ...DEFAULT_POLICY, ...options };
    this.policies = new Map();
    this.awarenessQueues = new WeakMap(); // socket -> queued awareness IDs
    this.outboundQueues = new Map(); // workspaceId -> queue
    this.metrics = new Map();
    this.closed = false;
  }

  getPolicy(workspaceId) {
    return { ...this.defaults, ...(this.policies.get(workspaceId) || {}) };
  }

  setWorkspacePolicy(workspaceId, policy = {}) {
    const current = this.getPolicy(workspaceId);
    const next = {
      ...current,
      ...policy,
      awarenessCoalesceMs: clamp(policy.awarenessCoalesceMs ?? current.awarenessCoalesceMs, 10, 300),
      backgroundBatchMs: clamp(policy.backgroundBatchMs ?? current.backgroundBatchMs, 50, 1500),
      cursorUpdateHz: clamp(policy.cursorUpdateHz ?? current.cursorUpdateHz, 1, 60),
      documentUpdates: 'IMMEDIATE'
    };
    this.policies.set(workspaceId, next);
    return next;
  }

  /** Immediate messages pass through. Presence updates are coalesced by user/session. */
  dispatchOutbound(event, broadcast) {
    if (this.closed || !event?.workspaceId || typeof broadcast !== 'function') {
      broadcast?.(event);
      return { scheduled: false, reason: 'scheduler_unavailable' };
    }

    const workspaceId = event.workspaceId;
    const type = event.type || 'event';
    if (type === 'presence:cursor' || type === 'presence:selection') {
      const key = `${type}:${event.userId || 'unknown'}:${event.sessionId || 'default'}`;
      this._enqueueOutbound(workspaceId, 'presence', key, event, broadcast);
      return { scheduled: true, lane: 'presence' };
    }

    if (type === 'simulator:metrics' || type === 'performance:policy' || type === 'scheduler:metrics') {
      const key = `${type}:${event.simId || workspaceId}`;
      this._enqueueOutbound(workspaceId, 'background', key, event, broadcast);
      return { scheduled: true, lane: 'background' };
    }

    // Connection transitions, joins/leaves, errors and all document updates remain immediate.
    broadcast(event);
    this._bump(workspaceId, 'immediate_events', 1);
    return { scheduled: false, lane: 'immediate' };
  }

  _enqueueOutbound(workspaceId, lane, key, event, broadcast) {
    let queue = this.outboundQueues.get(workspaceId);
    if (!queue) {
      queue = { presence: new Map(), background: new Map(), timers: new Map(), broadcast };
      this.outboundQueues.set(workspaceId, queue);
    }
    const target = queue[lane];
    if (!target.has(key)) target.set(key, { event, enqueuedAt: Date.now() });
    else target.get(key).event = event; // latest cursor/metric wins inside the coalescing window

    const policy = this.getPolicy(workspaceId);
    const delay = lane === 'presence' ? policy.awarenessCoalesceMs : policy.backgroundBatchMs;
    if (!queue.timers.has(lane)) {
      const timer = setTimeout(() => this._flushOutbound(workspaceId, lane, 'timer'), delay);
      timer.unref?.();
      queue.timers.set(lane, timer);
    }
    this._bump(workspaceId, lane === 'presence' ? 'presence_events_coalesced' : 'background_events_batched', 1);
  }

  _flushOutbound(workspaceId, lane, reason) {
    const queue = this.outboundQueues.get(workspaceId);
    if (!queue) return;
    const timer = queue.timers.get(lane);
    if (timer) clearTimeout(timer);
    queue.timers.delete(lane);
    const entries = [...queue[lane].values()];
    queue[lane].clear();
    const flushedAt = Date.now();
    if (entries.length) {
      for (const entry of entries) queue.broadcast(entry.event);
      this._recordBatch(workspaceId, lane, lane === 'presence' ? 'COALESCED' : 'BACKGROUND', entries, flushedAt, reason);
      this._bump(workspaceId, lane === 'presence' ? 'presence_events_flushed' : 'background_events_flushed', entries.length);
    }
    if (queue.presence.size === 0 && queue.background.size === 0 && queue.timers.size === 0) {
      this.outboundQueues.delete(workspaceId);
    }
  }

  /**
   * Coalesce standard y-websocket awareness frames per receiving socket. Yjs
   * document sync frames (message type 0) are never intercepted or delayed.
   */
  scheduleAwarenessPacket({ workspaceId, socket, doc, clientIds, sendOriginal, callback }) {
    if (this.closed || !socket || !doc?.awareness || typeof sendOriginal !== 'function') {
      callback?.(new Error('Awareness scheduler unavailable'));
      return false;
    }
    let queue = this.awarenessQueues.get(socket);
    if (!queue) {
      queue = { workspaceId, doc, clientIds: new Set(), callbacks: [], sendOriginal, timer: null, firstQueuedAt: Date.now(), eventCount: 0 };
      this.awarenessQueues.set(socket, queue);
    }
    for (const id of clientIds || []) queue.clientIds.add(Number(id));
    if (typeof callback === 'function') queue.callbacks.push(callback);
    queue.eventCount += 1;

    if (!queue.timer) {
      const delay = this.getPolicy(workspaceId).awarenessCoalesceMs;
      queue.timer = setTimeout(() => this._flushAwareness(socket, 'timer'), delay);
      queue.timer.unref?.();
    }
    this._bump(workspaceId, 'awareness_frames_coalesced', 1);
    return true;
  }

  _flushAwareness(socket, reason) {
    const queue = this.awarenessQueues.get(socket);
    if (!queue) return;
    if (queue.timer) clearTimeout(queue.timer);
    queue.timer = null;
    this.awarenessQueues.delete(socket);

    const ids = [...queue.clientIds].filter((id) => queue.doc.awareness.meta.has(id));
    if (!ids.length || socket.readyState > 1) {
      for (const cb of queue.callbacks) cb?.(socket.readyState > 1 ? new Error('Socket closed before awareness flush') : null);
      return;
    }

    try {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 1); // y-websocket messageAwareness
      encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(queue.doc.awareness, ids));
      const message = Buffer.from(encoding.toUint8Array(encoder));
      queue.sendOriginal(message, (err) => {
        for (const cb of queue.callbacks) cb?.(err || null);
      });
      this._recordBatch(queue.workspaceId, 'awareness', 'COALESCED', [{ enqueuedAt: queue.firstQueuedAt }, ...queue.clientIds], Date.now(), reason, queue.eventCount, ids.length);
      this._bump(queue.workspaceId, 'awareness_frames_flushed', 1);
    } catch (err) {
      for (const cb of queue.callbacks) cb?.(err);
    }
  }

  flushWorkspace(workspaceId, reason = 'manual') {
    this._flushOutbound(workspaceId, 'presence', reason);
    this._flushOutbound(workspaceId, 'background', reason);
  }

  _recordBatch(workspaceId, lane, priority, entries, flushedAt, reason, eventCount = null, uniqueKeys = null) {
    try {
      const first = entries[0]?.enqueuedAt || flushedAt;
      this.db.prepare(`
        INSERT INTO sync_scheduler_batches (
          batch_id, workspace_id, lane, priority, event_count, unique_keys,
          coalesce_window_ms, queued_at_utc, flushed_at_utc, flush_reason, max_queue_age_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('SBAT'), workspaceId, lane, priority,
        eventCount ?? entries.length,
        uniqueKeys ?? entries.length,
        Math.max(0, flushedAt - first),
        new Date(first).toISOString(), new Date(flushedAt).toISOString(), reason,
        Math.max(0, flushedAt - first)
      );
    } catch {
      // Scheduler metrics must never interfere with live collaboration.
    }
  }

  _bump(workspaceId, key, amount = 1) {
    const row = this.metrics.get(workspaceId) || {};
    row[key] = (row[key] || 0) + amount;
    row.last_activity_utc = nowIso();
    this.metrics.set(workspaceId, row);
  }

  getStatus(workspaceId) {
    const batches = this.db.prepare(`
      SELECT lane, COUNT(*) AS batches, SUM(event_count) AS events, AVG(coalesce_window_ms) AS avg_coalesce_ms
      FROM sync_scheduler_batches WHERE workspace_id = ? GROUP BY lane
    `).all(workspaceId);
    return {
      workspace_id: workspaceId,
      policy: this.getPolicy(workspaceId),
      counters: { ...(this.metrics.get(workspaceId) || {}) },
      persisted_batches: batches,
      document_updates: 'IMMEDIATE — never delayed by the scheduler'
    };
  }

  close() {
    this.closed = true;
    for (const [workspaceId, queue] of this.outboundQueues) {
      for (const timer of queue.timers.values()) clearTimeout(timer);
      for (const lane of ['presence', 'background']) {
        const entries = [...queue[lane].values()];
        for (const entry of entries) queue.broadcast(entry.event);
      }
      this.outboundQueues.delete(workspaceId);
    }
  }
}

function clamp(value, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}
