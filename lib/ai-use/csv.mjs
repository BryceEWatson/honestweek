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
 * the file's last record, and `unterminated` says so.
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
  if (cell !== '' || cells.length || sawAny) endRecord();
  const [head, ...rows] = records;
  return { header: head ? head.cells.map((h) => h.trim()) : [], rows, unterminated };
}

/** The record as an object keyed by header name. Extra cells past the header are dropped. */
export function rowObject(header, cells) {
  const o = {};
  header.forEach((h, k) => {
    if (h) o[h] = cells[k] ?? '';
  });
  return o;
}
