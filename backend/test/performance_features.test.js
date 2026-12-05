import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createStudioApp } from '../src/app.js';
import { WebsocketProvider } from 'y-websocket';

const require = createRequire(import.meta.url);
const Y = require('yjs');
const tick = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

async function startApp() {
  const app = createStudioApp({ dbPath: ':memory:', seed: false, corsOrigins: ['*'], autosaveDebounceMs: 20 });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  return { ...app, baseUrl: `http://127.0.0.1:${app.server.address().port}` };
}

async function api(baseUrl, path, method = 'GET', body = null, userId = null) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (userId) headers['x-user-id'] = userId;
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) : null };
}

async function createWorkspace(app) {
  const created = await api(app.baseUrl, '/workspaces', 'POST', {
    workspaceName: 'Performance features test', ownerUserId: 'USR_A', ownerDisplayName: 'Alice'
  });
  assert.equal(created.status, 201);
  const workspaceId = created.data.workspace.workspace_id;
  const joined = await api(app.baseUrl, '/workspaces/join', 'POST', {
    workspaceId, userId: 'USR_B', displayName: 'Bob'
  });
  assert.equal(joined.status, 200);
  return workspaceId;
}

test('Adaptive Sync Scheduler coalesces presence while keeping document events immediate', async () => {
  const app = await startApp();
  try {
    const workspaceId = await createWorkspace(app);
    const scheduler = app.services.syncScheduler;
    const flushed = [];
    const broadcast = (event) => flushed.push(event);

    scheduler.dispatchOutbound({ type: 'presence:cursor', workspaceId, userId: 'USR_A', sessionId: 'S1', cursor_x: 1 }, broadcast);
    scheduler.dispatchOutbound({ type: 'presence:cursor', workspaceId, userId: 'USR_A', sessionId: 'S1', cursor_x: 2 }, broadcast);
    scheduler.dispatchOutbound({ type: 'presence:cursor', workspaceId, userId: 'USR_A', sessionId: 'S1', cursor_x: 3 }, broadcast);
    assert.equal(flushed.length, 0, 'cursor events should wait for the coalescing window');

    scheduler.dispatchOutbound({ type: 'yjs:update', workspaceId, updateB64: 'AA==' }, broadcast);
    assert.equal(flushed.length, 1, 'Yjs document events should be immediate');
    await tick(80);
    assert.equal(flushed.length, 2, 'coalesced cursors should flush once');
    assert.equal(flushed[1].cursor_x, 3, 'latest cursor position should win');

    const status = scheduler.getStatus(workspaceId);
    assert.equal(status.document_updates.startsWith('IMMEDIATE'), true);
    assert.ok(status.counters.presence_events_coalesced >= 3);
  } finally {
    app.close();
  }
});

test('Adaptive awareness scheduler coalesces y-websocket awareness frames but preserves shared document sync', async () => {
  const app = await startApp();
  const workspaceId = 'SYNC_SCHEDULE123';
  const room = 'schedule123';
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(`ws://127.0.0.1:${app.server.address().port}`, room, doc, { disableBc: true });
  const waitForSync = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('provider sync timeout')), 4000);
    provider.on('sync', (synced) => {
      if (synced) { clearTimeout(timer); resolve(); }
    });
  });
  try {
    await waitForSync;
    provider.awareness.setLocalStateField('user', { id: 'USR_A', name: 'Alice', color: '#2563EB' });
    provider.awareness.setLocalStateField('cursor', { x: 1, y: 1 });
    provider.awareness.setLocalStateField('cursor', { x: 2, y: 2 });
    provider.awareness.setLocalStateField('cursor', { x: 3, y: 3 });
    const note = new Y.Map();
    note.set('type', 'note');
    note.set('x', 10);
    note.set('y', 20);
    note.set('w', 170);
    note.set('h', 100);
    note.set('text', 'Immediate document update');
    doc.getMap('items').set('SCHED_NOTE', note);
    await tick(180);

    const stored = app.services.db.prepare(
      "SELECT text FROM canvas_objects WHERE workspace_id = ? AND object_id = 'SCHED_NOTE'"
    ).get(workspaceId);
    assert.equal(stored?.text, 'Immediate document update', 'Yjs content must still reach backend immediately');
    const schedulerStatus = app.services.syncScheduler.getStatus(workspaceId);
    assert.ok((schedulerStatus.counters.awareness_frames_coalesced || 0) >= 1);
    assert.ok((schedulerStatus.counters.awareness_frames_flushed || 0) >= 1);
  } finally {
    provider.destroy();
    doc.destroy();
    app.close();
  }
});

test('Network-Aware Performance Optimiser generates and persists adaptive policies from browser telemetry', async () => {
  const app = await startApp();
  try {
    const workspaceId = await createWorkspace(app);
    const response = await api(app.baseUrl, `/workspaces/${workspaceId}/performance-optimizer/evaluate`, 'POST', {
      userId: 'USR_A',
      fps: 29,
      frame_time_ms: 34.48,
      rtt_ms: 310,
      jitter_ms: 90,
      packet_loss_pct: 4,
      sync_delay_ms: 1400,
      pending_remote_updates: 75,
      object_count: 900,
      visible_object_count: 420,
      concurrent_users: 2
    }, 'USR_A');

    assert.equal(response.status, 201);
    const decision = response.data.decision;
    assert.equal(decision.mode, 'PROTECT_RESPONSIVENESS');
    assert.equal(decision.policy.document_updates, 'IMMEDIATE');
    assert.equal(decision.policy.client_directives.keep_local_edits_responsive, true);
    assert.equal(decision.policy.client_directives.reduce_expensive_canvas_effects, true);
    assert.ok(decision.policy.awareness_coalesce_ms >= 100);

    const latest = await api(app.baseUrl, `/workspaces/${workspaceId}/performance-optimizer`, 'GET', null, 'USR_A');
    assert.equal(latest.status, 200);
    assert.equal(latest.data.latest.mode, 'PROTECT_RESPONSIVENESS');
    assert.equal(latest.data.decisions.length, 1);
  } finally {
    app.close();
  }
});

test('Intelligent Sync Recovery replays offline Yjs updates idempotently and verifies convergence', async () => {
  const app = await startApp();
  const clientDoc = new Y.Doc();
  try {
    const workspaceId = await createWorkspace(app);
    await api(app.baseUrl, `/workspaces/${workspaceId}/operations`, 'POST', {
      userId: 'USR_A', operation: 'CREATE_OBJECT', objectId: 'REC_NOTE', objectType: 'sticky_note',
      patch: { x: 20, y: 30, width: 170, height: 110, text: 'Before offline', color_hex: '#FDE68A' }
    }, 'USR_A');

    const state = await api(app.baseUrl, `/workspaces/${workspaceId}/yjs/state`, 'GET', null, 'USR_B');
    Y.applyUpdate(clientDoc, Buffer.from(state.data.updateB64, 'base64'));
    const obj = clientDoc.getMap('objects').get('REC_NOTE');
    obj.set('text', 'Edited while offline');
    const update = Buffer.from(Y.encodeStateAsUpdate(clientDoc, Buffer.from(state.data.stateVectorB64, 'base64'))).toString('base64');

    const started = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/start`, 'POST', {
      userId: 'USR_B', sessionId: 'BROWSER_SESSION_1', reason: 'NETWORK_RECONNECTED', lastKnownSequenceNo: 1
    }, 'USR_B');
    assert.equal(started.status, 201);
    const recoveryId = started.data.recovery.recovery_id;

    const replayed = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/updates`, 'POST', {
      userId: 'USR_B', updates: [{ clientUpdateId: 'OFFLINE_UPDATE_1', updateB64: update, knownSequenceNo: 1 }]
    }, 'USR_B');
    assert.equal(replayed.status, 200);
    assert.equal(replayed.data.recovery.updates_applied, 1);

    const retried = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/updates`, 'POST', {
      userId: 'USR_B', updates: [{ clientUpdateId: 'OFFLINE_UPDATE_1', updateB64: update, knownSequenceNo: 1 }]
    }, 'USR_B');
    assert.equal(retried.data.recovery.duplicates_skipped, 1);
    assert.equal(app.services.db.prepare('SELECT COUNT(*) AS n FROM sync_update_receipts WHERE workspace_id = ?').get(workspaceId).n, 1);

    // Reusing an id with different payload must be rejected, not silently treated as a duplicate.
    const otherDoc = new Y.Doc();
    Y.applyUpdate(otherDoc, Buffer.from(state.data.updateB64, 'base64'));
    otherDoc.getMap('objects').get('REC_NOTE').set('text', 'different payload with same id');
    const differentUpdate = Buffer.from(Y.encodeStateAsUpdate(otherDoc, Buffer.from(state.data.stateVectorB64, 'base64'))).toString('base64');
    const collision = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/updates`, 'POST', {
      userId: 'USR_B', updates: [{ clientUpdateId: 'OFFLINE_UPDATE_1', updateB64: differentUpdate }]
    }, 'USR_B');
    otherDoc.destroy();
    assert.equal(collision.data.recovery.failed, 1);
    assert.equal(collision.data.recovery.results[0].reason, 'CLIENT_UPDATE_ID_COLLISION');

    const latestServer = await api(app.baseUrl, `/workspaces/${workspaceId}/yjs/state`, 'GET', null, 'USR_B');
    Y.applyUpdate(clientDoc, Buffer.from(latestServer.data.updateB64, 'base64'));
    const verified = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/verify`, 'POST', {
      userId: 'USR_B', clientStateVectorB64: Buffer.from(Y.encodeStateVector(clientDoc)).toString('base64')
    }, 'USR_B');
    assert.equal(verified.status, 200);
    assert.equal(verified.data.result.converged, true);
    assert.equal(verified.data.result.status, 'COMPLETE');
  } finally {
    clientDoc.destroy();
    app.close();
  }
});


test('Intelligent Sync Recovery flushes the existing structured offline operation queue', async () => {
  const app = await startApp();
  try {
    const workspaceId = await createWorkspace(app);
    await api(app.baseUrl, `/workspaces/${workspaceId}/operations`, 'POST', {
      userId: 'USR_A', operation: 'CREATE_OBJECT', objectId: 'QUEUE_NOTE', objectType: 'sticky_note',
      patch: { x: 10, y: 10, text: 'Before queue', color_hex: '#FDE68A' }
    }, 'USR_A');

    const queued = await api(app.baseUrl, `/workspaces/${workspaceId}/offline/queue`, 'POST', {
      userId: 'USR_B', operation: 'UPDATE_TEXT', objectId: 'QUEUE_NOTE', objectType: 'sticky_note',
      patch: { text: 'Replayed by recovery engine' }
    }, 'USR_B');
    assert.equal(queued.status, 201);

    const started = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/start`, 'POST', {
      userId: 'USR_B', reason: 'OFFLINE_QUEUE_REPLAY'
    }, 'USR_B');
    assert.equal(started.data.recovery.pending_before, 1);

    const recoveryId = started.data.recovery.recovery_id;
    const flushed = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/flush-queued`, 'POST', {
      userId: 'USR_B', networkMetrics: { rttMs: 20, jitterMs: 3, packetLossPct: 0 }
    }, 'USR_B');
    assert.equal(flushed.status, 200);
    assert.equal(flushed.data.recovery.flushed_count, 1);

    const objects = await api(app.baseUrl, `/workspaces/${workspaceId}/objects`, 'GET', null, 'USR_A');
    assert.equal(objects.data.objects.find((o) => o.object_id === 'QUEUE_NOTE').text, 'Replayed by recovery engine');
  } finally {
    app.close();
  }
});
