import test from 'node:test';
import assert from 'node:assert/strict';
import { Script } from 'node:vm';
import { renderDashboard } from '../lib/review/dashboard.mjs';
import { shareReports } from '../lib/review/share.mjs';

function report() {
  return {
    schema: 'honestweek.review/1',
    demo: false,
    createdAt: '2026-12-14T16:00:00.000Z',
    since: '2026-12-01T16:00:00.000Z',
    window: { from: '2026-12-01', to: '2026-12-07', timezone: 'Etc/UTC' },
    sessions: 8,
    toolCalls: 42,
    limited: false,
    statusCounts: { unchecked: 1, undetectable: 2 },
    projects: [{ label: 'Example service', sessions: ['ss-aaaaaaaaaaaa'] }],
    git: { linked: 3, eligibleCommits: 4, readable: 1, unreadable: 0 },
    verification: {
      counts: { unreadMessages: 0, messages: 12 },
      rows: [{
        kind: 'claim', claimKind: 'tests-pass', state: 'stale', change: 'changed', was: 'current',
        at: '2026-12-04T12:00:00.000Z', sessionId: 'ss-aaaaaaaaaaaa', stepId: 'ev-bbbbbbbbbbbb',
        backingStepId: 'ev-cccccccccccc', reason: 'The revision changed after the check.',
        receipt: { kind: 'log-record', sourceId: 'ss-aaaaaaaaaaaa', offset: 1, length: 2, digest: 'abcdefghijklmnop' },
      }],
    },
    findings: [{
      key: 'pf-aaaaaaaaaaaa', pattern: 'claim-after-check', version: 'abcdefghijklmnopqrstuvwx',
      severity: 'look', decision: 'unjudged', change: 'new', session: 'ss-aaaaaaaaaaaa',
      event: 'ev-bbbbbbbbbbbb', at: '2026-12-04T12:00:00.000Z', note: 'A check was followed by an edit.',
    }],
    followUp: [{
      kind: 'stale', state: 'open', session: 'ss-aaaaaaaaaaaa', event: 'ev-bbbbbbbbbbbb',
      at: '2026-12-04T12:00:00.000Z', note: 'A stale claim needs review <img src=x onerror=alert(1)>.',
      evidenceEvent: 'ev-cccccccccccc', laterEvent: 'ev-dddddddddddd', next: 'Run the check on the exact revision.',
      pattern: 'claim-after-check', key: 'pf-aaaaaaaaaaaa',
    }],
    rules: [{
      pattern: 'claim-after-check', headline: 'Claim after a stale check', followUp: 'seen-again',
      action: 'Run the check again after the final edit.',
      priority: { useful: 1, routine: 0, wrong: 0, unsure: 0, unjudged: 1 },
      comparison: { previousAffected: 2, previousSessions: 10, affected: 1, sessions: 8 },
    }],
    sample: [{ session: 'ss-eeeeeeeeeeee', event: 'ev-ffffffffffff' }],
    outstanding: [],
    misses: [],
  };
}

const repeatPatterns = new Set(['oversized-tool-output', 'overthinking', 'cache-miss']);

function dashboardData(html) {
  const text = html.match(/<script id="dashboard-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(text, 'the dashboard data contract is embedded');
  return JSON.parse(text);
}

function eventId(number) {
  const suffix = number.toString(16).replace(/[0-9a-f]/g, (digit) => 'abcdefghijklmnop'[parseInt(digit, 16)]);
  return `ev-${suffix.padStart(12, 'a')}`;
}

function attentionReport() {
  const input = report();
  const sessions = ['ss-aaaaaaaaaaaa', 'ss-bbbbbbbbbbbb'];
  input.projects = [
    { label: 'Same visible label', sessions: [sessions[0]] },
    { label: 'Same visible label', sessions: [sessions[1]] },
  ];
  input.limited = true;
  input.findings = [];
  const keys = 'abcdefghijklmnop'.split('').map((letter) => `pf-${letter.repeat(12)}`);
  const events = 'abcdefghijklmnop'.split('').map((letter) => `ev-${letter.repeat(12)}`);
  const addFinding = ({ pattern, session = sessions[0], version = 'a'.repeat(24), severity = 'look', decision = 'unjudged' }) => {
    const index = input.findings.length;
    input.findings.push({
      key: keys[index], pattern, version, severity, decision, change: 'new', session,
      event: events[index], at: `2026-12-04T${String(10 + index).padStart(2, '0')}:00:00.000Z`,
      note: `${pattern} observation ${index + 1}`,
    });
  };
  addFinding({ pattern: 'oversized-tool-output' });
  addFinding({ pattern: 'oversized-tool-output' });
  addFinding({ pattern: 'oversized-tool-output', decision: 'routine' });
  addFinding({ pattern: 'cache-miss', version: 'b'.repeat(24) });
  addFinding({ pattern: 'cache-miss', version: 'b'.repeat(24) });
  addFinding({ pattern: 'overthinking', session: sessions[1], version: 'c'.repeat(24) });
  addFinding({ pattern: 'overthinking', session: sessions[1], version: 'c'.repeat(24) });
  addFinding({ pattern: 'secret-exposure' });
  addFinding({ pattern: 'cache-miss', version: null });

  const at = (hour) => `2026-12-05T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const event = {
    failed: eventId(100), laterFailed: eventId(101), ambiguous: eventId(102), ambiguousLater: eventId(103),
    recovered: eventId(104), recoveredLater: eventId(105), missing: eventId(106), unread: eventId(107),
    failedClaim: eventId(108), claimLater: eventId(109), reviewClaim: eventId(110), stale: eventId(111),
    earlier: eventId(112),
  };
  const row = (kind, state, sessionId, stepId, hour) => ({
    kind, state, sessionId, stepId, at: at(hour), change: 'baseline',
    receipt: { kind: 'log-record', sourceId: sessionId, offset: hour, length: 1, digest: 'abcdefghijklmnop' },
  });
  input.verification.rows = [
    row('test-result', 'failed', sessions[0], event.failed, 10),
    row('test-result', 'failed', sessions[0], event.laterFailed, 11),
    row('test-result', 'failed', sessions[0], event.ambiguousLater, 12),
    row('test-result', 'current', sessions[0], event.ambiguousLater, 12),
    row('test-result', 'current', sessions[0], event.recoveredLater, 13),
    { ...row('claim', 'unlinked', sessions[0], event.missing, 14), claimKind: 'done' },
    { ...row('claim', 'unread', sessions[0], event.unread, 15), claimKind: 'done' },
    { ...row('claim', 'failed', sessions[1], event.failedClaim, 16), claimKind: 'tests-pass', backingStepId: event.failed },
    row('test-result', 'failed', sessions[1], event.claimLater, 17),
  ];
  const item = (kind, state, session, event, hour, extra = {}) => ({
    kind, state, session, event, at: at(hour), note: `${kind} ${event}`,
    evidenceEvent: null, laterEvent: null, next: 'Inspect the typed record.', ...extra,
  });
  input.followUp = [
    ...Array.from({ length: 55 }, (_, index) => item('scope', 'uncertain', sessions[index % 2], eventId(200 + index), 1)),
    item('failed-recovery', 'open', sessions[0], event.failed, 10, {
      evidenceEvent: event.failed, laterEvent: event.laterFailed,
      attempts: [
        { event: event.failed, relation: 'initial', result: 'failed', reason: 'recorded failure' },
        { event: event.laterFailed, relation: 'retry', result: 'failed', coverage: { selected: 'unit' } },
      ],
    }),
    item('failed-recovery', 'open', sessions[0], event.ambiguous, 12, { evidenceEvent: event.ambiguous, laterEvent: event.ambiguousLater }),
    item('review-claim', 'uncertain', sessions[0], event.reviewClaim, 13, { key: keys[0], pattern: 'claim-contradicts-evidence' }),
    item('failed-claim', 'open', sessions[1], event.failedClaim, 16, { evidenceEvent: event.failed, laterEvent: event.claimLater }),
    item('unchecked', 'uncertain', sessions[0], event.missing, 14),
    item('unchecked', 'uncertain', sessions[0], event.unread, 15),
    item('stale', 'open', sessions[0], event.stale, 18),
    item('failed-recovery', 'recovered', sessions[0], event.recovered, 19, { laterEvent: event.recoveredLater }),
  ];
  input.outstanding = [{
    key: 'pf-pppppppppppp', pattern: 'old-check', decision: 'useful', severity: 'look',
    version: 'p'.repeat(24), session: sessions[0], event: event.earlier, at: at(9), judgedAt: at(9),
  }];
  input.trace = [
    { event: event.failed, session: sessions[0], at: at(10), kind: 'test-result', result: 'failed', failed: 2, passed: 7 },
    { event: event.laterFailed, session: sessions[0], at: at(11), kind: 'test-result', result: 'failed', failed: 1, passed: 8 },
  ];
  return input;
}

function worksheetFor(input) {
  return ['# Edit the middle word only. Keep the key and version.',
    ...input.findings.map((finding) => `${finding.key} ${finding.decision} ${finding.version ?? 'unknown'}`),
  ].join('\n') + '\n';
}

test('renders an offline private dashboard with cases, receipts, adjudication and sanitized sharing', () => {
  const html = renderDashboard(report(), '# worksheet\npf-aaaaaaaaaaaa unjudged abcdefghijklmnopqrstuvwx\n');
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /Private work review/);
  assert.match(html, /No network access/);
  assert.match(html, /Missing proof is not failure/);
  assert.match(html, /All projects/);
  assert.match(html, /Example service/);
  assert.match(html, /Inspect timeline/);
  assert.match(html, /honestweek problems/);
  assert.match(html, /Download judgments worksheet/);
  assert.match(html, /data-judgment/);
  assert.match(html, /--judgments/);
  assert.match(html, /Download HTML/);
  assert.match(html, /Download Markdown/);
  assert.match(html, /Print \/ save PDF/);
  assert.match(html, /The private review is not a share report/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<script[^>]+src=/);
  assert.doesNotMatch(html, /<link[^>]+href=/);
  const embedded = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(embedded, 'the interactive script is present');
  assert.doesNotThrow(() => new Script(embedded));
});

test('bounds long case and evidence lists behind incremental controls', () => {
  const input = report();
  input.followUp = Array.from({ length: 120 }, (_, index) => ({
    ...input.followUp[0], event: `ev-${String(index).padStart(12, 'a')}`, note: `Review case ${index + 1}`,
  }));
  input.verification.rows = Array.from({ length: 205 }, (_, index) => ({
    ...input.verification.rows[0], stepId: `ev-${String(index).padStart(12, 'b')}`,
  }));
  const html = renderDashboard(input, '# worksheet\n');
  assert.match(html, /id="more-cases">Show 50 more/);
  assert.match(html, /Showing 50 of 120/);
  assert.match(html, /id="more-evidence">Show 100 more/);
  assert.match(html, /Showing 100 of 205/);
  assert.match(html, /data-case-index="50" hidden/);
  assert.match(html, /data-row-index="100" hidden/);
});

test('escapes hostile report strings in static markup and embedded JSON', () => {
  const input = report();
  input.projects[0].label = '</script><script>globalThis.pwned = true</script>';
  const html = renderDashboard(input, '</script><script>globalThis.worksheetPwned = true</script>');
  assert.doesNotMatch(html, /<\/script><script>globalThis\./);
  assert.equal((html.match(/<script(?:\s|>)/g) ?? []).length, 2);
  assert.match(html, /\\u003c\/script\\u003e/);
});

test('refuses to render a value that is not a review report', () => {
  assert.throws(() => renderDashboard({}, ''), /redacted private review report/);
});

test('earlier concerns remain visible even if the current window has no cases', () => {
  const input = report();
  input.followUp = [];
  input.findings = [];
  input.outstanding = [{ key: 'pf-abcdefghijkl', pattern: 'old-check', decision: 'useful',
    session: 'old-session', event: 'old-event', at: '2025-03-04T10:00:00.000Z' }];
  const html = renderDashboard(input, '');
  const section = html.split('<details class="section carried">')[1].split('</details>')[0];
  assert.match(section, /1 earlier concern/);
  assert.match(section, /old-check.*useful.*old-session \/ old-event/s);
  assert.match(section, /absent from this window/);
});

test('attention remains off by default and the explicit off path is byte-identical', () => {
  const input = attentionReport();
  const sheet = worksheetFor(input);
  const before = renderDashboard(input, sheet);
  const off = renderDashboard(input, sheet, { attention: false });
  assert.equal(off, before);
  assert.equal(dashboardData(before).attention, undefined);
  assert.doesNotMatch(before, /data-attention-controls|attention-case-toggle|attention-repeat-toggle/);
});

test('the opt-in dashboard exposes independent attention controls and stable HTML hooks', () => {
  const input = attentionReport();
  const html = renderDashboard(input, worksheetFor(input), { attention: true });
  const data = dashboardData(html);
  assert.equal(data.attention?.enabled, true);
  const linked = input.followUp.find(item => item.key);
  const card = html.split('data-case-index="' + input.followUp.indexOf(linked) + '"')[1].split('>')[0];
  const search = card.match(/data-search="([^"]+)"/)[1];
  for (const id of [linked.key, linked.session, linked.event]) assert.ok(search.includes(id.toLowerCase()));
  assert.match(html, /data-attention-controls/);
  assert.match(html, /id="attention-case-toggle"/);
  assert.match(html, /id="attention-repeat-toggle"/);
  assert.match(html, /id="judgment-repeat-toggle"/);
  assert.match(html, /data-attention-section="failed-again"/);
  assert.match(html, /data-attention-section="claims"/);
  assert.match(html, /data-judgment-group/);
  assert.match(html, /data-attention-case-index="55"/,
    'the failed retry beyond the first 50 cases has a direct route');
  assert.match(html, /data-case-index="56"/,
    'an inconsistent attention candidate remains in the complete case list');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.doesNotThrow(() => new Script(scripts.at(-1)[1]), 'the opt-in interaction script parses');
  assert.match(scripts.at(-1)[1], /group\.open = !!repeatToggle\?\.disabled \|\| !repeatToggle\?\.checked/,
    'a disabled or unchecked fold control leaves every member expanded');
  assert.match(scripts.at(-1)[1], /if \(matches && \(q \|\| project\)\) group\.open = true/,
    'search and project matches open a folded group');
  assert.match(scripts.at(-1)[1], /row\.hidden = !!q && !row\.dataset\.search\.includes\(q\)/,
    'a match on one member does not reveal the entire bucket');
  assert.match(html, /Fold repeated findings in Judgments/);
});

test('attention uses typed same-session outcomes and keeps review warnings distinct from failed claims', () => {
  const input = attentionReport();
  const attention = dashboardData(renderDashboard(input, worksheetFor(input), { attention: true })).attention;
  assert.deepEqual(attention.cases.failedAgain.map((item) => ({
    index: item.index, session: item.session, event: item.event, laterEvent: item.laterEvent, laterState: item.laterState,
  })), [{
    index: 55, session: 'ss-aaaaaaaaaaaa', event: eventId(100),
    laterEvent: eventId(101), laterState: 'failed',
  }]);
  assert.deepEqual(attention.cases.claims.map((item) => ({
    index: item.index, kind: item.kind, state: item.state, laterState: item.laterState,
  })), [
    { index: 57, kind: 'review-claim', state: 'uncertain', laterState: null },
    { index: 58, kind: 'failed-claim', state: 'open', laterState: 'failed' },
  ]);
  assert.deepEqual(attention.cases.counts, {
    stale: 1, missing: 1, unreadable: 1, recovered: 1, earlier: 1, unknown: 1,
  });
  assert.deepEqual(attention.cases.unknown.map((item) => ({ index: item.index, reason: item.reason })), [
    { index: 56, reason: 'ambiguous-later-result' },
  ]);
  const html = renderDashboard(input, worksheetFor(input), { attention: true });
  assert.match(html, /data-case-index="59"[^>]+data-attention-class="missing"/);
  assert.match(html, /data-case-index="60"[^>]+data-attention-class="unreadable"/);
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  assert.match(script, /attentionClassFilter = value/);
  assert.match(script, /by\('#case-search'\)\.value = ''/,
    'a direct attention link clears stale case filters before applying its typed class');
});

test('a stale claim with a later pass is reachable from both counted shortcuts', () => {
  const input = attentionReport();
  const index = input.followUp.findIndex(item => item.kind === 'stale');
  input.followUp[index].state = 'recovered';
  const html = renderDashboard(input, worksheetFor(input), { attention: true });
  const { cases, attention } = dashboardData(html);
  for (const name of ['stale', 'recovered']) {
    const visible = cases.flatMap((item, i) => item.attentionClass.split(' ').includes(name) ? [i] : []);
    assert.ok(visible.includes(index));
    assert.deepEqual(visible, attention.cases.filters[name]);
    assert.equal(visible.length, attention.cases.counts[name]);
  }
});

test('case inspection keeps typed attempt history, reason and coverage available to the local dialog', () => {
  const input = attentionReport();
  const html = renderDashboard(input, worksheetFor(input), { attention: true });
  const data = dashboardData(html);
  assert.deepEqual(data.report.followUp[55].attempts.map(({ relation, result, reason, coverage }) =>
    ({ relation, result, reason, coverage })), [
    { relation: 'initial', result: 'failed', reason: 'recorded failure', coverage: undefined },
    { relation: 'retry', result: 'failed', reason: undefined, coverage: { selected: 'unit' } },
  ]);
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
  for (const field of ['source?.attempts', 'attempt.relation', 'attempt.reason', 'row.reason', 'attempt.coverage', 'row.coverage']) {
    assert.ok(script.includes(field), field);
  }
});

test('repeat folding preserves every finding key and never mixes projects, versions, severity or decisions', () => {
  const input = attentionReport();
  const attention = dashboardData(renderDashboard(input, worksheetFor(input), { attention: true })).attention;
  const { groups, singles } = attention.judgments;
  const flattened = [...groups.flatMap((group) => group.members.map((member) => member.key)),
    ...singles.map((single) => single.key)].sort();
  assert.deepEqual(flattened, input.findings.map((finding) => finding.key).sort(),
    'the expanded key multiset equals the input finding multiset');
  assert.equal(groups.length, 3, 'only repeat buckets with two or more members fold');
  for (const group of groups) {
    assert.ok(repeatPatterns.has(group.pattern));
    assert.equal(group.count, group.members.length);
    assert.equal(group.earliest, group.members[0].at);
    assert.equal(group.latest, group.members.at(-1).at);
    assert.ok(group.projectId);
    assert.ok(group.members.every((member) => member.session === group.session));
    assert.ok(group.members.every((member) => member.pattern === group.pattern));
    assert.ok(group.members.every((member) => member.version === group.version));
    assert.ok(group.members.every((member) => member.severity === group.severity));
    assert.ok(group.members.every((member) => member.decision === group.decision));
  }
  const projectIds = new Map(groups.map((group) => [group.session, group.projectId]));
  assert.notEqual(projectIds.get('ss-aaaaaaaaaaaa'), projectIds.get('ss-bbbbbbbbbbbb'),
    'identical display labels do not merge project identities');
  assert.ok(singles.some((single) => single.pattern === 'secret-exposure'),
    'the rare warning beside repeat findings stays separate');
  assert.ok(singles.some((single) => single.pattern === 'cache-miss' && single.version === null),
    'an unknown version falls back to a full individual row');
  assert.ok(singles.some((single) => single.pattern === 'oversized-tool-output' && single.decision === 'routine'),
    'a changed decision splits the repeat bucket');
});

test('attention keeps individual judgment controls searchable and project filters use opaque identities', () => {
  const input = attentionReport();
  const html = renderDashboard(input, worksheetFor(input), { attention: true });
  assert.equal((html.match(/data-judgment(?:\s|>)/g) ?? []).length, input.findings.length,
    'there is still one judgment select per finding');
  const labels = [...html.matchAll(/<option value="([^"]+)" data-judgment-project>Same visible label<\/option>/g)];
  assert.equal(labels.length, 2);
  assert.notEqual(labels[0][1], labels[1][1]);
  for (const finding of input.findings) assert.match(html, new RegExp(`data-member-key="${finding.key}"`));
  const secondMember = input.findings[1];
  assert.match(html, new RegExp(`data-judgment-group[^>]+data-search="[^"]*${secondMember.key}`),
    'group search text includes members hidden by the collapsed view');
});

test('attention rendering does not mutate report, worksheet or recipient artifacts', () => {
  const input = attentionReport();
  const sheet = worksheetFor(input);
  const reportBefore = structuredClone(input);
  const sharesBefore = shareReports(input);
  const data = dashboardData(renderDashboard(input, sheet, { attention: true }));
  assert.deepEqual(input, reportBefore);
  assert.deepEqual(data.report, reportBefore);
  assert.equal(data.worksheetText, sheet);
  assert.deepEqual(data.shares, sharesBefore);
});

test('attention handles an empty partial window without inventing a clean result', () => {
  const input = attentionReport();
  input.findings = [];
  input.followUp = [];
  input.verification.rows = [];
  input.outstanding = [];
  const html = renderDashboard(input, '# empty\n', { attention: true });
  const attention = dashboardData(html).attention;
  assert.equal(input.limited, true);
  assert.deepEqual(attention.cases.failedAgain, []);
  assert.deepEqual(attention.cases.claims, []);
  assert.deepEqual(attention.judgments.groups, []);
  assert.deepEqual(attention.judgments.singles, []);
  assert.match(html, /Partial window/);
  assert.match(html, /No actionable cases were emitted/);
  assert.doesNotMatch(html, /everything passed|all clear/i);
});
