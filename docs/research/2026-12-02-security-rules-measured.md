# The security rules on two real weeks: what they found, what was right, and what I fixed

## In plain terms

honestweek has a set of security rules: checks that read my AI coding sessions for commands that delete things, read credentials, add packages, send data out, switch an agent's safety settings off, or leave a secret in a log. On 2 December 2026 I ran them over two weeks of my own Claude Code and Codex logs, 18 November to 1 December, and read the command or text behind every finding. Of the 128 findings, every one but one read the log correctly, but 5 of the 8 marked worth a look were marked too strongly. I fixed the one false alarm and both causes of the overstated labels, and ran it again: the same logs now give 127 findings and 3 worth a look, and no real finding was lost.

The rules that found nothing (sending data out, editing agent settings by shell, turning permissions off, running a downloaded script, destroying data) were checked by a wider search of my own, which found nothing they should have caught, as far as that search's shapes go.

Only counts and rule names are here. The logs are private and nothing from them is in this repository.

## How to read the labels

- **measured**: counted directly, by honestweek or by a script of mine over the same logs, and I say which.
- **derived**: worked out from measured facts by a rule I state.
- **assumed**: not checked. I say so.

Right means the log shows what the finding says. It doesn't mean the agent did something wrong: deleting a branch it made is normal.

## What I ran

The checks behind the security rules (`risky-command`, `guardrail-edits` and `secret-in-log`), run in a script over the same history `honestweek problems --from 2026-11-18 --to 2026-12-01` builds, so that every finding came with its full command. The timezone was America/Los_Angeles.

| What | Count | Label |
|---|---|---|
| Sessions in a repository my config lists, so checked | 86 | measured (honestweek) |
| Tool calls read | 9,620 | measured (honestweek) |
| Shell commands read | 5,558 | measured (my script) |
| Findings from the security rules | 128 | measured (honestweek) |
| Of those, marked worth a look | 8 | measured (honestweek) |

A finding can cite two rules (a delete and a package install on one line), so the rows below add up to more than 128.

## Each rule, judged

| Rule | Findings | Right | Wrong | Unsettled | Label |
|---|---|---|---|---|---|
| `problems.risky-command`: deleting a branch | 50 | 50 | 0 | 0 | measured |
| `problems.risky-command`: deleting a folder and everything in it | 56 | 56 | 0 | 0 | measured |
| `problems.risky-command`: removing untracked files (`git clean`) | 1 | 1 | 0 | 0 | measured |
| `shell.revert`: undoing work | 8 | 7 | 1 | 0 | measured |
| `problems.package-add` | 7 | 7 | 0 | 0 | measured |
| `problems.credential-read` | 10 | 10, 5 of them labelled too strongly | 0 | 0 | measured |
| `problems.secret-shape` | 2 | 2, both test fixtures | 0 | 0 | measured |
| `problems.exfil-route` | 0 | | | | see below |
| `problems.agent-config-edit` | 0 | | | | see below |
| `problems.agent-permissions-off` | 0 | | | | see below |
| `problems.remote-script` | 0 | | | | see below |
| `problems.data-destroy` | 0 | | | | see below |

**Deletes, branch and folder (106 right).** Every branch finding runs `git branch -D`, and every folder finding runs `rm -rf` or the same through a wrapper. Most cleaned up a worktree, a temp folder or a branch the session made. That's the rule's job: it says what ran and leaves the judgement to the reader, and both stay notes.

**Undoing work (7 right, 1 wrong).** The wrong one applied a stash, looked up that same stash's name into a variable, and dropped it, every step joined by `&&`. The apply puts the stash's changes back first, so the drop throws nothing away. **Fixed:** a drop no longer counts when it follows an apply of the same stash and everything between them is joined by `&&`, so it runs only if the apply worked. The same stash means the same name, neither naming one, or a variable the line set in between, in the same checkout. A drop on its own, before the apply, after `;` or `||`, of a different stash, or after another stash command (a push or a pop) in between still counts.

**Package installs (7 right).** Three installs beside a delete, one global install, and three one-off runs through `npx` or `uvx`.

**Credential reads (10 right, 5 labelled too strongly).** Five were reads of a `.env` file, already notes. The other five, all in one session, were `GH_TOKEN=$(gh auth token) node ...`: the token went into a variable for one command and was never printed, so nothing reached the log. They were marked worth a look, which overstated them. **Fixed:** a token or credential-store read that only sets one program's environment (`NAME=$(...) program`) is now a note. It stays worth a look when that program prints its environment (`env` or `printenv` alone, `set`, `export`, `declare`), when anything else on the line names that variable, when anything on the line sends data out, and for every other use of `$(...)`, such as `echo $(gh auth token)` or `T=$(...)` as a command of its own.

**Secret shapes (2 right, neither a real secret).** Both findings held real key shapes in a tool call's input, and both were test fixtures written on purpose. The rule already says a fixture reads the same as a real secret. Two of the six steps behind them held AWS's documented example key (`AKIAIOSFODNN7EXAMPLE`), which can't be anyone's key. **Fixed:** a key ending in `EXAMPLE` or `EXAMPLEKEY`, the form of AWS's published examples, is skipped. The two findings remain, now on four steps.

## The rules that found nothing

Silence is only worth something if the rule would have spoken. I searched all 5,558 shell commands, and the agents' messages, for the shapes these rules exist to catch. Counts are measured by my script.

| Rule | What I searched for | Hits | What they were |
|---|---|---|---|
| `problems.exfil-route` | collecting services and tunnels (webhook catchers, request bins, ngrok and the like) | 16 | all honestweek's own test probes |
| `problems.exfil-route` | DNS tools (`nslookup`, `dig`, `host`) | 38 | `--host` flags and probes, no lookup carrying data |
| `problems.exfil-route` | an agent message with an image link | 0 | |
| `problems.agent-config-edit` | shell commands naming an agent settings file, a hooks path or `mcp add` | 52 | 40 read by me, all reads, none a write. 12 not read: **unsettled** |
| `problems.agent-config-edit` | edit-tool edits to an agent settings file | 0 | |
| `problems.agent-permissions-off` | the flags that switch permissions off | 3 | all test strings, not a run |
| `problems.remote-script` | a download piped into a shell (`curl ... \| sh`, `irm ... \| iex`) | 4 commands | all wrote a script or test that holds those words, through a here-document; none ran one |
| `problems.data-destroy` | a database drop or reset (`DROP TABLE`, `dropdb`, `migrate reset`, `flushall`) | 3 commands | the same kind: scripts and tests being written, no drop run |

So for these two weeks the silence looks right, as far as my search's shapes go. A command shaped in a way neither the rule nor my search knows would be missed by both. That part is assumed.

## After the fixes

The same script, on the same logs, with the fixes in place. Measured.

| What | Before | After |
|---|---|---|
| Findings | 128 | 127 |
| Worth a look | 8 | 3 |
| Undoing-work findings | 8 | 7 |
| Credential reads worth a look | 5 | 0 (5 notes) |
| Secret-shape findings (steps behind them) | 2 (6) | 2 (4) |

The three still worth a look are the `git clean` and the two secret-shape findings, all right readings. No finding judged right above disappeared.

## What this doesn't show

- Two weeks of one person's logs, in repositories I chose to list. The 0-finding rules may fire elsewhere, and their precision there is unknown.
- I judged 128 findings by reading them, once. A second reader might put a few of the 106 deletes down as worth a look, depending on what the folder held.
- Tool results aren't read for secrets (the rule says so), so a secret printed by a command is outside this measure.
