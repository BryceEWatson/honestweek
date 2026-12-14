// The opt-in AI-use evidence coverage. Every record is made up.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyze } from '../lib/ai-use/analyze.mjs';
import { prepareCoverage } from '../lib/ai-use/coverage.mjs';
import { renderJson, renderMarkdown } from '../lib/ai-use/render.mjs';
import { buildReport, parseAiUseArgs } from '../lib/ai-use.mjs';

const day = (n) => Date.parse(`2026-11-${String(n).padStart(2, '0')}T09:00:00Z`);
const record = (file, line, n, more = {}) => ({
  source: 'purview', file, line, t: day(n), actor: 'account-a', ip: 'address-a',
  recordType: 'CopilotInteraction', thirdParty: false, app: 'Word', thread: `thread-${n}`,
  contexts: {}, resources: [], web: false, plugins: 0, agent: false, jailbreaks: 0,
  prompts: 1, group: 'Copilot',
  _fields: { resources: true, messages: true, address: true, grouping: true, vendorSignals: true },
  ...more,
});
const input = (file, records) => ({ kind: 'purview', file, records, skipped: 0, ragged: 0, other: 0, columns: { hasCreationDate: true, hasUser: true } });

test('coverage is opt-in, so the existing report is byte-identical without it', () => {
  const records = [record('input 1', 2, 2)];
  const ordinary = analyze([input('input 1', records)]);
  const explicitOff = analyze([input('input 1', records)], { coverage: false });
  assert.equal(renderMarkdown(explicitOff), renderMarkdown(ordinary));
  assert.equal(renderJson(explicitOff), renderJson(ordinary));
  assert.equal('coverage' in ordinary, false);
  assert.doesNotMatch(renderMarkdown(ordinary), /Evidence coverage/);
  assert.equal(parseAiUseArgs(['--coverage']).flags.has('--coverage'), true);
});

test('records outside the requested period provide no reassurance about the requested dates', () => {
  const facts = analyze([input('input 1', [record('input 1', 2, 1)])], {
    coverage: true, from: '2026-12-01', to: '2026-12-31',
  });
  assert.equal(facts.totals.records, 0);
  assert.equal(facts.coverage.inputs[0].recordsUsed, 0);
  for (const q of facts.coverage.questions) assert.equal(q.answer, 'unknown', q.id);
});

test('an exact duplicate input counts once and an overlapping export cannot inflate totals', () => {
  const duplicate = analyze([
    input('input 1', [record('input 1', 2, 2)]),
    input('input 2', [record('input 2', 99, 2)]),
  ], { coverage: true });
  assert.equal(duplicate.totals.records, 1);
  assert.equal(duplicate.coverage.aggregation.duplicateInputs, 1);
  assert.match(duplicate.coverage.inputs[1].limitations.join(' '), /not counted again/);

  const overlap = analyze([
    input('input 1', [record('input 1', 2, 1), record('input 1', 3, 3)]),
    input('input 2', [record('input 2', 2, 2), record('input 2', 3, 4)]),
  ], { coverage: true });
  assert.equal(overlap.totals.records, 3, 'the later record inside input 1\'s observed span is left out');
  assert.equal(overlap.coverage.aggregation.overlappingInputs, 1);
  assert.equal(overlap.coverage.aggregation.recordsSuppressed, 1);
  assert.match(renderMarkdown(overlap), /prevents inflation but can under-count/);
});

test('different spend measures and unreadable totals do not establish a baseline', () => {
  const spend = (n, totals, unreadable = 0) => ({ kind: 'claude-spend', file: 'input ' + n, from: '2026-11-0' + n,
    to: '2026-11-0' + n, days: 1, rows: 1, lines: [2, 2], totals, missing: [], unreadable });
  for (const [a,b] of [
    [spend(1, { total_prompt_tokens: 1 }), spend(2, { total_net_spend_usd: 20 })],
    [spend(1, { total_prompt_tokens: 1 }), spend(2, { total_completion_tokens: 20 })],
    [spend(1, { total_net_spend_usd: 1 }), spend(2, { total_gross_spend_usd: 20 })],
    [spend(1, { total_prompt_tokens: 1 }), spend(2, { total_prompt_tokens: 20 }, 1)],
  ]) {
    const facts = analyze([a,b], { coverage: true });
    const q = facts.coverage.questions.find((x) => x.id === 'usage-jump');
    assert.equal(q.availability, 'limited');
    assert.equal(q.answer, 'unknown');
    assert.ok(!facts.flags.some((f) => f.id === 'usage-jump'));
  }
  const valid = analyze([spend(1, { total_prompt_tokens: 1 }), spend(2, { total_prompt_tokens: 20 })], { coverage: true });
  assert.ok(valid.flags.some((f) => f.id === 'usage-jump'));
});

test('overlapping spend periods are not compared or added in coverage mode', () => {
  const spend = (file, from, to, tokens) => ({ kind: 'claude-spend', file, from, to, days: 14, rows: 1, ragged: 0, lines: [2, 2], totals: { total_prompt_tokens: tokens }, missing: [], unreadable: 0 });
  const facts = analyze([
    spend('input 1', '2026-11-01', '2026-11-14', 100),
    spend('input 2', '2026-11-08', '2026-11-21', 1000),
  ], { coverage: true });
  assert.equal(facts.coverage.aggregation.spendReportsSuppressed, 1);
  assert.equal(facts.flags.some((f) => f.id === 'usage-jump'), false);
  const q = facts.coverage.questions.find((x) => x.id === 'usage-jump');
  assert.equal(q.availability, 'limited');
  assert.equal(q.answer, 'unknown');
});

test('missing fields stay unknown instead of becoming reassurance, and the observed scope is explicit', () => {
  const sparse = record('input 1', 2, 10, {
    actor: null, ip: null, thread: null, app: null,
    _fields: { resources: false, messages: false, address: false, grouping: false, vendorSignals: false },
  });
  const facts = analyze([input('input 1', [sparse])], { from: '2026-11-01', to: '2026-11-30', coverage: true });
  assert.deepEqual(facts.coverage.scope.requested, { from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(facts.coverage.scope.observed, { first: '2026-11-10', last: '2026-11-10' });
  assert.match(facts.coverage.scope.statement, /not proof the export covered every day/);
  for (const id of ['reach', 'record-reads', 'duplicate-requests', 'new-address', 'vendor-alerts']) {
    const q = facts.coverage.questions.find((x) => x.id === id);
    assert.equal(q.answer, 'unknown', id);
    assert.equal(q.availability, 'limited', id);
  }
});

test('an organisation-wide span does not invent a per-person address baseline', () => {
  const facts = analyze([input('input 1', [
    record('input 1', 2, 1, { actor: 'account-a', ip: 'address-a' }),
    record('input 1', 3, 20, { actor: 'account-b', ip: 'address-b' }),
  ])], { coverage: true });
  const q = facts.coverage.questions.find((x) => x.id === 'new-address');
  assert.equal(q.availability, 'limited');
  assert.equal(q.answer, 'unknown');
  assert.match(q.detail, /for every person/);
});

test('coverage scans a large export without spreading all timestamps onto the call stack', () => {
  const records = Array.from({ length: 150000 }, (_, i) => ({ t: day(1) + i, file: 'input 1', line: i + 2 }));
  const prepared = prepareCoverage([{ ...input('input 1', records), _sourceKey: 'large-made-up-input' }]);
  assert.deepEqual(prepared.diagnostics[0].observed, { first: '2026-11-01', last: '2026-11-01' });
  assert.equal(prepared.diagnostics[0].recordsUsed, 150000);
});

test('ranked coverage follow-ups all carry numbered record receipts', () => {
  const flagged = record('input 1', 7, 10, { jailbreaks: 1 });
  const facts = analyze([input('input 1', [flagged])], { coverage: true });
  assert.equal(facts.coverage.questions.find((x) => x.id === 'activity').answer, 'observed');
  assert.equal(facts.coverage.questions.find((x) => x.id === 'reach').answer, 'observed');
  assert.ok(facts.coverage.followUps.length > 0);
  assert.deepEqual(facts.coverage.followUps.map((x) => x.rank), facts.coverage.followUps.map((_, i) => i + 1));
  for (const followUp of facts.coverage.followUps) {
    assert.ok(followUp.records.length > 0);
    assert.ok(followUp.records.every((r) => r.file === 'input 1' && Number.isInteger(r.line)));
  }
  assert.match(renderMarkdown(facts), /Receipts: input 1 line 7/);
});

test('buildReport adds coverage to every format only when requested', () => {
  const inputs = [input('input 1', [record('input 1', 2, 2)])];
  const plain = JSON.parse(buildReport({ inputs, out: 'report.json' }).text);
  const covered = JSON.parse(buildReport({ inputs, out: 'report.json', coverage: true }).text);
  assert.equal('coverage' in plain, false);
  assert.equal(Array.isArray(covered.coverage.questions), true);
  for (const out of ['report.md', 'report.html']) {
    const report = buildReport({ inputs, out, coverage: true });
    assert.equal(report.ok, true, out);
    assert.match(report.text, /Evidence coverage/);
    if (out.endsWith('.html')) {
      assert.match(report.text, /<table class="questions">/);
      assert.match(report.text, /@media\(max-width:38rem\)/);
    }
  }
});
