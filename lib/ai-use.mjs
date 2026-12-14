// lib/ai-use.mjs: `honestweek ai-use`, a report on how a company used one AI system, built from
// that system's own records: Claude's audit-log export, organisation data export and spend
// reports, or Microsoft Purview's audit-log export for Microsoft 365 Copilot.
//
// It's separate from the `client` output mode, which reports work you did for a client. This
// one reports on a client's AI use. It reads only the files it's given, runs offline, starts no
// server and runs no git. It writes one file, and only after the privacy fence (scrub.mjs) finds
// nothing to change in it: a report that would need a name, an address or a secret hidden is
// refused, never written half-hidden.
//
// Zero runtime dependencies: Node built-ins only.

import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

import { findConfig } from './config-lookup.mjs';
import { loadConfig } from './config.mjs';
import { currentCommand } from './invocation.mjs';
import { analyze } from './ai-use/analyze.mjs';
import { InputError, parseSpendSpec, readClaudeAudit, readClaudeExport, readClaudeSpend, readFieldMap } from './ai-use/claude-org.mjs';
import { demoClaudeAuditCsv, demoClaudeExportZip, demoClaudeSpendCsvs, demoPurviewCsv, DEMO_EXPORT_MAP } from './ai-use/demo.mjs';
import { readPurview } from './ai-use/purview.mjs';
import { renderHtml, renderJson, renderMarkdown } from './ai-use/render.mjs';
import { createReportScrubber } from './ai-use/scrub.mjs';

const VALUED = new Set(['--claude-audit', '--claude-export', '--claude-export-map', '--claude-spend', '--purview', '--from', '--to', '--out', '--config']);
const REPEATABLE = new Set(['--claude-audit', '--claude-spend', '--purview']);
const BARE = new Set(['--demo', '--coverage', '--help', '-h']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The prefix of the folder --demo writes into. */
export const AI_USE_DEMO_PREFIX = 'hw-ai-use-demo-';
const DEMO_NAME = /^hw-ai-use-demo-[A-Za-z0-9]{6}$/;

export function aiUseHelp(cmd = currentCommand()) {
  return `honestweek ai-use: a report on how a company used one AI system, from that
system's own records. Counts and patterns only: no names, addresses or message
contents.

Usage:
  ${cmd} ai-use --purview <export.csv> [options]
  ${cmd} ai-use --claude-audit <audit.csv> [--claude-export <export.zip>]
                [--claude-spend FROM:TO=<spend.csv>]... [options]
  ${cmd} ai-use --demo

One AI system per report: Microsoft 365 Copilot (a Purview audit-log export) or
Claude (any of its three record types), not both.

The report says what the AI system can reach (apps, resources, connectors seen
in the records), counts activity by week, flags the warning signs from the
FBI's November 2026 ARTEX alert where the records can show them (calls to AI
services, use that jumps, record-after-record reads, duplicate requests, sign-ins
from new addresses), and ends with a ranked fix list and what the records can't
show. Each flag links to the record lines behind it.

It reads only the files you give it, makes no network call, and writes one file.
The report calls its inputs "input 1", "input 2" and so on, never by file name,
and prints which file is which here in the terminal. Before writing, it scrubs
the report for secrets, email addresses, paths, phone numbers, SSN-shaped
numbers, card numbers, short secrets after a label such as pw: and your config's
private words; if that would change anything, it writes nothing and exits 2.

Inputs:
      --purview <file>        A Microsoft Purview audit-log search export (CSV)
                              covering Copilot interactions. Repeatable.
      --claude-audit <file>   A Claude Enterprise audit-log export (CSV).
                              Repeatable.
      --claude-export <path>  A Claude organisation data export: the .zip, the
                              folder it unpacks to, or one .json file. Anthropic
                              doesn't document its format, so the report counts
                              its files and records only, unless you add a map.
      --claude-export-map <file>
                              A JSON file naming which export fields hold a time,
                              a person and a list of messages. See docs/ai-use.md.
      --claude-spend FROM:TO=<file>
                              A Claude usage spend report and the dates it covers,
                              such as 2026-11-02:2026-11-08=spend.csv. Repeatable;
                              two or more let it compare periods.

Options:
      --from <YYYY-MM-DD>     Only records on or after this day (UTC).
      --to <YYYY-MM-DD>       Only records on or before this day (UTC).
      --out <file>            Where to write the report. Its extension picks the
                              format: .html (default honestweek.ai-use.html in this
                              folder), .md or .json.
      --config <file>         Read private words from this honestweek config.
                              Without it, the config honestweek finds is used if
                              there is one; none is needed.
      --coverage              Add per-question evidence availability, observed
                              time scope, input limits, overlap handling and
                              receipt-backed follow-up checks. Duplicate inputs
                              and overlapping exports aren't counted twice.
      --demo                  Build two reports from made-up records (a Copilot
                              company and a Claude company) in a new temporary
                              folder, and print where they are.
  -h, --help                  Show this help.
`;
}

/** Splits argv into { flags, values, lists }; throws a usage message on an unknown option. */
export function parseAiUseArgs(argv) {
  const flags = new Set();
  const values = {};
  const lists = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [name, inline] = a.startsWith('--') && a.includes('=') && !a.startsWith('--claude-spend=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : a.startsWith('--claude-spend=') ? ['--claude-spend', a.slice('--claude-spend='.length)] : [a, undefined];
    if (BARE.has(name) && inline === undefined) {
      flags.add(name);
      continue;
    }
    if (!VALUED.has(name)) throw new InputError(`ai-use: unknown option ${JSON.stringify(a)}. Run ${currentCommand()} ai-use --help to see the options.`);
    const v = inline ?? argv[++i];
    if (v === undefined || (inline === undefined && v.startsWith('--'))) throw new InputError(`ai-use: ${name} needs a value.`);
    if (REPEATABLE.has(name)) (lists[name] ??= []).push(v);
    else if (name in values) throw new InputError(`ai-use: ${name} was given twice.`);
    else values[name] = v;
  }
  return { flags, values, lists };
}

/** Removes --demo folders more than a day old. Returns the paths removed. */
export function sweepAiUseDemoDirs(tmp = tmpdir(), now = Date.now()) {
  const removed = [];
  let names;
  try {
    names = readdirSync(tmp);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!DEMO_NAME.test(name)) continue;
    const p = join(tmp, name);
    try {
      const st = lstatSync(p);
      if (!st.isDirectory() || st.isSymbolicLink() || now - st.mtimeMs <= 86400000) continue;
      rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch {
      /* in use or gone: leave it */
    }
  }
  return removed;
}

/**
 * Reads the inputs the options name. Each is labelled "input 1", "input 2" and so on, in the
 * order read, and the report calls it only that: a file's name can carry a person's or a
 * client's name. `names`, when given, is filled with { label, path } for the terminal.
 */
export function readInputs({ values, lists }, cwd = process.cwd(), names = []) {
  const at = (p) => resolve(cwd, p);
  const inputs = [];
  const add = (input, p) => inputs.push({ ...input, _sourceKey: at(p) });
  const label = (p) => {
    const l = `input ${names.length + 1}`;
    names.push({ label: l, path: p });
    return l;
  };
  for (const p of lists['--purview'] ?? []) add(readPurview(at(p), { label: label(p) }), p);
  for (const p of lists['--claude-audit'] ?? []) add(readClaudeAudit(at(p), { label: label(p) }), p);
  if (values['--claude-export']) {
    const fieldMap = values['--claude-export-map'] ? readFieldMap(at(values['--claude-export-map'])) : null;
    add(readClaudeExport(at(values['--claude-export']), { fieldMap, label: label(values['--claude-export']) }), values['--claude-export']);
  } else if (values['--claude-export-map']) throw new InputError('ai-use: --claude-export-map needs --claude-export, the export it describes.');
  for (const spec of lists['--claude-spend'] ?? []) {
    const s = parseSpendSpec(spec);
    add(readClaudeSpend({ ...s, path: at(s.path), label: label(s.path) }), s.path);
  }
  if (!inputs.length) throw new InputError(`ai-use: give it records to read (--purview, --claude-audit, --claude-export or --claude-spend), or try --demo. Run ${currentCommand()} ai-use --help for more.`);
  const purview = inputs.some((i) => i.kind === 'purview');
  const claude = inputs.some((i) => i.kind !== 'purview');
  if (purview && claude) throw new InputError('ai-use: one AI system per report. These inputs mix Microsoft 365 Copilot (--purview) and Claude records; run it once for each.');
  return inputs;
}

const RENDERERS = { '.md': renderMarkdown, '.markdown': renderMarkdown, '.json': renderJson, '.html': renderHtml, '.htm': renderHtml };

/** The renderer the file's extension names; throws a usage message for any other extension. */
export function rendererFor(path) {
  const r = RENDERERS[extname(path).toLowerCase()];
  if (!r) throw new InputError('ai-use: --out should end in .html, .md or .json, so it knows which to write.');
  return r;
}

/** The report text in the format the file's extension names. */
export const renderFor = (path, facts) => rendererFor(path)(facts);

/**
 * buildReport({ inputs, from, to, out, config }) -> { ok, facts, changes, text }
 * Scrubs the rendered report; `ok` is false when the scrub would change it, and then nothing
 * should be written.
 */
export function buildReport({ inputs, from = null, to = null, out, config = {}, coverage = false }) {
  const facts = analyze(inputs, { from, to, coverage });
  const text = renderFor(out, facts);
  // The scrub reads every format, not only the one written: HTML escapes & < > and quotes, so a
  // private word holding one would slip past a scrub of the HTML alone, while the Markdown and
  // JSON carry the same facts unescaped.
  const scrubber = createReportScrubber(config);
  for (const t of new Set([text, renderMarkdown(facts), renderJson(facts)])) scrubber.scrub(t);
  return { ok: scrubber.changes() === 0, facts, changes: scrubber.changes(), text };
}

function configFor(values, cwd) {
  try {
    const found = findConfig({ cwd, flag: values['--config'] });
    if (!found.exists) {
      if (values['--config']) throw new InputError(`ai-use: no config at ${values['--config']}.`);
      return {};
    }
    return loadConfig(found.path);
  } catch (err) {
    if (err instanceof InputError) throw err;
    throw new InputError(`ai-use: the config couldn't be read (${err.message}).`);
  }
}

const many = (n, one, other = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : other}`;
const summary = (facts, path) => `honestweek ai-use: ${many(facts.totals.records, 'record')}, ${many(facts.totals.weeks, 'week')}, ${many(facts.flags.filter((f) => f.severity === 'look').length, 'sign')} worth a look, ${many(facts.fixes.length, 'fix', 'fixes')}. Wrote ${path}.\n`;

/** The terminal-only list of which file each input number stands for. */
const inputKey = (names) => `${names.map((n) => `  ${n.label}: ${n.path}`).join('\n')}\n`;

function writeChecked({ inputs, names = [], from, to, out, config, coverage = false, io }) {
  const r = buildReport({ inputs, from, to, out, config, coverage });
  if (!r.ok) {
    io.err(`honestweek ai-use: the report would have held ${r.changes} value${r.changes === 1 ? '' : 's'} the privacy scrub hides (a name, address, number or secret), so nothing was written. The report names no input file. If your config's private words include one the report itself uses (an app or event name such as Purview), remove it and run again; otherwise this is a bug in honestweek, so please report it without attaching the records.\n`);
    return 2;
  }
  writeFileSync(out, r.text);
  io.out(summary(r.facts, out));
  if (names.length) io.out(`The report calls its inputs by number. Which file is which (shown here only, never in the report):\n${inputKey(names)}`);
  return 0;
}

export async function run(argv, { cwd = process.cwd(), out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), now = Date.now() } = {}) {
  const io = { out, err };
  let parsed;
  try {
    parsed = parseAiUseArgs(argv);
  } catch (e) {
    err(`${e.message}\n`);
    return 1;
  }
  const { flags, values, lists } = parsed;
  if (flags.has('--help') || flags.has('-h')) {
    out(aiUseHelp());
    return 0;
  }
  for (const k of ['--from', '--to']) {
    if (values[k] && !(DATE_RE.test(values[k]) && Number.isFinite(Date.parse(`${values[k]}T00:00:00Z`)))) {
      err(`ai-use: ${k} takes a date as YYYY-MM-DD.\n`);
      return 1;
    }
  }
  if (values['--from'] && values['--to'] && values['--to'] < values['--from']) {
    err('ai-use: --to is before --from.\n');
    return 1;
  }
  try {
    if (flags.has('--demo')) {
      const clash = [...Object.keys(values), ...Object.keys(lists)].filter((k) => k !== '--out');
      if (clash.length || values['--out']) throw new InputError(`ai-use: --demo uses its own made-up records and writes into its own folder, so it can't be combined with ${[...clash, ...(values['--out'] ? ['--out'] : [])].join(', ')}.`);
      sweepAiUseDemoDirs(tmpdir(), now);
      const dir = mkdtempSync(join(tmpdir(), AI_USE_DEMO_PREFIX));
      const p = (name) => join(dir, name);
      writeFileSync(p('purview-audit.csv'), demoPurviewCsv());
      writeFileSync(p('claude-audit.csv'), demoClaudeAuditCsv());
      writeFileSync(p('claude-export.zip'), demoClaudeExportZip());
      writeFileSync(p('claude-export-map.json'), JSON.stringify(DEMO_EXPORT_MAP, null, 2));
      const spends = demoClaudeSpendCsvs().map((s, i) => {
        writeFileSync(p(`claude-spend-${i + 1}.csv`), s.text);
        return `${s.from}:${s.to}=${p(`claude-spend-${i + 1}.csv`)}`;
      });
      const copilotNames = [];
      const claudeNames = [];
      const copilot = readInputs({ values: {}, lists: { '--purview': [p('purview-audit.csv')] } }, dir, copilotNames);
      const claude = readInputs({ values: { '--claude-export': p('claude-export.zip'), '--claude-export-map': p('claude-export-map.json') }, lists: { '--claude-audit': [p('claude-audit.csv')], '--claude-spend': spends } }, dir, claudeNames);
      out('honestweek ai-use --demo: made-up records for two made-up companies, nothing real.\n');
      for (const [name, inputs, names] of [['copilot', copilot, copilotNames], ['claude', claude, claudeNames]]) {
        for (const ext of ['html', 'md']) {
          const code = writeChecked({ inputs, names: ext === 'html' ? names : [], out: p(`${name}-report.${ext}`), config: {}, coverage: flags.has('--coverage'), io });
          if (code) return code;
        }
      }
      out(`The records and both reports are in ${dir}. Open copilot-report.html or claude-report.html there. The folder is removed by a later --demo once it's a day old.\n`);
      return 0;
    }
    const config = configFor(values, cwd);
    const names = [];
    const inputs = readInputs({ values, lists }, cwd, names);
    const outPath = resolve(cwd, values['--out'] ?? 'honestweek.ai-use.html');
    rendererFor(outPath); // the extension check, before any work
    return writeChecked({ inputs, names, from: values['--from'] ?? null, to: values['--to'] ?? null, out: outPath, config, coverage: flags.has('--coverage'), io });
  } catch (e) {
    if (e instanceof InputError) {
      err(`${e.message.startsWith('ai-use:') ? '' : 'ai-use: '}${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

export default run;
