import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Y = require('yjs');
import { createStudioApp } from '../src/app.js';

function startTestApp() {
  const studio = createStudioApp({ dbPath: ':memory:', seed: false, autosaveDebounceMs: 50 });
  return new Promise((resolve) => {
    studio.server.listen(0, '127.0.0.1', () => {
      resolve({ ...studio, baseUrl: `http://127.0.0.1:${studio.server.address().port}` });
    });
  });
}

async function api(baseUrl, pathname, method = 'GET', body = null) {
  const res = await fetch(`${baseUrl}/api${pathname}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

const b64 = (u) => Buffer.from(u).toString('base64');

async function setup(app) {
  const ws = await api(app.baseUrl, '/workspaces', 'POST', {
    workspaceName: 'Yjs path', ownerUserId: 'ALICE', ownerDisplayName: 'Alice'
  });
  const id = ws.data.workspace.workspace_id;
  await api(app.baseUrl, '/workspaces/join', 'POST', { workspaceId: id, userId: 'BOB', displayName: 'Bob' });
  return id;
}

async function replica(app, id) {
  const state = await api(app.baseUrl, `/workspaces/${id}/yjs/state`);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, new Uint8Array(Buffer.from(state.data.updateB64, 'base64')));
  const out = { doc, updates: [] };
  doc.on('update', (u, origin) => { if (origin !== 'remote') out.updates.push(u); });
  return out;
}

const send = (app, id, userId, update, meta = {}) =>
  api(app.baseUrl, `/workspaces/${id}/yjs/sync`, 'POST', { userId, updateB64: b64(update), meta });

test('Yjs path - personal undo never deletes an object another user edited via raw Yjs updates', async () => {
  const app = await startTestApp();
  try {
    const id = await setup(app);
    await api(app.baseUrl, `/workspaces/${id}/operations`, 'POST', {
      userId: 'ALICE', operation: 'CREATE_OBJECT', objectId: 'O1', objectType: 'sticky_note',
      patch: { x: 1, y: 1, text: 'shared', color_hex: '#BFDBFE' }
    });
    const bob = await replica(app, id);
    bob.doc.getMap('objects').get('O1').set('text', 'bob raw edit');
    await send(app, id, 'BOB', bob.updates[0]);

    const undo = await api(app.baseUrl, `/workspaces/${id}/undo`, 'POST', { userId: 'ALICE' });
    assert.equal(undo.data.success, false);
    assert.equal(undo.data.reason, 'protected_other_users_work');
    const o1 = (await api(app.baseUrl, `/workspaces/${id}/objects`)).data.objects.find((o) => o.object_id === 'O1');
    assert.ok(o1, 'O1 must survive');
    assert.equal(o1.text, 'bob raw edit');
  } finally { app.close(); }
});

test('Yjs path - concurrent same-property raw edits raise a conflict (both arrival orders); independent props auto-merge', async () => {
  for (let i = 0; i < 6; i++) { // random Yjs client ids => cover both integration orders
    const app = await startTestApp();
    try {
      const id = await setup(app);
      await api(app.baseUrl, `/workspaces/${id}/operations`, 'POST', {
        userId: 'ALICE', operation: 'CREATE_OBJECT', objectId: 'C1', objectType: 'sticky_note',
        patch: { x: 1, y: 1, text: 'base', color_hex: '#BFDBFE' }
      });
      const a = await replica(app, id);
      const b = await replica(app, id);
      a.doc.getMap('objects').get('C1').set('text', 'alice text');
      a.doc.getMap('objects').get('C1').set('color_hex', '#111111');
      b.doc.getMap('objects').get('C1').set('text', 'bob text');

      await send(app, id, 'ALICE', Y.mergeUpdates(a.updates));
      await send(app, id, 'BOB', Y.mergeUpdates(b.updates));

      const conflicts = (await api(app.baseUrl, `/workspaces/${id}/conflicts`)).data.conflicts.filter((c) => c.object_id === 'C1');
      const text = conflicts.find((c) => c.property_a === 'text' && c.property_b === 'text');
      assert.ok(text, 'same-property concurrent edit must be recorded');
      assert.equal(text.status, 'OPEN');
      assert.deepEqual([text.user_a_id, text.user_b_id].sort(), ['ALICE', 'BOB']);
      assert.ok(!conflicts.some((c) => c.status === 'OPEN' && c.property_a === 'color_hex'), 'independent color edit must not need review');
    } finally { app.close(); }
  }
});

test('Yjs path - sequential edits by different users are not flagged as conflicts', async () => {
  const app = await startTestApp();
  try {
    const id = await setup(app);
    await api(app.baseUrl, `/workspaces/${id}/operations`, 'POST', {
      userId: 'ALICE', operation: 'CREATE_OBJECT', objectId: 'S1', objectType: 'sticky_note',
      patch: { x: 1, y: 1, text: 'base', color_hex: '#BFDBFE' }
    });
    const a = await replica(app, id);
    a.doc.getMap('objects').get('S1').set('text', 'alice');
    await send(app, id, 'ALICE', a.updates[0]);

    const b = await replica(app, id); // Bob joins AFTER seeing Alice's edit
    b.doc.getMap('objects').get('S1').set('text', 'bob after alice');
    await send(app, id, 'BOB', b.updates[0]);

    const conflicts = (await api(app.baseUrl, `/workspaces/${id}/conflicts`)).data.conflicts.filter((c) => c.object_id === 'S1');
    assert.equal(conflicts.length, 0);
  } finally { app.close(); }
});
