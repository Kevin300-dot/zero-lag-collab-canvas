# PS-WEB-03 Dataset Pack

## What this pack is
This is a multi-table dataset and test-fixture pack for the 14 planned PS-WEB-03 features: 11 essential features plus 3 differentiators. It combines real public source measurements with derived and synthetic application data. It is designed for prototyping, replay, conflict-detector testing, network simulation, history visualisation and UI demonstrations.

**Do not describe every row as real-world observed data.** Source measurements are marked `real_observation`; transformed records are marked `derived`; controlled app events and benchmark fixtures are marked `synthetic` or `synthetic_fault_injection`.

## Folders
- `01_real_source_data/`: extracts from the three supplied repositories.
- `02_synthetic_project_data/`: canvas objects/events and feature-specific fixtures.
- `03_documentation/`: feature coverage, provenance, data dictionary, relationships and file manifest.

## Key source-derived data
1. `editing_trace_transactions_real.csv`: transaction-level metadata from both concurrent text-editing traces. Original inserted text was not copied. `clownschool` has 23,136 transactions and `numAgents=3` in the supplied JSON, with recorded timestamps and causal parents. `friendsforever` has 26,078 transactions and 2 agents, but its timestamps are all the Unix epoch placeholder, so it is not used to infer realistic edit timing.
2. `localnet_network_measurements_real.csv`: 54,617 observations and source reference labels from LocalNet-Dynamics. Private gateway IP and Wi-Fi SSID fields have been excluded.
3. `bandwidth_trace_samples_real.csv`: 43,021 throughput samples extracted from 652 files in the supplied `cooked_3gp`, `traces_3gp` and `traces_oboe` folders.

## Synthetic / derived data design
- `canvas_events.csv` contains visual operations generated for a whiteboard scenario. User sequence, source transaction index, source timing deltas and causal parent relationships are based on the `clownschool` trace; the visual operations (MOVE, UPDATE_TEXT, RESIZE, etc.) are synthetic because the source trace contains text edits, not canvas actions.
- Offline windows, presence/cursor events, workspace invites, persistence checkpoints, undo/redo, sync delays, logical replica update records and historical snapshots are synthetic feature fixtures.
- `sync_events.csv` links synthetic app events to source LocalNet samples as replay inputs. The measurement is not time-aligned to the synthetic canvas session and is not an observed app latency.
- `replica_update_log.csv` is logical CRDT-oriented metadata; it does **not** contain serialized Yjs binary updates or claim that a Yjs runtime produced the records.
- `conflict_scenarios.csv` and `conflict_scenario_events.csv` are labelled synthetic test cases. They include both true same-property conflicts and independent/causally ordered edits that should not be flagged.
- `network_scenario_samples.csv` contains real LocalNet/throughput observations for replay plus explicitly marked synthetic hard-offline and reconnect-burst controls.
- `performance_benchmark_fixtures.csv` is a synthetic planning fixture based on a transparent illustrative frame-time model. It is not measured FPS from a browser or device. Replace it with `requestAnimationFrame`/`performance.now()` telemetry during actual app evaluation.
- `board_versions.csv` snapshots are reconstructed from the synthetic canvas event stream. Restores are represented as forward-version test cases so history is not silently erased.

## Feature coverage
See `03_documentation/feature_coverage.csv` for the mapping across all 14 features.

## Recommended use
- **Build the app:** use `canvas_events.csv`, `canvas_objects_final_state.csv`, `workspaces.csv`, `workspace_members.csv`.
- **Test real-time/offline flow:** use `connection_state_events.csv`, `offline_queue_events.csv`, `sync_events.csv`, `replica_update_log.csv`.
- **Test the semantic conflict detector:** use `conflict_scenarios.csv` and pair records in `conflict_scenario_events.csv`. The expected label is in `expected_conflict`.
- **Demonstrate the network simulator:** replay `network_scenario_samples.csv`; inspect the unfiltered measurement tables for alternate profiles.
- **Demonstrate history/time travel:** use `board_history_events.csv`, `board_versions.csv`, `restore_scenarios.csv`.
- **Performance UI/mock benchmark:** use `performance_benchmark_fixtures.csv`, but label its values as simulated until replaced by real browser measurements.

## Important caveats
1. The `clownschool` README prose in the uploaded repository describes two contributors and 5,380 transactions, while its archived JSON payload reports `numAgents=3` and contains 23,136 transactions. The structured JSON payload was used; the discrepancy is disclosed in `source_audit.csv`.
2. LocalNet-Dynamics is one wired desktop vantage point from one 19-day collection. Its source labels are distribution-based reference labels, not independently annotated ground truth. It cannot represent all networks or prove a user's application is offline.
3. The bandwidth archive README describes FCC and Puffer datasets, but the supplied ZIP contains empty folders for those subsets. No FCC/Puffer records are included.
4. The three source datasets do not provide actual whiteboard object actions, cursor positions, application sync outcomes, browser FPS, personal undo actions, or semantic sticky-note conflict resolutions. Those are generated synthetic fixtures and should be replaced or calibrated once the application produces real telemetry.
5. Use source citations and attribution when redistributing or publishing. The editing-traces README states CC BY 4.0 for the concurrent traces. The LocalNet repository includes an MIT licence. The bandwidth-traces archive includes an MIT licence, but check the upstream terms for each component trace before any public redistribution.

## Source repositories
- Editing traces: https://github.com/josephg/editing-traces
- LocalNet-Dynamics: https://github.com/Ezharjan/LocalNetDynamicsDataset
- Real-world bandwidth traces: https://github.com/confiwent/Real-world-bandwidth-traces

## Attribution
This pack is a project-specific transformation. Retain the original upstream notices and cite the source repositories when using derived material. The synthetic feature fixtures were generated for this PS-WEB-03 project and should be described as synthetic.
