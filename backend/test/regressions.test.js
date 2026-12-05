import test from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Y = require('yjs');
import { createStudioApp } from '../src/app.js';
import { createDatabase } from '../src/db/database.js';
import { seedDatabaseFromDataset } from '../src/db/seeder.js';

function startTestApp(opts = {}) {
  const studio = createStudioApp({
    dbPath: ':memory:',
    seed: opts.seed ?? false,
    corsOrigins: opts.corsOrigins,
    autosaveDebounceMs: 50
  });
  return new Promise((resolve) => {
    studio.server.listen(0, '127.0.0.1', () => {
      const { port } = studio.server.address();
      resolve({
        ...studio,
        baseUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}/ws`
      });
    });
  });
}

async function api(baseUrl, pathname, method = 'GET', body = null, headers = {}) {
  const res = await fetch(`${baseUrl}/api${pathname}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json();
  return { status: res.status, data };
}

function connectWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString('utf8')));
    });
    ws.on('open', () => resolve({ ws, messages }));
    ws.on('error', reject);
  });
}

async function waitForMsg(messages, predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for WS message. Got: ${JSON.stringify(messages.map((m) => m.type))}`);
}

test('Regression 1 - Semantic Conflict Detector: Detects simultaneous online edits without inferring causality from arrival order', async () => {
  const app = await startTestApp();
  try {
    const wsRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Online Conflict Test',
      ownerUserId: 'ALICE',
      ownerDisplayName: 'Alice'
    });
    const wsId = wsRes.data.workspace.workspace_id;
    await api(app.baseUrl, '/workspaces/join', 'POST', { workspaceId: wsId, userId: 'BOB', displayName: 'Bob' });

    const created = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'CARD-1',
      objectType: 'sticky_note',
      patch: { x: 100, y: 100, text: 'Base text', color_hex: '#FDE68A' }
    });
    const createEvtId = created.data.eventId;

    // 1. Simultaneous ONLINE edits to SAME property (both only know about createEvtId, not each other)
    const aliceEdit = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'UPDATE_TEXT',
      objectId: 'CARD-1',
      patch: { text: 'Alice Online Edit' },
      causalParentEventIds: [createEvtId]
    });
    const bobEdit = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'UPDATE_TEXT',
      objectId: 'CARD-1',
      patch: { text: 'Bob Online Edit' },
      // Bob omits causalParentEventIds (or only cites createEvtId) -> server must NOT infer causality from Alice's arrival!
      causalParentEventIds: [createEvtId]
    });

    assert.equal(aliceEdit.data.conflictAnalysis.conflictDetected, false);
    assert.equal(bobEdit.data.conflictAnalysis.conflictDetected, true);
    assert.equal(bobEdit.data.conflictAnalysis.detectorResult, 'REVIEW_REQUIRED');
    assert.equal(bobEdit.data.conflictAnalysis.category, 'same_text_property');
    assert.equal(bobEdit.data.conflictAnalysis.conflict.user_a_offline, 0);
    assert.equal(bobEdit.data.conflictAnalysis.conflict.user_b_offline, 0);

    // Also test omitting causalParentEventIds entirely on simultaneous online edits -> still detected!
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'MOVE',
      objectId: 'CARD-1',
      patch: { x: 250, y: 250 }
    });
    const bobMove = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'MOVE',
      objectId: 'CARD-1',
      patch: { x: 420, y: 250 }
    });
    assert.equal(bobMove.data.conflictAnalysis.conflictDetected, true);
    assert.equal(bobMove.data.conflictAnalysis.category, 'same_position_move');

    // 2. Simultaneous ONLINE edits to DIFFERENT properties -> AUTO_MERGE (no conflict flagged)
    const aliceResize = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'RESIZE',
      objectId: 'CARD-1',
      patch: { width: 300, height: 200 }
    });
    assert.equal(aliceResize.data.conflictAnalysis.conflictDetected, false);
    const bobColor = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'CHANGE_COLOR',
      objectId: 'CARD-1',
      patch: { color_hex: '#A7F3D0' }
    });
    assert.equal(bobColor.data.conflictAnalysis.conflictDetected, false);

    // 3. Explicit sequential edit (Bob saw Alice's event or knownSequenceNo) -> NO_CONCURRENT_CONFLICT
    const aliceSeq1 = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'REORDER',
      objectId: 'CARD-1',
      patch: { z_index: 5 }
    });
    const bobSeq2 = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'REORDER',
      objectId: 'CARD-1',
      patch: { z_index: 9 },
      causalParentEventIds: [aliceSeq1.data.eventId]
    });
    assert.equal(bobSeq2.data.conflictAnalysis.conflictDetected, false);
  } finally {
    app.close();
  }
});

test('Regression 2 - Personal Undo/Redo & Yjs UndoManager: Never removes or overwrites another user work on the same object', async () => {
  const app = await startTestApp();
  try {
    const wsRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Undo Protection Lab',
      ownerUserId: 'ALICE',
      ownerDisplayName: 'Alice'
    });
    const wsId = wsRes.data.workspace.workspace_id;
    await api(app.baseUrl, '/workspaces/join', 'POST', { workspaceId: wsId, userId: 'BOB', displayName: 'Bob' });

    // Case A: Alice creates OBJ-1, Bob edits OBJ-1 -> Alice calls UNDO -> OBJ-1 MUST NOT be deleted!
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'OBJ-1',
      objectType: 'sticky_note',
      patch: { x: 10, y: 20, text: 'Created by Alice', color_hex: '#FDE68A' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'UPDATE_TEXT',
      objectId: 'OBJ-1',
      patch: { text: 'Edited by Bob' }
    });
    const undoA1 = await api(app.baseUrl, `/workspaces/${wsId}/undo`, 'POST', { userId: 'ALICE' });
    assert.equal(undoA1.data.success, false);
    assert.equal(undoA1.data.reason, 'protected_other_users_work');

    const objsA = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    const obj1 = objsA.data.objects.find((o) => o.object_id === 'OBJ-1');
    assert.ok(obj1, 'OBJ-1 must still exist because Bob edited it');
    assert.equal(obj1.text, 'Edited by Bob');

    // Case B: Alice edits OBJ-2.text, Bob overwrites OBJ-2.text -> Alice UNDO must NOT overwrite Bob's text!
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'OBJ-2',
      objectType: 'sticky_note',
      patch: { x: 200, y: 20, text: 'Initial', color_hex: '#FDE68A' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'UPDATE_TEXT',
      objectId: 'OBJ-2',
      patch: { text: 'Alice Text' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'UPDATE_TEXT',
      objectId: 'OBJ-2',
      patch: { text: 'Bob Text' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/undo`, 'POST', { userId: 'ALICE' });
    const objsB = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    assert.equal(objsB.data.objects.find((o) => o.object_id === 'OBJ-2').text, 'Bob Text');

    // Case C: Concurrent Y.Doc replica edits on OBJ-3.text synced via /yjs/sync -> Alice UNDO never drops `text` to undefined!
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'OBJ-3',
      objectType: 'sticky_note',
      patch: { x: 400, y: 20, text: 'Shared Base', color_hex: '#BFDBFE' }
    });
    const stateRes = await api(app.baseUrl, `/workspaces/${wsId}/yjs/state`);
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    Y.applyUpdate(docA, new Uint8Array(Buffer.from(stateRes.data.updateB64, 'base64')));
    Y.applyUpdate(docB, new Uint8Array(Buffer.from(stateRes.data.updateB64, 'base64')));

    let updA, updB;
    docA.on('update', (u, origin) => { if (origin === 'repA') updA = u; });
    docB.on('update', (u, origin) => { if (origin === 'repB') updB = u; });

    docA.transact(() => { docA.getMap('objects').get('OBJ-3').set('text', 'Replica A'); }, 'repA');
    docB.transact(() => { docB.getMap('objects').get('OBJ-3').set('text', 'Replica B'); }, 'repB');

    await api(app.baseUrl, `/workspaces/${wsId}/yjs/sync`, 'POST', {
      userId: 'ALICE',
      updateB64: Buffer.from(updA).toString('base64')
    });
    await api(app.baseUrl, `/workspaces/${wsId}/yjs/sync`, 'POST', {
      userId: 'BOB',
      updateB64: Buffer.from(updB).toString('base64')
    });

    await api(app.baseUrl, `/workspaces/${wsId}/undo`, 'POST', { userId: 'ALICE' });
    const objsC = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    const obj3 = objsC.data.objects.find((o) => o.object_id === 'OBJ-3');
    assert.equal(typeof obj3.text, 'string');
    assert.ok(obj3.text.length > 0, 'Concurrent Y.Doc undo must never drop text to undefined/empty');

    // Case D: Independent properties on same object (Alice edits text, Bob edits color_hex) -> Alice UNDO reverts text, keeps Bob's color!
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'OBJ-4',
      objectType: 'sticky_note',
      patch: { x: 600, y: 20, text: 'Original', color_hex: '#FDE68A' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'UPDATE_TEXT',
      objectId: 'OBJ-4',
      patch: { text: 'Alice Updated' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'BOB',
      operation: 'CHANGE_COLOR',
      objectId: 'OBJ-4',
      patch: { color_hex: '#DDD6FE' }
    });
    const undoD = await api(app.baseUrl, `/workspaces/${wsId}/undo`, 'POST', { userId: 'ALICE' });
    assert.equal(undoD.data.success, true);

    const objsD = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    const obj4 = objsD.data.objects.find((o) => o.object_id === 'OBJ-4');
    assert.equal(obj4.text, 'Original');
    assert.equal(obj4.color_hex, '#DDD6FE');
  } finally {
    app.close();
  }
});

test('Regression 3 - Time-Travel History: Reconstructs PERSONAL_UNDO/REDO and restores z_index, connectors & metadata while preserving history', async () => {
  const app = await startTestApp();
  try {
    const wsRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Full Property History Lab',
      ownerUserId: 'ALICE',
      ownerDisplayName: 'Alice'
    });
    const wsId = wsRes.data.workspace.workspace_id;

    // Create two nodes + connector with custom z_index and metadata
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'N1',
      objectType: 'rectangle',
      patch: { x: 50, y: 50, z_index: 2, text: 'Node 1' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CREATE_OBJECT',
      objectId: 'N2',
      objectType: 'rectangle',
      patch: { x: 350, y: 50, z_index: 3, text: 'Node 2' }
    });
    const connCreate = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'CONNECT',
      objectId: 'CONN-1',
      patch: {
        x: 50,
        y: 50,
        z_index: 10,
        source_object_id: 'N1',
        target_object_id: 'N2',
        metadata: { arrowStyle: 'curved', label: 'v1' }
      }
    });
    const targetSeq = connCreate.data.sequenceNo;

    // Alice changes N1 text, then does PERSONAL_UNDO and PERSONAL_REDO
    const editText = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'UPDATE_TEXT',
      objectId: 'N1',
      patch: { text: 'Node 1 Mutated' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/undo`, 'POST', { userId: 'ALICE' });
    const seqAfterUndo = editText.data.sequenceNo + 1;
    await api(app.baseUrl, `/workspaces/${wsId}/redo`, 'POST', { userId: 'ALICE' });
    const seqAfterRedo = seqAfterUndo + 1;

    // Historical reconstruction must reflect PERSONAL_UNDO and PERSONAL_REDO accurately
    const previewUndo = await api(app.baseUrl, `/workspaces/${wsId}/history/preview?sequenceNo=${seqAfterUndo}`);
    assert.equal(previewUndo.data.active_objects.find((o) => o.object_id === 'N1').text, 'Node 1');

    const previewRedo = await api(app.baseUrl, `/workspaces/${wsId}/history/preview?sequenceNo=${seqAfterRedo}`);
    assert.equal(previewRedo.data.active_objects.find((o) => o.object_id === 'N1').text, 'Node 1 Mutated');

    // Now mutate connector's z_index, target_object_id, and metadata_json
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'REORDER',
      objectId: 'CONN-1',
      patch: { z_index: 99 }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'UPDATE_PROPERTY',
      objectId: 'CONN-1',
      patch: { property: 'connection', value: { source_object_id: 'N2', target_object_id: 'N1' } }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'ALICE',
      operation: 'UPDATE_PROPERTY',
      objectId: 'CONN-1',
      patch: { property: 'metadata_json', value: { arrowStyle: 'straight', label: 'v2' } }
    });

    // Restore back to `targetSeq` -> must restore z_index=10, source=N1, target=N2, metadata=v1, AND preserve history!
    const timelineBefore = await api(app.baseUrl, `/workspaces/${wsId}/history/timeline`);
    const restoreRes = await api(app.baseUrl, `/workspaces/${wsId}/history/restore`, 'POST', {
      targetSequenceNo: targetSeq,
      userId: 'ALICE'
    });
    assert.equal(restoreRes.data.restored, true);
    assert.equal(restoreRes.data.history_preserved, true);

    const liveObjs = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    const restoredConn = liveObjs.data.objects.find((o) => o.object_id === 'CONN-1');
    assert.equal(restoredConn.z_index, 10);
    assert.equal(restoredConn.source_object_id, 'N1');
    assert.equal(restoredConn.target_object_id, 'N2');
    assert.deepEqual(JSON.parse(restoredConn.metadata_json), { arrowStyle: 'curved', label: 'v1' });

    const timelineAfter = await api(app.baseUrl, `/workspaces/${wsId}/history/timeline`);
    assert.ok(timelineAfter.data.total_events > timelineBefore.data.total_events);
  } finally {
    app.close();
  }
});

test('Regression 4 - Network Simulator: Bandwidth & packet loss affect delivery, and FPS uses real browser telemetry only', async () => {
  const app = await startTestApp({ seed: true });
  try {
    const simRes = await api(app.baseUrl, '/simulator/sessions', 'POST', {
      workspaceId: 'WS_NETWORK_001',
      userAId: 'USR_NET_A',
      userBId: 'USR_NET_B'
    });
    const simId = simRes.data.session.sim_id;

    // 1. Before browser telemetry, browser_fps must be null (NEVER fabricated!)
    const initMetrics = await api(app.baseUrl, `/simulator/sessions/${simId}/metrics`);
    assert.equal(initMetrics.data.metrics.userA.browser_fps, null);
    assert.equal(initMetrics.data.metrics.userA.fps_source, 'awaiting_browser_telemetry');

    // 2. Bandwidth throttling: low bandwidth (0.05 Mbps) + large payload produces measurable bandwidth delay
    await api(app.baseUrl, `/simulator/sessions/${simId}/control`, 'POST', {
      side: 'A',
      rttMs: 5,
      jitterMs: 0,
      bandwidthMbps: 0.05,
      packetLossPct: 0
    });
    const largeText = 'X'.repeat(2500);
    const slowEdit = await api(app.baseUrl, `/simulator/sessions/${simId}/edit`, 'POST', {
      side: 'A',
      operation: 'UPDATE_TEXT',
      objectId: 'NET-OBJ-001',
      patch: { text: largeText },
      forceDropPacket: false
    });
    assert.equal(slowEdit.data.mode, 'ONLINE_DELIVERED');
    assert.ok(slowEdit.data.bandwidth_delay_ms > 350, `Expected >350ms bandwidth delay, got ${slowEdit.data.bandwidth_delay_ms}`);
    assert.ok(slowEdit.data.metrics.userA.sync_delay_ms > 350);

    // 3. Packet loss (QUEUE policy): dropped packet queues edit & increments dropped_packets + pending_updates
    await api(app.baseUrl, `/simulator/sessions/${simId}/control`, 'POST', {
      side: 'B',
      packetLossPct: 100
    });
    const droppedEdit = await api(app.baseUrl, `/simulator/sessions/${simId}/edit`, 'POST', {
      side: 'B',
      operation: 'CHANGE_COLOR',
      objectId: 'NET-OBJ-001',
      patch: { color_hex: '#FBCFE8' },
      dropPolicy: 'QUEUE'
    });
    assert.equal(droppedEdit.data.mode, 'PACKET_DROPPED_QUEUED');
    assert.equal(droppedEdit.data.metrics.userB.dropped_packets, 1);
    assert.equal(droppedEdit.data.metrics.userB.pending_updates, 1);

    // 4. Packet loss (RETRANSMIT policy): increments dropped_packets & retransmissions and adds retransmit delay
    await api(app.baseUrl, `/simulator/sessions/${simId}/control`, 'POST', {
      side: 'B',
      rttMs: 20,
      packetLossPct: 0
    });
    const retxEdit = await api(app.baseUrl, `/simulator/sessions/${simId}/edit`, 'POST', {
      side: 'B',
      operation: 'MOVE',
      objectId: 'NET-OBJ-001',
      patch: { x: 220, y: 180 },
      forceDropPacket: true,
      dropPolicy: 'RETRANSMIT',
      maxRetransmissions: 2
    });
    // Note: forceDropPacket=true drops every attempt in deterministic test mode, falling back to queue after retries
    assert.equal(retxEdit.data.retransmissions, 2);
    assert.ok(retxEdit.data.metrics.userB.retransmissions >= 2);

    // 5. Real browser FPS telemetry updates peer's `browser_fps`
    await api(app.baseUrl, '/workspaces/WS_NETWORK_001/performance/telemetry', 'POST', {
      userId: 'USR_NET_A',
      simId,
      side: 'A',
      fps: 58.4,
      frame_time_ms: 17.12,
      object_count: 10,
      visible_object_count: 10
    });
    const afterTelemetry = await api(app.baseUrl, `/simulator/sessions/${simId}/metrics`);
    assert.equal(afterTelemetry.data.metrics.userA.browser_fps, 58.4);
    assert.equal(afterTelemetry.data.metrics.userA.fps_source, 'browser_telemetry');

    const perfSummary = await api(app.baseUrl, '/workspaces/WS_NETWORK_001/performance');
    assert.equal(perfSummary.data.live_browser_summary.samples, 1);
    assert.equal(perfSummary.data.live_browser_summary.avg_fps, 58.4);
  } finally {
    app.close();
  }
});

test('Regression 5 - Dataset Seeding: Full 23,136-event consistency and duplicate-free forced reseeding', () => {
  const db = createDatabase(':memory:');
  try {
    const res1 = seedDatabaseFromDataset(db);
    assert.equal(res1.seeded, true);
    assert.equal(res1.events, 23136);
    assert.equal(res1.historyEvents, 23136);
    assert.equal(res1.versions, 47);

    const ws = db.prepare("SELECT current_sequence_no FROM workspaces WHERE workspace_id = 'WS_TRACE_001'").get();
    assert.equal(ws.current_sequence_no, 23136);

    const samplesBefore = db.prepare('SELECT COUNT(*) AS cnt FROM network_scenario_samples').get().cnt;
    const perfBefore = db.prepare('SELECT COUNT(*) AS cnt FROM performance_telemetry').get().cnt;

    // Forced reseed must clear old rows cleanly and insert zero duplicates
    const res2 = seedDatabaseFromDataset(db, { force: true });
    assert.equal(res2.seeded, true);

    const samplesAfter = db.prepare('SELECT COUNT(*) AS cnt FROM network_scenario_samples').get().cnt;
    const perfAfter = db.prepare('SELECT COUNT(*) AS cnt FROM performance_telemetry').get().cnt;
    const eventsAfter = db.prepare('SELECT COUNT(*) AS cnt FROM canvas_events').get().cnt;

    assert.equal(samplesAfter, samplesBefore);
    assert.equal(perfAfter, perfBefore);
    assert.equal(eventsAfter, 23136);
  } finally {
    db.close();
  }
});

test('Regression 6 - Reliability & Security: FK enforcement, CORS allowlist, membership checks, input validation & multi-session presence', async () => {
  const app = await startTestApp({
    corsOrigins: ['http://allowed.example.com']
  });
  try {
    // 1. SQLite foreign_keys = ON
    const fkStatus = app.services.db.prepare('PRAGMA foreign_keys').get();
    assert.equal(fkStatus.foreign_keys, 1);

    // 2. CORS origin allowlist check
    const disallowedCors = await fetch(`${app.baseUrl}/api/health`, {
      headers: { Origin: 'http://evil.example.com' }
    });
    assert.equal(disallowedCors.status, 403);

    const allowedCors = await fetch(`${app.baseUrl}/api/health`, {
      headers: { Origin: 'http://allowed.example.com' }
    });
    assert.equal(allowedCors.status, 200);
    assert.equal(allowedCors.headers.get('access-control-allow-origin'), 'http://allowed.example.com');

    // 3. Create workspace & verify non-member gets 403 FORBIDDEN on REST and 4003 on WS
    const wsRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Secure Workspace',
      ownerUserId: 'OWNER_1',
      ownerDisplayName: 'Owner'
    });
    const wsId = wsRes.data.workspace.workspace_id;

    const outsiderOp = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'OUTSIDER',
      operation: 'CREATE_OBJECT',
      objectType: 'sticky_note',
      patch: { x: 10, y: 10 }
    });
    assert.equal(outsiderOp.status, 403);
    assert.equal(outsiderOp.data.code, 'FORBIDDEN');

    const outsiderWsCode = await new Promise((resolve) => {
      const ws = new WebSocket(`${app.wsUrl}?workspaceId=${wsId}&userId=OUTSIDER`);
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(outsiderWsCode, 4003);

    // 4. Input validation errors return 400 VALIDATION_ERROR
    const badOp = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'OWNER_1',
      operation: 'NOT_A_REAL_OP'
    });
    assert.equal(badOp.status, 400);
    assert.equal(badOp.data.code, 'VALIDATION_ERROR');

    const badColor = await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'OWNER_1',
      operation: 'CREATE_OBJECT',
      objectType: 'sticky_note',
      patch: { color_hex: 'not-hex' }
    });
    assert.equal(badColor.status, 400);

    // 5. Multi-session presence: OWNER_1 opens 2 tabs (sess1, sess2); closing sess1 keeps OWNER_1 online!
    await api(app.baseUrl, '/workspaces/join', 'POST', { workspaceId: wsId, userId: 'OBSERVER', displayName: 'Observer' });
    const observerConn = await connectWs(`${app.wsUrl}?workspaceId=${wsId}&userId=OBSERVER&sessionId=OBS_1`);
    await waitForMsg(observerConn.messages, (m) => m.type === 'init');

    const tab1 = await connectWs(`${app.wsUrl}?workspaceId=${wsId}&userId=OWNER_1&sessionId=TAB_1`);
    await waitForMsg(tab1.messages, (m) => m.type === 'init');
    const tab2 = await connectWs(`${app.wsUrl}?workspaceId=${wsId}&userId=OWNER_1&sessionId=TAB_2`);
    await waitForMsg(tab2.messages, (m) => m.type === 'init');

    const pres2Tabs = await api(app.baseUrl, `/workspaces/${wsId}/presence`);
    const ownerPres = pres2Tabs.data.presence.find((p) => p.user_id === 'OWNER_1');
    assert.equal(ownerPres.session_count, 2);
    assert.equal(ownerPres.connection_state, 'ONLINE');

    // Close TAB_1 -> OWNER_1 must STILL be ONLINE with session_count === 1, and NO presence:left emitted!
    tab1.ws.close();
    await new Promise((r) => tab1.ws.once('close', r));
    await new Promise((r) => setTimeout(r, 40));

    const pres1Tab = await api(app.baseUrl, `/workspaces/${wsId}/presence`);
    const ownerAfterTab1 = pres1Tab.data.presence.find((p) => p.user_id === 'OWNER_1');
    assert.ok(ownerAfterTab1);
    assert.equal(ownerAfterTab1.session_count, 1);
    assert.equal(ownerAfterTab1.connection_state, 'ONLINE');
    assert.equal(
      observerConn.messages.some((m) => m.type === 'presence:left' && m.userId === 'OWNER_1'),
      false
    );

    // Close TAB_2 -> NOW OWNER_1 leaves completely and presence:left is emitted!
    tab2.ws.close();
    await new Promise((r) => tab2.ws.once('close', r));
    const leftMsg = await waitForMsg(
      observerConn.messages,
      (m) => m.type === 'presence:left' && m.userId === 'OWNER_1'
    );
    assert.equal(leftMsg.userId, 'OWNER_1');

    observerConn.ws.close();
    await new Promise((r) => observerConn.ws.once('close', r));
  } finally {
    app.close();
  }
});
