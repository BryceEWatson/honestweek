// lib/ask.mjs: `find`, `replay`, `problems` and `goals`, the questions `honestweek view` answers
// in a browser, answered as text or JSON so any chat that can run a command can ask them.
//
// Each command builds the same redacted history the page's default view does and asks the page's
// own data layer (lib/view/data.mjs), in this process, with no server and no key. So every answer
// is redacted exactly as the page shows it with Show private text off, and keeps the page's
// evidence words. Nothing here asks for private text: there's no flag for it, and the page's
// switch stays the only way to see it. Only --review-out saves a report. --demo builds the made-up week
// that ships with honestweek in a temporary folder and deletes it before exiting.
//
// Text copied from the logs (titles, prompts, step descriptions, excerpts) and from the person's
// goal list is marked as quoted: `{ "quoted": "..." }` in JSON, and in double quotes in text, so
// an agent reading either can tell it from honestweek's own words and treat it as data.
//
// Zero runtime dependencies: Node built-ins only.

import { rmSync } from 'node:fs';
import { dirname } from 'node:path';

import { findConfig, missingConfig, noteConfig } from './config-lookup.mjs';
import { createRedactor } from './redact.mjs';
import { currentCommand, pageCommand } from './invocation.mjs';
import { isReference, MAX_PROMPTS } from './replay/words.mjs';
import { buildDemoWeek, DEMO_TERM } from './demo/week.mjs';
import { ownWeek } from './view/own-week.mjs';
import { fitWindow } from './view/progressive.mjs';
import { logFiles, memoryRoom } from './view/window.mjs';
import { createViewData, goalKey, SESSION_PREFIX_MIN } from './view/data.mjs';
import { goalPage, problemsPage, replayPage, zoomPage } from './view/page-link.mjs';
import { CLAIM_PATTERNS, isSure, loadCatalog, weakest } from './problems/index.mjs';
import { findSaved, findSavedFinding, savedSessionAnswer } from './saved/checks.mjs';
import { loadSaved } from './saved/history.mjs';
import { savedDirOf, savedOptions } from './saved/store.mjs';
import { localDay } from './replay/views.mjs';
import { BRIEF_BARE, BRIEF_VALUED, briefHelp, briefText, prWindow, startUnknownNote } from './ask-brief.mjs';
import { BRIEF_SCHEMA, NOT_A_VERDICT } from './review/make.mjs';
import { answerWaiting, WAITING_DAYS, waitingText } from './ask-waiting.mjs';
import { QUOTED_NOTE, TEXT_NOTE, TEXT_FINDINGS, TEXT_QUOTE_MAX, quote, ambiguityOf, whoOut, sessionOut, refOut, stepOut, findingOut, said, quotedLine, whoText, evidenceWord, clock, minute, pageText, endLines, windowLine } from './ask-shape.mjs';

// Kept here for the callers that read them from this module.
export { QUOTED_NOTE, TEXT_NOTE, TEXT_FINDINGS, TEXT_QUOTE_MAX };
// The Problems page's own order rule (it sets globalThis.HWPrefs, and does nothing else outside a page).
import './view/assets/prefs.js';

const COMMANDS = ['find', 'replay', 'problems', 'goals', 'brief', 'waiting'];
const REVIEW_VALUES = ['--review-out', '--since', '--judgments', '--advice'];
const VALUED = new Set(['--config', '--days', '--from', '--to', '--timezone', '--goals', '--at', '--session', '--pattern', '--finding', '--prs', '--quiet-hours', ...BRIEF_VALUED, ...REVIEW_VALUES]);
/** The options only one command takes. */
const ONLY = { '--at': 'replay', '--session': 'problems', '--pattern': 'problems', '--finding': 'problems', '--prs': 'waiting', '--quiet-hours': 'waiting', '--promises': 'waiting', '--all': 'waiting', ...Object.fromEntries([...BRIEF_VALUED, ...BRIEF_BARE].map((o) => [o, 'brief'])) };
const BARE = new Set(['--json', '--demo', '--help', '-h', '--promises', '--all', ...BRIEF_BARE]);
BARE.add('--review');
BARE.add('--auto-review');
ONLY['--auto-review'] = 'problems';
BARE.add('--attention');
ONLY['--attention'] = 'problems';
BARE.add('--walkthrough');
ONLY['--walkthrough'] = 'find';
for (const option of ['--review', ...REVIEW_VALUES]) ONLY[option] = 'problems';
const DEMO_REFUSES = ['--config', '--goals', '--days', '--from', '--to', '--timezone'];
/** How many days before a squash landed brief reads when no log near the landing names its commits. */
const SQUASH_LOOKBACK = 14;
/** How a replay --at count is known when no frame says, as the page reads it (frameOf in common.js). */
const COUNT_LEVEL = { testRuns: 'inferred', testsPassed: 'inferred', testsFailed: 'inferred', prsLanded: 'inferred' };

const WINDOW_OPTIONS = `      --days <n>           Look at the last n days (default: how far back the
                           config's "history" says, or 7).
      --from <YYYY-MM-DD>  The first day to look at. Use it with --to.
      --to <YYYY-MM-DD>    The last day to look at, inclusive.
      --timezone <zone>    Read those dates in this IANA timezone (default: the
                           config's week.timezone).
      --goals <file>       Your goal list (default: the config's "goalsFile").
      --config <file>      Read this config instead of the one honestweek finds.
      --demo               Use the made-up week that ships with honestweek instead
                           of your own logs and config.
      --json               Print JSON instead of text.
  -h, --help               Show this help.`;

const ABOUT_REDACTED = `The answer is redacted the way honestweek view shows it with Show private text
off; no option shows private text. Text in double quotes (in JSON, inside
{"quoted": ...}) is copied from your logs or goal list. Every row says how it's
known: recorded, derived, inferred, missing or ambiguous.`;

const ABOUT_OUTPUT = `${ABOUT_REDACTED}

Each session, step, finding and goal also names its page on honestweek view
("page", such as replay.html?session=<id>). "Open it on the page" is the view
command that opens one there, on the same dates, since a thread's id can change
with them; add any --config or --goals you gave here.`;

// The brief's rows carry no page of their own: only its text has one, and only
// when it found a session.
const ABOUT_BRIEF = `${ABOUT_REDACTED}

When it finds a session behind the pull request, the text answer ends with
"Open it on the page" and then "Next". "Open it on the page" is the view
command that opens that session on its page, on the same dates, since a
thread's id can change with them; add any --config you gave here.`;

/** Each command's help, with the command the way the person ran honestweek. */
export function askHelp(command, cmd = currentCommand()) {
  if (command === 'brief') return briefHelp(cmd, WINDOW_OPTIONS, ABOUT_BRIEF);
  if (command === 'find') {
    return `honestweek find: the sessions and goals behind a pull request, a commit, a file,
a branch or some words.

Usage:
  ${cmd} find --demo [--walkthrough] [--json]
  ${cmd} find <pr:N | commit:SHA | file:PATH | branch:NAME | words> [options]

A pull request can also be #12, your-project#12 or its address, and a commit
its id. Anything else is read as words: they're matched against goal titles,
session titles, branch names and your prompts, then searched for in every
session on this machine in the window, display-only ones and folders outside
your config included. Lookups cover only your configured repositories.

${ABOUT_OUTPUT}

Options:
${WINDOW_OPTIONS}
`;
  }
  if (command === 'replay') {
    return `honestweek replay: one session's steps, in order, or its state at a moment.

Usage:
  ${cmd} replay <session> [--at <time>] [options]

<session> is a session id that find, problems or goals printed, such as
cc-abcdefghijkl, or the id in the session's own log (a Claude Code session id,
a Codex thread id), or the first eight characters or more of either. Every step
of its thread is listed, with who did it and how it's known. With --at, it says
what had happened by that moment (counts, agents still working, calls still
waiting on a result) and the steps around it.

${ABOUT_OUTPUT}

Options:
      --at <time>          A moment, as an ISO time such as 2026-10-05T14:30:00Z.
${WINDOW_OPTIONS}
`;
  }
  if (command === 'problems') {
    return `honestweek problems: where your sessions went wrong, worst first.

Usage:
  ${cmd} problems [--session <session>] [options]
  ${cmd} problems --pattern <pattern> [options]
  ${cmd} problems --finding <finding> [options]
  ${cmd} problems --review [--review-out <new folder>] [options]

The known ways AI coding agents go wrong that showed up in your sessions in the
window, the Problems page's list, highest priority first. Each finding names its
session and the moment to replay, and how its verdict is known. The checks read
sessions in your configured repositories only.

With --session, only that session's findings, and whether the checks read it.
<session> takes the same ids as replay.

With --pattern, one pattern in full: what it looks like and why it matters, how
to fix it and test the fix, how sure each finding is and what can set a check
off wrongly, and a timeline of every finding in the window. <pattern> is a
pattern's id or its name, or a piece of either that only one pattern has.
With --finding, the same for one finding, by the full key (pf-...) a list printed.
If you've turned on Save results between runs, --session and --finding can also
show saved results outside these dates. They have no priority or page link.

${ABOUT_OUTPUT}

Options:
      --review             Check fresh logs and show the evidence and gaps.
      --attention          Add decision shortcuts and repeat groups to --review-out.
      --auto-review        Route resource signals, keep spot checks and include --attention.
                           Requires --review and --review-out. Human judgments stay separate.
      --advice <file>      Optional local coded advice for the same automatic review.
      --review-out <dir>   Save a private Review dashboard and files in a new folder outside Git.
      --since <file>       Compare with an earlier review.json.
      --judgments <file>   Read your edited judgments.txt for this review.
      --session <session>  Only this session's findings.
      --pattern <pattern>  One pattern: its cause, fix, certainty and timeline.
      --finding <finding>  One finding, with its pattern's cause, fix and certainty.
${WINDOW_OPTIONS}
`;
  }
  if (command === 'waiting') {
    return `honestweek waiting: what's waiting on you, from every session on this machine.

Usage:
  ${cmd} waiting [--prs <file>] [--quiet-hours <n>] [--promises] [--all] [options]

Reads the Claude Code and Codex sessions in the window, in every project, and
lists what's waiting on you, asks first, newest first within each kind (an old
ask is the likeliest to have been answered somewhere it can't see):

  ask       A session's turn ended asking you something (a question, a word to
            reply with, or a paragraph that leads "Waiting on you"), and you
            typed nothing in its thread after it. A question-tool question
            or a plan put to you with no answer is listed at once.
  stalled   A session stopped mid-step, or never answered your last message,
            and wrote nothing for longer than the quiet time.
  pr        A pull request a session opened or linked that no session has
            named for longer than the quiet time, and that git doesn't show
            landed.
  unpushed  A commit a session made that no remote branch holds, still on a
            local branch. One in a clone that never fetched from its remote
            is counted, not listed.

Each row gives the session's title (the Claude desktop app's sidebar title when
it has one), its project, how old it is, the words it asked for, how it's known
and its page. A session you archived in the app, and a Claude Code session the
app doesn't list (a background or terminal one another session started), is
left out and counted. It reads three things from the app's session files,
which log each one names, its title and whether it's archived, and nothing else.

The window defaults to the last 7 days. honestweek makes no network call, so a
pull request is "open" only when a --prs file says so: make one with
  gh pr list --state all --json number,headRefName,state,url > prs.json
in each repository (join the lists into one). Without one, a pull request git
can't show landed is "last seen open", and one in a display-only repository or
a folder outside your config isn't checked at all, only counted. Neither is one
in a repository whose GitHub name holds one of your private words, file or no
file.

${ABOUT_OUTPUT}

Options:
      --prs <file>         gh pr list JSON that says which pull requests are
                           open, merged or closed.
      --quiet-hours <n>    How long a session must be quiet before a stop or a
                           pull request counts (default 6).
      --promises           Also list sessions whose last message said what they'd
                           do next and then went quiet. Off by default: how
                           often that rule is right hasn't been judged yet.
      --all                Keep Claude Code sessions the desktop app doesn't list.
${WINDOW_OPTIONS.replace('(default: how far back the\n                           config\'s "history" says, or 7)', '(default 7)')}
`;
  }
  return `honestweek goals: your goals and the sessions that did their work.

Usage:
  ${cmd} goals [<goal>] [options]

Lists each goal in your goal list with its member sessions in the window and how
each one joins it. With a goal's key (from this list) or its id, it shows that
goal's joins in detail and what in the goal list didn't match. It needs a goal
list: --goals <file>, or "goalsFile" in your config.

${ABOUT_OUTPUT}

Options:
${WINDOW_OPTIONS}
`;
}

class AskError extends Error {}
const fail = (message) => new AskError(message);

/** Parse argv into { flags, values, words }; an unknown option or a missing value throws. */
export function parseAskArgs(command, argv) {
  const values = {};
  const flags = new Set();
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      words.push(...argv.slice(i + 1));
      break;
    }
    const eq = a.indexOf('=');
    const name = a.startsWith('--') && eq > 2 ? a.slice(0, eq) : a;
    if (BARE.has(name) && name === a && (!ONLY[name] || ONLY[name] === command)) {
      flags.add(name);
      continue;
    }
    if (VALUED.has(name) && (!ONLY[name] || ONLY[name] === command)) {
      const value = name === a ? argv[++i] : a.slice(eq + 1);
      if (value === undefined || (name === a && value.startsWith('--'))) throw fail(`${name} needs a value.`);
      if (name in values) throw fail(`${name} is given twice.`);
      values[name] = value;
      continue;
    }
    if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) throw fail(`unknown option ${JSON.stringify(a)}. Run ${currentCommand()} ${command} --help to see the options.`);
    words.push(a);
  }
  return { flags, values, words };
}

// ---- shaping: the page's answers as this command's JSON --------------------------------------

function promptOut(p) {
  return { ...sessionOut(p), event: p.event, at: p.at ?? null, text: quote(p.text), who: whoOut(p.who), rule: p.rule ?? null, matched: p.matched ?? null, score: p.score ?? null, page: replayPage(p) };
}

function lookupOut(a) {
  const rows = (list) => (list ?? []).map((s) => ({ ...sessionOut(s), refs: (s.refs ?? []).map((x) => ({ ...refOut(x), page: x.event ? replayPage({ session: s.session, thread: s.thread, event: x.event }) : null })) }));
  return {
    kind: a.kind ?? a.parsed?.kind ?? 'unknown',
    parsed: a.parsed ?? null,
    sessions: rows(a.sessions),
    ...(Array.isArray(a.repositories) ? { repositories: a.repositories.map((g) => ({ repo: g.repo ?? null, roots: g.roots ?? null, sessions: rows(g.sessions) })) } : {}),
    goals: (a.goals ?? []).map((g) => ({ key: g.key, title: quote(g.title), state: g.state ?? null, page: goalPage(g.key), sessions: (g.sessions ?? []).map((m) => ({ session: m.session, evidence: m.evidence ?? null, ambiguous: ambiguityOf(m.ambiguous), assigned: m.assigned === true })) })),
    notes: (a.notes ?? []).map((n) => ({ kind: n.kind ?? null, text: n.text ?? null })),
    empty: a.empty ?? null,
    rules: a.rules ?? {},
  };
}

function wordsOut(a) {
  return {
    goals: (a.goals ?? []).map((g) => ({ key: g.key, title: quote(g.title), state: g.state ?? null, matchedIn: g.matchedIn ?? null, evidence: g.evidence ?? null, members: g.members ?? null, page: goalPage(g.key) })),
    sessions: (a.sessions ?? []).map(sessionOut),
    branches: (a.branches ?? []).map((b) => ({ branch: quote(b.branch), evidence: b.evidence ?? null, sessions: (b.sessions ?? []).map((s) => ({ ...sessionOut(s), event: s.event ?? null, page: replayPage(s) })) })),
    prompts: (a.prompts ?? []).map(promptOut),
    empty: a.empty ?? null,
    rules: a.rules ?? {},
  };
}

function elsewhereOut(a) {
  if (!a) return null;
  return {
    ready: a.ready === true,
    note: a.note ?? null,
    total: a.total ?? null,
    sessions: a.sessions ?? null,
    indexed: a.indexed ?? null,
    results: (a.results ?? []).map((r) => ({ session: r.session, thread: r.thread ?? null, group: r.group ?? null, inWindow: r.inWindow === true, tool: r.tool ?? null, name: quote(r.name), named: r.named ?? null, firstAt: r.firstAt ?? null, lastAt: r.lastAt ?? null, evidence: r.evidence ?? null, matches: r.matches ?? null, titleMatched: r.titleMatched === true, snippets: (r.snippets ?? []).map((x) => ({ at: x.at ?? null, text: quote(x.text), evidence: x.evidence ?? null })), page: r.inWindow === true ? replayPage({ session: r.session, thread: r.thread }) : null })),
    groups: a.groups ?? null,
    empty: a.empty ?? null,
  };
}

// ---- text ---------------------------------------------------------------------------------------

export function sessionLine(s, tz) {
  const start = minute(s.firstAt, tz);
  const end = minute(s.lastAt, tz);
  const name = said(s.title) ?? said(s.label) ?? '(untitled)';
  const where = [s.tool, s.repo, s.group && s.group !== 'configured' ? s.group : null].filter(Boolean).join(', ');
  return `${s.session}  ${evidenceWord(s.evidence, s.ambiguous)}  ${name}  ${where}${where ? ', ' : ''}${start} to ${start.length === 16 && start.slice(0, 10) === end.slice(0, 10) ? end.slice(11) : end}${pageText(s.page)}`;
}

function refLine(x) {
  const amb = x.ambiguous ? ', ambiguous' : '';
  return `${x.via}${x.count > 1 ? ` x${x.count}` : ''} (${x.evidence}${x.rule ? `, ${x.rule}` : ''}${amb})${x.pr != null ? ` -> pull request ${x.pr}` : ''}${said(x.repository?.name) ? ` in ${JSON.stringify(`${x.repository.owner?.quoted ? `${x.repository.owner.quoted}/` : ''}${x.repository.name.quoted}`)}` : ''}`;
}

function describeKind(l) {
  const p = l.parsed ?? {};
  if (l.kind === 'pr') return `pull request #${p.number} in ${p.repo ? JSON.stringify(`${p.owner ? `${p.owner}/` : ''}${p.repo}`) : 'any repository'}`;
  if (l.kind === 'commit') return `commit ${JSON.stringify(String(p.sha))}`;
  if (l.kind === 'file') return `file ${JSON.stringify(String(p.path))}`;
  if (l.kind === 'branch') return `branch ${JSON.stringify(String(p.branch))}`;
  return 'something it could not read as a reference';
}

function findText(o, cmd) {
  const tz = o.window.timezone;
  const lines = [];
  const next = [];
  let page = null;
  // A goal's or a branch's page, for an answer that names no session or prompt to open first.
  let fallback = null;
  if (o.reference) {
    const l = o.reference;
    lines.push(`honestweek find: ${describeKind(l)}, ${windowLine(o.window, o.demo)}.`, TEXT_NOTE, '');
    const show = (list, indent) => {
      for (const s of list) {
        lines.push(`${indent}${sessionLine(s, tz)}`);
        for (const r of s.refs) lines.push(`${indent}  ${refLine(r)}${r.event ? `  step ${r.event}` : ''}${pageText(r.page)}`);
        if (next.length < 1) next.push(`${cmd} replay ${s.session}`);
        page ??= s.page;
      }
    };
    if (l.repositories) {
      for (const g of l.repositories) {
        lines.push(`In ${g.repo ?? 'no configured repository'}: ${g.sessions.length ? `${g.sessions.length} session(s), strongest evidence first` : 'no session'}`);
        show(g.sessions, '  ');
      }
    } else if (l.kind !== 'unknown') {
      lines.push(l.sessions.length ? `${l.sessions.length} session(s), strongest evidence first:` : 'No session in your configured repositories points at it.');
      show(l.sessions, '  ');
    }
    if (l.goals.length) {
      lines.push('', 'Goals these sessions belong to:');
      for (const g of l.goals) lines.push(`  ${g.key}  ${said(g.title) ?? '(untitled)'}${g.state ? ` [${g.state}]` : ''}: ${g.sessions.map((m) => `${m.session} (${evidenceWord(m.evidence, m.ambiguous)})`).join(', ')}${pageText(g.page)}`);
    }
    for (const n of l.notes) if (n.text) lines.push('', `Note: ${n.text}`);
  } else {
    lines.push(`honestweek find: the words ${JSON.stringify(o.query)}, ${windowLine(o.window, o.demo)}.`, TEXT_NOTE);
  }
  if (o.words) {
    const w = o.words;
    const count = w.goals.length + w.sessions.length + w.branches.length + w.prompts.length;
    // Prompts stop at MAX_PROMPTS, so at the cap the total is a floor, not a count.
    const capped = w.prompts.length >= MAX_PROMPTS;
    const total = `${capped ? 'at least ' : ''}${count} match(es) in your configured repositories${capped ? ` (prompts stop at the first ${MAX_PROMPTS})` : ''}.`;
    lines.push('', o.reference ? `Also mentioned in words: ${total}` : total);
    for (const g of w.goals) {
      lines.push(`  goal ${g.key}  ${g.evidence}  ${said(g.title) ?? '(untitled)'} (matched in its ${g.matchedIn})${pageText(g.page)}`);
      fallback ??= g.page;
    }
    for (const s of w.sessions) {
      lines.push(`  session title  ${sessionLine(s, tz)}`);
      if (next.length < 1) next.push(`${cmd} replay ${s.session}`);
      page ??= s.page;
    }
    for (const b of w.branches) {
      lines.push(`  branch ${said(b.branch)}  ${b.evidence}:`);
      for (const x of b.sessions) lines.push(`    ${x.session}${x.event ? `  step ${x.event}` : ''}${pageText(x.page)}`);
      fallback ??= b.sessions.find((x) => x.page)?.page ?? null;
    }
    for (const p of w.prompts) {
      lines.push(`  prompt  ${minute(p.at, tz)}  ${p.session}  ${p.evidence}; ${p.matched} (score ${p.score?.value}/${p.score?.of}, ${p.score?.evidence}, ${p.rule})${pageText(p.page)}`);
      const quotedText = quotedLine(p.text, '    ');
      if (quotedText) lines.push(quotedText);
      if (next.length < 1) next.push(`${cmd} replay ${p.session} --at ${p.at}`);
      page ??= p.page;
    }
  }
  if (o.elsewhere) {
    const e = o.elsewhere;
    if (!e.ready) lines.push('', `Elsewhere on this machine: ${e.note ?? 'not searched'}`);
    else {
      const total = Number.isFinite(e.sessions?.value) ? e.sessions.value : e.results.length;
      const shown = e.results.length < total ? `, the first ${e.results.length} shown` : '';
      lines.push('', `Elsewhere on this machine (every session in the window, display-only and outside ones too): ${total} session(s) (${e.sessions?.evidence ?? 'derived'})${shown}.`);
      for (const r of e.results) {
        const matches = Number.isFinite(r.matches?.value) ? `${r.matches.value} matching prompt(s) (${r.matches.evidence ?? 'derived'})` : 'matching prompts not counted';
        lines.push(`  ${r.session}  ${r.evidence}  ${said(r.name) ?? '(untitled)'}  ${r.group ?? 'not in this window'}, ${matches}${r.titleMatched ? ', title matched' : ''}${pageText(r.page)}`);
        for (const x of r.snippets) {
          lines.push(`    ${minute(x.at, tz)}:`);
          const quotedText = quotedLine(x.text, '      ');
          if (quotedText) lines.push(quotedText);
        }
      }
    }
  }
  const nothing = o.reference ? !o.reference.sessions.length && !(o.reference.repositories ?? []).some((g) => g.sessions.length) : true;
  const wordsNothing = !o.words || o.words.empty;
  if (nothing && wordsNothing && !(o.elsewhere?.results?.length)) lines.push('', o.reference?.empty ?? o.words?.empty ?? 'Nothing found.');
  if (o.walkthrough) {
    const guide = o.walkthrough;
    lines.push('', 'Trace this example from request to outcome');
    for (const name of ['request', 'edit', 'check', 'outcome']) {
      const step = guide[name];
      lines.push(name + ' (' + step.evidence + ') ' + step.id + ' ' + said(step.text) + pageText(step.page));
    }
    lines.push('', guide.limit, '', 'Read the short brief first', guide.brief,
      '', 'For the full conversation, replay the steps with', guide.next);
    next[0] = undefined;
  }
  endLines(lines, o, cmd, page ?? fallback, next[0]);
  return `${lines.join('\n')}\n`;
}

function replayText(o, cmd) {
  const tz = o.window.timezone;
  const head = o.sessions.find((s) => s.key === o.session) ?? o.sessions[0];
  const lines = [`honestweek replay: session ${o.session}, ${said(head?.title) ?? '(untitled)'}, thread ${o.thread.id}, ${minute(o.thread.firstAt, tz)} to ${minute(o.thread.lastAt, tz)} (${tz})${o.demo ? ', the made-up demo week' : ''}.`, TEXT_NOTE];
  if (o.page) lines.push(`Its page: ${o.page}. For one step, add ~ and the step's id${o.steps[0] ? `, such as ${o.page}~${o.steps[0].id}` : ''}.`);
  if (o.sessions.length > 1) lines.push(`Its thread holds ${o.sessions.length} sessions: ${o.sessions.map((s) => s.key).join(', ')}.`);
  const row = (e, here = false) => {
    const marks = [...e.inferred.map((x) => `inferred ${x.key}=${x.value} (${x.rule})`), ...e.missing.map((m) => `missing ${m}`)];
    const head = `${clock(e.at, tz)}  ${e.id}  ${[whoText(e.who), e.kind, e.evidence].filter(Boolean).join(', ')}${e.session !== o.session ? `, in session ${e.session}` : ''}${marks.length ? `  {${marks.join('; ')}}` : ''}${here ? '  <- the last step by this moment' : ''}`;
    const quotedText = quotedLine(e.text, '    ');
    return quotedText ? `${head}\n${quotedText}` : head;
  };
  if (o.at) {
    const a = o.at;
    const n = (name, what) => `${a.counts[name].value} ${what} (${a.counts[name].evidence})`;
    lines.push('', `At ${clock(a.time, tz)}: ${a.before ? 'before the first step.' : `${n('prompts', 'prompt(s)')}, ${n('actions', 'action(s)')}, ${n('edits', 'edit(s)')}, ${n('testRuns', 'test run(s)')}, ${a.agentsOpen} agent(s) with recorded work spanning this moment, ${a.awaiting} call(s) with no result recorded yet.`}`);
    const i = o.steps.findIndex((e) => e.id === a.step);
    const from = Math.max(0, (i < 0 ? 0 : i) - 5);
    lines.push('', `The steps around it (${o.steps.length} in all):`);
    for (const e of o.steps.slice(from, from + 11)) lines.push(row(e, e.id === a.step));
  } else {
    lines.push('', `${o.steps.length} step(s):`);
    for (const e of o.steps) lines.push(row(e));
  }
  const firstPrompt = o.steps.find((e) => e.kind === 'prompt' && e.at);
  endLines(lines, o, cmd, o.at ? o.steps.find((e) => e.id === o.at.step)?.page ?? o.page : o.page, !o.at && firstPrompt ? `${cmd} replay ${o.session} --at ${firstPrompt.at}` : null);
  return `${lines.join('\n')}\n`;
}

/** Where a saved answer comes from, in one line: when it was saved, by which version, and whether
 *  its log is still on disk. */
function savedLine(saved, w) {
  const when = saved.on ? dayWords(saved.on) : 'an earlier run';
  const by = saved.by ? ` by honestweek ${saved.by}` : '';
  const log = saved.logOnDisk === false ? "from a log that's no longer on disk" : saved.logOnDisk === true ? `from a log that's still on disk, outside ${w.from} to ${w.to}` : 'from logs it kept no record of';
  return `Saved on ${when}${by}, ${log}. Each finding keeps the evidence word it had then. There's no priority: a saved session has no window to rank it in.`;
}
/** 2026-10-06 as "6 Oct 2026". */
function dayWords(day) {
  const [y, m, d] = day.split('-').map(Number);
  return `${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${y}`;
}

function problemsText(o, cmd) {
  const tz = o.window.timezone;
  const checked = o.coverage?.sessions;
  const s = o.session;
  const lines = s
    ? [s.saved ? `honestweek problems: session ${s.session}, ${said(s.title) ?? '(untitled)'}, from saved results.` : `honestweek problems: session ${s.session}, ${said(s.title) ?? '(untitled)'}, ${windowLine(o.window, o.demo)}.`, TEXT_NOTE, ...(s.saved ? ['', savedLine(s.saved, o.window)] : []), '', !s.checked ? `The checks don't read this session: it's in ${s.group === 'display' ? 'a display-only repository' : 'a folder outside your config'}, so there's nothing to show for it.` : s.findings.value ? `${s.findings.value} finding(s) in ${o.patterns.length} pattern(s), ${s.worthALook.value} worth a look${s.saved ? ', when it was saved' : ''}.` : s.saved ? 'The checks read this session and found nothing, as far as it had gone when it was saved.' : 'The checks read this session and found nothing.']
    : [`honestweek problems: ${o.patterns.length} pattern(s) found; ${Number.isFinite(checked?.value) ? `${checked.value} session(s) checked (${checked.evidence ?? 'derived'})` : 'sessions checked not counted'}; ${windowLine(o.window, o.demo)}.`, TEXT_NOTE];
  let first = null;
  let place = null;
  for (const p of o.patterns) {
    if (p.place !== place) {
      place = p.place;
      lines.push('', place === 'possible' ? 'Possible, so check these yourself: a rule\'s best guess or a missing record found their findings worth a look.' : 'Found in the log (each pattern says how many of its findings were worked out from the log, recorded or derived, and how many are possible):');
    }
    lines.push('', `${p.name} (${s?.saved ? 'no priority' : `${p.priority?.tier ?? 'no'} priority${s ? ' in the window' : ''}, ${p.priority?.impact ?? 'other'}`}): ${p.count} finding(s), ${p.countEvidence}; ${p.workedOut.count} worked out from the log, ${p.possible.count} possible. ${p.headline}`);
    for (const f of p.findings.slice(0, TEXT_FINDINGS)) {
      lines.push(`  ${f.key}  ${minute(f.at, tz)}  ${f.evidence}  ${f.session} ${said(f.title) ?? ''}${pageText(f.page)}`);
      // A finding's note is honestweek's own sentence around file names from the log: kept whole.
      const note = quotedLine(f.note, '    ', Infinity);
      if (note) lines.push(note);
      const quotedText = quotedLine(f.text, '    ');
      if (quotedText) lines.push(quotedText);
      first ??= f;
    }
    if (p.findings.length > TEXT_FINDINGS) lines.push(`  ${p.findings.length - TEXT_FINDINGS} more; --json lists them.`);
  }
  const n = o.notFound;
  if (s?.checked && !n) lines.push('', "Which patterns weren't looked for wasn't saved with this session.");
  else if (s?.checked) lines.push('', `Not looked for, in any session: ${n.unchecked.length} pattern(s) with no check yet, ${n.undetectable.length} that logs can't show.`);
  else if (!s) lines.push('', `Not found: ${n.clear.length} checked with nothing found, ${n.unchecked.length} with no check yet, ${n.undetectable.length} that logs can't show.`);
  // One session the checks read opens on its own Problems page, one they don't on its replay;
  // the whole window, on its first finding's step. A saved session the window doesn't hold has
  // neither here.
  if (!s?.saved) endLines(lines, o, cmd, s ? (s.findingsPage ?? s.page) : first?.page, first?.session ? `${cmd} replay ${first.session}${first.at ? ` --at ${first.at}` : ''}` : s ? `${cmd} replay ${s.session}` : null);
  return `${lines.join('\n')}\n`;
}

function goalsText(o, cmd) {
  const tz = o.window.timezone;
  const lines = [];
  if (o.goal) {
    const g = o.goal;
    lines.push(`honestweek goals: goal ${g.key}, ${said(g.title) ?? '(untitled)'}${g.state ? ` [${g.state}]` : ''}, ${windowLine(o.window, o.demo)}.`, TEXT_NOTE, '', `${g.members.length} member session(s):`);
    for (const m of g.members) {
      lines.push(`  ${m.session}  ${evidenceWord(m.evidence, m.ambiguous)}  ${said(m.title) ?? '(untitled)'}  first record ${minute(m.firstAt, tz)}${pageText(m.page)}`);
      for (const j of m.joins) lines.push(`    ${j.type}${j.count > 1 ? ` x${j.count}` : ''} (${evidenceWord(j.evidence, j.ambiguous)}${j.rule ? `, ${j.rule}` : ''})${j.event ? `  step ${j.event}` : ''}`);
    }
    lines.push('', `Not matched: ${g.unmatched.length}`);
    for (const u of g.unmatched) lines.push(`  ${u.kind}${said(u.ref) ? ` ${said(u.ref)}` : ''}: ${u.why} (${u.evidence})`);
    endLines(lines, o, cmd, g.page, g.members[0] ? `${cmd} replay ${g.members[0].session}` : null);
  } else {
    lines.push(`honestweek goals: ${o.goals.length} goal(s), ${windowLine(o.window, o.demo)}.`, TEXT_NOTE);
    for (const g of o.goals) {
      lines.push('', `${g.key}  ${said(g.title) ?? '(untitled)'}${g.state ? ` [${g.state}]` : ''}: ${g.members.length} member session(s) in this window${g.unmatchedCount ? `, ${g.unmatchedCount} reference(s) in the goal list not matched` : ''}${pageText(g.page)}`);
      for (const m of g.members) lines.push(`  ${m.session}  ${evidenceWord(m.evidence, m.ambiguous)}: ${m.joins.map((j) => `${j.type}${j.count > 1 ? ` x${j.count}` : ''} (${evidenceWord(j.evidence, j.ambiguous)}${j.rule ? `, ${j.rule}` : ''})`).join('; ')}${pageText(m.page)}`);
    }
    endLines(lines, o, cmd, null, o.goals[0] ? `${cmd} goals ${o.goals[0].key}` : null);
  }
  return `${lines.join('\n')}\n`;
}

// ---- running ------------------------------------------------------------------------------------

const defaultIo = () => ({ out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });

/** The week to read: the made-up demo week, or the person's own through their config. */
export function openWeek({ command, flags, values, cwd, env, now, io, words = [] }) {
  if (flags.has('--demo')) {
    const clash = DEMO_REFUSES.filter((f) => f in values);
    if (clash.length) throw fail(`--demo uses its own made-up logs, config, goal list and week, so it can't be combined with ${clash.join(', ')}.`);
    let d;
    try {
      d = buildDemoWeek();
    } catch (err) {
      throw fail(`the demo week couldn't be built (${String(err?.message ?? err).trim().split('\n').pop()}). It needs git on your PATH.`);
    }
    // The same week `view --demo` shows, with the made-up project's name as a private word.
    const redaction = d.config.redaction ?? {};
    return { config: { ...d.config, redaction: { ...redaction, terms: [...(redaction.terms ?? []), DEMO_TERM] } }, roots: d.roots, from: d.week.from, to: d.week.to, timezone: d.week.timezone, goalRecord: d.goalRecord, demo: true, cleanup: () => rmSync(d.root, { recursive: true, force: true }) };
  }
  const found = findConfig({ cwd, flag: values['--config'] });
  if (!found.exists) throw fail(`${missingConfig(found, currentCommand())} Or add --demo to try it on a made-up week.`);
  noteConfig(io.err, command, found, { cwd, writes: false });
  try {
    // brief, given no window, reads the pull request's own dates when git can tell them.
    let asked = values;
    let briefRepo = null;
    let briefLandedAt = null;
    if (command === 'brief' && !['--days', '--from', '--to'].some((k) => k in values)) {
      const w = prWindow({ configFile: found.path, query: words.join(' '), values, now: now() });
      if (w) asked = { ...values, '--from': w.from, '--to': w.to };
      // The repository those dates came from, so the brief reads the same one.
      if (w?.landedIn) briefRepo = w.landedIn;
      // A squash: git can't say when its work started, only when it landed.
      if (w?.startUnknown) briefLandedAt = w.landedAt;
    }
    // waiting looks at the last 7 days unless told otherwise, not the config's saved history.
    if (command === 'waiting' && !['--days', '--from', '--to'].some((k) => k in values)) asked = { ...asked, '--days': String(WAITING_DAYS) };
    const own = ownWeek({ values: asked, cwd, env, now });
    // As view loads it: when the window needs more memory than this process has left, only the
    // newest days that fit, and a note that says so.
    const fit = fitWindow({ from: own.from, to: own.to, files: logFiles(own.roots, own.timezone), room: memoryRoom() });
    return { ...own, from: fit.from, windowNote: fit.note ?? own.windowNote, demo: false, ...(briefRepo ? { landedIn: briefRepo } : {}), ...(briefLandedAt != null ? { briefLandedAt } : {}), cleanup: () => {} };
  } catch (err) {
    throw fail(String(err?.message ?? err).replace(/^view: /, ''));
  }
}

/** One data answer's body, or an error with the answer's own words. */
async function ask(data, path, params = {}) {
  // Never `private`: these commands answer only what the page's redacted view shows.
  const a = await data.route(path, new URLSearchParams(params));
  if (a.status !== 200) throw fail(a.body?.error === 'failed' ? `the logs couldn't be read: ${a.body?.status?.failed ?? 'unknown error'}` : a.body?.note ?? a.body?.error ?? `the answer was ${a.status}.`);
  return a.body;
}

async function answerFind(data, words, redact) {
  const text = words.join(' ').trim();
  if (!text) throw fail(`find needs something to look up: a pull request (pr:12 or #12), a commit, a file, a branch, or some words. Run ${currentCommand()} find --help for more.`);
  if (text.length > 500) throw fail('that search is longer than 500 characters.');
  let reference = null;
  let wordsAnswer = null;
  if (isReference(text)) {
    reference = lookupOut(await ask(data, '/api/lookup', { q: text }));
    // A file or a branch may also be words in a prompt or a branch name, as the page shows them.
    if (reference.kind !== 'pr' && reference.kind !== 'commit') wordsAnswer = wordsOut(await ask(data, '/api/words', { q: text }));
  } else {
    wordsAnswer = wordsOut(await ask(data, '/api/words', { q: text }));
  }
  let elsewhere = null;
  if (wordsAnswer) {
    await data.searchReady();
    elsewhere = elsewhereOut(await ask(data, '/api/search', { q: text }));
  }
  return { query: redact(text), reference, words: wordsAnswer, elsewhere };
}

async function answerReplay(data, words, values) {
  const session = words[0];
  if (!session || words.length > 1) throw fail(`replay needs one session id, such as one find printed. Run ${currentCommand()} replay --help for more.`);
  let atT = null;
  if (values['--at'] !== undefined) {
    atT = Date.parse(values['--at']);
    if (!Number.isFinite(atT)) throw fail(`--at must be a time such as 2026-10-05T14:30:00Z (got ${JSON.stringify(values['--at'])}).`);
  }
  // The page's id, the log's own, or the start of either; anything else gets the page's answer.
  const key = sessionOf(data, session)?.key ?? session;
  const r = await ask(data, '/api/replay', atT === null ? { session: key } : { session: key, at: String(atT) });
  if (!r.thread) throw fail(r.empty ?? 'no session with that id in this window.');
  const steps = r.events.map((e) => stepOut(e, r.thread.id));
  let at = null;
  if (atT !== null) {
    // The state at exactly this moment, from the thread's timeline (not the page's sampled frames).
    const frame = r.atFrame ?? null;
    const before = [...r.events].reverse().find((e) => Number.isFinite(e.t) && e.t <= atT) ?? null;
    const count = (name) => ({ value: frame ? frame[name] ?? 0 : 0, evidence: frame?.evidence?.[name] ?? COUNT_LEVEL[name] ?? 'recorded' });
    at = {
      time: new Date(atT).toISOString(),
      before: !before,
      step: before?.id ?? null,
      counts: Object.fromEntries(['prompts', 'actions', 'edits', 'testRuns', 'testsPassed', 'testsFailed', 'delegations', 'interrupts', 'prsLanded', 'commits'].map((n) => [n, count(n)])),
      agentsOpen: frame ? frame.agentsOpen?.length ?? 0 : 0,
      awaiting: frame ? frame.awaiting?.length ?? 0 : 0,
      queued: frame ? frame.queued?.length ?? 0 : 0,
    };
  }
  return {
    session: r.focus ?? session,
    page: replayPage({ session: r.focus ?? session, thread: r.thread.id }),
    thread: { id: r.thread.id, title: quote(r.thread.title), firstAt: r.thread.firstAt ?? null, lastAt: r.thread.lastAt ?? null },
    sessions: (r.sessions ?? []).map((s) => ({ key: s.key, tool: s.tool ?? null, repo: s.repo ?? null, group: s.group ?? null, title: quote(s.title), firstAt: s.firstAt ?? null, lastAt: s.lastAt ?? null, endState: s.endState ?? null })),
    steps,
    at,
    rules: r.rules ?? {},
  };
}

/**
 * The window's session `text` names: { key, group, checked }, or null when none does. A start
 * that several sessions' ids share is refused, naming them.
 */
export function sessionOf(data, text) {
  const m = data.sessionMatch(text);
  if (m?.matches) throw fail(`that's the start of ${m.matches.length} sessions' ids in this window: ${m.matches.slice(0, 5).join(', ')}${m.matches.length > 5 ? ', and more' : ''}. Give more of it.`);
  return m?.key ? m : null;
}

/** A pattern's counts over only the findings it lists, by the rules the page counts a window with. */
function countedOver(x) {
  const f = x.findings ?? [];
  const split = (keep) => ({ count: f.filter(keep).length, look: f.filter((y) => keep(y) && y.severity === 'look').length });
  return { ...x, count: f.length, countEvidence: f.length ? weakest(f.map((y) => y.verdictEvidence)) : null, sure: split(isSure), possible: split((y) => !isSure(y)), findingsListed: f.length };
}

/** The saved-results folder a week reads (lib/saved/), or null when saving is off or there's no
 *  config folder (the demo). */
export function savedDirOfWeek(week) {
  if (!savedOptions(week?.config)) return null;
  if (typeof week.savedDir === 'string') return week.savedDir;
  return typeof week.configPath === 'string' ? savedDirOf(dirname(week.configPath)) : null;
}

function savedInfo(a, timezone) {
  const t = Date.parse(a.savedAt ?? '');
  return { on: Number.isFinite(t) ? localDay(t, timezone) : null, at: a.savedAt ?? null, by: a.version ?? null, logOnDisk: a.logOnDisk };
}

function savedFindingOut(f, s) {
  return { ...findingOut({ ...f, thread: null }, { [s.key]: { title: s.title } }), page: null, zoomPage: null };
}

/**
 * One saved session's findings (lib/saved/checks.mjs), for a session the window doesn't hold: the
 * same shape as a live one-session answer, with `saved` saying when and by which version they
 * were saved and whether the log is still on disk. A saved answer has no priority, since there's
 * no window to rank it in, and no page link, since the page reads only its own dates.
 */
function savedProblems(week, dir, hit) {
  const a = savedSessionAnswer({ dir, config: week.config, roots: week.roots, key: hit.key, day: hit.day });
  if (!a) return null;
  const s = a.session;
  const catalog = loadCatalog().patterns;
  const rank = new Map(catalog.map((x, i) => [x.id, i]));
  const byPattern = new Map();
  for (const f of a.findings) {
    if (!rank.has(f.pattern)) continue;
    if (!byPattern.has(f.pattern)) byPattern.set(f.pattern, []);
    byPattern.get(f.pattern).push(f);
  }
  // Counted over the findings it lists: one from a pattern this version doesn't have isn't.
  const kept = [...byPattern.values()].flat();
  const worked = (x) => x.sure.look > 0 || x.possible.look === 0;
  const look = (list) => list.filter((f) => f.severity === 'look').length;
  const patterns = [...byPattern].map(([id, list]) => {
    const c = catalog[rank.get(id)];
    const sure = list.filter(isSure);
    const maybe = list.filter((f) => !isSure(f));
    // Worth a look first, then routine notes; newest first within each, as the page lists them.
    const ordered = [...list].sort((x, y) => (x.severity === y.severity ? 0 : x.severity === 'look' ? -1 : 1) || String(y.at ?? '').localeCompare(String(x.at ?? '')));
    return { id, name: c.name, headline: c.headline, group: c.group, claim: CLAIM_PATTERNS.includes(id), count: list.length, countEvidence: weakest(list.map((f) => f.verdictEvidence)), sure: { count: sure.length, look: look(sure) }, possible: { count: maybe.length, look: look(maybe) }, findings: ordered };
  });
  // Claims not backed first, then the most findings worth a look, then the catalog's order.
  const order = (list) => [...list].sort((x, y) => (y.claim === true) - (x.claim === true) || (y.sure.look + y.possible.look) - (x.sure.look + x.possible.look) || rank.get(x.id) - rank.get(y.id));
  const listed = [...order(patterns.filter(worked)).map((x) => [x, 'found']), ...order(patterns.filter((x) => !worked(x))).map((x) => [x, 'possible'])];
  // Which patterns weren't looked for, as the run that checked this session had them; null when
  // that wasn't saved, rather than another run's.
  const status = Array.isArray(a.status) ? new Map(a.status.map((x) => [x?.id, x?.status])) : null;
  const ids = (want) => catalog.filter((x) => status.get(x.id) === want).map((x) => x.id);
  return {
    session: {
      session: s.key,
      title: quote(s.title),
      group: s.group ?? null,
      checked: s.checked === true,
      findings: s.checked ? { value: kept.length, evidence: 'derived' } : null,
      worthALook: s.checked ? { value: look(kept), evidence: 'derived' } : null,
      page: null,
      findingsPage: null,
      saved: savedInfo(a, week.timezone),
    },
    coverage: null,
    statusCounts: null,
    patterns: listed.map(([x, place]) => ({
      id: x.id,
      name: x.name,
      headline: x.headline,
      group: x.group,
      place,
      priority: null,
      count: x.count,
      countEvidence: x.countEvidence,
      workedOut: { count: x.sure.count, worthALook: x.sure.look },
      possible: { count: x.possible.count, worthALook: x.possible.look },
      findingsListed: x.findings.length,
      findings: x.findings.map((f) => savedFindingOut(f, s)),
    })),
    notFound: status ? { unchecked: ids('unchecked'), undetectable: ids('undetectable') } : null,
    rules: Object.fromEntries((a.rules ?? []).filter((r) => typeof r?.id === 'string').map((r) => [r.id, r.text])),
  };
}

export async function answerProblems(data, values, window) {
  if (values['--pattern'] !== undefined || values['--finding'] !== undefined) return answerPattern(data, values, window);
  let only = null;
  if (values['--session'] !== undefined) {
    only = sessionOf(data, values['--session']);
    // A build that isn't ready matches nothing: the route says why, rather than "no session".
    if (!only && data.status().state !== 'ready') await ask(data, '/api/problems');
    // Not in the window: with saved results on, a session an earlier run of view saved.
    const dir = only ? null : savedDirOfWeek(window);
    if (dir) {
      const hit = findSaved(dir, values['--session']);
      if (hit.matches) throw fail(`that's the start of ${hit.matches.length} saved sessions' ids: ${hit.matches.slice(0, 5).join(', ')}${hit.matches.length > 5 ? ', and more' : ''}. Give more of it.`);
      const saved = hit.key ? savedProblems(window, dir, hit) : null;
      if (saved) return saved;
    }
    if (!only && String(values['--session']).trim().length < SESSION_PREFIX_MIN) throw fail(`give at least ${SESSION_PREFIX_MIN} characters of a session's id.`);
    if (!only) throw fail(`no session between ${window.from} and ${window.to} has that id${dir ? ', and no saved result does' : ''}. If it's outside these dates, try --days, or --from with --to.`);
  }
  const p = await ask(data, '/api/problems', only ? { session: only.key } : {});
  // For one session, each pattern lists and counts only that session's findings.
  const found = (p.patterns ?? []).filter((x) => x.status === 'found').map((x) => (only ? countedOver(x) : x)).filter((x) => !only || x.count > 0);
  const ids = (status) => (p.patterns ?? []).filter((x) => x.status === status).map((x) => x.id);
  // As the page lists them, with no "My priority" (that lives in a browser): "found" (the page's
  // Found in the log, which can hold a pattern with no finding worked out from the log when none
  // of its possible ones is worth a look, so each says its split) first, then Possible (only a
  // rule's guess or a missing record found its findings worth a look), each in the
  // page's order, claims not backed first, then by tier, then the stated rule.
  const order = (list) => globalThis.HWPrefs.order({ tierOf: () => null }, list);
  const worked = (x) => (x.sure?.look ?? 0) > 0 || (x.possible?.look ?? 0) === 0;
  const listed = [...order(found.filter(worked)).map((x) => [x, 'found']), ...order(found.filter((x) => !worked(x))).map((x) => [x, 'possible'])];
  const focus = p.focus ?? {};
  return {
    // One session: whether the checks read it, and its own counts. The window's statuses would
    // read as this session's, so they're left out.
    ...(only
      ? {
          session: {
            session: only.key,
            title: quote(focus.title),
            group: only.group,
            checked: only.checked,
            // A session the checks don't read has no count, never a zero.
            findings: only.checked ? { value: focus.findings ?? 0, evidence: 'derived' } : null,
            worthALook: only.checked ? { value: focus.look ?? 0, evidence: 'derived' } : null,
            page: replayPage({ session: only.key, thread: focus.thread }),
            findingsPage: only.checked ? problemsPage(only.key) : null,
          },
        }
      : {}),
    coverage: p.coverage ?? null,
    statusCounts: only ? null : p.statusCounts ?? null,
    patterns: listed.map(([x, place]) => ({
      id: x.id,
      name: x.name,
      headline: x.headline,
      group: x.group,
      place,
      // For one session, the tier and its reason are still the window's, and say so.
      priority: x.priority ? { tier: x.priority.tier, impact: x.priority.impact, reason: x.priority.reason, ...(only ? { of: 'window' } : {}) } : null,
      count: x.count,
      countEvidence: x.countEvidence ?? null,
      workedOut: { count: x.sure?.count ?? 0, worthALook: x.sure?.look ?? 0 },
      possible: { count: x.possible?.count ?? 0, worthALook: x.possible?.look ?? 0 },
      findingsListed: x.findingsListed ?? (x.findings ?? []).length,
      // Each finding's replay zoomed to its steps, as --pattern gives it (issue 240): added after
      // the fields every answer had, so those stay as they were.
      findings: (x.findings ?? []).map((f) => ({ ...findingOut(f, p.sessions), zoomPage: zoomPage(f) })),
    })),
    // For one session, only what no session is checked for: "clear" is the window's.
    notFound: only ? { unchecked: ids('unchecked'), undetectable: ids('undetectable') } : { clear: ids('clear'), unchecked: ids('unchecked'), undetectable: ids('undetectable') },
    rules: Object.fromEntries((p.rules ?? []).map((r) => [r.id, r.text])),
  };
}

// ---- one pattern or one finding: its cause, fix, certainty and timeline -------------------------

/** What every --pattern answer says about the catalog's text. */
const GENERAL = "General means honestweek's own description of this pattern, shipped with it and the same on every machine, not read from your logs.";
export const GENERAL_NOTE = `${GENERAL} Everything else comes from your logs in this window.`;
/** What every --pattern answer says about how sure a check is (issue 148). */
export const PRECISION_NOTE = "How often this check is right on real weeks hasn't been measured yet, so there's no confidence number. Any finding can be wrong, one worked out from the log included: see what can set the check off wrongly. Each finding's evidence word says only how the facts behind its verdict are known; a possible one is a rule's best guess or rests on a missing record.";
/** What a cause says it isn't. */
export const NO_MOTIVE_NOTE = "The log shows what happened, not why: honestweek doesn't guess at a reason the log doesn't record.";

/** The catalog pattern `text` names: its id, its name or headline, or a piece only one has. */
export function patternOf(text) {
  const want = String(text ?? '').trim().toLowerCase();
  if (!want) throw fail('--pattern needs a pattern id or name.');
  const all = loadCatalog().patterns;
  const exact = all.find((p) => p.id === want) ?? all.find((p) => p.name.toLowerCase() === want || p.headline.toLowerCase() === want);
  if (exact) return exact.id;
  const hits = all.filter((p) => [p.id, p.name, p.headline].some((x) => x.toLowerCase().includes(want)));
  if (hits.length === 1) return hits[0].id;
  if (hits.length) throw fail(`${hits.length} patterns match that: ${hits.slice(0, 6).map((p) => `${p.id} (${p.name})`).join(', ')}${hits.length > 6 ? ', and more' : ''}. Give its id.`);
  throw fail(`no pattern's id or name has that in it. Run ${currentCommand()} problems to list the ones found, or give an id from the catalog, such as ${all[0].id}.`);
}

/** Each day from `from` to `to`, inclusive. */
function daysOf(from, to) {
  const out = [];
  for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); Number.isFinite(t) && t <= end && out.length <= 3660; t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

/** Rule ids a finding names, in its rule line or in brackets in its basis. */
const RULE_ID = /[a-z]+\.[a-z0-9.-]*[a-z0-9]/g;

/** Like --session, never substitute an older result for a session in this window. */
function savedFinding(data, week, dir, key) {
  const hit = findSavedFinding(dir, key);
  if (hit.ambiguous) throw fail(`More than one saved finding has that key. Run ${currentCommand()} problems --session <session> to see that session's findings.`);
  if (!hit.key || sessionOf(data, hit.key)) return null;
  const a = savedSessionAnswer({ dir, config: week.config, roots: week.roots, ...hit });
  if (a?.session.checked !== true || a.session.group !== 'configured') return null;
  // The day could have been replaced between lookup and read.
  const [f, other] = a.findings.filter((x) => x.key === key);
  if (!f || other || !loadCatalog().patterns.some((p) => p.id === f.pattern)) return null;
  if (f.basis != null && (!Array.isArray(f.basis) || f.basis.some((b) => typeof b?.part !== 'string'))) return null;
  return { session: a.session, finding: f, rules: a.rules, info: savedInfo(a, week.timezone) };
}

async function answerPattern(data, values, week) {
  if (values['--session'] !== undefined) throw fail(`--session can't be combined with --${values['--pattern'] !== undefined ? 'pattern' : 'finding'}. Give one.`);
  if (values['--pattern'] !== undefined && values['--finding'] !== undefined) throw fail("--pattern and --finding can't be combined: a finding names its own pattern. Give one.");
  let id;
  let key = null;
  let saved = null;
  if (values['--finding'] !== undefined) {
    key = String(values['--finding']).trim();
    if (!/^pf-[a-p]{12}$/.test(key)) throw fail("a finding's key looks like pf- and 12 letters, as problems prints it.");
    const hit = await data.route('/api/problems', new URLSearchParams({ finding: key }));
    if (hit.status === 404) {
      const dir = savedDirOfWeek(week);
      saved = dir && savedFinding(data, week, dir, key);
      if (!saved) {
        const why = dir ? "I couldn't match it to a saved session outside these dates either. Run" : "A key from a saved session outside these dates can't be answered here: run";
        throw fail(`${hit.body?.error ?? 'no finding in this window has that key.'} ${why} ${currentCommand()} problems --session <session> to see that session's saved findings.`);
      }
      id = saved.finding.pattern;
    } else id = hit.status === 200 ? hit.body.pattern.id : (await ask(data, '/api/problems', { finding: key })).pattern.id;
  } else id = patternOf(values['--pattern']);
  const a = await ask(data, '/api/problems', { pattern: id });
  // Keep the redacted catalog guidance, but count only the saved finding. The current window's
  // priority, fix tests, replay steps and rule texts don't describe it.
  const p = saved ? countedOver({ ...a.pattern, findings: [saved.finding], status: 'found', notRun: null, priority: null, fixTests: [] }) : a.pattern;
  const tz = a.window?.timezone ?? 'UTC';
  // A pattern no check looks for has no count, not a zero: nothing was looked at.
  const looked = p.status === 'found' || p.status === 'clear';
  const stepOf = (f, sid) => {
    const e = a.steps?.[sid];
    return e ? { id: sid, at: e.at ?? null, session: e.session ?? null, kind: e.kind ?? null, evidence: e.evidence ?? null, text: quote(e.text), page: replayPage({ session: e.session, thread: (f.zoom?.lanes ?? []).find((l) => l.events.includes(sid))?.thread ?? f.thread, event: sid }) } : null;
  };
  const all = (p.findings ?? []).map((f) => saved ? {
    ...savedFindingOut(f, saved.session),
    lastAt: f.lastAt ?? null,
    recordedSteps: [],
    stepsRecorded: null,
  } : {
    ...findingOut(f, a.sessions),
    lastAt: f.lastAt ?? null,
    recordedSteps: (f.zoom?.events ?? []).map((sid) => stepOf(f, sid)).filter(Boolean),
    stepsRecorded: f.zoom ? { shown: f.zoom.events.length, matched: f.zoom.total ?? null, near: f.zoom.near === true, unread: f.zoom.unread ?? 0 } : null,
    zoomPage: zoomPage(f),
  });
  const findings = key ? all.filter((f) => f.key === key) : all;
  const byDay = new Map(saved ? [] : daysOf(a.window?.from, a.window?.to).map((d) => [d, { day: d, findings: 0, worthALook: 0 }]));
  for (const f of findings) {
    const t = Date.parse(f.at ?? '');
    if (!Number.isFinite(t)) continue;
    const d = localDay(t, tz);
    if (!byDay.has(d)) byDay.set(d, { day: d, findings: 0, worthALook: 0 });
    byDay.get(d).findings += 1;
    if (f.severity === 'look') byDay.get(d).worthALook += 1;
  }
  const named = new Set(findings.flatMap((f) => [String(f.rule ?? ''), ...f.basis.map((b) => String(b.how ?? ''))]).flatMap((s) => s.match(RULE_ID) ?? []));
  const rules = Object.fromEntries((saved?.rules ?? a.rules ?? []).filter((r) => named.has(r?.id)).map((r) => [r.id, r.text]));
  const evidenceCounts = {};
  for (const f of findings) evidenceCounts[f.evidence ?? 'unknown'] = (evidenceCounts[f.evidence ?? 'unknown'] ?? 0) + 1;
  return {
    general: saved ? `${GENERAL} This finding comes from saved results.` : GENERAL_NOTE,
    ...(saved ? { saved: saved.info } : {}),
    pattern: {
      id: p.id,
      name: p.name,
      headline: p.headline,
      group: p.group,
      status: p.status,
      notRun: p.notRun ?? null,
      priority: p.priority ? { tier: p.priority.tier, impact: p.priority.impact, reason: p.priority.reason } : null,
      count: looked ? p.count ?? 0 : null,
      countEvidence: p.countEvidence ?? null,
      workedOut: looked ? { count: p.sure?.count ?? 0, worthALook: p.sure?.look ?? 0 } : null,
      possible: looked ? { count: p.possible?.count ?? 0, worthALook: p.possible?.look ?? 0 } : null,
    },
    finding: key,
    cause: {
      general: { looksLike: p.looksLike ?? null, whyItMatters: p.whyItMatters ?? null },
      fromLog: saved ? "The finding's note, step description and basis for its verdict, where saved." : "Each finding's note, the steps its check recorded with how each is known, and the basis of its verdict.",
      note: NO_MOTIVE_NOTE,
    },
    fix: {
      general: true,
      mitigation: (p.mitigation ?? []).map((m) => ({ kind: m.kind ?? null, action: m.action ?? null })),
      draft: p.draft ? { kind: p.draft.kind ?? null, title: p.draft.title ?? null, where: p.draft.where ?? null, text: p.draft.text ?? null, codex: p.draft.codex ? { where: p.draft.codex.where ?? null, text: p.draft.codex.text ?? null } : null } : null,
      test: p.testPrompt ? { prompt: p.testPrompt, setup: p.testSetup ?? null, cost: p.testCost ?? null, costWhy: p.testCostWhy ?? null, expect: p.testExpect ?? null, tag: p.testTag ?? null } : null,
      // Tests of this fix seen in the window's sessions: ids, times and fixed words only.
      fixTests: (p.fixTests ?? []).map((t) => ({ ...t, page: replayPage({ session: t.session, thread: t.thread, event: t.event }) })),
    },
    certainty: {
      strength: p.strength ?? null,
      strengthReason: p.strengthReason ?? null,
      detection: p.detection ? { level: p.detection.level ?? null, summary: p.detection.summary ?? null, signals: p.detection.signals ?? [], falsePositives: p.detection.falsePositives ?? [] } : null,
      sources: (p.sources ?? []).map((s) => ({ title: s.title, url: Array.isArray(s.link) ? s.link.join('') : null, date: s.date ?? null, kind: s.kind ?? null, says: s.says ?? null })),
      precision: { measured: false, note: PRECISION_NOTE },
      findings: evidenceCounts,
    },
    timeline: { first: findings[0]?.at ?? null, last: findings.at(-1)?.at ?? null, byDay: looked ? [...byDay.values()].sort((x, y) => x.day.localeCompare(y.day)) : null },
    findings,
    rules,
  };
}

const STATUS_WORDS = { clear: 'checked, with nothing found in this window', unchecked: "not looked for: there's no check for it yet", undetectable: "not looked for: logs can't show it" };
const EXPECT_WORDS = { works: 'Works when', fails: 'Fails when', look: 'Where to look' };

function patternText(o, cmd) {
  const tz = o.window.timezone;
  const p = o.pattern;
  const one = o.finding ? o.findings[0] : null;
  const source = o.saved ? 'from saved results' : windowLine(o.window, o.demo);
  const subject = one ? `finding ${one.key}, of the pattern` : 'the pattern';
  const lines = [`honestweek problems: ${subject} ${p.name} (${p.id}), ${source}.`, TEXT_NOTE, o.general, ''];
  if (o.saved) lines.push(savedLine(o.saved, o.window), p.headline);
  else if (p.status === 'found') lines.push(`${p.headline}. ${p.count} finding(s) in this window, ${p.countEvidence ?? 'inferred'}; ${p.workedOut.count} worked out from the log, ${p.possible.count} possible; ${p.workedOut.worthALook + p.possible.worthALook} worth a look. ${p.priority ? `${p.priority.tier} priority, from the findings worth a look, ${p.priority.impact}: ${p.priority.reason}` : 'No priority.'}`);
  else lines.push(`${p.headline}. This pattern is ${STATUS_WORDS[p.status] ?? p.status}${p.notRun ? ` (${p.notRun})` : ''}.`);

  const shown = one ? [one] : o.findings.filter((f) => f.severity === 'look').slice(-TEXT_FINDINGS).reverse();
  const finding = (f) => {
    lines.push(`  ${f.key}  ${minute(f.at, tz)}  ${f.evidence}  ${f.session} ${said(f.title) ?? ''}${pageText(f.zoomPage ?? f.page)}`);
    const note = quotedLine(f.note, '    ', Infinity);
    if (note) lines.push(note);
    if (f.recordedSteps.length) {
      const r = f.stepsRecorded;
      lines.push(`    Steps its check recorded${r?.matched != null && r.matched > r.shown ? ` (${r.shown} of ${r.matched})` : r?.near ? ' (the nearest step)' : ''}:`);
      const max = one ? Infinity : 8;
      for (const e of f.recordedSteps.slice(0, max)) {
        lines.push(`      ${clock(e.at, tz)}  ${e.id}  ${[e.kind, e.evidence].filter(Boolean).join(', ')}`);
        const text = quotedLine(e.text, '        ');
        if (text) lines.push(text);
      }
      if (f.recordedSteps.length > max) lines.push(`      ${f.recordedSteps.length - max} more; --finding ${f.key} lists them.`);
    } else {
      const text = quotedLine(f.text, '    ');
      if (text) lines.push(text);
    }
    lines.push(`    How it's known: the verdict is ${f.evidence ?? 'unknown'}${f.basis.length ? `; ${f.basis.map((b) => `${b.part.toLowerCase()}: ${b.evidence} (${b.how})`).join('; ')}` : f.rule ? `, by ${f.rule}` : ''}.`);
  };

  lines.push('', 'Cause', `  General, what it looks like: ${o.cause.general.looksLike ?? 'not described'}`, `  General, why it matters: ${o.cause.general.whyItMatters ?? 'not described'}`);
  if (shown.length) {
    lines.push(one ? '  What the log shows:' : `  What the log shows, in the ${shown.length} newest finding(s) worth a look${o.findings.length > shown.length ? `, of ${o.findings.length} in all (--finding <key> shows any other)` : ''}:`);
    shown.forEach(finding);
  } else lines.push(`  What the log shows: ${o.findings.length ? `no finding worth a look; the ${o.findings.length} routine one(s) are in the timeline below.` : o.timeline.byDay ? 'nothing in this window.' : 'nothing, since no check looks for it.'}`);
  lines.push(`  ${o.cause.note}`);

  const fx = o.fix;
  lines.push('', "Fix (general, from honestweek's catalog; nothing is applied for you)");
  for (const m of fx.mitigation) lines.push(`  - ${m.kind}: ${m.action}`);
  if (fx.draft) {
    lines.push(`  Ready-made fix (${fx.draft.kind}): ${fx.draft.title}. Where: ${fx.draft.where}.`);
    for (const l of String(fx.draft.text ?? '').split('\n')) lines.push(`    ${l}`.trimEnd());
    if (fx.draft.codex?.where) lines.push(`  ${fx.draft.codex.where}${fx.draft.codex.text ? ' --json has the Codex version.' : ''}`);
  }
  if (fx.test) {
    lines.push(`  Test it${fx.test.cost ? ` (${fx.test.cost} cost)` : ''}: ${fx.test.prompt}`);
    // The temporary change the test needs first, and how to put it back, as the Problems page says it.
    if (fx.test.setup?.do) lines.push(`    First: ${fx.test.setup.do}`, ...(fx.test.setup.undo ? [`    After: ${fx.test.setup.undo}`] : []));
    for (const k of Object.keys(EXPECT_WORDS)) if (fx.test.expect?.[k]) lines.push(`    ${EXPECT_WORDS[k]}: ${fx.test.expect[k]}`);
    if (!o.saved) lines.push(`  Tests of this fix in the window: ${fx.fixTests.length || 'none seen'}.`);
    for (const t of fx.fixTests) lines.push(`    ${minute(t.at, tz)}  ${t.session}  fix fired: ${t.fired?.state ?? 'unknown'}, problem: ${t.problem?.state ?? 'unknown'}${pageText(t.page)}`);
  }

  const c = o.certainty;
  lines.push('', 'How sure', `  General, how established the pattern is: ${c.strength ?? 'not stated'}. ${c.strengthReason ?? ''}`.trimEnd());
  if (c.detection) {
    // A pattern no check looks for isn't detected at all: its catalog text says how a check would,
    // or, when logs can't show it, what a later check could use instead.
    const how = { unchecked: 'how a check would detect it', undetectable: "why logs can't show it, and what a later check could use" }[p.status] ?? "how it's detected";
    lines.push(`  General, ${how} (${c.detection.level}): ${c.detection.summary}`);
    for (const s of c.detection.signals) lines.push(`    - ${s.signal} (${s.level})`);
    if (c.detection.falsePositives.length) lines.push('  General, what can set it off wrongly:', ...c.detection.falsePositives.map((x) => `    - ${x}`));
  }
  const counts = Object.entries(c.findings).map(([k, n]) => `${n} ${k}`).join(', ');
  lines.push(`  ${one ? 'This finding' : "This window's findings"}: ${counts || (o.timeline.byDay ? 'none' : 'none, since no check looks for it')}.${shown.length ? ` ${one ? 'It says' : 'Each one under Cause says'} how its parts are known.` : ''}`);
  lines.push(`  ${c.precision.note}`);
  if (c.sources.length) lines.push('  Sources:', ...c.sources.map((s) => `    - ${s.title} (${[s.kind, s.date].filter(Boolean).join(', ')}) ${s.url ?? ''}`.trimEnd()));

  lines.push('', `Timeline (${tz})`);
  if (!o.timeline.byDay) lines.push("  No check looks for this pattern, so there's no count to show.");
  else if (!one) lines.push(`  Per day: ${o.timeline.byDay.map((d) => `${d.day.slice(5)} ${d.findings}${d.worthALook !== d.findings ? ` (${d.worthALook} worth a look)` : ''}`).join(', ')}`);
  if (o.timeline.byDay && !o.findings.length) lines.push('  No finding in this window.');
  for (const f of o.findings) lines.push(`  ${minute(f.at, tz)}${f.lastAt && f.lastAt !== f.at ? ` to ${minute(f.lastAt, tz).slice(11)}` : ''}  ${f.key}  ${f.severity === 'look' ? 'worth a look' : 'routine'}, ${f.evidence}  ${f.session} ${said(f.title) ?? ''}${pageText(f.zoomPage ?? f.page)}`);
  const first = one ?? shown[0] ?? o.findings[0];
  if (!o.saved) endLines(lines, o, cmd, first ? first.zoomPage ?? first.page : null, first?.session ? `${cmd} replay ${first.session}${first.at ? ` --at ${first.at}` : ''}` : null);
  return `${lines.join('\n')}\n`;
}

async function answerBrief(data, words, values, flags, landedIn = null) {
  const text = words.join(' ').trim();
  if (!text) throw fail(`brief needs a pull request: #12, your-repo#12, its address, or branch:<name>. Run ${currentCommand()} brief --help for more.`);
  if (words.length > 1 || text.length > 300) throw fail('brief takes one pull request.');
  const params = { q: text };
  for (const [flag, key] of [['--head', 'head'], ['--base', 'base'], ['--issue', 'issue'], ['--repo', 'repo']]) if (values[flag] !== undefined) params[key] = values[flag];
  if (landedIn && values['--repo'] === undefined) params.landedIn = landedIn;
  if (flags.has('--evidence-only')) params.evidenceOnly = '1';
  const { view: _view, ...answer } = await ask(data, '/api/brief', params);
  return answer;
}

async function answerGoals(data, words, goalKeyOf) {
  const home = await ask(data, '/api/home');
  if (!home.goalList?.given) throw fail(home.goalList?.note ?? 'no goal list was given. Name one with --goals <file>, or set "goalsFile" in your config.');
  const one = async (key) => {
    const g = await ask(data, '/api/goal', { key });
    const sessions = new Map((g.sessions ?? []).map((s) => [s.key, s]));
    return {
      key: g.key,
      title: quote(g.title),
      state: g.state ?? null,
      page: goalPage(g.key),
      members: (g.members ?? []).map((m) => ({ session: m.session, page: replayPage({ session: m.session, thread: m.thread ?? sessions.get(m.session)?.thread }), title: quote(sessions.get(m.session)?.title), firstAt: sessions.get(m.session)?.firstAt ?? m.firstAt ?? null, evidence: m.evidence ?? null, ambiguous: ambiguityOf(m.ambiguous), assigned: m.assigned === true, joins: (m.joins ?? []).map((j) => ({ type: j.type, evidence: j.evidence ?? null, rule: j.rule ?? null, ambiguous: ambiguityOf(j.ambiguous), count: j.count ?? 1, event: j.event ?? null })) })),
      unmatched: (g.unmatched ?? []).map((u) => ({ kind: u.kind ?? null, ref: quote(u.ref), where: quote(u.where), why: u.why ?? null, evidence: u.evidence ?? 'missing' })),
    };
  };
  if (words.length) {
    const want = words.join(' ').trim();
    const keys = (home.goals ?? []).map((g) => g.key);
    const key = keys.includes(want) ? want : keys.includes(goalKeyOf(want)) ? goalKeyOf(want) : null;
    if (!key) throw fail(`no goal in your goal list has that key or id. Run ${currentCommand()} goals to list them.`);
    return { goal: await one(key) };
  }
  const goals = [];
  for (const g of home.goals ?? []) {
    const full = await one(g.key);
    goals.push({ ...full, evidence: g.evidence ?? null, unmatchedCount: g.unmatched?.value ?? full.unmatched.length });
  }
  return { goals };
}

/**
 * runAsk({ command, argv, cwd, env, io, now }) -> exit code: 0 answered (nothing found is an
 * answer), 1 for a bad option, no config, or a question it can't answer.
 */
export async function runAsk({ command, argv = [], cwd = process.cwd(), env = process.env, io = defaultIo(), now = () => Date.now(), week: given = null } = {}) {
  if (!COMMANDS.includes(command)) throw new Error(`unknown command ${command}`);
  const cmd = currentCommand();
  let parsed;
  try {
    parsed = parseAskArgs(command, argv);
  } catch (err) {
    if (!(err instanceof AskError)) throw err;
    io.err(`honestweek ${command}: ${err.message}\n`);
    return 1;
  }
  const { flags, values, words } = parsed;
  if (flags.has('--help') || flags.has('-h')) {
    io.out(askHelp(command, cmd));
    return 0;
  }
  if ((command === 'problems' || command === 'waiting') && words.length) {
    io.err(`honestweek ${command}: it takes no words (got ${JSON.stringify(words.join(' '))}). Run ${cmd} ${command} --help for the options.\n`);
    return 1;
  }
  if (flags.has('--walkthrough') && (!flags.has('--demo') || words.length)) {
    io.err('Use find --demo --walkthrough without a search term.\n');
    return 1;
  }
  if (flags.has('--auto-review') && (!flags.has('--review') || !values['--review-out'])) {
    io.err(flags.has('--review') ? '--auto-review requires --review-out <new folder>.\n' : '--auto-review requires --review.\n');
    return 1;
  }
  if (values['--advice'] && !flags.has('--auto-review')) {
    io.err('Use --advice with --auto-review.\n');
    return 1;
  }
  if (flags.has('--auto-review') && values['--judgments'] && !values['--since']) {
    io.err('Use --since with the original automatic review when importing judgments.\n');
    return 1;
  }
  if (flags.has('--attention') && (!flags.has('--review') || !values['--review-out'])) {
    io.err('Use --attention with --review and --review-out <new folder>.\n');
    return 1;
  }
  if (command === 'find' && flags.has('--demo') && !words.length) flags.add('--walkthrough');
  if (flags.has('--walkthrough')) words.push('pr:12');
  let week = null;
  let data = null;
  try {
    // `given` is a week a test built once, to ask it several questions; it's kept, not cleaned up.
    // brief reads the pull request's own dates unless a window is given (lib/ask-brief.mjs).
    const briefDates = command === 'brief' && !given && !flags.has('--demo') && !['--days', '--from', '--to'].some((k) => k in values);
    week = given ? { ...given, cleanup: () => {} } : openWeek({ command, flags, values, cwd, env, now, io, words });
    const load = async (w) => {
      // With each day's history saved, a session whose log is gone, or unchanged since it was saved,
      // comes back from it as on the page. These commands read it and never write it.
      const savedDir = savedOptions(w.config)?.history ? savedDirOfWeek(w) : null;
      const savedLoad = savedDir ? (x) => {
        const out = loadSaved({ dir: savedDir, ...x, roots: w.roots, config: w.config, others: savedOptions(w.config).others, now: now() });
        return out.sessions.length ? out : null;
      } : null;
      const d = createViewData({ config: w.config, roots: w.roots, from: w.from, to: w.to, timezone: w.timezone, goalRecord: w.goalRecord, demo: w.demo, command: pageCommand(cmd), windowNote: w.windowNote ?? null, now, ...(savedLoad ? { savedLoad } : {}) });
      await d.start();
      return d;
    };
    if (flags.has('--review')) {
      if (['--session', '--pattern', '--finding'].some((k) => k in values)) throw fail('Use --review on the whole window, without a finding, pattern or session filter.');
      const { runReview } = await import('./review/report.mjs');
      return await runReview({ week, values, flags, cwd, io, now });
    }
    if (REVIEW_VALUES.some((k) => k in values)) throw fail('Use --review with review options.');
    data = await load(week);
    const redactor = createRedactor(week.config);
    const redact = (s) => redactor.redact(String(s));
    let answer = command === 'find' ? await answerFind(data, words, redact) : command === 'replay' ? await answerReplay(data, words, values) : command === 'problems' ? await answerProblems(data, values, week) : command === 'brief' ? await answerBrief(data, words, values, flags, week.landedIn) : command === 'waiting' ? answerWaiting(data, values, flags, { cwd, env, demo: week.demo, now: now(), windowTo: week.to, fail }) : await answerGoals(data, words, goalKey);
    if (flags.has('--walkthrough')) {
      const session = answer.reference?.sessions[0]?.session;
      if (!session) throw fail('The demo has no matching session.');
      const replay = await answerReplay(data, [session], {});
      const steps = replay.steps.filter(step => step.session === session);
      const request = steps.find(step => step.kind === 'prompt');
      const edit = steps.find(step => step.kind === 'action' && step.result === 'ok' && /\(edit\)/.test(step.text?.quoted));
      const check = steps.find(step => step.tests && step.at >= edit?.at);
      const outcome = steps.filter(step => step.kind === 'outcome' && step.outcome).at(-1);
      if (!request || !edit || !check || !outcome) throw fail('The demo lacks a request, edit, check or outcome.');
      answer.walkthrough = {
        session, request, edit, check, outcome,
        limit: 'A pull request number in a commit title gives an inferred link. Check the repository too. A matching number elsewhere cannot establish authorship or release.',
        brief: cmd + ' brief "#12" --demo',
        next: cmd + ' replay ' + session + ' --demo',
      };
    }
    // Read the brief again from an earlier day. As the first read was, the wider window is cut to
    // what fits in memory, with its own note. True when it read again.
    const readFrom = async (from) => {
      const fit = from < week.from ? fitWindow({ from, to: week.to, files: logFiles(week.roots, week.timezone), room: memoryRoom() }) : null;
      if (!fit || fit.from >= week.from) return false;
      data.stop();
      week = { ...week, from: fit.from, windowNote: fit.note ?? null };
      data = await load(week);
      answer = await answerBrief(data, words, values, flags, week.landedIn);
      return true;
    };
    // A squash keeps no trace of when its work started, so the first read began 3 days before it
    // landed. If no log there names its commits, its work may be earlier: read once more from
    // SQUASH_LOOKBACK days before it landed.
    const lookback = week.briefLandedAt != null ? localDay(week.briefLandedAt - SQUASH_LOOKBACK * 86400000, week.timezone) : null;
    // False only when memory cut it: a window that already starts that early needs no second read.
    const squashWide = briefDates && lookback && !answer.earliestCommitAt
      ? lookback >= week.from || await readFrom(lookback)
      : false;
    // A pull request whose first commit came more than 3 days before the window read it again, once,
    // from 3 days before that commit, so its early steps aren't missed.
    if (briefDates && answer.earliestCommitAt) await readFrom(localDay(Date.parse(answer.earliestCommitAt) - 3 * 86400000, week.timezone));
    else if (briefDates && week.briefLandedAt != null) {
      // Still no dated commit: say how far back it read, never that there was nothing earlier.
      const text = startUnknownNote({ kind: answer.change?.landed?.kind, named: !!answer.change?.commits?.total, from: week.from, widened: squashWide });
      answer = { ...answer, notes: { total: answer.notes.total + 1, items: [...answer.notes.items, { kind: 'squash-start-unknown', text }] } };
    }
    const status = data.status();
    const out = { ...(command === 'brief' ? { schema: BRIEF_SCHEMA } : command === 'waiting' ? { schema: answer.schema } : {}), command, about: QUOTED_NOTE, ...(command === 'brief' ? { notice: NOT_A_VERDICT } : {}), window: { from: week.from, to: week.to, timezone: week.timezone }, ...(status.window?.note ? { windowNote: status.window.note } : {}), demo: week.demo, ...answer, evidenceKey: status.evidenceKey };
    if (flags.has('--json')) io.out(`${JSON.stringify(out, null, 2)}\n`);
    else {
      if (status.window?.note) io.err(`${status.window.note}\n`);
      io.out(command === 'find' ? findText(out, cmd) : command === 'replay' ? replayText(out, cmd) : command === 'problems' ? (out.pattern ? patternText(out, cmd) : problemsText(out, cmd)) : command === 'brief' ? briefText(out, cmd, flags.has('--summary')) : command === 'waiting' ? waitingText(out, cmd) : goalsText(out, cmd));
    }
    return 0;
  } catch (err) {
    if (!(err instanceof AskError)) throw err;
    io.err(`honestweek ${command}: ${err.message}\n`);
    return 1;
  } finally {
    // Each cleanup runs even if another throws, and neither replaces the answer's exit code.
    try {
      data?.stop();
    } catch {
      /* already stopped */
    }
    try {
      week?.cleanup();
    } catch {
      /* in use; a later view --demo sweeps it */
    }
  }
}

export default function run(argv, command) {
  return runAsk({ command, argv });
}
