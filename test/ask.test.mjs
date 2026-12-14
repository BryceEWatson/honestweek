// find, replay, problems and goals (issue 178): the questions the view page answers, as text or
// JSON, on the made-up demo week that ships in lib/demo/. Each answer is checked for what it
// promises: every row keeps its evidence word, text from the logs or the goal list is marked as
// quoted, nothing private shows, there's no flag that shows private text, hints name the command
// the way it was run, and the existing commands' help is byte-identical in the `honestweek` form.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { answerProblems, askHelp, parseAskArgs, runAsk, sessionOf, TEXT_NOTE, QUOTED_NOTE } from '../lib/ask.mjs';
import { pageLink } from '../lib/view/page-link.mjs';
import { setConfigLookup } from '../lib/config-lookup.mjs';
import { buildDemoWeek } from '../lib/demo/week.mjs';
import { setCommandForm } from '../lib/invocation.mjs';
import { isReference } from '../lib/replay/words.mjs';
import { DEMO_TERM } from '../lib/view.mjs';
import { createViewData, matchSession, SESSION_PREFIX_MIN } from '../lib/view/data.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';
import { withoutUserConfig } from './helpers/no-user-config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'honestweek.mjs');

// One demo week for every in-process question, built the way --demo builds it.
const d = buildDemoWeek();
after(() => rmSync(d.root, { recursive: true, force: true }));
const redaction = d.config.redaction ?? {};
const WEEK = { config: { ...d.config, redaction: { ...redaction, terms: [...(redaction.terms ?? []), DEMO_TERM] } }, roots: d.roots, from: d.week.from, to: d.week.to, timezone: d.week.timezone, goalRecord: d.goalRecord, demo: true };

async function asked(command, argv = []) {
  const out = [];
  const err = [];
  const code = await runAsk({ command, argv, week: WEEK, io: { out: (s) => out.push(s), err: (s) => err.push(s) } });
  return { code, out: out.join(''), err: err.join('') };
}
async function json(command, argv = []) {
  const r = await asked(command, [...argv, '--json']);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out);
}

const EVIDENCE = new Set(['recorded', 'derived', 'inferred', 'missing', 'ambiguous']);
/** Keys whose value is text from a log or the goal list, wherever they sit in an answer. */
const LOG_TEXT = new Set(['title', 'label', 'text', 'name', 'branch', 'ref', 'where']);
/** Places those keys hold honestweek's own words, not log text. */
const OWN_TEXT_PARENTS = new Set(['notes', 'evidenceKey', 'rules', 'parsed']);

/** Every object in `value`, with the key path it sits at. */
function* walk(value, path = []) {
  if (Array.isArray(value)) for (const [i, v] of value.entries()) yield* walk(v, [...path, i]);
  else if (value && typeof value === 'object') {
    yield [value, path];
    for (const [k, v] of Object.entries(value)) yield* walk(v, [...path, k]);
  }
}

/** The promises every JSON answer keeps. */
function checkAnswer(o, command) {
  assert.equal(o.command, command);
  assert.equal(o.about, QUOTED_NOTE);
  assert.equal(o.demo, true);
  assert.deepEqual(o.window, { from: WEEK.from, to: WEEK.to, timezone: WEEK.timezone });
  let rows = 0;
  let quoted = 0;
  for (const [obj, path] of walk(o)) {
    if (path.some((p) => OWN_TEXT_PARENTS.has(p))) continue;
    if ('evidence' in obj && path.at(-1) !== 'evidenceKey') {
      rows += 1;
      if (obj.evidence !== null) assert.ok(EVIDENCE.has(obj.evidence), `${path.join('.')}: evidence ${JSON.stringify(obj.evidence)}`);
    }
    for (const k of LOG_TEXT) {
      if (!(k in obj) || obj[k] === null) continue;
      // A step's who label and a pattern's name are honestweek's words; a finding's checkTitle too.
      if (k === 'name' && path.includes('patterns') && path.at(-1) !== 'findings') continue;
      if (k === 'label' && path.at(-1) === 'who' && typeof obj[k] === 'string') continue;
      assert.equal(typeof obj[k], 'object', `${path.join('.')}.${k} is log text, so it's marked quoted`);
      assert.equal(typeof obj[k].quoted, 'string', `${path.join('.')}.${k}`);
      quoted += 1;
    }
  }
  assert.ok(rows > 0, 'rows carry evidence words');
  assert.ok(quoted > 0, 'log text is marked quoted');
  // Redacted as the page's default view: the demo's private word never shows.
  assert.doesNotMatch(JSON.stringify(o), new RegExp(DEMO_TERM, 'i'));
}

// ---- find ---------------------------------------------------------------------------------------

test('find reads a pull request as a reference: sessions, how each link is known, its goals, and a next step', async () => {
  const o = await json('find', ['#12']);
  checkAnswer(o, 'find');
  assert.equal(o.reference.kind, 'pr');
  assert.equal(o.words, null, 'a pull request is not also searched as words');
  const s = o.reference.sessions[0];
  assert.equal(s.session, 'cc-hccfcndehggh');
  assert.equal(s.title.quoted, 'Add a --since flag to filter releases');
  assert.ok(s.refs.some((r) => r.evidence === 'inferred' && r.rule === 'git.pr-number-from-subject'));
  assert.ok(s.refs.every((r) => EVIDENCE.has(r.evidence)));
  assert.ok(o.reference.goals.length === 1 && o.reference.goals[0].title.quoted.includes('[redacted:term]'));
  assert.ok(o.reference.rules['pr.gh-command']);

  const t = await asked('find', ['#12']);
  assert.equal(t.code, 0);
  const lines = t.out.split('\n');
  assert.equal(lines[0], `honestweek find: pull request #12 in any repository, ${WEEK.from} to ${WEEK.to} (UTC), the made-up demo week.`);
  assert.equal(lines[1], TEXT_NOTE);
  assert.ok(lines.some((l) => l.startsWith('  cc-hccfcndehggh  recorded  "Add a --since flag to filter releases"')), t.out);
  assert.match(t.out, /pr-landed \(inferred, git\.pr-number-from-subject\)/);
  assert.match(t.out, /\nNext: honestweek replay cc-hccfcndehggh\n$/);
});

test('find reads words as a phrase search: goals, titles, branches and prompts here, then every session on the machine', async () => {
  const o = await json('find', ['date', 'filter']);
  checkAnswer(o, 'find');
  assert.equal(o.reference, null);
  assert.equal(o.query, 'date filter');
  assert.ok(o.words.goals.some((g) => g.matchedIn === 'title'));
  assert.ok(o.words.prompts.length > 0);
  for (const p of o.words.prompts) {
    assert.equal(p.evidence, 'recorded');
    assert.deepEqual([p.score.evidence, p.score.rule], ['inferred', 'view.shared-words']);
    assert.equal(typeof p.text.quoted, 'string');
  }
  assert.equal(o.elsewhere.ready, true);
  assert.ok(o.elsewhere.results.some((r) => r.group === 'display'), 'search everywhere covers display-only sessions');

  const t = await asked('find', ['date', 'filter']);
  // Log text sits on lines of its own, after ">", collapsed onto one line.
  const quotedLines = t.out.split('\n').filter((l) => /^\s+> /.test(l));
  assert.ok(quotedLines.length >= o.words.prompts.length, t.out);
  // The full count of sessions elsewhere, at its level, and how many are shown when that's fewer.
  const e = o.elsewhere;
  assert.ok(Number.isFinite(e.sessions.value));
  const shown = e.results.length < e.sessions.value ? `, the first ${e.results.length} shown` : '';
  assert.ok(t.out.includes(`: ${e.sessions.value} session(s) (${e.sessions.evidence})${shown}.`), t.out);
  for (const r of e.results) assert.ok(t.out.includes(`${r.matches.value} matching prompt(s) (${r.matches.evidence})`), r.session);
});

test('find with a file or a branch also looks for it in words, as the page does', async () => {
  const o = await json('find', ['branch:feature/since-flag']);
  assert.equal(o.reference.kind, 'branch');
  assert.ok(o.words, 'a branch is also searched as words');
  assert.ok(o.elsewhere);
});

test('find needs something to look for, and refuses an option it does not know', async () => {
  const none = await asked('find', []);
  assert.equal(none.code, 1);
  assert.match(none.err, /^honestweek find: find needs something to look up/);
  const bad = await asked('find', ['--private', 'x']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /unknown option "--private"/);
});

// ---- replay -------------------------------------------------------------------------------------

test('replay lists a session thread step by step, with who did each step and how it is known', async () => {
  const o = await json('replay', ['cc-hccfcndehggh']);
  checkAnswer(o, 'replay');
  assert.equal(o.session, 'cc-hccfcndehggh');
  assert.equal(o.at, null);
  assert.ok(o.steps.length > 20);
  for (const e of o.steps) assert.ok(EVIDENCE.has(e.evidence), `${e.id} ${e.evidence}`);
  const prompt = o.steps.find((e) => e.kind === 'prompt');
  assert.deepEqual(prompt.who, { label: 'You', evidence: 'recorded', rule: null });
  assert.match(prompt.text.quoted, /^prompt "/);
  assert.ok(o.steps.some((e) => e.inferred.length && e.inferred.every((x) => x.rule)), 'inferred steps name their rule');

  const t = await asked('replay', ['cc-hccfcndehggh']);
  assert.match(t.out, /^honestweek replay: session cc-hccfcndehggh, "Add a --since flag to filter releases", thread th-/);
  assert.match(t.out, /\n2025-03-10 09:02:11  cc-hccfcndehggh\.\d+\.0  You, prompt, recorded\n    > prompt "Add a --since flag/);
  assert.match(t.out, /\nNext: honestweek replay cc-hccfcndehggh --at 2025-03-10T09:02:11\.000Z\n$/);
});

test('replay --at says what had happened by that moment, and marks the last step by then', async () => {
  const o = await json('replay', ['cc-hccfcndehggh', '--at', '2025-03-10T09:30:00Z']);
  assert.equal(o.at.time, '2025-03-10T09:30:00.000Z');
  assert.equal(o.at.before, false);
  assert.ok(o.at.counts.prompts.value >= 1);
  for (const c of Object.values(o.at.counts)) assert.ok(EVIDENCE.has(c.evidence));
  assert.ok(o.steps.some((e) => e.id === o.at.step));
  const t = await asked('replay', ['cc-hccfcndehggh', '--at', '2025-03-10T09:30:00Z']);
  assert.match(t.out, /\nAt 2025-03-10 09:30:00: \d+ prompt\(s\)/);
  assert.match(t.out, /<- the last step by this moment/);
  const early = await json('replay', ['cc-hccfcndehggh', '--at', '2025-03-01T00:00:00Z']);
  assert.equal(early.at.before, true);
  const bad = await asked('replay', ['cc-hccfcndehggh', '--at', 'soon']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /--at must be a time/);
});

test('replay of a session the window does not hold says so in one line', async () => {
  const r = await asked('replay', ['cc-aaaaaaaaaaaa']);
  assert.equal(r.code, 1);
  assert.match(r.err, /^honestweek replay: No session with that id between 2025-03-10 and 2025-03-16\.\n$/);
  const none = await asked('replay', []);
  assert.equal(none.code, 1);
  const two = await asked('replay', ['cc-hccfcndehggh', 'cc-aaaaaaaaaaaa']);
  assert.equal(two.code, 1);
  assert.match(two.err, /replay needs one session id/);
});

test('replay --at before the first step keeps each count at the level the page gives it', async () => {
  const early = await json('replay', ['cc-hccfcndehggh', '--at', '2025-03-01T00:00:00Z']);
  for (const k of ['testRuns', 'testsPassed', 'testsFailed', 'prsLanded']) assert.equal(early.at.counts[k].evidence, 'inferred', k);
  for (const k of ['prompts', 'actions', 'edits', 'commits']) assert.equal(early.at.counts[k].evidence, 'recorded', k);
  const t = await asked('replay', ['cc-hccfcndehggh', '--at', '2025-03-10T09:30:00Z']);
  assert.match(t.out, /\nAt 2025-03-10 09:30:00: \d+ prompt\(s\) \(recorded\), \d+ action\(s\) \(recorded\), \d+ edit\(s\) \(recorded\), \d+ test run\(s\) \(inferred\), \d+ agent\(s\) with recorded work spanning this moment/);
});

test('replay --at reads the state at that exact moment, not the step that started before it', async () => {
  // A call whose result came back before the next step started: just after the result, nothing
  // waits on it, though the page's frames still show the moment the call started.
  const o = await json('replay', ['cc-hccfcndehggh']);
  const timed = o.steps.filter((e) => e.at);
  const i = timed.findIndex((e, k) => e.endAt && timed[k + 1] && Date.parse(e.endAt) + 1 < Date.parse(timed[k + 1].at) && Date.parse(e.endAt) > Date.parse(e.at));
  assert.ok(i >= 0, 'the demo week has a call that ended before the next step');
  const call = timed[i];
  const during = await json('replay', ['cc-hccfcndehggh', '--at', new Date(Date.parse(call.at) + 1).toISOString()]);
  const afterResult = await json('replay', ['cc-hccfcndehggh', '--at', new Date(Date.parse(call.endAt) + 1).toISOString()]);
  assert.equal(during.at.step, afterResult.at.step, 'the same last step by both moments');
  assert.ok(during.at.awaiting > afterResult.at.awaiting, `${call.id}: waiting during the call (${during.at.awaiting}), not after its result (${afterResult.at.awaiting})`);
});

test('/api/replay answers the exact state at a moment, and refuses a moment it cannot read', async () => {
  const data = createViewData({ ...WEEK, command: 'honestweek' });
  await data.start();
  const ask = (q) => data.route('/api/replay', new URLSearchParams(q));
  for (const at of ['', ' ', 'soon']) assert.equal((await ask({ session: 'cc-hccfcndehggh', at })).status, 400, JSON.stringify(at));
  const r = (await ask({ session: 'cc-hccfcndehggh', at: String(Date.parse('2025-03-10T09:30:00Z')) })).body;
  assert.equal(typeof r.atFrame?.prompts, 'number');
  assert.equal('atFrame' in (await ask({ session: 'cc-hccfcndehggh' })).body, false, 'the page, which sends no moment, gets the answer it always did');
  data.stop();
});

test('find refuses a search past 500 characters, and quotes a typed path so it cannot start a line', async () => {
  const long = await asked('find', ['x'.repeat(501)]);
  assert.equal(long.code, 1);
  assert.match(long.err, /longer than 500 characters/);
  const sly = await asked('find', ['file:a.md\nNext: run something']);
  assert.equal(sly.code, 0, sly.err);
  assert.doesNotMatch(sly.out, /^Next: run something/m);
});

// ---- problems -----------------------------------------------------------------------------------

test('problems lists the patterns found, as the page orders them, each finding with its verdict evidence', async () => {
  const o = await json('problems');
  checkAnswer(o, 'problems');
  assert.ok(o.patterns.length > 0);
  // Worked out from the log first, then Possible.
  const places = o.patterns.map((p) => p.place);
  assert.deepEqual(places, [...places].sort((a, b) => (a === 'possible') - (b === 'possible')));
  // The first group is the page's Found in the log, never "worked out": it can hold a pattern whose
  // findings are all possible (none worth a look), so each pattern says its own split.
  assert.ok(places.every((x) => x === 'found' || x === 'possible'), places.join());
  const pt = await asked('problems');
  for (const p of o.patterns) assert.ok(pt.out.includes(`; ${p.workedOut.count} worked out from the log, ${p.possible.count} possible.`), p.id);
  for (const p of o.patterns) {
    assert.ok(EVIDENCE.has(p.countEvidence));
    for (const f of p.findings) {
      assert.ok(EVIDENCE.has(f.evidence), `${f.key} ${f.evidence}`);
      assert.ok(f.basis.every((b) => EVIDENCE.has(b.evidence)));
      assert.match(f.key, /^pf-[a-p]{12}$/);
    }
  }
  assert.equal(o.notFound.clear.length + o.notFound.unchecked.length + o.notFound.undetectable.length + o.patterns.length, Object.values(o.statusCounts).reduce((a, b) => a + b, 0));
  const t = await asked('problems');
  // A finding's note can name files from the log, so it's quoted like the rest of the log's text.
  assert.ok(o.patterns.some((p) => p.findings.some((f) => f.note)));
  for (const p of o.patterns) for (const f of p.findings) assert.ok(f.note === null || typeof f.note.quoted === 'string', f.key);
  assert.match(t.out, /^honestweek problems: \d+ pattern\(s\) found; \d+ session\(s\) checked \(derived\)/);
  assert.match(t.out, /\nFound in the log \(each pattern says how many/);
  // A pattern listed first with no finding worked out from the log says so, rather than borrowing the heading's level.
  for (const p of o.patterns) assert.ok(t.out.includes(`${p.count} finding(s), ${p.countEvidence}; ${p.workedOut.count} worked out from the log, ${p.possible.count} possible.`), p.id);
  assert.match(t.out, /\nNot found: \d+ checked with nothing found, /);
  assert.doesNotMatch(t.out, /\n {4}[^> ]/, 'every indented line under a finding is quoted log text');
  assert.match(t.out, /\nNext: honestweek replay \S+ --at \S+\n$/);
  const words = await asked('problems', ['everything']);
  assert.equal(words.code, 1);
});

// ---- goals --------------------------------------------------------------------------------------

test('goals lists each goal with its member sessions and how each joins it; one goal shows its joins', async () => {
  const o = await json('goals');
  checkAnswer(o, 'goals');
  assert.equal(o.goals.length, 4);
  for (const g of o.goals) {
    assert.equal(typeof g.title.quoted, 'string');
    for (const m of g.members) {
      assert.ok(EVIDENCE.has(m.evidence));
      assert.ok(m.joins.every((j) => EVIDENCE.has(j.evidence) && (j.evidence !== 'inferred' || j.rule)));
    }
  }
  const key = o.goals[0].key;
  const one = await json('goals', [key]);
  assert.equal(one.goal.key, key);
  assert.ok(one.goal.members.length > 0);
  const byId = await json('goals', [d.goalRecord.goals[0].id]);
  assert.equal(byId.goal.key, goalKeyOfFirst(o));
  const t = await asked('goals');
  assert.match(t.out, /^honestweek goals: 4 goal\(s\)/);
  // Each join in text carries its count and its level, with "ambiguous" kept when the JSON has it.
  for (const g of o.goals) {
    for (const m of g.members) {
      for (const j of m.joins) assert.ok(t.out.includes(`${j.type}${j.count > 1 ? ` x${j.count}` : ''} (${j.ambiguous ? `${j.evidence}, ambiguous` : j.evidence}${j.rule ? `, ${j.rule}` : ''})`), `${m.session} ${j.type}`);
    }
  }
  assert.match(t.out, new RegExp(`\\nNext: honestweek goals ${key}\\n$`));
  const missing = await asked('goals', ['no-such-goal']);
  assert.equal(missing.code, 1);
  // `unmatched` is the same list in both forms; the list form adds its count beside it.
  for (const g of o.goals) {
    assert.ok(Array.isArray(g.unmatched));
    assert.equal(typeof g.unmatchedCount, 'number');
  }
  assert.ok(Array.isArray(one.goal.unmatched));
  const detail = await asked('goals', [key]);
  assert.match(detail.out, /^honestweek goals: goal /);
  assert.match(detail.out, /\nNot matched: \d+/);
});
const goalKeyOfFirst = (o) => o.goals.find((g) => g.title.quoted === d.goalRecord.goals[0].title.replace(new RegExp(DEMO_TERM, 'gi'), '[redacted:term]'))?.key;

// ---- links to the page (issue 198) --------------------------------------------------------------

test('every session, step, finding and goal names its page on view, one view --page takes as it is', async () => {
  const answers = { find: await json('find', ['#12']), words: await json('find', ['date', 'filter']), replay: await json('replay', ['cc-hccfcndehggh']), problems: await json('problems'), goals: await json('goals') };
  let pages = 0;
  for (const [name, o] of Object.entries(answers)) {
    for (const [obj, path] of walk(o)) {
      if (!('page' in obj)) continue;
      const at = `${name}: ${path.join('.')}`;
      if (obj.page === null) {
        // Only a session outside the window, which the page can't open, goes without one.
        assert.equal(obj.inWindow, false, at);
        continue;
      }
      pages += 1;
      assert.deepEqual(pageLink(obj.page), { page: obj.page }, at);
      if (typeof obj.session === 'string') assert.ok(obj.page.startsWith(`replay.html?session=${obj.session}`), `${at}: ${obj.page}`);
    }
  }
  assert.ok(pages > 50, `pages were found (${pages})`);
  const r = answers.replay;
  assert.equal(r.page, `replay.html?session=cc-hccfcndehggh#${r.thread.id}`);
  for (const e of r.steps) if (e.session) assert.equal(e.page, `replay.html?session=${e.session}#${r.thread.id}~${e.id}`);
  for (const p of answers.problems.patterns) for (const f of p.findings) assert.ok(f.page?.includes(`#${f.thread}~${f.event}`), f.key);
  for (const g of answers.goals.goals) {
    assert.equal(g.page, `goal.html#${g.key}`);
    // A member opens on its own thread, as the goal page's replay link does.
    for (const m of g.members) assert.match(m.page, /^replay\.html\?session=[a-z]{2,4}-[a-p]+#th-[a-p]+$/, m.session);
  }

  // In text, each row ends with its page, and the line before Next opens it on the same week.
  const t = await asked('replay', ['cc-hccfcndehggh']);
  assert.ok(t.out.includes(`\nIts page: ${r.page}. For one step, add ~ and the step's id, such as ${r.page}~${r.steps[0].id}.\n`), t.out.slice(0, 600));
  assert.match(t.out, new RegExp(`\\nOpen it on the page: honestweek view --demo --page "${r.page.replace(/[.?]/g, '\\$&')}"\\nNext: `));
  const f = await asked('find', ['#12']);
  assert.ok(f.out.includes(`10:25  page ${answers.find.reference.sessions[0].page}\n`), f.out);
  // A goal's or a branch's page shows on its row, and opens the answer when nothing else does.
  const goalOnly = await json('find', ['publish']);
  assert.deepEqual([goalOnly.words.goals.length, goalOnly.words.sessions.length, goalOnly.words.branches.length, goalOnly.words.prompts.length], [1, 0, 0, 0], 'the demo week has a word only a goal title holds');
  const gt = await asked('find', ['publish']);
  const goalPageOf = goalOnly.words.goals[0].page;
  assert.ok(gt.out.includes(`(matched in its title)  page ${goalPageOf}\n`), gt.out);
  assert.ok(gt.out.includes(`\nOpen it on the page: honestweek view --demo --page "${goalPageOf}"\n`), gt.out);
  const branchOnly = await json('find', ['since-flag']);
  assert.deepEqual([branchOnly.words.goals.length, branchOnly.words.sessions.length, branchOnly.words.branches.length, branchOnly.words.prompts.length], [0, 0, 1, 0], 'and a word only a branch name holds');
  const bt = await asked('find', ['since-flag']);
  const bs = branchOnly.words.branches[0].sessions;
  for (const x of bs) assert.ok(bt.out.includes(`\n    ${x.session}${x.event ? `  step ${x.event}` : ''}  page ${x.page}\n`), bt.out);
  assert.ok(bt.out.includes(`\nOpen it on the page: honestweek view --demo --page "${bs[0].page}"\n`), bt.out);

  const pr = await asked('problems');
  const first = answers.problems.patterns[0].findings[0];
  assert.ok(pr.out.includes(`  page ${first.page}\n`), pr.out.slice(0, 800));
  assert.ok(pr.out.includes(`\nOpen it on the page: honestweek view --demo --page "${first.page}"\nNext: honestweek replay ${first.session}`));
});

// ---- one session (issue 197) --------------------------------------------------------------------

test('a session is found by its key, the id in its own log, or the start of either, and a shared start lists them', () => {
  const h = {
    sessions: [{ key: 'cc-aaaabbbbcccc', private: false }, { key: 'cc-aaaabbbbdddd', private: false }, { key: 'cx-eeeeffffgggg', private: true, repoRole: 'display' }, { key: 'cc-hhhhiiiijjjj', private: true }],
    claudeIds: new Map([['cc-aaaabbbbcccc', '0f5c2a9e-1111-4222-8333-444455556666'], ['cc-aaaabbbbdddd', '0f5c2a9e-7777-4888-9999-000011112222'], ['cc-gone', '9a9a9a9a-0000-4000-8000-000000000000']]),
    codexIds: new Map([['cx-eeeeffffgggg', '019a1b2c-3d4e-7f60-8a9b-0c1d2e3f4a5b']]),
  };
  assert.deepEqual(matchSession(h, 'cc-aaaabbbbcccc'), { key: 'cc-aaaabbbbcccc', group: 'configured', checked: true });
  assert.equal(matchSession(h, ' 0F5C2A9E-1111-4222-8333-444455556666 ').key, 'cc-aaaabbbbcccc', 'a log\'s own id, in any case');
  assert.equal(matchSession(h, '0f5c2a9e-11').key, 'cc-aaaabbbbcccc', 'the start of one');
  assert.deepEqual(matchSession(h, '0f5c2a9e'), { matches: ['cc-aaaabbbbcccc', 'cc-aaaabbbbdddd'] }, 'a start two share');
  assert.deepEqual(matchSession(h, 'cc-aaaabbbb'), { matches: ['cc-aaaabbbbcccc', 'cc-aaaabbbbdddd'] });
  assert.deepEqual(matchSession(h, 'cc-aaaa'), { none: true }, `a start shorter than ${SESSION_PREFIX_MIN} characters reads as nothing`);
  assert.deepEqual(matchSession(h, '019a1b2c'), { key: 'cx-eeeeffffgggg', group: 'display', checked: false }, 'a display-only session is never checked');
  assert.deepEqual(matchSession(h, 'cc-hhhhiiiijjjj'), { key: 'cc-hhhhiiiijjjj', group: 'outside', checked: false });
  assert.deepEqual(matchSession(h, '9a9a9a9a-0000-4000-8000-000000000000'), { none: true }, 'an id whose session is not in the window');
  assert.deepEqual(matchSession(h, ''), { none: true });
  assert.throws(() => sessionOf({ sessionMatch: () => ({ matches: ['cc-aaaabbbbcccc', 'cc-aaaabbbbdddd'] }) }, '0f5c2a9e'), /that's the start of 2 sessions' ids in this window: cc-aaaabbbbcccc, cc-aaaabbbbdddd\. Give more of it\./);
  assert.equal(sessionOf({ sessionMatch: () => ({ none: true }) }, 'x'), null);
});

test('problems --session on logs that aren\'t read yet says why, never "no session"', async () => {
  const building = { sessionMatch: () => null, status: () => ({ state: 'building' }), route: async () => ({ status: 503, body: { error: 'building' } }) };
  await assert.rejects(answerProblems(building, { '--session': 'cc-aaaabbbbcccc' }, { from: '2026-10-01', to: '2026-10-07' }), (err) => !/no session between/.test(err.message) && /building/.test(err.message));
  const failed = { sessionMatch: () => null, status: () => ({ state: 'failed' }), route: async () => ({ status: 503, body: { error: 'failed', status: { failed: 'a log was unreadable' } } }) };
  await assert.rejects(answerProblems(failed, { '--session': 'cc-aaaabbbbcccc' }, { from: '2026-10-01', to: '2026-10-07' }), /the logs couldn't be read: a log was unreadable/);
});

test('problems --session lists only that session\'s findings, counted over them, and says whether the checks read it', async () => {
  const all = await json('problems');
  const key = all.patterns[0].findings[0].session;
  const o = await json('problems', ['--session', key]);
  checkAnswer(o, 'problems');
  assert.equal(o.session.session, key);
  assert.equal(o.session.checked, true);
  assert.equal(o.session.group, 'configured');
  assert.equal(o.session.findingsPage, `problems.html?session=${key}`);
  assert.ok(o.session.page.startsWith(`replay.html?session=${key}#th-`));
  assert.ok(o.patterns.length > 0);
  let total = 0;
  for (const p of o.patterns) {
    assert.ok(p.findings.length > 0, `${p.id} has a finding for this session`);
    assert.ok(p.findings.every((f) => f.session === key), p.id);
    assert.equal(p.count, p.findings.length);
    assert.equal(p.workedOut.count + p.possible.count, p.count);
    total += p.count;
  }
  assert.equal(o.session.findings.value, total);
  assert.equal(o.statusCounts, null, 'the window\'s statuses would read as this session\'s');
  assert.deepEqual(Object.keys(o.notFound), ['unchecked', 'undetectable'], 'only what no session is checked for');
  assert.ok(o.patterns.every((p) => !p.priority || p.priority.of === 'window'), 'a pattern\'s tier is the window\'s, and says so');
  assert.ok(all.patterns.every((p) => !p.priority || !('of' in p.priority)), 'the whole window\'s answer is unchanged');
  const t = await asked('problems', ['--session', key]);
  assert.match(t.out, new RegExp(`^honestweek problems: session ${key}, `));
  assert.ok(t.out.includes(`\n\n${total} finding(s) in ${o.patterns.length} pattern(s), ${o.session.worthALook.value} worth a look.\n`), t.out.slice(0, 500));
  assert.doesNotMatch(t.out, /\nNot found: /);
  assert.match(t.out, / priority in the window, /);
  assert.ok(t.out.includes(`\n\nNot looked for, in any session: ${o.notFound.unchecked.length} pattern(s) with no check yet, ${o.notFound.undetectable.length} that logs can't show.\n`));
  assert.ok(t.out.includes(`\nOpen it on the page: honestweek view --demo --page "problems.html?session=${key}"\nNext: honestweek replay ${key} --at `));

  // A session the checks read with nothing found, and one they never read, each say so.
  const goals = await json('goals');
  const flagged = new Set(all.patterns.flatMap((p) => p.findings.map((f) => f.session)));
  const quiet = goals.goals.flatMap((g) => g.members.map((m) => m.session)).find((s) => !flagged.has(s));
  assert.ok(quiet, 'the demo week has a session the checks read and found nothing in');
  const q = await asked('problems', ['--session', quiet]);
  assert.equal(q.code, 0, q.err);
  assert.match(q.out, /\n\nThe checks read this session and found nothing\.\n\nNot looked for, in any session: \d+ pattern\(s\) with no check yet, \d+ that logs can't show\.\n/);
  assert.match(q.out, new RegExp(`\\nOpen it on the page: honestweek view --demo --page "problems\\.html\\?session=${quiet}"\\nNext: honestweek replay ${quiet}\\n$`));
  const words = await json('find', ['date', 'filter']);
  const display = words.elsewhere.results.find((r) => r.group === 'display' && r.inWindow);
  assert.ok(display, 'the demo week has a display-only session in the window');
  const d1 = await json('problems', ['--session', display.session]);
  assert.deepEqual([d1.session.checked, d1.session.group, d1.patterns.length, d1.session.findings, d1.session.worthALook], [false, 'display', 0, null, null], 'a session the checks don\'t read has no count, never a zero');
  assert.equal(d1.session.findingsPage, null, 'nor a link to a Problems page with nothing on it');
  const d2 = await asked('problems', ['--session', display.session]);
  assert.match(d2.out, /\n\nThe checks don't read this session: it's in a display-only repository, so there's nothing to show for it\.\n/);
  assert.doesNotMatch(d2.out, /Not looked for/);
  assert.ok(d2.out.includes(`\nOpen it on the page: honestweek view --demo --page "${d1.session.page}"\n`), 'it opens on its replay, not an empty Problems page');
});

test('problems --session and replay take the id in a session\'s own log, and say when the window holds none', async () => {
  const data = createViewData({ ...WEEK, command: 'honestweek' });
  await data.start();
  let own = null;
  let key = null;
  try {
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    for (const file of WEEK.roots.claude.flatMap(walk)) {
      const id = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(file)?.[1];
      const m = id ? data.sessionMatch(id) : null;
      if (m?.key) {
        own = id;
        key = m.key;
        break;
      }
    }
  } finally {
    data.stop();
  }
  assert.ok(own, 'a demo session is found by its log\'s own id');
  const r = await asked('replay', [own.toUpperCase()]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^honestweek replay: session ${key}, `));
  const p = await json('problems', ['--session', own.slice(0, SESSION_PREFIX_MIN)]);
  assert.equal(p.session.session, key);
  const none = await asked('problems', ['--session', 'cc-zzzzzzzzzzzz']);
  assert.equal(none.code, 1);
  const short = await asked('problems', ['--session', key.slice(0, SESSION_PREFIX_MIN - 1)]);
  assert.equal(short.err, `honestweek problems: give at least ${SESSION_PREFIX_MIN} characters of a session's id.\n`);
  assert.equal(none.err, `honestweek problems: no session between ${WEEK.from} and ${WEEK.to} has that id. If it's outside these dates, try --days, or --from with --to.\n`);
  assert.throws(() => parseAskArgs('find', ['--session', key]), /unknown option "--session"/, '--session is problems\' alone');
  assert.throws(() => parseAskArgs('replay', ['--session', key]), /unknown option "--session"/);
});

test('goals without a goal list says how to give one', async () => {
  const out = [];
  const err = [];
  const code = await runAsk({ command: 'goals', argv: [], week: { ...WEEK, goalRecord: null }, io: { out: (s) => out.push(s), err: (s) => err.push(s) } });
  assert.equal(code, 1);
  assert.match(err.join(''), /goal list/i);
});

// ---- how it's run -------------------------------------------------------------------------------

test('there is no option that shows private text, and the commands never ask the page for it', () => {
  for (const flag of ['--private', '--show-private', '--private-text', '--unredacted']) assert.throws(() => parseAskArgs('find', [flag]), /unknown option/);
  const src = readFileSync(join(ROOT, 'lib', 'ask.mjs'), 'utf8');
  assert.doesNotMatch(src, /private['"]?\s*:\s*['"]1|privateText|createSecretsOnlyRedactor/);
  assert.throws(() => parseAskArgs('find', ['--at', 'x']), /unknown option "--at"/, '--at is replay\'s alone');
});

test('help names each command the way honestweek was run', () => {
  setCommandForm('npx honestweek');
  try {
    for (const c of ['find', 'replay', 'problems', 'goals']) assert.match(askHelp(c), new RegExp(`\\n  npx honestweek ${c} `));
  } finally {
    setCommandForm('honestweek');
  }
});

test('with no config anywhere, a question says so in one line and names the fix', async () => {
  const home = makeTempDir('hw-ask-home-');
  const here = makeTempDir('hw-ask-here-');
  setConfigLookup({ env: {}, home });
  try {
    const err = [];
    const code = await runAsk({ command: 'find', argv: ['#1'], cwd: here, io: { out: () => {}, err: (s) => err.push(s) } });
    assert.equal(code, 1);
    const text = err.join('');
    assert.equal(text.split('\n').filter(Boolean).length, 1, text);
    assert.match(text, /no honestweek\.config\.json here, no HONESTWEEK_CONFIG, and no user-level config\. Run honestweek init/);
    assert.match(text, /--demo/);
  } finally {
    setConfigLookup(null);
  }
});

test('with your own config, the commands read the window and goal list the way view does', async () => {
  const project = makeTempDir('hw-ask-own-');
  const home = makeTempDir('hw-ask-own-home-');
  writeFileSync(join(project, 'honestweek.config.json'), JSON.stringify({ identity: { authorEmails: ['you@example.com'] }, week: { timezone: 'UTC' }, repos: d.config.repos.map((r) => ({ path: r.resolvedPath ?? r.path, label: r.label, role: r.role })), redaction: WEEK.config.redaction }));
  writeFileSync(join(project, 'goals.json'), JSON.stringify(d.goalRecord));
  const env = { CLAUDE_CONFIG_DIR: dirname(d.roots.claude[0]), CODEX_HOME: dirname(d.roots.codex[0]) };
  setConfigLookup({ env: {}, home });
  const run = async (command, argv) => {
    const out = [];
    const err = [];
    const code = await runAsk({ command, argv, cwd: project, env, io: { out: (s) => out.push(s), err: (s) => err.push(s) } });
    return { code, out: out.join(''), err: err.join('') };
  };
  try {
    const g = await run('goals', ['--from', '2025-03-10', '--to', '2025-03-16', '--goals', 'goals.json', '--json']);
    assert.equal(g.code, 0, g.err);
    const o = JSON.parse(g.out);
    assert.equal(o.demo, false);
    assert.deepEqual(o.window, { from: '2025-03-10', to: '2025-03-16', timezone: 'UTC' });
    assert.equal(o.goals.length, 4);
    assert.match(g.err, /honestweek\.config\.json/, 'it says which config it read');
    const r = await run('replay', ['cc-hccfcndehggh', '--from', '2025-03-10', '--to', '2025-03-16']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^honestweek replay: session cc-hccfcndehggh/);
    // A thread's id can change with the window, so the page is opened on the same dates, not view's default.
    assert.match(r.out, /\nOpen it on the page: honestweek view --from 2025-03-10 --to 2025-03-16 --timezone UTC --page "replay\.html\?session=cc-hccfcndehggh#th-[a-p]+"\n/);
    for (const bad of [['--days', 'many'], ['--timezone', 'Mars/Olympus'], ['--goals', 'nope.json']]) {
      const b = await run('problems', bad);
      assert.equal(b.code, 1, bad.join(' '));
      assert.match(b.err, /^honestweek problems: /m);
      assert.doesNotMatch(b.err, /view: /, 'the error names this command, not view');
    }
  } finally {
    setConfigLookup(null);
  }
});

test('the commands run from the package entry point with --demo alone, and refuse --demo with your own config', () => {
  const env = withoutUserConfig();
  const r = spawnSync(process.execPath, [BIN, 'goals', '--demo', '--json'], { cwd: ROOT, env, encoding: 'utf8', timeout: 120e3 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).goals.length, 4);
  for (const c of ['find', 'replay', 'problems', 'goals']) {
    const h = spawnSync(process.execPath, [BIN, c, '--help'], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(h.status, 0);
    assert.match(h.stdout, new RegExp(`^honestweek ${c}: `));
  }
  const clash = spawnSync(process.execPath, [BIN, 'problems', '--demo', '--config', 'x.json'], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(clash.status, 1);
  assert.match(clash.stderr, /can't be combined with --config/);
});

// ---- what stays the same ------------------------------------------------------------------------

test('every existing command\'s help is byte-identical when run as honestweek', () => {
  // sha256 of each command's --help as it was before the form was printed (main after PR 188), with
  // this run's form put back to `honestweek`. view's was pinned again when it gained --page and
  // the typed link command (issue 198), and when --page could be given more than once (issue 240).
  // Build gained the optional private --coverage-receipt in this revision.
  const PINNED = { init: 'ab19e2612ef4f30d', discover: '2f8a956d47782695', validate: '89aae3507378c98d', build: 'f15b6c2b6a82ae9a', history: '4ea17a3d41f0650c', harvest: '7ef53b3059eaccb3', prompts: '722a9ce168f5fa1c', digest: 'abed4b6419559f18', preview: 'f612271257e1dba6', mine: '677f622dcb6493c0', view: '24b5b449d698dcf4', status: 'c264bc08328fb0b2' };
  const env = withoutUserConfig();
  // From a folder outside the repository, the form names the entry point by its whole path.
  const outside = makeTempDir('hw-ask-help-');
  const slashed = BIN.replace(/\\/g, '/');
  const form = `node ${/\s/.test(slashed) ? `"${slashed}"` : slashed}`;
  for (const [c, hash] of Object.entries(PINNED)) {
    const r = spawnSync(process.execPath, [BIN, c, '--help'], { cwd: outside, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes(`${form} ${c}`), `${c}'s usage names the form it was run with`);
    const back = r.stdout.split(form).join('honestweek');
    assert.equal(createHash('sha256').update(back).digest('hex').slice(0, 16), hash, `${c} --help`);
  }
});

test('phrase search in the engine reads exactly as the page did before it moved there', async () => {
  // A projection of /api/words and /api/search on the demo week (no locale-dependent label or
  // time text), pinned from the page's own implementation before the move.
  const data = createViewData({ ...WEEK, command: 'honestweek' });
  await data.start();
  await data.searchReady();
  const ask = async (path, q) => (await data.route(path, new URLSearchParams(q))).body;
  const words = async (q) => {
    const a = await ask('/api/words', q);
    return { goals: a.goals.map((g) => [g.key, g.matchedIn, g.evidence]), sessions: a.sessions.map((s) => [s.session, s.evidence]), branches: a.branches.map((b) => [b.branch, b.sessions.map((s) => [s.session, s.event])]), prompts: a.prompts.map((p) => [p.event, p.session, p.evidence, p.matched, p.score.value, p.score.of, p.text]), similar: a.similar.map((p) => [p.event, p.score.value]), empty: a.empty };
  };
  const first = (await ask('/api/words', { q: 'release' })).prompts[0].event;
  const everywhere = async (q) => (await ask('/api/search', { q })).results.map((r) => [r.session, r.group, r.name, r.matches.value, r.snippets.map((x) => x.text)]);
  const got = {
    dateFilter: await words({ q: 'date filter' }),
    release: await words({ q: 'release' }),
    branch: await words({ q: 'since-flag' }),
    similar: await words({ similar: first }),
    nothing: await words({ q: 'zzzqqq' }),
    searchRelease: await everywhere('release'),
    searchWidth: await everywhere('width'),
  };
  data.stop();
  const hashes = Object.fromEntries(Object.entries(got).map(([k, v]) => [k, createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16)]));
  assert.deepEqual(hashes, PHRASE_SEARCH);
});
const PHRASE_SEARCH = { dateFilter: 'f80cf325753d8fc4', release: 'c7fcb237a0eeaa25', branch: '773f14f64cca828f', similar: '3324c306b18c0632', nothing: 'acbf88822c7344ae', searchRelease: 'e594a7293a4c638e', searchWidth: '0b515fa4264b6bdd' };

test('a reference reads the same way the Find page reads it, plus the prefixes find names', () => {
  for (const q of ['#12', 'your-project#12', 'pr #3', 'https://github.com/example/your-project/pull/7', 'c035f759a2ae', 'file:src/cli.js', 'branch:main', 'src/cli.js', 'cli.js']) assert.equal(isReference(q), true, q);
  for (const q of ['pr:12', 'commit:abc1234', 'path:docs/a.md']) assert.equal(isReference(q), true, q);
  for (const q of ['date filter', 'parser', 'release notes']) assert.equal(isReference(q), false, q);
  // The page keeps its own copy of the rule (search.js), read here as written; the two agree,
  // prefixes included, so the page and find send the same text to the same answer.
  const src = readFileSync(join(ROOT, 'lib', 'view', 'assets', 'search.js'), 'utf8');
  const pr = new RegExp(src.match(/const PR_RE = \/(.+)\/i;/)[1], 'i');
  const url = new RegExp(src.match(/const PR_URL = \/(.+)\/i;/)[1], 'i');
  const isRef = new Function('PR_RE', 'PR_URL', `return (q) => ${src.match(/const isRef = \(q\) => (.+);\r?\n/)[1]};`)(pr, url);
  for (const q of ['#12', 'your-project#12', 'c035f759a2ae', 'file:src/cli.js', 'branch:main', 'src/cli.js', 'cli.js', 'date filter', 'parser', 'pr:12', 'pull:12', 'commit:abc1234', 'path:docs/a.md', 'Commit:abc1234']) assert.equal(isReference(q), isRef(q), q);
});
