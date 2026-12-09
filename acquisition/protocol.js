import { TextDecoder } from 'node:util';
import { buildMapIndex, decodeMap } from './maps.js';

const HEADER = /^BENCH 1 ([1-9][0-9]{0,9})$/;
const LABEL = '[a-z][a-z0-9-]{0,23}';
const INTEGER = '-?(?:0|[1-9][0-9]{0,9})';
const HEXSTAMP = '[0-9a-f]{1,16}';
const BEGIN = new RegExp('^BEGIN (' + LABEL + ') (' + INTEGER + ')$');
const HIT = new RegExp('^HIT (' + LABEL + ') ([0-9a-f]{1,16})$');
const END = new RegExp('^END (' + LABEL + ') (' + INTEGER + ') (' + INTEGER + ')$');
const SPAN = new RegExp('^SPAN (' + LABEL + ') (load|reference|probe|unload) (' +
  HEXSTAMP + ') (' + HEXSTAMP + ') (' + HEXSTAMP + ') (' + HEXSTAMP + ')$');
const MAX_MAPS = 256;
const MAX_HITS = 64;
const MAX_STEPS = 64;
const MAX_SPANS = 256;
const MAX_LINE = 4096;

export const MAX_STDOUT = 256 * 1024;
export const MAX_STDERR = 32 * 1024;

function signed32(text) {
  const number = Number(text);
  if (!Number.isInteger(number) || number < -2147483648 || number > 2147483647) {
    throw new Error('fixture measurement outside signed 32-bit range');
  }
  return number;
}

function beginPhase(match) {
  if (!match) throw new Error('expected step opening');
  return {
    name: match[1],
    input: signed32(match[2]),
    maps: [],
    anchors: [],
    spans: [],
  };
}

function takeMap(phase, line) {
  if (phase.anchors.length) throw new Error('mapping changed after observation in the same step');
  if (phase.maps.length === MAX_MAPS) throw new Error('mapping row limit exceeded');
  phase.maps.push(decodeMap(line.slice(4)));
}

function takeAnchor(phase, line) {
  if (!phase.maps.length) throw new Error('observation arrived before the mapping snapshot');
  if (phase.anchors.length === MAX_HITS) throw new Error('observation limit exceeded');
  const hit = HIT.exec(line);
  if (!hit) throw new Error('invalid observation record');
  phase.anchors.push({ label: hit[1], pc: BigInt('0x' + hit[2]) });
}

function finishPhase(phase, line) {
  const finish = END.exec(line);
  if (!finish || finish[1] !== phase.name) throw new Error('step closing does not match its opening');
  if (!phase.anchors.length) throw new Error('step contains no execution observations');
  return {
    ...phase,
    maps: buildMapIndex(phase.maps),
    reference: signed32(finish[2]),
    measured: signed32(finish[3]),
  };
}

function invalid(record, reason) {
  return { ...record, integrity: 'invalid', issue: reason };
}

export function decodeCapture(stdout) {
  const record = { pid: null, steps: [], ended: false, integrity: 'partial', issue: null, orphanSpans: [] };
  if (!Buffer.isBuffer(stdout) || stdout.length > MAX_STDOUT) {
    return invalid(record, 'capture size outside profile');
  }
  let current = null;
  let cursor = 0;
  let lineNumber = 0;
  let lastName = null;
  let spanCount = 0;
  const names = new Set();
  const pendingSpans = new Map();
  const sealedSteps = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function routeSpan(name, span) {
    if (span.label === 'load') {
      if (current?.name === name) throw new Error('load span recorded inside its own step');
      if (sealedSteps.has(name)) throw new Error('load span recorded after its step closed');
      const list = pendingSpans.get(name) ?? [];
      if (list.length) throw new Error('span label repeated within a step');
      list.push(span);
      pendingSpans.set(name, list);
      return;
    }
    if (span.label === 'unload') {
      const target = sealedSteps.get(name) ?? (current?.name === name ? current : null);
      if (!target) throw new Error('unload span recorded without its step');
      if (target.spans.some(item => item.label === 'unload')) {
        throw new Error('span label repeated within a step');
      }
      target.spans.push(span);
      return;
    }
    if (current?.name !== name) throw new Error('execution span recorded outside its step');
    if (current.spans.some(item => item.label === span.label)) {
      throw new Error('span label repeated within a step');
    }
    current.spans.push(span);
  }

  function takeSpan(line) {
    const match = SPAN.exec(line);
    if (!match) throw new Error('invalid span record');
    if (spanCount === MAX_SPANS) throw new Error('span limit exceeded');
    spanCount++;
    const span = {
      label: match[2],
      wallStart: BigInt('0x' + match[3]),
      wallEnd: BigInt('0x' + match[4]),
      cpuStart: BigInt('0x' + match[5]),
      cpuEnd: BigInt('0x' + match[6]),
    };
    if (span.wallEnd < span.wallStart || span.cpuEnd < span.cpuStart) {
      throw new Error('span clocks moved backward');
    }
    routeSpan(match[1], span);
  }

  function withOrphans(target) {
    for (const span of current?.spans ?? []) target.orphanSpans.push({ step: current.name, ...span });
    for (const [name, spans] of pendingSpans) {
      for (const span of spans) target.orphanSpans.push({ step: name, ...span });
    }
    return target;
  }

  try {
    while (cursor < stdout.length) {
      const lf = stdout.indexOf(10, cursor);
      const length = (lf === -1 ? stdout.length : lf) - cursor;
      if (length > MAX_LINE) throw new Error('line exceeds capture profile');
      if (lf === -1) {
        if (record.ended) throw new Error('bytes after terminal marker');
        return withOrphans({ ...record, issue: 'capture ended mid-record', orphanSpans: [...record.orphanSpans] });
      }
      lineNumber++;
      const line = decoder.decode(stdout.subarray(cursor, lf));
      cursor = lf + 1;
      if (record.ended) throw new Error('records after terminal marker');
      if (!record.pid) {
        const header = HEADER.exec(line);
        if (!header || Number(header[1]) > 2147483647) throw new Error('missing protocol header');
        record.pid = Number(header[1]);
      } else if (line.startsWith('SPAN ')) {
        takeSpan(line);
      } else if (!current) {
        if (line === 'DONE') {
          if (!lastName) throw new Error('terminal marker before first step');
          record.ended = true;
          continue;
        }
        if (record.steps.length >= MAX_STEPS) throw new Error('step limit exceeded');
        current = beginPhase(BEGIN.exec(line));
        if (names.has(current.name)) throw new Error('step name reused in one capture');
        names.add(current.name);
        current.spans = pendingSpans.get(current.name) ?? [];
        pendingSpans.delete(current.name);
      } else if (line.startsWith('MAP ')) {
        takeMap(current, line);
      } else if (line.startsWith('HIT ')) {
        takeAnchor(current, line);
      } else {
        const finished = finishPhase(current, line);
        record.steps.push(finished);
        sealedSteps.set(finished.name, finished);
        lastName = finished.name;
        current = null;
      }
    }
  } catch (error) {
    return invalid(record, 'record ' + lineNumber + ': ' + error.message);
  }
  if (record.ended) return { ...record, integrity: 'complete' };
  if (current) record.issue = 'unsealed step: ' + current.name;
  else if (!record.pid) record.issue = 'no capture header';
  else record.issue = 'terminal marker missing';
  return withOrphans(record);
}

