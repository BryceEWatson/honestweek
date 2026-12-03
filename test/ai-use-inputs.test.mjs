// The AI-use report's inputs: the CSV and zip readers, Claude's audit log, organisation data
// export and spend report, and Microsoft Purview's audit-log export. Every fixture here is made
// up and written by the test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseCsv, parseUtc, rowObject } from '../lib/ai-use/csv.mjs';
import { readZip, writeZip, ZipError } from '../lib/ai-use/zip.mjs';
import { CLAUDE_AUDIT_COLUMNS, InputError, parseSpendSpec, readClaudeAudit, readClaudeExport, readClaudeSpend, readFieldMap } from '../lib/ai-use/claude-org.mjs';
import { readPurview } from '../lib/ai-use/purview.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';

const cell = (v) => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
const csv = (header, rows) => [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';

test('parseCsv reads quoted cells, doubled quotes and line breaks, and says where each record starts', () => {
  const text = '﻿a,b,c\r\n1,"two, with comma","say ""hi"""\r\n2,"line one\nline two",x\n3,,\n';
  const { header, rows, unterminated } = parseCsv(text);
  assert.deepEqual(header, ['a', 'b', 'c']);
  assert.equal(unterminated, false);
  assert.deepEqual(rows.map((r) => r.line), [2, 3, 5]);
  assert.deepEqual(rows[0].cells, ['1', 'two, with comma', 'say "hi"']);
  assert.equal(rows[1].cells[1], 'line one\nline two');
  assert.deepEqual(rowObject(header, rows[2].cells), { a: '3', b: '', c: '' });
  assert.equal(parseCsv('a\n"open').unterminated, true);
});

test('the zip reader reads what the writer wrote, and refuses encrypted, damaged and oversized archives', () => {
  const files = [{ name: 'a.json', data: Buffer.from('[1,2,3]') }, { name: 'dir/b.json', data: Buffer.from('{"x":1}') }];
  const zip = writeZip(files);
  const back = readZip(zip);
  assert.deepEqual(back.map((f) => [f.name, f.data.toString()]), [['a.json', '[1,2,3]'], ['dir/b.json', '{"x":1}']]);

  const encrypted = Buffer.from(zip);
  encrypted.writeUInt16LE(encrypted.readUInt16LE(6) | 1, 6);
  const cd = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  encrypted.writeUInt16LE(encrypted.readUInt16LE(cd + 8) | 1, cd + 8);
  assert.throws(() => readZip(encrypted), ZipError);

  const damaged = Buffer.from(zip);
  damaged[30 + 'a.json'.length] ^= 0xff; // the first byte of a.json's data
  assert.throws(() => readZip(damaged), /CRC|check/i);

  assert.throws(() => readZip(Buffer.from('not a zip at all')), ZipError);
  assert.throws(() => readZip(zip, { maxBytes: 5 }), ZipError);
});

test('the Claude audit log is read by its documented columns, and unknown events are counted, not guessed', () => {
  const dir = makeTempDir('hw-aiuse-audit-');
  const p = join(dir, 'audit.csv');
  writeFileSync(p, csv(CLAUDE_AUDIT_COLUMNS, [
    ['2026-11-02T09:00:00Z', '{"email":"someone@example.com"}', 'user_signed_in_sso', '{}', '{"type":"account","id":"a1"}', '192.0.2.1', 'd', 'ua', 'web'],
    ['2026-11-02T09:05:00Z', '{"email":"someone@example.com"}', 'conversation_created', '{}', '{"type":"chat_conversation","id":"c1","name":"Secret plan"}', '192.0.2.1', 'd', 'ua', 'web'],
    ['2026-11-02T09:06:00Z', '{"email":"admin@example.com"}', 'org_sso_toggled', '{"sso_enforced":false}', '{"type":"sso_connection"}', '192.0.2.2', '', '', ''],
    ['2026-11-02T09:07:00Z', '{}', 'an_event_nobody_documented', '{}', '{"type":"something_new"}', '', '', '', ''],
    ['not a time', '{}', 'user_signed_in_sso', '', '', '', '', '', ''],
  ]));
  const a = readClaudeAudit(p);
  assert.equal(a.kind, 'claude-audit');
  assert.equal(a.records.length, 4);
  assert.equal(a.skipped, 1);
  assert.equal(a.unknownEvents, 1);
  assert.deepEqual(a.columns.missing, []);
  const [signIn, convo, sso, unknown] = a.records;
  assert.equal(signIn.group, 'sign-in');
  assert.equal(signIn.line, 2);
  assert.equal(convo.entityType, 'chat_conversation');
  assert.equal(sso.ssoEnforced, false);
  assert.equal(unknown.event, null, 'an undocumented event name is not kept');
  assert.equal(unknown.group, 'other');
  assert.equal(unknown.entityType, 'other', 'an undocumented entity type is not kept');
  assert.ok(!JSON.stringify(a.records).includes('Secret plan'), 'a conversation name is never kept');

  const notAudit = join(dir, 'other.csv');
  writeFileSync(notAudit, 'when,what\n1,2\n');
  assert.throws(() => readClaudeAudit(notAudit), InputError);
});

test('the Claude organisation export is counted by file and record, and read inside only through a field map', () => {
  const dir = makeTempDir('hw-aiuse-export-');
  const conversations = [
    { uuid: 'c1', created_at: '2026-11-02T10:00:00Z', account: { uuid: 'u1' }, chat_messages: [{ created_at: '2026-11-02T10:00:01Z', text: 'call me on 555-010-2211' }, { created_at: '2026-11-02T10:00:09Z', text: 'ok' }] },
    { uuid: 'c2', created_at: '2026-11-03T10:00:00Z', account: { uuid: 'u2' }, chat_messages: [] },
  ];
  const users = [{ uuid: 'u1', full_name: 'Avery Example', email_address: 'avery@example.com' }];
  const zipPath = join(dir, 'export.zip');
  writeFileSync(zipPath, writeZip([{ name: 'conversations.json', data: Buffer.from(JSON.stringify(conversations)) }, { name: 'users.json', data: Buffer.from(JSON.stringify(users)) }, { name: 'notes.txt', data: Buffer.from('ignored') }]));

  const plain = readClaudeExport(zipPath);
  assert.equal(plain.kind, 'claude-export');
  assert.deepEqual(plain.files.map((f) => [f.name, f.records, f.mapped]), [['file 1', 2, false], ['file 2', 1, false]]);
  assert.equal(plain.records.length, 0, 'without a map nothing inside is read');

  const mapPath = join(dir, 'map.json');
  writeFileSync(mapPath, JSON.stringify({ files: { 'conversations.json': { time: 'created_at', person: 'account.uuid', items: 'chat_messages', itemTime: 'created_at' } } }));
  const mapped = readClaudeExport(zipPath, { fieldMap: readFieldMap(mapPath) });
  assert.equal(mapped.files.find((f) => f.name === 'file 1').mapped, true);
  assert.ok(mapped.records.length >= 2);
  assert.ok(mapped.records.every((r) => typeof r.line === 'string' && r.line.startsWith('file 1, record ')));
  const text = JSON.stringify(mapped);
  for (const s of ['555-010-2211', 'Avery Example', 'avery@example.com']) assert.ok(!text.includes(s), `${s} is not kept`);

  // The unpacked folder reads the same.
  const folder = join(dir, 'unpacked');
  mkdirSync(folder);
  writeFileSync(join(folder, 'conversations.json'), JSON.stringify(conversations));
  assert.equal(readClaudeExport(folder).files[0].records, 2);

  writeFileSync(join(dir, 'badmap.json'), JSON.stringify({ files: { 'conversations.json': { time: 'created_at; rm -rf' } } }));
  assert.throws(() => readFieldMap(join(dir, 'badmap.json')), InputError);
  assert.throws(() => readClaudeExport(join(dir, 'missing.zip')), InputError);
});

test('a Claude spend report is read only by the five columns Anthropic names, for the dates it is given', () => {
  assert.deepEqual(parseSpendSpec('2026-11-02:2026-11-08=spend.csv'), { from: '2026-11-02', to: '2026-11-08', path: 'spend.csv' });
  assert.throws(() => parseSpendSpec('spend.csv'), InputError);
  assert.throws(() => parseSpendSpec('2026-11-08:2026-11-02=spend.csv'), InputError);

  const dir = makeTempDir('hw-aiuse-spend-');
  const p = join(dir, 'spend.csv');
  writeFileSync(p, csv(['user_email', 'total_requests', 'total_prompt_tokens', 'total_completion_tokens', 'total_net_spend_usd'], [['a@example.com', '10', '1000', '500', '1.50'], ['b@example.com', '5', '200', '100', '0.25']]));
  const s = readClaudeSpend({ from: '2026-11-02', to: '2026-11-08', path: p });
  assert.equal(s.kind, 'claude-spend');
  assert.equal(s.days, 7);
  assert.equal(s.totals.total_requests, 15);
  assert.equal(s.totals.total_prompt_tokens, 1200);
  assert.ok(Math.abs(s.totals.total_net_spend_usd - 1.75) < 1e-9);
  assert.deepEqual(s.missing, ['total_gross_spend_usd']);
  assert.ok(!JSON.stringify(s).includes('a@example.com'));

  writeFileSync(join(dir, 'other.csv'), 'x,y\n1,2\n');
  assert.throws(() => readClaudeSpend({ from: '2026-11-02', to: '2026-11-08', path: join(dir, 'other.csv') }), InputError);
});

const audit = (o) => JSON.stringify({ CreationTime: '2026-11-02T09:00:00', Id: 'id', Operation: 'CopilotInteraction', RecordType: 261, UserId: 'avery@example.com', UserKey: 'avery@example.com', ClientIP: '203.0.113.7', Workload: 'Copilot', ...o });

test('a Purview export is read in either documented column spelling, and keeps only AI interactions', () => {
  const dir = makeTempDir('hw-aiuse-purview-');
  const portal = join(dir, 'portal.csv');
  writeFileSync(portal, csv(['CreationDate', 'UserIds', 'Operations', 'AuditData'], [
    ['2026-11-02T09:00:00', 'avery@example.com', 'CopilotInteraction', audit({ CopilotEventData: { AppHost: 'Word', ThreadId: 't1', Contexts: [{ Id: 'https://example.sharepoint.com/x.docx', Type: 'docx' }], Messages: [{ Id: 'm1', isPrompt: true }, { Id: 'm2', isPrompt: false, JailbreakDetected: true }], AccessedResources: [{ Id: 'r1', Name: 'Payroll Q3 Avery Example.xlsx', SiteUrl: 'https://example.sharepoint.com/sites/finance-private', Type: 'File', Action: 'Read', SensitivityLabelId: 'lbl' }, { Id: 'r2', Type: 'Email', Action: 'Read', PolicyDetails: { x: 1 }, XPIADetected: true }], AISystemPlugin: [{ Id: 'BingWebSearch', Name: 'Bing' }, { Id: 'p2', Name: 'Some connector' }], AgentId: 'agent-1' } })],
    ['2026-11-02T09:01:00', 'avery@example.com', 'AIAppInteraction', audit({ Operation: 'AIAppInteraction', RecordType: 284, CopilotEventData: { AppHost: 'Some Outside App' } })],
    ['2026-11-02T09:02:00', 'avery@example.com', 'FileAccessed', JSON.stringify({ CreationTime: '2026-11-02T09:02:00', Operation: 'FileAccessed', RecordType: 6 })],
    ['2026-11-02T09:03:00', 'avery@example.com', 'CopilotInteraction', '{not json'],
  ]));
  const p = readPurview(portal);
  assert.equal(p.kind, 'purview');
  assert.equal(p.records.length, 2);
  assert.equal(p.other, 1);
  assert.equal(p.skipped, 1);
  const [c, third] = p.records;
  assert.equal(c.app, 'Word');
  assert.deepEqual(c.contexts, { docx: 1 });
  assert.equal(c.resources.length, 2);
  assert.equal(c.resources[0].labelled, true);
  assert.equal(c.resources[1].blocked, true);
  assert.equal(c.resources[1].xpia, true);
  assert.equal(c.web, true);
  assert.equal(c.plugins, 1);
  assert.equal(c.agent, true);
  assert.equal(c.jailbreaks, 1);
  assert.equal(c.prompts, 1);
  assert.equal(c.line, 2);
  assert.equal(third.thirdParty, true);
  assert.equal(third.app, 'another app', 'an app outside the documented list is not named');
  const kept = JSON.stringify(p.records.map(({ actor, ip, thread, resources, ...rest }) => ({ ...rest, resources: resources.map(({ key, ...r }) => r) })));
  for (const s of ['Payroll', 'finance-private', 'Some connector', 'Some Outside App']) assert.ok(!kept.includes(s), `${s} is not kept outside an opaque key`);

  const schema = join(dir, 'schema.csv');
  writeFileSync(schema, csv(['RecordId', 'CreationDate', 'RecordType', 'Operation', 'UserId', 'AuditData'], [['x', '2026-11-02T09:00:00', '261', 'CopilotInteraction', 'avery@example.com', audit({ CopilotEventData: { AppHost: 'Teams' } })]]));
  assert.equal(readPurview(schema).records[0].app, 'Teams');

  writeFileSync(join(dir, 'other.csv'), 'a,b\n1,2\n');
  assert.throws(() => readPurview(join(dir, 'other.csv')), InputError);
});

test("times without an offset are read as UTC, whatever the machine's timezone, and locale dates are not guessed", async () => {
  assert.equal(new Date(parseUtc('2026-11-08T23:30:00')).toISOString(), '2026-11-08T23:30:00.000Z');
  assert.equal(new Date(parseUtc('2026-11-08 23:30:00.1234567')).toISOString(), '2026-11-08T23:30:00.123Z');
  assert.equal(new Date(parseUtc('2026-11-08T23:30:00+0100')).toISOString(), '2026-11-08T22:30:00.000Z');
  assert.equal(parseUtc('11/8/2026 11:30 PM'), null);
  assert.equal(parseUtc(''), null);
  // The same Purview record, read in a child process set to a zone far from UTC, lands in the same week.
  const dir = makeTempDir('hw-aiuse-tz-');
  const path = join(dir, 'p.csv');
  writeFileSync(path, csv(['CreationDate', 'UserIds', 'Operations', 'AuditData'], [['2026-11-08T23:30:00Z', 'a@example.com', 'CopilotInteraction', audit({ CreationTime: '2026-11-08T23:30:00', CopilotEventData: { AppHost: 'Word' } })]]));
  const { execFileSync } = await import('node:child_process');
  const script = "import('./lib/ai-use/purview.mjs').then(m => process.stdout.write(new Date(m.readPurview(process.argv[1]).records[0].t).toISOString()))";
  for (const TZ of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
    const out = execFileSync(process.execPath, ['-e', script, path], { cwd: new URL('..', import.meta.url), env: { ...process.env, TZ }, encoding: 'utf8' });
    assert.equal(out, '2026-11-08T23:30:00.000Z', TZ);
  }
});

test('export file names never reach the report: files are numbered, a byte order mark is read, and a damaged entry is named by number', () => {
  const dir = makeTempDir('hw-aiuse-names-');
  const zipPath = join(dir, 'export.zip');
  writeFileSync(zipPath, writeZip([
    { name: 'jane.doe-acme-hr/conversations.json', data: Buffer.from('\uFEFF[{"a":1},{"a":2}]') },
    { name: 'users/7f3c2a91-4b5e-4d8a-9c1f-2e6b8a0d4f37.json', data: Buffer.from('[{"u":1}]') },
  ]));
  const e = readClaudeExport(zipPath);
  assert.deepEqual(e.files.map((f) => [f.name, f.records, !!f.unreadable]), [['file 1', 2, false], ['file 2', 1, false]]);
  assert.ok(!JSON.stringify(e).includes('jane.doe') && !JSON.stringify(e).includes('7f3c2a91'));

  const bad = writeZip([{ name: 'Jane Doe salary review.json', data: Buffer.from('[1]') }]);
  bad[30 + 'Jane Doe salary review.json'.length] ^= 0xff;
  writeFileSync(join(dir, 'bad.zip'), bad);
  assert.throws(() => readClaudeExport(join(dir, 'bad.zip')), (err) => err instanceof InputError && /file 1/.test(err.message) && !/Jane/.test(err.message));
});

test('a Purview resource type is shown only when it is a document type, and an action only when Microsoft names it', () => {
  const dir = makeTempDir('hw-aiuse-types-');
  const path = join(dir, 'p.csv');
  writeFileSync(path, csv(['CreationDate', 'UserIds', 'Operations', 'AuditData'], [['2026-11-02T09:00:00Z', 'a@example.com', 'CopilotInteraction', audit({ CopilotEventData: { AppHost: 'Word', AccessedResources: [{ Id: 'r1', Type: 'docx', Action: 'Read' }, { Id: 'r2', Type: 'ProjectNightjarMerger', Action: 'Exfiltrate' }, { Id: 'r3', Type: 'PDF' }] } })]]));
  const r = readPurview(path).records[0].resources;
  assert.deepEqual(r.map((x) => [x.type, x.action]), [['docx', 'read'], ['other', 'other'], ['pdf', null]]);
});

test('an empty spend cell is unreadable, not zero', () => {
  const dir = makeTempDir('hw-aiuse-spend-empty-');
  const p = join(dir, 's.csv');
  writeFileSync(p, 'total_requests,total_prompt_tokens\n10,\n5,7\n');
  const s = readClaudeSpend({ from: '2026-11-02', to: '2026-11-08', path: p });
  assert.equal(s.totals.total_prompt_tokens, 7);
  assert.equal(s.unreadable, 1);
});

test('an offset written without a colon reads the same as one with it', async () => {
  const { parseUtc } = await import('../lib/ai-use/csv.mjs');
  assert.equal(parseUtc('2026-11-03T10:00:00+0530'), parseUtc('2026-11-03T10:00:00+05:30'));
  assert.equal(parseUtc('2026-11-03T10:00:00+05:30'), Date.UTC(2026, 10, 3, 4, 30));
});
