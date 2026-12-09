import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { captureBench } from '../acquisition/capture.js';
import { decodeCapture } from '../acquisition/protocol.js';
import { assess } from '../review/assessment.js';
import { projectRoot } from '../instrument/build.js';

const ROUNDS = 20;
const MEDIAN_BUDGET_MS = 50;
const MS = 1_000_000;

const exec = (verb, ...args) => spawnSync(process.execPath, ['bin/pulse-bench.js', verb, ...args], {
  cwd: projectRoot,
  encoding: 'utf8',
  timeout: 15_000,
});

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = sorted.length / 2;
  return (sorted[middle - 1] + sorted[middle]) / 2;
}

function changeLines(capture, transform) {
  return { ...capture, stdout: Buffer.from(transform(capture.stdout.toString('utf8'))) };
}

test('waiting condition lands on the actually loaded waiting probe, not on its neighbours', async () => {
  const capture = await captureBench('wait', { timing: true });
  const report = assess(capture);
  assert.equal(report.session.state, 'sealed');
  assert.equal(report.timing.state, 'recorded');
  assert.equal(report.timing.uncertainSpans, 0);
  const [before, waiting, after] = report.steps;
  assert.equal(waiting.timing.dominant, 'probe-wait');
  assert.ok(waiting.timing.categories['probe-wait'] >= 90 * MS);
  assert.equal(waiting.timing.probe.image, 'wait.so');
  assert.equal(waiting.gauge.state, 'matches-gauge');
  assert.equal(before.timing.probe.image, 'reference.so');
  assert.equal(after.timing.probe.image, 'reference.so');
  assert.ok(before.timing.categories['probe-wait'] < 50 * MS);
  assert.ok(after.timing.categories['probe-wait'] < 50 * MS);
  assert.equal(report.timing.totals['probe-wait'], waiting.timing.categories['probe-wait']);
});

test('a reloaded probe starts a fresh segment instead of extending the unloaded one', async () => {
  const capture = await captureBench('wait', { timing: true });
  const wire = decodeCapture(capture.stdout);
  const [before, waiting, after] = wire.steps;
  const loadOf = step => step.spans.find(span => span.label === 'load');
  const unloadOf = step => step.spans.find(span => span.label === 'unload');
  assert.ok(loadOf(after).wallStart >= unloadOf(before).wallEnd);
  assert.ok(loadOf(after).wallStart >= unloadOf(waiting).wallEnd);
  const report = assess(capture);
  const identities = report.steps.map(step => [step.timing.probe.image, step.timing.probe.buildId]);
  assert.deepEqual(identities.map(pair => pair[0]), ['reference.so', 'wait.so', 'reference.so']);
  assert.equal(identities[0][1], identities[2][1]);
  assert.notEqual(identities[1][1], identities[0][1]);
  assert.ok(report.steps[2].timing.categories['probe-wait'] < 50 * MS);
});

test('compute aggravation during probe execution is never classed as waiting', async () => {
  const capture = await captureBench('compute', { timing: true });
  const report = assess(capture);
  assert.equal(report.timing.state, 'recorded');
  const strained = report.steps[1];
  assert.equal(strained.timing.dominant, 'probe-compute');
  assert.ok(strained.timing.categories['probe-compute'] >= 15 * MS);
  assert.ok(strained.timing.categories['probe-wait'] < strained.timing.categories['probe-compute']);
  assert.equal(strained.timing.probe.image, 'compute.so');
  const waiting = assess(await captureBench('wait', { timing: true })).steps[1];
  assert.equal(waiting.timing.dominant, 'probe-wait');
  assert.notEqual(strained.timing.dominant, waiting.timing.dominant);
  assert.ok(waiting.timing.categories['probe-wait'] > strained.timing.categories['probe-wait']);
});

test('stable, compute and waiting conditions stay comparable on steps and gauge', async () => {
  const [stable, strained, waiting] = await Promise.all([
    captureBench('reference', { timing: true }),
    captureBench('compute', { timing: true }),
    captureBench('wait', { timing: true }),
  ]);
  const reports = [stable, strained, waiting].map(assess);
  for (const report of reports) {
    assert.equal(report.session.state, 'sealed');
    assert.deepEqual(report.steps.map(step => step.name), ['warmup', 'reload', 'return']);
    assert.deepEqual(report.steps.map(step => step.gauge.sampled), [36, -21, 72]);
    assert.ok(report.steps.every(step => step.gauge.state === 'matches-gauge'));
  }
  for (const step of reports[0].steps) {
    assert.equal(step.timing.state, 'recorded');
    assert.ok(step.timing.categories['probe-compute'] < 5 * MS);
    assert.ok(step.timing.categories['probe-wait'] < 5 * MS);
  }
  assert.equal(reports[0].disposition, 'reference-confirmed');
});

test('timed and untimed modes deliver identical measurement steps and gauge checks', async () => {
  const [plain, timed] = await Promise.all([
    captureBench('wait', { timing: false }),
    captureBench('wait', { timing: true }),
  ]);
  const [legacy, attributed] = [plain, timed].map(assess);
  assert.equal(legacy.timing.state, 'not-recorded');
  assert.ok(legacy.steps.every(step => step.timing.state === 'not-recorded'));
  assert.equal(attributed.timing.state, 'recorded');
  for (const report of [legacy, attributed]) {
    assert.equal(report.session.state, 'sealed');
    assert.equal(report.disposition, 'service-required');
    assert.deepEqual(report.steps.map(step => [step.name, step.input]),
      [['warmup', 12], ['reload', -7], ['return', 24]]);
    assert.deepEqual(report.steps.map(step => step.gauge.sampled), [36, -21, 72]);
    assert.deepEqual(report.steps.map(step => step.gauge.state),
      ['matches-gauge', 'matches-gauge', 'matches-gauge']);
  }
});

test('interrupted timed run keeps the unsealed step cost uncertain', async () => {
  const capture = await captureBench('interrupted', { timing: true });
  const report = assess(capture);
  assert.equal(report.session.state, 'partial');
  assert.equal(report.disposition, 'repeat-capture');
  assert.equal(report.timing.state, 'partial');
  assert.equal(report.timing.uncertainSpans, 4);
  assert.ok(report.timing.totals.uncertain > 0);
  const [warmup] = report.steps;
  assert.equal(warmup.timing.state, 'recorded');
  assert.ok(warmup.timing.categories['probe-wait'] < 50 * MS);
  const wire = decodeCapture(capture.stdout);
  assert.deepEqual(wire.orphanSpans.map(span => span.label), ['load', 'reference', 'probe', 'unload']);
  assert.ok(wire.orphanSpans.every(span => span.step === 'reload'));
});

test('confirmable coverage gaps stay uncertain instead of being guessed', async () => {
  const capture = await captureBench('reference', { timing: true });
  const stripped = changeLines(capture, payload =>
    payload.split('\n').filter(line => !line.startsWith('SPAN ') || !line.includes(' unload '))
      .join('\n'));
  const report = assess(stripped);
  assert.equal(report.session.state, 'sealed');
  assert.equal(report.disposition, 'reference-confirmed');
  assert.equal(report.timing.state, 'partial');
  for (const step of report.steps) {
    assert.equal(step.timing.state, 'insufficient-coverage');
    assert.deepEqual(step.timing.missing, ['unload']);
    assert.equal(step.timing.categories.unattributed, null);
  }
  const emptied = changeLines(capture, payload =>
    payload.split('\n').filter(line => !line.startsWith('SPAN ')).join('\n'));
  const silent = assess(emptied);
  assert.equal(silent.timing.state, 'partial');
  assert.ok(silent.steps.every(step => step.timing.state === 'not-recorded'));
});

test('unattributable bench time is reported rather than dropped', async () => {
  const capture = await captureBench('wait', { timing: true });
  const report = assess(capture);
  assert.equal(report.timing.unattributedKnown, true);
  for (const step of report.steps) {
    assert.equal(typeof step.timing.categories.unattributed, 'number');
    assert.ok(step.timing.categories.unattributed >= 0);
  }
  assert.ok(report.timing.totals.unattributed >= 0);
});

test('public capture and review commands round-trip a timed wait case', async context => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'pulse-timing-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const sealed = exec('capture', 'wait', directory, 'timed-001', 'timed');
  assert.equal(sealed.status, 0, sealed.stderr);
  const reviewed = exec('review', directory, 'timed-001');
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.deepEqual(JSON.parse(reviewed.stdout), JSON.parse(sealed.stdout));
  const evidence = JSON.parse(exec('evidence', directory, 'timed-001').stdout);
  assert.equal(evidence.timing, true);
  assert.equal(evidence.inventory.length, 5);
  const badFlag = exec('capture', 'wait', directory, 'timed-002', 'faster');
  assert.equal(badFlag.status, 1);
});

test('twenty isolated rounds: attribution overhead stays within the delivery budget', async () => {
  async function round(timing) {
    const started = performance.now();
    const capture = await captureBench('wait', { timing });
    return { capture, wallMs: performance.now() - started };
  }
  const plain = [];
  for (let index = 0; index < ROUNDS; index++) plain.push(await round(false));
  const timed = [];
  for (let index = 0; index < ROUNDS; index++) timed.push(await round(true));
  for (const { capture } of [...plain, ...timed]) {
    const report = assess(capture);
    assert.equal(report.session.state, 'sealed');
    assert.equal(report.observedSteps, report.scheduledSteps);
    assert.deepEqual(report.steps.map(step => step.gauge.sampled), [36, -21, 72]);
    assert.ok(report.steps.every(step => step.gauge.state === 'matches-gauge'));
    assert.equal(report.disposition, 'service-required');
  }
  assert.ok(plain.every(({ capture }) => assess(capture).timing.state === 'not-recorded'));
  assert.ok(timed.every(({ capture }) => assess(capture).timing.state === 'recorded'));
  const plainMedian = median(plain.map(round => round.wallMs));
  const timedMedian = median(timed.map(round => round.wallMs));
  const increase = timedMedian - plainMedian;
  assert.ok(increase <= MEDIAN_BUDGET_MS,
    `median wall clock increase ${increase.toFixed(2)} ms exceeds ${MEDIAN_BUDGET_MS} ms ` +
    `(plain ${plainMedian.toFixed(2)} ms, timed ${timedMedian.toFixed(2)} ms)`);
});
