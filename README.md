# COLLABSPACE — PS-WEB-03 Integrated Project

This project combines the SyncSpace PixiJS/Yjs frontend with the COLLABSPACE Node/Express backend and the PS-WEB-03 dataset.

## Requirements

- Node.js 22.13 or newer
- npm

## Development setup

Open two terminals from the project root.

### Terminal 1 — backend

```bash
cd backend
npm install
cp .env.example .env
npm start
```

The backend runs at `http://localhost:1234` and exposes:

- REST API: `http://localhost:1234/api`
- Health: `http://localhost:1234/api/health`
- Ping: `http://localhost:1234/api/ping`
- SyncSpace `y-websocket` rooms: `ws://localhost:1234/<room-id>`
- Existing JSON WebSocket endpoint: `ws://localhost:1234/ws`

### Terminal 2 — frontend

```bash
cd frontend
npm install
npm run dev
```

Open the Vite URL, normally `http://localhost:5173`.

The Vite development server proxies `/api` requests to the backend. The existing frontend `y-websocket` provider connects directly to port 1234.

## Production build

From the project root:

```bash
cd frontend
npm install
npm run build
cd ../backend
npm start
```

The Vite production build is configured to write both the landing page and studio into `backend/public`. The backend serves those files from the same origin.

## Frontend/backend integration included

- The frontend uses a stable browser-local user ID and publishes it in Yjs awareness.
- Rooms map to backend workspace IDs using `SYNC_<ROOM_ID>`.
- The frontend explicitly joins the matching backend workspace after the Yjs WebSocket room is available.
- The existing standard `y-websocket` protocol remains the frontend transport; the backend's separate JSON `/ws` protocol is retained.
- `/api/ping` provides the browser's server RTT measurement.
- The Performance Health panel sends measured PixiJS FPS, browser/server RTT, teammate RTT, object count and user count to the backend performance optimiser.
- Backend optimiser policies feed the frontend's cursor/presence scheduling. Critical Yjs document updates and local PixiJS drawing are not delayed by the client scheduler.
- Reconnection starts a backend sync-recovery record and verifies the client's Yjs state vector after the normal `y-websocket` sync. The frontend does not replay the same updates a second time.
- The topbar Health control opens the Performance & Sync Health panel.

## Data

The `datasets/` directory contains the supplied PS-WEB-03 dataset pack, including original-source measurements, derived records, synthetic project scenarios and attribution/data-quality documentation. Real and synthetic data remain labelled separately.

The backend seeds its SQLite database from the configured dataset on startup. Runtime database files are created under `backend/data/` and are intentionally excluded from the project ZIP.

## Notes and limitations

- Browser-side offline storage remains provided by Yjs + IndexedDB in the frontend.
- FPS is taken from the PixiJS browser ticker; the backend cannot measure browser rendering on its own.
- Teammate RTT comes from the existing awareness ping/echo measurement. The displayed one-way sync-delay figure is an estimate (half the measured peer round trip), not a packet-level measurement.
- The backend's scheduler and the browser's scheduler coalesce non-critical awareness/presence updates only. Shared Yjs document updates remain immediate.
- This is a hackathon prototype. The demo user ID is not production authentication.

## Tests

```bash
cd backend
npm test
```

The backend test suite covers workspace APIs, Yjs collaboration, offline sync, dataset validation, performance optimisation, recovery and compatibility with the SyncSpace `y-websocket` provider.
