// A second denominator independent of session nominations. The inferred PR number
// comes from git's subject convention. A merge command alone never proves a landing.
import { landedCommitsInWindow } from '../git.mjs';
import { letterHash } from '../replay/ids.mjs';

export function landingCoverage(config, history, verification, read = landedCommitsInWindow) {
  const { startT, endT } = history.window;
  const out = { readable: 0, unreadable: 0, eligibleCommits: 0, excludedByAuthor: 0, excludedMerges: 0, pullRequests: [] };
  const records = new Map();
  for (const row of verification.rows) {
    if (row.kind !== 'merged-pr' || !row.sessionId) continue;
    const label = history._sessionRepo(row.sessionId);
    if (label) records.set(JSON.stringify([label, row.pullRequest]), row);
  }
  for (const repo of config.repos) {
    if (!['featured', 'reference'].includes(repo.role)) continue;
    const root = repo.resolvedPath ?? repo.path;
    const answer = root && read(root, config.identity.authorEmails, new Date(startT).toISOString(),
      new Date(endT - 1).toISOString(), { includeCoverage: true });
    if (!answer) { out.unreadable++; continue; }
    out.readable++;
    out.excludedByAuthor += answer.excludedByAuthor;
    const earliest = new Map();
    for (const c of answer.commits) {
      if (c.isMerge) { out.excludedMerges++; continue; }
      out.eligibleCommits++;
      if (!Number.isSafeInteger(c.pr) || c.pr <= 0) continue;
      const prior = earliest.get(c.pr);
      if (!prior || Date.parse(c.landedISO) < Date.parse(prior.landedISO)) earliest.set(c.pr, c);
    }
    for (const [number, c] of earliest) {
      const match = records.get(JSON.stringify([repo.label, number]));
      const row = { repository: letterHash(repo.label), number, sha: c.sha,
        at: new Date(c.landedISO).toISOString(), evidence: 'inferred',
        session: match?.sessionId ?? null, event: match?.stepId ?? null };
      out.pullRequests.push(row);
    }
  }
  out.linked = out.pullRequests.filter((p) => p.session).length;
  return out;
}
