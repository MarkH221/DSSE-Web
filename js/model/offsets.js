/*
 * offsets.js - per-GAME (not per-platform) character field profiles.
 *
 * DS1 and DSR keep the same stat block; only its position and a few field
 * widths differ. Rather than trusting a fixed slot offset, we locate an
 * anchor 'm' by content and derive the inventory base as m + 0xD1. Every
 * field is then stored as a signed offset relative to that inventory base.
 *
 * This same shape can host a future DS2 profile without touching adapters.
 */

import { hexToBytes, findBytes } from '../core/bytes.js';

export const INVENTORY_COUNT = 2048;
// DSR's inventory ends exactly where its attunement array begins (slot 0xE370).
export const INVENTORY_COUNT_DSR = 1984;
export const INVENTORY_STRIDE = 28;
// Bottomless Box (DSR): 2048 records of 32 bytes inside the character slot,
// starting 0x130 bytes after the attunement table. Verified on a real Switch
// save: attunement at body 0xE370 -> box at 0xE4A0, ending at 0x1E4A0.
export const BOX_COUNT = 2048;
export const BOX_STRIDE = 32;
export const BOX_FROM_ATTUNE = 0x130;
export const KEY_SLOTS = 64;
export const EMPTY_ID = 'FFFFFFFFFFFFFFFF';

// Offsets relative to inventory base (= original PtDE 0x2CC).
const SHARED = Object.freeze({
  // Max values occupy the paired fields (0x60/0x64 HP, 0x7C/0x80 stamina);
  // the current values follow at 0x68 / 0x84. Verified against a real save.
  hpCur: -0x274, hpMid: -0x270, hpMax: -0x26c,
  stCur: -0x258, stMid: -0x254, stMax: -0x250,
  vitality: -0x248, attunement: -0x240, endurance: -0x238,
  strength: -0x230, dexterity: -0x228, intelligence: -0x220,
  faith: -0x218, humanity: -0x204, resistance: -0x200,
  level: -0x1f8, souls: -0x1f4, soulsExtra: -0x1ec,
  name: -0x1e0, gender: -0x1be, class: -0x1ba,
  physique: -0x1b9, gift: -0x1b8, sin: -0x194,
  covenant: -0x175, hairStyle: -0x173, hairColor: -0x172,
  hairRgba: 0xe0a4, eyeRgba: 0xe0c4, skin: 0xe0f6,
  numItems: -0xc, numKeys: -0x8, lastIndex: 0xe000,
  attuneIds: 0xe004, attuneStride: 8, attuneCount: 12,
  usableIdx: 0xe068, usableId: -0x20, usableCount: 5,
  weaponIdx: -0xc8, weaponId: -0x5c, weaponCount: 4, equipCount: 4,
  ammoIdx: -0xb8, ammoId: -0x4c,
  armorIdx: -0xa8, armorId: -0x3c,
  ringIdx: -0x94, ringId: -0x28, ringCount: 2,
  hairStyleId: -0x2c,
});

export const PROFILES = {
  ptde: {
    id: 'ptde',
    label: 'Dark Souls: Prepare to Die Edition',
    anchor: { type: 'ptde-name' },
    invBaseFromAnchor: 0xd1,
    inventoryAnchor: hexToBytes('0000000000000000A0BB0D00'),
    inventorySearchStart: 0x988,
    widths: { level: 4, stats: 4, humanity: 4, hp: 4, stamina: 4 },
    ngPlus: 0xe248, // 0x1E514 - invBase
    warpBonfire: 0x1ee72, // 0x1F13E - invBase
    deaths: 0x1ee4c, // 0x1F118 - invBase
    // Bottomless Box: same 2048x32 layout as DSR (PtDE binary sl12 §3);
    // located by the same fail-closed validator at attune + 0x130.
    boxCount: BOX_COUNT,
    // PtDE NetBonfireDb on-disk form (sl18): [u16 size=11][u32 id][u16 state]
    // 20-byte stride, verified on PS3 BE saves (AmonRa/PS3Dave).
    bonfireFormat: 'ptde',
    fields: SHARED,
  },
  dsr: {
    id: 'dsr',
    label: 'Dark Souls: Remastered',
    anchor: {
      type: 'marker',
      bytes: hexToBytes('00FFFFFFFF000000000000000000000000FFFFFFFF'),
    },
    invBaseFromAnchor: 0xd1,
    inventoryAnchor: hexToBytes('0000000000000000A0BB0D00'),
    inventorySearchStart: 0x988,
    // Real PC save (Stalker0111): level/attributes/humanity are stored as
    // u32 at the same stride-8 slots as PtDE/Switch (high bytes zero), not
    // the u16/u8 widths earlier external references reported.
    widths: { level: 4, stats: 4, humanity: 4, hp: 4, stamina: 4 },
    inventoryFormat: 'dsr',
    // The inventory container serializes one 0xE000-byte block (2048 records)
    // in the platform-generic code (verified in the Switch binary); PC uses
    // the same container, so derive the base from attunement here too.
    inventoryCount: INVENTORY_COUNT,
    inventoryFromAttune: true,
    // PC post-stat region sits 0x10 before Switch's (verified on a real PC
    // save: attunement at body 0xE360, equipment at statBase+0x2C, box at
    // attunement+0x130). Appearance fields keep the shared offsets.
    fieldOverrides: {
      attuneIds: 0xe08c,
      weaponIds: 0x2c, ammoIds: 0x3c, armorIds: 0x4c,
      hairStyleId: 0x5c, ringIds: 0x60, usableIds: 0x68,
    },
    // Box location is by analogy with Switch (same struct layout, different
    // attunement base); the locator validates the candidate before use.
    boxCount: BOX_COUNT,
    ngPlus: 0x1e2d6, // m + 0x1E3A7, relative to invBase
    warpBonfire: 0x1f02a, // 0x1F2FE - invBase
    deaths: 0x1f00c, // 0x1F2D8 - invBase
    fields: SHARED,
  },
  // Switch kept DSR field positions but stores stats as 32-bit values like PtDE.
  // Its marker bytes also differ, so validation is done by stat-block search.
  'dsr-switch': {
    id: 'dsr-switch',
    label: 'Dark Souls: Remastered (Switch)',
    anchor: { type: 'none' },
    invBaseFromAnchor: 0xd1,
    inventoryAnchor: null,
    inventorySearchStart: 0,
    widths: { level: 4, stats: 4, humanity: 4, hp: 4, stamina: 4 },
    inventoryFormat: 'dsr',
    // Real save: the array is 2048 records ending at the attunement table
    // (0xE370), exactly like PtDE's 64 util/key slots + 1984 item slots.
    // 2048 * 28 = 0xE000, so the id base is attune - 0xE000 = 0x370.
    inventoryCount: INVENTORY_COUNT,
    inventoryFromAttune: true,
    boxCount: BOX_COUNT,
    fieldOverrides: {
      gender: -0x18c, class: -0x188, physique: -0x187, gift: -0x186,
      covenant: -0x145, hairStyle: -0x143, hairColor: -0x144,
      attuneIds: 0xe09c,
      weaponIds: 0x3c, ammoIds: 0x4c, armorIds: 0x5c,
      hairStyleId: 0x6c, ringIds: 0x70, usableIds: 0x78,
    },
    ngPlus: 0x1e2d6,
    warpBonfire: 0x1f02a,
    deaths: 0x1f00c,
    fields: SHARED,
  },
  // Placeholder for the planned DS2 editor: same adapter/profile machinery,
  // different anchor + field table. Do not use yet.
  ds2: {
    id: 'ds2',
    label: 'Dark Souls II',
    anchor: { type: 'none' },
    invBaseFromAnchor: 0,
    inventoryAnchor: null,
    inventorySearchStart: 0,
    widths: { level: 2, stats: 2, humanity: 2, hp: 4, stamina: 4 },
    ngPlus: null,
    fields: null,
    todo: true,
  },
};

export function getProfile(id) {
  const p = PROFILES[id];
  if (!p) throw new Error(`Unknown game profile: ${id}`);
  return p;
}

// Locate the stat anchor 'm' by content. This is deliberately strict: a
// false positive would mean writing to the wrong part of a save.
export function findAnchor(body, profile, le = true) {
  const a = profile.anchor;
  if (a.type === 'marker') {
    let at = findBytes(body, a.bytes, 0);
    while (at !== -1) {
      if (validStatBlock(body, at, profile, le)) return at;
      at = findBytes(body, a.bytes, at + 1);
    }
    return -1;
  }
  if (a.type === 'ptde-name') {
    // Name sits at m + fields.name. Scan plausible UTF-16 names and verify
    // the stat block that would sit next to them.
    // name = invBase + fields.name, invBase = m + invBaseFromAnchor
    // => m = name - fields.name - invBaseFromAnchor
    const nameDelta = -profile.fields.name - profile.invBaseFromAnchor;
    for (let p = 0; p + 4 < body.length; p++) {
      const c0 = le ? (body[p] | (body[p + 1] << 8)) : ((body[p] << 8) | body[p + 1]);
      if (c0 < 0x20 || c0 > 0x7e) continue;
      const m = p + nameDelta;
      if (m < 0 || m + 0x200 > body.length) break;
      // The derived inventory must fit in the body; without this, garbage
      // near the end of non-slot files (e.g. PS3 save-index USER.DAT
      // variants) can false-positive the stat-block check.
      if (m + profile.invBaseFromAnchor + INVENTORY_COUNT * INVENTORY_STRIDE > body.length) continue;
      if (validStatBlock(body, m, profile, le)) return m;
    }
    return -1;
  }
  return -1;
}

function validStatBlock(body, m, profile, le = true) {
  if (m < 0 || m + 0x100 > body.length) return false;
  const f = profile.fields;
  const w = profile.widths;
  const read = (off, width) => {
    if (m + off + width > body.length) return null;
    let v = 0;
    if (le) {
      for (let i = 0; i < width; i++) v |= body[m + off + i] << (i * 8);
    } else {
      for (let i = 0; i < width; i++) v = (v << 8) | body[m + off + i];
    }
    return v;
  };
  const base = profile.invBaseFromAnchor;
  const level = read(f.level + base, w.level);
  if (level == null || level < 1 || level > 838) return false;
  for (const key of ['vitality', 'attunement', 'endurance', 'strength', 'dexterity', 'resistance', 'intelligence', 'faith']) {
    const v = read(f[key] + base, w.stats);
    if (v == null || v < 1 || v > 99) return false;
  }
  return true;
}

// Validate a candidate inventory base directly (used when the marker anchor is
// absent, e.g. on Switch saves where the DSR marker was not found).
export function validateInventoryBase(body, profile, invBase, le = true) {
  if (!Number.isInteger(invBase) || invBase < 0) return false;
  const f = profile.fields;
  const read = (rel, width) => {
    const off = invBase + rel;
    if (off < 0 || off + width > body.length) return null;
    let v = 0;
    if (le) {
      for (let i = 0; i < width; i++) v |= body[off + i] << (i * 8);
    } else {
      for (let i = 0; i < width; i++) v = (v << 8) | body[off + i];
    }
    return v >>> 0;
  };
  const level = read(f.level, profile.widths.level);
  if (level == null || level < 1 || level > 838) return false;
  for (const key of ['vitality', 'attunement', 'endurance', 'strength', 'dexterity', 'resistance', 'intelligence', 'faith']) {
    const v = read(f[key], profile.widths.stats);
    if (v == null || v < 1 || v > 99) return false;
  }
  return true;
}

/*
 * Fallback used when the release-specific marker/name anchor is not present
 * (seen on some Switch saves): scan for a statistically valid DS1 stat block
 * and derive m from the level field. Extra sanity checks keep false positives
 * extremely unlikely.
 */
export function findAnchorByStats(body, profile, le = true) {
  const f = profile.fields;
  const base = profile.invBaseFromAnchor;
  const levelRel = f.level + base;
  const w = profile.widths;
  const read = (off, width) => {
    if (off < 0 || off + width > body.length) return null;
    let v = 0;
    if (le) {
      for (let i = 0; i < width; i++) v |= body[off + i] << (i * 8);
    } else {
      for (let i = 0; i < width; i++) v = (v << 8) | body[off + i];
    }
    return v >>> 0;
  };
  for (let m = 0; m + 0x200 < body.length; m++) {
    if (m + base + INVENTORY_COUNT * INVENTORY_STRIDE > body.length) continue;
    if (!validStatBlock(body, m, profile, le)) continue;
    const inv = m + base;
    const souls = read(inv + f.souls, 4);
    const hp = read(inv + f.hpMax, 4);
    const st = read(inv + f.stMax, 4);
    if (souls == null || souls > 2000000000) continue;
    if (hp == null || hp === 0 || hp > 10000000) continue;
    if (st == null || st === 0 || st > 10000000) continue;
    // Name must be a short UTF-16 string of printable characters.
    let chars = 0;
    let ok = true;
    for (let p = inv + f.name; p + 1 < inv + f.name + 0x1a; p += 2) {
      const c = le ? (body[p] | (body[p + 1] << 8)) : ((body[p] << 8) | body[p + 1]);
      if (c === 0) break;
      if (c < 0x20 || c > 0x7e) { ok = false; break; }
      chars++;
      if (chars > 13) { ok = false; break; }
    }
    if (ok && chars >= 2) return m;
  }
  return -1;
}

/*
 * DSR inventory is a separate array of 28-byte records, each:
 *   +0 u32 numeric item id (matches the low 32 bits of a PtDE DB id)
 *   +4 u32 quantity
 *   +8 u32 handle/descriptor
 *   +12 u32 enabled flag
 *   +16 u32 durability
 *   +20..+27 padding
 * It starts 8 bytes after the 12-byte pattern below.
 */
export function findDsrInventoryBase(body) {
  const pattern = hexToBytes('0000000000000000A0BB0D00');
  const at = findBytes(body, pattern, 0x800);
  if (at === -1) return -1;
  return at + 8;
}

export function findInventoryBase(body, profile, anchor, le = true) {
  // The name/marker anchor and the inventory move together with the character
  // block, so the derived base is the primary source of truth. The byte-pattern
  // search is only a fallback for unusual save shapes.
  const derived = anchor + profile.invBaseFromAnchor;
  if (derived >= 0 && derived + INVENTORY_COUNT * INVENTORY_STRIDE <= body.length) return derived;
  if (profile.inventoryAnchor) {
    let pattern = profile.inventoryAnchor;
    if (!le) {
      pattern = new Uint8Array(pattern.length);
      for (let i = 0; i < pattern.length; i += 4) {
        for (let j = 0; j < 4 && i + j < pattern.length; j++) pattern[i + j] = profile.inventoryAnchor[i + 3 - j];
      }
    }
    const found = findBytes(body, pattern, profile.inventorySearchStart);
    if (found !== -1) return found + 4;
  }
  return derived;
}
