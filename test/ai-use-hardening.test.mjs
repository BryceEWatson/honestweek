// The AI-use report's fixes from an independent review: input file names stay out of the report,
// empty policy details aren't blocks, a renamed person stays one person, bulk uploads aren't
// machine speed, exports are worded by type, a broken CSV is refused, records with no key aren't
// grouped, and the scrub catches international phone numbers and short labelled secrets. Every
// record here is made up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { analyze, exportSays, THRESHOLDS } from '../lib/ai-use/analyze.mjs';
import { actorKey, CLAUDE_AUDIT_COLUMNS, exportKind, InputError, readClaudeAudit, readClaudeSpend } from '../lib/ai-use/claude-org.mjs';
import { parseCsv } from '../lib/ai-use/csv.mjs';
import { hasPolicy, readPurview } from '../lib/ai-use/purview.mjs';
import { renderJson, renderMarkdown } from '../lib/ai-use/render.mjs';
import { createReportScrubber, scrubPersonal } from '../lib/ai-use/scrub.mjs';
import { run } from '../lib/ai-use.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';

const ROOT = new URL('..', import.meta.url);
const cell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const csv = (header, rows) => [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
const PURVIEW_HEAD = ['CreationDate', 'UserIds', 'Operations', 'AuditData'];
const ad = (o) => JSON.stringify({ RecordType: 261, Operation: 'CopilotInteraction', ...o });
const auditRow = (t, actor, event, ip, info = '{}') => [t, actor, event, info, '{"type":"account"}', ip, '', '', ''];

function write(dir, name, text) {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
}

test("an input file's name never reaches the report; it's numbered there and named only in the terminal", async () => {
  const dir = makeTempDir('hw-aiuse-names-');
  const path = write(dir, 'Jane Doe - Contoso Copilot.csv', csv(PURVIEW_HEAD, [
    ['2026-11-02T09:00:00Z', 'a@example.com', 'CopilotInteraction', ad({ CreationTime: '2026-11-02T09:00:00', CopilotEventData: { AppHost: 'Word', ThreadId: 't1' } })],
  ]));
  for (const ext of ['md', 'html', 'json']) {
    const o = { out: '', err: '' };
    const code = await run(['--purview', path, '--out', `r.${ext}`], { cwd: dir, out: (s) => (o.out += s), err: (s) => (o.err += s) });
    assert.equal(code, 0, o.err);
    const text = readFileSync(join(dir, `r.${ext}`), 'utf8');
    assert.ok(!/Jane|Doe|Contoso/.test(text), `${ext}: the file name leaked`);
    assert.match(text, /input 1/);
    assert.match(o.out, /input 1: .*Jane Doe - Contoso Copilot\.csv/, 'the terminal says which file input 1 is');
  }
});

test('a Purview resource is blocked only when PolicyDetails has content or Status says so', () => {
  for (const empty of [[], {}, '', '[]', '{}', 'null', null, [{}], { Policies: [] }]) assert.equal(hasPolicy(empty), false, JSON.stringify(empty));
  for (const full of [{ PolicyId: 'p1' }, [{ PolicyId: 'p1' }], '{"PolicyId":"p1"}', 'a policy']) assert.equal(hasPolicy(full), true, JSON.stringify(full));
  assert.equal(hasPolicy('{"PolicyId":'), false, 'damaged JSON is not read as a block');
  const dir = makeTempDir('hw-aiuse-policy-');
  const path = write(dir, 'p.csv', csv(PURVIEW_HEAD, [
    ['2026-11-02T09:00:00Z', 'a@example.com', 'CopilotInteraction', ad({ CreationTime: '2026-11-02T09:00:00', CopilotEventData: { AppHost: 'Word', AccessedResources: [{ Id: 'r1', PolicyDetails: [] }, { Id: 'r2', PolicyDetails: {} }] } })],
    ['2026-11-02T10:00:00Z', 'a@example.com', 'CopilotInteraction', ad({ CreationTime: '2026-11-02T10:00:00', CopilotEventData: { AppHost: 'Word', AccessedResources: [{ Id: 'r3', PolicyDetails: [{ PolicyId: 'p1' }] }] } })],
  ]));
  const p = readPurview(path);
  assert.deepEqual(p.records.map((r) => r.resources.map((x) => x.blocked)), [[false, false], [true]]);
  const blocked = analyze([p]).flags.find((f) => f.id === 'blocked');
  assert.equal(blocked.count, 1);
});

test("a Claude person is keyed by actor_info's uuid, so a name change keeps one person and their address baseline", () => {
  assert.equal(actorKey('{"uuid":"u1","name":"Old Name"}'), actorKey('{"uuid":"u1","name":"New Name"}'));
  assert.equal(actorKey('not json'), 'not json');
  assert.equal(actorKey('{"name":"no uuid"}'), '{"name":"no uuid"}');
  assert.equal(actorKey(''), null);
  const dir = makeTempDir('hw-aiuse-rename-');
  const path = write(dir, 'a.csv', csv(CLAUDE_AUDIT_COLUMNS, [
    auditRow('2026-11-01T09:00:00Z', '{"uuid":"u1","name":"Old Name"}', 'user_signed_in_sso', '192.0.2.1'),
    auditRow('2026-11-09T09:00:00Z', '{"uuid":"u1","name":"Old Name"}', 'user_name_changed', '192.0.2.1'),
    auditRow('2026-11-09T10:00:00Z', '{"uuid":"u1","name":"New Name"}', 'user_signed_in_sso', '198.51.100.7'),
  ]));
  const f = analyze([readClaudeAudit(path)]);
  assert.equal(f.totals.people, 1);
  const fresh = f.flags.find((x) => x.id === 'new-address');
  assert.ok(fresh, 'the sign-in from a new address after the rename is flagged');
  assert.deepEqual(fresh.records.map((r) => r.line), [4]);
});

test('a normal multi-file upload is not machine speed; a much larger burst of uploads still is, and the thresholds say so', () => {
  const dir = makeTempDir('hw-aiuse-bulk-');
  const run = (event, k, stepSec) => {
    const rows = Array.from({ length: k }, (_, i) => auditRow(new Date(Date.parse('2026-11-02T09:00:00Z') + i * stepSec * 1000).toISOString(), '{"uuid":"u1"}', event, '192.0.2.1'));
    return analyze([readClaudeAudit(write(dir, `${event}-${k}.csv`, csv(CLAUDE_AUDIT_COLUMNS, rows)))]);
  };
  assert.ok(!run('file_uploaded', 10, 3).flags.some((f) => f.id === 'duplicate-requests'), '10 uploads in 27 seconds');
  assert.ok(!run('project_document_created', 40, 1).flags.some((f) => f.id === 'duplicate-requests'), '40 project documents in 39 seconds');
  assert.ok(run('file_uploaded', THRESHOLDS.bulkEventBurstMin, 1).flags.some((f) => f.id === 'duplicate-requests'));
  const other = run('conversation_created', 10, 3);
  assert.ok(other.flags.some((f) => f.id === 'duplicate-requests'), 'other events keep the lower threshold');
  assert.match(renderMarkdown(other), new RegExp(`${THRESHOLDS.bulkEventBurstMin} or more for ${THRESHOLDS.bulkEventsName}`));
  const unknown = ['an_undocumented_event', 'another_undocumented_event'].flatMap((ev, k) => Array.from({ length: 5 }, (_, i) => auditRow(`2026-11-02T09:00:${String(i * 2 + k).padStart(2, '0')}Z`, '{"uuid":"u1"}', ev, '192.0.2.1')));
  assert.ok(!analyze([readClaudeAudit(write(dir, 'unknown.csv', csv(CLAUDE_AUDIT_COLUMNS, unknown)))]).flags.some((f) => f.id === 'duplicate-requests'), 'two different undocumented events are not one event');
});

test("a data export is worded by its export_type in fixed words, never the raw value, and says when Anthropic started it", () => {
  for (const [v, kind] of [['All organization data', 'all'], ['all_org_data', 'all'], ['ORG', 'all'], ['jane_doe', 'other'], ['user_data', 'other'], [['all'], 'other'], [undefined, null], ['  ', null]]) assert.equal(exportKind(v), kind, JSON.stringify(v));
  const dir = makeTempDir('hw-aiuse-export-');
  const path = write(dir, 'a.csv', csv(CLAUDE_AUDIT_COLUMNS, [
    auditRow('2026-11-02T09:00:00Z', '{"uuid":"u1"}', 'org_data_export_started', '192.0.2.1', '{"export_type":"all_organization_data","initiated_by_anthropic":"yes"}'),
    auditRow('2026-11-03T09:00:00Z', '{"uuid":"u1"}', 'org_data_export_started', '192.0.2.1', '{"initiated_by_anthropic":"no"}'),
    auditRow('2026-11-04T09:00:00Z', '{"uuid":"u1"}', 'org_data_export_started', '192.0.2.1', '{"export_type":"jane_doe"}'),
    auditRow('2026-11-05T09:00:00Z', '{"uuid":"u1"}', 'org_data_export_started', '192.0.2.1', '{"export_type":"Jane Doe private export","initiated_by_anthropic":true}'),
  ]));
  const a = readClaudeAudit(path);
  assert.deepEqual(a.records.map((r) => [r.exportType, r.byAnthropic]), [['all', true], [null, false], ['other', false], ['other', true]]);
  const facts = analyze([a]);
  const flag = facts.flags.find((f) => f.id === 'data-export');
  assert.equal(flag.sign, 'An organisation data export');
  assert.match(flag.says, /an export of all organisation data, 2 exports of a type Anthropic doesn't describe and an export of unknown type/);
  assert.match(flag.says, /Anthropic, not anyone in the organisation, started 2 of them/);
  assert.doesNotMatch(flag.says, /every conversation|whole/);
  for (const text of [renderMarkdown(facts), renderJson(facts)]) assert.doesNotMatch(text, /jane|\bdoe\b/i, 'a raw export_type never reaches the report');
  assert.match(exportSays([{ exportType: null }]), /^One organisation data export was started: an export of unknown type\./);
});

test('a CSV whose quote never closes is refused, and rows with the wrong number of cells are counted in the report', () => {
  const broken = 'CreationDate,UserIds,Operations,AuditData\n2026-11-02,a,CopilotInteraction,"{\n2026-11-03,b,CopilotInteraction,{}\n';
  const parsed = parseCsv(broken);
  assert.equal(parsed.unterminated, true);
  assert.equal(parsed.openLine, 2);
  const dir = makeTempDir('hw-aiuse-broken-');
  assert.throws(() => readPurview(write(dir, 'p.csv', broken)), (e) => e instanceof InputError && /line 2 and never closes/.test(e.message));
  assert.throws(() => readClaudeAudit(write(dir, 'a.csv', `${CLAUDE_AUDIT_COLUMNS.join(',')}\n2026-11-02T09:00:00Z,"{oops,user_signed_in_sso,,,,,,\n`)), InputError);
  assert.throws(() => readClaudeSpend({ from: '2026-11-02', to: '2026-11-08', path: write(dir, 's.csv', 'total_requests\n"12\n') }), InputError);

  const ragged = write(dir, 'r.csv', csv(PURVIEW_HEAD, [
    ['2026-11-02T09:00:00Z', 'a@example.com', 'CopilotInteraction', ad({ CreationTime: '2026-11-02T09:00:00', CopilotEventData: { AppHost: 'Word' } }), 'stray cell'],
    ['2026-11-02T09:01:00Z', 'a@example.com', 'CopilotInteraction', ad({ CreationTime: '2026-11-02T09:01:00', CopilotEventData: { AppHost: 'Word' } })],
  ]));
  const p = readPurview(ragged);
  assert.equal(p.ragged, 1);
  assert.match(renderMarkdown(analyze([p])), /1 row with a different number of cells from the header/);
});

test('Purview records with no person, or with no thread and no app, are never grouped into a run', () => {
  const dir = makeTempDir('hw-aiuse-nokey-');
  const rows = (user, ev) => [0, 2, 4].map((s) => ['x', user, 'CopilotInteraction', ad({ CreationTime: `2026-11-02T09:00:0${s}`, UserId: user, CopilotEventData: ev })]);
  assert.ok(!analyze([readPurview(write(dir, 'a.csv', csv(PURVIEW_HEAD, rows('', { AppHost: 'Word', ThreadId: 't1' }))))]).flags.some((f) => f.id === 'duplicate-requests'), 'no person');
  assert.ok(!analyze([readPurview(write(dir, 'b.csv', csv(PURVIEW_HEAD, rows('a@example.com', {}))))]).flags.some((f) => f.id === 'duplicate-requests'), 'no thread and no app');
  assert.ok(analyze([readPurview(write(dir, 'c.csv', csv(PURVIEW_HEAD, rows('a@example.com', { AppHost: 'Word', ThreadId: 't1' }))))]).flags.some((f) => f.id === 'duplicate-requests'), 'one person on one thread still is');
});

test('the scrub catches international phone numbers and short labelled secrets, and leaves report words alone', () => {
  for (const s of ['+44 20 7946 0958', '+33 1 23 45 67 89', '+49 30 1234567', '+1 415 555 0100']) assert.equal(scrubPersonal(`call ${s} now`).text, 'call [redacted:phone] now', s);
  for (const [s, out] of [['pw: hunter2', 'pw: [redacted:secret]'], ['PIN=4821', 'PIN=[redacted:secret]'], ['passcode : 7731', 'passcode : [redacted:secret]']]) assert.equal(scrubPersonal(s).text, out, s);
  const runOn = scrubPersonal('call +44 20 7946 0958 12 34 56 now');
  assert.equal(runOn.count, 1, 'a number followed by more digit groups is still caught');
  assert.doesNotMatch(runOn.text, /7946/);
  for (const s of ['+3 weeks', 'spin: 3', 'pwd=[redacted:secret]', 'week of 2026-11-09, 1,234,567 tokens']) assert.equal(scrubPersonal(s).count, 0, s);
  const scrubber = createReportScrubber({});
  scrubber.scrub('the note said pw: hunter2');
  assert.equal(scrubber.changes(), 1);
});

test("docs/ai-use.md lists the vendor pages the readers say it does", () => {
  const doc = readFileSync(new URL('docs/ai-use.md', ROOT), 'utf8');
  for (const url of ['https://support.claude.com/en/articles/9970975-access-audit-logs', 'https://learn.microsoft.com/en-us/office/office-365-management-api/copilot-schema', 'https://learn.microsoft.com/en-us/purview/audit-copilot']) assert.ok(doc.includes(url), url);
  for (const file of ['lib/ai-use/claude-org.mjs', 'lib/ai-use/purview.mjs']) assert.match(readFileSync(new URL(file, ROOT), 'utf8'), /docs\/ai-use\.md/);
});
