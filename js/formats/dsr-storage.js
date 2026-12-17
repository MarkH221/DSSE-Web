/*
 * dsr-storage.js - DSR Bottomless Box (storage) item array.
 *
 * Verified on a real Switch save (screenshots cross-checked record by record):
 * the box lives INSIDE each character slot, 2048 x 32-byte records starting
 * 0x130 bytes after the attunement table (slot 0: body 0xE4A0..0x1E4A0).
 * It is not in BND4 entry 10: USER_DATA010 is a near-copy of the character
 * block. The earlier entry-10 model was disproved and removed.
 *
 * Record layout (32 bytes, all little-endian):
 *   +0  u32 type|id combined (type nibble 0 / 0x10000000 / 0x20000000 /
 *       0x40000000; low 28 bits are the numeric item id)
 *   +4  u32 handle/descriptor
 *   +8  u32 packed: quantity (low u16) | enabled (high u16, normally 1)
 *   +12 u32 durability
 *   +16 u32 partial value (small; preserved, not edited by the UI)
 *   +20..+31 zero padding
 *
 * Empty record template (observed in-game):
 *   [0xFFFFFFFF, 0xFFFFFFFF, 0, 0xFFFFFFFF, 0, 0, 0, 0]
 */
import { u32, writeU32, writeU16, writeU8 } from '../core/bytes.js';
import { resolveDsrItem } from '../model/dsr-items.js';
import { BOX_COUNT, BOX_STRIDE, BOX_FROM_ATTUNE, EMPTY_ID } from '../model/offsets.js';

const VALID_TYPES = new Set([0, 0x10000000, 0x20000000, 0x40000000]);
export const BOX_EMPTY_TEMPLATE = [
  0xffffffff, 0xffffffff, 0, 0xffffffff, 0, 0, 0, 0,
];

function isEmptyRecord(bytes, at, le) {
  for (let k = 0; k < 8; k++) {
    if (u32(bytes, at + k * 4, le) !== BOX_EMPTY_TEMPLATE[k]) return false;
  }
  return true;
}

// Quantity/enabled packing at +8: LE = qty u16 @+8, enabled byte @+10;
// BE console saves store the same fields big-endian.
function unpackQtyEnabled(bytes, at, le) {
  const packed = u32(bytes, at + 8, le);
  return le
    ? { qty: packed & 0xffff, enabled: packed >>> 16 }
    : { qty: packed >>> 16, enabled: (packed >>> 8) & 0xff };
}

export function isPlausibleBoxRecord(bytes, at, le = true) {
  if (at < 0 || at + BOX_STRIDE > bytes.length) return false;
  if (isEmptyRecord(bytes, at, le)) return true;
  const ti = u32(bytes, at, le);
  const type = (ti & 0xf0000000) >>> 0;
  if (!VALID_TYPES.has(type)) return false;
  const { qty, enabled } = unpackQtyEnabled(bytes, at, le);
  if (enabled !== 1 || qty < 1 || qty > 9999) return false;
  if (u32(bytes, at + 20, le) !== 0) return false;
  if (u32(bytes, at + 24, le) !== 0) return false;
  if (u32(bytes, at + 28, le) !== 0) return false;
  if (u32(bytes, at + 12, le) > 9999) return false; // durability
  return true;
}

function scoreBase(bytes, base, count, le) {
  if (base < 0 || base + count * BOX_STRIDE > bytes.length) return 0;
  let ok = 0;
  for (let i = 0; i < count; i++) {
    if (isPlausibleBoxRecord(bytes, base + i * BOX_STRIDE, le)) ok++;
  }
  return ok;
}

/*
 * Locate the box array. Primary candidate is attunement + 0x130 (verified on
 * Switch); it is only accepted when (nearly) every record is plausible, so a
 * wrong guess degrades to a longest-plausible-run scan on the same 32-byte
 * grid, and finally to "not found" rather than a bogus base.
 */
export function findDsrBoxBase(bytes, attuneAbs, count = BOX_COUNT, le = true) {
  const total = count * BOX_STRIDE;
  if (Number.isInteger(attuneAbs) && attuneAbs >= 0) {
    const candidate = attuneAbs + BOX_FROM_ATTUNE;
    if (scoreBase(bytes, candidate, count, le) >= Math.floor(count * 0.9)) return candidate;
    // Fallback: longest run of plausible records on the candidate's grid.
    let best = { base: -1, len: 0 };
    let runStart = -1;
    let runLen = 0;
    for (let at = candidate % BOX_STRIDE; at + BOX_STRIDE <= bytes.length; at += BOX_STRIDE) {
      if (isPlausibleBoxRecord(bytes, at, le)) {
        if (runStart < 0) { runStart = at; runLen = 1; } else runLen++;
        if (runLen > best.len) best = { base: runStart, len: runLen };
      } else {
        runStart = -1; runLen = 0;
      }
    }
    if (best.len >= 1000 && best.base + total <= bytes.length) return best.base;
    return -1;
  }
  return -1;
}

export function readDsrBox(bytes, base, count = BOX_COUNT, le = true, resolve = null) {
  if (base == null || base < 0 || base + count * BOX_STRIDE > bytes.length) {
    return { base: -1, count: 0, items: [] };
  }
  const items = [];
  for (let i = 0; i < count; i++) {
    const at = base + i * BOX_STRIDE;
    const ti = u32(bytes, at, le);
    const type = (ti & 0xf0000000) >>> 0;
    const low = (ti & 0x0fffffff) >>> 0;
    const { qty, enabled } = unpackQtyEnabled(bytes, at, le);
    const empty = ti === 0xffffffff;
    const info = empty ? null : (resolve ? resolve(type, low) : resolveDsrItem(type, low));
    items.push({
      index: i,
      id: empty ? EMPTY_ID
        : `${type.toString(16).toUpperCase().padStart(8, '0')}${low.toString(16).toUpperCase().padStart(8, '0')}`,
      lowId: low,
      type,
      name: empty ? 'Empty Slot' : (info?.name || `Item ${low}`),
      section: empty ? 'Empty' : (info?.section || 'Unknown'),
      quantity: qty,
      enabled,
      handle: u32(bytes, at + 4, le),
      durability: u32(bytes, at + 12, le),
      partial: u32(bytes, at + 16, le),
      internal: empty || !!info?.internal,
      offset: at,
    });
  }
  return { base, count, items };
}

export function writeDsrBoxItem(body, box, item, le = true) {
  if (!box || box.base < 0 || !item || item.index < 0 || item.index >= box.count) return;
  const at = box.base + item.index * BOX_STRIDE;
  if (item.id === EMPTY_ID || !item.id) {
    for (let k = 0; k < 8; k++) writeU32(body, at + k * 4, BOX_EMPTY_TEMPLATE[k], le);
    return;
  }
  let type = item.type;
  let low = item.lowId;
  if (type == null || low == null) {
    const hex = String(item.id).padStart(16, '0');
    type = parseInt(hex.slice(0, 8), 16) >>> 0;
    low = parseInt(hex.slice(8, 16), 16) >>> 0;
  }
  const ti = ((type & 0xf0000000) | (low & 0x0fffffff)) >>> 0;
  writeU32(body, at, ti, le);
  if (item.handle != null) writeU32(body, at + 4, item.handle >>> 0, le);
  const qty = Math.max(0, Math.min(9999, Math.trunc(item.quantity ?? 1)));
  const enabled = item.enabled ?? 1;
  // The game writes quantity as u16 at +8 and enabled as a byte at +10
  // (leaving +11 untouched); mirror that instead of the whole packed word.
  writeU16(body, at + 8, qty, le);
  writeU8(body, at + 10, enabled & 0xff);
  if (item.durability != null) writeU32(body, at + 12, item.durability >>> 0, le);
  if (item.partial != null) writeU32(body, at + 16, item.partial >>> 0, le);
}
