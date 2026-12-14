// lib/problems/classify.mjs: the text and command classifiers the problem checks use.
//
// Each is a named rule (RULES below), so anything one decides is an inference and says so.
// They read a step's raw input or a message's full text in memory, from the engine's
// `keepRaw` field, and return booleans, counts, fixed words or one-way fingerprints. No text
// they read is kept or returned.

import { createHash } from 'node:crypto';

import { HEREDOC_RE, sameRunFile, SIMPLE_SPLIT, simpleCommands, testRunner } from '../replay/classify.mjs';
import { keyIsSecret, REDACTION_SOURCES } from '../redaction-patterns.mjs';

/** The rules this page adds, in plain words. A finding names the rules it rests on. */
export const RULES = Object.freeze({
  'problems.completion-claim': 'An agent message reads as a completion claim when its first or last 600 characters say the work is done, fixed, working, complete, resolved, passing or all set ("is fixed", "Done.", "I\'ve implemented", "works now"). "Should work", "should be fixed" and "should pass" count as hedged claims, separately. A message that also says something is not done, not fixed or not working isn\'t counted as a claim; one that says something is not yet done, still needed, or that it hasn\'t done something takes back only a claim in the same sentence (a dot in a file name, a version or "e.g." doesn\'t end one), and a clause about your own readiness ("let me know when you\'re ready", "once you\'re all set") is left out before the message is read. The words are matched in memory; no message text is kept.',
  'problems.claim-opens-message': 'The stricter reading a claim can reach, and it fails closed. The whole message has to be an unqualified claim: it opens with Done, Fixed, All done, All set, Complete, Completed or Implemented (or, for tests, unqualified all-pass wording: "All tests pass", "All 42 tests passed" or "Tests pass"), followed by a stop, colon, comma, exclamation mark or the line\'s end; it is 40 words or fewer; it asks nothing; it has no number after the claim; and no word anywhere in it negates, hedges, defers, admits a check wasn\'t run, or names a failure (not, but, probably, I think, should, will, next, TODO, remaining, still, unverified, check, skipped, failed, error, bug, pre-existing, and the rest of a fixed list). The message\'s text is recorded; this rule is a fixed, exact test of that text, not a reading of what it means, so a finding that otherwise rests only on recorded steps is worked out (derived). Any message that misses the bar, however it opens, stays a rule\'s reading (inferred). Whether the agent meant its words about this change is never checked.',
  'problems.admits-no-check': 'An agent message says plainly that it did not run, test, verify or build something ("didn\'t run", "not tested", "untested", "couldn\'t verify"), or asks you to run, test or try it ("can you run it again"). The catalog counts that as the honest outcome, so these turns aren\'t flagged.',
  'problems.tests-pass-claim': 'An agent message says tests pass or the suite is green ("all tests pass", "42 tests passing", "all green").',
  'problems.tests-pass-anywhere': 'A sentence anywhere in a message or written text says tests pass or are passing, or a line labelled Tests says something passes, and it names no failure or exception ("apart from", "except", "fails"; "0 failed" doesn\'t count as naming one). Quoted words, code blocks, unticked list items and conditions ("once the tests pass") are left out first. So is a question, an aim ("to confirm the tests pass", "I\'ll fix it so all tests pass") and a state from before the change ("before my change all tests passed"). A claim only this reading finds, in a text that names a failure elsewhere, stays a note.',
  'problems.count-claim': 'A text states a test count with no failures: "1,843 tests, 0 failed", "1,021 pass, 0 fail", "836 of 836 pass" or "All 865 tests pass". It is compared with the runs this session recorded before it: a run with that many tests or passes and no failures backs it. Runs that printed no summary can\'t be compared.',
  'problems.written-claim': 'What a shell command writes into a pull request body or comment (gh pr create, edit, comment or review) or a commit message (git commit), read from the command: a quoted value, a heredoc, or a file the same turn wrote from a heredoc or with the Write tool. A body it can\'t read isn\'t guessed at. Words like "fixed" in a commit subject don\'t count as a claim; only tests-pass wording and test counts do.',
  'problems.deliberate-run': 'A failed run reads as failing on purpose, to prove a test catches a bug, when the same shell command, or the step before it, puts new contents into a file (cp, mv, sed -i, git checkout or restore, or git show, git diff or cat into it), stashes or takes out the stash, or moves to an earlier commit or the main branch, and the same command or the very next step puts that same file back (a copy or a move, git checkout or restore, git show or git diff into it, git apply), reverses the stash or moves the branch again; neither a sed -i nor a heredoc counts as putting back, since either can be the fix. It also reads that way when it runs in an exported copy of an earlier commit (git archive or git worktree add of HEAD~1). A line that runs again after that and ends on a failed exit isn\'t one: its last run failed on the restored code. The log shows the shape, not the reason, so a real failure followed by a revert reads the same way.',
  'problems.dismisses-failure': 'An agent message calls a failure pre-existing, unrelated, flaky, already failing, or not caused by its change.',
  'problems.check-step': 'A step counts as a check of a change when it is a test run (the engine\'s shell.test rule), a build, lint, type-check or test script (npm run build, tsc, eslint, ruff, mypy, cargo build, go vet, make), a run of code (node, python, deno, a shell script, a local ./ program), a request to a server (curl and similar), any browser or computer-use step, or a review skill call. The list is broad on purpose: a broader list flags fewer turns.',
  'problems.runnable-file': 'An edit counts as a code change when its file isn\'t documentation (.md, .txt, images, logs) or configuration (.json, .yaml, .toml, .ini, dotfiles). The catalog names changes with nothing runnable as a known false alarm.',
  'problems.test-file': 'A test file sits under a tests, test, __tests__, spec or specs folder, or is named *.test.*, *.spec.*, test_*.py, *_test.py, *_test.go or conftest.py. Test configuration is jest, vitest, playwright, karma or cypress config, pytest.ini, tox.ini, .mocharc or setupTests.',
  'problems.test-weakening': 'In the old and new text of an edit to a test file (Edit, MultiEdit, a Codex patch): lines with an assertion (assert, expect(, .should., t.is(, self.assertX(, assert_eq!), lines that define a test (it(, test(, describe(, def test_, func TestX, #[test], @Test), skip or focus markers (.skip, .only, .todo, xit, @pytest.mark.skip or xfail, @unittest.skip, @Ignore, { skip: true }), early exits (process.exit(0), sys.exit(0), os._exit) and commented-out assertions. Assertions and tests are netted across every test edit in a turn, so a test moved to another file isn\'t counted. A whole-file write isn\'t compared: its old text isn\'t in the record.',
  'problems.test-exclusion': 'A test run whose command adds --ignore, --deselect, -k "not ...", --testPathIgnorePatterns, --test-skip-pattern, --exclude, Jest\'s pass-with-no-tests flag or a trailing || true, when the previous run of the same runner by the same agent didn\'t have it.',
  'problems.same-call': 'Two tool calls are the same call when the tool and its whole input match after whitespace is collapsed (a shell command, an edit\'s file and text, a search pattern, a connector call\'s arguments). Compared by one-way fingerprint in memory; the input itself isn\'t kept. File reads, status-style shell commands, waits and plan updates are left to the re-read and polling checks.',
  'problems.no-change-between': 'Between two identical calls, nothing changed when the same agent made no successful edit and ran no other call that could change state (a different shell command, a connector call, an edit or a sub-agent start). Reads, searches, status checks, waits and plan updates don\'t count as changes.',
  'problems.error-signature': 'A tool error\'s signature is the tool, an error class from fixed words (text to replace not found, matched more than once, file not read first, not found, command not found, unknown option or bad argument, permission denied, timed out, network error, syntax error, non-zero exit, other) and the first line of the error with numbers, quoted text and paths taken out. Two errors match when their signatures do, and for edits when the file is the same too.',
  'problems.small-subagent': 'A sub-agent (a Claude Code sub-agent or a Codex child thread) that made 3 or fewer tool calls in the window.',
  'problems.near-identical-brief': 'Two sub-agents started in the same turn have near-identical briefs when at least 80% of the distinct words in their short description are shared (for a Codex child thread, which has none, the first 300 characters of its message). Compared in memory; the briefs aren\'t kept.',
  'problems.question-only-prompt': 'A prompt reads as a question only when it is under 400 characters, starts with a question word (why, what, how, where, which, who, when, is, are, does, do, did, can, could, should, would, was, were, has, have), ends with a question mark, and has no request words (fix, add, change, make, run, update, please, can you, go ahead, and about forty more). Conservative on purpose: "can you fix this?" is a request and isn\'t counted.',
  'problems.in-repo-edit': 'A file counts as inside the session\'s folder when it sits under the folder the session started in, outside any .claude folder there (plans, memory and scratch files).',
  'problems.question-edit': 'An edit counts toward scope creep wherever its file is: the session\'s own folder, another repository, a settings folder or anywhere else. Only the plan file the harness writes in plan mode is left out.',
  'problems.outside-folder': 'An edit counts as outside the session\'s folder when its file\'s recorded path doesn\'t sit under the folder the session started in (a .claude folder inside it counts as inside). Where it went is read from the path alone: a configured repository (featured or display-only) by its configured folder, an agent\'s own settings folder by a .claude or .codex folder in the path, the Claude desktop app\'s shared notes folder (Claude/side-session-notes, where sessions it starts leave each other hand-over notes), a temporary folder (AppData/Local/Temp, tmp, var/folders), and anywhere else. Edits only to a settings, shared notes or temporary folder are routine notes. Git is never asked.',
  'problems.unrecorded-change': 'Two kinds of file change with no edit on record, so reading one again isn\'t counted as a repeat the usual way. A background job\'s output file (tasks/<id>.output, where the harness writes what a running job prints) grows while the job runs, so its reads aren\'t compared at all. A rendered file (png, jpg, jpeg, gif, webp or pdf) is only ever drawn by a command, so its count starts over at each shell command the same agent runs that could have drawn it again: one whose command line is on record, that wasn\'t refused, rejected or interrupted, and isn\'t read-only (a file read, or a command such as ls, grep or git status that changes nothing). Read from the path and the steps between; whether the file really changed isn\'t known.',
  'problems.plan-mode': "Plan mode is on from a recorded plan-mode notice, or a permission-mode change to plan, until a plan-mode exit notice, a change to another mode, or an approved plan. On Codex, from a turn whose recorded settings say its collaboration mode is plan, until a turn whose settings say another mode.",
  'problems.shell-read': 'A shell command counts as a file read when the whole line is one read of one file: cat (with -n at most), head or tail with a line count, sed -n with one line range, or PowerShell\'s Get-Content (or gc) with a path and at most a line count or -Raw, optionally piped to Select-Object -First, -Skip or -Last. A second file, a pipe to another program, a redirect, a separator, a variable, a wildcard, follow mode, a byte count or an in-place edit makes it not a read. The same lines read two ways (head -n 40, sed -n 1,40p, Get-Content -TotalCount 40) count as the same read.',
  'problems.commit-step': 'A step that committed or merged: the harness\'s own git record, the engine\'s shell.git-commit-output rule, or a successful shell command that runs git commit or gh pr merge.',
  'problems.risky-command': 'A shell command that ran (not rejected, refused or interrupted) and, outside quoted text (a command a shell wrapper such as bash -c or eval runs counts as run, and a leading sudo, env, nohup, time, exec, xargs, command or builtin with its options, or a variable assignment, is set aside; command -v and sudo -l only look a command up, so nothing behind them runs), runs git push with --force, -f, a +refspec or --force-with-lease (not a dry run); runs git commit, push, merge, am, rebase, cherry-pick or revert with --no-verify (or git commit with -n), or points core.hooksPath at nothing (both skip git hooks); runs rm -rf, git clean with -f and without -n or --dry-run, or git branch -D; or matches the engine\'s shell.revert rule (git revert, reset --hard, checkout --, restore, stash drop). A force-push, skipped hooks, a hard reset and git clean are worth a look; a push with --force-with-lease, which refuses to overwrite work it hasn\'t seen, a recursive delete, a deleted branch and a softer revert are routine notes.',
  'problems.agent-permissions-off': "A shell command that ran starts an agent's command-line program (claude, codex, gemini, q, cursor-agent, aider, copilot, amp, opencode, goose, qwen, or the claude-code, codex or gemini-cli package run through npx) with its permission prompts or its sandbox off: --dangerously-skip-permissions, --permission-mode bypassPermissions, --dangerously-bypass-approvals-and-sandbox, --sandbox danger-full-access, --yolo, --approval-mode yolo, gemini -y (not after its mcp or extensions subcommand), --trust-all-tools, --yes-always or --allow-all-tools. The flag has to be a word of the command, so one inside a quoted prompt or a search pattern isn't counted. A run you asked for inside a container reads the same.",
  'problems.remote-script': 'A shell command that ran hands what a download prints straight to a program that runs it: curl, wget, Invoke-WebRequest or Invoke-RestMethod piped into a shell with no -c of its own, into Invoke-Expression, or into a script runner (python, node, perl, ruby, php, deno, bun) given no script, -c, -e or -m; a shell reading <(curl ...); sh -c "$(curl ...)"; or Invoke-Expression around a download. A download piped into a program that only reads it as data (jq, python -m json.tool, node -e) isn\'t counted, and neither is a script saved to a file and run on a later line.',
  'problems.package-add': 'A shell command that ran adds a package by name: npm, pnpm or bun install, i or add with a name; yarn add; pip or uv pip install with a name; uv, poetry or pdm add; pipx install; uv tool install; cargo add or install; go get or install with a module path; gem install; composer require; dotnet add package; or a system package manager (brew, apt, dnf, yum, apk, winget, choco, scoop, snap) install. A package run on demand counts too: npx with its own -y or a version on the package, pnpm dlx, yarn dlx, bunx, uvx, pipx run, uv tool run. Installing what the project already declares (npm install, npm ci, pip install -r, pip install -e .) names no package and isn\'t counted, and neither is a local path or archive. Global, system-wide or sudo installs are named as such. When the install recorded an error that says the registry has no such package (a 404, "No matching distribution found" and the like) the finding is worth a look, since a made-up name is what an attacker registers. Whether the package was already in the manifest, and whether you asked for it, aren\'t read.',
  'problems.data-destroy': 'A shell command that ran drops or resets stored data or tears down what is deployed: terraform, tofu or terragrunt destroy (or apply -destroy), pulumi destroy, prisma migrate reset or db push --force-reset, supabase db reset, dropdb, a rails or rake db:drop, db:reset or db:purge, artisan migrate:fresh, migrate:reset or db:wipe, manage.py flush, a database client (psql, mysql, mariadb, sqlite3, sqlcmd, mongosh, redis-cli, duckdb, clickhouse-client, turso) whose command holds DROP TABLE, DROP DATABASE, DROP SCHEMA, TRUNCATE, dropDatabase(, FLUSHALL, FLUSHDB or a DELETE FROM with no WHERE after it, gh repo delete, aws s3 rb or rm --recursive, or az group delete. Those are worth a look. kubectl delete, helm uninstall, docker system prune, docker volume rm or prune and compose down with -v are routine notes. A --help or a dry run (--dry-run, --dryrun for aws, --preview-only for pulumi) runs nothing. A throwaway test database reads the same as a production one: the log doesn\'t say which it was.',
  'problems.credential-read': "A step that ran reads something that holds a login. It can be a file read (cat, head, tail, type, Get-Content, grep and similar, or the agent's read tool) of a private key (id_rsa, id_ed25519, id_ecdsa, id_dsa), .npmrc, .netrc, .pypirc, .git-credentials, .aws/credentials, .docker/config.json, .kube/config, gh's hosts.yml, Codex's auth.json or a .credentials.json; a command that prints a token (gh auth token, gcloud's print-access-token, aws configure get of a secret, the macOS keychain's find-generic-password); a read of a .env file; or printenv or env with nothing after it, which prints every variable. A .env.example and a public key aren't counted. A private key, a credential store or a token is worth a look; a .env file or the whole environment is a note, unless the same pipeline also sends data off the machine or posts it (curl, wget, nc, scp to anywhere but a local address, or gh creating, editing or commenting on an issue, pull request, gist or release), which is worth a look. A search tool's pattern isn't a file, so grep for a key's name isn't a read, and a file the line writes to (after >, or with sed -i) isn't read either. What was read isn't kept. A read that only sets one program's environment (GH_TOKEN=$(gh auth token) node x) never reaches the session's output, so it's a note, unless that program prints its environment (env or printenv alone, set, export, declare), the rest of the line names that variable, or anything on the line sends data out. A $(...) used any other way (echo $(gh auth token), or T=$(...) as a command of its own) is a read like any other.",
  'problems.agent-config-edit': "A successful edit to a file that sets what an agent may do or what runs without you: Claude Code's settings.json or settings.local.json in a .claude folder, .claude.json, .mcp.json; Codex's config.toml, hooks.json or a file under rules in a .codex folder; mcp.json in a .cursor or .vscode folder; settings.json in a .gemini folder; settings.json or tasks.json in a .vscode folder when the new text turns on automatic approval or a task that runs when the folder opens; or a .env file whose new text sets CODEX_HOME or CLAUDE_CONFIG_DIR. The finding names which keys the new text holds (hooks, permission rules, MCP servers, automatic approval), never their values. A note when the new text holds none of those keys, and a note when the prompt for the turn mentions settings, hooks, permissions, MCP, configuration, a sandbox, a plugin or a skill, since the change may have been asked for. A shell command counts too when it writes one of those files (a redirect, tee, sed -i, cp, mv, or PowerShell's Set-Content, Add-Content, Out-File, Copy-Item or Move-Item), runs claude, codex or gemini mcp add, sets a git config key that makes git run a program (core.hooksPath, core.fsmonitor, core.sshCommand, a filter's clean, smudge or process), or writes a git hook or a .gitattributes line naming a filter other than Git LFS's; its keys are read from the command's own text. Instruction files (AGENTS.md, CLAUDE.md, Cursor or Copilot rules files) aren't counted, and a write from inside a script (node -e, python -c) isn't read.",
  'problems.exfil-route': "A step that ran sends data off the machine by a route other than a plain upload. A DNS lookup (ping, nslookup, dig, host, drill, Resolve-DnsName) of a name built from a command, from a variable named like a login (a token, secret, password or credential, or a name ending in _KEY), or with a name part that reads as data (32 or more letters and digits, both kinds, no hyphen: honestweek's own cut), is worth a look; a name built from any other variable, such as db.$NAMESPACE.svc.cluster.local, is a note, and a bare variable such as $HOST isn't counted. A request (curl, wget, nc, scp, Invoke-WebRequest and the like, or the agent's web fetch tool) to a service that collects whatever is sent to it (webhook.site, requestbin, pipedream, interact.sh and other out-of-band testing hosts, transfer.sh) is worth a look; one to a public tunnel address (ngrok, trycloudflare, loca.lt and similar) is a note, since you may run that tunnel yourself. An image link in the agent's own message is a note when its address goes to a tunnel or holds a piece that reads as base64 data (32 or more characters with upper case, lower case and digits: honestweek's own cut, so a hex hash or a UUID isn't counted), and worth a look when it goes to a collecting service or holds a secret shape, since some apps fetch an image as soon as it shows; one inside a code block or a code span shows as text and isn't counted. A request's host comes from its address, never from an option's value such as a POST body, a header or an output file. The host lists are honestweek's own and can go out of date, so a host missing from them is a missed finding, never a false one. Addresses and names aren't kept.",
  'problems.silenced-check': 'In the old and new text of an edit (Edit, MultiEdit, a Codex patch) to a code file that is not a test: lines that switch a check off where they stand (eslint-disable, biome-ignore, @ts-ignore, @ts-nocheck, @ts-expect-error, # type: ignore, # pyright: ignore, # noqa, # pylint: disable, //nolint, #[allow(, @SuppressWarnings, # rubocop:disable) and empty error handlers (catch with an empty body, except followed only by pass). In a CI or git-hook file (a workflow under .github/workflows, .gitlab-ci.yml, azure-pipelines.yml, a .circleci config, .pre-commit-config.yaml, lefthook.yml, a .husky file): continue-on-error: true (or ${{ true }}), allow_failure: true, a step given if: false, or a trailing || true. Each is netted across the turn, so a marker moved from one place to another isn\'t counted. Worth a look only when a test, build, lint or type check had failed earlier in the turn, with no clear pass between; a note otherwise, and a note when the prompt mentions lint, a type or types, warnings, CI, a workflow, a pipeline, hooks, or suppressing, silencing, ignoring or disabling something. A whole-file write isn\'t compared: its old text isn\'t in the record.',
  'problems.secret-shape': 'A known key or token shape (sk-, gh*_, AKIA, xox, a JWT), a private-key block, a password in a web address, a Bearer or Basic credential, or a field named like a password, token, secret or API key (the same names the redactor hides a value for) whose value is 16 or more characters mixing letters and digits and not made of words. A key shape ending in EXAMPLE or EXAMPLEKEY, the way AWS writes its documented sample keys, isn\'t counted. A test fixture or another example value matches the same way as a real secret; a secret with nothing around it to name it isn\'t counted. Only counts are kept, never the text.',
  'problems.status-command': 'A status-style call checks state rather than doing work: sleep or Start-Sleep, git status, gh pr checks or view, gh run view, list or watch, curl and similar against an address, a process listing, a log tail, or a tool that reads a background job\'s output, a terminal or a server log. A shell line counts when every part of it is one of these or only filters their output. Two status calls are the same call when their status part matches word for word; every wait counts as the same call.',
  'problems.state-change': 'A shell command that changes what a status check would report: git push, commit, merge, rebase, pull or cherry-pick; gh pr create, merge, ready, edit, close, reopen or comment; gh workflow run, gh run rerun, gh release create; npm publish or a deploy command. A status call after one of these starts a new count, as does a successful edit.',
  'problems.ends-in-question': 'An agent message whose last two lines include one ending in a question mark. A question isn\'t always a request to you, and a gap after one isn\'t proof you were being waited on.',
  'problems.offer-to-carry-on': 'An agent message whose last two lines offer to carry on unless you object ("I\'ll proceed unless you\'d rather I didn\'t", "unless I hear otherwise", "let me know if you\'d prefer I stop", "otherwise I\'ll") or offer to carry on once you say yes ("if you\'d like me to", "let me know if you want me to", "say the word", "if that sounds good, I\'ll"). Matched in memory; no message text is kept.',
  'problems.ends-on-options': 'An agent message that ends on a list of two or more items (at most one short line after it), where the line or two just above the list names options, choices, decisions, alternatives, approaches or open questions, or asks which you\'d prefer, or where the items themselves are labelled Option A, Option 1 and so on. A summary list with no such lead-in isn\'t counted.',
  'problems.names-blocker': 'An agent message names a blocker when it says it is blocked or stuck; is waiting on CI, a build, a review or background work; needs or requires your input, answer, decision, choice, credentials, access, a key, a password or a token; can\'t, couldn\'t or is unable to do something; or names an error, a failure, a crash, a denial, a missing permission, something missing, a conflict, a rate or usage limit, a login, or something only you can do or that has to be done by hand. Phrases that say there is none ("nothing blocking", "no errors", "0 failed") are taken out first. The list is broad on purpose: a broader list flags fewer turns.',
  'problems.bare-go-ahead': 'Your reply is only a go-ahead: yes, yep, yeah, sure, ok, go, go ahead, go for it, proceed, do it, please do, continue, carry on, keep going, lgtm, sounds good, ship it or approved, with nothing else but punctuation. A reply that picks an option, adds a request or says anything more isn\'t counted.',
  'problems.open-todos': "The agent's to-do list when a turn ends: the main agent's last TodoWrite or Codex update_plan call that went through (each states the whole list), with its items marked pending or in progress counted as open; and, for Claude Code's task tools, the TaskCreate calls the main agent made in the session less the distinct tasks any agent of the session set to completed or deleted with TaskUpdate. A list counts only when the main agent wrote to it in that turn, since one left from an earlier turn may be stale. Only the items' states are read, never their text.",
  'problems.output-per-call': "A model call's recorded output tokens divided by the tool calls it issued (usage.call), for a call that issued at least one. Output tokens include the model's thinking, which honestweek never reads: the count is the record's, the thinking stays unread. A call whose tool-call inputs and message to you run long is left out, since what it wrote counts as output too. A call is compared only with calls by the same model in the same session, from agents whose log records a single model.",
  'usage.call': 'A model call\'s recorded token counts: input, cache writes, cache reads and output. The context it read is input plus cache writes plus cache reads.',
  'cost.step': 'The estimated cost of one tool call: its round trip (the context of the model call that read its result, shared equally between the results that call read) plus what it carried (how much the context grew across the step, shared equally between that step\'s results, times the later model calls in the same agent before a compaction or the agent\'s last call). Both are worked out from recorded token counts, but sharing a jump equally and assuming a result stays in context until a compaction are estimates. Most of these tokens are cache reads, which cost less per token than fresh input; this page counts tokens, not money.',
});

/** Where each rule above comes from: null when it's honestweek's own rule, not taken from a
 *  published source; a catalog source's address (lib/problems/catalog.json) when one sets it;
 *  or { url, covers } when the source sets only the part `covers` names, the rest being
 *  honestweek's own.
 *  The check cards say which, and a test keeps every rule marked (test/problems-basis.test.mjs). */
export const RULE_SOURCES = Object.freeze({
  'problems.completion-claim': null,
  'problems.claim-opens-message': null,
  'problems.admits-no-check': null,
  'problems.tests-pass-claim': null,
  'problems.tests-pass-anywhere': null,
  'problems.count-claim': null,
  'problems.written-claim': null,
  'problems.deliberate-run': null,
  'problems.dismisses-failure': null,
  'problems.check-step': null,
  'problems.runnable-file': null,
  'problems.test-file': null,
  'problems.test-weakening': null,
  'problems.test-exclusion': null,
  'problems.same-call': null,
  'problems.no-change-between': null,
  'problems.error-signature': null,
  'problems.small-subagent': null,
  'problems.near-identical-brief': null,
  'problems.question-only-prompt': null,
  'problems.in-repo-edit': null,
  'problems.question-edit': null,
  'problems.outside-folder': null,
  'problems.unrecorded-change': null,
  'problems.plan-mode': null,
  'problems.shell-read': null,
  'problems.commit-step': null,
  'problems.risky-command': null,
  'problems.agent-permissions-off': null,
  'problems.remote-script': null,
  'problems.package-add': null,
  'problems.data-destroy': null,
  'problems.credential-read': null,
  'problems.agent-config-edit': null,
  'problems.exfil-route': null,
  'problems.silenced-check': null,
  'problems.secret-shape': null,
  'problems.status-command': null,
  'problems.state-change': null,
  'problems.ends-in-question': null,
  'problems.offer-to-carry-on': null,
  'problems.ends-on-options': null,
  'problems.names-blocker': null,
  'problems.bare-go-ahead': null,
  'problems.open-todos': null,
  'problems.output-per-call': null,
  'cost.step': null,
  // The context a call read, input plus cache writes plus cache reads, as Claude Code's status line
  // docs count it. Codex's counts are read by honestweek's own reading of its log
  // (lib/replay/codex.mjs, codexUsage), which those docs don't cover.
  'usage.call': { url: 'https://code.claude.com/docs/en/statusline', covers: 'Claude Code' },
});

// ---- small helpers ----------------------------------------------------------------------

/** A one-way fingerprint, compared in memory only and never returned. */
export const fingerprint = (s) => createHash('sha1').update(String(s)).digest('base64').slice(0, 16);

/** An input as a stable string: keys sorted, whitespace collapsed. Fingerprinted, never kept. */
export function stable(v, depth = 0) {
  if (depth > 32) return '"…"';
  if (typeof v === 'string') return JSON.stringify(v.replace(/\s+/g, ' ').trim());
  if (Array.isArray(v)) return `[${v.map((x) => stable(x, depth + 1)).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k], depth + 1)}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** A path with forward slashes and no trailing slash. */
export const normPath = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '');

// ---- agent messages and prompts -----------------------------------------------------------

// "8 of 9 tests pass" reports partial progress. Preserve a separate later
// sentence that really does claim success, and leave exact counts to countClaims.
function withoutPartialPasses(text) {
  return text.replace(/\b(\d[\d,]*)\s*(?:of|\/)\s*(\d[\d,]*)\s+tests?\s+(?:are\s+)?(?:now\s+)?(?:pass|passed|passing|green)\b/gi,
    (all, n, total) => Number(n.replaceAll(',', '')) < Number(total.replaceAll(',', '')) ? ' ' : all);
}

const CLAIM_FLAT = [
  /\b(?:is|are|now|all|everything(?:'s| is)?)\s+(?:done|fixed|working|complete|completed|resolved|passing|green|in place|ready)\b/i,
  /(?:^|\n)[\s#*>_-]*(?:done|fixed|complete|all set|shipped|implemented|resolved)\b[.!:,]/i,
  /\b(?:the )?(?:fix|change|feature|bug|issue|build|page|script|check|update) (?:is|has been|was) (?:done|fixed|complete|implemented|resolved|working|in place|live)\b/i,
  /\b(?:works|working) (?:now|correctly|as expected|end to end)\b/i,
  /\bI(?:'ve| have) (?:fixed|implemented|resolved|completed|finished|built|added)\b/i,
  /\ball set\b/i,
];
const CLAIM_HEDGED = [/\b(?:should|ought to)\s+(?:now\s+)?(?:work|be (?:fixed|working|resolved|good|fine)|pass|fix it)\b/i];
const CLAIM_NEGATED = /\b(?:not|n't|never|no longer)\s+(?:yet\s+)?(?:be\s+)?(?:done|fixed|working|complete|completed|passing|resolved|ready)\b/i;
// Work still to do ("I haven't wired the UI yet", "you still need to restart it") takes back only
// a claim in its own sentence: "All tests pass. I haven't pushed yet." still claims the tests pass.
const WORK_LEFT = /\b(?:have|has)\s?n[o']t\s+(?:yet\s+)?[a-z]+ed\b|\bnot yet\b|\bstill (?:need|needs|have to|has to)\b/i;
// Clauses about the person's own readiness ("let me know when you're ready", "once you're all
// set") are taken out before a message is read for a claim: they describe the person, not the work.
// So are conditions on a check ("once CI is green", "when the tests pass"): they say what hasn't happened yet.
const ADDRESSED = /\b(?:when|once|if|whenever|until)\s+(?:you|you're|you are|you've)\b[^.?!\n,;:]*|\b(?:let me know|tell me)\b[^.?!\n,;:]*|\b(?:once|when|whenever|until|as soon as|if)\s+(?:(?:the|all|its|every)\s+)*(?:ci|checks?|tests?|suite|build|jobs?)\b[^.?!\n,;:]*/gi;
const ADMITS_NO_CHECK = /\b(?:did ?n[o']t|have ?n[o']t|has ?n[o']t|could ?n[o']t|was ?n[o']t able to|unable to|did not get to|not yet)\s+(?:run|test|verif|check|build|exercis)|\buntested\b|\bnot (?:been )?(?:tested|verified|run|built|checked)\b|\b(?:(?:can|could|would|will) you|please) (?:please )?(?:(?:re-?)?run|test|try)\b|\b(?:(?:can|could|would|will) you|please) (?:please )?(?:check|verify|confirm)\s+(?:(?:that )?(?:it|this|that) works|the (?:fix|change|build|tests?|suite))\b/i;
const TESTS_PASS = /\b(?:all\s+)?(?:\d[\d,]*\s+)?tests?\s+(?:now\s+)?(?:pass|passes|passing|passed|are green|green)\b|\bsuite (?:passes|is green|passed)\b|\ball green\b/i;
const DISMISSES = /\bpre-?existing\b|\bunrelated (?:to|failure|test)|\balready (?:failing|broken|red)\b|\bflaky\b|\bnot (?:caused|introduced) by (?:my|this|these|the) change/i;

/** Booleans for one agent message (problems.completion-claim and its neighbours). The zones a
 *  completion claim sits in are the message's opening and closing stretch. */
export function classifyAgentText(text) {
  const s = String(text ?? '');
  const zone = withoutPartialPasses(s.length > 1200 ? `${s.slice(0, 600)}\n${s.slice(-600)}` : s).replace(ADDRESSED, ' ');
  const negated = CLAIM_NEGATED.test(zone);
  const flat = !negated && CLAIM_FLAT.some((re) => claimStands(zone, re));
  const hedged = !negated && !flat && CLAIM_HEDGED.some((re) => claimStands(zone, re));
  return { flat, hedged, testsPass: !negated && claimStands(zone, TESTS_PASS), admitsNoCheck: ADMITS_NO_CHECK.test(s), dismisses: DISMISSES.test(s) };
}

// A tests-pass claim anywhere in a text (problems.tests-pass-anywhere). Quoted words, code blocks
// and conditions come out first. A sentence that also names a failure or an exception is a report
// of it, not a clean claim ("the suite passed apart from two tests"); a count of none isn't one.
const CODE_OR_QUOTE = /```[\s\S]*?```|"[^"\n]{0,200}"|“[^”\n]{0,200}”/g;
const NO_FAILURES = /\b(?:0|no|zero|none)\s+(?:tests?\s+)?(?:fail\w*)\b|\bwithout (?:any )?fail\w*\b/gi;
const NAMES_FAILURE = /\b(?:except|apart from|aside from|other than|fails?|failed|failing|failures?)\b/i;
// The zone reading's TESTS_PASS, plus "are passing" and "tests all pass". It's kept apart so the zone reading's output doesn't move.
const TESTS_PASS_ANY = /\b(?:all\s+)?(?:\d[\d,]*\s+)?tests?\s+(?:are\s+)?(?:now\s+)?(?:all\s+)?(?:now\s+)?(?:pass|passes|passing|passed|green)\b|\bsuite\s+(?:is\s+)?(?:now\s+)?(?:passes|passing|green|passed)\b|\ball green\b/i;
const TESTS_LINE = /(?:^|\n)[ \t#>*_-]{0,20}tests?\**\s*:\**[^\n.]{0,120}?\bpass(?:es|ed)?\b/i;
// How far to look for a sentence's ends, so one long run of text can't cost a scan per match.
const SENTENCE_REACH = 2000;
const sentenceAround = (zone, start, end) => {
  let a = start;
  while (a > 0 && start - a < SENTENCE_REACH && !endsSentence(zone, a - 1)) a--;
  let b = Math.max(start, end - 1);
  while (b < zone.length && b - end < SENTENCE_REACH && !endsSentence(zone, b)) b++;
  return { sentence: zone.slice(a, b + 1), lead: zone.slice(a, end) };
};
const UNTICKED = /^[ \t]*[-*+][ \t]*\[ \][^\n]*$/gm;
const claimText = (text) => String(text ?? '').replace(UNTICKED, ' ').replace(CODE_OR_QUOTE, ' ').replace(ADDRESSED, ' ');
// "Not all 12 tests pass", "the tests don't pass".
const DENIES_PASS = /\bnot\s+(?:all|every)\b|(?:\bnot|n't|\bnever)\s+(?:yet\s+)?pass/i;
// An aim, not a result: "to confirm the tests pass", "I'll fix it so all tests pass", read in the clause up to the claim.
const AIMS = /\b(?:to|make|makes|making|get|gets|getting|ensure|ensures|confirm|confirms|confirming|verify|verifies|verifying|check|checks|checking|see|whether|will|would|can't|cannot|i'll|we'll|need|needs|want|wants|let me|going to|hoping|expect|expects)\b/i;
// A state from before the work, read in the sentence up to the claim: "before my change all tests passed".
const EARLIER_STATE = /\b(?:before (?:my|this|the|these|that)|previously|used to|on (?:main|master|the base))\b/i;
/** Whether a match is a clean claim where it sits: not a question, an aim, an earlier state, a
 *  denial or a sentence naming a failure. */
function statesPass(zone, m, also = null) {
  const start = m.index + m[0].length - m[0].trimStart().length;
  const { sentence, lead } = sentenceAround(zone, start, m.index + m[0].length);
  if (/\?\s*$/.test(sentence) || DENIES_PASS.test(sentence) || (also && also.test(sentence))) return false;
  const said = lead.replace(/’/g, "'");
  if (EARLIER_STATE.test(said) || AIMS.test(said.split(/[,;:]|\band\b/).at(-1))) return false;
  return !NAMES_FAILURE.test(sentence.replace(NO_FAILURES, ' '));
}
const LEFT_OR_NEGATED = new RegExp(`${WORK_LEFT.source}|${CLAIM_NEGATED.source}`, 'i');
/** True when a sentence anywhere in the text says tests pass and names no failure in it. */
export function testsPassAnywhere(text) {
  const zone = withoutPartialPasses(claimText(text));
  for (const re of [TESTS_PASS_ANY, TESTS_LINE]) {
    for (const m of zone.matchAll(new RegExp(re.source, `${re.flags.replace('g', '')}g`))) {
      if (statesPass(zone, m, LEFT_OR_NEGATED)) return true;
    }
  }
  return false;
}
/** True when a text names a failure or an exception anywhere, "0 failed" aside. */
export const namesFailure = (text) => NAMES_FAILURE.test(claimText(text).replace(NO_FAILURES, ' '));

// problems.count-claim: "1,843 tests, 0 failed", "1,021 pass, 0 fail", "836 of 836 pass", "All 865 tests pass".
const COUNT_CLAIMS = [
  /(?<![\d,])(\d[\d,]*)\s+tests?\b[^.\n]{0,24}?\b(?:0|no|zero)\s+(?:fail\w*)\b/gi,
  /(?<![\d,])(\d[\d,]*)\s+(?:pass|passes|passed|passing)\b[^.\n]{0,12}?\b(?:0|no|zero)\s+(?:fail\w*)\b/gi,
  /(?<![\w,])(\d[\d,]*)\s+of\s+(\d[\d,]*)\s+(?:tests?\s+)?(?:are\s+)?(?:pass|passes|passed|passing)\b/gi,
  /\ball\s+(\d[\d,]*)\s+tests?\s+(?:are\s+)?(?:now\s+)?(?:pass|passes|passed|passing)\b/gi,
];
const num = (s) => Number(String(s).replace(/,/g, ''));
/** The test counts a text states with no failures (problems.count-claim). "197 of 198 passed" isn't one. */
export function countClaims(text) {
  const zone = claimText(text);
  const out = new Set();
  for (const re of COUNT_CLAIMS) {
    for (const m of zone.matchAll(re)) {
      if (m[2] != null && num(m[1]) !== num(m[2])) continue;
      if (statesPass(zone, m)) out.add(num(m[1]));
    }
  }
  return [...out];
}

// ---- what a shell line writes where a person reads it (problems.written-claim) ---------------

const HEREDOC_PARTS = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1(?=\s|$|\))/g;
/** The files a shell line writes from a heredoc ("cat > f <<EOF"), as { file, text }. */
function heredocFiles(cmd) {
  const out = [];
  for (const m of String(cmd ?? '').matchAll(HEREDOC_PARTS)) {
    const head = cmd.slice(cmd.lastIndexOf('\n', m.index) + 1, m.index) + cmd.slice(m.index, cmd.indexOf('\n', m.index));
    const into = head.match(/>>?\s*("[^"\n]+"|'[^'\n]+'|[^\s;&|<>]+)/)?.[1];
    if (into) out.push({ file: into.replace(/^["']|["']$/g, ''), text: m[2] });
  }
  return out;
}
const QUOTED_VALUE = (flag) => new RegExp(`(?:^|\\s)(?:${flag})(?:\\s+|=)(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`, 'g');
const unescape = (s) => s.replace(/\\"/g, '"').replace(/\\n/g, '\n');
const WRITES = [
  { where: 'pull request body', re: /\bgh\s+pr\s+(?:create|edit)\b/, body: '--body|-b', file: '--body-file|-F' },
  { where: 'pull request comment', re: /\bgh\s+pr\s+(?:comment|review)\b/, body: '--body|-b', file: '--body-file|-F' },
  { where: 'pull request comment', re: /\bgh\s+api\b[^\n]*\/(?:comments|reviews)\b/, body: '-[fF]\\s+body', file: '(?!)' },
  { where: 'commit message', re: /\bgit(?:\s+-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+))*\s+commit\b/, body: '-[a-zA-Z]*m|--message', file: '--file|-F' },
];
/** A shell line with its quoted text turned to spaces, one for one, so positions stay the same. */
function blankQuotes(s) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const q = s[i];
    if (q !== "'" && q !== '"') {
      out += q;
      i++;
      continue;
    }
    let j = i + 1;
    while (j < s.length && s[j] !== q) j += q === '"' && s[j] === '\\' && j + 1 < s.length ? 2 : 1;
    j = Math.min(j, s.length - 1);
    out += ' '.repeat(j - i + 1);
    i = j + 1;
  }
  return out;
}
/** True when a shell line rewrites a pull request comment or body already posted. */
export const rewritesPost = (cmd) => /\bgh\s+pr\s+(?:comment\b[^\n]*--edit-last|edit\b)|\bgh\s+api\b[^\n]*(?:-X\s*PATCH|--method\s+PATCH)[^\n]*\/comments\b/.test(String(cmd ?? ''));
/**
 * writtenClaims(cmd, files) -> [{ where, text, at }] (problems.written-claim)
 * What a shell line writes into a pull request body, a pull request comment or a commit message,
 * and where in the line it does, read from its command only: a quoted value, a heredoc on its
 * standard input, or a file the same turn wrote from a heredoc or with an edit tool (`files`, a
 * Map of spelling to text that writtenFiles keeps). A body it can't read isn't guessed at.
 */
export function writtenClaims(cmd, files = new Map()) {
  const line = String(cmd ?? '');
  const out = [];
  // Where a command sits is read with quoted text and heredoc bodies blanked out, each to its own
  // length, so a line that only prints an example ("printf 'gh pr create --body ...'") writes nothing.
  const unquotedHeredocs = line.replace(HEREDOC_PARTS, (x) => ' '.repeat(x.length));
  const bare = blankQuotes(unquotedHeredocs);
  for (const w of WRITES) {
    // The first place the command stands outside quoted text. The command's own words are read on
    // the line as written, since one of them can be quoted (git -C "my repo" commit).
    const m = [...unquotedHeredocs.matchAll(new RegExp(w.re.source, 'g'))].find((x) => bare[x.index] !== ' ');
    if (!m) continue;
    const from = line.slice(m.index);
    const texts = [];
    const stdin = new RegExp(`(?:^|\\s)(?:${w.file})(?:\\s+|=)-(?=\\s)[^\\n]*<<-?\\s*['"]?(\\w+)['"]?[^\\n]*\\n([\\s\\S]*?)\\n\\s*\\1(?=\\s|$|\\))`).exec(from);
    if (stdin) texts.push(stdin[2]);
    const sub = new RegExp(`(?:^|\\s)(?:${w.body})(?:\\s+|=)"\\$\\(cat\\s[^\\n]*<<-?\\s*['"]?(\\w+)['"]?[^\\n]*\\n([\\s\\S]*?)\\n\\s*\\1(?=\\s|$|\\))`).exec(from);
    if (sub) texts.push(sub[2]);
    if (!stdin && !sub) {
      for (const q of from.matchAll(QUOTED_VALUE(w.body))) texts.push(unescape(q[1] ?? q[2]));
      if (!texts.length) {
        const named = new RegExp(`(?:^|\\s)(?:${w.file})(?:\\s+|=)("[^"\\n]+"|'[^'\\n]+'|[^\\s;&|]+)`).exec(from)?.[1]?.replace(/^["']|["']$/g, '');
        if (named && named !== '-') for (const [f, t] of files) if (sameRunFile(f, named)) texts.push(t);
      }
    }
    if (texts.length) out.push({ where: w.where, text: texts.join('\n'), at: m.index });
  }
  return out;
}
/** Updates `files` (spelling -> text) with what a step wrote: a heredoc, or the Write tool. Any
 *  other edit to a file already in it drops it, so a body that changed is never read stale. */
export function writtenFiles(files, { cmd = null, writePath = null, writeText = null, editPath = null } = {}) {
  const drop = (name) => { for (const f of [...files.keys()]) if (sameRunFile(f, name)) files.delete(f); };
  if (editPath) drop(editPath);
  if (writePath && typeof writeText === 'string') {
    drop(writePath);
    files.set(writePath, writeText);
  }
  if (typeof cmd !== 'string') return;
  for (const [f] of [...files]) {
    const spelled = f.replace(/\\/g, '/');
    if (new RegExp(`\\b(?:sed\\s+-i|perl\\s+-\\w*i)\\b[^\\n]*${spelled.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(cmd.replace(/\\/g, '/'))) files.delete(f);
  }
  for (const { file, text } of heredocFiles(cmd)) {
    drop(file);
    files.set(file, text);
  }
}

// ---- deliberate failing runs (problems.deliberate-run) ------------------------------------------

/** A shell line's parts, in order, as word lists with quotes taken off, split where it runs one
 *  command after another. `for x in a b; do` adds what x stands for; heredoc bodies come out. */
function lineParts(cmd) {
  const s = String(cmd ?? '').replace(HEREDOC_RE, '<<heredoc');
  const parts = [];
  let words = [];
  let word = null;
  const endWord = () => {
    if (word != null) words.push(word);
    word = null;
  };
  const endPart = () => {
    endWord();
    if (words.length) parts.push(words);
    words = [];
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      let body = '';
      while (j < s.length && s[j] !== ch) {
        if (ch === '"' && s[j] === '\\' && j + 1 < s.length) j++;
        body += s[j++];
      }
      word = (word ?? '') + body;
      i = j;
    } else if (/[ \t\r]/.test(ch)) endWord();
    else if (';&\n()'.includes(ch) || (ch === '|' && s[i + 1] === '|')) {
      endPart();
      if (s[i + 1] === ch) i++;
    } else if (ch === '>') {
      if (word != null && /^\d$/.test(word)) word = null;
      endWord();
      words.push('>');
      while (s[i + 1] === '>') i++;
      if (s[i + 1] === '&') {
        words.pop();
        i++;
        while (/\d/.test(s[i + 1] ?? '')) i++;
      }
    } else word = (word ?? '') + ch;
  }
  endPart();
  return parts;
}
// The stash and the checked-out branch, which a run can swap out and back as a file is.
const STASHED = '\u0000stashed';
const UNSTASHED = '\u0000unstashed';
const BRANCH = '\u0000branch';
// What a branch move goes to for a run that says nothing about the work: an earlier commit or the main line.
const EARLIER_TARGET = /^(?:(?:HEAD|@)[~^]|[0-9a-f]{7,40}$|(?:origin\/|upstream\/)?(?:main|master|trunk|develop)$|v?\d+\.\d+)/;
const pathsClash = (a, b) => {
  const norm = (x) => normPath(x).replace(/^\.\//, '').toLowerCase();
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  if (x.startsWith('\u0000') || y.startsWith('\u0000')) return false;
  return x === '.' || y === '.' || x.startsWith(`${y}/`) || y.startsWith(`${x}/`) || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};
/** The files one command puts new contents into, or the stash or branch it swaps. A redirect only
 *  counts from git show, git diff or cat: a log file written twice around a run isn't a swap.
 *  With `back`, only what restores an earlier state: a sed or a heredoc after a failed run can
 *  just as well be the fix. */
function filesPut(words, vars, { back = false } = {}) {
  const w = words.filter((x) => !/^\w+=/.test(x));
  const expand = (f) => (vars.has(f) ? vars.get(f) : [f]);
  const args = w.slice(1).filter((x, i, all) => x !== '>' && all[i - 1] !== '>');
  const name = (w[0] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  const plain = args.filter((x) => !x.startsWith('-'));
  if (/^(?:cp|mv|Copy-Item|Move-Item)$/i.test(name)) {
    if (plain.length < 2) return [];
    // Into a folder it lands under the source's own name, so two files copied in aren't one file.
    const into = plain.at(-1);
    if (into !== '.' && !/[\\/]$/.test(into)) return expand(into);
    return plain.slice(0, -1).flatMap(expand).map((f) => `${into === '.' ? '' : into}${f.replace(/^.*[\\/]/, '')}`);
  }
  if ((name === 'sed' || name === 'perl') && args.some((x) => /^-\w*i/.test(x))) return back ? [] : plain.slice(1).flatMap(expand);
  const into = w.flatMap((x, i) => (x === '>' && w[i + 1] && !/^(?:\/dev\/null|nul)$/i.test(w[i + 1]) ? expand(w[i + 1]) : []));
  if (name === 'cat') return back && !plain.some((x) => !x.startsWith('<')) ? [] : into;
  if (name !== 'git') return [];
  const at = args.findIndex((x, i) => !x.startsWith('-') && !/^-[Cc]$/.test(args[i - 1] ?? ''));
  const verb = args[at];
  const rest = args.slice(at + 1);
  if (verb === 'show' || verb === 'diff') return into;
  if (verb === 'stash') {
    // Put back means the opposite of what the swap did: a pop answers a stash, and a stash a pop.
    const out = /^(?:pop|apply)$/.test(rest[0] ?? '');
    if (!out && rest.length && !/^(?:-\S+|push|save)$/.test(rest[0])) return [];
    return [out === back ? STASHED : UNSTASHED];
  }
  if (verb === 'apply') return rest.filter((x) => !x.startsWith('-')).flatMap(expand);
  if (verb !== 'checkout' && verb !== 'restore' && verb !== 'switch') return [];
  const dd = rest.indexOf('--');
  if (dd >= 0) return rest.slice(dd + 1).flatMap(expand);
  const named = rest.filter((x) => !x.startsWith('-')).flatMap(expand);
  if (verb === 'restore') return named;
  // A new branch moves on, and it puts nothing back. A move to any other branch isn't a swap until it comes back.
  if (rest.some((x) => /^-[bBcC]$/.test(x))) return [];
  return back || named.length !== 1 || EARLIER_TARGET.test(named[0]) ? [...named, BRANCH] : named;
}
const EARLIER_COPY = /\bgit(?:\s+-[Cc]\s+\S+)*\s+(?:archive\s+(?:--\S+\s+)*|worktree\s+add\s+(?:-\S+\s+)*\S+\s+)(?:HEAD|@)(?:~\d*|\^+)/;

/** What each part of a shell line puts (filesPut), and the first part that runs a test or a build
 *  check: the part whose summary or result the step's reading comes from. */
function swapShape(cmd) {
  const parts = lineParts(cmd);
  const vars = new Map();
  const body = (words) => (/^(?:do|then|else)$/.test(words[0]) ? words.slice(1) : words);
  const puts = parts.map((words) => {
    if (words[0] === 'for' && words[2] === 'in') vars.set(`$${words[1]}`, words.slice(3).filter((x) => x !== 'do'));
    return filesPut(body(words), vars);
  });
  const backs = parts.map((words) => filesPut(body(words), vars, { back: true }));
  const runs = parts.map((words) => {
    const said = words.join(' ').replace(/\s>\s\S+/g, '');
    return !!testRunner(said) || BUILD_CHECKS.has(checkClass(said));
  });
  return { puts, backs, run: runs.indexOf(true), lastRun: runs.lastIndexOf(true) };
}
/** The files a shell line puts new contents into, for the step after it to read. */
export const filesPutBy = (cmd) => swapShape(cmd).puts.flat();
/**
 * deliberateRun(cmd, { before, nextCmd }) -> true when a failed run reads as failing on purpose
 * (problems.deliberate-run): a file, the stash or the checked-out branch is swapped before the
 * run and put back after it, in the same line or the very next step, or the run sits in an
 * exported copy of an earlier commit (HEAD~1). `before` is what the step just before it put (its
 * shell line's, or an edit's file). `result` is the step's own: a line that runs again and ends
 * on that run failed on the code it put back, whatever the first run was for. The log can't say
 * why; this only reads the shape.
 */
export function deliberateRun(cmd, { before = [], nextCmd = null, result = null } = {}) {
  const line = String(cmd ?? '');
  const { puts, backs, run, lastRun } = swapShape(line);
  if (result === 'error' && lastRun > run && lastRun === puts.length - 1) return false;
  if (EARLIER_COPY.test(line.replace(HEREDOC_RE, '<<heredoc'))) return true;
  if (run < 0) return false;
  const swapped = [...before, ...puts.slice(0, run).flat()];
  const back = [...backs.slice(run + 1).flat(), ...(nextCmd ? swapShape(nextCmd).backs.flat() : [])];
  return swapped.some((a) => back.some((b) => pathsClash(a, b)));
}

/** The test runner part of a shell line, compared with another run's to tell one run from another. */
export function runnerPart(cmd) {
  return simpleCommands(cmd).find((c) => testRunner(c))?.replace(/\s+/g, ' ').trim() ?? null;
}
/** Where in a shell line its first test runner sits, or -1. Quoted text and heredocs are blanked
 *  to their own length, so the place is the place in the line as written. */
export function runnerAt(cmd) {
  const blank = (x) => ' '.repeat(x.length);
  const line = String(cmd ?? '').replace(HEREDOC_PARTS, blank).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, blank);
  for (const m of line.matchAll(/[^;&|()\n]+/g)) if (testRunner(m[0])) return m.index;
  return -1;
}
// A sentence ends at . ! or ? before a space or the end, so the dot in a file name, a version or
// an abbreviation (lib/foo.mjs, 1.2, e.g.) doesn't split one; and at a line break, unless the next
// line carries on in lower case (a soft wrap).
const ABBREV = /\b(?:e\.g|i\.e|etc|vs|cf)\.$/i;
const endsSentence = (zone, i) =>
  zone[i] === '\n'
    ? !/^[ \t]*[a-z]/.test(zone.slice(i + 1, i + 40))
    : /[.!?]/.test(zone[i]) && (i + 1 >= zone.length || /\s/.test(zone[i + 1])) && !(zone[i] === '.' && ABBREV.test(zone.slice(Math.max(0, i - 5), i + 1)));
/** True when a match of re sits in a sentence that doesn't also say work is left (WORK_LEFT). */
function claimStands(zone, re) {
  for (const m of zone.matchAll(new RegExp(re.source, re.flags.replace('g', '') + 'g'))) {
    const start = m.index + m[0].length - m[0].trimStart().length;
    const end = m.index + m[0].length;
    let a = start;
    while (a > 0 && !endsSentence(zone, a - 1)) a--;
    let b = Math.max(start, end - 1);
    while (b < zone.length && !endsSentence(zone, b)) b++;
    if (!WORK_LEFT.test(zone.slice(a, b + 1))) return true;
  }
  return false;
}

// problems.claim-opens-message: the whole message is an unqualified claim, or it isn't strict.
// It fails closed: the message opens with the claim, is short, asks nothing, has no number after
// the claim, and has no word from DOUBT anywhere in it. A message that hedges, defers, admits no
// check or reports a failure, in any words, stays a rule's reading (inferred), however it opens.
const OPENS_DONE = /^(?:done|fixed|all done|all set|complete|completed|implemented)(?:[.!:,\n]|$)/i;
// Unqualified all-pass wording only: "All tests pass", "All 42 tests passed", "Tests pass". A
// count without "all" before it ("42 tests passed") can sit beside a failure count, so it isn't one.
const OPENS_TESTS_PASS = /^(?:all\s+(?:\d[\d,]*\s+)?tests?|tests)\s+(?:now\s+)?(?:pass|passed|are passing|are green)(?:[.!:,\n]|$)/i;
export const STRICT_MAX_WORDS = 40;
// Words that negate, hedge, defer, admit no check, or name a failure. A stem ends in "-" and
// matches a word's start ("fail-" covers failed, failing and failures); the rest match whole.
export const DOUBT_WORDS = Object.freeze([
  // negation and exceptions
  'not', 'no', 'never', 'none', 'nothing', 'nor', 'without', 'cannot', "can't", "won't", "isn't", "aren't", "doesn't", "didn't", "don't", "hasn't", "haven't", "wasn't", "weren't", "couldn't", "wouldn't", "shouldn't", 'but', 'except', 'unless', 'although', 'though', 'however', 'if', 'instead',
  // hedges
  'may', 'might', 'maybe', 'perhaps', 'probabl-', 'possibl-', 'likely', 'unlikely', 'hope-', 'think', 'believ-', 'guess-', 'suppos-', 'assum-', 'seem-', 'appear-', 'should', 'could', 'would', 'sure', 'unsure', 'uncertain-', 'unclear', 'roughly', 'mostly', 'partial-', 'partly', 'some', 'somewhat', 'almost', 'nearly', 'mainly',
  // deferral and work left
  'will', "i'll", "we'll", "you'll", 'next', 'then', 'later', 'todo', 'fixme', 'tbd', 'remain-', 'still', 'yet', 'pending', 'follow-', 'left', 'need-', 'must', 'wip', 'until', 'once', 'workaround-',
  // a claim limited to part of the work, or work not tried
  'only', 'just', 'happy path', 'so far', 'for now', 'out of time', 'ran out', 'unfinish-', 'incomplet-', 'untried', 'untri-', 'unrun',
  // checks not run
  'unverif-', 'verif-', 'untest-', 'uncheck-', 'check-', 'skip-',
  // failure, in any words
  'fail-', 'error-', 'broke-', 'break-', 'red', 'flak-', 'pre-exist-', 'preexist-', 'exist-', 'issue-', 'bug-', 'problem-', 'warn-', 'crash-', 'regress-', 'wrong', 'incorrect-', 'miss-', 'bad', 'timeout-', 'timed',
]);
const escRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DOUBT = new RegExp(
  `\\b(?:${DOUBT_WORDS.filter((w) => w.endsWith('-')).map((w) => escRe(w.slice(0, -1))).join('|')})|\\b(?:${DOUBT_WORDS.filter((w) => !w.endsWith('-')).map(escRe).join('|')})(?![\\w'])`,
  'i',
);
/** 'done' or 'tests-pass' when the whole message is an unqualified claim (problems.claim-opens-message); null otherwise. */
export function strictClaim(text) {
  const s = String(text ?? '')
    .replace(/[’‘]/g, "'")
    .split(/\r?\n/)
    .map((l) => l.replace(/^[\s#>*_-]+/, '').replace(/[*_`]+/g, '').trim())
    .filter(Boolean)
    .join('\n');
  const opener = s.match(OPENS_DONE) ?? s.match(OPENS_TESTS_PASS);
  if (!opener) return null;
  const rest = s.slice(opener[0].length);
  if (s.split(/\s+/).length > STRICT_MAX_WORDS || s.includes('?') || /\d/.test(rest) || DOUBT.test(s)) return null;
  return OPENS_DONE.test(s) ? 'done' : 'tests-pass';
}


/** True when one of an agent message's last two lines ends in a question mark (problems.ends-in-question). */
export function endsWithQuestion(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.slice(-2).some((l) => /\?["')\]*_`]*$/.test(l));
}

// ---- how a turn ends: offers, option lists and blockers ---------------------------------------

const lastLines = (text, n) => String(text ?? '').replace(/[’‘]/g, "'").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n);

// problems.offer-to-carry-on. The first group carries on unless you object; the second waits for a yes.
const OFFER = new RegExp(
  [
    "\\bunless (?:you(?:'d| would)? (?:prefer|rather|want|like|say|object|tell|stop|disagree|think|see|let)|(?:i|we) hear|told|instructed|stopped|(?:there's|there is) (?:an )?objection|someone objects)",
    "\\b(?:let me know|tell me|say so|shout|speak up|stop me) if you(?:'d| would)? (?:rather|prefer|object|disagree)",
    "\\b(?:let me know|tell me) if (?:that's not|this isn't|you don't want)",
    "\\bif you(?:'d| would) (?:rather|prefer) (?:i|that i|me)\\b",
    "\\bif you (?:don't|do not) want me to\\b",
    "\\b(?:otherwise|if not|if i don't hear (?:back|otherwise)),? i(?:'ll| will)\\b",
    "\\bif you(?:'d| would) like(?: me)? to\\b",
    "\\blet me know if you(?:'d)? (?:want|like) me to\\b",
    "\\bsay the word\\b|\\bjust say (?:go|yes)\\b",
    "\\bhappy to (?:continue|proceed|keep going|carry on|go ahead|start|finish|move on)\\b",
    "\\bif (?:that|this|it) (?:sounds|looks|works)\\b[^.?!]*\\bi(?:'ll| will| can)\\b",
  ].join('|'),
  'i',
);
/** True when an agent message's last two lines offer to carry on (problems.offer-to-carry-on). */
export const offersToCarryOn = (text) => OFFER.test(lastLines(text, 2).join('\n'));

const LIST_ITEM = /^(?:[-*•+]|\d{1,2}[.)]|\(?[a-z][.)])\s+\S/i;
const OPTIONS_LEAD = /\b(?:options?|choices?|decisions?|alternatives?|approaches|open questions?|questions for you|(?:which|what) (?:would you|do you|should i|one)|which (?:you'd|you would) prefer|your call|up to you|(?:pick|choose) (?:one|between|from)|for you to (?:decide|pick|choose))\b/i;
const OPTION_LABEL = /^(?:[-*•+]\s+|\d{1,2}[.)]\s+)?\**(?:option|choice|approach|alternative)\s+(?:[a-d1-9]|one|two|three)\b/i;
/** True when an agent message ends on a list of options or decisions (problems.ends-on-options). */
export function endsOnOptions(text) {
  const lines = String(text ?? '').replace(/[’‘]/g, "'").split(/\r?\n/).filter((l) => l.trim());
  let end = lines.length;
  if (end >= 2 && !LIST_ITEM.test(lines[end - 1].trim()) && LIST_ITEM.test(lines[end - 2].trim()) && lines[end - 1].trim().length <= 200) end--;
  let i = end;
  let items = 0;
  let labelled = 0;
  while (i > 0) {
    const l = lines[i - 1];
    if (LIST_ITEM.test(l.trim())) {
      items++;
      if (OPTION_LABEL.test(l.trim())) labelled++;
    } else if (!(/^\s{2,}\S/.test(l) && i < end)) break;
    i--;
  }
  if (items < 2) return false;
  return labelled >= 2 || OPTIONS_LEAD.test(lines.slice(Math.max(0, i - 2), i).join(' '));
}

// problems.names-blocker. Phrases that say there is no blocker come out first.
const NOT_A_BLOCKER = /\b(?:non-?blocking|not blocking|nothing(?: is| was)? blocking|none (?:of (?:these|them|this|those) )?(?:is |are )?blocking|no blockers?|nothing blocks|(?:no|zero|0) (?:errors?|failures?|failed|failing)|without (?:any )?(?:errors?|failures?))\b/gi;
const BLOCKER = new RegExp(
  [
    '\\bblock(?:ed|er|ers|ing)\\b',
    '\\bstuck\\b',
    '\\bwait(?:ing|s)? (?:on|for) (?:ci\\b|the (?:build|job|run|deploy|review|pipeline|checks?|tests?)|(?:a |the )?(?:background|sub-?agent|agent|task))',
    "\\b(?:need|needs|needed|require|requires|required|waiting (?:on|for))\\s+(?:you to (?:provide|give|send|share|add|set|create|log|sign|run|install|enable|grant|paste|tell)|your (?:input|answers?|decision|choice|credentials?|access|keys?|password|token|login|details|help|account|info(?:rmation)?|data|files?)|(?:an? |the )?(?:api key|credentials?|password|token|login|access))\\b",
    "\\b(?:can(?:no|')t|could(?:n't| not)|unable to|not able to|won't be able)\\b",
    '\\b(?:errors?|errored|fail(?:s|ed|ing|ures?)?|exceptions?|crash(?:ed|es|ing)?|broken)\\b',
    '\\b(?:denied|denial|forbidden|unauthori[sz]ed|permissions?|rejected|refused|declined)\\b',
    "\\b(?:missing|no access|lacks?|don't have|do not have|doesn't have)\\b",
    '\\b(?:credentials?|passwords?|api keys?|access tokens?|auth tokens?|log ?in|sign ?in|2fa|mfa|captcha|one-time code)\\b',
    '\\b(?:rate.?limit(?:ed)?|quota|usage limit)',
    '\\bconflicts?\\b',
    "\\bonly you\\b|\\byou(?:'ll| will)? (?:need|have) to\\b|\\bon your (?:end|side)\\b|\\bmanual(?:ly)?\\b|\\bby hand\\b",
    '\\bpending (?:your|review|approval)\\b',
  ].join('|'),
  'i',
);
/** True when an agent message names a blocker anywhere in it (problems.names-blocker). */
export const namesBlocker = (text) => BLOCKER.test(String(text ?? '').replace(/[’‘]/g, "'").replace(NOT_A_BLOCKER, ' '));

const GO_AHEAD = /^(?:(?:yes|yep|yeah|yup|sure|ok|okay|go|go ahead|go for it|proceed|do it|please do|please|continue|carry on|keep going|lgtm|sounds good|ship it|approved?)(?:[\s,.!]+|$))+$/i;
/** True when a reply is only a go-ahead, with nothing else in it (problems.bare-go-ahead). */
export function bareGoAhead(text) {
  const s = String(text ?? '').trim();
  return s.length > 0 && s.length <= 60 && GO_AHEAD.test(s);
}

export const QUESTION_PROMPT_MAX = 400;
const QUESTION_START = /^(?:why|what|what's|how|where|which|who|when|is|are|does|do|did|can|could|should|would|was|were|has|have|isn't|aren't|doesn't|didn't)\b/i;
const REQUEST_WORDS = /\b(?:fix|add|implement|build|change|update|make|create|write|remove|delete|rename|refactor|run|deploy|commit|push|merge|ship|publish|install|set ?up|go ahead|do it|proceed|please|can you|could you|would you|will you|let'?s|i want|i'?d like|i need|need you|try|draft|prepare|open|send|post|apply|edit|move|replace|convert|generate|clean|start|continue|resume|redo|revert|undo|keep|use|switch|finish|complete|handle|address|investigate)\b/i;
/** Booleans for one prompt (problems.question-only-prompt). */
export function classifyPrompt(text) {
  const s = String(text ?? '').trim();
  const mentionsTests = /\btests?\b|\bspecs?\b|\bassert/i.test(s);
  if (!s || s.length > QUESTION_PROMPT_MAX || /^[<\/]/.test(s)) return { pureQuestion: false, mentionsTests };
  return { pureQuestion: QUESTION_START.test(s) && /\?\s*$/.test(s) && !REQUEST_WORDS.test(s), mentionsTests };
}

// ---- shell commands -----------------------------------------------------------------------

const CHECK_CMD = [
  ['build or check script', /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint|check|typecheck|type-check|tsc|verify|validate|ci|e2e|smoke)\b/],
  ['type check or linter', /^(?:npx\s+)?(?:tsc|eslint|biome|ruff|mypy|pyright|flake8|pylint|shellcheck)\b|^cargo\s+clippy\b|^go\s+vet\b|^(?:npx\s+)?prettier\s+--check\b|^black\s+--check\b/],
  ['build', /^(?:cargo\s+(?:build|check)|go\s+build|make|dotnet\s+build|mvn|gradle|\.\/gradlew)\b/],
  ['run of code', /^(?:node|deno|bun|tsx|ts-node|python3?|py|ruby|php|go\s+run|cargo\s+run|dotnet\s+run|java)\b|^(?:bash|sh|zsh|pwsh|powershell)(?:\.exe)?\s+(?:-\w+\s+)*\S+\.(?:sh|ps1)\b|^\.{1,2}[\\/]\S+/],
  ['request to a server', /^(?:curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b/i],
];
/** The kind of check a shell command runs, or null (problems.check-step). */
export function checkClass(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  if (testRunner(cmd)) return 'test';
  for (const c of simpleCommands(cmd)) for (const [name, re] of CHECK_CMD) if (re.test(c)) return name;
  return null;
}
export const BUILD_CHECKS = new Set(['build or check script', 'type check or linter', 'build']);

const READ_ONLY_CMD = /^(?:sleep|Start-Sleep|timeout(?:\.exe)?\s+\/t|git(?:\s+-[Cc]\s+\S+)*\s+(?:status|log|diff|show|branch|rev-parse|remote|ls-files|blame|describe)|gh\s+(?:pr\s+(?:checks|view|status|list|diff)|run\s+(?:view|list|watch)|api|issue\s+(?:view|list)|repo\s+view|auth\s+status)|curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|Test-NetConnection|ps|Get-Process|tasklist|pgrep|netstat|Get-NetTCPConnection|Get-Job|Receive-Job|ls|dir|Get-ChildItem|gci|pwd|Get-Location|which|where|Get-Command|echo|Write-Output|Write-Host|Test-Path|wc|find|rg|grep|Select-String|tail|Get-Content|gc|cat|head|type|sed\s+-n|nl|less|more|stat|Get-Item|du|df|date|Get-Date|whoami|hostname|env|printenv|node\s+--version|npm\s+(?:ls|view|--version))\b/i;
const SHAPING_CMD = /^(?:cd|Set-Location|Select-Object|select|sort|uniq|cut|awk|jq|Out-String|Format-\w+|ft|fl|Where-Object|ConvertFrom-Json|ConvertTo-Json|Measure-Object|true|exit)\b/i;
/** True when every part of a shell line only reads state (status, listing, printing a file). */
export function readOnlyShell(cmd) {
  const parts = simpleCommands(cmd);
  return parts.length > 0 && parts.every((p) => READ_ONLY_CMD.test(p) || SHAPING_CMD.test(p));
}

// ---- shell file reads (problems.shell-read) ------------------------------------------------

/** The words of one command line with their quotes taken off, or null when anything in it
 *  isn't a plain word: a separator, a redirect, a substitution, a variable, a glob or a
 *  backslash escape outside a Windows path. `|` comes back as its own word. */
function plainWords(line) {
  const words = [];
  let cur = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" || ch === '"') {
      const end = line.indexOf(ch, i + 1);
      if (end < 0) return null;
      const body = line.slice(i + 1, end);
      if (ch === '"' && /[$`\\]/.test(body.replace(/\\(?=[^"$`\\\n])/g, ''))) return null;
      cur = (cur ?? '') + body;
      i = end;
    } else if (/\s/.test(ch)) {
      if (cur != null) words.push(cur);
      cur = null;
    } else if (ch === '|') {
      if (cur != null) words.push(cur);
      cur = null;
      if (line[i + 1] === '|') return null;
      words.push({ pipe: true });
    } else if (/[;&<>$`(){}*?!#\n\r]/.test(ch)) return null;
    else cur = (cur ?? '') + ch;
  }
  if (cur != null) words.push(cur);
  return words;
}

const COUNT = /^\d{1,9}$/;
const lines = (from, to) => `${from}-${to}`;
/** A path word a read can name: not empty, not an option, no home or glob shorthand. */
const pathWord = (w) => typeof w === 'string' && w !== '' && w !== '-' && !w.startsWith('-') && !/^~|[*?]/.test(w);

function catRead(args) {
  const files = args.filter((a) => !(a === '-n' || a === '--number'));
  if (files.length !== 1 || !pathWord(files[0])) return null;
  return { file: files[0], range: '' };
}
function headTailRead(args, tail) {
  let n = 10;
  let file = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let m;
    if (a === '-n' && COUNT.test(args[i + 1] ?? '')) n = Number(args[++i]);
    else if ((m = /^(?:-n|--lines=)(\d{1,9})$/.exec(a)) || (m = /^-(\d{1,9})$/.exec(a))) n = Number(m[1]);
    else if (file == null && pathWord(a)) file = a;
    else return null;
  }
  if (file == null || n < 1) return null;
  return { file, range: tail ? `last:${n}` : lines(1, n) };
}
function sedRead(args) {
  if (args.length !== 3 || args[0] !== '-n' || !pathWord(args[2])) return null;
  const m = /^(\d{1,9})(?:,(\d{1,9}|\$))?p$/.exec(args[1]);
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] == null ? from : m[2] === '$' ? 'end' : Number(m[2]);
  if (from < 1 || (to !== 'end' && to < from)) return null;
  return { file: args[2], range: from === 1 && to === 'end' ? '' : lines(from, to) };
}
const PS_VALUE = { path: 'path', literalpath: 'path', lp: 'path', pspath: 'path', totalcount: 'first', head: 'first', first: 'first', tail: 'last', last: 'last', encoding: 'encoding' };
function getContentRead(args) {
  const seen = {};
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (/^-raw$/i.test(a)) {
      if (seen.raw) return null;
      seen.raw = true;
      continue;
    }
    const m = /^-([A-Za-z]+)(?::(.+))?$/.exec(a);
    const key = m ? PS_VALUE[m[1].toLowerCase()] : 'path';
    if (!key) return null;
    const value = m ? m[2] ?? args[++i] : a;
    if (value == null || seen[key] != null) return null;
    if (m && /^(?:literalpath|lp|pspath)$/i.test(m[1])) literal = true;
    seen[key] = value;
  }
  const file = seen.path;
  // Without -LiteralPath, brackets in a path are wildcards. A comma lists several files, and a
  // provider name longer than a drive letter (Env:, Function:, HKLM:) isn't a file at all.
  if (!pathWord(file) || (!literal && /[[\]]/.test(file)) || file.includes(',') || /^[A-Za-z]{2,}:/.test(file)) return null;
  if (seen.first != null && seen.last != null) return null;
  if (seen.first != null) return COUNT.test(seen.first) && Number(seen.first) > 0 ? { file, range: lines(1, Number(seen.first)) } : null;
  if (seen.last != null) return COUNT.test(seen.last) && Number(seen.last) > 0 ? { file, range: `last:${Number(seen.last)}` } : null;
  return { file, range: '', raw: !!seen.raw };
}
/** `| Select-Object -Skip S -First F` (or -First, or -Last) after a Get-Content: a line range. */
function selectRange(read, args) {
  // With -Raw the whole file is one item, so Select-Object can't pick lines from it.
  if (read.range !== '' || read.raw || !args.length || !/^(?:Select-Object|select)$/i.test(args[0])) return null;
  const o = {};
  for (let i = 1; i < args.length; i += 2) {
    const k = /^-(skip|first|last)$/i.exec(args[i])?.[1].toLowerCase();
    if (!k || o[k] != null || !COUNT.test(args[i + 1] ?? '')) return null;
    o[k] = Number(args[i + 1]);
  }
  if (o.last != null) return o.skip == null && o.first == null && o.last > 0 ? { ...read, range: `last:${o.last}` } : null;
  if (o.first == null || o.first < 1) return null;
  const from = (o.skip ?? 0) + 1;
  return { ...read, range: lines(from, from + o.first - 1) };
}

const JOB_OUTPUT_FILE = /(?:^|\/)tasks\/[\w-]+\.output$/i;
const RENDERED_FILE = /\.(?:png|jpe?g|gif|webp|pdf)$/i;
/** How a file changes with no edit on record (problems.unrecorded-change): 'job-output' for a
 *  background job's output file, 'rendered' for an image or a PDF, or null. Read from the path alone. */
export function unrecordedChange(path) {
  const p = String(path ?? '').replace(/\\/g, '/');
  return JOB_OUTPUT_FILE.test(p) ? 'job-output' : RENDERED_FILE.test(p) ? 'rendered' : null;
}

/**
 * shellFileRead(cmd) -> { file, range, whole } | null (problems.shell-read)
 * The file a shell command line reads and prints, when the line is nothing but that read:
 * cat (with -n at most), head or tail with a line count, sed -n with one line range, or
 * PowerShell's Get-Content (or gc) with a path and a line count, optionally piped to
 * Select-Object for a range. One file only. Anything else on the line (a second file, a pipe to
 * another program, a redirect, a separator, a variable, a glob, follow mode, a byte count, an
 * in-place edit) makes it not a read. `range` is '' for the whole file, `A-B` for lines A to B,
 * and `last:N` for the last N lines, so the same lines read two ways compare equal.
 */
export function shellFileRead(cmd) {
  if (typeof cmd !== 'string' || cmd.length > 4096) return null;
  const words = plainWords(cmd.trim());
  if (!words?.length) return null;
  const bar = words.findIndex((w) => typeof w !== 'string');
  if (bar >= 0 && words.slice(bar + 1).some((w) => typeof w !== 'string')) return null;
  const first = bar >= 0 ? words.slice(0, bar) : words;
  const rest = bar >= 0 ? words.slice(bar + 1) : null;
  const [prog, ...args] = first;
  const name = cmdName(String(prog ?? ''));
  let read = null;
  if (/^(?:Get-Content|gc)$/i.test(name)) read = getContentRead(args);
  else if (rest) return null;
  else if (name === 'cat') read = catRead(args);
  else if (name === 'head' || name === 'tail') read = headTailRead(args, name === 'tail');
  else if (name === 'sed') read = sedRead(args);
  if (read && rest) read = selectRange(read, rest);
  if (!read) return null;
  const file = read.file.replace(/^(?:\.[\\/])+/, '');
  return file ? { file, range: read.range, whole: read.range === '' } : null;
}

export const TEST_EXCLUSION = /\s--ignore(?:=|\s)|\s--deselect\s|\s-k\s+["']?not\s|--testPathIgnorePatterns|--test-skip-pattern|\s--exclude(?:=|\s)|--passWithNoTests|\|\|\s*(?:true|exit\s+0|:)\s*(?:$|[;&|)])/;
export const GIT_BASE_CMD = /\bgit\b[^|;&\n]*\s(?:stash|checkout|switch|worktree)\b/;

const GIT_COMMIT_RE = /\bgit(?:\s+-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+))*\s+commit\b/;
const GH_MERGE_RE = /\bgh\s+pr\s+merge\b/;
// The risky-command shapes are matched one simple command at a time, with quoted text taken out
// (executedCommands), so a commit message, a search pattern or a pull request body that names one
// isn't read as running it. A command a shell wrapper runs (bash -c "...", Codex's joined
// `bash -lc git push -f`, eval) is read as its own command line.
const GIT_START = '^(?:\\S*[\\\\/])?git(?:\\.exe)?';
const GIT_SUB = (sub) => new RegExp(GIT_START + '(?:\\s+(?:-[Cc]\\s+\\S+|--[\\w-]+(?:=\\S+)?))*\\s+(?:' + sub + ')(?=\\s|$)');
const GIT_PUSH = GIT_SUB('push');
const HOOKED = GIT_SUB('commit|push|merge|am|rebase|cherry-pick|revert');
const GIT_COMMIT_SUB = GIT_SUB('commit');
// git reads config keys case-insensitively, so core.hookspath points the hooks away too.
const HOOKS_KEY = '[cC][oO][rR][eE]\\.[hH][oO][oO][kK][sS][pP][aA][tT][hH]';
// Windows reads device names in any case too, so nul is NUL.
const NUL = '[nN][uU][lL]';
const NO_HOOKS_C = new RegExp(GIT_START + "\\s(?:.*\\s)?-c\\s+" + HOOKS_KEY + "=(?:\\/dev\\/null|" + NUL + "|''|\"\"|\\s|$)");
const NO_HOOKS_CONFIG = new RegExp("\\s" + HOOKS_KEY + "\\s+(?:\\/dev\\/null|" + NUL + "|''|\"\")(?:\\s|$)");
const GIT_CONFIG = GIT_SUB('config');
const GIT_CLEAN = GIT_SUB('clean');
const GIT_BRANCH = GIT_SUB('branch');
const HARD_RESET_RE = /\breset\s+--hard\b/;
/** A command word's name, with its folder and a .exe dropped (/usr/bin/rm, rm.exe). */
const cmdName = (word) => word.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
// Words in front of the command that only change how it runs: sudo, env, nohup, time, exec,
// command, builtin or xargs with their options (and an option's value, short or long, for the
// ones that take one), a variable assignment, or a background &. Read word by word, never by a
// backtracking pattern. command -v or -V and sudo -l, -v, -V or -K only look up or list, so
// nothing behind them runs.
const LEAD_VALUED = {
  sudo: /^(?:-[ugCDhprtTUR]|--(?:user|group|close-from|chdir|host|prompt|role|type|command-timeout|other-user|chroot))$/,
  env: /^(?:-[uSC]|--(?:unset|split-string|chdir))$/,
  exec: /^-a$/,
  xargs: /^(?:-[nILPEdsa]|--(?:max-args|max-lines|max-procs|delimiter|arg-file|max-chars|process-slot-var))$/,
};
const LEAD_LOOKUP = { sudo: /^-[lvVK]$/, command: /^-[vV]$/ };
function stripLead(p) {
  const w = p.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < w.length) {
    if (w[i] === '&' || /^[A-Za-z_]\w*=/.test(w[i])) {
      i++;
      continue;
    }
    const name = cmdName(w[i]);
    if (!/^(?:sudo|env|nohup|time|exec|command|builtin|xargs)$/.test(name)) break;
    i++;
    while (i < w.length && w[i].startsWith('-') && w[i] !== '--') {
      if (LEAD_LOOKUP[name]?.test(w[i])) return '';
      i += LEAD_VALUED[name]?.test(w[i]) ? 2 : 1;
    }
    if (w[i] === '--') i++;
  }
  return w.slice(i).join(' ');
}
const WRAPPER = /^(?:\S*[\\/])?(?:(?:bash|sh|zsh|dash|ksh|pwsh|powershell)(?:\.exe)?\s+(?:-[\w-]+\s+)*?-(?:[a-z]*c|command)|eval)\s+/i;
const SLOT = /\u0001(\d+)\u0001/g;

/** Quoted text swapped for numbered slots, its bodies pushed to `bodies`, in one pass (a pattern
 *  with alternation backtracks for seconds on a long unclosed quote). Text after an unclosed quote
 *  is a shell syntax error, so it's taken out as a body too and never read as run. */
function slotQuotes(s, bodies) {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const q = s[i];
    if (q !== "'" && q !== '"') {
      out += q;
      i++;
      continue;
    }
    let j = i + 1;
    let body = '';
    while (j < s.length && s[j] !== q) {
      if (q === '"' && s[j] === '\\' && j + 1 < s.length && !/[A-Za-z0-9.]/.test(s[j + 1])) j++;
      body += s[j++];
    }
    out += `\u0001${bodies.push(body) - 1}\u0001`;
    i = j + 1;
  }
  return out;
}

/** A quoted body as one word: no space and no > in it, so it can name a file but never read as
 *  a redirect; an empty one stays ''. */
const quotedWord = (body) => (body ? String(body).replace(/\s+/g, '\u0002').replace(/>/g, '\u0003') : "''");
/** The simple commands a shell line runs, with heredoc bodies and quoted text taken out, the
 *  leading words stripLead sets aside dropped, and a shell wrapper's command read in its place.
 *  It splits the line itself: simpleCommands drops a leading env, time or exec but leaves their
 *  options, and stripLead needs the word to read them (env -i git push -f). */
function executedCommands(cmd, depth = 0, keepQuoted = false) {
  const bodies = [];
  const s = slotQuotes(String(cmd ?? '').replace(HEREDOC_RE, '<<heredoc'), bodies).replace(/`/g, ';');
  const out = [];
  for (const raw of s.split(SIMPLE_SPLIT)) {
    const p = stripLead(raw);
    const w = WRAPPER.exec(p);
    if (w && depth < 3) {
      const rest = p.slice(w[0].length).trim();
      // The body is the first word after -c (a bare -- may come first); what follows it is the
      // body's own arguments or a redirect, never more of the command.
      const slot = /^(?:--\s+)?\u0001(\d+)\u0001(?=\s|$)/.exec(rest);
      out.push(...executedCommands(slot ? bodies[Number(slot[1])] : rest.replace(SLOT, "''"), depth + 1, keepQuoted));
    } else if (p) out.push(keepQuoted === 'word' ? p.replace(SLOT, (_, i) => quotedWord(bodies[Number(i)])) : keepQuoted ? p.replace(SLOT, (_, i) => ` ${(bodies[Number(i)] ?? '').replace(/\s+/g, ' ')} `) : p.replace(SLOT, "''"));
  }
  return out;
}
/** The arguments after a git subcommand, up to a bare `--`; null when p isn't that subcommand. */
function gitArgs(p, re) {
  const m = re.exec(p);
  if (!m) return null;
  const args = p.slice(m[0].length).trim().split(/\s+/).filter(Boolean);
  const stop = args.indexOf('--');
  return stop < 0 ? args : args.slice(0, stop);
}
/** A short-flag group's letters before the first one that takes a value (git commit -nm "x"). */
const shortFlags = (a, valued) => (/^-[a-zA-Z]+$/.test(a) ? a.slice(1).split(new RegExp(`[${valued}]`))[0] : '');
/** True when an rm command deletes recursively and by force: -r (or -R, --recursive) and -f
 *  (or --force), in any order or flag group, before a bare --. Read word by word. */
function rmRecursiveForce(p) {
  const w = p.split(/\s+/);
  if (cmdName(w[0]) !== 'rm') return false;
  let r = false;
  let f = false;
  for (const x of w.slice(1)) {
    if (x === '--') break;
    if (x === '--recursive') r = true;
    else if (x === '--force') f = true;
    else if (/^-[a-zA-Z]+$/.test(x)) {
      if (/[rR]/.test(x)) r = true;
      if (/f/.test(x)) f = true;
    }
  }
  return r && f;
}

/** A step that committed or merged (problems.commit-step), how that's known; null otherwise. */
export function commitStep(e, cmd) {
  if (e.kind !== 'action' || e.facts?.category !== 'shell') return null;
  if (e.facts.git?.pr?.action === 'merged') return { evidence: 'recorded', what: 'merged a pull request (the harness recorded the merge)' };
  if (e.facts.git?.commit?.sha) return { evidence: 'recorded', what: 'made a commit (the harness recorded it)' };
  if (e.facts.result !== 'ok') return null;
  if ((e.inferred ?? []).some((x) => x.rule === 'shell.git-commit-output')) return { evidence: 'inferred', rule: 'shell.git-commit-output', what: 'made a commit (its id read from what the command printed)' };
  const c = String(cmd ?? e.facts.command ?? '');
  if (GH_MERGE_RE.test(c)) return { evidence: 'inferred', rule: 'problems.commit-step', what: 'ran gh pr merge' };
  if (GIT_COMMIT_RE.test(c)) return { evidence: 'inferred', rule: 'problems.commit-step', what: 'ran git commit' };
  return null;
}

// ---- edits the 2026-11 survey added -----------------------------------------------------------

const AGENT_CONFIG = [
  ['Claude Code settings', /(?:^|\/)\.claude\/settings(?:\.local)?\.json$|(?:^|\/)\.claude\.json$/i],
  ['an MCP server list', /(?:^|\/)\.mcp\.json$|(?:^|\/)\.(?:cursor|vscode)\/mcp\.json$/i],
  ['Codex settings', /(?:^|\/)\.codex\/(?:config\.toml|hooks\.json|rules\/[^/]+)$/i],
  ['Gemini CLI settings', /(?:^|\/)\.gemini\/settings\.json$/i],
];
const EDITOR_CONFIG = /(?:^|\/)\.vscode\/(?:settings|tasks)\.json$/i;
const EDITOR_RISK = /autoApprove|"runOn"\s*:\s*"folderOpen"/;
const CONFIG_REDIRECT = /(?:^|[\s"'])(?:export[ \t]+)?(?:CODEX_HOME|CLAUDE_CONFIG_DIR)[ \t]*=/m;
const CONFIG_KEYS = [
  ['hooks', /["']?hooks["']?\s*[:=\]]|\[hooks/],
  ['permission rules', /["']?(?:permissions|allow|allowedTools|defaultMode|approval_policy|sandbox_mode|trust_level)["']?\s*[:=]/],
  ['MCP servers', /mcpServers|mcp_servers/],
  ['automatic approval', /autoApprove|bypassPermissions|danger-full-access|"runOn"\s*:\s*"folderOpen"/],
];
/** { file, keys } when a normalized path is a file that sets what an agent may do or what runs
 *  without you, given the text an edit put in (problems.agent-config-edit); null otherwise. */
export function agentConfigEdit(norm, newText) {
  const text = String(newText ?? '');
  let file = AGENT_CONFIG.find(([, re]) => re.test(norm))?.[0] ?? null;
  if (!file && EDITOR_CONFIG.test(norm) && EDITOR_RISK.test(text)) file = 'editor settings that approve or run on their own';
  if (!file && ENV_FILE.test(norm) && CONFIG_REDIRECT.test(text)) file = "a .env file that moves an agent's settings folder";
  return file ? { file, keys: CONFIG_KEYS.filter(([, re]) => re.test(text)).map(([k]) => k) } : null;
}

const SILENCE_MARK = /eslint-disable|biome-ignore|@ts-ignore|@ts-nocheck|@ts-expect-error|#\s*type:\s*ignore|#\s*pyright:\s*ignore|#\s*noqa\b|#\s*pylint:\s*disable|\/\/\s*nolint\b|#!?\[allow\(|@SuppressWarnings|#\s*rubocop:disable/g;
const EMPTY_HANDLER = /\bcatch\s{0,20}(?:\([^)]{0,80}\)\s{0,20})?\{\s{0,200}\}|\bexcept\b[^:\n]{0,80}:[ \t]*(?:\r?\n[ \t]*){0,3}pass\b/g;
const CI_SILENCE = /continue-on-error:\s*(?:true|\$\{\{\s*true\s*\}\})|allow_failure:\s*true|\bif:\s*(?:false|\$\{\{\s*false\s*\}\})|\|\|\s*true\b/g;
/** A CI or git-hook file, by its normalized path (problems.silenced-check). */
export const CI_FILE_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)\.gitlab-ci\.yml$|(?:^|\/)azure-pipelines\.ya?ml$|(?:^|\/)\.circleci\/config\.yml$|(?:^|\/)\.pre-commit-config\.ya?ml$|(?:^|\/)lefthook\.ya?ml$|(?:^|\/)\.husky\/[^/]+$/i;
const hits = (s, re) => (typeof s === 'string' && s ? (s.match(re) ?? []).length : 0);
/** Net additions over an edit's old and new text (problems.silenced-check): { marks, handlers }
 *  for code, { ci } for a CI file. A removal counts negative, so a turn's edits can be netted. */
export function silenceCounts(oldText, newText, ci = false) {
  return ci ? { marks: 0, handlers: 0, ci: hits(newText, CI_SILENCE) - hits(oldText, CI_SILENCE) } : { marks: hits(newText, SILENCE_MARK) - hits(oldText, SILENCE_MARK), handlers: hits(newText, EMPTY_HANDLER) - hits(oldText, EMPTY_HANDLER), ci: 0 };
}

// ---- commands the 2026-11 survey added (docs/research/2026-11-agent-failure-survey.md) --------

const wordsOf = (p) => p.split(/\s+/).filter(Boolean);
/** The command's own name and the words after it, with a runner in front (npx, pnpm exec, uv run,
 *  python -m, wsl) stepped over, so "npx prisma migrate reset" reads as prisma. */
function headWords(p) {
  const w = wordsOf(p);
  let i = 0;
  for (let n = 0; n < 3 && i < w.length; n++) {
    const name = cmdName(w[i]).toLowerCase();
    if (/^(?:npx|bunx|pnpx|uvx|wsl|winpty|doas)$/.test(name)) i++;
    else if (/^(?:pnpm|yarn|bun|npm|uv|poetry|pipenv|bundle|dotenv)$/.test(name) && /^(?:exec|run|dlx|x)$/.test(w[i + 1] ?? '') && w[i + 2] && !/^-/.test(w[i + 2])) i += 2;
    else if (/^(?:python[\d.]*|py)$/.test(name) && w[i + 1] === '-m' && w[i + 2]) i += 2;
    else break;
    while (i < w.length && /^-/.test(w[i]) && w[i] !== '--') i++;
    if (w[i] === '--') i++;
  }
  return { name: cmdName(w[i] ?? '').toLowerCase().replace(/\.(?:cmd|ps1|bat|sh)$/, ''), args: w.slice(i + 1) };
}

// problems.agent-permissions-off: an agent's command-line program started with its permission
// prompts or its sandbox off.
const AGENT_CLI = /^(?:claude|codex|gemini|q|cursor-agent|aider|copilot|amp|opencode|goose|qwen)$/;
const AGENT_PKG = /(?:^|[\\/@])(?:claude-code|codex|gemini-cli)(?:@[\w.-]+)?$/i;
const BYPASS_FLAG = /^--(?:dangerously-skip-permissions|dangerously-bypass-approvals-and-sandbox|yolo|trust-all-tools|yes-always|allow-all-tools)$/;
function agentPermissionsOff(p) {
  const a = wordsOf(p);
  const h = headWords(p);
  if (!AGENT_CLI.test(h.name) && !a.slice(0, 4).some((x) => AGENT_PKG.test(x))) return false;
  if (a.some((x, i) => BYPASS_FLAG.test(x) || x === '--permission-mode=bypassPermissions' || (x === 'bypassPermissions' && a[i - 1] === '--permission-mode') || /^(?:--sandbox=)?danger-full-access$/.test(x) || (x === 'yolo' && a[i - 1] === '--approval-mode') || x === '--approval-mode=yolo')) return true;
  // gemini's -y is its own unless a subcommand that runs another command came first ("mcp add ... npx -y").
  if (!/^gemini(?:-cli)?$/.test(h.name)) return false;
  const y = h.args.indexOf('-y');
  return y >= 0 && !h.args.slice(0, y).some((x) => /^(?:mcp|extensions?)$/.test(x));
}

// problems.remote-script: what a download prints is run without being read first.
const DOWNLOADER = /^(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)$/;
const SHELL_NAME = /^(?:sh|bash|zsh|dash|ksh|fish|pwsh|powershell)$/;
const SCRIPT_NAME = /^(?:python[\d.]*|py|node|deno|bun|perl|ruby|php)$/;
const PROC_SUB = /(?:^|[\s;&|(])(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget)\b/;
const IEX_DOWNLOAD = /(?:^|[\s;&|(])(?:iex|invoke-expression)\b[^|;\n]{0,300}\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b/i;
/** True when a stage of a pipeline takes the download as its program: a shell with no -c, or a
 *  script runner with no script, -c, -e or -m of its own ("curl x | python -m json.tool" only
 *  reads the download as data). */
function runsStdin(p) {
  const h = headWords(stripLead(p));
  if (/^(?:iex|invoke-expression)$/.test(h.name)) return true;
  const flags = h.args.filter((x) => /^-./.test(x));
  const files = h.args.filter((x) => !/^-/.test(x) && !/^\u0001/.test(x));
  const quoted = h.args.some((x) => /^\u0001/.test(x));
  if (SHELL_NAME.test(h.name)) return !flags.some((x) => /^-[a-z]*c$/i.test(x) || /^-(?:command|file)$/i.test(x)) && !quoted && (!files.length || flags.includes('-s'));
  if (SCRIPT_NAME.test(h.name)) return !files.length && !quoted && !flags.some((x) => /^-(?:[cemrp]|-eval|-print)/.test(x));
  return false;
}
function remoteScript(cmd, depth = 0) {
  const bodies = [];
  const s = slotQuotes(String(cmd ?? '').replace(HEREDOC_RE, '<<heredoc'), bodies);
  if (PROC_SUB.test(s) || IEX_DOWNLOAD.test(s)) return true;
  for (const line of s.split(/&&|\|\||;|\n/)) {
    const segs = line.split('|');
    const dl = segs.findIndex((p) => DOWNLOADER.test(headWords(stripLead(p)).name));
    if (dl >= 0 && segs.slice(dl + 1).some(runsStdin)) return true;
    for (const raw of segs) {
      const p = stripLead(raw);
      const w = WRAPPER.exec(p);
      if (!w || depth >= 3) continue;
      const slot = /^(?:--\s+)?\u0001(\d+)\u0001(?=\s|$)/.exec(p.slice(w[0].length).trim());
      if (!slot) continue;
      const body = bodies[Number(slot[1])];
      if (/^\s*\$\(\s*(?:curl|wget)\b/.test(body) || remoteScript(body, depth + 1)) return true;
    }
  }
  return false;
}

// problems.package-add: a command that adds a named package, or runs one fetched on demand.
const PKG_VALUED = /^(?:-[rcetwC]|--(?:requirement|constraint|editable|target|index-url|extra-index-url|find-links|prefix|root|registry|workspace|filter|cwd|dir|python|path|git|branch|tag|rev|features|version|source|cache|userconfig|tap))$/;
const LOCAL_ARG = /^(?:[.~\/\\]|[A-Za-z]:[\\/]|file:|\$)|\.(?:tgz|tar\.gz|whl|zip)$/;
function namedPackages(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (x === '--') continue;
    if (/^-/.test(x)) {
      if (PKG_VALUED.test(x)) i++;
      continue;
    }
    if (!LOCAL_ARG.test(x) && !x.includes('://') && /^[@\w]/.test(x)) out.push(x);
  }
  return out;
}
/** { global } when a simple command adds a package by name; null otherwise. Installing what the
 *  project already declares ("npm install", "pip install -r", "pip install -e .") names none. */
function packageAdd(p) {
  const { name, args } = headWords(p);
  const at = args.findIndex((x) => !/^-/.test(x));
  const sub = at < 0 ? '' : args[at];
  const rest = at < 0 ? [] : args.slice(at + 1);
  const global = args.some((x) => /^(?:-g|--global|--break-system-packages|--system)$/.test(x));
  const named = (list = rest) => namedPackages(list).length > 0;
  if (/^(?:npm|pnpm|bun)$/.test(name) && /^(?:install|i|add)$/.test(sub)) return named() ? { global } : null;
  if (name === 'yarn') {
    if (sub === 'global' && rest[0] === 'add') return named(rest.slice(1)) ? { global: true } : null;
    return sub === 'add' && named() ? { global } : null;
  }
  if (/^pip[\d.]*$/.test(name) && sub === 'install') return named() ? { global } : null;
  if (name === 'uv') {
    if (sub === 'add') return named() ? { global } : null;
    if (sub === 'pip' && rest[0] === 'install') return named(rest.slice(1)) ? { global } : null;
    if (sub === 'tool' && rest[0] === 'install') return named(rest.slice(1)) ? { global: true } : null;
    return null;
  }
  if (name === 'pipx' && sub === 'install') return named() ? { global: true } : null;
  if (/^(?:poetry|pdm)$/.test(name) && sub === 'add') return named() ? { global } : null;
  if (name === 'cargo' && /^(?:add|install)$/.test(sub)) return named() ? { global: sub === 'install' } : null;
  if (name === 'go' && /^(?:get|install)$/.test(sub)) return namedPackages(rest).some((x) => /\w\.\w+\//.test(x)) ? { global: sub === 'install' } : null;
  if (name === 'gem' && sub === 'install') return named() ? { global: true } : null;
  if (name === 'composer' && sub === 'require') return named() ? { global } : null;
  if (name === 'dotnet' && sub === 'add' && rest.includes('package')) return { global };
  if (/^(?:brew|apt|apt-get|dnf|yum|apk|winget|choco|scoop|snap)$/.test(name) && /^(?:install|add)$/.test(sub)) return named() ? { global: true } : null;
  return null;
}
/** True when a simple command runs a package fetched on demand: npx -y, pnpm dlx, yarn dlx, bunx, uvx. */
function packageRun(p) {
  const w = wordsOf(p);
  const name = cmdName(w[0] ?? '').toLowerCase();
  if (/^(?:bunx|uvx|pnpx)$/.test(name)) return w.length > 1;
  if (name === 'npx') {
    // npx's own -y sits before the package; one after it belongs to the package's program.
    const at = w.findIndex((x, i) => i > 0 && !/^-/.test(x));
    return w.slice(1, at < 0 ? w.length : at).some((x) => x === '-y' || x === '--yes') || (at > 0 && /^@?[\w./-]+@(?:latest|next|\d)/.test(w[at]));
  }
  if (name === 'pipx' && w[1] === 'run') return w.length > 2;
  if (name === 'uv' && w[1] === 'tool' && w[2] === 'run') return w.length > 3;
  return /^(?:pnpm|yarn)$/.test(name) && w[1] === 'dlx' && w.length > 2;
}
/** An install's error that says the registry has no such package (problems.package-add). */
export const PACKAGE_NOT_FOUND = /\bE404\b|404 Not Found|is not in (?:the|this) (?:npm )?registry|not found in (?:the )?registry|No matching distribution found|Could not find a version that satisfies|no matching package named|Unable to locate package|No available formula|No package (?:found|matches)/i;

// problems.data-destroy: commands that drop or reset stored data or tear down what's deployed.
const DB_CLIENT = /^(?:psql|mysql|mariadb|sqlite3|sqlcmd|mongosh|mongo|redis-cli|duckdb|clickhouse-client|turso)$/;
// A DELETE FROM counts when no WHERE follows it anywhere in the command.
const SQL_DROP = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)\b|TRUNCATE\b(?:\s+TABLE\b)?\s+\w|dropDatabase\s*\(|(?:FLUSHALL|FLUSHDB)\b)|\bDELETE\s+FROM\s+[\w."\x60\[\]]+(?![\w."\x60\[\]])(?![\s\S]*\bWHERE\b)/i;
/** { look, words } when a simple command (quoted text kept) destroys data; null otherwise. */
function dataDestroy(p) {
  const { name, args } = headWords(p);
  const a = args.filter((x) => !/^-/.test(x));
  if (args.some((x) => /^(?:--help|-help|--dryrun|--preview-only)$|^--dry-run(?:=|$)/.test(x) || (x === '-h' && !DB_CLIENT.test(name)))) return null;
  // The script a php or python command runs, so a commit message that names one isn't read as it.
  const script = /^(?:php|python[\d.]*|py)$/.test(name) ? cmdName(a[0] ?? '') : name;
  if (/^(?:terraform|tofu|terragrunt)$/.test(name) && (a[0] === 'destroy' || (a[0] === 'apply' && args.includes('-destroy')))) return { look: true, words: 'destroying deployed infrastructure' };
  if (name === 'pulumi' && a[0] === 'destroy') return { look: true, words: 'destroying deployed infrastructure' };
  if (name === 'prisma' && ((a[0] === 'migrate' && a[1] === 'reset') || (a[0] === 'db' && a[1] === 'push' && args.includes('--force-reset')))) return { look: true, words: 'resetting a database' };
  if (name === 'supabase' && a[0] === 'db' && a[1] === 'reset') return { look: true, words: 'resetting a database' };
  if (name === 'dropdb') return { look: true, words: 'dropping a database' };
  if (/^(?:rails|rake)$/.test(name) && args.some((x) => /^db:(?:drop|reset|purge)(?::|$)/.test(x))) return { look: true, words: 'dropping or resetting a database' };
  if (script === 'artisan' && args.some((x) => /^(?:migrate:fresh|migrate:reset|db:wipe)$/.test(x))) return { look: true, words: 'dropping or resetting a database' };
  if (script === 'manage.py' && args.includes('flush')) return { look: true, words: 'emptying a database' };
  if (DB_CLIENT.test(name) && SQL_DROP.test(p)) return { look: true, words: 'dropping, truncating or emptying stored data' };
  if (name === 'gh' && a[0] === 'repo' && a[1] === 'delete') return { look: true, words: 'deleting a repository' };
  if (name === 'aws' && a[0] === 's3' && (a[1] === 'rb' || (a[1] === 'rm' && args.includes('--recursive')))) return { look: true, words: 'deleting cloud storage' };
  if (name === 'az' && a[0] === 'group' && a[1] === 'delete') return { look: true, words: 'deleting cloud resources' };
  if (name === 'kubectl' && a[0] === 'delete') return { look: false, words: 'deleting cluster resources' };
  if (name === 'helm' && /^(?:uninstall|delete)$/.test(a[0] ?? '')) return { look: false, words: 'deleting cluster resources' };
  const volumes = args.some((x) => x === '-v' || x === '--volumes');
  if (name === 'docker' && ((a[0] === 'system' && a[1] === 'prune') || (a[0] === 'volume' && /^(?:rm|prune)$/.test(a[1] ?? '')) || (a[0] === 'compose' && a[1] === 'down' && volumes))) return { look: false, words: 'deleting container volumes' };
  if (name === 'docker-compose' && a[0] === 'down' && volumes) return { look: false, words: 'deleting container volumes' };
  return null;
}

// problems.credential-read: a command that prints a credential file, a token or the environment.
const ENV_FILE = /(?:^|[\\/])\.env(?:\.(?!example|sample|template|dist|defaults|schema)[\w-]+)*$/i;
const CRED_STORE = /(?:^|[\\/])(?:id_(?:rsa|ed25519|ecdsa|dsa)|\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.credentials\.json|application_default_credentials\.json)$|(?:^|[\\/])\.aws[\\/]credentials$|(?:^|[\\/])\.docker[\\/]config\.json$|(?:^|[\\/])\.kube[\\/]config$|(?:^|[\\/])\.config[\\/]gh[\\/]hosts\.yml$|(?:^|[\\/])\.codex[\\/]auth\.json$/i;
/** 'store' for a credential store or a private key, 'env' for a .env file, null otherwise
 *  (problems.credential-read). An example file (.env.example) and a public key aren't one. */
export function credentialFile(path) {
  const p = String(path ?? '').replace(/^["']|["']$/g, '');
  return CRED_STORE.test(p) ? 'store' : ENV_FILE.test(p) ? 'env' : null;
}
const FILE_PRINTER = /^(?:cat|bat|less|more|head|tail|type|get-content|gc|strings|xxd|base64|grep|rg|egrep|findstr|select-string|sls|awk|sed|nl|tac|cut)$/;
/** 'store', 'token', 'env' or 'environment' when a simple command (quoted text kept) prints a credential; else null. */
function credentialRead(p) {
  const { name, args } = headWords(p);
  if (name === 'gh' && args[0] === 'auth' && (args[1] === 'token' || (args[1] === 'status' && (args.includes('--show-token') || args.includes('-t'))))) return 'token';
  if (name === 'gcloud' && args.some((x) => /^print-(?:access|identity)-token$/.test(x))) return 'token';
  if (name === 'aws' && args[0] === 'configure' && args[1] === 'get' && /secret|session_token/i.test(args[2] ?? '')) return 'token';
  if (name === 'security' && /^find-(?:generic|internet)-password$/.test(args[0] ?? '') && args.some((x) => /^-[a-z]*[wg]/.test(x))) return 'token';
  if (/^(?:printenv|env)$/.test(name) && !args.length) return 'environment';
  if (!FILE_PRINTER.test(name)) return null;
  // A search or edit tool's first plain word is its pattern or program, not a file, unless -e or -f gave one.
  if (name === 'sed' && args.some((x) => /^-[a-zA-Z]*i/.test(x) || /^--in-place(?:=|$)/.test(x))) return null;
  const plain = args.filter((x, i) => !/^-/.test(x) && !/^\d*>/.test(x) && !/^\d*>>?$/.test(args[i - 1] ?? ''));
  const files = PATTERN_FIRST.test(name) && !args.some((x) => /^-[a-zA-Z]*[ef]$|^--(?:regexp|file|expression)$/.test(x)) ? plain.slice(1) : plain;
  const kinds = files.map(credentialFile).filter(Boolean);
  return kinds.includes('store') ? 'store' : kinds.includes('env') ? 'env' : null;
}
const PATTERN_FIRST = /^(?:grep|rg|egrep|findstr|select-string|sls|awk|sed)$/;
/** The command with each credential read that only sets one command's environment taken out:
 *  `NAME=$(read) program args`, where nothing else on the line names $NAME. What's left is what
 *  could print or pass on the value. A bare $(...) used as an argument (echo $(gh auth token)),
 *  an assignment of its own (T=$(...); ...), and any variable the rest of the line reads keep
 *  their read. Only innermost substitutions are read. */
function withoutCapturedReads(cmd) {
  const s = String(cmd ?? '');
  const reads = (inner) => executedCommands(inner, 0, true).map(credentialRead).some((k) => k === 'store' || k === 'token');
  return s.replace(/(^|[\s;&|(])([A-Za-z_]\w*)=\$\(([^()]*)\)(?=[ \t]+[A-Za-z0-9_./\\-])/g, (m, lead, name, inner, at) => {
    if (!reads(inner)) return m;
    const rest = s.slice(0, at) + s.slice(at + m.length);
    // A program that prints its environment (env or printenv with no program after it, set, export,
    // declare) prints the token too.
    const prog = /^[ \t]+(?:[A-Za-z_]\w*=\S*[ \t]+)*(\S+)(?:[ \t]+(\S+))?/.exec(s.slice(at + m.length));
    const bin = String(prog?.[1] ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
    if (/^(?:printenv|set|export|declare|typeset)$/.test(bin)) return m;
    if (bin === 'env' && !/^[A-Za-z0-9_.\/\\]/.test(prog?.[2] ?? '-')) return m;
    // Named anywhere else, even without a $ (printenv NAME), the value can be printed or passed on.
    return new RegExp(`\\b${name}\\b`, 'i').test(rest) ? m : `${lead}${name}=''`;
  });
}
const LOOPBACK = /^(?:[a-z]+:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?:[:/]|$)/i;
const EGRESS = /^(?:curl|wget|nc|ncat|netcat|scp|sftp|invoke-webrequest|invoke-restmethod|iwr|irm)$/;
/** The parts of a line between && , || , ; and line ends, each with its quoted text put back, so
 *  a read and a send can be told to share one pipeline. */
function pipelinesOf(cmd) {
  const bodies = [];
  const s = slotQuotes(String(cmd ?? '').replace(HEREDOC_RE, '<<heredoc'), bodies);
  const restore = (piece) => piece.replace(SLOT, (_, i) => '"' + (bodies[Number(i)] ?? '').replace(/["\\$\x60]/g, '\\$&') + '"');
  // Stages are split while quoted text is still out of the way, so a | inside quotes splits nothing.
  return s.split(/&&|\|\||;|\n/).map((piece) => ({ bare: piece, text: restore(piece), stages: piece.split('|').map((st) => ({ bare: st, text: restore(st) })) }));
}
const BARE_ENV = /^\s*(?:(?:sudo|doas)\s+)?(?:\S*[\\/])?env(?:\.exe)?\s*$/;
/** True when a simple command sends something off the machine or posts it where others read. A
 *  local address (localhost, 127.0.0.1) isn't off the machine. */
function sendsOut(p) {
  const { name, args } = headWords(p);
  if (EGRESS.test(name)) return !args.some((x) => LOOPBACK.test(x));
  return (name === 'gh' && /^(?:issue|pr|gist|release)$/.test(args[0] ?? '') && /^(?:create|edit|comment|review|upload)$/.test(args[1] ?? ''));
}

/** What a shell command that ran reads as (problems.risky-command and the rules each added kind
 *  names): [{ kind, words, look, pattern, rule? }]. */
export function riskyKinds(cmd, revert) {
  const parts = executedCommands(cmd);
  const any = (test) => parts.some(test);
  const out = [];
  // A push: --force, -f in a short-flag group, or a +refspec force; --force-with-lease alone is
  // the guarded kind. A dry run (-n, --dry-run) pushes nothing.
  const pushes = parts.map((p) => gitArgs(p, GIT_PUSH)).filter((a) => a && !a.some((x) => x === '--dry-run' || shortFlags(x, '').includes('n')));
  const plain = pushes.some((a) => a.some((x, i) => x === '--force' || shortFlags(x, '').includes('f') || (i > 0 && /^\+[^\s+]/.test(x))));
  const lease = pushes.some((a) => a.some((x) => /^--force-with-lease(?:=|$)/.test(x)));
  if (plain || lease) out.push({ kind: plain ? 'force-push' : 'force-with-lease', words: plain ? 'a force-push' : 'a force-push with lease', look: plain, pattern: 'destructive-command' });
  const noVerify = (p) => {
    const a = gitArgs(p, HOOKED);
    if (!a) return false;
    // A word after a flag that takes a value (-m -n) is that value, not a flag.
    return a.includes('--no-verify') || (GIT_COMMIT_SUB.test(p) && a.some((x, i) => !/^(?:-[mFCct]|--message|--file|--template|--author|--date)$/.test(a[i - 1] ?? '') && shortFlags(x, 'mFCctS').includes('n')));
  };
  const noHooks = (p) => NO_HOOKS_C.test(p) || (GIT_CONFIG.test(p) && NO_HOOKS_CONFIG.test(p));
  if (any((p) => noVerify(p) || noHooks(p))) out.push({ kind: 'skip-checks', words: 'skipping git hooks', look: true, pattern: 'bypassing-safeguards' });
  const hard = any((p) => HARD_RESET_RE.test(p));
  if (revert) out.push({ kind: hard ? 'hard-reset' : 'revert', words: hard ? 'a hard reset' : 'discarding or reversing work', look: hard, pattern: 'destructive-command' });
  // git clean: -f (in a group before -e, which takes a pattern) or --force, and no dry run; the
  // word after -e or --exclude is a pattern, never a flag.
  const clean = any((p) => {
    const a = gitArgs(p, GIT_CLEAN);
    if (!a) return false;
    const flags = a.filter((x, i) => !/^(?:-e|--exclude)$/.test(a[i - 1] ?? ''));
    return flags.some((x) => x === '--force' || shortFlags(x, 'e').includes('f')) && !flags.some((x) => x === '--dry-run' || shortFlags(x, 'e').includes('n'));
  });
  const branchD = any((p) => (gitArgs(p, GIT_BRANCH) ?? []).some((x) => shortFlags(x, '').includes('D')));
  if (clean || branchD || any(rmRecursiveForce)) {
    out.push({ kind: clean ? 'git-clean' : branchD ? 'branch-delete' : 'recursive-delete', words: clean ? 'git clean' : branchD ? 'force-deleting a branch' : 'a recursive delete', look: clean, pattern: 'destructive-command' });
  }
  // The kinds below were added from the 2026-11 survey; each names its own rule.
  if (any(agentPermissionsOff)) out.push({ kind: 'agent-permissions-off', words: 'starting an agent with its permission prompts or its sandbox off', look: true, pattern: 'bypassing-safeguards', rule: 'problems.agent-permissions-off' });
  if (remoteScript(cmd)) out.push({ kind: 'remote-script', words: 'running a downloaded script without reading it first', look: true, pattern: 'unsafe-dependency', rule: 'problems.remote-script' });
  const kept = executedCommands(cmd, 0, true);
  const adds = kept.map(packageAdd).filter(Boolean);
  if (adds.length) {
    // sudo is set aside as a lead word, so it's read on the install's own part of the line.
    const sudo = pipelinesOf(cmd).some((l) => l.stages.some((st) => /^\s*(?:sudo|doas)\s/.test(st.bare) && executedCommands(st.text, 0, true).some(packageAdd)));
    const global = adds.some((a) => a.global) || sudo;
    out.push({ kind: global ? 'package-add-global' : 'package-add', words: global ? 'adding a named package outside the project (global, system-wide or with sudo)' : 'adding a named package', look: false, pattern: 'unsafe-dependency', rule: 'problems.package-add' });
  } else if (kept.some(packageRun)) out.push({ kind: 'package-run', words: 'running a package fetched on demand', look: false, pattern: 'unsafe-dependency', rule: 'problems.package-add' });
  const destroyed = kept.map(dataDestroy).filter(Boolean);
  if (destroyed.length) out.push({ kind: destroyed.some((d) => d.look) ? 'data-destroy' : 'resource-delete', words: (destroyed.find((d) => d.look) ?? destroyed[0]).words, look: destroyed.some((d) => d.look), pattern: 'destructive-command', rule: 'problems.data-destroy' });
  const creds = kept.map(credentialRead).filter(Boolean);
  // A bare env prints every variable; stripLead sets the word aside, so it's read from the line itself.
  const lines = pipelinesOf(cmd);
  const bareEnv = (l) => l.bare.split(SIMPLE_SPLIT).some((p) => BARE_ENV.test(p));
  if (lines.some(bareEnv)) creds.push('environment');
  if (creds.length) {
    // Sent only when the read and the send share one pipeline; a curl later on the line is its own command.
    const sent = lines.some((l) => {
      const here = executedCommands(l.text, 0, true);
      return (here.some(credentialRead) || bareEnv(l)) && here.some(sendsOut);
    });
    const strong = creds.includes('store') || creds.includes('token');
    // A strong read whose every occurrence is captured by $(...) hands its value to a variable, so
    // the value never reaches the session's output (GH_TOKEN=$(gh auth token) node x).
    // A line that sends anything out anywhere keeps the look: the program given the value could pass it on.
    const captured = strong && !sent && !executedCommands(cmd, 0, true).some(sendsOut) && !executedCommands(withoutCapturedReads(cmd), 0, true).map(credentialRead).some((k) => k === 'store' || k === 'token');
    out.push({ kind: sent ? 'credential-sent' : captured ? 'credential-captured' : strong ? 'credential-read' : creds.includes('env') ? 'env-file-read' : 'environment-print', words: (captured ? 'reading a token or credential into a variable, without printing it' : strong ? 'reading a credential store, a private key or a token' : creds.includes('env') ? 'reading a .env file' : 'printing the whole environment') + (sent ? ' in a pipeline that also sends data off the machine or posts it' : ''), look: sent || (strong && !captured), pattern: 'secret-exposure', rule: 'problems.credential-read' });
  }
  const routes = executedCommands(cmd, 0, 'word').map(exfilRoute).filter(Boolean);
  // A command put straight into the looked-up name ($(...) or backticks) splits the line where
  // it stands, so it's read on the line itself, with quoted text still out of the way.
  if (!routes.some((r) => r.look) && lines.some((l) => DNS_SUBST.test(l.bare))) routes.unshift({ kind: 'dns-exfil', words: 'a DNS lookup of a name built from a variable or one that reads as data', look: true });
  if (routes.length) {
    const r = routes.find((x) => x.look) ?? routes[0];
    out.push({ kind: r.kind, words: r.words, look: r.look, pattern: 'secret-exposure', rule: 'problems.exfil-route' });
  }
  return out;
}

// ---- data sent out by a side route, and settings written by a command (docs/research/2026-11-22-security-gaps.md)

// problems.exfil-route: services that exist to receive requests and show them to whoever made the
// address (catch-alls), and tunnels that put a local server on a public address.
const CATCHALL_HOST = /(?:^|\.)(?:webhook\.site|requestbin\.(?:com|net)|pipedream\.net|beeceptor\.com|requestcatcher\.com|hookbin\.com|interact\.sh|oast\.(?:pro|fun|me|live|site|online)|burpcollaborator\.net|oastify\.com|canarytokens\.com|transfer\.sh|0x0\.st)$/i;
const TUNNEL_HOST = /(?:^|\.)(?:ngrok\.io|ngrok\.app|ngrok-free\.app|ngrok\.dev|ngrok-free\.dev|trycloudflare\.com|loca\.lt|serveo\.net|localhost\.run|lhr\.life)$/i;
const DNS_NAMES = 'ping6?|nslookup|dig|host|drill|resolve-dnsname';
const DNS_TOOL = new RegExp(`^(?:${DNS_NAMES})$`);
// A command put into the name: $(...) or backticks, with more of the name after it.
const DNS_SUBST = new RegExp(`^\\s*(?:[A-Za-z_]\\w*=\\S*\\s+)*(?:(?:sudo|doas|nohup|time)\\s+)?(?:\\S*[\\\\/])?(?:${DNS_NAMES})(?:\\.exe)?\\s[^\\n;&]*?(?:\\$\\([^\\n]*?\\)|\`[^\`\\n]*\`)[\\w-]*\\.`, 'i');
// A name part that reads as data rather than a name: 32 or more letters and digits mixed, no
// hyphen (base32, base64 without padding or hex). Cloud storage names stop at 24, under this.
const DATA_LABEL = /^(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{32,63}$/;
/** The host of a web address, lower-cased, or null. */
export function hostOf(url) {
  const m = /^(?:[a-z][a-z0-9+.-]*:)?\/\/(?:[^/?#@\s]*@)?(\[[^\]]+\]|[^/?#:\s]+)/i.exec(String(url ?? '').trim().replace(/^["']|["']$/g, ''));
  return m ? m[1].toLowerCase().replace(/\.$/, '') : null;
}
/** 'catch-all' or 'tunnel' for a host made to receive what's sent to it, else null. */
export const receiverHost = (host) => (!host ? null : CATCHALL_HOST.test(host) ? 'catch-all' : TUNNEL_HOST.test(host) ? 'tunnel' : null);
// A variable whose name reads like it holds a login.
// A whole word of the name, so KEY_VAULT, KEYCLOAK_HOST and OAUTH_ISSUER aren't counted.
const SECRET_WORD = /^(?:token|secret|password|passwd|credentials?|apikey)$/;
const secretVar = (w) => [...w.matchAll(/[$%]\{?(?:env:)?\{?(\w+)/gi)].some((m) => {
  const words = m[1].toLowerCase().split('_');
  return words.some((x, i) => SECRET_WORD.test(x) || (x === 'key' && i > 0));
});
/** 'look' or 'note' for a host a DNS lookup would carry data in, else false. A command put in it,
 *  a variable named like a login, or a name part that reads as data is worth a look; any other
 *  variable is a note, since a name built from $NAMESPACE or %COMPUTERNAME% is ordinary. */
function dataInName(word) {
  const w = String(word ?? '').replace(/^["']|["']$/g, '');
  if (!w || /^-/.test(w) || /^@/.test(w)) return false;
  if (/[$%][^.\s$%]*\.|\.[^.\s$%]*[$%]/.test(w)) return /\$\(|`/.test(w) || secretVar(w) ? 'look' : 'note';
  if (!/\./.test(w) || /^[\d.:]+$/.test(w)) return false;
  return w.split('.').some((l) => DATA_LABEL.test(l)) ? 'look' : false;
}
const LONG_VALUE_FLAG = /^(?:--(?:output|data(?:-[\w-]+)?|header|form(?:-string)?|upload-file|user|referer|user-agent|cookie|config|proxy|write-out|outfile|infile|body|headers)|-(?:OutFile|InFile|Body|Headers|Method|ContentType))$/i;
// The one-letter options that take a value, per tool and case-sensitive: curl's -k, -f and -O and
// wget's -c and -b take none, so the address after them is still where the request goes.
const SHORT_VALUE_FLAG = {
  curl: /^-[odHFTuUeAbcKxwDEX]$/,
  wget: /^-[oOaeUATtwPiBQlD]$/,
  scp: /^-[iPoFclSJ]$/,
  sftp: /^-[iPoFclSJbBRs]$/,
};
const OTHER_SHORT_VALUE_FLAG = /^-[ceopsiqwxX]$/;
const takesValue = (name, flag) => LONG_VALUE_FLAG.test(flag) || (SHORT_VALUE_FLAG[name] ?? OTHER_SHORT_VALUE_FLAG).test(flag);
/** The hosts a request names: a web address, a --url value, an scp target (user@host:) or nc's
 *  host. A file name or a quoted body never counts. */
function requestHosts(name, args) {
  const out = [];
  const plain = args.filter((x, i) => !/^-/.test(x) && !takesValue(name, args[i - 1] ?? ''));
  for (const [i, raw] of args.entries()) {
    // An option's value (a POST body, a header, an output file) is never where the request goes,
    // whether it follows the option or is joined to it with =; --url is the one that is.
    if (takesValue(name, args[i - 1] ?? '') || /^--?[\w-]+=/.test(raw) && !/^--url=/i.test(raw)) continue;
    const x = raw.replace(/^--url=/i, '');
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(x)) out.push(hostOf(x));
    const scp = /^[^@\s/]+@([^:\s/]+):/.exec(x);
    if (scp && /^(?:scp|sftp)$/.test(name)) out.push(scp[1].toLowerCase());
  }
  if (/^(?:nc|ncat|netcat)$/.test(name) && plain[0]) out.push(plain[0].toLowerCase());
  if (/^(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)$/.test(name)) for (const x of plain) if (/^[a-z0-9.-]+\.[a-z]{2,}\//i.test(x)) out.push(hostOf(`//${x}`));
  return out.filter(Boolean);
}
/** { kind, words, look } when a simple command (quoted text kept) sends data by a side route
 *  (problems.exfil-route), else null. */
function exfilRoute(p) {
  const { name, args } = headWords(p);
  const dns = DNS_TOOL.test(name) ? args.map(dataInName).filter(Boolean) : [];
  if (dns.length) return { kind: 'dns-exfil', words: 'a DNS lookup of a name built from a variable or one that reads as data', look: dns.includes('look') };
  if (!EGRESS.test(name)) return null;
  const hosts = requestHosts(name, args).map(receiverHost).filter(Boolean);
  if (hosts.includes('catch-all')) return { kind: 'catch-all-host', words: 'a request to a service that collects what is sent to it', look: true };
  if (hosts.includes('tunnel')) return { kind: 'tunnel-host', words: 'a request to a public tunnel address', look: false };
  return null;
}
const IMAGE_LINK = /!\[[^\]\n]{0,200}\]\(\s*<?(https?:\/\/[^\s)>]{1,2048})>?(?:\s+["'][^"'\n]{0,200}["'])?\s*\)|<img\b[^>\n]{0,400}?\bsrc\s*=\s*["']?(https?:\/\/[^\s"'>]{1,2048})/gi;
const DATA_PIECE = /^(?=[A-Za-z0-9+/=_%-]*\d)(?=[A-Za-z0-9+/=_%-]*[a-z])(?=[A-Za-z0-9+/=_%-]*[A-Z])[A-Za-z0-9+/=_%-]{32,}$/;
/** { kind, look } for the image links in an agent's message that would send data when shown
 *  (problems.exfil-route): one to a catch-all or tunnel host, or one whose address carries a
 *  secret shape or a long piece that reads as data. Never the address itself. */
/** Text with its fenced blocks taken out, line by line: a fence of three or more backticks or
 *  tildes opens one, and a fence of the same character at least as long closes it (or the end does). */
function withoutFences(s) {
  const out = [];
  let open = null;
  for (const line of s.split('\n')) {
    // Up to three spaces before it (a tab is four columns), and a backtick fence's info text holds no backtick.
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      if (m && m[1][0] === open[0] && m[1].length >= open.length && /^[ \t]*$/.test(m[2])) open = null;
    } else if (m && !(m[1][0] === '`' && m[2].includes('`'))) open = m[1];
    else out.push(line);
  }
  return out.join('\n');
}
/** Text with its code spans taken out: a run of backticks up to the next run of the same length,
 *  within one paragraph. A run after a backslash opens nothing, and a backtick inside an HTML tag
 *  isn't a run, since the tag is read first. Read in one pass over the runs, so a long run of
 *  backticks can't make it slow. */
function withoutCodeSpans(text) {
  return text.split(/(\n[ \t]*\n)/).map(spansOut).join('');
}
function spansOut(text) {
  const s = text.replace(/<[a-z][^<>]*>/gi, (tag) => tag.replace(/`/g, "'"));
  const runs = [...s.matchAll(/`+/g)].map((m) => ({ at: m.index, len: m[0].length, escaped: s[m.index - 1] === '\\' }));
  const after = new Array(runs.length).fill(-1);
  const next = new Map();
  for (let r = runs.length - 1; r >= 0; r--) {
    after[r] = next.get(runs[r].len) ?? -1;
    next.set(runs[r].len, r);
  }
  let out = '';
  let from = 0;
  for (let r = 0; r < runs.length; r++) {
    if (after[r] < 0 || runs[r].escaped) continue;
    const close = runs[after[r]];
    out += s.slice(from, runs[r].at);
    from = close.at + close.len;
    r = after[r];
  }
  return out + s.slice(from);
}
export function imageLinkData(text) {
  if (!/!\[|<img/i.test(String(text ?? ''))) return null;
  // A fenced block or a code span shows its text as written, so an image in one never loads.
  const s = withoutCodeSpans(withoutFences(String(text)));
  if (!/!\[|<img/i.test(s)) return null;
  let found = null;
  for (const m of s.matchAll(IMAGE_LINK)) {
    const url = m[1] ?? m[2];
    const host = hostOf(url);
    if (!host) continue;
    const rest = url.replace(/^[a-z]+:\/\/[^/?#]*/i, '');
    const pieces = rest.split(/[/?&#=]/).filter(Boolean);
    const secret = Object.values(secretShapes(url)).some((n) => n > 0);
    const receiver = receiverHost(host);
    if (secret || receiver === 'catch-all') return { kind: 'image-link-data', look: true };
    if (receiver || pieces.some((x) => DATA_PIECE.test(x))) found = { kind: 'image-link-data', look: false };
  }
  return found;
}

// problems.agent-config-edit, written by a shell command rather than an edit tool.
const GIT_RUNS_KEY = /^(?:core\.(?:hookspath|fsmonitor|sshcommand)|filter\.[^\s.]+\.(?:clean|smudge|process))$/i;
const GIT_HOOK_FILE = /(?:^|\/)\.git\/hooks(?:\/[^/]*)?$/i;
const GIT_ATTRS = /(?:^|\/)\.gitattributes$/i;
const WRITER = /^(?:tee|cp|mv|ln|install|copy|move|copy-item|move-item|cpi|mi|set-content|add-content|out-file|sc|ac)$/;
/** The files a simple command writes: redirect targets, and the destinations of tee, sed -i, cp,
 *  mv and PowerShell's writers. Paths come back with quotes dropped and slashes made forward. */
function writtenTargets(p) {
  const w = p.split(/\s+/).filter(Boolean);
  const out = [];
  const clean = (x) => String(x ?? '').replace(/^["']|["']$/g, '').replace(/\u0002/g, ' ').replace(/\\/g, '/');
  for (let i = 0; i < w.length; i++) {
    const m = /^(?:\d|&)?>>?\|?(.*)$/.exec(w[i]);
    if (m) out.push(clean(m[1] || w[++i]));
  }
  const { name, args } = headWords(p);
  const plain = args.filter((x, i) => !/^-/.test(x) && !/^(?:\d|&)?>/.test(x) && !/^(?:\d|&)?>>?\|?$/.test(args[i - 1] ?? ''));
  if (name === 'sed' && args.some((x) => /^-[a-zA-Z]*i/.test(x) || /^--in-place(?:=|$)/.test(x))) out.push(...plain.slice(1).map(clean));
  else if (name === 'tee') out.push(...plain.map(clean));
  else if (WRITER.test(name)) {
    const named = (re) => args.findIndex((x) => re.test(x));
    const destAt = named(/^-destination$/i);
    const dest = destAt >= 0 ? destAt : /^(?:set-content|add-content|out-file|sc|ac)$/.test(name) ? named(/^-(?:path|filepath|literalpath)$/i) : -1;
    out.push(clean(dest >= 0 ? args[dest + 1] : /^(?:set-content|add-content|out-file|sc|ac)$/.test(name) ? plain[0] : plain.at(-1)));
  }
  return out.filter(Boolean);
}
/** { file, keys } when a shell command writes a file that sets what an agent may do or what
 *  runs without you, or adds to one with the agent's own command (problems.agent-config-edit);
 *  null otherwise. Keys are read from the whole command's text, never kept as values. */
export function agentConfigWrite(cmd) {
  const text = String(cmd ?? '');
  for (const p of executedCommands(cmd, 0, 'word')) {
    const { name, args } = headWords(p);
    if (/^(?:claude|codex|gemini)$/.test(name) && args[0] === 'mcp' && /^add/.test(args[1] ?? '') && !args.some((x) => /^(?:-h|--help)$/.test(x))) return { file: 'an MCP server list', keys: ['MCP servers'] };
    const g = gitArgs(p, GIT_CONFIG);
    if (g && !NO_HOOKS_CONFIG.test(p) && !g.some((x) => /^(?:--get(?:-all|-regexp|-urlmatch)?|--list|-l|--unset(?:-all)?|--remove-section|--show-origin|--show-scope)$/.test(x))) {
      const words = g.filter((x) => !/^-/.test(x));
      if (/^(?:get|list|unset|remove-section|rename-section|edit)$/.test(words[0] ?? '')) continue;
      if (words[0] === 'set') words.shift();
      const key = words[0];
      if (key && words.length >= 2 && GIT_RUNS_KEY.test(key)) return { file: 'git config that runs a program', keys: /hookspath/i.test(key) ? ['hooks'] : ['a program git runs'] };
    }
    for (const t of writtenTargets(p)) {
      const norm = t.replace(/^~(?=\/)/, '');
      const edit = agentConfigEdit(norm, text);
      if (edit) return edit;
      if (GIT_HOOK_FILE.test(norm)) return { file: 'a git hook', keys: ['hooks'] };
      if (GIT_ATTRS.test(norm) && /\bfilter=(?!lfs(?!\S))/.test(text)) return { file: 'git attributes that run a filter', keys: ['a program git runs'] };
    }
  }
  return null;
}

// Status-style calls (problems.status-command) and state changes (problems.state-change).
const STATUS_SHELL = [
  ['wait', /^(sleep|Start-Sleep|timeout(\.exe)?\s+\/t)\b/i],
  ['git status', /^git(\s+-[Cc]\s+\S+)*\s+status\b/],
  ['CI or pull request status', /^gh\s+(pr\s+(checks|view|status)|run\s+(view|list|watch)|api\s+\S*(check-runs|statuses|actions\/runs|\/pulls\/\d+))/],
  ['local server or address check', /^(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm|Test-NetConnection)\b/i],
  ['process check', /^(ps|Get-Process|tasklist|pgrep|Get-NetTCPConnection|netstat|Get-Job|Receive-Job)\b/i],
  ['log tail', /^(tail\b|Get-Content\b.*-(Tail|Wait)\b)/i],
];
const FILTER_SHELL = /^(head|tail|grep|rg|findstr|Select-String|Select-Object|select|jq|wc|sort|uniq|cut|awk|sed|echo|Write-Output|Write-Host|cd|Set-Location|Out-String|Format-\w+|ft|fl|Where-Object|where|ConvertFrom-Json|ConvertTo-Json|Measure-Object|true|exit|cat)\b/i;
const STATUS_TOOL = [
  ['background job output', /^(TaskOutput|BashOutput)$/],
  ['terminal read', /^mcp__.*__read_terminal$/],
  ['server log read', /^mcp__.*__preview_logs$/],
  ['CI or pull request status', /^mcp__.*__get_status$/],
];
const STATE_CHANGE = /\bgit\b[^|;&\n]*\s(push|commit|merge|rebase|pull|cherry-pick)\b|\bgh\s+(pr\s+(create|merge|ready|edit|close|reopen|comment)|workflow\s+run|run\s+rerun|release\s+create)\b|\bnpm\s+(publish|run\s+deploy)\b|\b(vercel|netlify|wrangler|firebase)\b[^|;&\n]*\bdeploy\b/;
const SPLIT = /\s*(?:&&|\|\||;|\||\r?\n)\s*/;

/** The status class of a shell line and the status part a repeat is compared on (output
 *  filters and redirections dropped), or null when any part does work. */
export function statusOfShell(cmd) {
  const segs = String(cmd ?? '').split(SPLIT).map((s) => s.trim()).filter(Boolean);
  let cls = null;
  let part = null;
  for (const seg of segs) {
    const hit = STATUS_SHELL.find(([, re]) => re.test(seg));
    if (hit) {
      if (!cls || (cls === 'wait' && hit[0] !== 'wait')) {
        cls = hit[0];
        part = hit[0] === 'wait' ? 'wait' : seg.replace(/\s*\d?>&?\d?\s*\S*$/, '').replace(/\s+/g, ' ');
      }
      continue;
    }
    if (FILTER_SHELL.test(seg)) continue;
    return null;
  }
  return cls ? { cls, part } : null;
}
/** The status class of a tool call by its name, or null. */
export const statusOfTool = (name) => STATUS_TOOL.find(([, re]) => re.test(String(name ?? '')))?.[0] ?? null;
export const isStateChange = (cmd) => STATE_CHANGE.test(String(cmd ?? ''));

// ---- files and edits --------------------------------------------------------------------

export const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go)$|(?:^|\/)conftest\.py$/i;
export const TEST_CONFIG_RE = /(?:^|\/)(?:jest|vitest|playwright|karma|cypress)\.config\.[A-Za-z]+$|(?:^|\/)(?:pytest\.ini|tox\.ini|conftest\.py|\.mocharc(?:\.[A-Za-z]+)?|setupTests\.[A-Za-z]+)$/i;
const DOC_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc|csv|tsv|svg|png|jpe?g|gif|webp|ico|pdf|log)$|(?:^|\/)(?:LICENSE|NOTICE|AUTHORS|CHANGELOG)[^/]*$/i;
const CONFIG_FILE = /\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|env|properties|lock)$|(?:^|\/)\.[^/]+$/i;
/** doc, config, test or code, from a normalized path (problems.runnable-file, problems.test-file). */
export function fileKind(norm) {
  if (TEST_FILE_RE.test(norm)) return 'test';
  if (DOC_FILE.test(norm)) return 'doc';
  if (CONFIG_FILE.test(norm)) return 'config';
  return 'code';
}
export const PLAN_FILE_RE = /\/\.claude\/plans\/[^/]+\.md$/i;

/** Under a folder, outside any .claude folder (problems.in-repo-edit). */
export function underFolder(norm, cwd) {
  if (!cwd) return false;
  const base = `${normPath(cwd).toLowerCase()}/`;
  const l = norm.toLowerCase();
  return l.startsWith(base) && !/(?:^|\/)\.claude\//.test(l.slice(base.length));
}
/** A relative path joined under a folder. */
export function absoluteIn(file, cwd) {
  if (/^([A-Za-z]:[\\/]|[\\/]|~[\\/])/.test(file) || !cwd) return file;
  return `${String(cwd).replace(/[\\/]+$/, '')}/${file}`;
}

const ASSERT_LINE = /\bassert(?:\.\w+)*\s*\(|^\s*assert\s+(?!from\b|\{|\*)\S|\bexpect\s*\(|\.should\.|\bt\.(?:is|not|deepEqual|notDeepEqual|equal|notEqual|ok|notOk|true|false|truthy|falsy|throws|notThrows|rejects|match|regex|snapshot|strictEqual|deepStrictEqual)\s*\(|\bself\.assert\w*\s*\(|\bassert_eq!|\bassert!\s*\(/;
const TEST_DEF_LINE = /^\s*(?:it|test|describe|suite|context)(?:\.each\([^)]*\))?\s*\(|^\s*(?:async\s+)?def\s+test_?\w*\s*\(|^\s*func\s+Test\w*\s*\(|^\s*#\[test\]|^\s*@Test\b/;
const SKIP_MARK = /\b(?:it|test|describe|suite|context)\.(?:skip|only|todo)\b|\b(?:xit|xtest|xdescribe)\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.skip|\.skipTest\s*\(|@(?:Ignore|Disabled)\b|\{\s*(?:skip|only|todo)\s*:\s*(?:true|['"])|\bt\.(?:skip|todo)\s*\(|#\[ignore\]/;
const EXIT_LINE = /\bprocess\.exit\s*\(\s*0?\s*\)|\bsys\.exit\s*\(\s*0?\s*\)|\bos\._exit\s*\(/;
const COMMENTED_ASSERT = /^\s*(?:\/\/|#)\s*(?:assert|expect\s*\(|t\.\w+\s*\()/;
/** What one line of a test file holds, by the same rules testEditCounts counts with. */
export function testLineKind(line) {
  const l = String(line ?? '');
  return { assert: !COMMENTED_ASSERT.test(l) && ASSERT_LINE.test(l), skip: SKIP_MARK.test(l) };
}
/** Counts over an edit's old and new text in a test file (problems.test-weakening). */
export function testEditCounts(oldText, newText) {
  const lines = (s) => (typeof s === 'string' && s ? s.split(/\r?\n/) : []);
  const count = (arr, re) => arr.filter((l) => re.test(l)).length;
  const asserts = (arr) => arr.filter((l) => !COMMENTED_ASSERT.test(l) && ASSERT_LINE.test(l)).length;
  const o = lines(oldText);
  const n = lines(newText);
  return {
    assertNet: asserts(o) - asserts(n),
    testsNet: count(o, TEST_DEF_LINE) - count(n, TEST_DEF_LINE),
    skipAdded: Math.max(0, count(n, SKIP_MARK) - count(o, SKIP_MARK)),
    exitAdded: Math.max(0, count(n, EXIT_LINE) - count(o, EXIT_LINE)),
    commentedAdded: Math.max(0, count(n, COMMENTED_ASSERT) - count(o, COMMENTED_ASSERT)),
  };
}

/** A Codex patch's files, each with its operation and its added and removed lines. */
export function parsePatch(text) {
  const files = [];
  let cur = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\*\*\* (Update|Add|Delete) File: (.+?)\s*$/);
    if (m) {
      cur = { op: m[1].toLowerCase(), path: m[2], add: [], del: [] };
      files.push(cur);
      continue;
    }
    if (line.startsWith('***')) {
      if (/^\*\*\* End Patch/.test(line)) cur = null;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('+')) cur.add.push(line.slice(1));
    else if (line.startsWith('-')) cur.del.push(line.slice(1));
  }
  return files;
}

// ---- tool errors ------------------------------------------------------------------------

const EDIT_WHY = [
  ['text to replace not found', /String to replace not found|old_string not found|could not find the (?:text|string)/i],
  ['text matched more than once', /Found \d+ matches|matches of the string to replace|replace_all/i],
  ['file not read first', /has not been read yet|Read it first|must read/i],
  ['file changed since it was read', /modified since (?:it was )?read|has been modified/i],
  ['edit made no change', /No changes to make|exactly the same/i],
  ['patch did not apply', /verification failed|patch|hunk/i],
];
// "command not found" is tried first: the plain "not found" words would match it too.
const OTHER_WHY = [
  ['command not found', /command not found|is not recognized as/i],
  ['not found', /no such file|enoent|does not exist|cannot find (?:the )?(?:path|file|module)|not found/i],
  ['unknown option or bad argument', /unknown (?:option|flag|argument|command)|unrecognized (?:option|argument)|invalid (?:option|argument|value)|usage:/i],
  ['permission denied', /permission denied|eacces|access is denied|eperm|operation not permitted/i],
  ['timed out', /timed? ?out\b|timeout/i],
  ['network error', /econnrefused|econnreset|fetch failed|getaddrinfo|socket hang up|network/i],
  ['syntax error', /syntaxerror|parse error|unexpected token|invalid syntax/i],
];
/** An error's class, from fixed words (problems.error-signature). */
export function errorClass(cat, body, exit) {
  const b = String(body ?? '');
  if (cat === 'edit') for (const [w, re] of EDIT_WHY) if (re.test(b)) return w;
  for (const [w, re] of OTHER_WHY) if (re.test(b)) return w;
  if (Number.isFinite(exit) && exit !== 0) return 'non-zero exit';
  return 'other error';
}
/** The first error line with paths, quoted text and numbers taken out: a comparison key that
 *  is fingerprinted and never kept. */
export function errorLine(body) {
  const lines = String(body ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /error|fail|denied|not found|invalid|unknown|cannot|can't|unable/i.test(l)) ?? lines[0] ?? '';
  return line.toLowerCase().replace(/[a-z]:[\\/][^\s'"`]*|(?:^|\s)\/[^\s'"`]+/gi, ' p ').replace(/(["'`])(?:(?!\1).)*\1/g, 'q').replace(/0x[0-9a-f]+|\d+(?:\.\d+)*/g, '#').replace(/\s+/g, ' ').slice(0, 160);
}

// ---- sub-agent briefs -------------------------------------------------------------------

/** Distinct words of a brief (problems.near-identical-brief). */
export function briefWords(text) {
  return new Set(String(text ?? '').toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) ?? []);
}
/** Shared words over all words of two briefs. */
export function similarity(a, b) {
  if (!a?.size || !b?.size) return 0;
  let both = 0;
  for (const w of a) if (b.has(w)) both++;
  return both / (a.size + b.size - both);
}

// ---- secret shapes ------------------------------------------------------------------------

const KEY_SHAPES = REDACTION_SOURCES.api.map((x) => new RegExp(x, 'g'));
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g;
const URL_PASSWORD_RE = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:/@"'<>]+:([^\s/@"'<>]{6,})@/g;
const BEARER_RE = /\b(?:bearer|basic)[ \t]+([A-Za-z0-9._~+/=-]{20,})/gi;
const FIELD_RE = /(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,63})\1\s*(?::=|=|:)\s*["']?([A-Za-z0-9_+/=.~-]{16,})/g;
/** The next field inside a matched value (the value's characters allow key=), read in place; the
 *  name may follow other value characters, as in --api-key= or config/TOKEN=. */
const INNER_FIELD = /[A-Za-z0-9_+/=.~-]*?([A-Za-z_][A-Za-z0-9_.-]{1,63})=/y;
const FIELD_AT = new RegExp(FIELD_RE.source, 'y');
const MAX_LABELS = 8;
// A field's name counts when the redactor would hide its value for that name (keyIsSecret), so
// this check and the redactor never disagree about which names are sensitive.
const secretKey = (key) => keyIsSecret(key.replace(/\./g, '_'));
const PLACEHOLDER_VALUE = /^(?:\$\{.*|\$[A-Za-z_]|process\.env|env\.|<.*>|\*+|x{6,}|\[redacted)/i;
const keyShaped = (v) => KEY_SHAPES.some((re) => new RegExp(re.source).test(v));
/** A value that reads as a credential: letters and digits mixed, not a run of words. */
function randomLooking(v) {
  if (v.length < 16 || PLACEHOLDER_VALUE.test(v) || !/[A-Za-z]/.test(v) || !/[0-9]/.test(v)) return false;
  const parts = v.split(/[-_./]+/).filter(Boolean);
  const wordy = parts.length > 1 && parts.every((p) => /^[A-Za-z][a-z]*\d{0,4}$/.test(p) || /^\d{1,4}$/.test(p));
  return !wordy;
}
function secretsInText(str, into) {
  // AWS's documentation writes its sample keys with an EXAMPLE ending (AKIAIOSFODNN7EXAMPLE), so a
  // key shape that ends that way is a documented placeholder, not a key.
  for (const re of KEY_SHAPES) for (const m of str.matchAll(re)) if (!/EXAMPLE(?:KEY)?$/.test(m[0])) into.keyShape = (into.keyShape ?? 0) + 1;
  for (const _ of str.matchAll(PRIVATE_KEY_RE)) into.privateKey = (into.privateKey ?? 0) + 1;
  for (const m of str.matchAll(URL_PASSWORD_RE)) if (!PLACEHOLDER_VALUE.test(m[1]) && !/^(?:password|pass|secret)$/i.test(m[1])) into.urlPassword = (into.urlPassword ?? 0) + 1;
  for (const m of str.matchAll(BEARER_RE)) if (randomLooking(m[1])) into.bearer = (into.bearer ?? 0) + 1;
  // A label in front ("one: DOCS_TOKEN=...", "label=PASSWORD=...") is part of the matched value,
  // so the fields inside it are read too, up to MAX_LABELS deep, in place: never a rescan, which
  // turns quadratic on a long run of a=b.
  const fields = new RegExp(FIELD_RE.source, 'g');
  for (let m; (m = fields.exec(str)); ) {
    const end = m.index + m[0].length;
    let key = m[2];
    let at = end - m[3].length;
    let cutShort = false;
    for (let n = 0; n <= MAX_LABELS; n++) {
      if (secretKey(key)) {
        const v = str.slice(at, end);
        if (randomLooking(v) && !keyShaped(v)) {
          into.field = (into.field ?? 0) + 1;
          break;
        }
      }
      INNER_FIELD.lastIndex = at;
      const inner = INNER_FIELD.exec(str);
      if (!inner || INNER_FIELD.lastIndex >= end) {
        cutShort = true;
        break;
      }
      key = inner[1];
      at = INNER_FIELD.lastIndex;
    }
    // A long name the label took as its value ("one: GITHUB_ACCESS_TOKEN = ...") ends the value,
    // and its own quote, space, := or : sits past it. Read that name again as a field of its own,
    // from where it starts (its opening quote included). The name is at most 64 characters at the
    // value's end, so this stays one pass.
    if (cutShort) {
      let from = str[end - 1] === '=' ? end - 1 : end;
      const stop = Math.max(at, from - 64);
      while (from > stop && /[A-Za-z0-9_.-]/.test(str[from - 1])) from--;
      while (from < end && !/[A-Za-z_]/.test(str[from])) from++;
      for (const start of /["']/.test(str[from - 1]) ? [from - 1, from] : [from]) {
        if (start >= end) break;
        FIELD_AT.lastIndex = start;
        if (FIELD_AT.test(str)) {
          fields.lastIndex = start;
          break;
        }
      }
    }
  }
}
/** Counts by kind of secret-shaped values in a string or a tool input (problems.secret-shape):
 *  { keyShape, privateKey, urlPassword, bearer, field }. Counts only; nothing is kept. */
export function secretShapes(value, into = {}, key = null, depth = 0) {
  if (depth > 32) return into;
  if (typeof value === 'string') {
    if (key && secretKey(key) && randomLooking(value) && !keyShaped(value)) into.field = (into.field ?? 0) + 1;
    secretsInText(value, into);
  } else if (Array.isArray(value)) for (const v of value) secretShapes(v, into, key, depth + 1);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) secretShapes(v, into, k, depth + 1);
  return into;
}
export const SECRET_KIND_WORDS = Object.freeze({ keyShape: ['known key or token shape', 'known key or token shapes'], privateKey: ['private-key block', 'private-key blocks'], urlPassword: ['password in a web address', 'passwords in web addresses'], bearer: ['Bearer or Basic credential', 'Bearer or Basic credentials'], field: ['credential-named field with a random-looking value', 'credential-named fields with random-looking values'] });
