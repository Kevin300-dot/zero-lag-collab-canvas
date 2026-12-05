# COLLABSPACE Performance Features — Backend Contract

The three headline differentiators in this version are:

1. Adaptive Sync Scheduler
2. Network-Aware Performance Optimiser
3. Intelligent Sync Recovery Engine

All write requests below require a workspace member. Supply `userId` in the body or `x-user-id` header.

## 1. Adaptive Sync Scheduler

### Design guarantees

- Yjs document updates and canvas operations remain immediate.
- Standard y-websocket message type `0` (document sync) is not delayed.
- Standard y-websocket message type `1` (awareness) is coalesced per receiving socket.
- Cursor/selection events in the JSON WebSocket channel are coalesced by user/session.
- Non-critical telemetry/diagnostics are batched.

### Read scheduler status

`GET /api/workspaces/:workspaceId/sync-scheduler/status`

Example response shape:

```json
{
  "workspace_id": "SYNC_ROOM123",
  "policy": {
    "mode": "BALANCED",
    "awarenessCoalesceMs": 40,
    "backgroundBatchMs": 180,
    "cursorUpdateHz": 25,
    "documentUpdates": "IMMEDIATE"
  },
  "counters": {
    "awareness_frames_coalesced": 5,
    "awareness_frames_flushed": 2
  },
  "document_updates": "IMMEDIATE — never delayed by the scheduler"
}
```

### Flush scheduled non-critical events

`POST /api/workspaces/:workspaceId/sync-scheduler/flush`

Body: `{ "userId": "USR_ALICE" }`

Manual flush is primarily a diagnostic/demo control. Normal flushes are timer-driven.

## 2. Network-Aware Performance Optimiser

### Submit live browser telemetry

`POST /api/workspaces/:workspaceId/performance-optimizer/evaluate`

Example request:

```json
{
  "userId": "USR_ALICE",
  "fps": 48.5,
  "frame_time_ms": 20.62,
  "rtt_ms": 210,
  "jitter_ms": 60,
  "packet_loss_pct": 1.5,
  "sync_delay_ms": 500,
  "pending_remote_updates": 22,
  "object_count": 420,
  "visible_object_count": 170,
  "concurrent_users": 3
}
```

`POST /api/workspaces/:workspaceId/performance/telemetry` also records the sample in the existing telemetry table and returns an optimiser decision.

### Read latest decision and history

`GET /api/workspaces/:workspaceId/performance-optimizer`

The returned policy contains:

- `mode`: `BALANCED`, `NETWORK_DEGRADED`, `SYNC_BACKLOG`, `RENDER_PRESSURE`, `LARGE_CANVAS` or `PROTECT_RESPONSIVENESS`.
- `document_updates`: always `IMMEDIATE`.
- `awareness_coalesce_ms`, `cursor_update_hz`, `background_batch_ms`.
- `pause_nonessential_background_work`.
- `client_directives`: recommended PixiJS/UI adaptations.

### Frontend responsibility

The frontend should apply `client_directives` to its rendering and input/presence loop. Examples include reducing non-essential animation, deferring offscreen rendering, using viewport culling and reducing cursor update frequency. Do not block local edits or defer CRDT document updates.

## 3. Intelligent Sync Recovery Engine

### Inspect pending queues and recent recovery

`GET /api/workspaces/:workspaceId/sync-recovery/inspect`

Returns pending offline queues by user, update receipt statuses, recent recovery sessions and users with old pending queues.

### Start a recovery session

`POST /api/workspaces/:workspaceId/sync-recovery/start`

```json
{
  "userId": "USR_ALICE",
  "sessionId": "BROWSER_TAB_1",
  "reason": "NETWORK_RECONNECTED",
  "lastKnownSequenceNo": 120
}
```

The response includes `recovery_id`, pending counts, server sequence and server Yjs state vector.

### Replay pending Yjs updates

`POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/updates`

```json
{
  "userId": "USR_ALICE",
  "updates": [
    {
      "clientUpdateId": "offline-update-0001",
      "updateB64": "BASE64_YJS_UPDATE",
      "knownSequenceNo": 120
    }
  ]
}
```

Use a stable `clientUpdateId` for each queued update. The backend also computes an update digest. Replayed receipts already marked `APPLIED` are skipped. Reusing a client update ID with different content is rejected as a collision.

### Flush structured offline operation queue

`POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/flush-queued`

```json
{
  "userId": "USR_ALICE",
  "networkMetrics": { "rttMs": 40, "jitterMs": 8, "packetLossPct": 0 }
}
```

This delegates to the existing ordered offline queue flush and records the action in the recovery attempt log.

### Verify replica convergence

`POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/verify`

```json
{
  "userId": "USR_ALICE",
  "clientStateVectorB64": "BASE64_YJS_STATE_VECTOR"
}
```

The backend compares decoded Yjs state vectors. If they match, the recovery is marked `COMPLETE` and the scheduler returns to balanced policy. Otherwise the response identifies whether the client or server has missing clocks and recommends the next sync direction.

### Read recovery session and attempts

`GET /api/workspaces/:workspaceId/sync-recovery/:recoveryId`

Returns session counters and an ordered list of replay/verification attempts.

## JSON WebSocket messages

The custom endpoint `ws://localhost:1234/ws` supports these messages in addition to the existing collaboration protocol:

- `sync:scheduler_status`
- `sync:recovery_start`
- `sync:recovery_updates`
- `sync:recovery_flush_queued`
- `sync:recovery_verify`
- `performance:telemetry`

The standard SyncSpace frontend continues to use `ws://localhost:1234/<roomId>` with the y-websocket binary protocol. Awareness frames are adaptively coalesced by the server; Yjs document updates remain immediate.

## Data model additions

- `sync_scheduler_batches`: coalescing/batching audit metrics.
- `performance_optimizer_decisions`: stored telemetry interpretation and policies.
- `sync_recovery_sessions`: recovery lifecycle and counters.
- `sync_recovery_attempts`: auditable replay/flush/verify attempts.
- `sync_update_receipts`: update digest and idempotency receipts.
