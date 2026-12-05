import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Y = require('yjs');
import yWebSocketUtils from 'y-websocket/bin/utils';

const { getYDoc } = yWebSocketUtils;
import { SUPPORTED_OBJECT_TYPES } from '../config.js';
import { newId, sha256 } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';
import { fingerprintBytes } from '../utils/fingerprint.js';

const OBJECT_FIELDS = [
  'object_id',
  'workspace_id',
  'object_type',
  'x',
  'y',
  'width',
  'height',
  'text',
  'color_hex',
  'z_index',
  'is_deleted',
  'source_object_id',
  'target_object_id',
  'metadata_json',
  'created_by_user_id',
  'last_edited_by_user_id',
  'created_at_utc',
  'updated_at_utc'
];

const PROPERTY_TO_FIELDS = {
  position: ['x', 'y'],
  dimensions: ['width', 'height'],
  text: ['text'],
  color_hex: ['color_hex'],
  z_index: ['z_index'],
  is_deleted: ['is_deleted'],
  connection: ['source_object_id', 'target_object_id'],
  metadata_json: ['metadata_json'],
  metadata: ['metadata_json']
};

const FIELD_TO_PROPERTY = {
  x: 'position',
  y: 'position',
  width: 'dimensions',
  height: 'dimensions',
  text: 'text',
  color_hex: 'color_hex',
  z_index: 'z_index',
  is_deleted: 'is_deleted',
  source_object_id: 'connection',
  target_object_id: 'connection',
  metadata_json: 'metadata_json'
};

function yMapToObject(yObj) {
  const out = {};
  for (const field of OBJECT_FIELDS) {
    if (yObj.has(field)) {
      out[field] = yObj.get(field);
    }
  }
  return out;
}

function writeObjectToYMap(yObj, data) {
  for (const [k, v] of Object.entries(data)) {
    if (v !== undefined) {
      yObj.set(k, v);
    }
  }
}


function safeJson(value) {
  if (!value) return null;
  try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; }
}

function normalizeSyncSpaceColor(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return `#${(value >>> 0).toString(16).padStart(6, '0').slice(-6)}`;
  if (typeof value === 'string' && /^#?[0-9a-fA-F]{6}$/.test(value)) return value.startsWith('#') ? value : `#${value}`;
  return '#FDE68A';
}

/**
 * Manages live Yjs CRDT documents, per-user Y.UndoManagers,
 * SQLite persistence checkpoints, and event/history logging.
 */
export class YjsWorkspaceManager {
  constructor(db, options = {}) {
    this.db = db;
    this.docs = new Map(); // workspaceId -> Y.Doc
    this.undoManagers = new Map(); // `${workspaceId}:${userId}` -> Y.UndoManager
    this.autosaveTimers = new Map();
    this.syncSpacePendingTransactions = new Map();
    this.listeners = new Set(); // fn({ type, workspaceId, ... })
    this.conflictDetector = options.conflictDetector || null;
    this.autosaveDebounceMs = options.autosaveDebounceMs ?? 400;
  }

  setConflictDetector(detector) {
    this.conflictDetector = detector;
  }

  onUpdate(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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

  getDoc(workspaceId) {
    if (this.docs.has(workspaceId)) {
      return this.docs.get(workspaceId);
    }

    // Reuse y-websocket's WSSharedDoc so the browser's existing y-websocket provider
    // and the backend services operate on the exact same Y.Doc instance.
    const doc = getYDoc(workspaceId, true);
    this.docs.set(workspaceId, doc);

    const row = this.db
      .prepare('SELECT state_blob FROM yjs_documents WHERE workspace_id = ?')
      .get(workspaceId);

    if (row && row.state_blob) {
      Y.applyUpdate(doc, new Uint8Array(row.state_blob), 'DB_HYDRATE');
    } else {
      doc.getMap('objects');
      doc.getMap('items');
      doc.getMap('strokes');
      doc.getMap('connectors');
      doc.getArray('log');
      doc.getMap('settings');
      this._persistDocNow(workspaceId, doc, 'INITIAL_CREATE', 'SYSTEM');
    }

    // Capture the materialised state before y-websocket applies a client transaction.
    // This lets the adapter produce accurate old/new values for the backend audit trail.
    doc.on('beforeTransaction', (transaction) => {
      if (doc.conns?.has(transaction.origin)) {
        this.syncSpacePendingTransactions.set(workspaceId, {
          beforeObjects: this.getObjectsMap(workspaceId),
          origin: transaction.origin,
          capturedAt: Date.now()
        });
      }
    });

    doc.on('update', (update, origin) => {
      if (origin === 'DB_HYDRATE') return;
      this._scheduleAutosave(workspaceId);
      if (doc.conns?.has(origin)) {
        try {
          this._handleSyncSpaceClientUpdate(workspaceId, update, origin);
        } catch (err) {
          // Preserve Yjs convergence even if an audit/projection step fails.
          console.error('[syncspace-adapter] update projection failed:', err.message);
        }
      }
      this.emit({
        type: 'yjs:update',
        workspaceId,
        origin: typeof origin === 'string' ? origin : 'YJS_WEBSOCKET_CLIENT',
        updateB64: Buffer.from(update).toString('base64')
      });
    });

    return doc;
  }

  getUndoManager(workspaceId, userId) {
    const key = `${workspaceId}:${userId}`;
    if (this.undoManagers.has(key)) {
      return this.undoManagers.get(key);
    }
    const doc = this.getDoc(workspaceId);
    const yObjects = doc.getMap('objects');
    const um = new Y.UndoManager(yObjects, {
      trackedOrigins: new Set([userId]),
      captureTimeout: 0 // Each distinct user mutation is independently undoable
    });
    this.undoManagers.set(key, um);
    return um;
  }

  getStateVectorB64(workspaceId) {
    const doc = this.getDoc(workspaceId);
    return Buffer.from(Y.encodeStateVector(doc)).toString('base64');
  }

  /** Light-weight replica fingerprint: state vector + hash of (state vector + delete set), so deletions are covered too. */
  getStateDigest(workspaceId) {
    const doc = this.getDoc(workspaceId);
    return {
      stateVectorB64: Buffer.from(Y.encodeStateVector(doc)).toString('base64'),
      stateHash: fingerprintBytes(Y.encodeSnapshot(Y.snapshot(doc)))
    };
  }

  getStateUpdateB64(workspaceId, remoteStateVectorB64 = null) {
    const doc = this.getDoc(workspaceId);
    if (!remoteStateVectorB64) {
      return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
    }
    const sv = new Uint8Array(Buffer.from(remoteStateVectorB64, 'base64'));
    return Buffer.from(Y.encodeStateAsUpdate(doc, sv)).toString('base64');
  }

  /**
   * Applies a raw Yjs binary update (base64) sent by a client replica
   * (online or flushed from offline IndexedDB/local queue).
   */
  applyRawUpdate(workspaceId, updateB64, userId = 'REMOTE_REPLICA', meta = {}) {
    const doc = this.getDoc(workspaceId);
    const updateBytes = new Uint8Array(Buffer.from(updateB64, 'base64'));

    // Ensure UndoManager is registered for this user if desired
    if (userId && userId !== 'REMOTE_REPLICA') {
      this.getUndoManager(workspaceId, userId);
    }

    // Decode BEFORE applying so we know exactly which (object, property) writes the client attempted,
    // including writes that lose a concurrent last-writer-wins race and therefore leave no state diff.
    let decodedStructs = [];
    try {
      decodedStructs = Y.decodeUpdate(updateBytes).structs || [];
    } catch {
      decodedStructs = [];
    }

    const beforeSnapshot = this.getObjectsMap(workspaceId);
    let updateApplied = false;
    const captureAppliedUpdate = () => { updateApplied = true; };
    doc.on('update', captureAppliedUpdate);
    try {
      Y.applyUpdate(doc, updateBytes, userId);
    } finally {
      doc.off('update', captureAppliedUpdate);
    }

    // Yjs updates are idempotent. Do not create duplicate audit/history records
    // when the same binary update is retried after reconnect or recovery.
    if (!updateApplied) {
      return {
        applied: false,
        duplicate: true,
        workspaceId,
        stateVectorB64: this.getStateVectorB64(workspaceId),
        changedObjectIds: [],
        conflicts: []
      };
    }

    const afterSnapshot = this.getObjectsMap(workspaceId);
    this._syncMaterializedObjectsFromDiff(workspaceId, beforeSnapshot, afterSnapshot, userId, meta);

    // Attribute the raw edits to this user (per object + property) so that personal undo protection,
    // time-travel history and the semantic conflict detector all see Yjs-path edits, not only REST/canvas:op edits.
    let conflicts = [];
    try {
      conflicts = this._logRawUpdateEvents(workspaceId, userId, decodedStructs, beforeSnapshot, afterSnapshot, meta);
    } catch (err) {
      // Logging must never block CRDT convergence; the update is already applied.
      console.error('[yjs] failed to log raw update events:', err.message);
    }

    this._recordReplicaUpdate(workspaceId, userId, meta.canvasEventId || null, updateBytes, meta);

    return {
      applied: true,
      workspaceId,
      stateVectorB64: this.getStateVectorB64(workspaceId),
      changedObjectIds: this._diffObjectKeys(beforeSnapshot, afterSnapshot),
      conflicts
    };
  }

  /**
   * Turns the structs of a raw Yjs update into attributed canvas_events + board_history_events
   * and runs the semantic conflict detector on each.
   *
   * Concurrency for the SAME property is read from Yjs itself: a write is concurrent with a peer's write
   * if the author's left-origin precedes that peer's item in the key's item chain (the author had not
   * integrated it). Causality is never inferred from arrival order.
   */
  _logRawUpdateEvents(workspaceId, userId, structs, beforeSnapshot, afterSnapshot, meta = {}) {
    if (!structs.length || !userId || userId === 'REMOTE_REPLICA') return [];
    const userRow = this.db.prepare('SELECT color_hex FROM users WHERE user_id = ?').get(userId);
    if (!userRow) return [];

    const doc = this.getDoc(workspaceId);
    const yObjects = doc.getMap('objects');
    const isOffline = Boolean(meta.isOffline);
    const IGNORED_FIELDS = new Set([
      'object_id', 'workspace_id', 'object_type', 'last_edited_by_user_id', 'updated_at_utc',
      'created_by_user_id', 'created_at_utc'
    ]);

    const createdIds = new Set();
    const writes = new Map(); // `${objectId}|${property}` -> { objectId, property, fields: {field: value}, concurrent }

    for (const st of structs) {
      let item;
      try {
        item = Y.getItem(doc.store, st.id);
      } catch {
        continue;
      }
      if (!item || item.parentSub === null || item.parentSub === undefined || !item.parent) continue;

      if (item.parent === yObjects) {
        // A whole object map was set under objects[objectId] => create (or replace)
        createdIds.add(item.parentSub);
        continue;
      }

      const objItem = item.parent?._item;
      if (!objItem || objItem.parent !== yObjects) continue;
      const objectId = objItem.parentSub;
      const field = item.parentSub;
      if (IGNORED_FIELDS.has(field)) continue;
      const property = FIELD_TO_PROPERTY[field] || field;

      // Concurrency of this write vs. other replicas' writes to the same key
      const chain = [];
      let cur = item;
      while (cur.left) cur = cur.left;
      for (; cur; cur = cur.right) chain.push(cur);
      // NB: Yjs squashes adjacent deleted items from the same client into one longer item, so a peer's
      // earlier write can hide inside the item that contains our origin. Account for that via item.length.
      const author = st.id.client;
      let concurrent = false;
      if (st.origin) {
        const idx = chain.findIndex(
          (c) => c.id.client === st.origin.client && st.origin.clock >= c.id.clock && st.origin.clock < c.id.clock + c.length
        );
        if (idx >= 0) {
          const host = chain[idx];
          const peerPartAfterOrigin = host.id.client !== author && st.origin.clock < host.id.clock + host.length - 1;
          concurrent = peerPartAfterOrigin || chain.slice(idx + 1).some((c) => c.id.client !== author);
        }
      } else {
        concurrent = chain.some((c) => c.id.client !== author);
      }

      const key = `${objectId}|${property}`;
      const entry = writes.get(key) || { objectId, property, fields: {}, concurrent: false };
      const value = st.content?.getContent ? st.content.getContent()[0] : undefined;
      entry.fields[field] = value;
      entry.concurrent = entry.concurrent || concurrent;
      writes.set(key, entry);
    }

    const OP_FOR_PROPERTY = {
      position: 'MOVE', dimensions: 'RESIZE', text: 'UPDATE_TEXT', color_hex: 'CHANGE_COLOR',
      z_index: 'REORDER', connection: 'CONNECT', metadata_json: 'UPDATE_PROPERTY'
    };
    const toEvents = [];
    for (const id of createdIds) {
      const after = afterSnapshot.get(id);
      if (after) {
        toEvents.push({
          objectId: id, operation: 'CREATE_OBJECT', property: 'object', concurrent: false,
          previous: null, next: JSON.stringify(after), objectType: after.object_type
        });
      }
    }
    for (const w of writes.values()) {
      if (createdIds.has(w.objectId)) continue; // fields of a freshly created object are part of its CREATE
      const before = beforeSnapshot.get(w.objectId) || {};
      const after = afterSnapshot.get(w.objectId) || before;
      let operation = OP_FOR_PROPERTY[w.property] || 'UPDATE_PROPERTY';
      let previous;
      let next;
      if (w.property === 'position' || w.property === 'dimensions' || w.property === 'connection') {
        const names = PROPERTY_TO_FIELDS[w.property];
        previous = JSON.stringify(Object.fromEntries(names.map((f) => [f, before[f] ?? null])));
        next = JSON.stringify(Object.fromEntries(names.map((f) => [f, w.fields[f] !== undefined ? w.fields[f] : (before[f] ?? null)])));
      } else {
        const f = Object.keys(w.fields)[0];
        previous = before[f] === undefined || before[f] === null ? null : String(before[f]);
        next = w.fields[f] === undefined || w.fields[f] === null ? null : String(w.fields[f]);
        if (w.property === 'is_deleted') operation = String(w.fields[f]) === 'true' ? 'DELETE' : 'RESTORE';
      }
      toEvents.push({
        objectId: w.objectId, operation, property: w.property, concurrent: w.concurrent,
        previous, next, objectType: after.object_type || before.object_type || 'sticky_note'
      });
    }
    if (!toEvents.length) return [];

    const ts = nowIso();
    const latestVer = this.db
      .prepare('SELECT version_id FROM board_versions WHERE workspace_id = ? ORDER BY sequence_no DESC LIMIT 1')
      .get(workspaceId);
    const conflicts = [];

    for (const ev of toEvents) {
      // Explicit causal knowledge: client-supplied, or (for online non-concurrent writes) "saw everything so far".
      let knownSeq = meta.knownSequenceNo !== undefined && meta.knownSequenceNo !== null ? Number(meta.knownSequenceNo) : null;
      if (knownSeq === null && !isOffline && !ev.concurrent) {
        const last = this.db
          .prepare('SELECT MAX(sequence_no) AS s FROM canvas_events WHERE workspace_id = ? AND object_id = ?')
          .get(workspaceId, ev.objectId);
        knownSeq = last?.s ?? null;
      }

      const seqRow = this.db
        .prepare('UPDATE workspaces SET current_sequence_no = current_sequence_no + 1 WHERE workspace_id = ? RETURNING current_sequence_no')
        .get(workspaceId);
      const sequenceNo = seqRow.current_sequence_no;
      const eventId = newId('EVT');
      const afterObj = afterSnapshot.get(ev.objectId) || null;

      this.db.prepare(`
        INSERT INTO canvas_events (
          event_id, workspace_id, session_id, sequence_no, event_timestamp_utc, user_id,
          object_id, object_type, operation, property_changed, previous_value, new_value,
          connection_state_at_event, is_offline, queued_for_sync, causal_parent_event_ids,
          known_sequence_no, payload_json, operation_origin
        ) VALUES (?, ?, 'SESSION_LIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'live_app')
      `).run(
        eventId, workspaceId, sequenceNo, ts, userId, ev.objectId, ev.objectType, ev.operation, ev.property,
        ev.previous, ev.next, isOffline ? 'SYNCHRONISING' : 'ONLINE', isOffline ? 1 : 0, isOffline ? 1 : 0,
        knownSeq, JSON.stringify(afterObj)
      );

      this.db.prepare(`
        INSERT INTO board_history_events (
          history_event_id, workspace_id, canvas_event_id, sequence_no, event_timestamp_utc,
          user_id, user_color_hex, display_action, object_id, snapshot_anchor_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('HIST'), workspaceId, eventId, sequenceNo, ts, userId, userRow.color_hex || '#2563EB',
        ev.operation, ev.objectId, latestVer?.version_id || null
      );

      if (this.conflictDetector) {
        const analysis = this.conflictDetector.inspectEvent({
          event_id: eventId,
          workspace_id: workspaceId,
          user_id: userId,
          object_id: ev.objectId,
          object_type: ev.objectType,
          operation: ev.operation,
          property_changed: ev.property,
          previous_value: ev.previous,
          new_value: ev.next,
          is_offline: isOffline ? 1 : 0,
          causal_parent_event_ids: [],
          known_sequence_no: knownSeq,
          crdt_concurrent: ev.concurrent,
          event_timestamp_utc: ts,
          sequence_no: sequenceNo
        });
        if (analysis?.conflictDetected && analysis.conflict) conflicts.push(analysis.conflict);
      }
    }
    return conflicts;
  }

  /**
   * Projects SyncSpace's existing browser document schema (items/strokes/connectors)
   * into the backend's canonical `objects` map. The browser remains free to use its
   * existing Yjs maps; backend APIs, SQLite, conflict analysis and history consume
   * the canonical projection.
   */
  _materializeSyncSpaceMaps(workspaceId, userId) {
    const doc = this.getDoc(workspaceId);
    const items = doc.getMap('items');
    const strokes = doc.getMap('strokes');
    const connectors = doc.getMap('connectors');
    const yObjects = doc.getMap('objects');
    const liveIds = new Set();
    const ts = nowIso();

    const toStringValue = (value) => value && typeof value.toString === 'function' && value.constructor?.name === 'YText'
      ? value.toString()
      : (value == null ? '' : String(value));
    const setObject = (objectId, values) => {
      liveIds.add(objectId);
      let yObj = yObjects.get(objectId);
      if (!(yObj instanceof Y.Map)) yObj = new Y.Map();
      const existing = yObj.doc ? yMapToObject(yObj) : {};
      const merged = {
        object_id: objectId,
        workspace_id: workspaceId,
        object_type: values.object_type || 'sticky_note',
        x: Number(values.x ?? existing.x ?? 0),
        y: Number(values.y ?? existing.y ?? 0),
        width: Number(values.width ?? existing.width ?? 180),
        height: Number(values.height ?? existing.height ?? 110),
        text: values.text ?? existing.text ?? '',
        color_hex: values.color_hex || existing.color_hex || '#FDE68A',
        z_index: Number(values.z_index ?? existing.z_index ?? 1),
        is_deleted: false,
        source_object_id: values.source_object_id ?? null,
        target_object_id: values.target_object_id ?? null,
        metadata_json: JSON.stringify({
          ...(safeJson(existing.metadata_json) || {}),
          syncspace_source: values.syncspace_source,
          syncspace_id: values.syncspace_id || objectId,
          ...(values.extraMetadata || {})
        }),
        created_by_user_id: existing.created_by_user_id || userId || 'SYSTEM',
        last_edited_by_user_id: userId || existing.last_edited_by_user_id || 'SYSTEM',
        created_at_utc: existing.created_at_utc || ts,
        updated_at_utc: ts
      };
      writeObjectToYMap(yObj, merged);
      if (yObjects.get(objectId) !== yObj) yObjects.set(objectId, yObj);
    };

    let index = 0;
    for (const [id, item] of items.entries()) {
      if (!(item instanceof Y.Map)) continue;
      const rawType = String(item.get('type') || 'note');
      const typeMap = {
        note: 'sticky_note', text: 'text_box', rect: 'rectangle', ellipse: 'ellipse',
        diamond: 'diamond', triangle: 'triangle', star: 'star'
      };
      setObject(String(id), {
        object_type: typeMap[rawType] || rawType,
        x: item.get('x'), y: item.get('y'), width: item.get('w'), height: item.get('h'),
        text: toStringValue(item.get('text')),
        color_hex: normalizeSyncSpaceColor(item.get('color')),
        z_index: index++, syncspace_source: 'item', syncspace_id: String(id),
        extraMetadata: { syncspace_type: rawType }
      });
    }

    for (const [id, stroke] of strokes.entries()) {
      if (!(stroke instanceof Y.Map)) continue;
      const points = stroke.get('points');
      const pointValues = points instanceof Y.Array ? points.toArray() : [];
      setObject(`SYNC_STROKE_${id}`, {
        object_type: 'freehand_stroke', x: 0, y: 0, width: 1, height: 1,
        text: '', color_hex: normalizeSyncSpaceColor(stroke.get('color')),
        z_index: index++, syncspace_source: 'stroke', syncspace_id: String(id),
        extraMetadata: { stroke_width: Number(stroke.get('width') || 2), points: pointValues }
      });
    }

    for (const [id, link] of connectors.entries()) {
      if (!(link instanceof Y.Map)) continue;
      setObject(`SYNC_CONNECTOR_${id}`, {
        object_type: 'connector', x: 0, y: 0, width: 1, height: 1,
        text: '', color_hex: '#1B1B1F', z_index: index++,
        source_object_id: String(link.get('from') || ''),
        target_object_id: String(link.get('to') || ''),
        syncspace_source: 'connector', syncspace_id: String(id)
      });
    }

    // A deleted frontend map entry is represented as a soft delete in the canonical map.
    for (const [id, yObj] of yObjects.entries()) {
      const existing = yMapToObject(yObj);
      const metadata = safeJson(existing.metadata_json) || {};
      if (metadata.syncspace_source && !liveIds.has(id) && !existing.is_deleted) {
        yObj.set('is_deleted', true);
        yObj.set('last_edited_by_user_id', userId || 'SYSTEM');
        yObj.set('updated_at_utc', ts);
      }
    }
  }

  _resolveSyncSpaceActor(workspaceId, connection) {
    const doc = this.getDoc(workspaceId);
    const clientIds = doc.conns?.get(connection) || new Set();
    for (const clientId of clientIds) {
      const state = doc.awareness?.getStates().get(clientId);
      const user = state?.user;
      if (user?.id || user?.name) {
        return {
          userId: String(user.id || `SYNC_${workspaceId}_${clientId}`),
          displayName: String(user.name || user.id || 'SyncSpace guest'),
          colorHex: normalizeSyncSpaceColor(user.color) || '#7C5CFF',
          clientId
        };
      }
    }
    return { userId: 'SYSTEM', displayName: 'SyncSpace guest', colorHex: '#64748B', clientId: null };
  }

  _handleSyncSpaceClientUpdate(workspaceId, update, connection) {
    const doc = this.getDoc(workspaceId);
    const actor = this._resolveSyncSpaceActor(workspaceId, connection);
    const userRow = this.db.prepare('SELECT user_id FROM users WHERE user_id = ?').get(actor.userId);
    const userId = userRow ? actor.userId : 'SYSTEM';
    const pending = this.syncSpacePendingTransactions.get(workspaceId);
    const beforeObjects = pending?.origin === connection ? pending.beforeObjects : this.getObjectsMap(workspaceId);
    this.syncSpacePendingTransactions.delete(workspaceId);

    // Write the frontend map projection as a server-origin Yjs transaction. It is
    // broadcast by y-websocket and persisted by the same manager, but is not re-audited.
    doc.transact(() => this._materializeSyncSpaceMaps(workspaceId, userId), 'SYNCSPACE_ADAPTER');
    const afterObjects = this.getObjectsMap(workspaceId);
    this._syncMaterializedObjectsFromDiff(workspaceId, beforeObjects, afterObjects, userId);

    this._importSyncSpaceLogEntries(workspaceId, userId, actor);
    this._recordReplicaUpdate(workspaceId, userId, null, new Uint8Array(update), {
      isOffline: false,
      transportStatus: 'Y_WEBSOCKET',
      causalParents: []
    });
  }

  _importSyncSpaceLogEntries(workspaceId, fallbackUserId, actor) {
    const doc = this.getDoc(workspaceId);
    const entries = doc.getArray('log').toArray();
    if (!entries.length) return { imported: 0 };
    let imported = 0;
    const tsNow = nowIso();

    for (const entry of entries) {
      if (!entry || typeof entry !== 'object' || !entry.id || !entry.target || !entry.field) continue;
      const externalSessionId = `SYNCSPACE_LOG:${String(entry.id)}`;
      const exists = this.db.prepare('SELECT event_id FROM canvas_events WHERE workspace_id = ? AND session_id = ?').get(workspaceId, externalSessionId);
      if (exists) continue;

      const entryUserId = actor.userId && this.db.prepare('SELECT user_id FROM users WHERE user_id = ?').get(actor.userId)
        ? actor.userId : fallbackUserId;
      const field = String(entry.field);
      const operationByField = {
        created: 'CREATE_OBJECT', deleted: 'DELETE', position: 'MOVE', size: 'RESIZE',
        color: 'CHANGE_COLOR', text: 'UPDATE_TEXT'
      };
      const propertyByField = {
        created: 'object', deleted: 'is_deleted', position: 'position', size: 'dimensions',
        color: 'color_hex', text: 'text'
      };
      const operation = operationByField[field] || 'UPDATE_PROPERTY';
      const property = propertyByField[field] || field;
      const currentObject = this.getObjectsMap(workspaceId).get(String(entry.target)) || null;
      const previousRaw = entry.from === undefined ? null : entry.from;
      const nextRaw = entry.to === undefined ? null : entry.to;
      const previousValue = previousRaw == null ? null : (typeof previousRaw === 'string' ? previousRaw : JSON.stringify(previousRaw));
      const newValue = nextRaw == null ? null : (typeof nextRaw === 'string' ? nextRaw : JSON.stringify(nextRaw));
      const userRow = this.db.prepare('SELECT color_hex FROM users WHERE user_id = ?').get(entryUserId);
      const currentSeq = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId);
      const sequenceNo = Number(currentSeq?.current_sequence_no || 0) + 1;
      const eventId = newId('EVT');
      const priorEvents = this.db.prepare(`
        SELECT event_id, sequence_no, property_changed, payload_json, user_id
        FROM canvas_events WHERE workspace_id = ? AND object_id = ? ORDER BY sequence_no ASC
      `).all(workspaceId, String(entry.target));
      const seen = entry.seen && typeof entry.seen === 'object' ? entry.seen : {};
      const causalParents = [];
      let knownSequenceNo = null;
      let crdtConcurrent = false;

      for (const prior of priorEvents) {
        let meta = {};
        try { meta = JSON.parse(prior.payload_json || '{}').syncspace || {}; } catch { meta = {}; }
        if (meta.client === undefined || meta.n === undefined) continue;
        if (Number(seen[meta.client] || 0) >= Number(meta.n)) {
          causalParents.push(prior.event_id);
          knownSequenceNo = Math.max(knownSequenceNo || 0, Number(prior.sequence_no));
        } else if (Number(meta.client) !== Number(entry.client)) {
          const priorSawCurrent = Number((meta.seen || {})[entry.client] || 0) >= Number(entry.n || 0);
          if (!priorSawCurrent && prior.property_changed === property) crdtConcurrent = true;
        }
      }

      const eventTimestamp = Number.isFinite(Number(entry.time)) ? new Date(Number(entry.time)).toISOString() : tsNow;
      const payload = {
        ...(currentObject || {}),
        syncspace: { logId: String(entry.id), client: entry.client, n: entry.n, seen, property_changed: property }
      };
      this.db.prepare(`
        UPDATE workspaces SET current_sequence_no = ? WHERE workspace_id = ?
      `).run(sequenceNo, workspaceId);
      this.db.prepare(`
        INSERT INTO canvas_events (
          event_id, workspace_id, session_id, sequence_no, event_timestamp_utc, user_id,
          object_id, object_type, operation, property_changed, previous_value, new_value,
          connection_state_at_event, is_offline, queued_for_sync, causal_parent_event_ids,
          known_sequence_no, payload_json, operation_origin
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'syncspace_y_websocket')
      `).run(
        eventId, workspaceId, externalSessionId, sequenceNo, eventTimestamp, entryUserId,
        String(entry.target), currentObject?.object_type || 'sticky_note', operation, property,
        previousValue, newValue, entry.offline ? 'SYNCHRONISING' : 'ONLINE', entry.offline ? 1 : 0,
        entry.offline ? 1 : 0, JSON.stringify(causalParents), knownSequenceNo, JSON.stringify(payload)
      );
      this.db.prepare(`
        INSERT INTO board_history_events (
          history_event_id, workspace_id, canvas_event_id, sequence_no, event_timestamp_utc,
          user_id, user_color_hex, display_action, object_id, snapshot_anchor_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        newId('HIST'), workspaceId, eventId, sequenceNo, eventTimestamp, entryUserId,
        userRow?.color_hex || actor.colorHex || '#7C5CFF',
        entry.undo ? `${entry.undo}:${operation}` : operation, String(entry.target),
        this.db.prepare('SELECT version_id FROM board_versions WHERE workspace_id = ? ORDER BY sequence_no DESC LIMIT 1').get(workspaceId)?.version_id || null
      );

      if (this.conflictDetector) {
        this.conflictDetector.inspectEvent({
          event_id: eventId, workspace_id: workspaceId, user_id: entryUserId,
          object_id: String(entry.target), object_type: currentObject?.object_type || 'sticky_note',
          operation, property_changed: property, previous_value: previousValue, new_value: newValue,
          is_offline: entry.offline ? 1 : 0, causal_parent_event_ids: JSON.stringify(causalParents),
          known_sequence_no: knownSequenceNo, crdt_concurrent: crdtConcurrent ? 1 : 0,
          event_timestamp_utc: eventTimestamp, sequence_no: sequenceNo
        });
      }
      imported++;
    }

    if (imported > 0) {
      const seq = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId)?.current_sequence_no || 0;
      this.createBoardVersionSnapshot(workspaceId, fallbackUserId, seq);
    }
    return { imported };
  }

  getObjectsMap(workspaceId) {
    const doc = this.getDoc(workspaceId);
    const yObjects = doc.getMap('objects');
    const map = new Map();
    for (const [id, yObj] of yObjects.entries()) {
      map.set(id, yMapToObject(yObj));
    }
    return map;
  }

  listObjects(workspaceId, options = {}) {
    const {
      includeDeleted = false,
      minX = null,
      minY = null,
      maxX = null,
      maxY = null,
      objectType = null
    } = options;

    const all = Array.from(this.getObjectsMap(workspaceId).values());
    const filtered = all.filter((obj) => {
      if (!includeDeleted && obj.is_deleted) return false;
      if (objectType && obj.object_type !== objectType) return false;
      if (minX !== null && maxX !== null && minY !== null && maxY !== null) {
        const objRight = Number(obj.x) + Number(obj.width || 0);
        const objBottom = Number(obj.y) + Number(obj.height || 0);
        if (objRight < minX || Number(obj.x) > maxX || objBottom < minY || Number(obj.y) > maxY) {
          return false;
        }
      }
      return true;
    });

    filtered.sort((a, b) => Number(a.z_index || 0) - Number(b.z_index || 0));
    return {
      totalCount: all.length,
      activeCount: all.filter((o) => !o.is_deleted).length,
      returnedCount: filtered.length,
      objects: filtered
    };
  }

  /**
   * Executes a structured canvas operation through Yjs CRDT,
   * updates SQLite materialized view, records causal canvas_events,
   * board_history_events, replica_update_log, and runs Semantic Conflict Detector.
   */
  applyCanvasOperation(workspaceId, params) {
    const {
      userId,
      sessionId = 'SESSION_LIVE',
      operation,
      objectId: requestedObjectId,
      objectType = 'sticky_note',
      patch = {},
      connectionState = 'ONLINE',
      isOffline = false,
      causalParentEventIds = null,
      knownSequenceNo = null,
      timestampUtc = nowIso(),
      skipMilestoneSnapshot = false
    } = params;

    if (!userId) throw new Error('userId is required');
    if (!operation) throw new Error('operation is required');

    const ws = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    if (!ws) throw new Error(`Workspace ${workspaceId} not found`);

    const doc = this.getDoc(workspaceId);
    const yObjects = doc.getMap('objects');
    // Ensure personal UndoManager is initialized BEFORE transaction so origin=userId is captured!
    this.getUndoManager(workspaceId, userId);

    const objectId = requestedObjectId || newId('OBJ');
    let previousObj = null;
    let updatedObj = null;
    let propertyChanged = 'object';
    let previousValue = null;
    let newValue = null;
    let resolvedOperation = operation;

    if (operation === 'CREATE_OBJECT' || operation === 'CONNECT' || operation === 'DUPLICATE') {
      if (!SUPPORTED_OBJECT_TYPES.has(objectType) && operation === 'CREATE_OBJECT') {
        throw new Error(`Unsupported object_type: ${objectType}`);
      }
    }

    let capturedUpdate = null;
    const onDocUpdate = (u, origin) => {
      if (origin === userId) capturedUpdate = u;
    };
    doc.on('update', onDocUpdate);

    try {
      doc.transact(() => {
        if (operation === 'CREATE_OBJECT' || operation === 'CONNECT') {
          const existing = yObjects.get(objectId);
          if (existing && !existing.get('is_deleted')) {
            throw new Error(`Object ${objectId} already exists`);
          }
          const yObj = existing || new Y.Map();
          const newObjData = {
            object_id: objectId,
            workspace_id: workspaceId,
            object_type: operation === 'CONNECT' ? 'connector' : objectType,
            x: Number(patch.x ?? 100),
            y: Number(patch.y ?? 100),
            width: Number(patch.width ?? (objectType === 'connector' ? 160 : 180)),
            height: Number(patch.height ?? (objectType === 'connector' ? 40 : 110)),
            text: patch.text ?? '',
            color_hex: patch.color_hex ?? '#FDE68A',
            z_index: Number(patch.z_index ?? (yObjects.size + 1)),
            is_deleted: false,
            source_object_id: patch.source_object_id ?? null,
            target_object_id: patch.target_object_id ?? null,
            metadata_json: typeof patch.metadata === 'object' ? JSON.stringify(patch.metadata) : (patch.metadata_json || '{}'),
            created_by_user_id: userId,
            last_edited_by_user_id: userId,
            created_at_utc: timestampUtc,
            updated_at_utc: timestampUtc
          };
          writeObjectToYMap(yObj, newObjData);
          if (!existing) yObjects.set(objectId, yObj);
          propertyChanged = operation === 'CONNECT' ? 'connection' : 'object';
          previousValue = null;
          newValue = JSON.stringify(newObjData);
          updatedObj = newObjData;
        } else if (operation === 'DUPLICATE') {
          const sourceId = patch.source_object_id || requestedObjectId;
          const srcY = yObjects.get(sourceId);
          if (!srcY) throw new Error(`Source object ${sourceId} not found`);
          const src = yMapToObject(srcY);
          const dupId = patch.new_object_id || newId('OBJ');
          const dupY = new Y.Map();
          const dupData = {
            ...src,
            object_id: dupId,
            x: Number(src.x) + Number(patch.offsetX ?? 30),
            y: Number(src.y) + Number(patch.offsetY ?? 30),
            z_index: yObjects.size + 1,
            is_deleted: false,
            created_by_user_id: userId,
            last_edited_by_user_id: userId,
            created_at_utc: timestampUtc,
            updated_at_utc: timestampUtc
          };
          writeObjectToYMap(dupY, dupData);
          yObjects.set(dupId, dupY);
          propertyChanged = 'duplicate';
          previousValue = sourceId;
          newValue = JSON.stringify(dupData);
          updatedObj = dupData;
        } else {
          const yObj = yObjects.get(objectId);
          if (!yObj) throw new Error(`Object ${objectId} not found`);
          previousObj = yMapToObject(yObj);

          if (operation === 'MOVE') {
            propertyChanged = 'position';
            previousValue = JSON.stringify({ x: previousObj.x, y: previousObj.y });
            if (patch.x !== undefined) yObj.set('x', Number(patch.x));
            if (patch.y !== undefined) yObj.set('y', Number(patch.y));
            newValue = JSON.stringify({ x: yObj.get('x'), y: yObj.get('y') });
          } else if (operation === 'RESIZE') {
            propertyChanged = 'dimensions';
            previousValue = JSON.stringify({ width: previousObj.width, height: previousObj.height });
            if (patch.width !== undefined) yObj.set('width', Number(patch.width));
            if (patch.height !== undefined) yObj.set('height', Number(patch.height));
            newValue = JSON.stringify({ width: yObj.get('width'), height: yObj.get('height') });
          } else if (operation === 'UPDATE_TEXT') {
            propertyChanged = 'text';
            previousValue = previousObj.text;
            yObj.set('text', String(patch.text ?? ''));
            newValue = yObj.get('text');
          } else if (operation === 'CHANGE_COLOR') {
            propertyChanged = 'color_hex';
            previousValue = previousObj.color_hex;
            yObj.set('color_hex', String(patch.color_hex));
            newValue = yObj.get('color_hex');
          } else if (operation === 'REORDER') {
            propertyChanged = 'z_index';
            previousValue = String(previousObj.z_index);
            yObj.set('z_index', Number(patch.z_index));
            newValue = String(yObj.get('z_index'));
          } else if (operation === 'DELETE') {
            propertyChanged = 'is_deleted';
            previousValue = String(previousObj.is_deleted);
            yObj.set('is_deleted', true);
            newValue = 'true';
          } else if (operation === 'RESTORE') {
            propertyChanged = 'is_deleted';
            previousValue = String(previousObj.is_deleted);
            yObj.set('is_deleted', false);
            newValue = 'false';
          } else if (operation === 'UPDATE_PROPERTY') {
            const prop = patch.property || Object.keys(patch)[0];
            propertyChanged = prop;
            if (prop === 'position') {
              previousValue = JSON.stringify({ x: previousObj.x, y: previousObj.y });
              const val = patch.value || patch;
              if (val.x !== undefined) yObj.set('x', Number(val.x));
              if (val.y !== undefined) yObj.set('y', Number(val.y));
              newValue = JSON.stringify({ x: yObj.get('x'), y: yObj.get('y') });
            } else if (prop === 'dimensions' || prop === 'size') {
              propertyChanged = 'dimensions';
              previousValue = JSON.stringify({ width: previousObj.width, height: previousObj.height });
              const val = patch.value || patch;
              if (val.width !== undefined) yObj.set('width', Number(val.width));
              if (val.height !== undefined) yObj.set('height', Number(val.height));
              newValue = JSON.stringify({ width: yObj.get('width'), height: yObj.get('height') });
            } else if (prop === 'connection') {
              previousValue = JSON.stringify({
                source_object_id: previousObj.source_object_id ?? null,
                target_object_id: previousObj.target_object_id ?? null
              });
              const val = patch.value || patch;
              if (val.source_object_id !== undefined) yObj.set('source_object_id', val.source_object_id);
              if (val.target_object_id !== undefined) yObj.set('target_object_id', val.target_object_id);
              newValue = JSON.stringify({
                source_object_id: yObj.get('source_object_id') ?? null,
                target_object_id: yObj.get('target_object_id') ?? null
              });
            } else if (prop === 'z_index') {
              previousValue = String(previousObj.z_index);
              const val = Number(patch.value !== undefined ? patch.value : patch.z_index);
              yObj.set('z_index', val);
              newValue = String(val);
            } else if (prop === 'metadata_json' || prop === 'metadata') {
              propertyChanged = 'metadata_json';
              previousValue = previousObj.metadata_json ?? '{}';
              const rawVal = patch.value !== undefined ? patch.value : patch[prop];
              const strVal = typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal ?? {});
              yObj.set('metadata_json', strVal);
              newValue = strVal;
            } else {
              previousValue = previousObj[prop] !== undefined ? String(previousObj[prop]) : null;
              const val = patch.value !== undefined ? patch.value : patch[prop];
              yObj.set(prop, val);
              newValue = val !== undefined ? String(val) : null;
            }
          } else {
            throw new Error(`Unsupported canvas operation: ${operation}`);
          }

          yObj.set('last_edited_by_user_id', userId);
          yObj.set('updated_at_utc', timestampUtc);
          updatedObj = yMapToObject(yObj);
        }
      }, userId);
    } finally {
      doc.off('update', onDocUpdate);
    }

    // Update materialized SQLite table
    this._upsertCanvasObjectRow(updatedObj);

    // Determine causal parent event IDs strictly from explicit client causal metadata.
    // Never infer causality from server arrival order.
    let parents = [];
    if (Array.isArray(causalParentEventIds)) {
      parents = causalParentEventIds;
    } else if (knownSequenceNo !== null && knownSequenceNo !== undefined) {
      const observed = this.db
        .prepare(
          'SELECT event_id FROM canvas_events WHERE workspace_id = ? AND object_id = ? AND sequence_no <= ? ORDER BY sequence_no DESC LIMIT 1'
        )
        .get(workspaceId, updatedObj.object_id, Number(knownSequenceNo));
      if (observed) parents = [observed.event_id];
    }

    // Increment workspace sequence_no atomically
    const nextSeqRow = this.db
      .prepare('UPDATE workspaces SET current_sequence_no = current_sequence_no + 1 WHERE workspace_id = ? RETURNING current_sequence_no')
      .get(workspaceId);
    const sequenceNo = nextSeqRow.current_sequence_no;

    const eventId = newId('EVT');
    this.db.prepare(`
      INSERT INTO canvas_events (
        event_id, workspace_id, session_id, sequence_no, event_timestamp_utc, user_id,
        object_id, object_type, operation, property_changed, previous_value, new_value,
        connection_state_at_event, is_offline, queued_for_sync, causal_parent_event_ids,
        known_sequence_no, payload_json, operation_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      workspaceId,
      sessionId,
      sequenceNo,
      timestampUtc,
      userId,
      updatedObj.object_id,
      updatedObj.object_type,
      resolvedOperation,
      propertyChanged,
      previousValue,
      newValue,
      connectionState,
      isOffline ? 1 : 0,
      isOffline ? 1 : 0,
      JSON.stringify(parents),
      knownSequenceNo !== null && knownSequenceNo !== undefined ? Number(knownSequenceNo) : null,
      JSON.stringify(updatedObj),
      'live_app'
    );

    // Record user-coloured board history event
    const userRow = this.db.prepare('SELECT color_hex FROM users WHERE user_id = ?').get(userId);
    const userColor = userRow?.color_hex || '#2563EB';
    const latestVer = this.db
      .prepare('SELECT version_id FROM board_versions WHERE workspace_id = ? ORDER BY sequence_no DESC LIMIT 1')
      .get(workspaceId);

    this.db.prepare(`
      INSERT INTO board_history_events (
        history_event_id, workspace_id, canvas_event_id, sequence_no, event_timestamp_utc,
        user_id, user_color_hex, display_action, object_id, snapshot_anchor_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId('HIST'),
      workspaceId,
      eventId,
      sequenceNo,
      timestampUtc,
      userId,
      userColor,
      resolvedOperation,
      updatedObj.object_id,
      latestVer?.version_id || null
    );

    // Record Yjs replica update log
    const updateBytes = capturedUpdate || new Uint8Array(0);
    this._recordReplicaUpdate(workspaceId, userId, eventId, updateBytes, {
      isOffline,
      transportStatus: isOffline ? 'QUEUED' : 'SYNCED',
      causalParents: parents,
      sequenceNo
    });

    // Periodically create milestone snapshot every 50 events unless suppressed (e.g. during atomic restore)
    if (!skipMilestoneSnapshot && sequenceNo % 50 === 0) {
      this.createBoardVersionSnapshot(workspaceId, userId, sequenceNo);
    }

    // Run semantic conflict detector if hooked
    let conflictAnalysis = null;
    if (this.conflictDetector) {
      conflictAnalysis = this.conflictDetector.inspectEvent({
        event_id: eventId,
        workspace_id: workspaceId,
        user_id: userId,
        object_id: updatedObj.object_id,
        object_type: updatedObj.object_type,
        operation: resolvedOperation,
        property_changed: propertyChanged,
        previous_value: previousValue,
        new_value: newValue,
        is_offline: isOffline ? 1 : 0,
        causal_parent_event_ids: parents,
        known_sequence_no: knownSequenceNo !== null && knownSequenceNo !== undefined ? Number(knownSequenceNo) : null,
        event_timestamp_utc: timestampUtc,
        sequence_no: sequenceNo
      });
    }

    this.emit({
      type: 'canvas:operation',
      workspaceId,
      eventId,
      sequenceNo,
      userId,
      operation: resolvedOperation,
      propertyChanged,
      object: updatedObj,
      conflictAnalysis
    });

    return {
      eventId,
      sequenceNo,
      object: updatedObj,
      propertyChanged,
      previousValue,
      newValue,
      yjsUpdateB64: capturedUpdate ? Buffer.from(capturedUpdate).toString('base64') : null,
      conflictAnalysis
    };
  }

  /**
   * Personal Undo: ONLY reverts operations created by `userId`.
   * Protects other users' concurrent or subsequent work on the same object.
   */
  undoForUser(workspaceId, userId) {
    const um = this.getUndoManager(workspaceId, userId);
    const canUndo = um.canUndo();
    const ts = nowIso();

    if (!canUndo) {
      this._logUndoRedo(workspaceId, userId, 'UNDO', null, ts, 'same_user', 'nothing_to_undo');
      return { success: false, reason: 'nothing_to_undo', canUndo: false, canRedo: um.canRedo() };
    }

    const beforeMap = this.getObjectsMap(workspaceId);
    um.undo();
    const protection = this._protectOtherUsersWork(workspaceId, userId, beforeMap);
    const afterMap = this.getObjectsMap(workspaceId);
    const changedIds = this._syncMaterializedObjectsFromDiff(workspaceId, beforeMap, afterMap, userId, {
      operation: 'PERSONAL_UNDO'
    });

    if (changedIds.length === 0 && (protection.protectedObjects.length > 0 || protection.protectedFields.length > 0)) {
      this._logUndoRedo(workspaceId, userId, 'UNDO', null, ts, 'same_user', 'protected_other_users_work');
      return {
        success: false,
        reason: 'protected_other_users_work',
        protectedObjects: protection.protectedObjects,
        protectedFields: protection.protectedFields,
        canUndo: um.canUndo(),
        canRedo: um.canRedo()
      };
    }

    this._logUndoRedo(workspaceId, userId, 'UNDO', changedIds[0] || null, ts, 'same_user', 'reverted_own_operation');

    this.emit({
      type: 'canvas:undo',
      workspaceId,
      userId,
      changedObjectIds: changedIds,
      protectedObjects: protection.protectedObjects,
      protectedFields: protection.protectedFields,
      objects: changedIds.map((id) => afterMap.get(id)).filter(Boolean)
    });

    return {
      success: true,
      action: 'UNDO',
      userId,
      changedObjectIds: changedIds,
      protectedObjects: protection.protectedObjects,
      protectedFields: protection.protectedFields,
      objects: changedIds.map((id) => afterMap.get(id)).filter(Boolean),
      canUndo: um.canUndo(),
      canRedo: um.canRedo()
    };
  }

  /**
   * Personal Redo: ONLY reapplies operations undone by `userId`.
   * Protects other users' concurrent or subsequent work on the same object.
   */
  redoForUser(workspaceId, userId) {
    const um = this.getUndoManager(workspaceId, userId);
    const canRedo = um.canRedo();
    const ts = nowIso();

    if (!canRedo) {
      this._logUndoRedo(workspaceId, userId, 'REDO', null, ts, 'same_user', 'nothing_to_redo');
      return { success: false, reason: 'nothing_to_redo', canUndo: um.canUndo(), canRedo: false };
    }

    const beforeMap = this.getObjectsMap(workspaceId);
    um.redo();
    const protection = this._protectOtherUsersWork(workspaceId, userId, beforeMap);
    const afterMap = this.getObjectsMap(workspaceId);
    const changedIds = this._syncMaterializedObjectsFromDiff(workspaceId, beforeMap, afterMap, userId, {
      operation: 'PERSONAL_REDO'
    });

    if (changedIds.length === 0 && (protection.protectedObjects.length > 0 || protection.protectedFields.length > 0)) {
      this._logUndoRedo(workspaceId, userId, 'REDO', null, ts, 'same_user', 'protected_other_users_work');
      return {
        success: false,
        reason: 'protected_other_users_work',
        protectedObjects: protection.protectedObjects,
        protectedFields: protection.protectedFields,
        canUndo: um.canUndo(),
        canRedo: um.canRedo()
      };
    }

    this._logUndoRedo(workspaceId, userId, 'REDO', changedIds[0] || null, ts, 'same_user', 'reapplied_own_operation');

    this.emit({
      type: 'canvas:redo',
      workspaceId,
      userId,
      changedObjectIds: changedIds,
      protectedObjects: protection.protectedObjects,
      protectedFields: protection.protectedFields,
      objects: changedIds.map((id) => afterMap.get(id)).filter(Boolean)
    });

    return {
      success: true,
      action: 'REDO',
      userId,
      changedObjectIds: changedIds,
      protectedObjects: protection.protectedObjects,
      protectedFields: protection.protectedFields,
      objects: changedIds.map((id) => afterMap.get(id)).filter(Boolean),
      canUndo: um.canUndo(),
      canRedo: um.canRedo()
    };
  }

  /**
   * Guards against Y.UndoManager deleting objects touched by other users,
   * overwriting properties currently owned by other users, or dropping a
   * concurrently edited Y.Map key to `undefined`.
   */
  _protectOtherUsersWork(workspaceId, userId, beforeMap) {
    const doc = this.getDoc(workspaceId);
    const yObjects = doc.getMap('objects');
    const afterRawMap = this.getObjectsMap(workspaceId);
    const protectedObjects = [];
    const protectedFields = [];

    const allIds = new Set([...beforeMap.keys(), ...afterRawMap.keys()]);

    doc.transact(() => {
      for (const id of allIds) {
        const beforeObj = beforeMap.get(id);
        const afterObj = afterRawMap.get(id);

        // Case 1: Undo deleted an object that another user edited or created
        if (beforeObj && !afterObj) {
          const otherTouched = this.db
            .prepare('SELECT 1 FROM canvas_events WHERE workspace_id = ? AND object_id = ? AND user_id != ? LIMIT 1')
            .get(workspaceId, id, userId);

          if (otherTouched || beforeObj.last_edited_by_user_id !== userId) {
            const restoredY = new Y.Map();
            writeObjectToYMap(restoredY, beforeObj);
            yObjects.set(id, restoredY);
            protectedObjects.push(id);
          }
          continue;
        }

        // Case 2: Both exist — inspect every changed or undefined field
        if (beforeObj && afterObj) {
          const yObj = yObjects.get(id);
          if (!yObj) continue;

          // Load latest owner per property on this object from canvas_events
          const recentEvents = this.db
            .prepare(`
              SELECT user_id, property_changed, operation
              FROM canvas_events
              WHERE workspace_id = ? AND object_id = ? AND operation NOT IN ('PERSONAL_UNDO', 'PERSONAL_REDO')
              ORDER BY sequence_no DESC
              LIMIT 50
            `)
            .all(workspaceId, id);

          const latestOwnerByProp = new Map();
          for (const ev of recentEvents) {
            if (!latestOwnerByProp.has(ev.property_changed)) {
              latestOwnerByProp.set(ev.property_changed, ev.user_id);
            }
          }

          let semanticChanged = false;
          for (const field of OBJECT_FIELDS) {
            if (field === 'last_edited_by_user_id' || field === 'updated_at_utc') continue;
            const prevVal = beforeObj[field];
            const nextVal = afterObj[field];

            if (prevVal === nextVal) continue;

            // Never allow a field to become undefined when it previously existed
            if (nextVal === undefined && prevVal !== undefined) {
              yObj.set(field, prevVal);
              protectedFields.push({ object_id: id, field, reason: 'prevented_undefined_drop' });
              continue;
            }

            const prop = FIELD_TO_PROPERTY[field];
            const latestOwner = prop ? latestOwnerByProp.get(prop) : null;
            if (latestOwner && latestOwner !== userId) {
              yObj.set(field, prevVal);
              protectedFields.push({ object_id: id, field, owner: latestOwner, reason: 'owned_by_other_user' });
              continue;
            }

            // Also check if another user has an unresolved conflict on this same property
            if (prop) {
              const otherConflict = this.db
                .prepare(`
                  SELECT 1 FROM conflicts
                  WHERE workspace_id = ? AND object_id = ? AND (property_a = ? OR property_b = ?)
                    AND status = 'OPEN' AND (user_a_id != ? OR user_b_id != ?)
                  LIMIT 1
                `)
                .get(workspaceId, id, prop, prop, userId, userId);
              if (otherConflict && beforeObj.last_edited_by_user_id && beforeObj.last_edited_by_user_id !== userId) {
                yObj.set(field, prevVal);
                protectedFields.push({ object_id: id, field, reason: 'active_conflict_protection' });
                continue;
              }
            }

            semanticChanged = true;
          }

          if (!semanticChanged) {
            yObj.set('last_edited_by_user_id', beforeObj.last_edited_by_user_id);
            yObj.set('updated_at_utc', beforeObj.updated_at_utc);
          }
        }
      }
    }, 'UNDO_PROTECTION');

    return { protectedObjects, protectedFields };
  }

  saveCheckpoint(workspaceId, triggerType = 'MANUAL_SAVE', userId = 'SYSTEM') {
    const doc = this.getDoc(workspaceId);
    return this._persistDocNow(workspaceId, doc, triggerType, userId);
  }

  createBoardVersionSnapshot(workspaceId, createdByUserId = 'SYSTEM', sequenceNo = null, restoredFromVersionId = null) {
    const ws = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    const seq = sequenceNo ?? (ws?.current_sequence_no || 0);
    const objs = Array.from(this.getObjectsMap(workspaceId).values());
    const activeCount = objs.filter((o) => !o.is_deleted).length;
    const payload = {
      workspace_id: workspaceId,
      through_sequence_no: seq,
      objects: objs
    };
    const snapshotJson = JSON.stringify(payload);
    const versionId = newId('VER');
    const ts = nowIso();

    this.db.prepare(`
      INSERT INTO board_versions (
        version_id, workspace_id, sequence_no, created_at_utc, created_by_user_id,
        active_object_count, total_object_count, snapshot_sha256, snapshot_json,
        snapshot_origin, restored_from_version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      versionId,
      workspaceId,
      seq,
      ts,
      createdByUserId,
      activeCount,
      objs.length,
      sha256(snapshotJson),
      snapshotJson,
      restoredFromVersionId ? 'forward_restore' : 'live_snapshot',
      restoredFromVersionId
    );

    return {
      version_id: versionId,
      workspace_id: workspaceId,
      sequence_no: seq,
      created_at_utc: ts,
      created_by_user_id: createdByUserId,
      active_object_count: activeCount,
      total_object_count: objs.length,
      restored_from_version_id: restoredFromVersionId
    };
  }

  _scheduleAutosave(workspaceId) {
    if (this.autosaveTimers.has(workspaceId)) {
      clearTimeout(this.autosaveTimers.get(workspaceId));
    }
    const timer = setTimeout(() => {
      this.autosaveTimers.delete(workspaceId);
      const doc = this.docs.get(workspaceId);
      if (doc && this.db?.isOpen) {
        this._persistDocNow(workspaceId, doc, 'PERIODIC_AUTOSAVE', 'SYSTEM');
      }
    }, this.autosaveDebounceMs);
    timer.unref?.();
    this.autosaveTimers.set(workspaceId, timer);
  }

  _persistDocNow(workspaceId, doc, triggerType, userId) {
    const stateBlob = Buffer.from(Y.encodeStateAsUpdate(doc));
    const stateVector = Buffer.from(Y.encodeStateVector(doc));
    const ts = nowIso();
    const ws = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    const seq = ws?.current_sequence_no || 0;

    this.db.prepare(`
      INSERT INTO yjs_documents (workspace_id, state_blob, state_vector, updated_at_utc, version_counter)
      VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(workspace_id) DO UPDATE SET
        state_blob = excluded.state_blob,
        state_vector = excluded.state_vector,
        updated_at_utc = excluded.updated_at_utc,
        version_counter = yjs_documents.version_counter + 1
    `).run(workspaceId, stateBlob, stateVector, ts);

    const payloadKb = Number((stateBlob.length / 1024).toFixed(3));
    const persistenceEventId = newId('PERSIST');
    this.db.prepare(`
      INSERT INTO persistence_events (
        persistence_event_id, workspace_id, user_id, event_timestamp_utc,
        trigger_type, storage_backend, through_sequence_no, event_count_in_checkpoint,
        estimated_payload_kb, result
      ) VALUES (?, ?, ?, ?, ?, 'SQLite+Yjs', ?, 1, ?, 'SUCCESS')
    `).run(persistenceEventId, workspaceId, userId, ts, triggerType, seq, payloadKb);

    return {
      persistence_event_id: persistenceEventId,
      workspace_id: workspaceId,
      trigger_type: triggerType,
      through_sequence_no: seq,
      payload_kb: payloadKb,
      saved_at_utc: ts
    };
  }

  _upsertCanvasObjectRow(obj) {
    this.db.prepare(`
      INSERT INTO canvas_objects (
        object_id, workspace_id, object_type, x, y, width, height, text, color_hex, z_index,
        is_deleted, source_object_id, target_object_id, metadata_json, created_by_user_id,
        last_edited_by_user_id, created_at_utc, updated_at_utc, source_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'live_app')
      ON CONFLICT(workspace_id, object_id) DO UPDATE SET
        object_type = excluded.object_type,
        x = excluded.x,
        y = excluded.y,
        width = excluded.width,
        height = excluded.height,
        text = excluded.text,
        color_hex = excluded.color_hex,
        z_index = excluded.z_index,
        is_deleted = excluded.is_deleted,
        source_object_id = excluded.source_object_id,
        target_object_id = excluded.target_object_id,
        metadata_json = excluded.metadata_json,
        last_edited_by_user_id = excluded.last_edited_by_user_id,
        updated_at_utc = excluded.updated_at_utc
    `).run(
      obj.object_id,
      obj.workspace_id,
      obj.object_type,
      Number(obj.x ?? 0),
      Number(obj.y ?? 0),
      Number(obj.width ?? 180),
      Number(obj.height ?? 110),
      obj.text ?? '',
      obj.color_hex ?? '#FDE68A',
      Number(obj.z_index ?? 1),
      obj.is_deleted ? 1 : 0,
      obj.source_object_id ?? null,
      obj.target_object_id ?? null,
      obj.metadata_json ?? '{}',
      obj.created_by_user_id ?? null,
      obj.last_edited_by_user_id ?? null,
      obj.created_at_utc ?? nowIso(),
      obj.updated_at_utc ?? nowIso()
    );
  }

  _diffObjectKeys(beforeMap, afterMap) {
    const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
    const changed = [];
    for (const id of keys) {
      const prev = beforeMap.get(id);
      const next = afterMap.get(id);
      if (!prev || !next || JSON.stringify(prev) !== JSON.stringify(next)) {
        changed.push(id);
      }
    }
    return changed;
  }

  _syncMaterializedObjectsFromDiff(workspaceId, beforeMap, afterMap, userId, meta = {}) {
    const changed = this._diffObjectKeys(beforeMap, afterMap);
    for (const id of changed) {
      const obj = afterMap.get(id);
      if (obj) {
        obj.workspace_id = workspaceId;
        this._upsertCanvasObjectRow(obj);
      } else {
        this.db
          .prepare('DELETE FROM canvas_objects WHERE workspace_id = ? AND object_id = ?')
          .run(workspaceId, id);
      }
    }
    if (meta.operation && changed.length > 0) {
      const ts = nowIso();
      const userRow = this.db.prepare('SELECT color_hex FROM users WHERE user_id = ?').get(userId);
      const userColor = userRow?.color_hex || '#2563EB';
      const latestVer = this.db
        .prepare('SELECT version_id FROM board_versions WHERE workspace_id = ? ORDER BY sequence_no DESC LIMIT 1')
        .get(workspaceId);

      for (const id of changed) {
        const nextSeqRow = this.db
          .prepare('UPDATE workspaces SET current_sequence_no = current_sequence_no + 1 WHERE workspace_id = ? RETURNING current_sequence_no')
          .get(workspaceId);
        const obj = afterMap.get(id);
        const prevObj = beforeMap.get(id);
        const eventId = newId('EVT');
        this.db.prepare(`
          INSERT INTO canvas_events (
            event_id, workspace_id, session_id, sequence_no, event_timestamp_utc, user_id,
            object_id, object_type, operation, property_changed, previous_value, new_value,
            connection_state_at_event, is_offline, queued_for_sync, causal_parent_event_ids,
            known_sequence_no, payload_json, operation_origin
          ) VALUES (?, ?, 'SESSION_LIVE', ?, ?, ?, ?, ?, ?, 'undo_redo', ?, ?, 'ONLINE', 0, 0, '[]', NULL, ?, 'live_app')
        `).run(
          eventId,
          workspaceId,
          nextSeqRow.current_sequence_no,
          ts,
          userId,
          id,
          obj?.object_type || prevObj?.object_type || 'sticky_note',
          meta.operation,
          JSON.stringify(prevObj || null),
          JSON.stringify(obj || null),
          JSON.stringify(obj || null)
        );

        this.db.prepare(`
          INSERT INTO board_history_events (
            history_event_id, workspace_id, canvas_event_id, sequence_no, event_timestamp_utc,
            user_id, user_color_hex, display_action, object_id, snapshot_anchor_version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          newId('HIST'),
          workspaceId,
          eventId,
          nextSeqRow.current_sequence_no,
          ts,
          userId,
          userColor,
          meta.operation,
          id,
          latestVer?.version_id || null
        );
      }
    }
    return changed;
  }

  _recordReplicaUpdate(workspaceId, userId, canvasEventId, updateBytes, meta = {}) {
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM replica_update_log WHERE workspace_id = ? AND user_id = ?')
      .get(workspaceId, userId);

    this.db.prepare(`
      INSERT INTO replica_update_log (
        replica_update_id, workspace_id, document_id, user_id, canvas_event_id,
        client_sequence_no, causal_parent_update_ids, offline_generated, transport_status,
        estimated_payload_bytes, yjs_update_b64, expected_replica_converged, update_format, created_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'yjs_v1_binary', ?)
    `).run(
      newId('CRDTU'),
      workspaceId,
      `DOC-${workspaceId}`,
      userId,
      canvasEventId,
      (countRow?.cnt || 0) + 1,
      JSON.stringify(meta.causalParents || []),
      meta.isOffline ? 1 : 0,
      meta.transportStatus || 'SYNCED',
      updateBytes.length,
      Buffer.from(updateBytes).toString('base64'),
      nowIso()
    );
  }

  _logUndoRedo(workspaceId, userId, action, targetEventId, ts, ownershipCheck, outcome) {
    this.db.prepare(`
      INSERT INTO undo_redo_events (
        undo_event_id, workspace_id, user_id, action, target_canvas_event_id,
        event_timestamp_utc, ownership_check, outcome
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId('UNDO'), workspaceId, userId, action, targetEventId, ts, ownershipCheck, outcome);
  }

  destroyDocuments() {
    for (const [workspaceId, doc] of this.docs.entries()) {
      try {
        doc.destroy();
      } catch {
        // Best-effort cleanup during app shutdown.
      }
      try {
        yWebSocketUtils.docs.delete(workspaceId);
      } catch {
        // Ignore an already-removed y-websocket document.
      }
    }
    this.docs.clear();
    this.undoManagers.clear();
  }

  flushAllPendingAutosaves() {
    for (const [workspaceId, timer] of this.autosaveTimers.entries()) {
      clearTimeout(timer);
      this.autosaveTimers.delete(workspaceId);
      const doc = this.docs.get(workspaceId);
      if (doc) {
        this._persistDocNow(workspaceId, doc, 'SHUTDOWN_FLUSH', 'SYSTEM');
      }
    }
  }
}
