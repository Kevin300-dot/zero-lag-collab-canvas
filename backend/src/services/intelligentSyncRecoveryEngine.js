import { createRequire } from 'node:module';
import { newId, sha256 } from '../utils/ids.js';
import { nowIso } from '../utils/clock.js';

const require = createRequire(import.meta.url);
const Y = require('yjs');

/**
 * Intelligent Sync Recovery Engine.
 * Tracks reconnect recovery, safely replays idempotent Yjs updates, detects
 * stalled/pending queues, and verifies replica convergence using Yjs state vectors.
 */
export class IntelligentSyncRecoveryEngine {
  constructor(db, yjsManager, presenceService, syncScheduler) {
    this.db = db;
    this.yjsManager = yjsManager;
    this.presenceService = presenceService;
    this.syncScheduler = syncScheduler;
  }

  startRecovery(workspaceId, userId, { sessionId = null, reason = 'RECONNECT', lastKnownSequenceNo = null } = {}) {
    const recoveryId = newId('REC');
    const pendingBefore = this.presenceService.getPendingOfflineCount(workspaceId, userId);
    const latestSeq = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId)?.current_sequence_no ?? 0;
    const lastKnown = lastKnownSequenceNo === null ? null : Number(lastKnownSequenceNo);
    const reasonCode = String(reason || 'RECONNECT').slice(0, 80);
    const status = pendingBefore > 0 || (lastKnown !== null && lastKnown < latestSeq) ? 'IN_PROGRESS' : 'VERIFYING';

    this.db.prepare(`
      INSERT INTO sync_recovery_sessions (
        recovery_id, workspace_id, user_id, session_id, started_at_utc, status,
        reason, pending_before, convergence_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'NOT_VERIFIED')
    `).run(recoveryId, workspaceId, userId, sessionId, nowIso(), status, reasonCode, pendingBefore);

    this.syncScheduler?.setWorkspacePolicy(workspaceId, {
      mode: 'RECOVERY',
      awarenessCoalesceMs: 150,
      backgroundBatchMs: 700,
      cursorUpdateHz: 6,
      backgroundWorkPaused: true
    });

    this._recordAttempt(recoveryId, 'RECOVERY_STARTED', 'STARTED', 0, 0, 0, {
      pendingBefore, lastKnownSequenceNo: lastKnown, serverSequenceNo: latestSeq
    });

    return {
      recovery_id: recoveryId,
      workspace_id: workspaceId,
      user_id: userId,
      status,
      pending_before: pendingBefore,
      server_sequence_no: latestSeq,
      last_known_sequence_no: lastKnown,
      recommended_action: pendingBefore > 0 ? 'REPLAY_PENDING_UPDATES' : 'VERIFY_REPLICA_CONVERGENCE',
      server_state_vector_b64: this.yjsManager.getStateVectorB64(workspaceId)
    };
  }

  replayUpdates(workspaceId, recoveryId, userId, updates = []) {
    const recovery = this._requireRecovery(workspaceId, recoveryId, userId);
    if (!Array.isArray(updates) || updates.length > 500) {
      throw new Error('updates must be an array containing at most 500 entries');
    }

    let applied = 0;
    let duplicates = 0;
    let failed = 0;
    const results = [];

    for (const [index, item] of updates.entries()) {
      const updateB64 = item?.updateB64;
      if (typeof updateB64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(updateB64)) {
        failed += 1;
        results.push({ index, status: 'REJECTED', reason: 'INVALID_BASE64_UPDATE' });
        continue;
      }
      const bytes = Buffer.from(updateB64, 'base64');
      if (!bytes.length || bytes.length > 5 * 1024 * 1024) {
        failed += 1;
        results.push({ index, status: 'REJECTED', reason: 'INVALID_UPDATE_SIZE' });
        continue;
      }
      const digest = sha256(bytes);
      const clientUpdateId = typeof item.clientUpdateId === 'string' && item.clientUpdateId.trim()
        ? item.clientUpdateId.trim().slice(0, 160)
        : null;

      const byDigest = this.db.prepare(`
        SELECT receipt_id, status, client_update_id, update_digest
        FROM sync_update_receipts WHERE workspace_id = ? AND update_digest = ? LIMIT 1
      `).get(workspaceId, digest);
      const byClientId = clientUpdateId ? this.db.prepare(`
        SELECT receipt_id, status, client_update_id, update_digest
        FROM sync_update_receipts WHERE workspace_id = ? AND client_update_id = ? LIMIT 1
      `).get(workspaceId, clientUpdateId) : null;

      if (byClientId && byClientId.update_digest !== digest) {
        failed += 1;
        results.push({ index, status: 'REJECTED', reason: 'CLIENT_UPDATE_ID_COLLISION', clientUpdateId });
        continue;
      }
      const existing = byDigest || byClientId;

      if (existing?.status === 'APPLIED') {
        duplicates += 1;
        results.push({ index, status: 'DUPLICATE_SKIPPED', receipt_id: existing.receipt_id, digest });
        continue;
      }

      // Client update IDs are idempotency keys. Reuse a failed/processing receipt for retry.
      const receiptId = existing?.receipt_id || newId('RCPT');
      if (!existing) {
        try {
          this.db.prepare(`
            INSERT INTO sync_update_receipts (
              receipt_id, workspace_id, user_id, client_update_id, update_digest,
              recovery_id, status, received_at_utc
            ) VALUES (?, ?, ?, ?, ?, ?, 'PROCESSING', ?)
          `).run(receiptId, workspaceId, userId, clientUpdateId, digest, recoveryId, nowIso());
        } catch (err) {
          // A unique-key race is treated as a duplicate only if another request applied it.
          const raced = this.db.prepare(`SELECT receipt_id, status FROM sync_update_receipts WHERE workspace_id = ? AND update_digest = ?`).get(workspaceId, digest);
          if (raced?.status === 'APPLIED') {
            duplicates += 1;
            results.push({ index, status: 'DUPLICATE_SKIPPED', receipt_id: raced.receipt_id, digest });
            continue;
          }
          failed += 1;
          results.push({ index, status: 'FAILED', reason: err.message, digest });
          continue;
        }
      }

      try {
        const result = this.yjsManager.applyRawUpdate(workspaceId, updateB64, userId, {
          isOffline: true,
          recoveryId,
          clientUpdateId,
          updateDigest: digest,
          knownSequenceNo: Number.isFinite(Number(item.knownSequenceNo)) ? Number(item.knownSequenceNo) : null,
          sessionId: recovery.session_id || null
        });
        this.db.prepare(`
          UPDATE sync_update_receipts SET status = 'APPLIED', applied_at_utc = ?, error_message = NULL
          WHERE receipt_id = ?
        `).run(nowIso(), receiptId);
        applied += result.duplicate ? 0 : 1;
        if (result.duplicate) duplicates += 1;
        results.push({ index, status: result.duplicate ? 'DUPLICATE_SKIPPED' : 'APPLIED', receipt_id: receiptId, digest, changed_object_ids: result.changedObjectIds || [] });
      } catch (err) {
        this.db.prepare(`
          UPDATE sync_update_receipts SET status = 'FAILED', error_message = ? WHERE receipt_id = ?
        `).run(String(err.message).slice(0, 500), receiptId);
        failed += 1;
        results.push({ index, status: 'FAILED', reason: err.message, receipt_id: receiptId, digest });
      }
    }

    const status = failed > 0 ? 'NEEDS_RETRY' : 'VERIFYING';
    this.db.prepare(`
      UPDATE sync_recovery_sessions
      SET replayed_count = replayed_count + ?, duplicate_count = duplicate_count + ?,
          failed_count = failed_count + ?, status = ?, last_error = ?
      WHERE recovery_id = ?
    `).run(applied, duplicates, failed, status, failed ? results.find((r) => r.status === 'FAILED')?.reason || 'One or more updates failed' : null, recoveryId);

    this._recordAttempt(recoveryId, 'REPLAY_BATCH', failed ? 'PARTIAL' : 'SUCCESS', updates.length, applied, duplicates, { failed, results });
    return {
      recovery_id: recoveryId,
      status,
      updates_received: updates.length,
      updates_applied: applied,
      duplicates_skipped: duplicates,
      failed,
      results,
      server_state_vector_b64: this.yjsManager.getStateVectorB64(workspaceId)
    };
  }

  flushQueuedOperations(workspaceId, recoveryId, userId, networkMetrics = {}) {
    this._requireRecovery(workspaceId, recoveryId, userId);
    const before = this.presenceService.getPendingOfflineCount(workspaceId, userId);
    const result = this.presenceService.flushOfflineQueue(workspaceId, userId, networkMetrics);
    const flushed = Number(result?.flushed_count ?? result?.flushedCount ?? 0);
    this.db.prepare(`
      UPDATE sync_recovery_sessions
      SET replayed_count = replayed_count + ?, status = ?, last_error = NULL
      WHERE recovery_id = ?
    `).run(flushed, 'VERIFYING', recoveryId);
    this._recordAttempt(recoveryId, 'FLUSH_STRUCTURED_OFFLINE_QUEUE', 'SUCCESS', before, flushed, 0, {
      pending_before: before,
      flushed_count: flushed,
      reconnect_batch_id: result?.reconnect_batch_id || null
    });
    return {
      recovery_id: recoveryId,
      status: 'VERIFYING',
      pending_before: before,
      flushed_count: flushed,
      flush_result: result,
      server_state_vector_b64: this.yjsManager.getStateVectorB64(workspaceId)
    };
  }

  verifyConvergence(workspaceId, recoveryId, userId, clientStateVectorB64, clientStateHash = null) {
    this._requireRecovery(workspaceId, recoveryId, userId);
    if (typeof clientStateVectorB64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(clientStateVectorB64)) {
      throw new Error('clientStateVectorB64 must be valid base64');
    }

    const serverStateVectorB64 = this.yjsManager.getStateVectorB64(workspaceId);
    const serverVector = Y.decodeStateVector(Buffer.from(serverStateVectorB64, 'base64'));
    const clientVector = Y.decodeStateVector(Buffer.from(clientStateVectorB64, 'base64'));
    const serverAhead = [];
    const clientAhead = [];
    const allClients = new Set([...serverVector.keys(), ...clientVector.keys()]);

    for (const clientId of allClients) {
      const serverClock = serverVector.get(clientId) || 0;
      const clientClock = clientVector.get(clientId) || 0;
      if (serverClock > clientClock) serverAhead.push({ client_id: clientId, missing_clock_start: clientClock, missing_clock_end: serverClock });
      if (clientClock > serverClock) clientAhead.push({ client_id: clientId, missing_clock_start: serverClock, missing_clock_end: clientClock });
    }

    // State vectors do not include deletions, so when the client supplies a full-state hash it must match too.
    const serverStateHash = this.yjsManager.getStateDigest(workspaceId).stateHash;
    const hashChecked = typeof clientStateHash === 'string' && clientStateHash.length > 0;
    const hashMatches = !hashChecked || clientStateHash === serverStateHash;
    const converged = serverAhead.length === 0 && clientAhead.length === 0 && hashMatches;
    const completedAt = converged ? nowIso() : null;
    this.db.prepare(`
      UPDATE sync_recovery_sessions
      SET status = ?, convergence_status = ?, completed_at_utc = ?, last_error = ?
      WHERE recovery_id = ?
    `).run(
      converged ? 'COMPLETE' : 'NEEDS_MORE_SYNC',
      converged ? 'CONVERGED' : 'DIVERGED',
      completedAt,
      converged ? null : (hashMatches ? 'Replica state vectors differ; additional sync exchange is required' : 'Same updates but different deletions; a full resync is required'),
      recoveryId
    );

    if (converged) {
      this.syncScheduler?.setWorkspacePolicy(workspaceId, {
        mode: 'BALANCED', awarenessCoalesceMs: 40, backgroundBatchMs: 180,
        cursorUpdateHz: 25, backgroundWorkPaused: false
      });
    }

    this._recordAttempt(recoveryId, 'VERIFY_CONVERGENCE', converged ? 'CONVERGED' : 'DIVERGED', 0, 0, 0, { serverAhead, clientAhead });
    return {
      recovery_id: recoveryId,
      status: converged ? 'COMPLETE' : 'NEEDS_MORE_SYNC',
      converged,
      server_state_vector_b64: serverStateVectorB64,
      server_state_hash: serverStateHash,
      state_hash_checked: hashChecked,
      state_hash_match: hashMatches,
      client_ahead: clientAhead,
      server_ahead: serverAhead,
      recommended_action: converged ? 'NONE' : (!clientAhead.length && !serverAhead.length && !hashMatches) ? 'FULL_RESYNC' : serverAhead.length ? 'APPLY_SERVER_MISSING_UPDATES' : 'UPLOAD_CLIENT_MISSING_UPDATES'
    };
  }

  getRecovery(recoveryId) {
    const row = this.db.prepare('SELECT * FROM sync_recovery_sessions WHERE recovery_id = ?').get(recoveryId);
    if (!row) return null;
    const attempts = this.db.prepare('SELECT * FROM sync_recovery_attempts WHERE recovery_id = ? ORDER BY attempt_no ASC').all(recoveryId);
    return { ...row, attempts: attempts.map((a) => ({ ...a, detail: safeJson(a.detail_json, {}) })) };
  }

  inspectWorkspace(workspaceId) {
    const pending = this.db.prepare(`
      SELECT user_id, COUNT(*) AS pending_count, MIN(enqueued_at_utc) AS oldest_pending_at
      FROM offline_queue_events
      WHERE workspace_id = ? AND queue_status = 'PENDING'
      GROUP BY user_id
    `).all(workspaceId);
    const active = this.db.prepare(`
      SELECT recovery_id, user_id, status, started_at_utc, replayed_count, duplicate_count, failed_count, convergence_status
      FROM sync_recovery_sessions WHERE workspace_id = ? ORDER BY started_at_utc DESC LIMIT 10
    `).all(workspaceId);
    const receipts = this.db.prepare(`
      SELECT status, COUNT(*) AS count FROM sync_update_receipts
      WHERE workspace_id = ? GROUP BY status
    `).all(workspaceId);
    const latestSeq = this.db.prepare('SELECT current_sequence_no FROM workspaces WHERE workspace_id = ?').get(workspaceId)?.current_sequence_no ?? 0;
    return {
      workspace_id: workspaceId,
      server_sequence_no: latestSeq,
      pending_queues: pending,
      update_receipts_by_status: receipts,
      active_or_recent_recoveries: active,
      stalled_users: pending.filter((p) => Date.now() - new Date(p.oldest_pending_at).getTime() > 10000).map((p) => p.user_id)
    };
  }

  _requireRecovery(workspaceId, recoveryId, userId) {
    const row = this.db.prepare(`
      SELECT * FROM sync_recovery_sessions WHERE recovery_id = ? AND workspace_id = ? AND user_id = ?
    `).get(recoveryId, workspaceId, userId);
    if (!row) throw new Error('Recovery session not found for this workspace/user');
    if (row.status === 'COMPLETE') throw new Error('Recovery session is already complete');
    return row;
  }

  _recordAttempt(recoveryId, type, result, received, applied, duplicates, detail) {
    const attemptNo = this.db.prepare('SELECT COALESCE(MAX(attempt_no), 0) + 1 AS n FROM sync_recovery_attempts WHERE recovery_id = ?').get(recoveryId).n;
    this.db.prepare(`
      INSERT INTO sync_recovery_attempts (
        attempt_id, recovery_id, attempt_no, attempted_at_utc, attempt_type, result,
        updates_received, updates_applied, duplicates_skipped, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId('RATT'), recoveryId, attemptNo, nowIso(), type, result, received, applied, duplicates, JSON.stringify(detail || {}));
  }
}

function safeJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}
