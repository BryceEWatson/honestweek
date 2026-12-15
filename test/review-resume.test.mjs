import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { resumeControls, resumeScript } from '../lib/review/resume.mjs';

const SNAPSHOT = 'a'.repeat(64);
const WORKSHEET = [
  '# Edit the middle word only. Keep the key and version.',
  '# useful = real and worth attention, routine = real but ordinary, wrong = misread, unsure = cannot tell',
  'pf-aaaaaaaaaaaa unjudged abcdefghijklmnopqrstuvwx',
  '# second finding',
  'pf-bbbbbbbbbbbb useful bbbbbbbbbbbbbbbbbbbbbbbb',
  '',
].join('\n');

class FakeElement {
  constructor(value = '') {
    this.value = value;
    this.textContent = '';
    this.dataset = {};
    this.files = [];
    this.listeners = new Map();
    this.hidden = false;
  }

  addEventListener(name, handler) {
    const handlers = this.listeners.get(name) ?? [];
    handlers.push(handler);
    this.listeners.set(name, handlers);
  }

  async emit(name) {
    const event = { type: name, target: this, currentTarget: this };
    for (const handler of this.listeners.get(name) ?? []) await handler(event);
  }

  dispatchEvent(event) {
    for (const handler of this.listeners.get(event.type) ?? []) handler({ ...event, target: this, currentTarget: this });
    return true;
  }

  closest() { return null; }
}

function harness({ confirmImport = true, extraUnchanged = 0 } = {}) {
  const elements = {
    '[data-review-resume]': new FakeElement(),
    '#download-resume': new FakeElement(),
    '#choose-resume': new FakeElement(),
    '#import-resume': new FakeElement(),
    '#resume-state': new FakeElement(),
    '#resume-message': new FakeElement(),
    '#resume-summary': new FakeElement(),
    '[data-draft-overview]': new FakeElement(),
    '[data-draft-overview-count]': new FakeElement(),
    '[data-draft-overview-note]': new FakeElement(),
    '#download-worksheet': new FakeElement(),
  };
  const extraRows = Array.from({ length: extraUnchanged }, (_, index) => {
    const suffix = String(index).padStart(12, '0');
    return { key: `pf-extra-${suffix}`, version: `version-${suffix}-fixed` };
  });
  const worksheet = WORKSHEET + extraRows.map((row) => `${row.key} useful ${row.version}\n`).join('');
  const selects = [
    Object.assign(new FakeElement('unjudged'), { dataset: { key: 'pf-aaaaaaaaaaaa', version: 'abcdefghijklmnopqrstuvwx' } }),
    Object.assign(new FakeElement('useful'), { dataset: { key: 'pf-bbbbbbbbbbbb', version: 'bbbbbbbbbbbbbbbbbbbbbbbb' } }),
    ...extraRows.map((row) => Object.assign(new FakeElement('useful'), { dataset: row })),
  ];
  const shortlist = selects.map((select) => Object.assign(new FakeElement(), {
    dataset: { draftShortlistKey: select.dataset.key }, hidden: true,
  }));
  const data = { report: { automatic: { schema: 'honestweek.automatic/1', snapshot: SNAPSHOT } }, worksheetText: worksheet };
  const downloads = [];
  const rewrite = (select) => {
    data.worksheetText = data.worksheetText.split(/\r?\n/).map((line) => {
      const parts = line.trim().split(/\s+/);
      return parts[0] === select.dataset.key && parts[2] === select.dataset.version
        ? `${select.dataset.key} ${select.value} ${select.dataset.version}` : line;
    }).join('\n');
  };
  for (const select of selects) select.addEventListener('change', () => rewrite(select));
  const context = {
    data,
    by: (selector) => elements[selector] ?? null,
    all: (selector) => selector === '[data-judgment]' ? selects
      : selector === '[data-draft-shortlist-key]' ? shortlist : [],
    download: (...args) => downloads.push(args),
    Event: class { constructor(type, options = {}) { this.type = type; Object.assign(this, options); } },
    confirm: () => confirmImport,
    JSON,
  };
  vm.runInNewContext(`(() => { ${resumeScript}\n})()`, context);
  return { data, downloads, elements, selects, shortlist };
}

function upload(element, name, text) {
  element.files = [{ name, size: Buffer.byteLength(text), text: async () => text }];
  return element.emit('change');
}

test('resume controls render only for a valid automatic review and explain the private file workflow', () => {
  assert.equal(resumeControls({}), '');
  assert.equal(resumeControls({ automatic: { snapshot: 'short' } }), '');
  const html = resumeControls({ automatic: { schema: 'honestweek.automatic/1', snapshot: SNAPSHOT } });
  assert.match(html, /Download private checkpoint/);
  const downloadButton = html.indexOf('id="download-resume"');
  assert.ok(html.indexOf('honestweek-review-checkpoint.json') < downloadButton);
  assert.ok(html.indexOf('Resume from checkpoint') < downloadButton);
  assert.match(html, /Resume from checkpoint/);
  assert.match(html, /<button class="button" type="button" id="choose-resume"/);
  assert.match(html, /id="resume-state"[^>]+role="status"/);
  assert.match(html, /id="import-resume"[^>]+type="file"[^>]+accept="\.json,application\/json"/);
  assert.match(html, /routing counts stay unchanged until you rerun/i);
  assert.match(html, /id="resume-summary"[^>]+max-height:12rem;overflow:auto/);
  assert.doesNotMatch(html, new RegExp(SNAPSHOT));
});

test('checkpoint download is inert, snapshot-bound, and tracks saved versus unsaved edits', async () => {
  const { data, downloads, elements, selects } = harness();
  assert.equal(elements['#resume-state'].dataset.state, 'saved');

  selects[0].value = 'routine';
  selects[0].dispatchEvent(new Event('change'));
  assert.equal(elements['#resume-state'].dataset.state, 'unsaved');
  assert.match(elements['#resume-state'].textContent, /Unsaved/);

  await elements['#download-resume'].emit('click');
  assert.equal(downloads.length, 1);
  assert.match(data.worksheetText, /# second finding\npf-bbbbbbbbbbbb/);
  const [text, type, name] = downloads[0];
  assert.equal(type, 'application/json;charset=utf-8');
  assert.equal(name, 'honestweek-review-checkpoint.json');
  assert.deepEqual(JSON.parse(text), {
    schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT, worksheet: data.worksheetText,
  });
  assert.equal(elements['#resume-state'].dataset.state, 'download-requested');
  assert.match(elements['#resume-state'].textContent, /Download requested/);

  selects[0].value = 'wrong';
  selects[0].dispatchEvent(new Event('change'));
  await elements['#download-worksheet'].emit('click');
  assert.equal(elements['#resume-state'].dataset.state, 'download-requested');
  assert.match(elements['#resume-state'].textContent, /Download requested/,
    'the page does not claim the browser completed the compatible judgments.txt download');
});

test('live overview distinguishes draft judgments from saved counts and reverses cleanly', () => {
  const { elements, selects, shortlist } = harness();
  assert.equal(elements['[data-draft-overview-count]'].textContent, '1 of 2 judged · 1 unjudged');
  assert.match(elements['[data-draft-overview-note]'].textContent, /matches the saved run/i);
  assert.equal(shortlist[0].hidden, true);
  assert.equal(shortlist[1].hidden, false);
  assert.equal(shortlist[1].textContent, 'Current draft: useful');

  selects[0].value = 'wrong';
  selects[0].dispatchEvent(new Event('change'));
  assert.equal(elements['[data-draft-overview-count]'].textContent, '2 of 2 judged · 0 unjudged');
  assert.match(elements['[data-draft-overview-note]'].textContent, /differs from the saved run/i);
  assert.equal(shortlist[0].hidden, false);
  assert.equal(shortlist[0].textContent, 'Current draft: wrong');

  selects[0].value = 'unjudged';
  selects[0].dispatchEvent(new Event('change'));
  assert.equal(elements['[data-draft-overview-count]'].textContent, '1 of 2 judged · 1 unjudged');
  assert.match(elements['[data-draft-overview-note]'].textContent, /matches the saved run/i);
  assert.equal(shortlist[0].hidden, true);
  assert.equal(elements['#resume-state'].dataset.state, 'saved');
  assert.doesNotMatch(elements['#resume-state'].textContent, /unsaved/i);
});

test('checkpoint import restores exact decisions without changing the automatic review', async () => {
  const { data, elements, selects, shortlist } = harness();
  const automaticBefore = JSON.stringify(data.report.automatic);
  const checkpoint = JSON.stringify({
    schema: 'honestweek.review-checkpoint/1',
    snapshot: SNAPSHOT,
    worksheet: WORKSHEET.replace('pf-aaaaaaaaaaaa unjudged', 'pf-aaaaaaaaaaaa routine'),
  });
  await upload(elements['#import-resume'], 'checkpoint.json', checkpoint);
  assert.equal(selects[0].value, 'routine');
  assert.equal(selects[1].value, 'useful');
  assert.equal(elements['#resume-state'].dataset.state, 'saved');
  assert.match(elements['#resume-message'].textContent, /1 change restored/i);
  assert.match(elements['#resume-message'].textContent, /rerun/i);
  assert.match(elements['#resume-summary'].textContent,
    /1 change restored: pf-aaaaaaaaaaaa → routine\. 1 unchanged\. 0 currently unjudged\./i);
  assert.equal(elements['[data-draft-overview-count]'].textContent, '2 of 2 judged · 0 unjudged');
  assert.match(elements['[data-draft-overview-note]'].textContent, /differs from the saved run/i);
  assert.equal(shortlist[0].textContent, 'Current draft: routine');
  assert.equal(shortlist[0].hidden, false);
  selects[0].value = 'wrong';
  selects[0].dispatchEvent(new Event('change'));
  assert.equal(elements['#resume-state'].dataset.state, 'unsaved');
  selects[0].value = 'routine';
  selects[0].dispatchEvent(new Event('change'));
  assert.equal(elements['#resume-state'].dataset.state, 'saved');
  assert.match(elements['#resume-state'].textContent, /Checkpoint loaded/i);
  assert.equal(JSON.stringify(data.report.automatic), automaticBefore, 'frozen routing is not recomputed or edited in the page');
});

test('checkpoint summary names every changed key and actual decision, with unchanged and unjudged separate', async () => {
  const { elements } = harness();
  const checkpoint = JSON.stringify({
    schema: 'honestweek.review-checkpoint/1',
    snapshot: SNAPSHOT,
    worksheet: WORKSHEET
      .replace('pf-aaaaaaaaaaaa unjudged', 'pf-aaaaaaaaaaaa wrong')
      .replace('pf-bbbbbbbbbbbb useful', 'pf-bbbbbbbbbbbb unjudged'),
  });
  await upload(elements['#import-resume'], 'checkpoint.json', checkpoint);
  assert.equal(elements['#resume-summary'].textContent,
    '2 changes restored: pf-aaaaaaaaaaaa → wrong, pf-bbbbbbbbbbbb → unjudged. 0 unchanged. 1 currently unjudged.');
});

test('checkpoint summary does not enumerate unchanged unjudged rows in a large restore', async () => {
  const { data, elements } = harness({ extraUnchanged: 100 });
  const checkpoint = JSON.stringify({
    schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT,
    worksheet: data.worksheetText.replace('pf-bbbbbbbbbbbb useful', 'pf-bbbbbbbbbbbb unjudged'),
  });
  await upload(elements['#import-resume'], 'checkpoint.json', checkpoint);
  assert.equal(elements['#resume-summary'].textContent,
    '1 change restored: pf-bbbbbbbbbbbb → unjudged. 101 unchanged. 2 currently unjudged.');
  assert.doesNotMatch(elements['#resume-summary'].textContent, /pf-aaaaaaaaaaaa|pf-extra-/,
    'unchanged rows are counted, not listed');
});

test('import rejects stale, partial, duplicate, malformed, and oversized content without partial changes', async () => {
  const cases = [
    ['stale.json', JSON.stringify({ schema: 'honestweek.review-checkpoint/1', snapshot: 'b'.repeat(64), worksheet: WORKSHEET })],
    ['extra.json', JSON.stringify({ schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT, worksheet: WORKSHEET, html: '<script>bad()</script>' })],
    ['bare-worksheet.txt', WORKSHEET],
    ['partial.json', JSON.stringify({ schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT,
      worksheet: WORKSHEET.split('\n').filter((line) => !line.startsWith('pf-b')).join('\n') })],
    ['duplicate.json', JSON.stringify({ schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT,
      worksheet: WORKSHEET + 'pf-aaaaaaaaaaaa useful abcdefghijklmnopqrstuvwx\n' })],
    ['bad.json', JSON.stringify({ schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT,
      worksheet: WORKSHEET.replace(' unjudged ', ' approved ') })],
  ];
  for (const [name, text] of cases) {
    const { data, elements, selects } = harness();
    const before = data.worksheetText;
    await upload(elements['#import-resume'], name, text);
    assert.equal(data.worksheetText, before, name);
    assert.deepEqual(selects.map((select) => select.value), ['unjudged', 'useful'], name);
    assert.equal(elements['#resume-state'].dataset.state, 'error', name);
    assert.match(elements['#resume-state'].textContent + elements['#resume-message'].textContent, /could not be loaded/i, name);
    assert.equal(elements['#resume-summary'].textContent, '', name);
  }

  const { data, elements } = harness();
  elements['#import-resume'].files = [{ name: 'large.txt', size: 1024 * 1024 + 1, text: async () => WORKSHEET }];
  await elements['#import-resume'].emit('change');
  assert.equal(data.worksheetText, WORKSHEET);
  assert.equal(elements['#resume-state'].dataset.state, 'error');
  assert.equal(elements['#resume-summary'].textContent, '');
});

test('checkpoint import discards untrusted comments instead of persisting raw content', async () => {
  const { data, elements, selects } = harness();
  const imported = WORKSHEET
    .replace('# Edit the middle word only. Keep the key and version.', '# <img src=x onerror=bad()>')
    .replace('pf-bbbbbbbbbbbb useful', 'pf-bbbbbbbbbbbb unsure');
  await upload(elements['#import-resume'], 'checkpoint.json', JSON.stringify({
    schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT, worksheet: imported,
  }));
  assert.equal(selects[1].value, 'unsure');
  assert.doesNotMatch(data.worksheetText, /<img|onerror/);
  assert.match(data.worksheetText, /# Edit the middle word only/);
  assert.match(elements['#resume-state'].textContent + elements['#resume-message'].textContent, /checkpoint/i);
  assert.match(elements['#resume-summary'].textContent, /pf-bbbbbbbbbbbb → unsure/);
});

test('checkpoint import asks before replacing unsaved in-page edits', async () => {
  const { data, elements, selects } = harness({ confirmImport: false });
  selects[0].value = 'wrong';
  selects[0].dispatchEvent(new Event('change'));
  const before = data.worksheetText;
  await upload(elements['#import-resume'], 'checkpoint.json', JSON.stringify({
    schema: 'honestweek.review-checkpoint/1', snapshot: SNAPSHOT,
    worksheet: WORKSHEET.replace('pf-aaaaaaaaaaaa unjudged', 'pf-aaaaaaaaaaaa routine'),
  }));
  assert.equal(data.worksheetText, before);
  assert.equal(selects[0].value, 'wrong');
  assert.equal(elements['#resume-state'].dataset.state, 'unsaved');
  assert.match(elements['#resume-message'].textContent, /not replaced/i);
  assert.equal(elements['#resume-summary'].textContent, '');
});

test('resume script does not persist browser state or raw HTML', () => {
  assert.doesNotMatch(resumeScript, /localStorage|sessionStorage|indexedDB/);
  assert.doesNotMatch(resumeScript, /innerHTML|outerHTML|document\.write/);
  assert.match(resumeScript, /data\.report\.automatic\.snapshot/);
  assert.match(resumeScript, /textContent/);
  assert.match(resumeScript, /data\.worksheetText\.length\s*\*\s*4/);
});
