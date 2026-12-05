import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createStudioApp } from '../src/app.js';
import * as YBrowser from 'yjs';
import { WebsocketProvider } from 'y-websocket';

const waitForSync = (provider, timeoutMs = 5000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Timed out waiting for y-websocket sync')), timeoutMs);
  provider.on('sync', (synced) => {
    if (synced) { clearTimeout(timer); resolve(); }
  });
});

const tick = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

test('SyncSpace y-websocket provider shares the frontend schema and persists it through backend services', async () => {
  const app = createStudioApp({ dbPath: ':memory:', seed: false, corsOrigins: ['*'], autosaveDebounceMs: 50 });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const port = app.server.address().port;
  const url = `ws://127.0.0.1:${port}`;
  const room = 'compat123';
  const docA = new YBrowser.Doc();
  const docB = new YBrowser.Doc();
  const providerA = new WebsocketProvider(url, room, docA, { disableBc: true });
  const providerB = new WebsocketProvider(url, room, docB, { disableBc: true });
  providerA.awareness.setLocalStateField('user', { id: 'USR_SYNC_A', name: 'Alice', color: '#7c5cff' });
  providerB.awareness.setLocalStateField('user', { id: 'USR_SYNC_B', name: 'Bob', color: '#ff4d6d' });

  try {
    await Promise.all([waitForSync(providerA), waitForSync(providerB)]);
    const item = new YBrowser.Map();
    const text = new YBrowser.Text();
    item.set('type', 'note');
    item.set('x', 120);
    item.set('y', 80);
    item.set('w', 170);
    item.set('h', 110);
    item.set('color', '#ffd84d');
    item.set('text', text);
    docA.getMap('items').set('NOTE_COMPAT_1', item);
    text.insert(0, 'Backend integrated');
    await tick(400);

    assert.equal(docB.getMap('items').get('NOTE_COMPAT_1')?.get('text')?.toString(), 'Backend integrated');

    docA.getArray('log').push([{
      id: 'TEST_LOG_1', client: docA.clientID, n: 1, seen: {}, name: 'Alice', color: '#7c5cff',
      offline: false, time: Date.now(), target: 'NOTE_COMPAT_1', label: 'note "Backend integrated"',
      field: 'created', from: null, to: null
    }]);
    await tick(500);

    const workspaceId = 'SYNC_COMPAT123';
    const objectRow = app.services.db.prepare('SELECT object_id, object_type, text FROM canvas_objects WHERE workspace_id = ? AND object_id = ?').get(workspaceId, 'NOTE_COMPAT_1');
    assert.ok(objectRow, 'frontend item should be projected into SQLite canvas_objects');
    assert.equal(objectRow.object_type, 'sticky_note');
    assert.equal(objectRow.text, 'Backend integrated');
    const eventRow = app.services.db.prepare('SELECT event_id FROM canvas_events WHERE workspace_id = ? AND session_id = ?').get(workspaceId, 'SYNCSPACE_LOG:TEST_LOG_1');
    assert.ok(eventRow, 'frontend log entry should reach backend canvas_events');

    providerA.disconnect(); providerB.disconnect();
    providerA.destroy(); providerB.destroy();
    docA.destroy(); docB.destroy();
    app.close();
  } catch (error) {
    providerA.destroy(); providerB.destroy();
    docA.destroy(); docB.destroy();
    app.close();
    throw error;
  }
});
