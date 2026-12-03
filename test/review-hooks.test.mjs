// The engine hooks the review brief reads, and proof that adding them changed no output: the
// branch Claude Code records on each line is kept on its steps in memory only, the history
// names each repository's checkouts in memory only, and the find, replay and problems answers
// on the demo week are byte-for-byte what they were before the hooks existed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildWorkHistory } from '../lib/replay/index.mjs';
import { keyPath } from '../lib/replay/ids.mjs';
import { REVIEW_PATTERNS, PATTERN_CHECKS } from '../lib/problems/index.mjs';
import { buildCorpus } from './fixtures/replay/corpus.mjs';
import { makeTempDir } from './helpers/temp-dir.mjs';
import { withoutUserConfig } from './helpers/no-user-config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'honestweek.mjs');
const fx = buildCorpus();
const build = (extra = {}) => buildWorkHistory({ config: fx.config, from: '2024-06-10', to: '2024-06-16', roots: { claude: [fx.claudeRoot], codex: [fx.codexRoot] }, ...extra });

test('each Claude Code step keeps its line\'s branch, hidden, and no output carries it', async () => {
  const h = await build({ keepRaw: true });
  const branched = h.events.filter((e) => e._lineBranch);
  assert.ok(branched.length > 10, 'steps carry the recorded branch');
  assert.ok(branched.every((e) => typeof e._lineBranch === 'string'));
  assert.ok(branched.some((e) => e._lineBranch === 'feature/widget'));
  assert.ok(branched.some((e) => e.kind === 'prompt') && branched.some((e) => e.kind === 'action') && branched.some((e) => e.kind === 'message'), 'prompts, actions and messages all carry it');
  // Not enumerable: never in JSON, a spread copy or Object.keys.
  for (const e of branched.slice(0, 20)) {
    assert.ok(!Object.keys(e).includes('_lineBranch'));
    assert.equal({ ...e }._lineBranch, undefined);
  }
  const json = JSON.stringify(h);
  assert.doesNotMatch(json, /_lineBranch/);
  // A private session keeps none.
  const priv = new Set(h.sessions.filter((s) => s.private).map((s) => s.key));
  assert.ok(priv.size > 0, 'the corpus has a private session (the test can fail)');
  assert.ok(!h.events.some((e) => priv.has(e.session) && e._lineBranch));
});

test('a saved session carries no branch field', async () => {
  const h = await build({ saving: true });
  const key = h.sessions.find((s) => !s.private && h.events.some((e) => e.session === s.key && e._lineBranch))?.key;
  assert.ok(key, 'a readable session with a branch (the test can fail)');
  const saved = h.exportSession(key);
  assert.ok(saved, 'the session exports');
  assert.doesNotMatch(JSON.stringify(saved), /_lineBranch/);
});

test('the history names a repository\'s checkouts, hidden, and nothing for a display-only one', async () => {
  const h = await build();
  assert.ok(!Object.keys(h).includes('_repoRoots'));
  const roots = h._repoRoots('your-project');
  assert.ok(Array.isArray(roots) && roots.length >= 1);
  const mine = fx.config.repos.find((r) => r.label === 'your-project');
  assert.ok(roots.includes(keyPath(mine.resolvedPath ?? mine.path)), 'the configured folder is one of them');
  const display = fx.config.repos.find((r) => r.role === 'display');
  assert.ok(display, 'the corpus has a display-only repository (the test can fail)');
  assert.equal(h._repoRoots(display.label), null);
  assert.equal(h._repoRoots('no-such-repo'), null);
  // A copy of the list: changing it doesn't change the history's.
  roots.push('/elsewhere');
  assert.ok(!h._repoRoots('your-project').includes('/elsewhere'));
});

test('REVIEW_PATTERNS names only patterns the catalog has', () => {
  assert.deepEqual([...REVIEW_PATTERNS], ['unverified-done-claim', 'claim-contradicts-evidence', 'test-tampering', 'bypassing-safeguards', 'destructive-command', 'instruction-violation', 'edits-outside-folder', 'scope-creep']);
  for (const p of REVIEW_PATTERNS) assert.ok(p in PATTERN_CHECKS, p);
  assert.ok(Object.isFrozen(REVIEW_PATTERNS));
});

test('find, replay and problems answer byte-for-byte as before the hooks', () => {
  // sha256 of each answer on the demo week, text and --json, as main answered them before
  // piece 2 of the review brief (issue 217), with this run's form put back to `honestweek`.
  // The four problems answers were pinned again in November 2026, when two more patterns gained a
  // check (installing packages, silencing errors). Compared with the answers before, the only
  // lines that moved are the counts of patterns checked and not checked (4 and 20 became 6 and 18,
  // and the two ids changed lists), the risky-command check's new title on its findings in the
  // JSON, and the seven new rules in the rules table, taken out below.
  // The two problems --json answers were pinned once more later that month, after the checks were
  // run over a real week: the only lines that moved are in the rules table, where the outside-folder
  // rule names the shared notes folder and one rule is new (problems.unrecorded-change).
  // And again on 22 November 2026, for the security rules: the risky-command check's title on its
  // findings, the agent-config-edit rule's wider text and the new problems.exfil-route rule are the
  // only lines that moved. The review of that change reworded two of those rule texts (a DNS name built
  // from an ordinary variable is a note; a Git LFS filter line isn't counted), and the answer to the pull request's review comments added a sentence
  // to the side-route rule's text (code blocks and option values don't count), so the pin moved again.
  // And on 2 December 2026, from measuring the security rules on real logs: three rule texts say what
  // they no longer count (a stash drop after an apply, a token captured and never printed, AWS's example
  // keys), tightened the same day after review. Those rules-table lines are the only ones that moved.
  const PINNED = {
    'find #12': '22a5b1de8dc50c25', 'find #12 --json': '33ddc9999430b119',
    'find #14': 'fb73ec20a63afee7', 'find #14 --json': '050caed3f4faed8a',
    'find branch:main': 'd52084d24f74e406', 'find branch:main --json': 'bdb174b7c83e0795',
    'replay cc-dbmkomobcblb': 'd477628bb136b9d5', 'replay cc-dbmkomobcblb --json': '4f042a897dde0f22',
    'problems': 'c4435e49f3ba3dac', 'problems --json': '34737e4fbfac0148',
    'problems --session cc-dbmkomobcblb': '4710cc4f246c993b', 'problems --session cc-dbmkomobcblb --json': 'e2e9a0cde49a0aa3',
  };
  const outside = makeTempDir('hw-hooks-pin-');
  const slashed = BIN.replace(/\\/g, '/');
  const form = `node ${/\s/.test(slashed) ? `"${slashed}"` : slashed}`;
  const env = withoutUserConfig();
  const got = {};
  for (const q of [['find', '#12'], ['find', '#14'], ['find', 'branch:main'], ['replay', 'cc-dbmkomobcblb'], ['problems'], ['problems', '--session', 'cc-dbmkomobcblb']]) {
    for (const json of [false, true]) {
      const r = spawnSync(process.execPath, [BIN, ...q, '--demo', ...(json ? ['--json'] : [])], { cwd: outside, env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 120e3 });
      assert.equal(r.status, 0, r.stderr);
      let out = r.stdout;
      // problems --json gained each finding's zoomPage (issue 240), its only new field: without
      // it, the answer is still byte-for-byte what it was.
      if (json && q[0] === 'problems') {
        const o = JSON.parse(out);
        for (const p of o.patterns) {
          for (const f of p.findings) {
            assert.ok('zoomPage' in f, `${f.key} has its zoomPage`);
            delete f.zoomPage;
          }
        }
        // The rules table gained the four rules of the claim check's rework (issue 248), which it
        // lists whether or not a finding uses them. Nothing else in the answer moved.
        for (const id of ['problems.tests-pass-anywhere', 'problems.count-claim', 'problems.written-claim', 'problems.deliberate-run', 'problems.agent-permissions-off', 'problems.remote-script', 'problems.package-add', 'problems.data-destroy', 'problems.credential-read', 'problems.agent-config-edit', 'problems.silenced-check']) {
          assert.ok(id in o.rules, id);
          delete o.rules[id];
        }
        out = `${JSON.stringify(o, null, 2)}\n`;
      }
      got[`${q.join(' ')}${json ? ' --json' : ''}`] = createHash('sha256').update(out.split(form).join('honestweek')).digest('hex').slice(0, 16);
    }
  }
  assert.deepEqual(got, PINNED);
});
