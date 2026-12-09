import { decodeCapture } from '../acquisition/protocol.js';
import { attributeAnchor, createCatalog } from '../images/catalog.js';

const checkpoints = Object.freeze([
  { name: 'warmup', input: 12 },
  { name: 'reload', input: -7 },
  { name: 'return', input: 24 },
]);
const spanLabels = Object.freeze(['load', 'reference', 'probe', 'unload']);
const timingCategories = Object.freeze(['probe-compute', 'probe-wait', 'swap', 'gauge', 'unattributed']);
const roleImages = new Map([
  ['reference', new Set(['pulse-bench'])],
  ['probe', new Set(['reference.so', 'offset.so', 'compute.so', 'wait.so'])],
]);
const roleSymbols = new Map([
  ['reference', 'bench_reference'],
  ['probe', 'probe_response'],
]);
const expectedProbe = 'reference.so';

function anchored(step, catalog) {
  const seen = new Set();
  const observations = [];
  const issues = new Set();
  for (const anchor of step.anchors) {
    const result = attributeAnchor(step.maps, catalog, anchor.pc);
    observations.push({ role: anchor.label, pc: anchor.pc.toString(16), ...result });
    if (seen.has(anchor.label)) issues.add('duplicate-role:' + anchor.label);
    seen.add(anchor.label);
    const accepted = roleImages.get(anchor.label);
    if (!accepted) issues.add('unrecognized-role:' + anchor.label);
    if (result.state !== 'attributed') {
      issues.add(anchor.label + ':' + result.state);
    } else if (accepted && (!accepted.has(result.image) || !result.names.includes(roleSymbols.get(anchor.label)))) {
      issues.add('unexpected-entry:' + anchor.label);
    }
  }
  for (const required of roleImages.keys()) {
    if (!seen.has(required)) issues.add('missing-role:' + required);
  }
  return { observations, issues: [...issues] };
}

function spanWall(span) {
  return Number(span.wallEnd - span.wallStart);
}

function classifyProbe(wallNs, cpuNs) {
  return cpuNs * 4 >= wallNs ? 'probe-compute' : 'probe-wait';
}

function stepTiming(step, probeObservation) {
  const spans = step.spans ?? [];
  if (!spans.length) return { state: 'not-recorded' };
  const byLabel = new Map(spans.map(span => [span.label, span]));
  const missing = spanLabels.filter(label => !byLabel.has(label));
  const categories = { 'probe-compute': 0, 'probe-wait': 0, swap: 0, gauge: 0, unattributed: null };
  const probeSpan = byLabel.get('probe');
  if (probeSpan) {
    const wallNs = spanWall(probeSpan);
    const cpuNs = Number(probeSpan.cpuEnd - probeSpan.cpuStart);
    categories[classifyProbe(wallNs, cpuNs)] += wallNs;
  }
  for (const label of ['load', 'unload']) {
    const span = byLabel.get(label);
    if (span) categories.swap += spanWall(span);
  }
  const gaugeSpan = byLabel.get('reference');
  if (gaugeSpan) categories.gauge += spanWall(gaugeSpan);
  let covered = 0;
  for (const span of spans) covered += spanWall(span);
  if (byLabel.has('load') && byLabel.has('unload')) {
    const total = Number(byLabel.get('unload').wallEnd - byLabel.get('load').wallStart);
    categories.unattributed = Math.max(0, total - covered);
  }
  let dominant = null;
  let largest = -1;
  for (const category of timingCategories) {
    const value = categories[category];
    if (value !== null && value > largest) {
      largest = value;
      dominant = category;
    }
  }
  return {
    state: missing.length ? 'insufficient-coverage' : 'recorded',
    missing,
    categories,
    dominant,
    probe: probeObservation?.state === 'attributed'
      ? { image: probeObservation.image, buildId: probeObservation.buildId }
      : null,
  };
}

function sessionTiming(steps, wire, capture) {
  const totals = { 'probe-compute': 0, 'probe-wait': 0, swap: 0, gauge: 0, unattributed: 0, uncertain: 0 };
  let recorded = 0;
  let insufficient = 0;
  let unattributedUnknown = 0;
  for (const step of steps) {
    const timing = step.timing;
    if (timing.state === 'not-recorded') continue;
    recorded++;
    if (timing.state === 'insufficient-coverage') insufficient++;
    for (const category of ['probe-compute', 'probe-wait', 'swap', 'gauge']) {
      totals[category] += timing.categories[category];
    }
    if (timing.categories.unattributed === null) unattributedUnknown++;
    else totals.unattributed += timing.categories.unattributed;
  }
  for (const span of wire.orphanSpans ?? []) totals.uncertain += spanWall(span);
  const uncertainSpans = (wire.orphanSpans ?? []).length;
  let state;
  if (!recorded && !uncertainSpans) {
    state = capture.timing === true ? 'partial' : 'not-recorded';
  } else if (insufficient || unattributedUnknown || uncertainSpans || recorded !== steps.length) {
    state = 'partial';
  } else {
    state = 'recorded';
  }
  return {
    state,
    totals,
    uncertainSpans,
    unattributedKnown: unattributedUnknown === 0,
  };
}

function assessStep(step, expected, catalog) {
  const { observations, issues } = anchored(step, catalog);
  const matchesSchedule = step.name === expected?.name && step.input === expected.input;
  if (!matchesSchedule) issues.push('unexpected-bench-step');
  const probe = observations.find(mark => mark.role === 'probe');
  const proof = issues.length ? 'unresolved' : 'attributed';
  const difference = step.measured - step.reference;
  const measurement = difference === 0 ? 'matches-gauge' : 'off-gauge';
  const hardware = proof !== 'attributed' ? 'unknown' :
    probe.image === expectedProbe ? 'reference-part' : 'alternate-part';
  return {
    name: step.name,
    input: step.input,
    gauge: { expected: step.reference, sampled: step.measured, difference, state: measurement },
    proof,
    hardware,
    observations,
    issues,
    timing: stepTiming(step, probe),
  };
}

function sessionState(capture, parsed, steps) {
  const exit = capture.exit;
  if (parsed.integrity === 'invalid') {
    return { state: 'invalid', reason: parsed.issue };
  }
  if (parsed.pid !== null && parsed.pid !== exit.pid) {
    return { state: 'invalid', reason: 'bench PID differs from the supervised process' };
  }
  if (exit.issue) return { state: 'partial', reason: exit.issue };
  if (exit.signal) return { state: 'partial', reason: 'process signal: ' + exit.signal };
  if (exit.code !== 0) return { state: 'partial', reason: 'process exit: ' + exit.code };
  if (!parsed.ended) return { state: 'partial', reason: parsed.issue };
  if (steps.length !== checkpoints.length || steps.some(step => step.issues.includes('unexpected-bench-step'))) {
    return { state: 'invalid', reason: 'sealed schedule differs from the maintenance procedure' };
  }
  return { state: 'sealed', reason: null };
}

function countFindings(steps) {
  const counts = { attributed: 0, unresolved: 0, alternate: 0, offGauge: 0 };
  for (const step of steps) {
    if (step.proof === 'attributed') counts.attributed++;
    else counts.unresolved++;
    if (step.hardware === 'alternate-part') counts.alternate++;
    if (step.gauge.state === 'off-gauge') counts.offGauge++;
  }
  return counts;
}

function disposition(session, steps, counts) {
  if (session.state === 'invalid') return 'evidence-invalid';
  if (session.state === 'partial') return 'repeat-capture';
  if (counts.unresolved) return 'verify-attribution';
  if (counts.alternate || counts.offGauge) return 'service-required';
  if (steps.length === checkpoints.length) return 'reference-confirmed';
  return 'repeat-capture';
}

export function assess(capture) {
  const catalog = createCatalog(capture.images);
  const wire = decodeCapture(capture.stdout);
  const steps = wire.steps.map((step, index) => assessStep(step, checkpoints[index], catalog));
  const session = sessionState(capture, wire, steps);
  const counts = countFindings(steps);
  return {
    schema: 1,
    profile: capture.profile,
    startedAt: capture.startedAt,
    session,
    disposition: disposition(session, steps, counts),
    observedSteps: steps.length,
    scheduledSteps: checkpoints.length,
    counts,
    steps,
    timing: sessionTiming(steps, wire, capture),
  };
}

