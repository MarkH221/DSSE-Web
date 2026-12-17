/*
 * itemdb.js - custom binary DataBase.db format, shared by all DS1-family games.
 * Reused by DS2 later: the framing is game-agnostic (section -> records).
 */

import { ITEMS, SECTIONS } from '../../data/items.js';
import { writeU32 } from '../core/bytes.js';

const encoder = new TextEncoder();

export function parseItemDb(bytes) {
  // The embedded items.js is the canonical parsed form; this function validates
  // a user-supplied DataBase.db and returns the same shape.
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const sections = [];
  const items = [];
  while (pos < bytes.length - 1) {
    const nameLen = dv.getUint32(pos, true); pos += 4;
    if (nameLen > 4096 || pos + nameLen + 4 > bytes.length) throw new Error('Invalid DataBase.db section header');
    const section = new TextDecoder().decode(bytes.subarray(pos, pos + nameLen)); pos += nameLen;
    const payloadLen = dv.getUint32(pos, true); pos += 4;
    const end = pos + payloadLen;
    if (end > bytes.length) throw new Error('Invalid DataBase.db section length');
    sections.push(section);
    while (pos < end) {
      if (pos + 16 + 4 > end) break;
      const id = String.fromCharCode(...bytes.subarray(pos, pos + 16)).toUpperCase(); pos += 16;
      const nLen = dv.getUint32(pos, true); pos += 4;
      if (nLen > 4096 || pos + nLen + 10 > end) break;
      const name = new TextDecoder().decode(bytes.subarray(pos, pos + nLen)); pos += nLen;
      const durability = dv.getUint32(pos, true); pos += 4;
      const sort = String.fromCharCode(...bytes.subarray(pos, pos + 6)); pos += 6;
      items.push({ i: id, n: name, d: durability, s: sort, c: section });
    }
    pos = end;
  }
  return { sections, items };
}

function sectionBlob(name, items) {
  const nameBytes = encoder.encode(name);
  const records = [];
  for (const it of items) {
    const id = encoder.encode(String(it.i).replace(/[^0-9a-fA-F]/g, '').toUpperCase().padStart(16, '0').slice(-16));
    const nm = encoder.encode(String(it.n));
    const sort = encoder.encode(String(it.s).padEnd(6, '0').slice(0, 6));
    const rec = new Uint8Array(16 + 4 + nm.length + 4 + 6);
    const dv = new DataView(rec.buffer);
    rec.set(id, 0);
    dv.setUint32(16, nm.length, true);
    rec.set(nm, 20);
    dv.setUint32(20 + nm.length, it.d >>> 0, true);
    rec.set(sort, 24 + nm.length);
    records.push(rec);
  }
  let payload = 0;
  for (const r of records) payload += r.length;
  const out = new Uint8Array(4 + nameBytes.length + 4 + payload);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, nameBytes.length, true);
  out.set(nameBytes, 4);
  dv.setUint32(4 + nameBytes.length, payload, true);
  let p = 8 + nameBytes.length;
  for (const r of records) { out.set(r, p); p += r.length; }
  return out;
}

export function serializeItemDb(sections, items) {
  const parts = [];
  for (const s of sections) {
    if (String(s).toLowerCase().includes('all')) continue;
    parts.push(sectionBlob(s, items.filter((it) => it.c === s)));
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

export const DEFAULT_SECTIONS = SECTIONS;
export const DEFAULT_ITEMS = ITEMS;

export function findItem(id) {
  return ITEMS.find((it) => it.i === id);
}
