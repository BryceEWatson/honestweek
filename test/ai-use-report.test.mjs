// The AI-use report: its warning signs, the fix ranking, the privacy fence, the three formats,
// the command and its made-up demo. Every record here is made up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { analyze, THRESHOLDS, weekOf } from '../lib/ai-use/analyze.mjs';
import { readClaudeAudit, readClaudeExport, readClaudeSpend, readFieldMap } from '../lib/ai-use/claude-org.mjs';
import { DEMO_EXPORT_MAP, DEMO_PRIVATE, demoClaudeAuditCsv, demoClaudeExportZip, demoClaudeSpendCsvs, demoPurviewCsv } from '../lib/ai-use/demo.mjs';
import { readPurview } from '../lib/ai-use/purview.mjs';
import { renderHtml, renderJson, renderMarkdown } from '../lib/ai-use/render.mjs';
import { createPseudonyms, createReportScrubber, scrubPersonal } from '../lib/ai-use/scrub.mjs';
import { AI_USE_DEMO_PREFIX, buildReport, parseAiUseArgs, readInputs, run, sweepAiUseDemoDirs } from '../lib/ai-use.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';

const ROOT = new URL('..', import.meta.url);
const PRIVATE = Object.values(DEMO_PRIVATE).flat();

function demoInputs() {
  const dir = makeTempDir('hw-aiuse-report-');
  const w = (name, data) => {
    writeFileSync(join(dir, name), data);
    return join(dir, name);
  };
  const purview = readPurview(w('purview.csv', demoPurviewCsv()));
  const audit = readClaudeAudit(w('audit.csv', demoClaudeAuditCsv()));
  const exp = readClaudeExport(w('export.zip', demoClaudeExportZip()), { fieldMap: readFieldMap(w('map.json', JSON.stringify(DEMO_EXPORT_MAP))) });
  const spend = demoClaudeSpendCsvs().map((s, i) => readClaudeSpend({ from: s.from, to: s.to, path: w(`spend-${i}.csv`, s.text) }));
  return { dir, copilot: [purview], claude: [audit, exp, ...spend], w };
}

const ids = (facts) => facts.flags.map((f) => f.id).sort();

test('weeks start on Monday in UTC', () => {
  assert.equal(weekOf(Date.parse('2026-11-08T23:59:00Z')), '2026-11-02');
  assert.equal(weekOf(Date.parse('2026-11-09T00:00:00Z')), '2026-11-09');
});

test('the Copilot demo raises the signs its records were made to show, each tied to record lines', () => {
  const { copilot } = demoInputs();
  const f = analyze(copilot);
  assert.equal(f.system, 'copilot');
  assert.deepEqual(ids(f), ['activity-jump', 'ai-service', 'blocked', 'duplicate-requests', 'jailbreak', 'new-address', 'record-sweep']);
  for (const flag of f.flags) {
    assert.ok(flag.records.length > 0, `${flag.id} has record lines`);
    assert.ok(flag.records.every((r) => r.file && r.line), `${flag.id}'s lines name a file and a line`);
    assert.ok(['recorded', 'derived', 'inferred'].includes(flag.evidence));
    assert.match(flag.basis, /FLASH|Purview/);
  }
  assert.equal(f.weekly.length, 5);
  assert.equal(f.weekly.find((w) => w.week === '2026-10-26').records > 3 * f.weekly[0].records, true);
  // The activity jump stands in for tokens and says so.
  assert.match(f.flags.find((x) => x.id === 'activity-jump').says, /don't hold tokens or cost/);
});

test('the Claude demo raises the spend jump, the export, single sign-on and the burst', () => {
  const { claude } = demoInputs();
  const f = analyze(claude);
  assert.equal(f.system, 'claude');
  for (const id of ['usage-jump', 'data-export', 'sso-off', 'duplicate-requests', 'new-address']) assert.ok(ids(f).includes(id), id);
  assert.match(f.flags.find((x) => x.id === 'usage-jump').says, /4 times/);
  assert.ok(f.cantSee.some((c) => /Connectors, integrations and API keys/.test(c)));
});

test('a Team organisation (export only) is told what it cannot see, and nothing is flagged it cannot show', () => {
  const { w } = demoInputs();
  const f = analyze([readClaudeExport(w('team.zip', demoClaudeExportZip()))]);
  assert.deepEqual(f.flags, []);
  assert.ok(f.cantSee.some((c) => /Team organisation has no audit log/.test(c)));
  assert.ok(f.cantSee.some((c) => /field map/.test(c)));
  assert.ok(f.fixes.some((x) => /audit log/.test(x.text ?? x.fix ?? JSON.stringify(x))));
  assert.doesNotThrow(() => renderMarkdown(f));
});

test('one interaction that reads many resources raises the many-records sign', () => {
  const rec = (i, n) => ({ source: 'purview', file: 'p.csv', line: i + 2, t: Date.parse('2026-11-02T09:00:00Z') + i * 60000, actor: `person-${i % 3}`, ip: null, recordType: 'CopilotInteraction', thirdParty: false, app: 'Word', thread: `t${i}`, contexts: {}, resources: Array.from({ length: n }, (_, j) => ({ key: `r${i}-${j}`, type: 'File', action: 'Read', labelled: true, blocked: false, xpia: false })), web: false, plugins: 0, agent: false, jailbreaks: 0, prompts: 1, group: 'Copilot' });
  const f = analyze([{ kind: 'purview', file: 'p.csv', records: [rec(0, 2), rec(1, THRESHOLDS.resourcesPerInteraction), rec(2, 3)], skipped: 0, other: 0, columns: {} }]);
  const many = f.flags.find((x) => x.id === 'many-records');
  assert.ok(many);
  assert.deepEqual(many.records.map((r) => r.line), [3]);
});

test('the fix list is ranked: a detected attack first, record-keeping last', () => {
  const { copilot, claude } = demoInputs();
  const c = analyze(copilot).fixes;
  assert.deepEqual(c.map((x) => x.rank), c.map((_, i) => i + 1));
  assert.match(JSON.stringify(c[0]), /jailbreak/i);
  assert.match(JSON.stringify(c.at(-1)), /180 days/);
  const k = analyze(claude).fixes;
  assert.match(JSON.stringify(k[0]), /single sign-on/i);
});

test('the scrubber catches phone numbers, SSN-shaped numbers and grouped card numbers, and leaves dates and counts', () => {
  for (const s of ['(555) 010-4477', '555-010-2211', '+1 555 010 9090', '555.010.2211']) assert.equal(scrubPersonal(`call ${s} now`).count, 1, s);
  for (const s of ['123-45-6789', '987 65 4321']) assert.equal(scrubPersonal(`id ${s}.`).text, 'id [redacted:id-number].', s);
  assert.equal(scrubPersonal('4111 1111 1111 1111').text, '[redacted:card]');
  const plain = 'Week of 2026-11-02: 268 records, 4 times the median, 75% unlabelled, line 1234, version 1.2.3.';
  assert.deepEqual(scrubPersonal(plain), { text: plain, count: 0 });
});

test('the report scrubber also hides a short unlabelled secret named as a private word, and counts what it changed', () => {
  const s = createReportScrubber({ redaction: { terms: ['hunter2'] } });
  const out = s.scrub('the password was hunter2 and the number 555-010-2211');
  assert.ok(!out.includes('hunter2'));
  assert.ok(!out.includes('555-010-2211'));
  assert.ok(s.changes() >= 2);
  const clean = createReportScrubber({});
  clean.scrub('268 records in the week of 2026-10-26.');
  assert.equal(clean.changes(), 0);
});

test('pseudonyms stand for people without saying who they are', () => {
  const p = createPseudonyms('person');
  assert.equal(p.key('Avery@Example.com'), 'person 1');
  assert.equal(p.key('jordan@example.com'), 'person 2');
  assert.equal(p.key('avery@example.com'), 'person 1');
  assert.equal(p.size(), 2);
});

test('no name, address, number, file name or secret from the records reaches any format of either report', () => {
  const { copilot, claude } = demoInputs();
  for (const inputs of [copilot, claude]) {
    const f = analyze(inputs);
    for (const text of [renderMarkdown(f), renderHtml(f), renderJson(f)]) {
      for (const v of PRIVATE) assert.ok(!text.includes(v), `${v} leaked`);
      assert.equal(scrubPersonal(text).count, 0);
    }
  }
});

test('every warning sign in the Markdown and HTML links to the record lines behind it', () => {
  const { copilot } = demoInputs();
  const f = analyze(copilot);
  const md = renderMarkdown(f);
  const html = renderHtml(f);
  for (const flag of f.flags) {
    assert.ok(md.includes(`](#records-${flag.id})`), `md links ${flag.id}`);
    assert.ok(md.includes(`<a id="records-${flag.id}"></a>`), `md anchors ${flag.id}`);
    assert.ok(html.includes(`href="#records-${flag.id}"`), `html links ${flag.id}`);
    assert.ok(html.includes(`id="records-${flag.id}"`), `html anchors ${flag.id}`);
  }
  assert.ok(!/<script/i.test(html), 'the HTML runs no script');
  assert.match(html, /default-src 'none'/);
  assert.doesNotThrow(() => JSON.parse(renderJson(f)));
});

test('the command refuses mixed systems, unknown options and a bad --out, and writes one report', async () => {
  const { dir, w } = demoInputs();
  const purview = w('p.csv', demoPurviewCsv());
  const audit = w('a.csv', demoClaudeAuditCsv());
  const io = () => {
    const o = { out: '', err: '' };
    return [o, { cwd: dir, out: (s) => (o.out += s), err: (s) => (o.err += s) }];
  };
  let [o, opts] = io();
  assert.equal(await run(['--purview', purview, '--claude-audit', audit], opts), 1);
  assert.match(o.err, /one AI system per report/);
  [o, opts] = io();
  assert.equal(await run(['--purview', purview, '--bogus'], opts), 1);
  assert.match(o.err, /unknown option/);
  [o, opts] = io();
  assert.equal(await run(['--purview', purview, '--out', 'r.pdf'], opts), 1);
  assert.match(o.err, /\.html, \.md or \.json/);
  [o, opts] = io();
  assert.equal(await run([], opts), 1);
  assert.match(o.err, /--demo/);
  [o, opts] = io();
  assert.equal(await run(['--purview', purview, '--from', '2026-10-19', '--to', '2026-10-25', '--out', 'r.json', '--config', join(dir, 'none', 'honestweek.config.json')], opts), 1, 'a named config that is missing is an error');
  [o, opts] = io();
  assert.equal(await run(['--purview', purview, '--from', '2026-10-19', '--to', '2026-10-25', '--out', 'r.json'], opts), 0, o.err);
  const facts = JSON.parse(readFileSync(join(dir, 'r.json'), 'utf8'));
  assert.deepEqual(facts.weekly.map((x) => x.week), ['2026-10-19']);
  assert.match(o.out, /Wrote/);
  assert.deepEqual(parseAiUseArgs(['--claude-spend=2026-11-02:2026-11-08=s.csv', '--claude-spend', '2026-11-09:2026-11-15=t.csv']).lists['--claude-spend'].length, 2);
});

test('a report the scrub would change is refused, not written half-hidden', () => {
  const { copilot, dir } = demoInputs();
  const out = join(dir, 'never.md');
  const r = buildReport({ inputs: copilot, out, config: { redaction: { terms: ['purview'] } } });
  assert.equal(r.ok, false, "the report's own words hold a private word");
  assert.equal(existsSync(out), false);
});

test('--demo writes made-up records and both reports into its own folder, and sweeps only old demo folders', async () => {
  const tmp = makeTempDir('hw-aiuse-sweep-');
  const old = join(tmp, `${AI_USE_DEMO_PREFIX}aB3dE9`);
  const fresh = join(tmp, `${AI_USE_DEMO_PREFIX}Zz9Yy8`);
  const other = join(tmp, 'hw-ai-use-demo-notmine-x');
  for (const d of [old, fresh, other]) mkdirSync(d);
  const twoDays = new Date(Date.now() - 2 * 86400000);
  utimesSync(old, twoDays, twoDays);
  utimesSync(other, twoDays, twoDays);
  assert.deepEqual(sweepAiUseDemoDirs(tmp), [old]);
  assert.ok(existsSync(fresh) && existsSync(other));

  let said = '';
  const code = await run(['--demo'], { out: (s) => (said += s), err: (s) => (said += s) });
  assert.equal(code, 0, said);
  const folder = said.match(/are in (.+?)\. Open/)[1];
  try {
    const names = readdirSync(folder).sort();
    for (const n of ['claude-report.html', 'claude-report.md', 'copilot-report.html', 'copilot-report.md', 'purview-audit.csv', 'claude-audit.csv', 'claude-export.zip']) assert.ok(names.includes(n), n);
    for (const n of names.filter((x) => x.includes('report'))) {
      const text = readFileSync(join(folder, n), 'utf8');
      for (const v of PRIVATE) assert.ok(!text.includes(v), `${v} in ${n}`);
    }
  } finally {
    const { rmSync } = await import('node:fs');
    rmSync(folder, { recursive: true, force: true });
  }
  let e = '';
  assert.equal(await run(['--demo', '--purview', 'x.csv'], { out: () => {}, err: (s) => (e += s) }), 1);
  assert.match(e, /can't be combined/);
});

test('the AI-use code makes no network call and starts no process', () => {
  const files = ['lib/ai-use.mjs', ...readdirSync(new URL('lib/ai-use/', ROOT)).map((n) => `lib/ai-use/${n}`)];
  for (const f of files) {
    const src = readFileSync(new URL(f, ROOT), 'utf8');
    assert.ok(!/from 'node:(https?|net|tls|dgram|dns|http2|child_process)'/.test(src), `${f} imports a network or process module`);
    assert.ok(!/\bfetch\(/.test(src), `${f} calls fetch`);
  }
});

test('readInputs needs at least one input and a map needs its export', () => {
  assert.throws(() => readInputs({ values: {}, lists: {} }), /give it records/);
  assert.throws(() => readInputs({ values: { '--claude-export-map': 'm.json' }, lists: {} }), /needs --claude-export/);
});

test('token totals in the hundreds of millions still write as JSON, and the report never fails the scrub on them', () => {
  const { dir, w } = demoInputs();
  const header = 'total_requests,total_prompt_tokens,total_completion_tokens,total_net_spend_usd\n';
  const a = readClaudeSpend({ from: '2026-11-02', to: '2026-11-08', path: w('big-a.csv', header + '1000,150000000,20000000,4500.25\n') });
  const b = readClaudeSpend({ from: '2026-11-09', to: '2026-11-15', path: w('big-b.csv', header + '9000,950000000,180000000,40500.75\n') });
  for (const ext of ['json', 'md', 'html']) {
    const r = buildReport({ inputs: [a, b], out: join(dir, `big.${ext}`), config: {} });
    assert.equal(r.ok, true, ext);
  }
  const facts = JSON.parse(buildReport({ inputs: [a, b], out: join(dir, 'big.json'), config: {} }).text);
  assert.equal(facts.inputs[0].totals.total_prompt_tokens, '150,000,000');
});

test('spend periods outside --from and --to are left out, and the report says so', () => {
  const { w } = demoInputs();
  const header = 'total_prompt_tokens\n';
  const a = readClaudeSpend({ from: '2026-11-01', to: '2026-11-14', path: w('n1.csv', header + '1000\n') });
  const b = readClaudeSpend({ from: '2026-11-15', to: '2026-11-28', path: w('n2.csv', header + '9000\n') });
  const f = analyze([a, b], { from: '2026-12-20', to: '2026-12-20' });
  assert.ok(!f.flags.some((x) => x.id === 'usage-jump'));
  assert.match(renderMarkdown(f), /outside the dates asked for, so left out/);
  assert.ok(analyze([a, b]).flags.some((x) => x.id === 'usage-jump'), 'without dates the jump still shows');
  const part = analyze([a, b], { from: '2026-11-10', to: '2026-11-20' });
  assert.ok(part.flags.some((x) => x.id === 'usage-jump'), 'a period partly inside the dates still counts');
  assert.equal(renderMarkdown(part).match(/only partly inside the dates asked for, so counted whole/g)?.length, 2);
  assert.doesNotMatch(renderMarkdown(analyze([a, b], { from: '2026-11-01', to: '2026-11-28' })), /partly inside/);
});

test('the Copilot address sign speaks of use, not sign-ins', () => {
  const { copilot, claude } = demoInputs();
  assert.equal(analyze(copilot).flags.find((x) => x.id === 'new-address').sign, 'Use from addresses not seen before');
  assert.equal(analyze(claude).flags.find((x) => x.id === 'new-address').sign, 'Sign-ins from addresses not seen before');
});

test('a private word with an HTML-special character is caught in the HTML report too', () => {
  const { dir } = demoInputs();
  const path = join(dir, 'p.csv');
  writeFileSync(path, demoPurviewCsv());
  // The report names no input file, so the private word rides in on the input's label instead.
  const inputs = [readPurview(path, { label: 'private&client' })];
  for (const ext of ['html', 'md', 'json']) {
    const r = buildReport({ inputs, out: join(dir, `r.${ext}`), config: { redaction: { terms: ['private&client'] } } });
    assert.equal(r.ok, false, ext);
  }
});

test('a sign drawn from a run of records names them as lines', () => {
  const { claude } = demoInputs();
  const md = renderMarkdown(analyze(claude));
  assert.match(md, / lines \d+-\d+/);
  assert.doesNotMatch(md, /, \d+-\d+\b/);
});
