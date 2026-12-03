// lib/ai-use/scrub.mjs: the AI-use report's privacy fence.
//
// The report reads a company's records, which hold people's names, email addresses, file names,
// message text and whatever people typed. Its rule is counts and patterns only, so the first
// fence is structural: no free text from a record is ever copied into the report. What a record
// can put there is limited to:
//
// - a value from a documented, closed list (an event name in Anthropic's audit-log list, an
//   AppHost value in Microsoft's list, a record type), shown as honestweek's own words for it;
// - a file name of the input itself, and a line number.
//
// The second fence runs over the whole written report: the shared redactor (secrets, emails,
// paths, the config's private words) plus three shapes it doesn't catch on its own today: phone
// numbers, numbers shaped like a US Social Security number, and card numbers written in groups.
// A match there means the first fence failed, so the report also counts what this pass changed
// and the command refuses to write a report where it changed anything (see lib/ai-use.mjs).
//
// Zero runtime dependencies: Node built-ins only.

import { createRedactor } from '../redact.mjs';

// A phone number: an optional country code, then 3-3-4 digits split by a space, dot or hyphen,
// the area code optionally in brackets. A run with no separators at all is already a bare digit
// run the redactor hides at 9 or more digits.
const PHONE_RE = /(?<![\w.])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\w|[.-]\d)/g;
// A US Social Security number's shape: 3-2-4 digits, hyphen or space separated. Each shape may
// end a sentence (a full stop after it), but a dot or hyphen followed by a digit continues a
// longer number, which isn't one of these.
const SSN_RE = /(?<![\w.-])\d{3}[- ]\d{2}[- ]\d{4}(?!\w|[.-]\d)/g;
// A card number in groups: 13 to 19 digits written as groups of 4 (the last 1 to 4), split by a
// space or a hyphen.
const CARD_RE = /(?<![\w.-])\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,4})?(?!\w|[.-]\d)/g;

export const PERSONAL_SHAPES = Object.freeze([
  { kind: 'phone', re: PHONE_RE, placeholder: '[redacted:phone]' },
  { kind: 'ssn', re: SSN_RE, placeholder: '[redacted:id-number]' },
  { kind: 'card', re: CARD_RE, placeholder: '[redacted:card]' },
]);

/**
 * scrubPersonal(text) -> { text, count }
 *
 * Replaces phone numbers, SSN-shaped numbers and grouped card numbers. Dates (2026-11-09), ISO
 * week labels and plain counts don't match any of the three.
 */
export function scrubPersonal(text) {
  let count = 0;
  let out = String(text ?? '');
  for (const { re, placeholder } of PERSONAL_SHAPES) {
    out = out.replace(re, () => {
      count++;
      return placeholder;
    });
  }
  return { text: out, count };
}

/**
 * createReportScrubber(config) -> { scrub(text) -> text, changes() -> number }
 *
 * The shared redactor (with the config's private words, when a config is given) and then the
 * three personal shapes. `changes` counts every replacement either made.
 */
export function createReportScrubber(config = {}) {
  const redactor = createRedactor(config ?? {});
  let changes = 0;
  return {
    scrub(text) {
      const input = String(text ?? '');
      const r = redactor.redact(input);
      const p = scrubPersonal(r);
      changes += p.count + (r !== input ? 1 : 0);
      return p.text;
    },
    changes: () => changes,
  };
}

/** A short key standing for a person, address or thread without saying who or what it is:
 *  "person 3" by order of first appearance. The raw value stays in memory only. */
export function createPseudonyms(noun) {
  const seen = new Map();
  return {
    key(raw) {
      const k = String(raw ?? '').trim().toLowerCase();
      if (!k) return null;
      if (!seen.has(k)) seen.set(k, seen.size + 1);
      return `${noun} ${seen.get(k)}`;
    },
    size: () => seen.size,
  };
}
