// A local check can recover while a wider verification question stays open.
// Keep the original observation intact and qualify only the reviewer-facing decision.
export function reviewDisposition(item) {
  if (item?.kind !== 'failed-recovery' || item.state !== 'recovered') return item;
  const partial = item.scope?.components === 'partial' || item.reason === 'later-pass-partial';
  const changed = item.scope?.revision === 'conflict' || item.reason === 'later-pass-revision-changed';
  if (!partial && !changed) return item;
  const note = partial
    ? 'A partial pass covered only the checks that ran' + (changed ? ' on a changed revision.' : '.')
    : 'The retry passed on a changed revision.';
  return { ...item, state: 'open', qualification: partial ? changed ? 'both' : 'partial' : 'changed',
    note, next: 'Verify the required checks on the intended revision before relying on this pass.' };
}
