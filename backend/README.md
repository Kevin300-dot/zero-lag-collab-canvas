# COLLABSPACE Backend

Backend for **PS-WEB-03: Zero-Lag Multiplayer Creative Studio**. This release keeps the SyncSpace frontend-compatible Yjs room protocol and the existing canvas/workspace services, while using three performance-focused differentiators:

1. Adaptive Sync Scheduler
2. Network-Aware Performance Optimiser
3. Intelligent Sync Recovery Engine

## Requirements

- Node.js **22.13 or newer** (the project uses `node:sqlite`).
- npm.

## Install and run

```bash
cd backend
npm install
cp .env.example .env   # Windows PowerShell: Copy-Item .env.example .env
npm start
```

Default address: `http://localhost:1234`.

- REST API: `http://localhost:1234/api`
- Health check: `http://localhost:1234/api/health`
- JSON WebSocket API: `ws://localhost:1234/ws`
- SyncSpace `y-websocket` room endpoint: `ws://localhost:1234/<roomId>`

The standard SyncSpace frontend uses the room endpoint. Document/CRDT updates stay immediate; awareness and non-critical presence/telemetry events may be coalesced or batched.

## Run the frontend

Open a second terminal from the project root:

```bash
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`. The Vite development server proxies `/api` to backend port 1234. The Yjs provider connects directly to port 1234. Do not start `frontend/src/server.cjs` alongside this integrated backend; the backend owns the WebSocket port.

## Production build

```bash
cd frontend
npm install
npm run build
cd ../backend
npm start
```

The Vite build is written to `backend/public`, which Express serves at `http://localhost:1234`. Generate the build locally after installing frontend dependencies; no stale build is included in this source archive.

## The three performance differentiators

### 1. Adaptive Sync Scheduler

- Keeps Yjs document updates and canvas operations on the immediate path.
- Coalesces standard `y-websocket` awareness frames per receiving socket, sending the latest awareness state at an adaptive interval.
- Coalesces JSON WebSocket cursor/selection events by user/session.
- Batches low-priority telemetry and diagnostic events.
- Persists scheduler batching/coalescing metrics in SQLite.

The scheduler must not intentionally delay shared document updates or local user input.

### 2. Network-Aware Performance Optimiser

- Accepts browser/network telemetry: FPS, frame time, RTT, jitter, packet loss, sync delay, pending updates and canvas size.
- Classifies conditions such as `BALANCED`, `NETWORK_DEGRADED`, `SYNC_BACKLOG`, `RENDER_PRESSURE`, `LARGE_CANVAS` and `PROTECT_RESPONSIVENESS`.
- Produces server scheduling policy plus frontend `client_directives` such as viewport culling, reduced non-essential animation/effects and deferred offscreen rendering.
- Stores telemetry interpretations and policy decisions in SQLite.

**Frontend boundary:** the backend cannot directly control PixiJS rendering. The frontend must send real browser telemetry and apply the returned `client_directives`. FPS must be measured in the browser, never invented by the backend.

### 3. Intelligent Sync Recovery Engine

- Creates and tracks recovery sessions after reconnection.
- Replays queued Yjs updates with stable client update IDs and SHA-256 content digests.
- Skips already-applied duplicate updates and rejects reuse of an update ID with different content.
- Can flush the existing structured offline-operation queue.
- Compares client/server Yjs state vectors and reports whether replicas have converged or need another sync exchange.
- Temporarily applies a recovery scheduler policy, then returns to balanced policy after convergence.

The client should retain its offline update queue until the backend acknowledges replay and convergence is verified.

## Main REST endpoints

All workspace write operations require workspace membership. In this hackathon prototype, supply a demo `userId` in the JSON body or the `x-user-id` header. This is not production authentication.

### Adaptive Sync Scheduler

- `GET /api/workspaces/:workspaceId/sync-scheduler/status`
- `POST /api/workspaces/:workspaceId/sync-scheduler/flush`

### Network-Aware Performance Optimiser

- `GET /api/workspaces/:workspaceId/performance-optimizer`
- `POST /api/workspaces/:workspaceId/performance-optimizer/evaluate`
- `POST /api/workspaces/:workspaceId/performance/telemetry`

### Intelligent Sync Recovery Engine

- `GET /api/workspaces/:workspaceId/sync-recovery/inspect`
- `POST /api/workspaces/:workspaceId/sync-recovery/start`
- `GET /api/workspaces/:workspaceId/sync-recovery/:recoveryId`
- `POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/updates`
- `POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/flush-queued`
- `POST /api/workspaces/:workspaceId/sync-recovery/:recoveryId/verify`

Request/response examples and WebSocket message details are in [`PERFORMANCE_FEATURES.md`](./PERFORMANCE_FEATURES.md).

## Dataset and persistence

The dataset is in `../datasets/` relative to the project root:

- `01_real_source_data/`: source-derived editing traces and network measurements.
- `02_synthetic_project_data/`: labelled derived/synthetic canvas events, offline queues, workspaces, network scenarios and history fixtures.
- `03_documentation/`: data dictionary, attribution, licence and validation notes.

SQLite defaults to `backend/data/studio.sqlite`. Override the path with `COLLAB_DB_PATH`. An empty database is seeded from the supplied project data on startup. Review seeder options before forcing a reseed of an existing development database.

A SyncSpace room ID maps to a backend workspace ID using the `SYNC_<ROOM>` convention. The browser uses a stable demo user ID for presence attribution. This is a hackathon prototype, not production authentication.

## Tests

```bash
cd backend
npm test
```

Tests cover the existing canvas/Yjs and y-websocket integration, plus scheduler priority/coalescing, awareness batching, telemetry policy decisions, idempotent recovery replay, offline queue flushing and replica convergence.

## Important integration boundary

The existing frontend source is preserved and continues to use Yjs maps (`items`, `strokes`, `connectors`, `log`, `settings`), IndexedDB and the standard `y-websocket` room provider. The backend provides the three performance differentiators, but the frontend still needs to:

- send periodic real browser performance/network telemetry;
- consume and apply optimiser `client_directives` to PixiJS (for example viewport culling and reduced non-essential effects);
- display scheduler status and coalescing information where useful;
- invoke the recovery APIs after reconnect, replay pending update batches and verify state-vector convergence before clearing the local queue.

These are client responsibilities; backend recommendations do not automatically change the browser's rendering loop. Existing conflict analysis, network-scenario simulation and board-history services remain available as supporting diagnostics, not the three headline differentiators in this release.
