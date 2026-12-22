/*
 * bnd4.js - generic FromSoftware BND4 / .sl2 container.
 *
 * Game-agnostic on purpose: DS1/PtDE, DSR, DS2 and DS3 all use this container.
 * Game-specific decryption lives in the adapters. Adding DS2 later only needs
 * a key/profile and an entry-role map, not a new container parser.
 */

import { asBytes, u32, u64, u16, slice, writeU32, asciiToString } from '../core/bytes.js';

export const BND4_MAGIC = 'BND4';
const HEADER_LEN = 0x40;
const ENTRY_LEN = 0x20;

export function isBnd4(bytes) {
  const b = asBytes(bytes);
  return b[0] === 0x42 && b[1] === 0x4e && b[2] === 0x44 && b[3] === 0x34;
}

export function parseBnd4(bytes) {
  const b = asBytes(bytes);
  if (!isBnd4(b)) throw new Error('Not a BND4 (.sl2) file: expected magic "BND4"');
  if (b.length < HEADER_LEN) throw new Error('Truncated BND4 header');

  const count = u32(b, 0x0c, true);
  if (!(count > 0 && count <= 64)) throw new Error(`Implausible BND4 entry count: ${count}`);
  if (HEADER_LEN + ENTRY_LEN * count > b.length) throw new Error('Truncated BND4 entry table');

  const entries = [];
  for (let i = 0; i < count; i++) {
    const base = HEADER_LEN + ENTRY_LEN * i;
    const signature = u32(b, base, true);
    const size = u64(b, base + 8, true);
    const offset = u32(b, base + 16, true);
    const nameOffset = u32(b, base + 20, true);
    const footerLength = u32(b, base + 24, true);
    if (!(size > 0) || offset + size > b.length) {
      throw new Error(`BND4 entry #${i} points outside the file (offset ${offset}, size ${size})`);
    }
    let name = `UserData${String(i).padStart(3, '0')}`;
    if (nameOffset > 0 && nameOffset + 24 <= b.length) {
      const raw = slice(b, nameOffset, nameOffset + 24);
      let decoded = '';
      for (let p = 0; p + 1 < raw.length; p += 2) {
        const c = u16(raw, p, true);
        if (!c) break;
        decoded += String.fromCharCode(c);
      }
      if (decoded) name = decoded;
    }
    entries.push({ index: i, signature, size, offset, nameOffset, footerLength, name });
  }
  return { bytes: b, count, entries };
}

export function entryBytes(container, index) {
  const e = container.entries[index];
  if (!e) throw new Error(`No BND4 entry #${index}`);
  return slice(container.bytes, e.offset, e.offset + e.size);
}

// Entry 10 (USER_DATA010) is a near-copy of one character slot (the game's
// system/menu shadow). Return the index of the slot body closest to the
// entry-10 body, or -1 when nothing resembles a mirror (<25% byte diff).
export function findMirrorSlotIndex(bodies, target) {
  let best = -1;
  let bestDiff = Infinity;
  bodies.forEach((b, i) => {
    if (!b) return;
    const n = Math.min(b.length, target.length);
    let d = 0;
    for (let k = 0; k < n; k++) if (b[k] !== target[k]) d++;
    if (d < bestDiff) { bestDiff = d; best = i; }
  });
  return bestDiff <= target.length * 0.25 ? best : -1;
}

// In-place replacement. Never changes container length or entry table.
export function replaceEntry(container, index, data) {
  const e = container.entries[index];
  const b = new Uint8Array(container.bytes);
  const d = asBytes(data);
  if (d.length !== e.size) {
    throw new Error(`BND4 entry #${index} is ${e.size} bytes; replacement is ${d.length} bytes`);
  }
  b.set(d, e.offset);
  return b;
}

/*
 * Distinguish DS1-family games without trusting a menu selection.
 * DSR: 11 entries, discriminator bytes 0x18..0x1f all zero, slot size 0x60030.
 * PtDE: 11 entries, non-zero discriminator, slot size 0x60014.
 * DS2: signature bytes "14e503cb" at 0x18 (hook for the future DS2 editor).
 */
export function detectGame(bytes, parsed) {
  const b = asBytes(bytes);
  // DS2 signature lives in the header ID field at 0x18; check it first so a
  // DS2 file with 11 entries is not mistaken for DS1.
  if (asciiToString(b, 0x18, 8) === '14e503cb') return 'ds2';
  const p = parsed || parseBnd4(b);
  if (p.count === 11 && p.entries.length) {
    // Entry size is decisive (PtDE 0x60014; DSR PC 0x60030, Switch 0x60010).
    // The 0x18 discriminator is only a fallback: it is a writable save-ID
    // field (zero is a legal value), so it must not outrank the size.
    const firstSize = p.entries[0].size;
    if (firstSize === 0x60014) return 'ptde';
    if (firstSize === 0x60030 || firstSize === 0x60010) return 'dsr';
    let zero = true;
    for (let i = 0x18; i < 0x20; i++) if (b[i] !== 0) { zero = false; break; }
    return zero ? 'dsr' : 'ptde';
  }
  return 'unknown';
}

/*
 * Platform identity in the BND4 header: an 8-byte save ID at +0x18. The DSR
 * writer fills it conditionally and the loader only compares it when its
 * first byte is non-zero, so zeroing it is safe (and is what the Platform
 * tab's scrub does). PtDE files carry a non-zero value there, which is also
 * the traditional DS1 discriminator.
 */
export function bnd4SaveId(bytes) {
  return slice(asBytes(bytes), 0x18, 0x20);
}

export function zeroBnd4SaveId(bytes) {
  const out = slice(asBytes(bytes));
  out.fill(0, 0x18, 0x20);
  return out;
}

function hexOf(bytes) {
  return [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function bnd4PlatformInfo(bytes) {
  const b = asBytes(bytes);
  return {
    title: 'BND4 header',
    scrubLabel: 'Zero save ID',
    fields: [
      { label: 'Save ID (header +0x18)', value: hexOf(bnd4SaveId(b)) },
      { label: 'Entry count', value: String(u32(b, 0x0c, true)) },
      { label: 'Entry stride', value: String(u64(b, 0x20, true)) },
      { label: 'First entry size', value: `0x${u64(b, 0x40 + 8, true).toString(16)}` },
    ],
  };
}

export function describe(container) {
  return container.entries.map((e) => `#${e.index} ${e.name} @0x${e.offset.toString(16)} ${e.size}B`);
}
