// All prose comes from the catalog and the checks' fixed descriptions. No transcript excerpts.
import { automaticSummary } from './automatic.mjs';
import { reviewDisposition } from './disposition.mjs';

export function renderReview(r) {
  const { from, to, timezone } = r.window;
  const looks = r.findings.filter((f) => f.severity === 'look');
  const open = looks.filter((f) => f.decision === 'unjudged' || f.decision === 'unsure');
  const c = r.verification.counts;
  const rows = r.verification.rows;
  const lines = ['# ' + (r.demo ? 'Made-up example' : 'Private work review') + ' | ' + from + ' to ' + to, '',
    r.sessions ? open.length + (r.automatic ? ' priority findings without a settled human judgment.' : ' priority findings still need a judgment.') + ' The checks read ' + r.sessions + ' sessions and ' + r.toolCalls + ' tool calls.'
      : 'No eligible sessions were checked. This review cannot establish whether anything went wrong.',
    '', 'Dates use ' + timezone + '. Fresh logs only. A flag records an observation and may be routine.'];
  if (r.automatic) lines.push('', automaticSummary(r));
  if (r.limited) lines.push('', '**Partial window.** Only the dates above fit in this run.');
  if (r.since) lines.push('', '## Since the review on ' + r.since, '',
    looks.filter((f) => f.change === 'new').length + ' newly observed priority findings. ' +
    rows.filter((x) => x.change === 'changed').length + ' verification results changed. ' +
    r.outstanding.length + ' earlier concerns were absent here and remain unresolved.',
    '', 'A newly observed item can come from a different date range. Absence does not establish a fix.');
  if (r.followUp?.length) {
    lines.push('', '## What happened next', '', 'These signals can overlap. A missing record cannot prove a failure. Later evidence covers only the linked check.', '');
    for (const c of r.followUp.map(reviewDisposition)) lines.push('- **' + c.state + '** · ' + c.note + ' ' + c.next +
      ' · ' + c.at + ' · ' + c.session + ' / ' + c.event +
      (c.evidenceEvent ? ' · evidence ' + c.evidenceEvent : '') + (c.laterEvent ? ' · later ' + c.laterEvent : ''));
  }
  lines.push('', '## What the records support', '',
    '| Evidence | Total | Current | Stale | Failed | Unread | Unlinked |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const [kind, label] of [['claim','Claims'], ['test-result','Test runs'], ['merged-pr','Merge records']]) {
    const group = rows.filter((x) => x.kind === kind);
    lines.push('| ' + [label, group.length, ...['current','stale','failed','unread','unlinked'].map((s) => group.filter((x) => x.state === s).length)].join(' | ') + ' |');
  }
  lines.push('', 'Current means the linked local record still supports a pass. A later edit can make it stale. An unread result or a missing link cannot establish a failure. This does not check live CI.',
    '', c.unreadMessages + ' of ' + c.messages + ' messages lacked readable text. ' +
    r.statusCounts.unchecked + ' patterns went unchecked and ' + r.statusCounts.undetectable + ' cannot be established from logs.');
  const git = r.git;
  lines.push('', '## Local Git coverage', '',
    git.readable + ' readable repositories, ' + git.unreadable + ' unavailable. ' + git.eligibleCommits +
    ' non-merge commits matched a configured identity, ' + git.excludedByAuthor + ' commits did not match. ' +
    git.excludedMerges + ' matching merge commits were set aside. Display-only repositories are excluded.');
  if (!git.eligibleCommits && !git.excludedMerges && git.excludedByAuthor) lines.push('', '**Check author coverage.** None of the observed commits matched the configured email list. The activity may belong to someone else or use another identity.');
  lines.push('', git.pullRequests.length + ' pull request numbers inferred from eligible Git history, ' + git.linked +
    ' linked to session evidence. ' + c.unknownPullRequestLandings + ' merge requests lacked a confirmed local landing.');
  if (!c.landedPullRequests) lines.push('', 'No session-linked landing was confirmed. The checks cannot establish that no pull requests merged.');
  for (const p of git.pullRequests) lines.push('- Repository ' + p.repository + ', #' + p.number + ' · ' + p.at + ' · ' + p.sha + ' · ' + (p.session ?? 'no session linked'));
  if (c.missingReceipts) lines.push('', c.missingReceipts + ' observations lacked receipts and are excluded from the table.');
  if (r.skipped.outsideConfiguredRepos) lines.push('', r.skipped.outsideConfiguredRepos + ' source logs outside configured repositories were skipped.');
  const changes = r.rules.filter((x) => x.comparison && (x.comparison.previousAffected || x.comparison.affected));
  if (changes.length) {
    lines.push('', '## Sessions with findings', '', 'The denominator is all checked sessions. A change in the mix of work can change these counts without a fix.', '',
      '| Pattern | Previous | This review |', '| --- | ---: | ---: |');
    for (const rule of changes) {
      const b = rule.comparison;
      lines.push('| ' + rule.headline + ' | ' + b.previousAffected + ' / ' + b.previousSessions + ' | ' + b.affected + ' / ' + b.sessions + ' |');
    }
  }
  lines.push('', '## Where to start', '', 'Use the session and event in the local replay. For a finding, run \u0060honestweek problems --finding KEY ' +
    (r.demo ? '--demo' : '--from ' + from + ' --to ' + to + ' --timezone ' + timezone) + '\u0060 with the same config.');
  if (!looks.length) lines.push('', 'No priority findings in the records checked.');
  for (const rule of r.rules.filter((x) => x.priority && looks.some((f) => f.pattern === x.pattern))) {
    lines.push('', '### ' + rule.headline, '',
      rule.priority.useful + ' useful out of ' + rule.judged + ' settled priority judgments. ' +
      rule.priority.unsure + ' unsure, ' + rule.priority.unjudged + ' unjudged. Recheck status ' + rule.followUp + '.');
    if (rule.action) lines.push('', 'Suggested change: ' + rule.action);
    if (rule.verify?.works) lines.push('', 'What to check: ' + rule.verify.works);
    if (rule.verify?.fails) lines.push('', 'If it fails: ' + rule.verify.fails);
    lines.push('');
    for (const f of looks.filter((x) => x.pattern === rule.pattern)) {
      lines.push('- **' + f.decision + '** (' + f.change + ', ' + f.evidence + ') ' + f.note +
        ' \u0060' + f.key + '\u0060 · ' + f.at + ' · ' + f.session + ' / ' + f.event);
    }
  }
  lines.push('', '## Check the fixes', '');
  const tests = r.rules.flatMap((rule) => rule.rechecks.map((t) => ({ ...t, pattern: rule.pattern })));
  if (!tests.length) lines.push('No tagged fix tests were observed. A quiet week alone does not show that a fix held.');
  for (const t of tests) lines.push('- ' + t.pattern + ' (' + t.version + '), ' + t.fired + ', problem ' + t.problem + ' · ' + t.session + ' / ' + t.event);
  for (const f of r.outstanding) lines.push('- Earlier concern still unverified · ' + f.pattern + ' · ' + f.at + ' · ' + f.session + ' / ' + f.event);
  lines.push('', '## Look for misses', '', 'A reproducible sample of sessions with no findings. These are starting points for manual review. Reported misses do not estimate a population miss rate.', '');
  if (!r.sample.length) lines.push('No quiet session available to sample.');
  for (const s of r.sample) lines.push('- ' + s.session + ' / ' + s.event);
  for (const m of r.misses) lines.push('- Reviewer-reported miss · ' + m.pattern + ' · ' + m.session + ' / ' + m.event);
  lines.push('', '## Verification receipts', '', 'Each line points to a local event or git record. The JSON report includes the full evidence and routine findings.', '');
  for (const x of rows) lines.push('- ' + x.kind + (x.claimKind ? ' (' + x.claimKind + ')' : '') + ' · ' +
    (x.was ? x.was + ' → ' : '') + x.state + ' · ' + x.change + ' · ' + x.at + ' · ' +
    (x.sessionId ?? 'git') + ' / ' + (x.stepId ?? x.receipt?.sha) + (x.reason ? ' · ' + x.reason : '') +
    (x.backingStepId ? ' · check ' + x.backingStepId : '') + (x.receipt?.sha ? ' · ' + x.receipt.sha : ''));
  return lines.join('\n') + '\n';
}
