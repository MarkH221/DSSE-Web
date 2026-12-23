/*
 * zip.js - minimal ZIP writer (STORE) and reader (STORE/DEFLATE).
 *
 * PS3 folder saves contain ~25 files (every .DAT plus PARAM.PFD for
 * console saves), which browsers would otherwise download one-by-one.
 * Multi-file saves now download as a single .zip, and opening accepts
 * such a zip (entries become the adapter's file list).
 *
 * Writer uses STORE (no compression) — save files don't compress much
 * anyway and this keeps the writer trivially auditable. Reader handles
 * STORE and DEFLATE (via DecompressionStream 'deflate-raw', needed for
 * zips produced by external tools such as Explorer/RPCS3 exports).
 */

import { crc32 } from './crypto.js';

const MAX_UNCOMPRESSED = 256 * 1024 * 1024;
const MAX_ENTRIES = 10000;
// Fixed DOS timestamp (1980-01-01) so output is deterministic.
const DOS_TIME = 0;
const DOS_DATE = 0x0021;

function u16le(v) { return [v & 0xff, (v >> 8) & 0xff]; }
function u32le(v) { return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff]; }

function pushBytes(parts, bytes) { parts.push(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)); }

/** files: [{name, bytes}] -> Uint8Array zip archive (STORE). */
export function zipStore(files) {
  const encoder = new TextEncoder();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const data = file.bytes;
    const crc = crc32(data) >>> 0;
    const local = [
      ...u32le(0x04034b50), ...u16le(20), ...u16le(0x0800), ...u16le(0),
      ...u16le(DOS_TIME), ...u16le(DOS_DATE),
      ...u32le(crc), ...u32le(data.length), ...u32le(data.length),
      ...u16le(nameBytes.length), ...u16le(0),
    ];
    pushBytes(parts, local); pushBytes(parts, nameBytes); pushBytes(parts, data);
    central.push({ nameBytes, crc, size: data.length, offset });
    offset += local.length + nameBytes.length + data.length;
  }
  const centralStart = offset;
  for (const c of central) {
    const entry = [
      ...u32le(0x02014b50), ...u16le(20), ...u16le(20), ...u16le(0x0800), ...u16le(0),
      ...u16le(DOS_TIME), ...u16le(DOS_DATE),
      ...u32le(c.crc), ...u32le(c.size), ...u32le(c.size),
      ...u16le(c.nameBytes.length), ...u16le(0), ...u16le(0),
      ...u16le(0), ...u16le(0), ...u32le(0), ...u32le(c.offset),
    ];
    pushBytes(parts, entry); pushBytes(parts, c.nameBytes);
    offset += entry.length + c.nameBytes.length;
  }
  const end = [
    ...u32le(0x06054b50), ...u16le(0), ...u16le(0),
    ...u16le(central.length), ...u16le(central.length),
    ...u32le(offset - centralStart), ...u32le(centralStart), ...u16le(0),
  ];
  pushBytes(parts, end);
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

const view = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

async function inflateRaw(data) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** bytes -> [{name, bytes}] (directories skipped). Rejects oversize archives. */
export async function unzip(bytes) {
  const dv = view(bytes);
  // Locate End of Central Directory (scan last 64KB + comment).
  let eocd = -1;
  const scanFrom = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= scanFrom; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP file (no end-of-central-directory record).');
  const count = dv.getUint16(eocd + 10, true);
  if (count > MAX_ENTRIES) throw new Error(`ZIP has too many entries (${count}).`);
  let pos = dv.getUint32(eocd + 16, true);
  const out = [];
  let totalUncompressed = 0;
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(pos, true) !== 0x02014b50) throw new Error('Corrupt ZIP central directory.');
    const method = dv.getUint16(pos + 10, true);
    const compSize = dv.getUint32(pos + 20, true);
    const uncompSize = dv.getUint32(pos + 24, true);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    const localOffset = dv.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue; // directory entry
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_UNCOMPRESSED) throw new Error('ZIP contents exceed 256 MB — refusing to load.');
    if (dv.getUint32(localOffset, true) !== 0x04034b50) throw new Error('Corrupt ZIP local header.');
    const lNameLen = dv.getUint16(localOffset + 26, true);
    const lExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = bytes.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = comp.slice();
    else if (method === 8) data = await inflateRaw(comp);
    else throw new Error(`Unsupported ZIP compression method ${method} for '${name}'.`);
    if (data.length !== uncompSize) throw new Error(`ZIP entry '${name}' size mismatch.`);
    out.push({ name, bytes: data });
  }
  return out;
}
