import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Y = require('yjs');
import { DATASET_DIR } from '../config.js';
import { sha256 } from '../utils/ids.js';

function readCsv(filename) {
  const filePath = path.join(DATASET_DIR, filename);
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  return parse(raw, {
    columns: true,
    skip_empty_lines: true,
    relax_quotes: true,
    bom: true
  });
}

function hydrateYjsFromObjects(objects) {
  const doc = new Y.Doc();
  const yObjects = doc.getMap('objects');
  doc.transact(() => {
    for (const obj of objects) {
      const yObj = new Y.Map();
      yObj.set('object_id', obj.object_id);
      yObj.set('workspace_id', obj.workspace_id);
      yObj.set('object_type', obj.object_type);
      yObj.set('x', Number(obj.x ?? 0));
      yObj.set('y', Number(obj.y ?? 0));
      yObj.set('width', Number(obj.width ?? 180));
      yObj.set('height', Number(obj.height ?? 110));
      yObj.set('text', obj.text ?? '');
      yObj.set('color_hex', obj.color_hex ?? '#FDE68A');
      yObj.set('z_index', Number(obj.z_index ?? 1));
      yObj.set('is_deleted', Boolean(obj.is_deleted === true || obj.is_deleted === 'True' || obj.is_deleted === '1' || obj.is_deleted === 1));
      yObj.set('source_object_id', obj.source_object_id ?? null);
      yObj.set('target_object_id', obj.target_object_id ?? null);
      yObj.set('metadata_json', obj.metadata_json ?? '{}');
      yObj.set('created_by_user_id', obj.created_by_user_id ?? 'SYSTEM');
      yObj.set('last_edited_by_user_id', obj.last_edited_by_user_id ?? 'SYSTEM');
      yObj.set('created_at_utc', obj.created_at_utc ?? new Date().toISOString());
      yObj.set('updated_at_utc', obj.updated_at_utc ?? new Date().toISOString());
      yObjects.set(obj.object_id, yObj);
    }
  }, 'SEEDER');
  return {
    stateBlob: Buffer.from(Y.encodeStateAsUpdate(doc)),
    stateVector: Buffer.from(Y.encodeStateVector(doc))
  };
}

function clearAllSeedTables(db) {
  // Delete in child-to-parent order to satisfy PRAGMA foreign_keys = ON
  const tables = [
    'sync_update_receipts',
    'sync_recovery_attempts',
    'sync_recovery_sessions',
    'performance_optimizer_decisions',
    'sync_scheduler_batches',
    'board_history_events',
    'board_versions',
    'conflicts',
    'performance_telemetry',
    'network_scenario_samples',
    'network_scenario_catalog',
    'persistence_events',
    'undo_redo_events',
    'connection_state_events',
    'sync_events',
    'offline_queue_events',
    'replica_update_log',
    'canvas_events',
    'canvas_objects',
    'yjs_documents',
    'workspace_invites',
    'workspace_members',
    'workspaces',
    'users'
  ];
  for (const t of tables) {
    db.exec(`DELETE FROM ${t};`);
  }
  // Reset autoincrement counters cleanly if present
  const seqTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get();
  if (seqTable) {
    db.exec('DELETE FROM sqlite_sequence;');
  }
}

/**
 * Seeds the SQLite database from `02_synthetic_project_data` CSVs.
 * By default loads the complete 23,136-event dataset so canvas_events,
 * board_history_events, board_versions, canvas_objects, and current_sequence_no
 * are 100% consistent.
 */
export function seedDatabaseFromDataset(db, options = {}) {
  const existing = db.prepare('SELECT COUNT(*) AS cnt FROM workspaces').get();
  if (existing.cnt > 0 && !options.force) {
    return { seeded: false, reason: 'already_populated' };
  }

  const maxTraceEvents = options.maxTraceEvents ?? null;

  const users = readCsv('users.csv');
  const workspaces = readCsv('workspaces.csv');
  const members = readCsv('workspace_members.csv');
  const invites = readCsv('workspace_invites.csv');
  const finalObjects = readCsv('canvas_objects_final_state.csv');
  const allCanvasEvents = readCsv('canvas_events.csv');
  const canvasEvents = maxTraceEvents ? allCanvasEvents.slice(0, maxTraceEvents) : allCanvasEvents;
  const allBoardVersions = readCsv('board_versions.csv');
  const allHistoryEvents = readCsv('board_history_events.csv');
  const historyEvents = maxTraceEvents ? allHistoryEvents.slice(0, maxTraceEvents) : allHistoryEvents;
  const netCatalog = readCsv('network_scenario_catalog.csv');
  const netSamples = readCsv('network_scenario_samples.csv');
  const conflictScenarios = readCsv('conflict_scenarios.csv');
  const conflictEvents = readCsv('conflict_scenario_events.csv');
  const perfFixtures = readCsv('performance_benchmark_fixtures.csv').slice(0, 50);

  // Determine consistent max sequence per workspace from loaded events
  const maxSeqByWs = new Map();
  for (const ev of canvasEvents) {
    const seq = Number(ev.sequence_no || 0);
    const prev = maxSeqByWs.get(ev.workspace_id) || 0;
    if (seq > prev) maxSeqByWs.set(ev.workspace_id, seq);
  }

  // Keep board_versions consistent with loaded sequence range when bounded
  const boardVersions = maxTraceEvents
    ? allBoardVersions.filter((v) => Number(v.sequence_no) <= (maxSeqByWs.get(v.workspace_id) ?? 0))
    : allBoardVersions;

  // Build connector source/target lookup from CONNECT events so canvas_objects has full connector references
  const connectorRefs = new Map();
  for (const ev of canvasEvents) {
    if (ev.operation === 'CONNECT' && ev.new_value) {
      try {
        const conn = JSON.parse(ev.new_value);
        connectorRefs.set(ev.object_id, {
          source_object_id: conn.source_object_id ?? null,
          target_object_id: conn.target_object_id ?? null
        });
      } catch {
        // ignore malformed
      }
    }
  }

  // If maxTraceEvents truncated WS_TRACE_001, reconstruct consistent objects from canvasEvents instead of final_state
  const createdObjectIds = new Set(canvasEvents.map((e) => e.object_id));

  const conflictEventsByCase = new Map();
  for (const ev of conflictEvents) {
    if (!conflictEventsByCase.has(ev.conflict_case_id)) {
      conflictEventsByCase.set(ev.conflict_case_id, []);
    }
    conflictEventsByCase.get(ev.conflict_case_id).push(ev);
  }

  db.exec('BEGIN');
  try {
    if (options.force) {
      clearAllSeedTables(db);
    }

    const insUser = db.prepare(`
      INSERT OR REPLACE INTO users (user_id, display_name, role, color_hex, avatar_url, user_group)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    // Ensure SYSTEM actor exists for foreign-key integrity
    insUser.run('SYSTEM', 'System', 'system', '#64748B', '', 'system');
    for (const u of users) {
      insUser.run(
        u.user_id,
        u.display_name,
        u.role || 'editor',
        u.color_hex || '#2563EB',
        `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(u.display_name)}`,
        u.user_group || 'seed'
      );
    }

    const insWs = db.prepare(`
      INSERT OR REPLACE INTO workspaces (workspace_id, workspace_name, purpose, workspace_type, created_at_utc, data_origin, current_sequence_no)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const w of workspaces) {
      insWs.run(
        w.workspace_id,
        w.workspace_name,
        w.purpose || '',
        w.workspace_type || 'collaborative_canvas',
        w.created_at_utc,
        w.data_origin || 'dataset',
        maxSeqByWs.get(w.workspace_id) || 0
      );
    }

    const insMember = db.prepare(`
      INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, member_role, joined_at_utc, member_status)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const m of members) {
      insMember.run(m.workspace_id, m.user_id, m.member_role || 'editor', m.joined_at_utc, m.member_status || 'active');
    }

    const insInvite = db.prepare(`
      INSERT OR REPLACE INTO workspace_invites (invite_id, workspace_id, invited_by_user_id, invitee_alias, invite_token, created_at_utc, invite_status, accepted_at_utc, data_origin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const inv of invites) {
      insInvite.run(
        inv.invite_id,
        inv.workspace_id,
        inv.invited_by_user_id,
        inv.invitee_alias,
        inv.invite_token,
        inv.created_at_utc,
        inv.invite_status || 'pending',
        inv.accepted_at_utc || null,
        inv.data_origin || 'dataset'
      );
    }

    const insObj = db.prepare(`
      INSERT OR REPLACE INTO canvas_objects (
        object_id, workspace_id, object_type, x, y, width, height, text, color_hex, z_index,
        is_deleted, source_object_id, target_object_id, metadata_json, created_by_user_id, last_edited_by_user_id,
        created_at_utc, updated_at_utc, source_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const objectsByWs = new Map();
    for (const o of finalObjects) {
      if (maxTraceEvents && o.workspace_id === 'WS_TRACE_001' && !createdObjectIds.has(o.object_id)) {
        continue;
      }
      const isDel = o.is_deleted === 'True' || o.is_deleted === 'true' || o.is_deleted === '1' ? 1 : 0;
      const refs = connectorRefs.get(o.object_id) || {};
      const hydrated = {
        ...o,
        source_object_id: refs.source_object_id ?? null,
        target_object_id: refs.target_object_id ?? null,
        metadata_json: '{}',
        is_deleted: Boolean(isDel)
      };

      insObj.run(
        o.object_id,
        o.workspace_id,
        o.object_type,
        Number(o.x || 0),
        Number(o.y || 0),
        Number(o.width || 180),
        Number(o.height || 110),
        o.text || '',
        o.color_hex || '#FDE68A',
        Number(o.z_index || 1),
        isDel,
        hydrated.source_object_id,
        hydrated.target_object_id,
        '{}',
        o.created_by_user_id,
        o.last_edited_by_user_id,
        o.created_at_utc,
        o.updated_at_utc,
        o.source_origin || 'synthetic_canvas_object'
      );
      if (!objectsByWs.has(o.workspace_id)) objectsByWs.set(o.workspace_id, []);
      objectsByWs.get(o.workspace_id).push(hydrated);
    }

    // Starter objects for WS_CONFLICT_001 and WS_NETWORK_001
    const demoObjects = [
      {
        object_id: 'CF-OBJ-001',
        workspace_id: 'WS_CONFLICT_001',
        object_type: 'sticky_note',
        x: 300,
        y: 220,
        width: 200,
        height: 120,
        text: 'Concurrent Edit Target Note',
        color_hex: '#FDE68A',
        z_index: 1,
        is_deleted: 0,
        created_by_user_id: 'USR_CONFLICT_A',
        last_edited_by_user_id: 'USR_CONFLICT_A',
        created_at_utc: '2026-12-02T09:00:00.000Z',
        updated_at_utc: '2026-12-02T09:00:00.000Z'
      },
      {
        object_id: 'NET-OBJ-001',
        workspace_id: 'WS_NETWORK_001',
        object_type: 'sticky_note',
        x: 160,
        y: 140,
        width: 200,
        height: 120,
        text: 'Network Resilience Sandbox Card',
        color_hex: '#BFDBFE',
        z_index: 1,
        is_deleted: 0,
        created_by_user_id: 'USR_NET_A',
        last_edited_by_user_id: 'USR_NET_A',
        created_at_utc: '2026-12-02T10:00:00.000Z',
        updated_at_utc: '2026-12-02T10:00:00.000Z'
      }
    ];
    for (const d of demoObjects) {
      insObj.run(
        d.object_id, d.workspace_id, d.object_type, d.x, d.y, d.width, d.height,
        d.text, d.color_hex, d.z_index, d.is_deleted, null, null, '{}',
        d.created_by_user_id, d.last_edited_by_user_id, d.created_at_utc, d.updated_at_utc, 'demo_starter'
      );
      if (!objectsByWs.has(d.workspace_id)) objectsByWs.set(d.workspace_id, []);
      objectsByWs.get(d.workspace_id).push(d);
    }

    const insYjs = db.prepare(`
      INSERT OR REPLACE INTO yjs_documents (workspace_id, state_blob, state_vector, updated_at_utc, version_counter)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const w of workspaces) {
      const objs = objectsByWs.get(w.workspace_id) || [];
      const { stateBlob, stateVector } = hydrateYjsFromObjects(objs);
      insYjs.run(w.workspace_id, stateBlob, stateVector, new Date().toISOString(), maxSeqByWs.get(w.workspace_id) || 0);
    }

    const insEvent = db.prepare(`
      INSERT OR REPLACE INTO canvas_events (
        event_id, workspace_id, session_id, sequence_no, event_timestamp_utc, user_id,
        object_id, object_type, operation, property_changed, previous_value, new_value,
        connection_state_at_event, is_offline, queued_for_sync, causal_parent_event_ids,
        known_sequence_no, payload_json, operation_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const ev of canvasEvents) {
      insEvent.run(
        ev.event_id,
        ev.workspace_id,
        ev.session_id,
        Number(ev.sequence_no),
        ev.event_timestamp_utc,
        ev.user_id,
        ev.object_id,
        ev.object_type,
        ev.operation,
        ev.property_changed,
        ev.previous_value || null,
        ev.new_value || null,
        ev.connection_state_at_event || 'ONLINE',
        Number(ev.is_offline || 0),
        Number(ev.queued_for_sync || 0),
        ev.causal_parent_event_ids || '[]',
        null,
        ev.created_object_payload_json || null,
        ev.operation_origin || 'synthetic_visual_operation'
      );
    }

    const insVer = db.prepare(`
      INSERT OR REPLACE INTO board_versions (
        version_id, workspace_id, sequence_no, created_at_utc, created_by_user_id,
        active_object_count, total_object_count, snapshot_sha256, snapshot_json, snapshot_origin, restored_from_version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const v of boardVersions) {
      insVer.run(
        v.version_id,
        v.workspace_id,
        Number(v.sequence_no),
        v.created_at_utc,
        v.created_by_user_id,
        Number(v.active_object_count),
        Number(v.total_object_count),
        v.snapshot_sha256 || sha256(v.snapshot_json || ''),
        v.snapshot_json,
        v.snapshot_origin || 'dataset',
        null
      );
    }

    const insHist = db.prepare(`
      INSERT OR REPLACE INTO board_history_events (
        history_event_id, workspace_id, canvas_event_id, sequence_no, event_timestamp_utc,
        user_id, user_color_hex, display_action, object_id, snapshot_anchor_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const h of historyEvents) {
      insHist.run(
        h.history_event_id,
        h.workspace_id,
        h.canvas_event_id,
        Number(h.sequence_no),
        h.event_timestamp_utc,
        h.user_id,
        h.user_color_hex || '#2563EB',
        h.display_action,
        h.object_id,
        h.snapshot_anchor_version || null
      );
    }

    const insNetCat = db.prepare(`
      INSERT OR REPLACE INTO network_scenario_catalog (
        network_scenario_id, scenario_name, description, source_dataset, record_origin,
        available_points, synthetic_fault_overlay, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const nc of netCatalog) {
      insNetCat.run(
        nc.network_scenario_id,
        nc.scenario_name,
        nc.description,
        nc.source_dataset,
        nc.record_origin,
        Number(nc.available_points || 0),
        Number(nc.synthetic_fault_overlay || 0),
        nc.notes || ''
      );
    }

    const insNetSample = db.prepare(`
      INSERT OR REPLACE INTO network_scenario_samples (
        network_scenario_id, point_index, elapsed_seconds, source_record_id,
        rtt_avg_ms, jitter_ms, packet_loss_pct, download_mbps, upload_mbps,
        throughput_mbps, app_connection_state, simulated_disconnect, sample_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const ns of netSamples) {
      insNetSample.run(
        ns.network_scenario_id,
        Number(ns.point_index || 0),
        ns.elapsed_seconds !== '' ? Number(ns.elapsed_seconds) : null,
        ns.source_record_id || null,
        ns.rtt_avg_ms !== '' ? Number(ns.rtt_avg_ms) : null,
        ns.jitter_ms !== '' ? Number(ns.jitter_ms) : null,
        ns.packet_loss_pct !== '' ? Number(ns.packet_loss_pct) : null,
        ns.download_mbps !== '' ? Number(ns.download_mbps) : null,
        ns.upload_mbps !== '' ? Number(ns.upload_mbps) : null,
        ns.throughput_mbps !== '' ? Number(ns.throughput_mbps) : null,
        ns.app_connection_state || 'ONLINE',
        Number(ns.simulated_disconnect || 0),
        ns.sample_origin || 'dataset'
      );
    }

    const insConflict = db.prepare(`
      INSERT OR REPLACE INTO conflicts (
        conflict_id, workspace_id, object_id, object_type, conflict_category, detector_result,
        status, user_a_id, user_b_id, property_a, property_b, event_a_id, event_b_id,
        old_value, value_a, value_b, user_a_offline, user_b_offline, explanation, suggested_resolution, detected_at_utc
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const cs of conflictScenarios) {
      const evs = conflictEventsByCase.get(cs.conflict_case_id) || [];
      const evA = evs.find((e) => e.actor_side === 'A') || evs[0] || {};
      const evB = evs.find((e) => e.actor_side === 'B') || evs[1] || {};
      const isConflict = cs.expected_conflict === '1';
      insConflict.run(
        cs.conflict_case_id,
        cs.workspace_id,
        cs.object_id,
        evA.object_type || 'sticky_note',
        cs.scenario_type,
        cs.expected_detector_result,
        isConflict ? 'OPEN' : 'AUTO_RESOLVED',
        cs.user_a_id,
        cs.user_b_id,
        cs.property_a,
        cs.property_b,
        evA.event_id || `${cs.conflict_case_id}-A`,
        evB.event_id || `${cs.conflict_case_id}-B`,
        evA.old_value || null,
        evA.new_value || null,
        evB.new_value || null,
        Number(evA.is_offline || 0),
        Number(evB.is_offline || 0),
        cs.expected_explanation,
        cs.expected_resolution,
        evB.event_timestamp_utc || '2026-12-02T09:00:00.000Z'
      );
    }

    // Seed synthetic benchmark fixtures separately from live browser telemetry
    const insPerf = db.prepare(`
      INSERT INTO performance_telemetry (
        workspace_id, recorded_at_utc, object_count, visible_object_count, concurrent_users,
        pending_remote_updates, estimated_draw_calls, frame_time_ms, fps, target_60fps_met, source_origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of perfFixtures) {
      insPerf.run(
        'WS_TRACE_001',
        '2026-12-01T09:00:00.000Z',
        Number(p.object_count || 0),
        Number(p.visible_objects_after_viewport_culling || 0),
        Number(p.concurrent_users || 1),
        Number(p.pending_remote_updates || 0),
        Number(p.estimated_draw_calls || 1),
        Number(p.frame_time_ms || 8),
        Number(p.fps_estimate || 60),
        Number(p.target_60fps_met || 1),
        'synthetic_benchmark_fixture'
      );
    }

    db.exec('COMMIT');
    return {
      seeded: true,
      workspaces: workspaces.length,
      users: users.length + 1,
      objects: (objectsByWs.get('WS_TRACE_001')?.length || 0) + demoObjects.length,
      events: canvasEvents.length,
      historyEvents: historyEvents.length,
      versions: boardVersions.length,
      conflicts: conflictScenarios.length,
      networkScenarios: netCatalog.length,
      networkSamples: netSamples.length
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
