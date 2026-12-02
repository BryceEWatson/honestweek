// lib/ai-use/zip.mjs: reads the files in a .zip archive into memory, for an organisation data
// export that arrives zipped. Stored and deflated entries only (what ordinary zip tools write);
// an encrypted, split or ZIP64 archive is refused with a plain message, never half read.
//
// It reads only: nothing is unpacked to disk. A size cap stops an archive that claims, or
// inflates to, more than the cap (a zip bomb) before it fills memory.
//
// Zero runtime dependencies: Node built-ins only.

import { inflateRawSync } from 'node:zlib';

/** The most an archive may hold once inflated, across all its files. */
export const ZIP_MAX_BYTES = 1024 * 1024 * 1024;

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** A plain error a command can print as it is. */
export class ZipError extends Error {}

function findEocd(buf) {
  // The end record is 22 bytes plus a comment of up to 65,535.
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= stop; i--) if (buf.readUInt32LE(i) === EOCD) return i;
  return -1;
}

/**
 * readZip(buf, { maxBytes }) -> [{ name, data: Buffer }]
 *
 * Folder entries are left out. A name with a drive letter or a `..` part is kept as written but
 * never used as a path: callers read the bytes only.
 */
export function readZip(buf, { maxBytes = ZIP_MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('the file is too short to be a zip archive');
  const end = findEocd(buf);
  if (end < 0) throw new ZipError("the file isn't a zip archive (no end-of-archive record)");
  const disk = buf.readUInt16LE(end + 4);
  const count = buf.readUInt16LE(end + 10);
  const size = buf.readUInt32LE(end + 12);
  const offset = buf.readUInt32LE(end + 16);
  if (disk !== 0) throw new ZipError('the archive is split across several files, which this reader does not handle');
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new ZipError('the archive is a ZIP64 archive, which this reader does not handle; unzip it and pass the folder instead');
  if (offset + size > buf.length) throw new ZipError('the archive is cut short');
  const out = [];
  let total = 0;
  let p = offset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError('the archive\'s file list is damaged');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (flags & 0x1) throw new ZipError('the archive is encrypted');
    total += usize;
    if (total > maxBytes) throw new ZipError(`the archive holds more than ${Math.round(maxBytes / 1048576)} MB once unpacked`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) throw new ZipError('the archive\'s file entries are damaged');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (raw.length !== csize) throw new ZipError('the archive is cut short');
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: Math.max(usize, 1) });
      } catch {
        throw new ZipError(`a file in the archive couldn't be unpacked (${JSON.stringify(name.slice(0, 80))})`);
      }
    } else throw new ZipError(`a file in the archive uses a compression method this reader does not handle (${method})`);
    if (data.length !== usize) throw new ZipError('a file in the archive unpacked to a different size than the archive says');
    if (crc32(data) !== crc) throw new ZipError(`a file in the archive is damaged (its checksum doesn't match): ${JSON.stringify(name.slice(0, 80))}`);
    out.push({ name, data });
  }
  return out;
}

// ---- writing, for the made-up demo and the tests only (stored entries, no compression)

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** writeZip([{ name, data }]) -> Buffer: a plain stored archive. */
export function writeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(LOCAL, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x800, 6);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(CENTRAL, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x800, 8);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, eocd]);
}
