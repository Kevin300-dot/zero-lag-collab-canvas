# Backend Changes — Performance-Focused Differentiators

This release keeps the integrated SyncSpace/Yjs backend and replaces the three headline differentiators with:

1. Adaptive Sync Scheduler
2. Network-Aware Performance Optimiser
3. Intelligent Sync Recovery Engine

## Added

- `src/services/adaptiveSyncScheduler.js`: keeps Yjs document sync immediate, coalesces y-websocket awareness frames, coalesces JSON cursor/selection updates and batches non-critical metrics.
- `src/services/networkAwarePerformanceOptimizer.js`: evaluates real browser/network telemetry, creates adaptive server/client policies and stores decisions.
- `src/services/intelligentSyncRecoveryEngine.js`: manages recovery sessions, idempotent update replay, structured offline-queue flush and state-vector convergence verification.
- SQLite tables for scheduler batches, optimiser decisions, recovery sessions/attempts and update receipts.
- REST and JSON WebSocket endpoints for scheduler status, optimiser decisions and sync recovery.
- Integration tests for awareness coalescing, priority guarantees, optimiser policies and idempotent recovery.

## Preserved

- SyncSpace standard `y-websocket` compatibility.
- Existing canvas/Yjs projection and persistence.
- Existing conflict-analysis, network-scenario simulator and board-history services as supporting diagnostic capabilities.
- Dataset and frontend source.

## Design guardrails

- Document/CRDT updates stay on the immediate path.
- Backend rendering directives are recommendations; actual PixiJS rendering changes must be applied in the frontend.
- Real browser FPS is accepted only as browser telemetry, not calculated by the server.
- Recovery update receipts use client update IDs and SHA-256 payload digests to skip duplicate replays.
