import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { DATASET_DIR } from '../src/config.js';
import { createStudioApp } from '../src/app.js';

function loadCsv(name) {
  const raw = fs.readFileSync(path.join(DATASET_DIR, name), 'utf8');
  return parse(raw, { columns: true, skip_empty_lines: true, relax_quotes: true, bom: true });
}

test('Dataset Pack Validation: All 100 labelled conflict_scenarios.csv cases match ConflictDetectorService', () => {
  const studio = createStudioApp({ dbPath: ':memory:', seed: false });
  try {
    const scenarios = loadCsv('conflict_scenarios.csv');
    const events = loadCsv('conflict_scenario_events.csv');
    const byCase = new Map();
    for (const ev of events) {
      if (!byCase.has(ev.conflict_case_id)) byCase.set(ev.conflict_case_id, []);
      byCase.get(ev.conflict_case_id).push(ev);
    }

    assert.equal(scenarios.length, 100);

    for (const sc of scenarios) {
      const pair = byCase.get(sc.conflict_case_id);
      assert.equal(pair.length, 2);
      const evA = pair.find((e) => e.actor_side === 'A');
      const evB = pair.find((e) => e.actor_side === 'B');
      const isCausallyOrdered = sc.edit_mode === 'causally_sequential';

      const result = studio.services.conflictDetector.classifyPair(evA, evB, isCausallyOrdered);
      assert.equal(
        result.conflictDetected,
        sc.expected_conflict === '1',
        `Conflict detection mismatch on ${sc.conflict_case_id} (${sc.scenario_type})`
      );
      assert.equal(
        result.detectorResult,
        sc.expected_detector_result,
        `Detector result mismatch on ${sc.conflict_case_id} (${sc.scenario_type})`
      );
    }
  } finally {
    studio.close();
  }
});

test('Dataset Pack Validation: Seeded WS_TRACE_001 board_versions & restore_scenarios work cleanly', () => {
  const studio = createStudioApp({ dbPath: ':memory:', seed: true });
  try {
    const ws = studio.services.workspaceService.getWorkspace('WS_TRACE_001');
    assert.equal(ws.current_sequence_no, 23136);

    const versions = studio.services.historyService.listVersions('WS_TRACE_001');
    assert.equal(versions.length, 47);

    const preview = studio.services.historyService.reconstructStateAt('WS_TRACE_001', { versionId: 'VER-0001' });
    assert.equal(preview.sequence_no, 500);
    assert.equal(preview.active_objects.length, 40);

    const restoreOut = studio.services.historyService.restoreVersion('WS_TRACE_001', {
      targetVersionId: 'VER-0001',
      userId: 'USR_TRACE_A'
    });
    assert.equal(restoreOut.restored, true);
    assert.equal(restoreOut.history_preserved, true);

    const afterVersions = studio.services.historyService.listVersions('WS_TRACE_001');
    assert.equal(afterVersions.length, 48);
    assert.equal(afterVersions.at(-1).snapshot_origin, 'forward_restore');
  } finally {
    studio.close();
  }
});
