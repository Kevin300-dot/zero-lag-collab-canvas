import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_PATH } from '../config.js';

/**
 * Opens (or initializes) the SQLite database with strict foreign-key enforcement
 * and the complete schema for workspaces, users, Yjs binary state, canvas objects,
 * events, presence, offline queue, conflicts, board versions, history, and simulator profiles.
 */
export function createDatabase(dbPath = DB_PATH) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'editor',
      color_hex TEXT NOT NULL,
      avatar_url TEXT,
      user_group TEXT DEFAULT 'custom'
    );

    CREATE TABLE IF NOT EXISTS workspaces (
      workspace_id TEXT PRIMARY KEY,
      workspace_name TEXT NOT NULL,
      purpose TEXT DEFAULT '',
      workspace_type TEXT DEFAULT 'collaborative_canvas',
      created_at_utc TEXT NOT NULL,
      data_origin TEXT DEFAULT 'live_app',
      current_sequence_no INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS workspace_members (
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      member_role TEXT NOT NULL DEFAULT 'editor',
      joined_at_utc TEXT NOT NULL,
      member_status TEXT NOT NULL DEFAULT 'active',
      PRIMARY KEY (workspace_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS workspace_invites (
      invite_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      invited_by_user_id TEXT NOT NULL REFERENCES users(user_id),
      invitee_alias TEXT,
      invite_token TEXT NOT NULL UNIQUE,
      created_at_utc TEXT NOT NULL,
      invite_status TEXT NOT NULL DEFAULT 'pending',
      accepted_at_utc TEXT,
      data_origin TEXT DEFAULT 'live_app'
    );

    CREATE TABLE IF NOT EXISTS yjs_documents (
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      state_blob BLOB NOT NULL,
      state_vector BLOB NOT NULL,
      updated_at_utc TEXT NOT NULL,
      version_counter INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS canvas_objects (
      object_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      object_type TEXT NOT NULL,
      x REAL NOT NULL DEFAULT 0,
      y REAL NOT NULL DEFAULT 0,
      width REAL NOT NULL DEFAULT 180,
      height REAL NOT NULL DEFAULT 110,
      text TEXT NOT NULL DEFAULT '',
      color_hex TEXT NOT NULL DEFAULT '#FDE68A',
      z_index INTEGER NOT NULL DEFAULT 1,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      source_object_id TEXT,
      target_object_id TEXT,
      metadata_json TEXT DEFAULT '{}',
      created_by_user_id TEXT REFERENCES users(user_id),
      last_edited_by_user_id TEXT REFERENCES users(user_id),
      created_at_utc TEXT NOT NULL,
      updated_at_utc TEXT NOT NULL,
      source_origin TEXT DEFAULT 'live_app',
      PRIMARY KEY (workspace_id, object_id)
    );

    CREATE INDEX IF NOT EXISTS idx_canvas_objects_ws ON canvas_objects(workspace_id, is_deleted);

    CREATE TABLE IF NOT EXISTS canvas_events (
      event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      session_id TEXT,
      sequence_no INTEGER NOT NULL,
      event_timestamp_utc TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      object_id TEXT NOT NULL,
      object_type TEXT,
      operation TEXT NOT NULL,
      property_changed TEXT NOT NULL,
      previous_value TEXT,
      new_value TEXT,
      connection_state_at_event TEXT DEFAULT 'ONLINE',
      is_offline INTEGER NOT NULL DEFAULT 0,
      queued_for_sync INTEGER NOT NULL DEFAULT 0,
      causal_parent_event_ids TEXT DEFAULT '[]',
      known_sequence_no INTEGER,
      payload_json TEXT,
      operation_origin TEXT DEFAULT 'live_app'
    );

    CREATE INDEX IF NOT EXISTS idx_canvas_events_ws_seq ON canvas_events(workspace_id, sequence_no);
    CREATE INDEX IF NOT EXISTS idx_canvas_events_obj_prop ON canvas_events(workspace_id, object_id, property_changed);

    CREATE TABLE IF NOT EXISTS replica_update_log (
      replica_update_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      document_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      canvas_event_id TEXT REFERENCES canvas_events(event_id) ON DELETE SET NULL,
      client_sequence_no INTEGER NOT NULL,
      causal_parent_update_ids TEXT DEFAULT '[]',
      offline_generated INTEGER NOT NULL DEFAULT 0,
      transport_status TEXT NOT NULL DEFAULT 'SYNCED',
      estimated_payload_bytes INTEGER NOT NULL DEFAULT 0,
      yjs_update_b64 TEXT,
      expected_replica_converged INTEGER NOT NULL DEFAULT 1,
      update_format TEXT DEFAULT 'yjs_v1_binary',
      created_at_utc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS offline_queue_events (
      queue_event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      canvas_event_id TEXT NOT NULL,
      enqueued_at_utc TEXT NOT NULL,
      queue_order INTEGER NOT NULL,
      queue_status TEXT NOT NULL DEFAULT 'PENDING',
      reconnect_batch_id TEXT,
      queue_wait_seconds REAL DEFAULT 0,
      payload_bytes_estimate INTEGER DEFAULT 0,
      yjs_update_b64 TEXT,
      event_payload_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_offline_queue_ws_user ON offline_queue_events(workspace_id, user_id, queue_status);

    CREATE TABLE IF NOT EXISTS sync_events (
      sync_event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      canvas_event_id TEXT NOT NULL,
      event_origin_state TEXT NOT NULL,
      sync_status TEXT NOT NULL,
      network_rtt_input_ms REAL DEFAULT 0,
      jitter_input_ms REAL DEFAULT 0,
      packet_loss_input_pct REAL DEFAULT 0,
      queue_wait_seconds REAL DEFAULT 0,
      sync_latency_estimate_ms REAL DEFAULT 0,
      sent_or_flushed_at_utc TEXT NOT NULL,
      reconnect_batch_id TEXT
    );

    CREATE TABLE IF NOT EXISTS connection_state_events (
      connection_event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      session_id TEXT,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      event_timestamp_utc TEXT NOT NULL,
      new_state TEXT NOT NULL,
      reason TEXT
    );

    CREATE TABLE IF NOT EXISTS undo_redo_events (
      undo_event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      action TEXT NOT NULL,
      target_canvas_event_id TEXT,
      event_timestamp_utc TEXT NOT NULL,
      ownership_check TEXT NOT NULL,
      outcome TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS persistence_events (
      persistence_event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(user_id),
      event_timestamp_utc TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      storage_backend TEXT NOT NULL DEFAULT 'SQLite+Yjs',
      through_sequence_no INTEGER NOT NULL DEFAULT 0,
      event_count_in_checkpoint INTEGER NOT NULL DEFAULT 0,
      estimated_payload_kb REAL NOT NULL DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'SUCCESS'
    );

    CREATE TABLE IF NOT EXISTS conflicts (
      conflict_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      object_id TEXT NOT NULL,
      object_type TEXT,
      conflict_category TEXT NOT NULL,
      detector_result TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'OPEN',
      user_a_id TEXT NOT NULL REFERENCES users(user_id),
      user_b_id TEXT NOT NULL REFERENCES users(user_id),
      property_a TEXT NOT NULL,
      property_b TEXT NOT NULL,
      event_a_id TEXT NOT NULL,
      event_b_id TEXT NOT NULL,
      old_value TEXT,
      value_a TEXT,
      value_b TEXT,
      user_a_offline INTEGER NOT NULL DEFAULT 0,
      user_b_offline INTEGER NOT NULL DEFAULT 0,
      explanation TEXT,
      suggested_resolution TEXT,
      resolved_by_user_id TEXT REFERENCES users(user_id),
      resolution_strategy TEXT,
      resolved_value TEXT,
      detected_at_utc TEXT NOT NULL,
      resolved_at_utc TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_conflicts_ws ON conflicts(workspace_id, status);

    CREATE TABLE IF NOT EXISTS board_versions (
      version_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      sequence_no INTEGER NOT NULL,
      created_at_utc TEXT NOT NULL,
      created_by_user_id TEXT NOT NULL REFERENCES users(user_id),
      active_object_count INTEGER NOT NULL DEFAULT 0,
      total_object_count INTEGER NOT NULL DEFAULT 0,
      snapshot_sha256 TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      snapshot_origin TEXT DEFAULT 'live_app',
      restored_from_version_id TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_board_versions_ws_seq ON board_versions(workspace_id, sequence_no);

    CREATE TABLE IF NOT EXISTS board_history_events (
      history_event_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      canvas_event_id TEXT NOT NULL REFERENCES canvas_events(event_id) ON DELETE CASCADE,
      sequence_no INTEGER NOT NULL,
      event_timestamp_utc TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      user_color_hex TEXT NOT NULL,
      display_action TEXT NOT NULL,
      object_id TEXT NOT NULL,
      snapshot_anchor_version TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_board_history_ws_seq ON board_history_events(workspace_id, sequence_no);

    CREATE TABLE IF NOT EXISTS network_scenario_catalog (
      network_scenario_id TEXT PRIMARY KEY,
      scenario_name TEXT NOT NULL,
      description TEXT,
      source_dataset TEXT,
      record_origin TEXT,
      available_points INTEGER DEFAULT 0,
      synthetic_fault_overlay INTEGER DEFAULT 0,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS network_scenario_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      network_scenario_id TEXT NOT NULL REFERENCES network_scenario_catalog(network_scenario_id) ON DELETE CASCADE,
      point_index INTEGER NOT NULL,
      elapsed_seconds REAL,
      source_record_id TEXT,
      rtt_avg_ms REAL,
      jitter_ms REAL,
      packet_loss_pct REAL,
      download_mbps REAL,
      upload_mbps REAL,
      throughput_mbps REAL,
      app_connection_state TEXT,
      simulated_disconnect INTEGER DEFAULT 0,
      sample_origin TEXT,
      UNIQUE (network_scenario_id, point_index)
    );

    CREATE INDEX IF NOT EXISTS idx_net_samples_scen ON network_scenario_samples(network_scenario_id, point_index);

    CREATE TABLE IF NOT EXISTS performance_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      recorded_at_utc TEXT NOT NULL,
      object_count INTEGER NOT NULL,
      visible_object_count INTEGER NOT NULL,
      concurrent_users INTEGER NOT NULL,
      pending_remote_updates INTEGER NOT NULL DEFAULT 0,
      estimated_draw_calls INTEGER NOT NULL DEFAULT 0,
      frame_time_ms REAL NOT NULL,
      fps REAL NOT NULL,
      target_60fps_met INTEGER NOT NULL DEFAULT 1,
      source_origin TEXT DEFAULT 'live_browser'
    );

    -- Adaptive Sync Scheduler: audit batches without putting document updates on a delayed path.
    CREATE TABLE IF NOT EXISTS sync_scheduler_batches (
      batch_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      lane TEXT NOT NULL,
      priority TEXT NOT NULL,
      event_count INTEGER NOT NULL DEFAULT 0,
      unique_keys INTEGER NOT NULL DEFAULT 0,
      coalesce_window_ms INTEGER NOT NULL DEFAULT 0,
      queued_at_utc TEXT NOT NULL,
      flushed_at_utc TEXT NOT NULL,
      flush_reason TEXT NOT NULL DEFAULT 'timer',
      max_queue_age_ms REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_scheduler_batches_ws ON sync_scheduler_batches(workspace_id, flushed_at_utc);

    -- Network-Aware Performance Optimiser: decisions derived from real browser telemetry.
    CREATE TABLE IF NOT EXISTS performance_optimizer_decisions (
      decision_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT REFERENCES users(user_id) ON DELETE SET NULL,
      recorded_at_utc TEXT NOT NULL,
      performance_mode TEXT NOT NULL,
      reason_codes_json TEXT NOT NULL,
      observed_metrics_json TEXT NOT NULL,
      policy_json TEXT NOT NULL,
      source_origin TEXT NOT NULL DEFAULT 'live_browser'
    );
    CREATE INDEX IF NOT EXISTS idx_optimizer_decisions_ws ON performance_optimizer_decisions(workspace_id, recorded_at_utc);

    -- Intelligent Sync Recovery Engine: idempotent receipts and auditable recovery sessions.
    CREATE TABLE IF NOT EXISTS sync_recovery_sessions (
      recovery_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
      session_id TEXT,
      started_at_utc TEXT NOT NULL,
      completed_at_utc TEXT,
      status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
      reason TEXT NOT NULL DEFAULT 'RECONNECT',
      pending_before INTEGER NOT NULL DEFAULT 0,
      replayed_count INTEGER NOT NULL DEFAULT 0,
      duplicate_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      convergence_status TEXT NOT NULL DEFAULT 'NOT_VERIFIED',
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_sessions_ws ON sync_recovery_sessions(workspace_id, started_at_utc);

    CREATE TABLE IF NOT EXISTS sync_recovery_attempts (
      attempt_id TEXT PRIMARY KEY,
      recovery_id TEXT NOT NULL REFERENCES sync_recovery_sessions(recovery_id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL,
      attempted_at_utc TEXT NOT NULL,
      attempt_type TEXT NOT NULL,
      result TEXT NOT NULL,
      updates_received INTEGER NOT NULL DEFAULT 0,
      updates_applied INTEGER NOT NULL DEFAULT 0,
      duplicates_skipped INTEGER NOT NULL DEFAULT 0,
      detail_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_recovery_attempts_session ON sync_recovery_attempts(recovery_id, attempt_no);

    CREATE TABLE IF NOT EXISTS sync_update_receipts (
      receipt_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      client_update_id TEXT,
      update_digest TEXT NOT NULL,
      recovery_id TEXT REFERENCES sync_recovery_sessions(recovery_id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'PROCESSING',
      received_at_utc TEXT NOT NULL,
      applied_at_utc TEXT,
      error_message TEXT,
      UNIQUE (workspace_id, update_digest)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_update_client_id
      ON sync_update_receipts(workspace_id, client_update_id) WHERE client_update_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_sync_update_receipts_ws ON sync_update_receipts(workspace_id, received_at_utc);

    INSERT OR IGNORE INTO users (user_id, display_name, role, color_hex, avatar_url, user_group)
    VALUES ('SYSTEM', 'System', 'system', '#64748B', '', 'system');
  `);

  return db;
}
