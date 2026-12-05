import { nowIso } from '../utils/clock.js';

function applyEventToMap(objectsMap, ev) {
  const op = ev.operation;
  const objId = ev.object_id;

  if (op === 'PERSONAL_UNDO' || op === 'PERSONAL_REDO') {
    let parsed = null;
    try {
      if (ev.new_value !== null && ev.new_value !== undefined) {
        parsed = JSON.parse(ev.new_value);
      } else if (ev.payload_json) {
        parsed = JSON.parse(ev.payload_json);
      }
    } catch {
      parsed = null;
    }

    if (parsed === null) {
      objectsMap.delete(objId);
    } else {
      objectsMap.set(objId, { ...parsed, is_deleted: Boolean(parsed.is_deleted) });
    }
    return;
  }

  if (op === 'CREATE_OBJECT' || op === 'DUPLICATE') {
    let payload = null;
    try {
      if (ev.payload_json) payload = JSON.parse(ev.payload_json);
    } catch {
      payload = null;
    }
    if (payload && payload.object_id) {
      objectsMap.set(payload.object_id, { ...payload, is_deleted: Boolean(payload.is_deleted) });
      return;
    }
    let parsedNew = {};
    try {
      if (ev.new_value && ev.new_value.startsWith('{')) parsedNew = JSON.parse(ev.new_value);
    } catch {
      parsedNew = {};
    }
    objectsMap.set(objId, {
      object_id: objId,
      workspace_id: ev.workspace_id,
      object_type: ev.object_type || parsedNew.type || 'sticky_note',
      x: Number(parsedNew.x ?? 100),
      y: Number(parsedNew.y ?? 100),
      width: Number(parsedNew.width ?? 180),
      height: Number(parsedNew.height ?? 110),
      text: parsedNew.text ?? '',
      color_hex: parsedNew.color_hex ?? '#FDE68A',
      z_index: Number(parsedNew.z_index ?? 1),
      source_object_id: parsedNew.source_object_id ?? null,
      target_object_id: parsedNew.target_object_id ?? null,
      metadata_json: parsedNew.metadata_json ?? '{}',
      is_deleted: false
    });
    return;
  }

  if (op === 'CONNECT') {
    let payload = null;
    try {
      if (ev.payload_json) payload = JSON.parse(ev.payload_json);
    } catch {
      payload = null;
    }
    if (payload && payload.object_id) {
      objectsMap.set(payload.object_id, { ...payload, is_deleted: Boolean(payload.is_deleted) });
      return;
    }
    let conn = {};
    try {
      if (ev.new_value && ev.new_value.startsWith('{')) conn = JSON.parse(ev.new_value);
    } catch {
      conn = {};
    }
    objectsMap.set(objId, {
      object_id: objId,
      workspace_id: ev.workspace_id,
      object_type: 'connector',
      x: Number(conn.x ?? 0),
      y: Number(conn.y ?? 0),
      width: Number(conn.width ?? 0),
      height: Number(conn.height ?? 0),
      text: conn.text ?? '',
      color_hex: conn.color_hex ?? '#64748B',
      z_index: Number(conn.z_index ?? 1),
      source_object_id: conn.source_object_id ?? null,
      target_object_id: conn.target_object_id ?? null,
      metadata_json: conn.metadata_json ?? '{}',
      is_deleted: false
    });
    return;
  }

  const existing = objectsMap.get(objId);
  if (!existing) return;

  if (op === 'MOVE' || ev.property_changed === 'position') {
    try {
      const pos = JSON.parse(ev.new_value);
      if (pos.x !== undefined) existing.x = Number(pos.x);
      if (pos.y !== undefined) existing.y = Number(pos.y);
    } catch {
      // ignore malformed
    }
  } else if (op === 'RESIZE' || ev.property_changed === 'dimensions') {
    try {
      const dim = JSON.parse(ev.new_value);
      if (dim.width !== undefined) existing.width = Number(dim.width);
      if (dim.height !== undefined) existing.height = Number(dim.height);
    } catch {
      // ignore malformed
    }
  } else if (op === 'UPDATE_TEXT' || ev.property_changed === 'text') {
    existing.text = ev.new_value ?? '';
  } else if (op === 'CHANGE_COLOR' || ev.property_changed === 'color_hex') {
    existing.color_hex = ev.new_value ?? existing.color_hex;
  } else if (op === 'REORDER' || ev.property_changed === 'z_index') {
    existing.z_index = Number(ev.new_value ?? existing.z_index);
  } else if (op === 'DELETE') {
    existing.is_deleted = true;
  } else if (op === 'RESTORE') {
    existing.is_deleted = false;
  } else if (op === 'UPDATE_PROPERTY') {
    const prop = ev.property_changed;
    if (prop === 'is_deleted') {
      existing.is_deleted = ev.new_value === 'true' || ev.new_value === '1';
    } else if (prop === 'z_index') {
      existing.z_index = Number(ev.new_value ?? existing.z_index);
    } else if (prop === 'connection') {
      try {
        const conn = JSON.parse(ev.new_value);
        if (conn.source_object_id !== undefined) existing.source_object_id = conn.source_object_id;
        if (conn.target_object_id !== undefined) existing.target_object_id = conn.target_object_id;
      } catch {
        // ignore malformed
      }
    } else if (prop) {
      existing[prop] = ev.new_value;
    }
  }

  existing.last_edited_by_user_id = ev.user_id;
  existing.updated_at_utc = ev.event_timestamp_utc;
}

/**
 * Time-Travel Board History service.
 * Provides user-colored chronological event timelines, snapshot anchors,
 * arbitrary sequence/timestamp reconstruction (including PERSONAL_UNDO / PERSONAL_REDO),
 * version diffs, and non-destructive full-property forward-version restoration.
 */
export class TimeTravelHistoryService {
  constructor(db, yjsManager) {
    this.db = db;
    this.yjsManager = yjsManager;
  }

  getTimeline(workspaceId, { limit = 100, offset = 0, userId = null, fromSeq = null, toSeq = null } = {}) {
    let sql = `
      SELECT h.*, u.display_name, u.avatar_url, e.operation, e.property_changed, e.previous_value, e.new_value, e.is_offline
      FROM board_history_events h
      LEFT JOIN users u ON u.user_id = h.user_id
      LEFT JOIN canvas_events e ON e.event_id = h.canvas_event_id
      WHERE h.workspace_id = ?
    `;
    const params = [workspaceId];

    if (userId) {
      sql += ' AND h.user_id = ?';
      params.push(userId);
    }
    if (fromSeq !== null && fromSeq !== undefined) {
      sql += ' AND h.sequence_no >= ?';
      params.push(Number(fromSeq));
    }
    if (toSeq !== null && toSeq !== undefined) {
      sql += ' AND h.sequence_no <= ?';
      params.push(Number(toSeq));
    }

    sql += ' ORDER BY h.sequence_no DESC LIMIT ? OFFSET ?';
    params.push(Number(limit), Number(offset));

    const events = this.db.prepare(sql).all(...params);
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS cnt, MIN(sequence_no) AS min_seq, MAX(sequence_no) AS max_seq FROM board_history_events WHERE workspace_id = ?')
      .get(workspaceId);

    return {
      workspace_id: workspaceId,
      total_events: totalRow?.cnt || 0,
      min_sequence_no: totalRow?.min_seq || 0,
      max_sequence_no: totalRow?.max_seq || 0,
      events
    };
  }

  listVersions(workspaceId) {
    return this.db.prepare(`
      SELECT version_id, workspace_id, sequence_no, created_at_utc, created_by_user_id,
             active_object_count, total_object_count, snapshot_sha256, snapshot_origin, restored_from_version_id
      FROM board_versions
      WHERE workspace_id = ?
      ORDER BY sequence_no ASC, created_at_utc ASC
    `).all(workspaceId);
  }

  /**
   * Reconstructs the exact board state at a given `versionId`, `sequenceNo`, or `timestampUtc`.
   */
  reconstructStateAt(workspaceId, { versionId = null, sequenceNo = null, timestampUtc = null } = {}) {
    let targetSeq = sequenceNo !== null && sequenceNo !== undefined ? Number(sequenceNo) : null;

    if (versionId) {
      const ver = this.db
        .prepare('SELECT * FROM board_versions WHERE workspace_id = ? AND version_id = ?')
        .get(workspaceId, versionId);
      if (!ver) throw new Error(`Version ${versionId} not found in workspace ${workspaceId}`);
      const parsed = JSON.parse(ver.snapshot_json);
      return {
        workspace_id: workspaceId,
        sequence_no: ver.sequence_no,
        version_id: ver.version_id,
        reconstructed_at_utc: ver.created_at_utc,
        objects: parsed.objects || [],
        active_objects: (parsed.objects || []).filter((o) => !o.is_deleted)
      };
    }

    if (targetSeq === null && timestampUtc) {
      const row = this.db
        .prepare('SELECT MAX(sequence_no) AS seq FROM canvas_events WHERE workspace_id = ? AND event_timestamp_utc <= ?')
        .get(workspaceId, timestampUtc);
      targetSeq = row?.seq ?? 0;
    }

    if (targetSeq === null) {
      const ws = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId);
      targetSeq = ws?.current_sequence_no ?? 0;
    }

    // Find nearest non-forward-restore snapshot anchor <= targetSeq so historical timeline stays exact
    const anchor = this.db.prepare(`
      SELECT * FROM board_versions
      WHERE workspace_id = ? AND sequence_no <= ? AND snapshot_origin != 'forward_restore'
      ORDER BY sequence_no DESC, created_at_utc DESC
      LIMIT 1
    `).get(workspaceId, targetSeq);

    const objectsMap = new Map();
    let startSeq = 0;

    if (anchor) {
      const snap = JSON.parse(anchor.snapshot_json);
      for (const obj of snap.objects || []) {
        objectsMap.set(obj.object_id, { ...obj });
      }
      startSeq = anchor.sequence_no;
    }

    if (targetSeq > startSeq) {
      const events = this.db.prepare(`
        SELECT * FROM canvas_events
        WHERE workspace_id = ? AND sequence_no > ? AND sequence_no <= ?
        ORDER BY sequence_no ASC
      `).all(workspaceId, startSeq, targetSeq);

      for (const ev of events) {
        applyEventToMap(objectsMap, ev);
      }
    }

    const allObjects = Array.from(objectsMap.values());
    return {
      workspace_id: workspaceId,
      sequence_no: targetSeq,
      anchor_version_id: anchor?.version_id || null,
      anchor_sequence_no: startSeq,
      reconstructed_at_utc: nowIso(),
      objects: allObjects,
      active_objects: allObjects.filter((o) => !o.is_deleted)
    };
  }

  /**
   * Compares two board states (by sequence numbers or version IDs).
   */
  compareStates(workspaceId, { fromSeq = null, toSeq = null, fromVersionId = null, toVersionId = null }) {
    const stateA = this.reconstructStateAt(workspaceId, { sequenceNo: fromSeq, versionId: fromVersionId });
    const stateB = this.reconstructStateAt(workspaceId, { sequenceNo: toSeq, versionId: toVersionId });

    const mapA = new Map(stateA.objects.map((o) => [o.object_id, o]));
    const mapB = new Map(stateB.objects.map((o) => [o.object_id, o]));
    const allIds = new Set([...mapA.keys(), ...mapB.keys()]);

    const added = [];
    const removed = [];
    const modified = [];
    let unchangedCount = 0;

    const trackedFields = [
      'x',
      'y',
      'width',
      'height',
      'text',
      'color_hex',
      'z_index',
      'source_object_id',
      'target_object_id',
      'metadata_json',
      'is_deleted'
    ];

    for (const id of allIds) {
      const a = mapA.get(id);
      const b = mapB.get(id);

      if ((!a || a.is_deleted) && b && !b.is_deleted) {
        added.push(b);
      } else if (a && !a.is_deleted && (!b || b.is_deleted)) {
        removed.push(a);
      } else if (a && b) {
        const changes = {};
        for (const f of trackedFields) {
          if (String(a[f] ?? '') !== String(b[f] ?? '')) {
            changes[f] = { before: a[f], after: b[f] };
          }
        }
        if (Object.keys(changes).length > 0) {
          modified.push({ object_id: id, object_type: b.object_type, changes });
        } else {
          unchangedCount++;
        }
      }
    }

    return {
      workspace_id: workspaceId,
      from_sequence_no: stateA.sequence_no,
      to_sequence_no: stateB.sequence_no,
      summary: {
        added_count: added.length,
        removed_count: removed.length,
        modified_count: modified.length,
        unchanged_count: unchangedCount
      },
      added,
      removed,
      modified
    };
  }

  /**
   * Non-destructively restores an earlier board version by applying forward CRDT
   * mutations for every object property (including z_index, connector refs, metadata_json)
   * and appending a new forward version snapshot (history is never erased).
   */
  restoreVersion(workspaceId, { targetVersionId = null, targetSequenceNo = null, userId = 'USR_RESTORE' }) {
    const targetState = this.reconstructStateAt(workspaceId, {
      versionId: targetVersionId,
      sequenceNo: targetSequenceNo
    });

    const targetMap = new Map(targetState.objects.map((o) => [o.object_id, o]));
    const liveMap = this.yjsManager.getObjectsMap(workspaceId);
    const allIds = new Set([...liveMap.keys(), ...targetMap.keys()]);

    const appliedMutations = [];

    for (const id of allIds) {
      const targetObj = targetMap.get(id);
      const liveObj = liveMap.get(id);

      if (!targetObj || targetObj.is_deleted) {
        if (liveObj && !liveObj.is_deleted) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'DELETE',
              objectId: id,
              skipMilestoneSnapshot: true
            })
          );
        }
      } else if (!liveObj) {
        appliedMutations.push(
          this.yjsManager.applyCanvasOperation(workspaceId, {
            userId,
            operation: 'CREATE_OBJECT',
            objectId: id,
            objectType: targetObj.object_type,
            patch: {
              ...targetObj,
              metadata_json: targetObj.metadata_json ?? '{}'
            },
            skipMilestoneSnapshot: true
          })
        );
      } else {
        if (liveObj.is_deleted && !targetObj.is_deleted) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'RESTORE',
              objectId: id,
              skipMilestoneSnapshot: true
            })
          );
        }
        if (Number(liveObj.x) !== Number(targetObj.x) || Number(liveObj.y) !== Number(targetObj.y)) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'MOVE',
              objectId: id,
              patch: { x: targetObj.x, y: targetObj.y },
              skipMilestoneSnapshot: true
            })
          );
        }
        if (Number(liveObj.width) !== Number(targetObj.width) || Number(liveObj.height) !== Number(targetObj.height)) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'RESIZE',
              objectId: id,
              patch: { width: targetObj.width, height: targetObj.height },
              skipMilestoneSnapshot: true
            })
          );
        }
        if (String(liveObj.text ?? '') !== String(targetObj.text ?? '')) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'UPDATE_TEXT',
              objectId: id,
              patch: { text: targetObj.text ?? '' },
              skipMilestoneSnapshot: true
            })
          );
        }
        if (String(liveObj.color_hex ?? '') !== String(targetObj.color_hex ?? '')) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'CHANGE_COLOR',
              objectId: id,
              patch: { color_hex: targetObj.color_hex },
              skipMilestoneSnapshot: true
            })
          );
        }
        if (Number(liveObj.z_index ?? 1) !== Number(targetObj.z_index ?? 1)) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'REORDER',
              objectId: id,
              patch: { z_index: Number(targetObj.z_index ?? 1) },
              skipMilestoneSnapshot: true
            })
          );
        }
        if (
          (liveObj.source_object_id ?? null) !== (targetObj.source_object_id ?? null) ||
          (liveObj.target_object_id ?? null) !== (targetObj.target_object_id ?? null)
        ) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'UPDATE_PROPERTY',
              objectId: id,
              patch: {
                property: 'connection',
                value: {
                  source_object_id: targetObj.source_object_id ?? null,
                  target_object_id: targetObj.target_object_id ?? null
                }
              },
              skipMilestoneSnapshot: true
            })
          );
        }
        if (String(liveObj.metadata_json ?? '{}') !== String(targetObj.metadata_json ?? '{}')) {
          appliedMutations.push(
            this.yjsManager.applyCanvasOperation(workspaceId, {
              userId,
              operation: 'UPDATE_PROPERTY',
              objectId: id,
              patch: {
                property: 'metadata_json',
                value: targetObj.metadata_json ?? '{}'
              },
              skipMilestoneSnapshot: true
            })
          );
        }
      }
    }

    const forwardVersion = this.yjsManager.createBoardVersionSnapshot(
      workspaceId,
      userId,
      null,
      targetVersionId || `SEQ-${targetState.sequence_no}`
    );

    this.yjsManager.saveCheckpoint(workspaceId, 'TIME_TRAVEL_RESTORE', userId);

    return {
      restored: true,
      history_preserved: true,
      source_version_id: targetVersionId,
      source_sequence_no: targetState.sequence_no,
      new_forward_version: forwardVersion,
      mutations_applied: appliedMutations.length
    };
  }
}
