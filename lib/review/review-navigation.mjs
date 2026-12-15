import { linkedFindings } from './linked.mjs';

// Rank only the first screen. Every underlying decision and queue stays separate.
export function reviewNavigation(report, automatic, paths) {
  const links = linkedFindings(report);
  const groups = [];
  const byKey = new Map();
  for (const { key } of automatic.rows) {
    const link = links[key];
    if (!link || byKey.has(key)) continue;
    const keys = link.keys.filter(k => automatic.byKey.has(k) && paths[k]);
    if (keys.length < 2) continue;
    const events = new Map();
    for (const member of keys) {
      for (const point of paths[member].timeline) {
        const prior = events.get(point.event);
        if (!prior) {
          events.set(point.event, { event: point.event, at: point.at, role: point.role, detail: point.detail });
        } else {
          prior.at ??= point.at;
          if (!prior.detail.includes(point.detail)) prior.detail += ' · ' + point.detail;
        }
      }
    }
    for (const member of keys) {
      const path = paths[member];
      const point = events.get(path.finding.event);
      if (point && path.context.pattern === 'test-tampering') {
        point.role = 'test edit';
        point.detail = path.finding.note;
      }
    }
    const timeline = [...events.values()].sort((a,b) => (a.at ?? '~').localeCompare(b.at ?? '~'));
    const group = { keys, reason: link.reason, timeline };
    groups.push(group);
    for (const member of keys) byKey.set(member, group);
  }
  const rank = new Map(['needs-review', 'confirmed', 'wrong', 'expected', 'informational'].map((v,i) => [v,i]));
  const queue = [...automatic.manual].sort((a, b) =>
    Number(b.finding.severity === 'look') - Number(a.finding.severity === 'look') ||
    (rank.get(a.disposition) ?? 9) - (rank.get(b.disposition) ?? 9) ||
    Number(byKey.has(b.key)) - Number(byKey.has(a.key)));
  const first = [], patterns = new Set(), covered = new Set();
  for (const row of queue) {
    const pattern = row.finding.pattern ?? row.key;
    if (patterns.has(pattern) || covered.has(row.key)) continue;
    first.push(row);
    patterns.add(pattern);
    for (const member of byKey.get(row.key)?.keys ?? []) covered.add(member);
    if (first.length === 5) break;
  }
  return { groups, byKey, first };
}

export const navigationStyle = `
.dialog-head{position:sticky;top:0;z-index:2;background:white;align-items:center}
.dialog-head button{min-width:44px;min-height:44px}
.dialog button:focus-visible{outline:3px solid var(--green);outline-offset:2px}
.linked-summary{padding:12px 14px;background:#eef6f2;border-radius:10px;margin:8px 0;overflow-wrap:anywhere}
.linked-summary ul{padding-left:18px;margin:6px 0}
.linked-summary li+li{margin-top:6px}
.linked-members,.decision-options{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0}
.linked-members button{max-width:100%;white-space:normal;overflow-wrap:anywhere;text-align:left}
.linked-members button[aria-pressed=true]{background:var(--green);color:white}
.decision-options{border:1px solid var(--line);border-radius:12px;padding:10px;min-width:0}
.decision-options legend{font-weight:bold}
.decision-options label{display:flex;align-items:center;gap:5px;padding:7px;border-radius:6px;cursor:pointer;background:#f5f5f0}
.decision-options label:has(:checked){background:#ddf3e9;color:var(--green)}
.decision-options input{width:auto;accent-color:var(--green);margin:0}
`;

// Keep the original selects authoritative so a change takes the same worksheet,
// repeat-group and unsaved-draft path as a decision made from the full queue.
export const navigationScript = String.raw`
  const linkedByKey = new Map();
  for (const group of data.linkedGroups ?? []) {
    for (const key of group.keys) linkedByKey.set(key, group);
  }
  const groupPicker = (body, group, key, source) => {
    const box = evidenceNode('div', '', 'linked-summary');
    box.append(evidenceNode('strong', group.keys.length + ' linked findings'));
    box.append(evidenceNode('p', group.reason));
    const choices = evidenceNode('div', '', 'linked-members');
    for (const [index, member] of group.keys.entries()) {
      const path = data.judgmentEvidence[member];
      const name = path.context.pattern === 'test-tampering' ? 'Test edit' :
        path.context.pattern === 'claim-contradicts-evidence' ? 'Completion claim' : path.context.pattern.replaceAll('-', ' ');
      const button = evidenceNode('button', (index + 1) + '. ' + name, 'button');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(member === key));
      button.addEventListener('click', () => {
        inspectJudgmentEvidence(member, source);
        body.querySelector('[aria-pressed="true"]')?.focus();
      });
      choices.append(button);
    }
    box.append(choices);
    body.append(box);
  };

  const decisionTools = (body, key) => {
    const select = all('[data-judgment]').find(el => el.dataset.key === key);
    if (!select) return;
    const field = evidenceNode('fieldset', '', 'decision-options');
    field.append(evidenceNode('legend', 'Your judgment for this finding only'));
    const terms = { useful: 'Worth attention', routine: 'Expected', wrong: 'Rule misread', unsure: 'Cannot tell', unjudged: 'No decision' };
    for (const option of select.options) {
      const label = evidenceNode('label', '');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = 'evidence-decision';
      input.value = option.value;
      input.checked = select.value === option.value;
      label.append(input, document.createTextNode(option.text + ' · ' + terms[option.value]));
      input.addEventListener('change', () => {
        if (!input.checked) return;
        select.value = input.value;
        select.dispatchEvent(new Event('change', { bubbles:true }));
        status.textContent = by('#resume-state')?.dataset.state === 'saved'
          ? 'No unsaved judgment edits.'
          : 'Unsaved judgment edits. Download a private checkpoint to resume later.';
      });
      field.append(label);
    }
    const status = evidenceNode('p', '');
    status.setAttribute('role','status');
    body.append(field, status);
    const saveCheckpoint = by('#download-resume');
    if (saveCheckpoint) {
      const checkpointHelp = evidenceNode('p', 'Download honestweek-review-checkpoint.json. To resume, reopen this report and use Resume from checkpoint in Judgments.');
      const save = evidenceNode('button', 'Download private checkpoint', 'button');
      save.type = 'button';
      save.addEventListener('click', () => {
        saveCheckpoint.click();
        status.textContent = by('#resume-state').dataset.state === 'download-requested'
          ? 'Download requested. Confirm honestweek-review-checkpoint.json is in your downloads. Reopen this report and use Resume from checkpoint in Judgments.'
          : by('#resume-state').textContent;
      });
      body.append(checkpointHelp, save);
    }
    const add = all('[data-handoff-add]').find(el => el.dataset.handoffAdd === key);
    if (add) {
      const send = evidenceNode('button','Add this finding to handoff','button');
      send.type = 'button';
      send.addEventListener('click', () => {
        dialog.addEventListener('close', () => {
          add.click();
          by('[data-handoff-download]')?.focus({preventScroll:true});
        }, { once:true });
        dialog.close();
      });
      body.append(send);
    }
  };
`;
