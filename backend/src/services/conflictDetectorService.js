import { newId } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';

function normalizeProperty(prop, operation) {
  if (operation === 'DELETE' || prop === 'is_deleted') return 'is_deleted';
  if (operation === 'MOVE' || prop === 'position') return 'position';
  if (operation === 'UPDATE_TEXT' || prop === 'text') return 'text';
  if (operation === 'CHANGE_COLOR' || prop === 'color_hex') return 'color_hex';
  if (operation === 'RESIZE' || prop === 'dimensions' || prop === 'size') return 'dimensions';
  if (operation === 'REORDER' || prop === 'z_index') return 'z_index';
  return prop || 'unknown';
}

function parseParents(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Semantic Conflict Detector + Inspector.
 * Distinguishes genuine same-property / delete-vs-edit concurrent conflicts
 * from independent property auto-merges and causally ordered sequential edits.
 */
export class ConflictDetectorService {
  constructor(db, yjsManager = null) {
    this.db = db;
    this.yjsManager = yjsManager;
    this.listeners = new Set();
  }

  setYjsManager(yjsManager) {
    this.yjsManager = yjsManager;
  }

  onConflict(fn) {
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

  /**
   * Checks whether eventA is a causal ancestor of eventB via `causal_parent_event_ids`.
   */
  isCausalAncestor(workspaceId, ancestorEventId, targetEvent) {
    const visited = new Set();
    const queue = [...parseParents(targetEvent.causal_parent_event_ids)];

    // Walk up to 25 hops in the workspace event DAG
    let hops = 0;
    while (queue.length > 0 && hops < 25) {
      const parentId = queue.shift();
      if (parentId === ancestorEventId) return true;
      if (visited.has(parentId)) continue;
      visited.add(parentId);
      hops++;

      const row = this.db
        .prepare('SELECT causal_parent_event_ids FROM canvas_events WHERE workspace_id = ? AND event_id = ?')
        .get(workspaceId, parentId);
      if (row) {
        for (const grandParent of parseParents(row.causal_parent_event_ids)) {
          if (!visited.has(grandParent)) queue.push(grandParent);
        }
      }
    }
    return false;
  }

  /**
   * Pure semantic classification of two events (eventA, eventB) on the same object.
   */
  classifyPair(eventA, eventB, isCausallyOrdered = false) {
    const propA = normalizeProperty(eventA.property_changed, eventA.operation);
    const propB = normalizeProperty(eventB.property_changed, eventB.operation);

    if (eventA.user_id === eventB.user_id) {
      return {
        conflictDetected: false,
        detectorResult: 'NO_CONCURRENT_CONFLICT',
        category: 'same_user_edit',
        suggestedResolution: 'APPLY_CAUSAL_ORDER',
        explanation: 'Both operations were performed by the same user.'
      };
    }

    if (isCausallyOrdered) {
      return {
        conflictDetected: false,
        detectorResult: 'NO_CONCURRENT_CONFLICT',
        category: 'sequential_same_property',
        suggestedResolution: 'APPLY_CAUSAL_ORDER',
        explanation: 'Edit B causally depends on Edit A; sequential causal order applies cleanly.'
      };
    }

    // Delete vs Edit concurrent conflict
    const aDeleted = propA === 'is_deleted' && (eventA.operation === 'DELETE' || String(eventA.new_value) === 'true');
    const bDeleted = propB === 'is_deleted' && (eventB.operation === 'DELETE' || String(eventB.new_value) === 'true');
    if ((aDeleted && !bDeleted) || (bDeleted && !aDeleted)) {
      return {
        conflictDetected: true,
        detectorResult: 'REVIEW_REQUIRED',
        category: 'delete_vs_edit',
        suggestedResolution: 'CONFIRM_DELETE_OR_RESTORE',
        explanation: 'One user deleted the object concurrently while another user edited its properties.'
      };
    }

    // Independent properties on the same object -> CRDT auto-merges cleanly!
    if (propA !== propB) {
      let category = 'independent_property_edit';
      if ((propA === 'text' && propB === 'color_hex') || (propA === 'color_hex' && propB === 'text')) {
        category = 'independent_text_vs_color';
      } else if ((propA === 'x' && propB === 'y') || (propA === 'y' && propB === 'x')) {
        category = 'independent_x_vs_y';
      }
      return {
        conflictDetected: false,
        detectorResult: 'AUTO_MERGE',
        category,
        suggestedResolution: 'MERGE_INDEPENDENT_PROPERTIES',
        explanation: `Concurrent edits targeted independent properties (${propA} vs ${propB}); Yjs auto-merged both.`
      };
    }

    // Same property concurrently modified by 2 different users -> Semantic conflict!
    const categoryMap = {
      position: { category: 'same_position_move', resolution: 'USER_SELECTS_POSITION' },
      text: { category: 'same_text_property', resolution: 'SHOW_BOTH_TEXT_VERSIONS' },
      color_hex: { category: 'same_color_property', resolution: 'USER_SELECTS_COLOR' },
      dimensions: { category: 'same_size_property', resolution: 'SHOW_DIMENSION_ALTERNATIVES' },
      is_deleted: { category: 'delete_vs_edit', resolution: 'CONFIRM_DELETE_OR_RESTORE' }
    };
    const matched = categoryMap[propA] || { category: `same_${propA}_property`, resolution: 'USER_SELECTS_VALUE' };

    return {
      conflictDetected: true,
      detectorResult: 'REVIEW_REQUIRED',
      category: matched.category,
      suggestedResolution: matched.resolution,
      explanation: `Same object (${eventA.object_id}) and same property (${propA}) changed concurrently by ${eventA.user_id} and ${eventB.user_id}.`
    };
  }

  /**
   * Inspects a newly applied live/offline canvas event against recent edits
   * on the same object to detect semantic conflicts or independent auto-merges.
   */
  inspectEvent(eventB) {
    if (!eventB || eventB.operation === 'CREATE_OBJECT' || eventB.operation === 'DUPLICATE') {
      return { conflictDetected: false, detectorResult: 'NO_CONCURRENT_CONFLICT' };
    }

    const recentPeers = this.db.prepare(`
      SELECT * FROM canvas_events
      WHERE workspace_id = ?
        AND object_id = ?
        AND user_id != ?
        AND event_id != ?
        AND operation NOT IN ('CREATE_OBJECT', 'DUPLICATE', 'PERSONAL_UNDO', 'PERSONAL_REDO')
      ORDER BY sequence_no DESC
      LIMIT 10
    `).all(eventB.workspace_id, eventB.object_id, eventB.user_id, eventB.event_id);

    if (recentPeers.length === 0) {
      return { conflictDetected: false, detectorResult: 'NO_CONCURRENT_CONFLICT' };
    }

    const bParents = parseParents(eventB.causal_parent_event_ids);

    for (const eventA of recentPeers) {
      // Causality is strictly determined from explicit causal parent links or observed known_sequence_no,
      // NEVER inferred from server arrival order.
      // `crdt_concurrent` is derived from Yjs item origins (the author had not integrated the peer's write),
      // so it overrides any "ordered" inference.
      const hasExplicitCausalLink =
        bParents.includes(eventA.event_id) ||
        this.isCausalAncestor(eventB.workspace_id, eventA.event_id, eventB);
      // SyncSpace's activity log is a vector-clock snapshot. If an event was
      // imported after its causal successor, the successor's vector can still
      // prove the ordering in the opposite direction.
      const readSyncSpaceVector = (raw) => {
        try { return JSON.parse(raw || '{}').syncspace || null; } catch { return null; }
      };
      const metaA = readSyncSpaceVector(eventA.payload_json);
      const metaB = readSyncSpaceVector(eventB.payload_json);
      const eventASeesB = Boolean(metaA && metaB && Number((metaA.seen || {})[metaB.client] || 0) >= Number(metaB.n || 0));
      const eventBSeesA = Boolean(metaA && metaB && Number((metaB.seen || {})[metaA.client] || 0) >= Number(metaA.n || 0));
      const observedBySequence =
        !eventB.is_offline &&
        !eventA.is_offline &&
        eventB.known_sequence_no !== null &&
        eventB.known_sequence_no !== undefined &&
        Number(eventB.known_sequence_no) >= Number(eventA.sequence_no);
      // Explicit/vector-clock causality remains valid offline. Sequence-number
      // inference is weaker and is accepted only for online events.
      const causallyOrdered = !eventB.crdt_concurrent && (hasExplicitCausalLink || eventASeesB || eventBSeesA || observedBySequence);

      const isConcurrent = !causallyOrdered;
      const classification = this.classifyPair(eventA, eventB, !isConcurrent);

      if (classification.conflictDetected || classification.detectorResult === 'AUTO_MERGE') {
        // Avoid duplicate conflict records for the same pair
        const existing = this.db
          .prepare('SELECT conflict_id FROM conflicts WHERE (event_a_id = ? AND event_b_id = ?) OR (event_a_id = ? AND event_b_id = ?)')
          .get(eventA.event_id, eventB.event_id, eventB.event_id, eventA.event_id);

        if (existing) continue;

        const conflictId = newId('CF');
        const status = classification.conflictDetected ? 'OPEN' : 'AUTO_RESOLVED';
        const detectedAt = nowIso();

        this.db.prepare(`
          INSERT INTO conflicts (
            conflict_id, workspace_id, object_id, object_type, conflict_category, detector_result,
            status, user_a_id, user_b_id, property_a, property_b, event_a_id, event_b_id,
            old_value, value_a, value_b, user_a_offline, user_b_offline, explanation,
            suggested_resolution, detected_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          conflictId,
          eventB.workspace_id,
          eventB.object_id,
          eventB.object_type || eventA.object_type || 'sticky_note',
          classification.category,
          classification.detectorResult,
          status,
          eventA.user_id,
          eventB.user_id,
          normalizeProperty(eventA.property_changed, eventA.operation),
          normalizeProperty(eventB.property_changed, eventB.operation),
          eventA.event_id,
          eventB.event_id,
          eventA.previous_value,
          eventA.new_value,
          eventB.new_value,
          eventA.is_offline ? 1 : 0,
          eventB.is_offline ? 1 : 0,
          classification.explanation,
          classification.suggestedResolution,
          detectedAt
        );

        const record = this.getConflict(conflictId);
        this.emit({
          type: classification.conflictDetected ? 'conflict:detected' : 'conflict:auto_merged',
          workspaceId: eventB.workspace_id,
          conflict: record
        });

        if (classification.conflictDetected) {
          return { ...classification, conflict: record };
        }
      }
    }

    return { conflictDetected: false, detectorResult: 'NO_CONCURRENT_CONFLICT' };
  }

  listConflicts(workspaceId, { status = null, detectorResult = null } = {}) {
    let sql = 'SELECT * FROM conflicts WHERE workspace_id = ?';
    const params = [workspaceId];
    if (status) {
      sql += ' AND status = ?';
      params.push(status);
    }
    if (detectorResult) {
      sql += ' AND detector_result = ?';
      params.push(detectorResult);
    }
    sql += ' ORDER BY detected_at_utc DESC, conflict_id ASC';
    return this.db.prepare(sql).all(...params);
  }

  getConflict(conflictId) {
    const c = this.db.prepare('SELECT * FROM conflicts WHERE conflict_id = ?').get(conflictId);
    if (!c) return null;
    const userA = this.db.prepare('SELECT user_id, display_name, color_hex FROM users WHERE user_id = ?').get(c.user_a_id);
    const userB = this.db.prepare('SELECT user_id, display_name, color_hex FROM users WHERE user_id = ?').get(c.user_b_id);
    const currentObject = this.db
      .prepare('SELECT * FROM canvas_objects WHERE workspace_id = ? AND object_id = ?')
      .get(c.workspace_id, c.object_id);

    return {
      ...c,
      user_a: userA || { user_id: c.user_a_id, display_name: c.user_a_id },
      user_b: userB || { user_id: c.user_b_id, display_name: c.user_b_id },
      current_object: currentObject || null,
      resolution_options: this._buildResolutionOptions(c)
    };
  }

  _buildResolutionOptions(c) {
    const opts = [
      { strategy: 'KEEP_A', label: `Keep ${c.user_a_id}'s edit`, preview_value: c.value_a },
      { strategy: 'KEEP_B', label: `Keep ${c.user_b_id}'s edit`, preview_value: c.value_b }
    ];
    if (c.property_a === 'text' && c.property_b === 'text') {
      opts.push({
        strategy: 'MERGE_BOTH',
        label: 'Combine both text versions',
        preview_value: `${c.value_a || ''} | ${c.value_b || ''}`
      });
    }
    if (c.conflict_category === 'delete_vs_edit') {
      opts.push({ strategy: 'RESTORE_OBJECT', label: 'Restore object and keep edits' });
      opts.push({ strategy: 'CONFIRM_DELETE', label: 'Confirm deletion' });
    }
    opts.push({ strategy: 'CUSTOM_VALUE', label: 'Apply custom value' });
    return opts;
  }

  /**
   * Resolves a detected conflict via the Inspector panel and converges the Yjs CRDT doc.
   */
  resolveConflict(conflictId, { resolvedByUserId, strategy, customValue = null }) {
    const conflict = this.db.prepare('SELECT * FROM conflicts WHERE conflict_id = ?').get(conflictId);
    if (!conflict) throw new Error(`Conflict ${conflictId} not found`);

    let chosenRaw = null;
    if (strategy === 'KEEP_A') chosenRaw = conflict.value_a;
    else if (strategy === 'KEEP_B') chosenRaw = conflict.value_b;
    else if (strategy === 'MERGE_BOTH') chosenRaw = `${conflict.value_a || ''}\n---\n${conflict.value_b || ''}`;
    else if (strategy === 'CUSTOM_VALUE') chosenRaw = typeof customValue === 'string' ? customValue : JSON.stringify(customValue);
    else if (strategy === 'RESTORE_OBJECT') chosenRaw = 'false';
    else if (strategy === 'CONFIRM_DELETE') chosenRaw = 'true';
    else throw new Error(`Unsupported resolution strategy: ${strategy}`);

    // Apply winning state into Yjs CRDT if object exists in workspace
    let appliedOp = null;
    if (this.yjsManager) {
      const objExists = this.yjsManager.getObjectsMap(conflict.workspace_id).has(conflict.object_id);
      if (objExists) {
        if (strategy === 'RESTORE_OBJECT') {
          appliedOp = this.yjsManager.applyCanvasOperation(conflict.workspace_id, {
            userId: resolvedByUserId || conflict.user_a_id,
            operation: 'RESTORE',
            objectId: conflict.object_id
          });
        } else if (strategy === 'CONFIRM_DELETE') {
          appliedOp = this.yjsManager.applyCanvasOperation(conflict.workspace_id, {
            userId: resolvedByUserId || conflict.user_a_id,
            operation: 'DELETE',
            objectId: conflict.object_id
          });
        } else {
          const targetProp = conflict.property_a === 'is_deleted' ? conflict.property_b : conflict.property_a;
          let parsedVal = chosenRaw;
          try {
            if (chosenRaw && (chosenRaw.startsWith('{') || chosenRaw.startsWith('['))) {
              parsedVal = JSON.parse(chosenRaw);
            }
          } catch {
            // Keep string
          }
          appliedOp = this.yjsManager.applyCanvasOperation(conflict.workspace_id, {
            userId: resolvedByUserId || conflict.user_a_id,
            operation: 'UPDATE_PROPERTY',
            objectId: conflict.object_id,
            patch: { property: targetProp, value: parsedVal }
          });
        }
      }
    }

    const resolvedAt = nowIso();
    this.db.prepare(`
      UPDATE conflicts
      SET status = 'RESOLVED',
          resolved_by_user_id = ?,
          resolution_strategy = ?,
          resolved_value = ?,
          resolved_at_utc = ?
      WHERE conflict_id = ?
    `).run(resolvedByUserId || 'INSPECTOR', strategy, chosenRaw, resolvedAt, conflictId);

    const updated = this.getConflict(conflictId);
    this.emit({
      type: 'conflict:resolved',
      workspaceId: conflict.workspace_id,
      conflict: updated,
      appliedOperation: appliedOp
    });

    return { conflict: updated, appliedOperation: appliedOp };
  }
}
