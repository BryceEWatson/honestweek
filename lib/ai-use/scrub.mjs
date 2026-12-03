// lib/ai-use/scrub.mjs: the AI-use report's privacy fence.
//
// The report reads a company's records, which hold people's names, email addresses, file names,
// message text and whatever people typed. Its rule is counts and patterns only, so the first
// fence is structural: no free text from a record is ever copied into the report. What a record
// can put there is limited to:
//
// - a value from a documented, closed list (an event name in Anthropic's audit-log list, an
//   AppHost value in Microsoft's list, a record type), shown as honestweek's own words for it;
// - an input's number ("input 1"; its file name goes to the terminal only), and a line number.
//
// The second fence runs over the whole written report: the shared redactor (secrets, emails,
// paths, the config's private words) plus shapes it doesn't catch on its own today: phone
// numbers (US and international), numbers shaped like a US Social Security number, card numbers
// written in groups, and a short secret after a label such as pw, pin or passcode.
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
// An international phone number: a plus and a country code, then two to six groups of digits
// split by a space, dot or hyphen (+44 20 7946 0958, +33 1 23 45 67 89, +49 30 1234567), with 7
// to 14 digits after the country code. The US 3-3-4 shape above takes its own numbers first.
const INTL_PHONE_RE = /(?<![\w.+])\+\d{1,3}(?:[\s.-]\(?\d{1,8}\)?){2,6}(?!\w|[.-]\d)/g;
const intlDigits = (m) => {
  const digits = m.replace(/\D/g, '');
  const cc = /^\+(\d{1,3})/.exec(m)[1].length;
  return digits.length - cc >= 7 && digits.length - cc <= 14;
};
// A short secret after a label the shared redactor doesn't treat as a field name: pw, pin,
// passcode, otp and the like, then a colon or an equals sign (pw: hunter2, PIN=4821). The label
// stays and the value goes. A value that's already a placeholder is left alone.
const LABELLED_SECRET_RE = /(?<![\w-])(pw|pword|pwd|pass|passwd|passcode|passphrase|pin|otp)(\s*[:=]\s*)(?!\[redacted:)([^\s,;]+)/gi;

export const PERSONAL_SHAPES = Object.freeze([
  { kind: 'phone', re: PHONE_RE, placeholder: '[redacted:phone]' },
  { kind: 'phone', re: INTL_PHONE_RE, placeholder: '[redacted:phone]', accept: intlDigits },
  { kind: 'ssn', re: SSN_RE, placeholder: '[redacted:id-number]' },
  { kind: 'card', re: CARD_RE, placeholder: '[redacted:card]' },
  { kind: 'secret', re: LABELLED_SECRET_RE, placeholder: '[redacted:secret]', keepLabel: true },
]);

/**
 * scrubPersonal(text) -> { text, count }
 *
 * Replaces phone numbers (US and international), SSN-shaped numbers, grouped card numbers and a
 * short secret after a pw, pin, passcode or otp label. Dates (2026-11-09), ISO week labels and
 * plain counts don't match any of them.
 */
export function scrubPersonal(text) {
  let count = 0;
  let out = String(text ?? '');
  for (const { re, placeholder, accept, keepLabel } of PERSONAL_SHAPES) {
    out = out.replace(re, (m, ...groups) => {
      if (accept) {
        // The match can run on into more digit groups than a number has; drop groups from the
        // end until what's left is the right length, and hide that.
        let s = m;
        while (!accept(s)) {
          const shorter = s.replace(/[\s.-]\(?\d{1,8}\)?$/, '');
          if (shorter === s) return m;
          s = shorter;
        }
        count++;
        return placeholder + m.slice(s.length);
      }
      count++;
      return keepLabel ? `${groups[0]}${groups[1]}${placeholder}` : placeholder;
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
