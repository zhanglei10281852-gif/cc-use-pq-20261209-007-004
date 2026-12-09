import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { main } from './pulse-bench.js';

async function request(...args) {
  let output = '';
  await main(args, chunk => { output += chunk; });
  return JSON.parse(output);
}

const directory = await mkdtemp(path.join(os.tmpdir(), 'pulse-acceptance-'));
try {
  const clean = await request('capture', 'reference', directory, 'bench-1');
  assert.equal(clean.assessment.disposition, 'reference-confirmed');
  assert.deepEqual(clean.assessment.counts, { attributed: 3, unresolved: 0, alternate: 0, offGauge: 0 });
  const replaced = await request('capture', 'mixed', directory, 'bench-2');
  const reload = replaced.assessment.steps[1];
  assert.equal(replaced.assessment.disposition, 'service-required');
  assert.equal(reload.hardware, 'alternate-part');
  assert.equal(reload.gauge.difference, 4);
  const suspect = reload.observations.find(item => item.role === 'probe');
  assert.equal(suspect.image, 'offset.so');
  assert.match(suspect.buildId, /^[a-f0-9]{40}$/);
  const oldPart = replaced.assessment.steps[0].observations.find(item => item.role === 'probe');
  assert.notEqual(suspect.buildId, oldPart.buildId);
  assert.deepEqual(await request('review', directory, 'bench-2'), replaced);
  const interrupted = await request('capture', 'interrupted', directory, 'bench-3');
  assert.equal(interrupted.assessment.disposition, 'repeat-capture');
  assert.deepEqual(interrupted.assessment.steps.map(step => step.name), ['warmup']);
  const waited = await request('capture', 'wait', directory, 'bench-4', 'timed');
  assert.equal(waited.assessment.session.state, 'sealed');
  assert.equal(waited.assessment.timing.state, 'recorded');
  const waitReload = waited.assessment.steps[1];
  assert.equal(waitReload.timing.dominant, 'probe-wait');
  assert.ok(waitReload.timing.categories['probe-wait'] >= 90_000_000);
  assert.equal(waitReload.timing.probe.image, 'wait.so');
  const waitReturn = waited.assessment.steps[2];
  assert.equal(waitReturn.timing.probe.image, 'reference.so');
  assert.ok(waitReturn.timing.categories['probe-wait'] < 50_000_000);
  const strained = await request('capture', 'compute', directory, 'bench-5', 'timed');
  const strainReload = strained.assessment.steps[1];
  assert.equal(strainReload.timing.dominant, 'probe-compute');
  assert.ok(strainReload.timing.categories['probe-compute'] >= 15_000_000);
  assert.equal(strainReload.timing.probe.image, 'compute.so');
  const cutTimed = await request('capture', 'interrupted', directory, 'bench-6', 'timed');
  assert.equal(cutTimed.assessment.timing.state, 'partial');
  assert.ok(cutTimed.assessment.timing.uncertainSpans > 0);
  assert.ok(cutTimed.assessment.timing.totals.uncertain > 0);
  assert.deepEqual(await request('review', directory, 'bench-4'), waited);
  const pair = await request('compare', directory, 'bench-1', 'bench-2');
  assert.equal(pair.result.state, 'change-observed');
  assert.equal(pair.rows[1].code.entryBytes, 'different');
  assert.equal(pair.rows[1].gauge.difference, 4);
  const cabinet = await request('audit', directory);
  assert.deepEqual(cabinet.totals, { verified: 6, flagged: 0, service: 3, repeat: 2, clear: 1 });
  const retained = await request('evidence', directory, 'bench-3');
  assert.equal(retained.process.code, 70);
  assert.match(retained.stderr, /before sealing/);
  const retainedTimed = await request('evidence', directory, 'bench-4');
  assert.equal(retainedTimed.timing, true);
  assert.equal(retainedTimed.inventory.length, 5);
  for (const result of [clean, replaced, interrupted, waited, strained, cutTimed]) {
    console.log(JSON.stringify({
      caseId: result.caseId,
      profile: result.assessment.profile,
      disposition: result.assessment.disposition,
      steps: result.assessment.steps.map(step => ({
        name: step.name,
        hardware: step.hardware,
        gauge: step.gauge.state,
        cost: step.timing.dominant ?? null,
      })),
    }));
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}

