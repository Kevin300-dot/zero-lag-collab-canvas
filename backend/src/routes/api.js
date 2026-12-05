import express from 'express';
import { CONNECTION_STATES } from '../config.js';
import {
  HttpError,
  optionalFiniteNumber,
  requireBase64,
  requireEnum,
  requireFiniteNumber,
  requireNonEmptyString,
  validateNetworkControlPayload,
  validateOperationPayload,
  validateResolutionPayload,
  validateTelemetryPayload
} from '../utils/validation.js';

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function resolveActorUserId(req) {
  return req.body?.userId || req.body?.resolvedByUserId || req.headers['x-user-id'] || req.query?.userId || null;
}

/**
 * Express REST API router with strict input validation and workspace membership checks.
 */
export function createApiRouter(services) {
  const {
    db,
    yjsManager,
    workspaceService,
    presenceService,
    conflictDetector,
    historyService,
    simulatorService,
    syncScheduler,
    performanceOptimizer,
    recoveryEngine
  } = services;

  const router = express.Router();

  // Lightweight RTT endpoint used by the browser's live performance monitor.
  router.get('/ping', (_req, res) => {
    res.json({ status: 'ok', timestamp_utc: new Date().toISOString() });
  });

  const requireWorkspaceMember = (req, _res, next) => {
    const wsId = req.params.workspaceId;
    const actor = resolveActorUserId(req);
    workspaceService.assertMember(wsId, actor);
    next();
  };

  const optionalMemberCheckOnRead = (req, _res, next) => {
    const wsId = req.params.workspaceId;
    const ws = db.prepare('SELECT workspace_id FROM workspaces WHERE workspace_id = ?').get(wsId);
    if (!ws) return next(new HttpError(404, `Workspace ${wsId} not found`, 'NOT_FOUND'));
    const actor = req.headers['x-user-id'] || req.query?.userId;
    if (actor) {
      workspaceService.assertMember(wsId, actor);
    }
    next();
  };

  router.get('/health', (_req, res) => {
    const wsCount = db.prepare('SELECT COUNT(*) AS cnt FROM workspaces').get().cnt;
    res.json({
      status: 'ok',
      service: 'ps-web-03-collab-canvas-backend',
      workspaces: wsCount,
      timestamp_utc: new Date().toISOString()
    });
  });

  // ---- Users ----
  router.get('/users', (_req, res) => {
    res.json({ users: workspaceService.listUsers() });
  });

  router.post('/users', (req, res) => {
    const user = workspaceService.upsertUser(req.body || {});
    res.status(201).json({ user });
  });

  // ---- Workspaces & Workspace Sharing ----
  router.get('/workspaces', (_req, res) => {
    res.json({ workspaces: workspaceService.listWorkspaces() });
  });

  router.post('/workspaces', (req, res) => {
    const ws = workspaceService.createWorkspace(req.body || {});
    res.status(201).json({ workspace: ws });
  });

  router.post('/workspaces/join', (req, res) => {
    const joined = workspaceService.joinWorkspace(req.body || {});
    res.json(joined);
  });

  router.get('/workspaces/:workspaceId', optionalMemberCheckOnRead, (req, res) => {
    const ws = workspaceService.getWorkspace(req.params.workspaceId);
    if (!ws) return res.status(404).json({ error: 'Workspace not found', code: 'NOT_FOUND' });
    res.json({ workspace: ws });
  });

  router.get('/workspaces/:workspaceId/members', optionalMemberCheckOnRead, (req, res) => {
    res.json({ members: workspaceService.listMembers(req.params.workspaceId) });
  });

  router.post('/workspaces/:workspaceId/invites', (req, res) => {
    const baseUrl = req.body?.baseUrl || `${req.protocol}://${req.get('host')}`;
    const invite = workspaceService.createInvite(req.params.workspaceId, {
      ...(req.body || {}),
      baseUrl
    });
    res.status(201).json({ invite });
  });

  // ---- Canvas Objects & Viewport Culling ----
  router.get('/workspaces/:workspaceId/objects', optionalMemberCheckOnRead, (req, res) => {
    const { includeDeleted, minX, minY, maxX, maxY, objectType } = req.query;
    const result = yjsManager.listObjects(req.params.workspaceId, {
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
      minX: optionalFiniteNumber(minX, 'minX') ?? null,
      minY: optionalFiniteNumber(minY, 'minY') ?? null,
      maxX: optionalFiniteNumber(maxX, 'maxX') ?? null,
      maxY: optionalFiniteNumber(maxY, 'maxY') ?? null,
      objectType: objectType || null
    });
    res.json(result);
  });

  router.post('/workspaces/:workspaceId/operations', requireWorkspaceMember, (req, res) => {
    validateOperationPayload(req.body);
    const result = yjsManager.applyCanvasOperation(req.params.workspaceId, req.body);
    res.status(201).json(result);
  });

  // ---- Yjs CRDT Binary Sync ----
  router.get('/workspaces/:workspaceId/yjs/state', optionalMemberCheckOnRead, (req, res) => {
    const { stateVectorB64 } = req.query;
    if (stateVectorB64) requireBase64(stateVectorB64, 'stateVectorB64');
    res.json({
      workspace_id: req.params.workspaceId,
      stateVectorB64: yjsManager.getStateVectorB64(req.params.workspaceId),
      updateB64: yjsManager.getStateUpdateB64(req.params.workspaceId, stateVectorB64 || null)
    });
  });

  router.get('/workspaces/:workspaceId/yjs/digest', optionalMemberCheckOnRead, (req, res) => {
    res.json({ workspace_id: req.params.workspaceId, ...yjsManager.getStateDigest(req.params.workspaceId) });
  });

  router.post('/workspaces/:workspaceId/yjs/sync', requireWorkspaceMember, (req, res) => {
    const { updateB64, userId, meta } = req.body || {};
    requireBase64(updateB64, 'updateB64');
    requireNonEmptyString(userId, 'userId');
    const result = yjsManager.applyRawUpdate(req.params.workspaceId, updateB64, userId, meta);
    res.json(result);
  });

  // ---- Personal Undo / Redo ----
  router.post('/workspaces/:workspaceId/undo', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = yjsManager.undoForUser(req.params.workspaceId, userId);
    res.json(result);
  });

  router.post('/workspaces/:workspaceId/redo', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = yjsManager.redoForUser(req.params.workspaceId, userId);
    res.json(result);
  });

  // ---- Presence & Connection Status ----
  router.get('/workspaces/:workspaceId/presence', optionalMemberCheckOnRead, (req, res) => {
    res.json({
      presence: presenceService.getWorkspacePresence(req.params.workspaceId),
      sessions: presenceService.getWorkspaceSessions(req.params.workspaceId)
    });
  });

  router.post('/workspaces/:workspaceId/presence/join', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const state = presenceService.join(req.params.workspaceId, { ...(req.body || {}), userId });
    res.json({ state });
  });

  router.post('/workspaces/:workspaceId/presence/leave', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const out = presenceService.leave(req.params.workspaceId, userId, req.body?.sessionId || null);
    res.json(out);
  });

  router.post('/workspaces/:workspaceId/presence/cursor', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const cursorX = requireFiniteNumber(req.body?.cursorX, 'cursorX');
    const cursorY = requireFiniteNumber(req.body?.cursorY, 'cursorY');
    const state = presenceService.updateCursor(req.params.workspaceId, userId, {
      cursorX,
      cursorY,
      sessionId: req.body?.sessionId || null
    });
    res.json({ state });
  });

  router.post('/workspaces/:workspaceId/presence/select', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const state = presenceService.selectObject(
      req.params.workspaceId,
      userId,
      req.body?.selectedObjectId ?? null,
      req.body?.sessionId || null
    );
    res.json({ state });
  });

  router.post('/workspaces/:workspaceId/connection-state', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const state = requireEnum(req.body?.state, CONNECTION_STATES, 'state');
    const updated = presenceService.setConnectionState(
      req.params.workspaceId,
      userId,
      state,
      req.body?.reason || 'status_update',
      req.body?.sessionId || null
    );
    res.json({ state: updated });
  });

  // ---- Offline Editing & Auto Sync ----
  router.get('/workspaces/:workspaceId/offline/queue', optionalMemberCheckOnRead, (req, res) => {
    const { userId } = req.query;
    res.json({ queue: presenceService.listOfflineQueue(req.params.workspaceId, userId || null) });
  });

  router.post('/workspaces/:workspaceId/offline/queue', requireWorkspaceMember, (req, res) => {
    validateOperationPayload(req.body);
    const { userId, ...payload } = req.body;
    const queued = presenceService.enqueueOfflineEdit(req.params.workspaceId, userId, payload);
    res.status(201).json(queued);
  });

  router.post('/workspaces/:workspaceId/offline/flush', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = presenceService.flushOfflineQueue(req.params.workspaceId, userId, req.body?.networkMetrics || {});
    res.json(result);
  });

  // ---- Persistence & Recovery ----
  router.post('/workspaces/:workspaceId/persistence/checkpoint', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const triggerType = req.body?.triggerType || 'MANUAL_SAVE';
    const checkpoint = yjsManager.saveCheckpoint(req.params.workspaceId, triggerType, userId);
    res.json({ checkpoint });
  });

  router.get('/workspaces/:workspaceId/persistence/recover', optionalMemberCheckOnRead, (req, res) => {
    const objects = yjsManager.listObjects(req.params.workspaceId);
    const checkpoints = db
      .prepare('SELECT * FROM persistence_events WHERE workspace_id = ? ORDER BY event_timestamp_utc DESC LIMIT 10')
      .all(req.params.workspaceId);
    res.json({
      workspace_id: req.params.workspaceId,
      stateVectorB64: yjsManager.getStateVectorB64(req.params.workspaceId),
      ...objects,
      recent_checkpoints: checkpoints
    });
  });

  // ---- Supporting capability: Semantic Conflict Detector API (kept for diagnostics) ----
  router.get('/workspaces/:workspaceId/conflicts', optionalMemberCheckOnRead, (req, res) => {
    const { status, detectorResult } = req.query;
    const conflicts = conflictDetector.listConflicts(req.params.workspaceId, {
      status: status || null,
      detectorResult: detectorResult || null
    });
    res.json({ count: conflicts.length, conflicts });
  });

  router.get('/conflicts/:conflictId', (req, res) => {
    const conflict = conflictDetector.getConflict(req.params.conflictId);
    if (!conflict) return res.status(404).json({ error: 'Conflict not found', code: 'NOT_FOUND' });
    res.json({ conflict });
  });

  router.post('/conflicts/:conflictId/resolve', (req, res) => {
    validateResolutionPayload(req.body);
    const conflict = conflictDetector.getConflict(req.params.conflictId);
    if (!conflict) return res.status(404).json({ error: 'Conflict not found', code: 'NOT_FOUND' });
    const resolvedByUserId = requireNonEmptyString(req.body.resolvedByUserId, 'resolvedByUserId');
    workspaceService.assertMember(conflict.workspace_id, resolvedByUserId);
    const resolved = conflictDetector.resolveConflict(req.params.conflictId, req.body);
    res.json(resolved);
  });

  router.post('/conflicts/analyze', (req, res) => {
    const { eventA, eventB, isCausallyOrdered = false } = req.body || {};
    if (!eventA || !eventB || typeof eventA !== 'object' || typeof eventB !== 'object') {
      throw new HttpError(400, 'eventA and eventB objects are required', 'VALIDATION_ERROR');
    }
    res.json({ analysis: conflictDetector.classifyPair(eventA, eventB, Boolean(isCausallyOrdered)) });
  });

  // ---- Supporting capability: Network scenario simulator and live browser telemetry ----
  router.get('/simulator/scenarios', (_req, res) => {
    res.json({ scenarios: simulatorService.listScenarios() });
  });

  router.get('/simulator/scenarios/:scenarioId/samples', (req, res) => {
    const limit = optionalFiniteNumber(req.query.limit, 'limit', { min: 1, max: 1000 }) ?? 120;
    res.json({ samples: simulatorService.getScenarioSamples(req.params.scenarioId, limit) });
  });

  router.post('/simulator/sessions', (req, res) => {
    const wsId = req.body?.workspaceId || 'WS_NETWORK_001';
    const userAId = req.body?.userAId || 'USR_NET_A';
    const userBId = req.body?.userBId || 'USR_NET_B';
    workspaceService.assertMember(wsId, userAId);
    workspaceService.assertMember(wsId, userBId);
    const session = simulatorService.createSession(req.body || {});
    res.status(201).json({ session });
  });

  router.get('/simulator/sessions/:simId/metrics', (req, res) => {
    const metrics = simulatorService.getMetrics(req.params.simId);
    if (!metrics) return res.status(404).json({ error: 'Simulator session not found', code: 'NOT_FOUND' });
    res.json({ metrics });
  });

  router.post('/simulator/sessions/:simId/control', asyncHandler(async (req, res) => {
    validateNetworkControlPayload(req.body);
    const { side = 'A', ...control } = req.body || {};
    const out = await simulatorService.controlPeer(req.params.simId, side, control);
    res.json(out);
  }));

  router.post('/simulator/sessions/:simId/edit', asyncHandler(async (req, res) => {
    validateNetworkControlPayload(req.body);
    const { side = 'A', ...edit } = req.body || {};
    requireNonEmptyString(edit.operation, 'operation');
    const out = await simulatorService.simulateEdit(req.params.simId, side, edit);
    res.json(out);
  }));

  router.get('/workspaces/:workspaceId/performance', optionalMemberCheckOnRead, (req, res) => {
    res.json(simulatorService.getPerformanceSummary(req.params.workspaceId));
  });

  router.post('/workspaces/:workspaceId/performance/telemetry', requireWorkspaceMember, (req, res) => {
    validateTelemetryPayload(req.body);
    const actorUserId = resolveActorUserId(req);
    const telemetry = simulatorService.recordPerformanceTelemetry(req.params.workspaceId, {
      ...req.body,
      userId: actorUserId || req.body.userId || null,
      source_origin: req.body.source_origin || 'live_browser'
    });
    const optimization = performanceOptimizer.evaluate(req.params.workspaceId, {
      ...req.body,
      user_id: actorUserId || req.body.userId || null,
      source_origin: req.body.source_origin || 'live_browser'
    });
    res.status(201).json({ ...telemetry, optimization });
  });

  // ---- Unique Feature 1: Adaptive Sync Scheduler ----
  router.get('/workspaces/:workspaceId/sync-scheduler/status', optionalMemberCheckOnRead, (req, res) => {
    res.json(syncScheduler.getStatus(req.params.workspaceId));
  });

  router.post('/workspaces/:workspaceId/sync-scheduler/flush', requireWorkspaceMember, (req, res) => {
    syncScheduler.flushWorkspace(req.params.workspaceId, 'api_manual_flush');
    res.json({ flushed: true, status: syncScheduler.getStatus(req.params.workspaceId) });
  });

  // ---- Unique Feature 2: Network-Aware Performance Optimiser ----
  router.get('/workspaces/:workspaceId/performance-optimizer', optionalMemberCheckOnRead, (req, res) => {
    res.json({
      latest: performanceOptimizer.getLatest(req.params.workspaceId),
      decisions: performanceOptimizer.listDecisions(req.params.workspaceId, 20)
    });
  });

  router.post('/workspaces/:workspaceId/performance-optimizer/evaluate', requireWorkspaceMember, (req, res) => {
    validateTelemetryPayload(req.body);
    const actorUserId = resolveActorUserId(req);
    const decision = performanceOptimizer.evaluate(req.params.workspaceId, {
      ...req.body,
      user_id: actorUserId || req.body.userId || null,
      source_origin: req.body.source_origin || 'live_browser'
    });
    res.status(201).json({ decision });
  });

  // ---- Unique Feature 3: Intelligent Sync Recovery Engine ----
  router.get('/workspaces/:workspaceId/sync-recovery/inspect', optionalMemberCheckOnRead, (req, res) => {
    res.json(recoveryEngine.inspectWorkspace(req.params.workspaceId));
  });

  router.post('/workspaces/:workspaceId/sync-recovery/start', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const recovery = recoveryEngine.startRecovery(req.params.workspaceId, userId, {
      sessionId: req.body?.sessionId || null,
      reason: req.body?.reason || 'RECONNECT',
      lastKnownSequenceNo: optionalFiniteNumber(req.body?.lastKnownSequenceNo, 'lastKnownSequenceNo', { min: 0 }) ?? null
    });
    res.status(201).json({ recovery });
  });

  router.get('/workspaces/:workspaceId/sync-recovery/:recoveryId', optionalMemberCheckOnRead, (req, res) => {
    const recovery = recoveryEngine.getRecovery(req.params.recoveryId);
    if (!recovery || recovery.workspace_id !== req.params.workspaceId) {
      return res.status(404).json({ error: 'Recovery session not found', code: 'NOT_FOUND' });
    }
    res.json({ recovery });
  });

  router.post('/workspaces/:workspaceId/sync-recovery/:recoveryId/updates', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const recovery = recoveryEngine.replayUpdates(
      req.params.workspaceId,
      req.params.recoveryId,
      userId,
      req.body?.updates || []
    );
    res.json({ recovery });
  });

  router.post('/workspaces/:workspaceId/sync-recovery/:recoveryId/flush-queued', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = recoveryEngine.flushQueuedOperations(
      req.params.workspaceId,
      req.params.recoveryId,
      userId,
      req.body?.networkMetrics || {}
    );
    res.json({ recovery: result });
  });

  router.post('/workspaces/:workspaceId/sync-recovery/:recoveryId/verify', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = recoveryEngine.verifyConvergence(
      req.params.workspaceId,
      req.params.recoveryId,
      userId,
      req.body?.clientStateVectorB64,
      req.body?.clientStateHash
    );
    res.json({ result });
  });

  // Legacy diagnostic APIs retained for compatibility; the three headline differentiators above
  // are Adaptive Sync Scheduler, Network-Aware Performance Optimiser and Intelligent Sync Recovery.
  // ---- Historical Board History Diagnostics ----
  router.get('/workspaces/:workspaceId/history/timeline', optionalMemberCheckOnRead, (req, res) => {
    const { limit, offset, userId, fromSeq, toSeq } = req.query;
    res.json(historyService.getTimeline(req.params.workspaceId, {
      limit: optionalFiniteNumber(limit, 'limit', { min: 1, max: 1000 }) ?? 100,
      offset: optionalFiniteNumber(offset, 'offset', { min: 0 }) ?? 0,
      userId: userId || null,
      fromSeq: optionalFiniteNumber(fromSeq, 'fromSeq', { min: 0 }) ?? null,
      toSeq: optionalFiniteNumber(toSeq, 'toSeq', { min: 0 }) ?? null
    }));
  });

  router.get('/workspaces/:workspaceId/history/versions', optionalMemberCheckOnRead, (req, res) => {
    res.json({ versions: historyService.listVersions(req.params.workspaceId) });
  });

  router.get('/workspaces/:workspaceId/history/preview', optionalMemberCheckOnRead, (req, res) => {
    const { versionId, sequenceNo, timestampUtc } = req.query;
    const state = historyService.reconstructStateAt(req.params.workspaceId, {
      versionId: versionId || null,
      sequenceNo: optionalFiniteNumber(sequenceNo, 'sequenceNo', { min: 0 }) ?? null,
      timestampUtc: timestampUtc || null
    });
    res.json(state);
  });

  router.get('/workspaces/:workspaceId/history/diff', optionalMemberCheckOnRead, (req, res) => {
    const { fromSeq, toSeq, fromVersionId, toVersionId } = req.query;
    const diff = historyService.compareStates(req.params.workspaceId, {
      fromSeq: optionalFiniteNumber(fromSeq, 'fromSeq', { min: 0 }) ?? null,
      toSeq: optionalFiniteNumber(toSeq, 'toSeq', { min: 0 }) ?? null,
      fromVersionId: fromVersionId || null,
      toVersionId: toVersionId || null
    });
    res.json(diff);
  });

  router.post('/workspaces/:workspaceId/history/restore', requireWorkspaceMember, (req, res) => {
    const userId = requireNonEmptyString(req.body?.userId, 'userId');
    const result = historyService.restoreVersion(req.params.workspaceId, {
      targetVersionId: req.body?.targetVersionId || null,
      targetSequenceNo: optionalFiniteNumber(req.body?.targetSequenceNo, 'targetSequenceNo', { min: 0 }) ?? null,
      userId
    });
    res.json(result);
  });

  return router;
}
