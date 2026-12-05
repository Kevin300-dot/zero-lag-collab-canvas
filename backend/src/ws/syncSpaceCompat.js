import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import yWebSocketUtils from 'y-websocket/bin/utils';

const require = createRequire(import.meta.url);
const decoding = require('lib0/decoding');

const { setupWSConnection } = yWebSocketUtils;
const SAFE_ROOM = /^[A-Za-z0-9_-]{3,40}$/;
const boundAwarenessDocs = new WeakSet();

function extractAwarenessClientIds(data) {
  try {
    if (typeof data === 'string') return null;
    const bytes = Buffer.from(data);
    const decoder = decoding.createDecoder(bytes);
    const messageType = decoding.readVarUint(decoder);
    if (messageType !== 1) return null; // y-websocket messageSync is type 0 and stays immediate.
    const update = decoding.readVarUint8Array(decoder);
    const awarenessDecoder = decoding.createDecoder(update);
    const count = decoding.readVarUint(awarenessDecoder);
    if (!Number.isInteger(count) || count < 0 || count > 1000) return null;
    const ids = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(decoding.readVarUint(awarenessDecoder));
      decoding.readVarUint(awarenessDecoder); // clock
      decoding.readVarString(awarenessDecoder); // state JSON
    }
    return ids;
  } catch {
    return null;
  }
}

function installAdaptiveAwarenessSend(ws, workspaceId, doc, scheduler) {
  if (!scheduler || ws.__adaptiveAwarenessSendInstalled) return;
  const originalSend = ws.send.bind(ws);
  ws.__adaptiveAwarenessSendInstalled = true;
  ws.send = function adaptiveScheduledSend(data, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const ids = extractAwarenessClientIds(data);
    if (ids && ids.length) {
      scheduler.scheduleAwarenessPacket({
        workspaceId,
        socket: ws,
        doc,
        clientIds: ids,
        sendOriginal: (message, done) => originalSend(message, {}, done),
        callback: cb
      });
      return ws;
    }
    return originalSend(data, options, callback);
  };
}

function roomToWorkspaceId(roomId) {
  return `SYNC_${roomId.toUpperCase()}`;
}

function ensureRoomWorkspace(workspaceId, roomId, workspaceService, yjsManager) {
  if (workspaceService.getWorkspace(workspaceId)) return;
  workspaceService.createWorkspace({
    workspaceId,
    workspaceName: `SyncSpace room ${roomId}`,
    purpose: 'Room created automatically by the SyncSpace y-websocket provider',
    ownerUserId: `SYNC_OWNER_${roomId.toUpperCase()}`,
    ownerDisplayName: 'SyncSpace room owner'
  });
  // Workspace creation also primes the shared WSSharedDoc through the manager.
  yjsManager.getDoc(workspaceId);
}

function bindAwarenessToPresence(doc, workspaceId, services) {
  if (boundAwarenessDocs.has(doc)) return;
  boundAwarenessDocs.add(doc);
  const { workspaceService, presenceService } = services;
  const clientActors = new Map();

  doc.awareness.on('update', ({ added, updated, removed }) => {
    const states = doc.awareness.getStates();
    for (const clientId of [...added, ...updated]) {
      const state = states.get(clientId);
      const profile = state?.user;
      if (!profile || (!profile.name && !profile.id)) continue;
      const userId = String(profile.id || `SYNC_${workspaceId}_${clientId}`);
      const displayName = String(profile.name || userId).slice(0, 40);
      const colorHex = typeof profile.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(profile.color)
        ? profile.color : '#7C5CFF';
      const sessionId = `YWS_${clientId}`;

      try {
        workspaceService.joinWorkspace({
          workspaceId,
          userId,
          displayName,
          role: 'editor'
        });
        workspaceService.upsertUser({ userId, displayName, role: 'editor', colorHex });
        if (!clientActors.has(clientId)) {
          presenceService.join(workspaceId, { userId, sessionId });
        }
        clientActors.set(clientId, { userId, sessionId });

        if (state.cursor && Number.isFinite(Number(state.cursor.x)) && Number.isFinite(Number(state.cursor.y))) {
          presenceService.updateCursor(workspaceId, userId, {
            cursorX: Number(state.cursor.x),
            cursorY: Number(state.cursor.y),
            sessionId
          });
        }
        if (state.selected !== undefined) {
          presenceService.selectObject(workspaceId, userId, state.selected || null, sessionId);
        }
      } catch (err) {
        console.error('[syncspace-ws] awareness/presence update failed:', err.message);
      }
    }

    for (const clientId of removed) {
      const actor = clientActors.get(clientId);
      if (!actor) continue;
      presenceService.leave(workspaceId, actor.userId, actor.sessionId);
      clientActors.delete(clientId);
    }
  });
}

/**
 * Adds the standard y-websocket room protocol used by SyncSpace's existing
 * WebsocketProvider. The original JSON protocol remains available at `/ws`.
 * Room names are mapped to backend workspaces (SYNC_<ROOM>) and share the
 * same WSSharedDoc instance used by YjsWorkspaceManager and SQLite persistence.
 */
export function attachSyncSpaceWebSocketCompatibility(httpServer, services) {
  const { workspaceService, yjsManager, syncScheduler } = services;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 10 * 1024 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }

    // `/ws` belongs to the backend's existing JSON WebSocket API.
    if (pathname === '/ws') return;
    const match = pathname.match(/^\/([A-Za-z0-9_-]{3,40})\/?$/);
    if (!match || !SAFE_ROOM.test(match[1])) return;

    const roomId = match[1];
    const workspaceId = roomToWorkspaceId(roomId);

    try {
      ensureRoomWorkspace(workspaceId, roomId, workspaceService, yjsManager);
    } catch (err) {
      socket.destroy();
      console.error('[syncspace-ws] room bootstrap failed:', err.message);
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      try {
        const doc = yjsManager.getDoc(workspaceId);
        bindAwarenessToPresence(doc, workspaceId, services);
        // Cursor/awareness frames are coalesced adaptively; binary Yjs document sync remains immediate.
        installAdaptiveAwarenessSend(ws, workspaceId, doc, syncScheduler);
        // setupWSConnection uses y-websocket's binary sync + awareness protocol.
        // getDoc() above has already registered this exact shared document.
        setupWSConnection(ws, req, { docName: workspaceId, gc: true });
      } catch (err) {
        console.error('[syncspace-ws] connection setup failed:', err.message);
        ws.close(1011, 'Collaboration setup failed');
      }
    });
  });

  return wss;
}
