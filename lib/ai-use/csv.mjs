// lib/ai-use/csv.mjs: a small CSV reader (RFC 4180: quoted fields, doubled quotes, line breaks
// inside quotes, CRLF or LF) that keeps the line each record starts on, so a flag in the AI-use
// report can point at the exact lines behind it.
//
// Zero runtime dependencies: Node built-ins only.

/**
 * parseCsv(text) -> { header: string[], rows: [{ line, cells: string[] }] }
 *
 * `line` is the 1-based line of the file the record starts on (the header is line 1). A byte
 * order mark is dropped. Blank lines between records are skipped. An unterminated quote ends
 * the file's last record, and `unterminated` says so, with `openLine`, the line that record
 * starts on. `ragged` counts the records whose number of cells differs from the header's, which
 * is what a stray or missing quote usually leaves. The AI-use readers refuse a file with an
 * unterminated quote (every row after it would be read as one cell) and report the ragged count.
 */
export function parseCsv(text) {
  const s = String(text ?? '').replace(/^﻿/, '');
  const records = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let start = 1;
  let sawAny = false;
  let i = 0;
  const endCell = () => {
    cells.push(cell);
    cell = '';
  };
  const endRecord = () => {
    endCell();
    if (!(cells.length === 1 && cells[0] === '' && !sawAny)) records.push({ line: start, cells });
    cells = [];
    sawAny = false;
  };
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      if (ch === '\n') line++;
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === '') {
      quoted = true;
      sawAny = true;
      i++;
      continue;
    }
    if (ch === ',') {
      endCell();
      sawAny = true;
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRecord();
      if (ch === '\r' && s[i + 1] === '\n') i++;
      i++;
      line++;
      start = line;
      continue;
    }
    cell += ch;
    sawAny = true;
    i++;
  }
  const unterminated = quoted;
  const openLine = unterminated ? start : null;
  if (cell !== '' || cells.length || sawAny) endRecord();
  const [head, ...rows] = records;
  const header = head ? head.cells.map((h) => h.trim()) : [];
  const ragged = rows.filter((r) => r.cells.length !== header.length).length;
  return { header, rows, unterminated, openLine, ragged };
}

/** The record as an object keyed by header name. Extra cells past the header are dropped. */
export function rowObject(header, cells) {
  const o = {};
  header.forEach((h, k) => {
    if (h) o[h] = cells[k] ?? '';
  });
  return o;
}

/**
 * parseUtc(value) -> ms since 1970, or null.
 *
 * Reads an ISO 8601 date or date-time as UTC. Both vendors document their audit times as UTC but
 * may write them without an offset (Purview's CreationTime has none), and JavaScript reads a
 * date-time without an offset as the machine's local time, so a missing offset is read as Z. A
 * value that isn't ISO-shaped (a locale date like 11/8/2026) is unreadable rather than guessed.
 */
export function parseUtc(value) {
  const v = String(value ?? '').trim();
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(v);
  if (!m) return null;
  const zone = (m[3] ?? 'Z').replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const t = Date.parse(m[2] ? `${m[1]}T${m[2]}${zone}` : `${m[1]}T00:00:00Z`);
  return Number.isFinite(t) ? t : null;
}
