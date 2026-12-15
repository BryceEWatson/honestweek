// Resume controls for an automatic review dashboard. Checkpoints are inert JSON bound to
// one automatic snapshot. The browser keeps no durable state of its own and never changes
// automatic routing; a CLI rerun remains the only way to update report counts and exports.

const HEX_64 = /^[a-f0-9]{64}$/;

/** Markup for the private, automatic-review resume workflow. */
export function resumeControls(report) {
  const automatic = report?.automatic;
  if (automatic?.schema !== 'honestweek.automatic/1' || !HEX_64.test(automatic.snapshot ?? '')) return '';
  return `<div class="resume-controls" data-review-resume>
    <div><strong>Resume this review</strong><p>Download honestweek-review-checkpoint.json. To resume in a fresh browser, open this exact report, choose Resume from checkpoint and select that file. Keep using judgments.txt with the rerun command. Loading restores your choices here. Routing counts stay unchanged until you rerun the review.</p></div>
    <div class="worksheet-actions"><button class="button" type="button" id="download-resume">Download private checkpoint</button><button class="button" type="button" id="choose-resume">Resume from checkpoint</button><input id="import-resume" type="file" accept=".json,application/json" hidden></div>
    <p><strong id="resume-state" role="status" aria-live="polite">Saved in this report</strong><span id="resume-message"> No in-page judgment edits.</span></p>
    <p id="resume-summary" aria-live="polite" style="max-height:12rem;overflow:auto;overflow-wrap:anywhere"></p>
  </div>`;
}

/**
 * Insert this at the end of the dashboard's existing IIFE. It intentionally uses the
 * renderer's data, by, all and download helpers instead of persisting browser state.
 */
export const resumeScript = String.raw`
  const draftOverview = by('[data-draft-overview]');
  if (draftOverview) {
    const draftCount = by('[data-draft-overview-count]');
    const draftNote = by('[data-draft-overview-note]');
    const draftSelects = all('[data-judgment]');
    const draftSaved = new Map();
    const draftCurrent = new Map();
    const draftCards = new Map();
    let draftJudged = 0;
    let draftDifferences = 0;
    for (const card of all('[data-draft-shortlist-key]')) {
      const cards = draftCards.get(card.dataset.draftShortlistKey) ?? [];
      cards.push(card);
      draftCards.set(card.dataset.draftShortlistKey, cards);
    }
    for (const select of draftSelects) {
      if (draftCurrent.has(select.dataset.key)) continue;
      draftSaved.set(select.dataset.key, select.value);
      draftCurrent.set(select.dataset.key, select.value);
      if (select.value !== 'unjudged') draftJudged += 1;
    }
    const renderDraftCard = (key, decision) => {
      for (const card of draftCards.get(key) ?? []) {
        card.hidden = decision === 'unjudged';
        card.textContent = decision === 'unjudged' ? '' : 'Current draft: ' + decision;
        card.dataset.draftDecision = decision;
      }
    };
    const renderDraftOverview = () => {
      const total = draftCurrent.size;
      if (draftCount) draftCount.textContent = draftJudged + ' of ' + total + ' judged · ' + (total - draftJudged) + ' unjudged';
      if (draftNote) draftNote.textContent = (draftDifferences
        ? 'Current draft differs from the saved run. '
        : 'Current draft matches the saved run. ')
        + 'Saved run counts stay unchanged until you rerun the review.';
    };
    for (const [key, decision] of draftCurrent) renderDraftCard(key, decision);
    renderDraftOverview();
    for (const select of draftSelects) select.addEventListener('change', () => {
      const key = select.dataset.key;
      const prior = draftCurrent.get(key);
      const decision = select.value;
      if (prior === decision) return;
      if (prior === 'unjudged') draftJudged += 1;
      if (decision === 'unjudged') draftJudged -= 1;
      if (prior !== draftSaved.get(key)) draftDifferences -= 1;
      if (decision !== draftSaved.get(key)) draftDifferences += 1;
      draftCurrent.set(key, decision);
      renderDraftCard(key, decision);
      renderDraftOverview();
    });
  }

  const resumeRoot = by('[data-review-resume]');
  const resumeAutomatic = data.report && data.report.automatic;
  if (resumeRoot && resumeAutomatic && resumeAutomatic.schema === 'honestweek.automatic/1'
      && /^[a-f0-9]{64}$/.test(resumeAutomatic.snapshot || '')) {
    const resumeState = by('#resume-state');
    const resumeMessage = by('#resume-message');
    const resumeSummary = by('#resume-summary');
    const resumeInput = by('#import-resume');
    const resumeDecisions = new Set(['unjudged', 'useful', 'routine', 'wrong', 'unsure']);
    const resumeMaxBytes = Math.max(4096, Math.min(1024 * 1024, data.worksheetText.length * 4 + 4096));
    const resumeSelects = all('[data-judgment]');
    const resumeExpected = new Map(resumeSelects.map((select) => [select.dataset.key, select.dataset.version]));
    const resumeSaved = new Map(resumeSelects.map((select) => [select.dataset.key, select.value]));
    const resumeDirty = new Set();
    const template = String(data.worksheetText || '').split(/\r?\n/);
    const resumeOrder = String(data.worksheetText || '').split(/\r?\n/).flatMap((line) => {
      const parts = line.trim().split(/\s+/);
      return parts.length === 3 && resumeExpected.get(parts[0]) === parts[2] ? [parts[0]] : [];
    });
    let resumeRestoring = false;
    let draftChanged = false;
    let resumeCleanState = {
      state: 'saved', label: 'Saved in this report', message: 'No in-page judgment edits.',
    };

    const setResumeState = (state, label, message) => {
      resumeState.dataset.state = state;
      resumeState.textContent = label;
      resumeMessage.textContent = message ? ' ' + message : '';
    };

    const parseResumeWorksheet = (value) => {
      if (typeof value !== 'string' || value.length > resumeMaxBytes || resumeExpected.size !== resumeOrder.length
          || new Set(resumeOrder).size !== resumeOrder.length) throw new Error('invalid worksheet');
      const decisions = new Map();
      for (const sourceLine of value.split(/\r?\n/)) {
        const line = sourceLine.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        if (parts.length !== 3 || !resumeExpected.has(parts[0]) || resumeExpected.get(parts[0]) !== parts[2]
            || !resumeDecisions.has(parts[1]) || decisions.has(parts[0])) throw new Error('invalid worksheet row');
        decisions.set(parts[0], parts[1]);
      }
      if (decisions.size !== resumeExpected.size) throw new Error('incomplete worksheet');
      const lines = template.map(line => {
        const key = line.trim().split(/\s+/)[0];
        return decisions.has(key) ? key + ' ' + decisions.get(key) + ' ' + resumeExpected.get(key) : line;
      });
      return { decisions, text: lines.join('\n') };
    };

    const readResumeFile = async (file) => {
      if (!file || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > resumeMaxBytes
          || typeof file.text !== 'function') throw new Error('invalid file');
      const text = await file.text();
      if (typeof text !== 'string' || text.length > resumeMaxBytes) throw new Error('invalid file text');
      const value = JSON.parse(text);
      const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : [];
      if (keys.join(',') !== 'schema,snapshot,worksheet'
          || value.schema !== 'honestweek.review-checkpoint/1'
          || value.snapshot !== data.report.automatic.snapshot
          || typeof value.worksheet !== 'string') throw new Error('stale or invalid checkpoint');
      return parseResumeWorksheet(value.worksheet);
    };

    setResumeState(resumeCleanState.state, resumeCleanState.label, resumeCleanState.message);

    resumeSelects.forEach((select) => select.addEventListener('change', () => {
      if (!resumeRestoring) {
        if (select.value === resumeSaved.get(select.dataset.key)) resumeDirty.delete(select.dataset.key);
        else resumeDirty.add(select.dataset.key);
        draftChanged = resumeDirty.size > 0;
        if (resumeSummary) resumeSummary.textContent = '';
        if (draftChanged) {
          setResumeState('unsaved', 'Unsaved judgment edits', 'Download a checkpoint or judgments.txt before closing this page.');
        } else {
          setResumeState(resumeCleanState.state, resumeCleanState.label, resumeCleanState.message);
        }
      }
    }));

    by('#download-resume')?.addEventListener('click', () => {
      try {
        const parsed = parseResumeWorksheet(data.worksheetText);
        data.worksheetText = parsed.text;
        const checkpoint = {
          schema: 'honestweek.review-checkpoint/1',
          snapshot: data.report.automatic.snapshot,
          worksheet: parsed.text,
        };
        download(JSON.stringify(checkpoint, null, 2) + '\n', 'application/json;charset=utf-8', 'honestweek-review-checkpoint.json');
        setResumeState('download-requested', 'Download requested', 'Confirm the checkpoint appears in your downloads before closing this page.');
      } catch {
        setResumeState('error', 'Checkpoint was not saved', 'The worksheet no longer matches this automatic review.');
      }
    });

    by('#download-worksheet')?.addEventListener('click', () => {
      setResumeState('download-requested', 'Download requested', 'Confirm judgments.txt appears in your downloads, then use it with the existing rerun command.');
    });

    by('#choose-resume')?.addEventListener('click', () => resumeInput?.click());

    resumeInput?.addEventListener('change', async () => {
      const file = resumeInput.files && resumeInput.files[0];
      try {
        if (draftChanged
            && (typeof confirm !== 'function' || !confirm('Replace the unsaved judgment edits in this page with the selected checkpoint?'))) {
          resumeMessage.textContent = ' Unsaved judgments were not replaced.';
          return;
        }
        const restored = await readResumeFile(file);
        const changed = [];
        let unchanged = 0;
        let unjudged = 0;
        for (const select of resumeSelects) {
          const decision = restored.decisions.get(select.dataset.key);
          if (decision === 'unjudged') unjudged += 1;
          if (select.value === decision) unchanged += 1;
          else changed.push(select.dataset.key + ' → ' + decision);
        }
        resumeRestoring = true;
        for (const select of resumeSelects) {
          const decision = restored.decisions.get(select.dataset.key);
          if (select.value === decision) continue;
          select.value = decision;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        }
        data.worksheetText = restored.text;
        resumeSaved.clear();
        for (const [key, decision] of restored.decisions) resumeSaved.set(key, decision);
        resumeDirty.clear();
        draftChanged = false;
        const changeCount = changed.length;
        const summary = (changeCount
          ? changeCount + ' change' + (changeCount === 1 ? '' : 's') + ' restored: ' + changed.join(', ') + '.'
          : '0 changes restored.')
          + ' ' + unchanged + ' unchanged.'
          + ' ' + unjudged + ' currently unjudged.';
        if (resumeSummary) resumeSummary.textContent = summary;
        resumeCleanState = {
          state: 'saved',
          label: 'Checkpoint loaded',
          message: changeCount + ' change' + (changeCount === 1 ? '' : 's') + ' restored. Rerun the review to update routing counts and exports.',
        };
        setResumeState(resumeCleanState.state, resumeCleanState.label, resumeCleanState.message);
      } catch {
        if (resumeSummary) resumeSummary.textContent = '';
        setResumeState('error', 'Resume file could not be loaded',
          'Use a private checkpoint from this exact review. No judgments were changed.');
      } finally {
        resumeRestoring = false;
        if (resumeInput) resumeInput.value = '';
      }
    });
  }
`;
