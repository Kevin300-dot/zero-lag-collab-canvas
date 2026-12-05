import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Y = require('yjs');
import { createStudioApp } from '../src/app.js';

function startTestApp(opts = {}) {
  const studio = createStudioApp({
    dbPath: opts.dbPath || ':memory:',
    seed: opts.seed ?? true,
    maxTraceEvents: opts.maxTraceEvents ?? null,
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

async function api(baseUrl, pathname, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}/api${pathname}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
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
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for WebSocket message. Received: ${JSON.stringify(messages.map((m) => m.type))}`);
}

test('1-3, 9-11: Collaborative Canvas, Workspace Sharing, Real-time WS Presence, Viewport Culling & Telemetry', async () => {
  const app = await startTestApp({ seed: false });
  try {
    // Create workspace & invite teammate
    const createRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Design Sprint Board',
      ownerUserId: 'USR_ALICE',
      ownerDisplayName: 'Alice'
    });
    assert.equal(createRes.status, 201);
    const wsId = createRes.data.workspace.workspace_id;

    const invRes = await api(app.baseUrl, `/workspaces/${wsId}/invites`, 'POST', {
      invitedByUserId: 'USR_ALICE',
      inviteeAlias: 'bob'
    });
    assert.equal(invRes.status, 201);
    assert.ok(invRes.data.invite.invite_token.startsWith('INV-TOKEN-'));

    const joinRes = await api(app.baseUrl, '/workspaces/join', 'POST', {
      inviteToken: invRes.data.invite.invite_token,
      userId: 'USR_BOB',
      displayName: 'Bob'
    });
    assert.equal(joinRes.status, 200);
    assert.equal(joinRes.data.workspace.members.length, 2);

    // Connect Alice & Bob over WebSocket
    const aliceConn = await connectWs(`${app.wsUrl}?workspaceId=${wsId}&userId=USR_ALICE`);
    const bobConn = await connectWs(`${app.wsUrl}?workspaceId=${wsId}&userId=USR_BOB`);

    await waitForMsg(aliceConn.messages, (m) => m.type === 'init');
    await waitForMsg(bobConn.messages, (m) => m.type === 'init');

    // Alice creates sticky note + rectangle + connector via WS
    aliceConn.ws.send(JSON.stringify({
      type: 'canvas:op',
      operation: 'CREATE_OBJECT',
      objectId: 'OBJ-A1',
      objectType: 'sticky_note',
      patch: { x: 100, y: 120, width: 180, height: 110, text: 'Idea 1', color_hex: '#FDE68A' }
    }));

    const bobSawCreate = await waitForMsg(
      bobConn.messages,
      (m) => m.type === 'canvas:operation' && m.object?.object_id === 'OBJ-A1'
    );
    assert.equal(bobSawCreate.object.text, 'Idea 1');

    // Alice moves cursor & selects OBJ-A1 -> Bob sees live presence
    aliceConn.ws.send(JSON.stringify({ type: 'presence:cursor', cursorX: 245, cursorY: 310 }));
    aliceConn.ws.send(JSON.stringify({ type: 'presence:select', selectedObjectId: 'OBJ-A1' }));

    const cursorMsg = await waitForMsg(bobConn.messages, (m) => m.type === 'presence:cursor' && m.userId === 'USR_ALICE');
    assert.equal(cursorMsg.cursor_x, 245);
    const selectMsg = await waitForMsg(bobConn.messages, (m) => m.type === 'presence:selection' && m.userId === 'USR_ALICE');
    assert.equal(selectMsg.selected_object_id, 'OBJ-A1');

    // Create far-away object & verify viewport culling
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_BOB',
      operation: 'CREATE_OBJECT',
      objectId: 'OBJ-FAR',
      objectType: 'rectangle',
      patch: { x: 5000, y: 5000, width: 140, height: 100, text: 'Offscreen' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_BOB',
      operation: 'CONNECT',
      objectId: 'OBJ-CONN',
      patch: { source_object_id: 'OBJ-A1', target_object_id: 'OBJ-FAR', x: 100, y: 120 }
    });

    const culled = await api(app.baseUrl, `/workspaces/${wsId}/objects?minX=0&minY=0&maxX=1000&maxY=1000`);
    assert.equal(culled.data.activeCount, 3);
    assert.equal(culled.data.returnedCount, 2); // OBJ-FAR culled out!

    // Record real browser performance telemetry
    const perfRes = await api(app.baseUrl, `/workspaces/${wsId}/performance/telemetry`, 'POST', {
      object_count: 3,
      visible_object_count: 2,
      concurrent_users: 2,
      frame_time_ms: 16.6,
      fps: 60,
      userId: 'USR_ALICE'
    });
    assert.equal(perfRes.status, 201);
    assert.equal(perfRes.data.target_60fps_met, true);
    assert.equal(perfRes.data.source_origin, 'live_browser');

    aliceConn.ws.close();
    bobConn.ws.close();
    await Promise.all([
      new Promise((r) => aliceConn.ws.once('close', r)),
      new Promise((r) => bobConn.ws.once('close', r))
    ]);
  } finally {
    app.close();
  }
});

test('6-7: Yjs CRDT Convergence & Personal Undo/Redo Isolation', async () => {
  const app = await startTestApp({ seed: false });
  try {
    const wsRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Undo Isolation Lab',
      ownerUserId: 'USR_A',
      ownerDisplayName: 'Alice'
    });
    const wsId = wsRes.data.workspace.workspace_id;

    // Bob joins workspace as member
    await api(app.baseUrl, '/workspaces/join', 'POST', {
      workspaceId: wsId,
      userId: 'USR_B',
      displayName: 'Bob'
    });

    // Alice creates Note A, Bob creates Note B
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_A',
      operation: 'CREATE_OBJECT',
      objectId: 'NOTE-A',
      objectType: 'sticky_note',
      patch: { x: 50, y: 50, text: 'Alice v1', color_hex: '#FDE68A' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_B',
      operation: 'CREATE_OBJECT',
      objectId: 'NOTE-B',
      objectType: 'sticky_note',
      patch: { x: 300, y: 50, text: 'Bob v1', color_hex: '#BFDBFE' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_A',
      operation: 'UPDATE_TEXT',
      objectId: 'NOTE-A',
      patch: { text: 'Alice v2' }
    });
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_B',
      operation: 'UPDATE_TEXT',
      objectId: 'NOTE-B',
      patch: { text: 'Bob v2' }
    });

    // Alice clicks UNDO -> ONLY NOTE-A reverts to 'Alice v1', NOTE-B remains 'Bob v2'!
    const undoA = await api(app.baseUrl, `/workspaces/${wsId}/undo`, 'POST', { userId: 'USR_A' });
    assert.equal(undoA.data.success, true);

    const objsAfterUndo = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    const noteA = objsAfterUndo.data.objects.find((o) => o.object_id === 'NOTE-A');
    const noteB = objsAfterUndo.data.objects.find((o) => o.object_id === 'NOTE-B');
    assert.equal(noteA.text, 'Alice v1');
    assert.equal(noteB.text, 'Bob v2');

    // Alice clicks REDO -> NOTE-A goes back to 'Alice v2'
    const redoA = await api(app.baseUrl, `/workspaces/${wsId}/redo`, 'POST', { userId: 'USR_A' });
    assert.equal(redoA.data.success, true);
    const objsAfterRedo = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    assert.equal(objsAfterRedo.data.objects.find((o) => o.object_id === 'NOTE-A').text, 'Alice v2');

    // Also verify Yjs binary sync roundtrip with an independent client Y.Doc replica
    const clientDoc = new Y.Doc();
    const stateRes = await api(app.baseUrl, `/workspaces/${wsId}/yjs/state`);
    Y.applyUpdate(clientDoc, new Uint8Array(Buffer.from(stateRes.data.updateB64, 'base64')));
    assert.equal(clientDoc.getMap('objects').get('NOTE-A').get('text'), 'Alice v2');
    assert.equal(clientDoc.getMap('objects').get('NOTE-B').get('text'), 'Bob v2');
  } finally {
    app.close();
  }
});

test('4-5, 8, 10: Offline Editing, Auto-Sync Flush, Connection Status & SQLite Persistence Across Reload', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-web-03-'));
  const dbPath = path.join(tmpDir, 'persist.sqlite');

  const app1 = await startTestApp({ dbPath, seed: false });
  let wsId;
  try {
    const wsRes = await api(app1.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Offline Persistence Test',
      ownerUserId: 'USR_OFF',
      ownerDisplayName: 'OfflineUser'
    });
    wsId = wsRes.data.workspace.workspace_id;

    // Go offline and queue 2 edits
    await api(app1.baseUrl, `/workspaces/${wsId}/connection-state`, 'POST', {
      userId: 'USR_OFF',
      state: 'OFFLINE',
      reason: 'wifi_drop'
    });

    const q1 = await api(app1.baseUrl, `/workspaces/${wsId}/offline/queue`, 'POST', {
      userId: 'USR_OFF',
      operation: 'CREATE_OBJECT',
      objectId: 'OFF-OBJ-1',
      objectType: 'sticky_note',
      patch: { x: 120, y: 140, text: 'Created Offline' }
    });
    assert.equal(q1.data.pending_queue_count, 1);

    const q2 = await api(app1.baseUrl, `/workspaces/${wsId}/offline/queue`, 'POST', {
      userId: 'USR_OFF',
      operation: 'CHANGE_COLOR',
      objectId: 'OFF-OBJ-1',
      patch: { color_hex: '#A7F3D0' }
    });
    assert.equal(q2.data.pending_queue_count, 2);

    // Reconnect and flush offline queue
    const flushRes = await api(app1.baseUrl, `/workspaces/${wsId}/offline/flush`, 'POST', {
      userId: 'USR_OFF',
      networkMetrics: { rttMs: 25, jitterMs: 3 }
    });
    assert.equal(flushRes.data.flushed_count, 2);
    assert.equal(flushRes.data.final_state, 'ONLINE');

    // Verify recovery state
    const recRes = await api(app1.baseUrl, `/workspaces/${wsId}/persistence/recover`);
    assert.equal(recRes.data.activeCount, 1);
    assert.equal(recRes.data.objects[0].color_hex, '#A7F3D0');
  } finally {
    app1.close();
  }

  // Reopen a brand new app instance pointing to the same SQLite DB -> verify persistence survived restart!
  const app2 = await startTestApp({ dbPath, seed: false });
  try {
    const recovered = await api(app2.baseUrl, `/workspaces/${wsId}/objects`);
    assert.equal(recovered.data.activeCount, 1);
    assert.equal(recovered.data.objects[0].text, 'Created Offline');
    assert.equal(recovered.data.objects[0].color_hex, '#A7F3D0');
  } finally {
    app2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12: Semantic Conflict Detector + Inspector (True Conflicts, Auto-Merge, Sequential, & Dataset 100 Scenarios)', async () => {
  const app = await startTestApp({ seed: true });
  try {
    // Verify dataset-seeded WS_CONFLICT_001 scenarios exist
    const seededConflicts = await api(app.baseUrl, '/workspaces/WS_CONFLICT_001/conflicts?status=OPEN');
    assert.ok(seededConflicts.data.count > 0);

    // Live scenario 1: Concurrent offline edits to SAME property (text) -> REVIEW_REQUIRED
    await api(app.baseUrl, '/workspaces/WS_CONFLICT_001/operations', 'POST', {
      userId: 'USR_CONFLICT_A',
      operation: 'UPDATE_TEXT',
      objectId: 'CF-OBJ-001',
      patch: { text: 'Version from Nila' },
      isOffline: true,
      connectionState: 'OFFLINE',
      causalParentEventIds: []
    });
    const opB = await api(app.baseUrl, '/workspaces/WS_CONFLICT_001/operations', 'POST', {
      userId: 'USR_CONFLICT_B',
      operation: 'UPDATE_TEXT',
      objectId: 'CF-OBJ-001',
      patch: { text: 'Version from Kavin' },
      isOffline: true,
      connectionState: 'OFFLINE',
      causalParentEventIds: []
    });

    assert.equal(opB.data.conflictAnalysis.conflictDetected, true);
    assert.equal(opB.data.conflictAnalysis.detectorResult, 'REVIEW_REQUIRED');
    assert.equal(opB.data.conflictAnalysis.category, 'same_text_property');
    const conflictId = opB.data.conflictAnalysis.conflict.conflict_id;

    // Inspect conflict details
    const inspectRes = await api(app.baseUrl, `/conflicts/${conflictId}`);
    assert.equal(inspectRes.data.conflict.user_a_offline, 1);
    assert.equal(inspectRes.data.conflict.user_b_offline, 1);
    assert.ok(inspectRes.data.conflict.resolution_options.some((o) => o.strategy === 'MERGE_BOTH'));

    // Resolve via Inspector -> MERGE_BOTH converges Yjs object text
    const resolveRes = await api(app.baseUrl, `/conflicts/${conflictId}/resolve`, 'POST', {
      resolvedByUserId: 'USR_CONFLICT_A',
      strategy: 'MERGE_BOTH'
    });
    assert.equal(resolveRes.data.conflict.status, 'RESOLVED');

    const objs = await api(app.baseUrl, '/workspaces/WS_CONFLICT_001/objects');
    const obj = objs.data.objects.find((o) => o.object_id === 'CF-OBJ-001');
    assert.ok(obj.text.includes('Version from Nila') && obj.text.includes('Version from Kavin'));

    // Live scenario 2: Independent properties (text vs color_hex) -> AUTO_MERGE (no conflict)
    const pairAuto = await api(app.baseUrl, '/conflicts/analyze', 'POST', {
      eventA: { user_id: 'U1', object_id: 'O1', operation: 'UPDATE_TEXT', property_changed: 'text' },
      eventB: { user_id: 'U2', object_id: 'O1', operation: 'CHANGE_COLOR', property_changed: 'color_hex' },
      isCausallyOrdered: false
    });
    assert.equal(pairAuto.data.analysis.conflictDetected, false);
    assert.equal(pairAuto.data.analysis.detectorResult, 'AUTO_MERGE');

    // Live scenario 3: Sequential causal edit -> NO_CONCURRENT_CONFLICT
    const pairSeq = await api(app.baseUrl, '/conflicts/analyze', 'POST', {
      eventA: { user_id: 'U1', object_id: 'O1', operation: 'MOVE', property_changed: 'position' },
      eventB: { user_id: 'U2', object_id: 'O1', operation: 'MOVE', property_changed: 'position' },
      isCausallyOrdered: true
    });
    assert.equal(pairSeq.data.analysis.conflictDetected, false);
    assert.equal(pairSeq.data.analysis.detectorResult, 'NO_CONCURRENT_CONFLICT');
  } finally {
    app.close();
  }
});

test('13: Network Disruption Simulator (Side-by-Side A/B Disconnect, Artificial Delay, Reconnect Flush & Live Metrics)', async () => {
  const app = await startTestApp({ seed: true });
  try {
    const scenarios = await api(app.baseUrl, '/simulator/scenarios');
    assert.equal(scenarios.data.scenarios.length, 9);

    const simRes = await api(app.baseUrl, '/simulator/sessions', 'POST', {
      workspaceId: 'WS_NETWORK_001',
      userAId: 'USR_NET_A',
      userBId: 'USR_NET_B',
      scenarioId: 'NS-REAL-HIGH-LATENCY'
    });
    assert.equal(simRes.status, 201);
    const simId = simRes.data.session.sim_id;

    // Disconnect User A
    const discA = await api(app.baseUrl, `/simulator/sessions/${simId}/control`, 'POST', {
      side: 'A',
      action: 'DISCONNECT'
    });
    assert.equal(discA.data.metrics.userA.connection_state, 'OFFLINE');
    assert.equal(discA.data.metrics.userB.connection_state, 'ONLINE');

    // User A makes offline edit -> pending_updates increments
    const editA = await api(app.baseUrl, `/simulator/sessions/${simId}/edit`, 'POST', {
      side: 'A',
      operation: 'UPDATE_TEXT',
      objectId: 'NET-OBJ-001',
      patch: { text: 'Edited while User A offline' }
    });
    assert.equal(editA.data.mode, 'OFFLINE_QUEUED');
    assert.equal(editA.data.metrics.userA.pending_updates, 1);

    // User B makes online edit with artificial delay
    await api(app.baseUrl, `/simulator/sessions/${simId}/control`, 'POST', {
      side: 'B',
      rttMs: 40,
      jitterMs: 5
    });
    const editB = await api(app.baseUrl, `/simulator/sessions/${simId}/edit`, 'POST', {
      side: 'B',
      operation: 'CHANGE_COLOR',
      objectId: 'NET-OBJ-001',
      patch: { color_hex: '#BBF7D0' },
      applyArtificialDelay: true
    });
    assert.equal(editB.data.mode, 'ONLINE_DELIVERED');
    assert.ok(editB.data.metrics.userB.sync_delay_ms >= 30);

    // Reconnect User A -> flushes queue, converges board, pending_updates drops to 0
    const recA = await api(app.baseUrl, `/simulator/sessions/${simId}/control`, 'POST', {
      side: 'A',
      action: 'RECONNECT'
    });
    assert.equal(recA.data.reconnectFlush.flushed_count, 1);
    assert.equal(recA.data.metrics.userA.pending_updates, 0);
    assert.equal(recA.data.metrics.userA.connection_state, 'ONLINE');

    const objs = await api(app.baseUrl, '/workspaces/WS_NETWORK_001/objects');
    const netObj = objs.data.objects.find((o) => o.object_id === 'NET-OBJ-001');
    assert.equal(netObj.text, 'Edited while User A offline');
    assert.equal(netObj.color_hex, '#BBF7D0');
  } finally {
    app.close();
  }
});

test('14: Time-Travel Board History (Timeline, Preview, Diff & Non-Destructive Forward Restore)', async () => {
  const app = await startTestApp({ seed: false });
  try {
    const wsRes = await api(app.baseUrl, '/workspaces', 'POST', {
      workspaceName: 'Time Travel Board',
      ownerUserId: 'USR_T1',
      ownerDisplayName: 'Aarav'
    });
    const wsId = wsRes.data.workspace.workspace_id;

    // Step 1: create card
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_T1',
      operation: 'CREATE_OBJECT',
      objectId: 'TT-1',
      objectType: 'sticky_note',
      patch: { x: 100, y: 100, text: 'Initial Text', color_hex: '#FDE68A' }
    });
    // Step 2: move + update text
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_T1',
      operation: 'UPDATE_TEXT',
      objectId: 'TT-1',
      patch: { text: 'Mutated Text' }
    });
    // Step 3: delete card
    await api(app.baseUrl, `/workspaces/${wsId}/operations`, 'POST', {
      userId: 'USR_T1',
      operation: 'DELETE',
      objectId: 'TT-1'
    });

    // Timeline has 3 coloured history events
    const timeline = await api(app.baseUrl, `/workspaces/${wsId}/history/timeline`);
    assert.equal(timeline.data.total_events, 3);
    assert.ok(timeline.data.events[0].user_color_hex.startsWith('#'));

    // Preview at sequence 1 -> TT-1 exists with 'Initial Text'
    const preview1 = await api(app.baseUrl, `/workspaces/${wsId}/history/preview?sequenceNo=1`);
    assert.equal(preview1.data.active_objects.length, 1);
    assert.equal(preview1.data.active_objects[0].text, 'Initial Text');

    // Diff between seq 1 and seq 3 -> TT-1 removed
    const diff = await api(app.baseUrl, `/workspaces/${wsId}/history/diff?fromSeq=1&toSeq=3`);
    assert.equal(diff.data.summary.removed_count, 1);

    // Non-destructive restore to sequence 1
    const restore = await api(app.baseUrl, `/workspaces/${wsId}/history/restore`, 'POST', {
      targetSequenceNo: 1,
      userId: 'USR_T1'
    });
    assert.equal(restore.data.restored, true);
    assert.equal(restore.data.history_preserved, true);

    // Live board now matches sequence 1 ('Initial Text', active) AND history still has >= 3 prior events + new forward version!
    const liveObjs = await api(app.baseUrl, `/workspaces/${wsId}/objects`);
    assert.equal(liveObjs.data.activeCount, 1);
    assert.equal(liveObjs.data.objects[0].text, 'Initial Text');

    const timelineAfter = await api(app.baseUrl, `/workspaces/${wsId}/history/timeline`);
    assert.ok(timelineAfter.data.total_events > 3);
    const versions = await api(app.baseUrl, `/workspaces/${wsId}/history/versions`);
    assert.ok(versions.data.versions.some((v) => v.snapshot_origin === 'forward_restore'));
  } finally {
    app.close();
  }
});
