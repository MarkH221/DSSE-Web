/*
 * character.js - shared DS1/DSR character model.
 *
 * All offsets come from model/offsets.js and are relative to the inventory
 * base located by anchor. Platform quirks (endianness of multi-byte fields
 * and of the 8-byte item ID) are injected by the adapter, not hard-coded.
 */

import {
  u8, u16, u32, i32, f32, writeU8, writeU16, writeU32, writeI32,
  bytesToHex, clone, utf16leToString, utf16beToString,
  stringToUtf16le, stringToUtf16be, clamp,
} from '../core/bytes.js';
import {
  INVENTORY_COUNT, INVENTORY_STRIDE, BOX_STRIDE, KEY_SLOTS, EMPTY_ID,
  findAnchor, findAnchorByStats, findInventoryBase, findDsrInventoryBase,
  validateInventoryBase, INVENTORY_COUNT_DSR,
} from './offsets.js';
import { ITEMS } from '../../data/items.js';
import { EXTRA_ITEMS } from '../../data/extraItemIds.js';
import { resolveDsrItem } from './dsr-items.js';
import { DS1_BONFIRES, BONFIRE_STATES } from '../../data/bonfires.js';
import { findDsrBoxBase, readDsrBox, writeDsrBoxItem } from '../formats/dsr-storage.js';
export { resolveDsrItem };

const ITEM_BY_ID = new Map(ITEMS.map((it) => [it.i, it]));
const EXTRA_BY_ID = new Map(EXTRA_ITEMS.map((it) => [it.i, it]));
const EXTRA_BY_LOW = new Map();
const ITEM_BY_LOW = new Map();
for (const it of ITEMS) {
  const low = parseInt(it.i.slice(8), 16);
  if (!Number.isNaN(low) && !ITEM_BY_LOW.has(low)) ITEM_BY_LOW.set(low, it);
}
for (const it of EXTRA_ITEMS) {
  const low = parseInt(it.i.slice(8), 16);
  if (!Number.isNaN(low) && !EXTRA_BY_LOW.has(low)) EXTRA_BY_LOW.set(low, it);
}
function extraSection(id) {
  const type = String(id).slice(0, 8);
  return { '00000000': 'Weapons', '10000000': 'Armor', '20000000': 'Rings', '40000000': 'Usable Items' }[type] || 'Unknown';
}

const STAT_KEYS = ['vitality', 'attunement', 'endurance', 'strength', 'dexterity', 'resistance', 'intelligence', 'faith'];

export const CLASS_NAMES = ['Warrior', 'Knight', 'Wanderer', 'Thief', 'Bandit', 'Hunter', 'Sorcerer', 'Pyromancer', 'Cleric', 'Deprived'];
// Starting attributes per class, in STAT_KEYS order, plus starting soul
// level. Verified against real saves: Warrior at Vit40/Att10/End40/Str40/
// Dex18/Res11/Int9/Fai9 -> 95, and Knight at all-99 -> 711.
export const CLASS_BASE_STATS = [
  { stats: [11, 8, 12, 13, 13, 11, 9, 9], level: 4 },   // Warrior
  { stats: [14, 10, 10, 11, 11, 10, 9, 11], level: 5 }, // Knight
  { stats: [10, 11, 10, 10, 14, 12, 11, 8], level: 3 }, // Wanderer
  { stats: [9, 11, 9, 9, 15, 10, 12, 11], level: 5 },   // Thief
  { stats: [12, 8, 14, 14, 9, 11, 8, 10], level: 4 },   // Bandit
  { stats: [11, 9, 11, 12, 14, 11, 9, 9], level: 4 },   // Hunter
  { stats: [8, 15, 8, 9, 11, 8, 15, 8], level: 3 },     // Sorcerer
  { stats: [10, 12, 11, 12, 9, 12, 10, 8], level: 1 },  // Pyromancer
  { stats: [11, 11, 9, 12, 8, 11, 8, 14], level: 2 },   // Cleric
  { stats: [11, 11, 11, 11, 11, 11, 11, 11], level: 6 }, // Deprived
];

// Soul level = class starting level + attribute points invested above
// the class base (per-attribute, clamped at the base). Returns null
// for an unknown class so callers can leave the stored level alone.
export function calculateSoulLevel(stats, classIdx) {
  const base = CLASS_BASE_STATS[classIdx];
  if (!base || !stats) return null;
  let level = base.level;
  STAT_KEYS.forEach((k, i) => {
    level += Math.max(0, (Number(stats[k]) || 0) - base.stats[i]);
  });
  return Math.max(1, level);
}
// Order used by the original editor's designer (verified: index 8 = Old Witch's Ring).
export const GIFT_NAMES = ['None', 'Divine Blessing', 'Black Firebombs', 'Twin Humanities', 'Binoculars', 'Pendant', 'Master Key', "Tiny Being's Ring", "Old Witch's Ring"];
export const COVENANT_NAMES = ['None', 'Way of White', 'Princess\'s Guard', 'Warrior of Sunlight', 'Darkwraith', 'Path of the Dragon', 'Gravelord Servant', 'Forest Hunter', 'Darkmoon Blade', 'Chaos Servant'];
export const HAIR_NAMES = ['Shaved', 'Balding', 'Short', 'Long', 'Flowing', 'Curly', 'Wavy', 'Spiked', 'Braid', 'Bobbed'];
export const HAIR_COLORS = ['Black', 'Brown', 'Blonde', 'Red', 'White', 'Blue', 'Green', 'Purple', 'Grey', 'Auburn'];

export function itemName(id) {
  return ITEM_BY_ID.get(id)?.n || EXTRA_BY_ID.get(id)?.n || (id === EMPTY_ID ? 'Empty Slot' : 'Unknown');
}

export function itemSection(id) {
  return ITEM_BY_ID.get(id)?.c || (EXTRA_BY_ID.has(id) ? extraSection(id) : (id === EMPTY_ID ? 'Empty' : 'Unknown'));
}

// Scan a body for the NetBonfireDb run: longest run of 20-byte records with
// known bonfire ids, valid states, no repeats (every byte alignment).
// DSR records are plain {u32 id, u32 state} (state at +4, u32). PtDE records
// (verified on PS3 BE saves, sl18) are the archiver stream form:
// [u16 size=11][u32 id][u16 state][u16 field][3 bytes][padding to 20] —
// payload is the PC serializer's 11 bytes (id + u16 + u16 + 3xu8). Records
// exist only for bonfires the character has discovered (fresh chars: the two
// Asylum bonfires), so the PtDE run may be as short as 2; the size prefix +
// known id + valid u16 state makes false positives negligible.
export function scanBonfireRecords(body, le = true, format = 'dsr') {
  const byId = new Set(DS1_BONFIRES.map((b) => b.id));
  const validStates = new Set(Object.keys(BONFIRE_STATES).map(Number));
  let best = null;
  if (format === 'ptde') {
    for (let start = 2; start + 20 <= body.length; start++) {
      if (u16(body, start - 2, le) !== 11) continue;
      const records = [];
      const seen = new Set();
      for (let p = start; p + 18 <= body.length; p += 20) {
        if (u16(body, p - 2, le) !== 11) break;
        const id = u32(body, p, le);
        const state = u16(body, p + 4, le);
        if (!byId.has(id) || !validStates.has(state) || seen.has(id)) break;
        seen.add(id);
        records.push({ id, state, offset: p });
      }
      if (records.length >= 2 && (!best || records.length > best.length)) best = records;
    }
    return best;
  }
  for (let start = 0; start + 20 <= body.length; start++) {
    if (!byId.has(u32(body, start, le))) continue;
    const records = [];
    const seen = new Set();
    for (let p = start; p + 20 <= body.length; p += 20) {
      const id = u32(body, p, le);
      const state = u32(body, p + 4, le);
      if (!byId.has(id) || !validStates.has(state) || seen.has(id)) break;
      seen.add(id);
      records.push({ id, state, offset: p });
    }
    if (records.length >= 5 && (!best || records.length > best.length)) best = records;
  }
  return best;
}

// Copy bonfire states from srcBody into dstBody (matched by bonfire id).
// Used to keep the BND4 entry-10 system copy in sync: the game appears to
// load bonfire states from that shadow copy, so slot-only edits were being
// overwritten on the next in-game save. Returns true if anything changed.
export function syncBonfireStates(dstBody, srcBody, le = true, format = 'dsr') {
  const src = scanBonfireRecords(srcBody, le, format);
  const dst = scanBonfireRecords(dstBody, le, format);
  if (!src || !dst) return false;
  const dstById = new Map(dst.map((r) => [r.id, r.offset]));
  let changed = false;
  for (const r of src) {
    const off = dstById.get(r.id);
    if (off == null) continue;
    if (format === 'ptde') {
      if (u16(dstBody, off + 4, le) !== r.state) {
        writeU16(dstBody, off + 4, r.state, le);
        changed = true;
      }
    } else if (u32(dstBody, off + 4, le) !== (r.state >>> 0)) {
      writeU32(dstBody, off + 4, r.state >>> 0, le);
      changed = true;
    }
  }
  return changed;
}

export class Character {
  constructor({ body, profile, endian = 'little', idLittle = true, slotIndex = 0, slotName = '', invBaseHint = null, writeNameOnSave = true }) {
    this.body = body;
    this.profile = profile;
    this.endian = endian;
    // The original editor disabled name editing on PC. Adapters that mirror it
    // opt out explicitly; console and DSR adapters keep full identity editing.
    this.writeNameOnSave = writeNameOnSave;
    this.le = endian === 'little';
    this.bonfireFormat = profile.bonfireFormat || 'dsr';
    this.idLittle = idLittle;
    this.slotIndex = slotIndex;
    this.slotName = slotName;
    this.strict = true;
    this.anchor = findAnchor(body, profile, this.le);
    this.anchorSource = this.anchor !== -1 ? 'marker/name' : 'none';
    if (this.anchor === -1) {
      this.anchor = findAnchorByStats(body, profile, this.le);
      if (this.anchor !== -1) this.anchorSource = 'stat-scan';
    }
    this.statBase = this.anchor === -1 ? -1 : findInventoryBase(body, profile, this.anchor, this.le);
    if ((this.statBase < 0 || !validateInventoryBase(body, profile, this.statBase, this.le)) && invBaseHint != null) {
      if (validateInventoryBase(body, profile, invBaseHint, this.le)) {
        this.statBase = invBaseHint;
        this.anchor = invBaseHint - profile.invBaseFromAnchor;
        this.anchorSource = 'hint';
      }
    }
    // DSR keeps its inventory in a different region from the stat block.
    this.dsrInventory = profile.inventoryFormat === 'dsr';
    this.inventoryCount = this.dsrInventory
      ? (profile.inventoryCount || INVENTORY_COUNT_DSR)
      : INVENTORY_COUNT;
    this.invBase = this.dsrInventory
      ? findDsrInventoryBase(body)
      : this.statBase;
    // Some DSR releases place the inventory as a fixed-size array directly
    // before the attunement table (Switch: 2048 records ending at 0xE370).
    // That boundary is exact, unlike the Fists anchor, which can sit anywhere
    // inside the array.
    if (this.dsrInventory && profile.inventoryFromAttune && this.statBase >= 0) {
      const derived = this.at('attuneIds') - this.inventoryCount * INVENTORY_STRIDE;
      if (derived >= 4 && derived + this.inventoryCount * INVENTORY_STRIDE <= body.length) {
        this.invBase = derived;
      }
    }
    // Bottomless Box: located after the attunement table and validated
    // record-by-record; -1 means "not present / not recognized". PtDE uses
    // the identical 32-byte record layout (sl12 §3), big-endian on consoles.
    this.boxCount = profile.boxCount || 0;
    this.boxBase = -1;
    if (this.boxCount > 0 && this.statBase >= 0) {
      this.boxBase = findDsrBoxBase(body, this.at('attuneIds'), this.boxCount, this.le);
    }
    if (this.statBase < 0 || this.invBase < 0 ||
        this.invBase + this.inventoryCount * INVENTORY_STRIDE > body.length) {
      this.strict = false;
    }
  }

  readBox() {
    if (!this.valid || this.boxBase < 0) return { base: -1, count: 0, items: [] };
    if (this.dsrInventory) return readDsrBox(this.body, this.boxBase, this.boxCount, this.le);
    // PtDE: same record layout, names/sections from the PtDE tables.
    const resolve = (type, low) => {
      const hex = `${type.toString(16).toUpperCase().padStart(8, '0')}${low.toString(16).toUpperCase().padStart(8, '0')}`;
      const name = itemName(hex);
      return name !== 'Unknown' ? { name, section: itemSection(hex) } : null;
    };
    return readDsrBox(this.body, this.boxBase, this.boxCount, this.le, resolve);
  }

  writeBoxItem(item) {
    if (!this.valid || this.boxBase < 0) return;
    const box = { base: this.boxBase, count: this.boxCount };
    writeDsrBoxItem(this.body, box, item, this.le);
  }

  /*
   * Bonfires are a NetBonfireDb list of 20-byte {id, state} records whose
   * position moves between saves, so it is located by content: the longest
   * run of consecutive records with a known bonfire id, a valid state
   * (0 undiscovered / 10 lit / 20/30/40 kindled +1/+2/+3) and no repeats.
   * Verified on real saves: 38 records at body 0x361C8 on DSR Switch
   * (4-aligned), and all 43 records on DSR PC starting at body 0x36143
   * (record type word at 0x3613F, ids at offsets ≡ 3 mod 4) — so the scan
   * must try every byte alignment, not just 4-aligned starts.
   */
  readBonfires() {
    const empty = { base: -1, records: [] };
    if (!this.valid) return empty;
    const found = scanBonfireRecords(this.body, this.le, this.bonfireFormat);
    if (!found) return empty;
    const byId = new Map(DS1_BONFIRES.map((b) => [b.id, b]));
    return {
      base: found[0].offset,
      records: found.map((r, i) => ({ index: i, ...r, name: byId.get(r.id).name, area: byId.get(r.id).area })),
    };
  }

  get valid() { return this.strict && this.anchor !== -1 && this.statBase >= 0; }
  get f() { return this.profile.fields; }
  at(key, extra = 0) {
    const rel = this.profile.fieldOverrides?.[key] ?? this.f[key];
    return this.statBase + rel + extra;
  }

  readScalar(key, width) {
    const off = this.at(key);
    if (off < 0 || off + width > this.body.length) return 0;
    if (width === 1) return u8(this.body, off);
    if (width === 2) return u16(this.body, off, this.le);
    return u32(this.body, off, this.le);
  }

  writeScalar(key, width, value) {
    const off = this.at(key);
    if (off < 0 || off + width > this.body.length) return;
    if (width === 1) writeU8(this.body, off, value);
    else if (width === 2) writeU16(this.body, off, value, this.le);
    else writeU32(this.body, off, value, this.le);
  }

  readIdAt(rec) {
    let s = '';
    for (let h = 0; h < 2; h++) {
      const v = u32(this.body, rec + h * 4, this.idLittle);
      s += v.toString(16).padStart(8, '0').toUpperCase();
    }
    return s;
  }

  writeIdAt(rec, id) {
    const hex = String(id).replace(/[^0-9a-fA-F]/g, '').toUpperCase().padStart(16, '0').slice(-16);
    for (let h = 0; h < 2; h++) {
      writeU32(this.body, rec + h * 4, parseInt(hex.substr(h * 8, 8), 16), this.idLittle);
    }
  }

  readName() {
    if (!this.valid) return '';
    const off = this.at('name');
    const max = 13;
    return this.le
      ? utf16leToString(this.body, off, max)
      : utf16beToString(this.body, off, max);
  }

  // Cheap identity read for slot-picker labels: avoids a full read()
  // (inventory/box/bonfires/equipment) just to name and level a slot.
  readIdentity() {
    if (!this.valid) return null;
    return {
      name: this.readName() || '',
      level: this.readScalar('level', this.profile.widths.level),
    };
  }

  writeName(name) {
    if (!this.valid) return;
    const off = this.at('name');
    // Write only the characters and a single NUL terminator. Clearing the
    // whole 0x1A-byte field zeroes unrelated data that follows the name.
    const text = String(name).slice(0, 13);
    const bytes = this.le ? stringToUtf16le(text, text.length * 2) : stringToUtf16be(text, text.length * 2);
    this.body.set(bytes, off);
    writeU16(this.body, off + text.length * 2, 0, this.le);
  }

  readInventoryDsr() {
    const out = [];
    if (!this.valid) return out;
    for (let i = 0; i < this.inventoryCount; i++) {
      const rec = this.invBase + i * INVENTORY_STRIDE;
      const low = u32(this.body, rec, true);
      const type = u32(this.body, rec - 4, true);
      const dsr = low !== 0xffffffff && low !== 0 ? resolveDsrItem(type, low) : null;
      const db = ITEM_BY_LOW.get(low) || EXTRA_BY_LOW.get(low);
      const fullId = `${(type >>> 0).toString(16).toUpperCase().padStart(8, '0')}${low.toString(16).toUpperCase().padStart(8, '0')}`;
      out.push({
        index: i,
        id: low === 0xffffffff || low === 0 ? EMPTY_ID : fullId,
        name: dsr?.name || db?.n || (itemName(fullId) !== 'Unknown' ? itemName(fullId) : `Item ${low}`),
        section: dsr?.section || db?.c || (EXTRA_BY_LOW.has(low) ? extraSection(fullId) : 'Unknown'),
        // Empty/clean records are internal placeholder slots, never items the
        // user should see or edit directly (same rule as the original's
        // "EmptySlot" rows, which its UI deliberately skipped).
        internal: !!dsr?.internal || low === 0xffffffff || low === 0,
        quantity: i32(this.body, rec + 4, true),
        sort: db?.s || '',
        slotIndex: i,
        unlocked: u32(this.body, rec + 12, true),
        durability: i32(this.body, rec + 16, true),
        partial: 0,
        handle: u32(this.body, rec + 8, true),
        offset: rec,
      });
    }
    return out;
  }

  writeInventoryItemDsr(item) {
    const rec = this.invBase + item.index * INVENTORY_STRIDE;
    if (item.id === EMPTY_ID || !item.id) {
      // DSR empty-record template: id / handle / durability are 0xFFFFFFFF,
      // quantity and enabled flag are zero, and the final 8 bytes are zero.
      this.body.fill(0, rec, rec + INVENTORY_STRIDE);
      writeU32(this.body, rec - 4, 0xffffffff, true); // slot type = empty
      writeU32(this.body, rec, 0xffffffff, true);
      writeU32(this.body, rec + 8, 0xffffffff, true);
      writeU32(this.body, rec + 16, 0xffffffff, true);
      return;
    }
    const low = parseInt(String(item.id).slice(-8), 16) >>> 0;
    // Type word precedes the id in a fresh (empty) slot; rewriting it with the
    // value already stored there is a no-op for existing records.
    writeU32(this.body, rec - 4, parseInt(String(item.id).slice(0, 8), 16) >>> 0, true);
    writeU32(this.body, rec, low, true);
    writeI32(this.body, rec + 4, clamp(item.quantity ?? 1, 0, 999999999), true);
    // Preserve the game's handle when editing an existing item.
    if (item.handle != null) writeU32(this.body, rec + 8, item.handle >>> 0, true);
    // Enabled is a single byte in the game (strb at record+0x10 base-relative);
    // write only that byte and leave the rest of the word untouched.
    writeU8(this.body, rec + 12, (item.unlocked ?? 1) & 0xff);
    writeI32(this.body, rec + 16, item.durability ?? 0, true);
  }

  readInventory() {
    if (this.dsrInventory) return this.readInventoryDsr();
    const out = [];
    if (!this.valid) return out;
    for (let i = 0; i < INVENTORY_COUNT; i++) {
      const rec = this.invBase + i * INVENTORY_STRIDE;
      const id = this.readIdAt(rec);
      const packed = u32(this.body, rec + 12, this.le);
      out.push({
        index: i,
        id,
        name: itemName(id),
        section: itemSection(id),
        quantity: i32(this.body, rec + 8, this.le),
        sort: ((packed >>> 12) >>> 0).toString(16).toUpperCase().padStart(6, '0'),
        slotIndex: packed & 0xfff,
        unlocked: u32(this.body, rec + 16, true), // always little-endian in original
        durability: i32(this.body, rec + 20, this.le),
        partial: i32(this.body, rec + 24, this.le),
        offset: rec,
        // Empty records, the Fists bare-hand placeholder, and the empty
        // armour-slot placeholders are internal (same rule as DSR).
        internal: id === EMPTY_ID ||
          (id.slice(0, 8) === '00000000' && parseInt(id.slice(8), 16) === 900000) ||
          (id.slice(0, 8) === '10000000' && [900000, 901000, 902000, 903000].includes(parseInt(id.slice(8), 16))),
      });
    }
    return out;
  }

  writeInventoryItem(item) {
    if (!this.valid || !item || item.index < 0 || item.index >= this.inventoryCount) return;
    if (this.dsrInventory) { this.writeInventoryItemDsr(item); return; }
    const rec = this.invBase + item.index * INVENTORY_STRIDE;
    if (item.id === EMPTY_ID) {
      this.body.fill(0xff, rec, rec + 8);
      writeU32(this.body, rec + 8, 0, this.le);
      writeU32(this.body, rec + 12, 0xffffffff, this.le);
      writeU32(this.body, rec + 16, 0, true);
      writeU32(this.body, rec + 20, 0xffffffff, this.le);
      writeU32(this.body, rec + 24, 0, this.le);
      return;
    }
    this.writeIdAt(rec, item.id);
    writeI32(this.body, rec + 8, clamp(item.quantity ?? 1, 0, 999999999), this.le);
    const sortVal = parseInt(String(item.sort || '0').replace(/[^0-9a-fA-F]/g, ''), 16) || 0;
    const packed = (((sortVal & 0xfffff) << 12) | ((item.slotIndex ?? item.index) & 0xfff)) >>> 0;
    writeU32(this.body, rec + 12, packed, this.le);
    writeU32(this.body, rec + 16, item.unlocked ?? 1, true);
    writeI32(this.body, rec + 20, item.durability ?? 0, this.le);
    writeI32(this.body, rec + 24, item.partial ?? 0, this.le);
  }

  readEquipment(inventory) {
    const f = this.f;
    const out = { attunement: [], usable: [], weapon: [], ammo: [], armor: [], ring: [], hairStyleId: 0 };
    if (!this.valid) return out;
    for (let i = 0; i < f.attuneCount; i++) {
      const off = this.at('attuneIds', i * f.attuneStride);
      const id = u32(this.body, off, this.le);
      const raw = u32(this.body, off + 4, this.le);
      const entry = this.dsrInventory ? resolveDsrItem(0x40000000, id) : ITEM_BY_LOW.get(id);
      out.attunement.push({ index: i, id: id === 0xffffffff ? null : id, name: entry?.name || entry?.n || (id === 0xffffffff ? '' : 'Unknown'), count: Math.round(raw / 3) });
    }
    if (this.dsrInventory) {
      // DSR stores equipped items as direct numeric IDs at statBase+0x3C:
      // 4 weapons, 4 ammo, 4 armour, hair-style ID, 2 rings, 5 quick items.
      const dsrGroup = (key, count, type) => {
        const res = [];
        for (let i = 0; i < count; i++) {
          const id = u32(this.body, this.at(key, i * 4), this.le);
          const info = id === 0xffffffff ? null : resolveDsrItem(type, id);
          const invIndex = inventory.findIndex((it) => it.id !== EMPTY_ID && parseInt(it.id.slice(-8), 16) === id);
          res.push({ index: i, invIndex: invIndex < 0 ? 0xffffffff : invIndex, lowId: id, id, type, name: info?.name || '' });
        }
        return res;
      };
      out.weapon = dsrGroup('weaponIds', f.weaponCount, 0);
      out.ammo = dsrGroup('ammoIds', f.equipCount, 0);
      out.armor = dsrGroup('armorIds', f.equipCount, 0x10000000);
      out.ring = dsrGroup('ringIds', f.ringCount, 0x20000000);
      out.usable = dsrGroup('usableIds', f.usableCount, 0x40000000);
      out.hairStyleId = u32(this.body, this.at('hairStyleId'), this.le);
      return out;
    }
    const readGroup = (idxKey, idKey, count) => {
      const res = [];
      for (let i = 0; i < count; i++) {
        const idx = u32(this.body, this.at(idxKey, i * 4), this.le);
        const id = u32(this.body, this.at(idKey, i * 4), this.le);
        const inv = idx >= 0 && idx < inventory.length ? inventory[idx] : null;
        res.push({ index: i, invIndex: idx, lowId: id, name: inv?.name || ITEM_BY_LOW.get(id)?.n || '' });
      }
      return res;
    };
    out.usable = readGroup('usableIdx', 'usableId', f.usableCount);
    out.weapon = readGroup('weaponIdx', 'weaponId', f.weaponCount);
    out.ammo = readGroup('ammoIdx', 'ammoId', f.equipCount);
    out.armor = readGroup('armorIdx', 'armorId', f.equipCount);
    out.ring = readGroup('ringIdx', 'ringId', f.ringCount);
    out.hairStyleId = u32(this.body, this.at('hairStyleId'), this.le);
    return out;
  }

  writeEquipmentGroup(key, idxKey, idKey, group, inventory) {
    if (!this.valid || !Array.isArray(group)) return;
    for (let i = 0; i < group.length; i++) {
      const slot = group[i];
      const invIndex = Number.isInteger(slot.invIndex) ? slot.invIndex : 0xffffffff;
      const item = invIndex >= 0 && inventory[invIndex] ? inventory[invIndex] : null;
      const low = item ? parseInt(item.id.slice(8), 16) : (slot.lowId ?? 0xffffffff);
      writeU32(this.body, this.at(idxKey, i * 4), invIndex >>> 0, this.le);
      writeU32(this.body, this.at(idKey, i * 4), (low >>> 0), this.le);
    }
  }

  writeEquipment(equip, inventory) {
    if (!this.valid || !equip) return;
    const f = this.f;
    for (let i = 0; i < Math.min(f.attuneCount, equip.attunement?.length || 0); i++) {
      const s = equip.attunement[i];
      const off = this.at('attuneIds', i * f.attuneStride);
      writeU32(this.body, off, (s.id == null ? 0xffffffff : s.id) >>> 0, this.le);
      writeU32(this.body, off + 4, clamp(Math.round((s.count || 0) * 3), 0, 0xffffffff) >>> 0, this.le);
    }
    if (this.dsrInventory) {
      const dsrWrite = (key, group) => {
        if (!Array.isArray(group)) return;
        for (let i = 0; i < group.length; i++) {
          const s = group[i];
          let id = s.id ?? s.lowId ?? 0xffffffff;
          if (s.invIndex >= 0 && inventory[s.invIndex]) {
            const it = inventory[s.invIndex];
            if (it.id !== EMPTY_ID) id = parseInt(it.id.slice(-8), 16) >>> 0;
          }
          writeU32(this.body, this.at(key, i * 4), id >>> 0, this.le);
        }
      };
      dsrWrite('weaponIds', equip.weapon);
      dsrWrite('ammoIds', equip.ammo);
      dsrWrite('armorIds', equip.armor);
      dsrWrite('ringIds', equip.ring);
      dsrWrite('usableIds', equip.usable);
      if (equip.hairStyleId != null) writeU32(this.body, this.at('hairStyleId'), equip.hairStyleId >>> 0, this.le);
      return;
    }
    this.writeEquipmentGroup('usable', 'usableIdx', 'usableId', equip.usable, inventory);
    this.writeEquipmentGroup('weapon', 'weaponIdx', 'weaponId', equip.weapon, inventory);
    this.writeEquipmentGroup('ammo', 'ammoIdx', 'ammoId', equip.ammo, inventory);
    this.writeEquipmentGroup('armor', 'armorIdx', 'armorId', equip.armor, inventory);
    this.writeEquipmentGroup('ring', 'ringIdx', 'ringId', equip.ring, inventory);
    if (equip.hairStyleId != null) writeU32(this.body, this.at('hairStyleId'), equip.hairStyleId >>> 0, this.le);
  }

  read() {
    const w = this.profile.widths;
    // The game displays the first pair (current / equipment-adjusted max).
    // The third field is the unmodified base value; keep it separate.
    const stats = {
      hp: this.readScalar('hpCur', w.hp),
      hpMax: this.readScalar('hpMid', w.hp),
      hpBase: this.readScalar('hpMax', w.hp),
      stamina: this.readScalar('stCur', w.stamina),
      staminaMax: this.readScalar('stMid', w.stamina),
      staminaBase: this.readScalar('stMax', w.stamina),
      humanity: this.readScalar('humanity', w.humanity),
      souls: this.readScalar('souls', 4),
      level: this.readScalar('level', w.level),
    };
    for (const k of STAT_KEYS) stats[k] = this.readScalar(k, w.stats);
    const inv = this.valid ? this.readInventory() : [];
    const f = this.f;
    const appearance = this.valid ? {
      gender: u8(this.body, this.at('gender')),
      class: u8(this.body, this.at('class')),
      physique: u8(this.body, this.at('physique')),
      gift: u8(this.body, this.at('gift')),
      covenant: u8(this.body, this.at('covenant')),
      hairStyle: u8(this.body, this.at('hairStyle')),
      hairColor: u8(this.body, this.at('hairColor')),
      skin: u8(this.body, this.at('skin')),
      hairRgba: [0, 1, 2, 3].map((i) => f32(this.body, this.at('hairRgba', i * 4), this.le)),
      eyeRgba: [0, 1, 2, 3].map((i) => f32(this.body, this.at('eyeRgba', i * 4), this.le)),
      indictments: this.readScalar('sin', 4),
      ngPlus: this.profile.ngPlus != null && this.statBase + this.profile.ngPlus < this.body.length
        ? u16(this.body, this.statBase + this.profile.ngPlus, this.le) : 0,
    } : {};
    return {
      valid: this.valid,
      slot: this.slotIndex,
      slotName: this.slotName,
      name: this.readName(),
      stats,
      inventory: inv,
      box: this.readBox(),
      bonfires: this.readBonfires(),
      equipment: this.readEquipment(inv),
      appearance,
      counts: this.valid ? {
        items: u32(this.body, this.at('numItems'), this.le),
        keys: u32(this.body, this.at('numKeys'), this.le),
        lastIndex: u32(this.body, this.at('lastIndex'), this.le),
      } : null,
    };
  }

  write(model) {
    if (!this.valid) throw new Error('Cannot write: save slot could not be validated');
    const w = this.profile.widths;
    const s = model.stats || {};
    const put = (key, width, value) => {
      if (value != null && Number.isFinite(Number(value))) this.writeScalar(key, width, clamp(Math.trunc(Number(value)), 0, 0xffffffff));
    };
    put('hpCur', w.hp, s.hp); put('hpMid', w.hp, s.hpMax ?? s.hp);
    put('stCur', w.stamina, s.stamina); put('stMid', w.stamina, s.staminaMax ?? s.stamina);
    // PtDE's Writestatics (MainForm.cs:1909-1920) writes all three resource
    // fields: current, equipment-adjusted and base. DSR has no source for a
    // third field, so leave its base values untouched.
    if (!this.dsrInventory) {
      put('hpMax', w.hp, s.hpBase);
      put('stMax', w.stamina, s.staminaBase);
    }
    put('humanity', w.humanity, s.humanity);
    put('souls', 4, s.souls);
    put('level', w.level, s.level);
    for (const k of STAT_KEYS) put(k, w.stats, s[k]);
    if (model.name != null && this.writeNameOnSave) this.writeName(model.name);
    if (Array.isArray(model.inventory)) {
      // Only write records whose fields actually changed. Rewriting every
      // record (including empty ones) caused thousands of spurious diffs.
      const original = this.readInventory();
      for (const it of model.inventory) {
        const was = original[it.index];
        if (!was) continue;
        const same = was.id === it.id &&
          was.quantity === it.quantity &&
          was.durability === it.durability &&
          (was.partial ?? 0) === (it.partial ?? 0) &&
          (was.unlocked ?? 0) === (it.unlocked ?? 0) &&
          (this.dsrInventory
            ? was.handle === it.handle
            : was.sort === it.sort && was.slotIndex === it.slotIndex);
        if (!same) this.writeInventoryItem(it);
      }
      if (!this.dsrInventory) {
        let items = 0, keys = 0, last = 0;
        for (const it of model.inventory) {
          if (it.id === EMPTY_ID || !it.id) continue;
          if (it.index < KEY_SLOTS) keys++; else items++;
          last = Math.max(last, it.slotIndex ?? it.index);
        }
        writeU32(this.body, this.at('numItems'), items >>> 0, this.le);
        writeU32(this.body, this.at('numKeys'), keys >>> 0, this.le);
        writeU32(this.body, this.at('lastIndex'), last >>> 0, this.le);
      }
    }
    if (Array.isArray(model.box?.items) && this.boxBase >= 0) {
      // Same minimal-write rule as the carried inventory.
      const originalBox = this.readBox();
      for (const it of model.box.items) {
        const was = originalBox.items[it.index];
        if (!was) continue;
        const same = was.id === it.id &&
          was.quantity === it.quantity &&
          was.durability === it.durability &&
          was.handle === it.handle &&
          (was.partial ?? 0) === (it.partial ?? 0);
        if (!same) this.writeBoxItem(it);
      }
    }
    if (Array.isArray(model.bonfires?.records)) {
      for (const rec of model.bonfires.records) {
        if (rec.offset == null || rec.offset + 8 > this.body.length) continue;
        if (this.bonfireFormat === 'ptde') {
          if (u16(this.body, rec.offset + 4, this.le) !== rec.state) {
            writeU16(this.body, rec.offset + 4, rec.state, this.le);
          }
        } else if (u32(this.body, rec.offset + 4, this.le) !== (rec.state >>> 0)) {
          writeU32(this.body, rec.offset + 4, rec.state >>> 0, this.le);
        }
      }
    }
    if (model.equipment) this.writeEquipment(model.equipment, model.inventory || this.readInventory());
    if (model.appearance) {
      const a = model.appearance;
      const set8 = (key, v) => { if (v != null) writeU8(this.body, this.at(key), clamp(Math.trunc(v), 0, 255)); };
      set8('gender', a.gender); set8('class', a.class); set8('physique', a.physique);
      set8('gift', a.gift); set8('covenant', a.covenant);
      set8('hairStyle', a.hairStyle); set8('hairColor', a.hairColor); set8('skin', a.skin);
      if (a.indictments != null) this.writeScalar('sin', 4, a.indictments >>> 0);
      if (a.hairRgba) for (let i = 0; i < 4; i++) {
        const v = new DataView(this.body.buffer, this.body.byteOffset, this.body.byteLength);
        v.setFloat32(this.at('hairRgba', i * 4), a.hairRgba[i], this.le);
      }
      if (a.eyeRgba) for (let i = 0; i < 4; i++) {
        const v = new DataView(this.body.buffer, this.body.byteOffset, this.body.byteLength);
        v.setFloat32(this.at('eyeRgba', i * 4), a.eyeRgba[i], this.le);
      }
      if (a.ngPlus != null && this.profile.ngPlus != null) {
        const ngOff = this.statBase + this.profile.ngPlus;
        if (ngOff >= 0 && ngOff + 2 <= this.body.length) {
          writeU16(this.body, ngOff, a.ngPlus >>> 0, this.le);
        }
      }
    }
    return this.body;
  }

  availableSpot(keyItem) {
    const inv = this.readInventory();
    for (let i = keyItem ? 0 : KEY_SLOTS; i < this.inventoryCount; i++) {
      if (inv[i].id === EMPTY_ID) return i;
    }
    return -1;
  }

  // Saved-space handle high bits for a (type, id), copied from an existing
  // record of the same item when one exists (the load transform remaps
  // categories 0/1 per category, so a same-id donor reproduces the game's
  // own value). Falls back to 0, which the game itself produces on a
  // param-lookup miss (handle = slot index only). See research/sl6_inv28.md.
  donorHandleHigh(type, low, preferBox = false) {
    const matches = (hexId) => hexId !== EMPTY_ID
      && (parseInt(hexId.slice(0, 8), 16) >>> 0) === (type >>> 0)
      && (parseInt(hexId.slice(8, 16), 16) >>> 0) === (low >>> 0);
    const fromInv = () => {
      const hit = this.readInventory().find((x) => matches(x.id));
      return hit ? (hit.handle ?? 0) >>> 12 : null;
    };
    const fromBox = () => {
      if (this.boxBase < 0) return null;
      const hit = this.readBox().items.find((x) => matches(x.id));
      return hit ? (hit.handle ?? 0) >>> 12 : null;
    };
    const hit = preferBox ? (fromBox() ?? fromInv()) : (fromInv() ?? fromBox());
    return hit ?? 0;
  }

  durabilityForDsr(type, low) {
    // A donor record of the same item carries the game's own durability
    // (PtDE DB values differ for some DSR items, e.g. Claymore 250 vs 200).
    const matches = (hexId) => hexId !== EMPTY_ID
      && (parseInt(hexId.slice(0, 8), 16) >>> 0) === (type >>> 0)
      && (parseInt(hexId.slice(8, 16), 16) >>> 0) === (low >>> 0);
    const invHit = this.readInventory().find((x) => matches(x.id));
    if (invHit) return invHit.durability ?? 0;
    if (this.boxBase >= 0) {
      const boxHit = this.readBox().items.find((x) => matches(x.id));
      if (boxHit) return boxHit.durability ?? 0;
    }
    const base = low - (low % 1000);
    const db = ITEM_BY_LOW.get(low) || ITEM_BY_LOW.get(base)
      || EXTRA_BY_LOW.get(low) || EXTRA_BY_LOW.get(base);
    return db?.d ?? 0;
  }

  // Spawn a DSR item (entry = DSR_ITEMS row {t, id, n, c}) into the carried
  // inventory. Non-goods spawn one record per instance; goods stack (98/record
  // leaves headroom under the game's per-type caps). Returns records added.
  addDsrItem(entry, quantity = 1) {
    if (!this.dsrInventory || !this.valid || !entry) return null;
    const type = entry.t >>> 0;
    const low = entry.id >>> 0;
    const goods = type === 0x40000000;
    const isKey = /key/i.test(entry.n || '');
    const typeHex = type.toString(16).toUpperCase().padStart(8, '0');
    const lowHex = low.toString(16).toUpperCase().padStart(8, '0');
    const high = this.donorHandleHigh(type, low);
    const durability = this.durabilityForDsr(type, low);
    let remaining = Math.max(1, Math.min(9999, Math.trunc(Number(quantity) || 1)));
    let added = 0;
    // Goods stack onto an existing record of the same item, as the game's
    // acquisition path does, up to the per-record cap.
    if (goods) {
      const existing = this.readInventory().find((x) => x.id === `${typeHex}${lowHex}` && x.quantity > 0 && x.quantity < 99);
      if (existing) {
        const addQty = Math.min(99 - existing.quantity, remaining);
        this.writeInventoryItemDsr({ ...existing, quantity: existing.quantity + addQty });
        remaining -= addQty;
        added++;
      }
    }
    while (remaining > 0) {
      let spot = this.availableSpot(isKey);
      if (spot === -1 && !isKey) spot = this.availableSpot(true);
      if (spot === -1) break;
      const qty = goods ? Math.min(remaining, 99) : 1;
      this.writeInventoryItemDsr({
        index: spot,
        id: `${typeHex}${lowHex}`,
        quantity: qty,
        handle: (((high & 0xfffff) << 12) | (spot & 0xfff)) >>> 0,
        unlocked: 1,
        durability,
        partial: 0,
      });
      // Maintain the container counters the game serializes around the array:
      // visible/key counts just before it and the high-water word just after
      // (verified values on a real save: 263 / 8 / maxOccupied+1).
      const bump = (off) => {
        if (off >= 0 && off + 4 <= this.body.length) {
          writeU32(this.body, off, (u32(this.body, off, true) + 1) >>> 0, true);
        }
      };
      bump(this.invBase - 16);
      if (spot < KEY_SLOTS) bump(this.invBase - 12);
      const hwOff = this.invBase + this.inventoryCount * INVENTORY_STRIDE - 4;
      if (hwOff >= 0 && hwOff + 4 <= this.body.length && spot + 1 > u32(this.body, hwOff, true)) {
        writeU32(this.body, hwOff, spot + 1, true);
      }
      remaining -= qty;
      added++;
    }
    return added > 0 ? added : null;
  }

  // Spawn a DSR item into the Bottomless Box (same handle rules; the game
  // preserves handles verbatim on inv<->box transfer, and its placeholder
  // seeder mints handle = slot index when no param high exists).
  addBoxItem(entry, quantity = 1) {
    if (!this.dsrInventory || !this.valid || this.boxBase < 0 || !entry) return null;
    if (!this.readBox().items.length) return null;
    const type = entry.t >>> 0;
    const low = entry.id >>> 0;
    const goods = type === 0x40000000;
    const typeHex = type.toString(16).toUpperCase().padStart(8, '0');
    const lowHex = low.toString(16).toUpperCase().padStart(8, '0');
    const high = this.donorHandleHigh(type, low, true);
    const durability = this.durabilityForDsr(type, low);
    let remaining = Math.max(1, Math.min(9999, Math.trunc(Number(quantity) || 1)));
    let added = 0;
    // Goods stack onto an existing box record (the game's add routine does
    // exactly this); weapons/armour/rings stay one instance per record.
    if (goods) {
      const existing = this.readBox().items.find((x) => x.type === type && x.lowId === low && x.quantity > 0 && x.quantity < 99);
      if (existing) {
        const addQty = Math.min(99 - existing.quantity, remaining);
        this.writeBoxItem({ ...existing, quantity: existing.quantity + addQty });
        remaining -= addQty;
        added++;
      }
    }
    while (remaining > 0) {
      const spot = this.readBox().items.findIndex((x) => x.id === EMPTY_ID);
      if (spot === -1) break;
      const qty = goods ? Math.min(remaining, 99) : 1;
      this.writeBoxItem({
        index: spot,
        id: `${typeHex}${lowHex}`,
        type, lowId: low,
        quantity: qty,
        enabled: 1,
        handle: (((high & 0xfffff) << 12) | (spot & 0xfff)) >>> 0,
        durability,
        partial: 0,
      });
      // Box high-water word immediately after the array: highest occupied
      // slot index (verified: 172 on a save with max filled index 172).
      const hwOff = this.boxBase + this.boxCount * BOX_STRIDE;
      if (hwOff >= 0 && hwOff + 4 <= this.body.length && spot > u32(this.body, hwOff, true)) {
        writeU32(this.body, hwOff, spot, true);
      }
      remaining -= qty;
      added++;
    }
    return added > 0 ? added : null;
  }

  addItem(dbItem, quantity = 1) {
    if (this.dsrInventory) return null;
    const spot = this.availableSpot((dbItem.c || '').toLowerCase().includes('key'));
    if (spot === -1) return null;
    const packedSort = parseInt(dbItem.s, 16) || 0;
    const item = {
      index: spot, id: dbItem.i, name: dbItem.n, section: dbItem.c,
      quantity: Number(quantity) || 1, sort: dbItem.s,
      slotIndex: spot, unlocked: 1, durability: dbItem.d || 0, partial: 0,
    };
    this.writeInventoryItem(item);
    return item;
  }

  // Spawn a PtDE item (ITEMS row) into the Bottomless Box. Handles are
  // copied verbatim on inv<->box transfer in-game; for a fresh spawn we
  // copy a donor record's handle when one exists, else mint slot index
  // (the placeholder seeder's rule, same as DSR).
  addBoxItemPtde(dbItem, quantity = 1) {
    if (this.dsrInventory || !this.valid || this.boxBase < 0 || !dbItem) return null;
    const spot = this.readBox().items.findIndex((x) => x.id === EMPTY_ID);
    if (spot === -1) return null;
    const type = parseInt(String(dbItem.i).slice(0, 8), 16) >>> 0;
    const low = parseInt(String(dbItem.i).slice(8), 16) >>> 0;
    const donor = [...this.readBox().items, ...(this.valid ? this.readInventory() : [])]
      .find((x) => x.id === dbItem.i && x.handle != null);
    const item = {
      index: spot, id: dbItem.i, type, lowId: low,
      name: dbItem.n, section: dbItem.c,
      quantity: Number(quantity) || 1, enabled: 1,
      handle: donor ? donor.handle : spot,
      durability: dbItem.d || 0, partial: 0,
    };
    this.writeBoxItem(item);
    const hwOff = this.boxBase + this.boxCount * BOX_STRIDE;
    if (hwOff >= 0 && hwOff + 4 <= this.body.length && spot > u32(this.body, hwOff, this.le)) {
      writeU32(this.body, hwOff, spot, this.le);
    }
    return item;
  }
}
