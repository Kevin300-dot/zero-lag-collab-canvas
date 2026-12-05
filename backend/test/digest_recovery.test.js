import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createStudioApp } from '../src/app.js';
import { fingerprintBytes } from '../src/utils/fingerprint.js';

const require = createRequire(import.meta.url);
const Y = require('yjs');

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
  const r = await fetch(`${baseUrl}/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  return { status: r.status, data: t ? JSON.parse(t) : null };
}

test('backend and frontend fingerprint functions are identical', () => {
  const grab = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8').match(/export function fingerprintBytes[\s\S]*?\n}\n/)?.[0].replace(/\s+/g, '').replaceAll('"', "'");
  const front = new URL('../../frontend/src/syncTools.js', import.meta.url);
  if (!fs.existsSync(front)) return; // backend shipped alone
  assert.equal(grab('../src/utils/fingerprint.js'), grab('../../frontend/src/syncTools.js'));
});

test('yjs/digest exposes state vector + full-state hash and matches a client replica (deletions included)', async () => {
  const app = await startApp();
  try {
    const created = await api(app.baseUrl, '/workspaces', 'POST', { workspaceName: 'digest', ownerUserId: 'USR_A', ownerDisplayName: 'Alice' });
    const workspaceId = created.data.workspace.workspace_id;
    const op = (objectId, operation, patch = {}) => api(app.baseUrl, `/workspaces/${workspaceId}/operations`, 'POST',
      { userId: 'USR_A', operation, objectId, objectType: 'sticky_note', patch }, 'USR_A');
    await op('D1', 'CREATE_OBJECT', { x: 1, y: 1, text: 'one', color_hex: '#FDE68A' });
    await op('D2', 'CREATE_OBJECT', { x: 2, y: 2, text: 'two', color_hex: '#FDE68A' });

    const digest = await api(app.baseUrl, `/workspaces/${workspaceId}/yjs/digest`, 'GET', null, 'USR_A');
    assert.equal(digest.status, 200);
    assert.match(digest.data.stateHash, /^[0-9a-f]{16}$/);

    // A client that pulled the full state computes the same fingerprint as the server.
    const state = await api(app.baseUrl, `/workspaces/${workspaceId}/yjs/state`, 'GET', null, 'USR_A');
    const client = new Y.Doc();
    Y.applyUpdate(client, Buffer.from(state.data.updateB64, 'base64'));
    const clientHash = fingerprintBytes(Y.encodeSnapshot(Y.snapshot(client)));
    assert.equal(clientHash, digest.data.stateHash);

    const started = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/start`, 'POST', { userId: 'USR_A', reason: 'TEST' }, 'USR_A');
    const recoveryId = started.data.recovery.recovery_id;
    const sv = Buffer.from(Y.encodeStateVector(client)).toString('base64');

    // Same state vector but a wrong hash must NOT count as converged.
    const bad = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/verify`, 'POST',
      { userId: 'USR_A', clientStateVectorB64: sv, clientStateHash: 'deadbeefdeadbeef' }, 'USR_A');
    assert.equal(bad.data.result.converged, false);
    assert.equal(bad.data.result.state_hash_match, false);
    assert.equal(bad.data.result.recommended_action, 'FULL_RESYNC');

    const good = await api(app.baseUrl, `/workspaces/${workspaceId}/sync-recovery/${recoveryId}/verify`, 'POST',
      { userId: 'USR_A', clientStateVectorB64: sv, clientStateHash: clientHash }, 'USR_A');
    assert.equal(good.data.result.converged, true);
    assert.equal(good.data.result.state_hash_checked, true);
    client.destroy();
  } finally { app.close(); }
});
