/*
 * dsr-switch.js - Dark Souls: Remastered on Nintendo Switch.
 * Still a BND4-style archive, but the character entries are raw (no AES) and
 * each 0x60000-byte slot is protected by an MD5 stored in the 16 bytes before
 * it. EdiZon's Lua buffer is 1-based, so its pointer read at 0x51 maps to the
 * BND4 offset field at 0x50.
 */

import { slice, clone, u32 } from '../core/bytes.js';
import { md5 } from '../core/crypto.js';
import { parseBnd4, entryBytes, replaceEntry, isBnd4, bnd4PlatformInfo, zeroBnd4SaveId, findMirrorSlotIndex } from './bnd4.js';
import { Character, syncBonfireStates } from '../model/character.js';
import { getProfile } from '../model/offsets.js';

export const adapter = {
  id: 'dsr-switch',
  label: 'Dark Souls: Remastered (Switch)',
  game: 'dsr',
  endian: 'little',
  idLittle: true,
  async open(input) {
    const file = input.files?.find((f) => /DRAKS|\.sl2$/i.test(f.name)) || input.files?.[0];
    if (!file) throw new Error('No save file provided');
    if (!isBnd4(file.bytes)) throw new Error('Not a BND4-style .sl2 save');
    const parsed = parseBnd4(file.bytes);
    // Switch keeps DSR field positions but 32-bit stat fields (like PtDE), and
    // its marker bytes differ from the PC build. 0x2D4 is the known inventory
    // base for slot 0; later slots are handled by the same relative profile.
    const profile = getProfile('dsr-switch');
    let scrubbedSaveId = false;
    const slots = [];
    for (let i = 0; i < Math.min(10, parsed.count); i++) {
      const entry = entryBytes(parsed, i);
      if (entry.length < 0x10 + 0x100) continue;
      const body = slice(entry, 0x10);
      const ch = new Character({
        body, profile, endian: 'little', idLittle: true,
        slotIndex: i, slotName: parsed.entries[i].name, invBaseHint: 0x2d4,
      });
      // A valid stat anchor is the only reliable occupancy signal here.
      const empty = !ch.valid;
      slots.push({
        index: i,
        name: empty ? `Slot ${i + 1} (empty)` : (ch.read().name || `Slot ${i + 1}`),
        empty, raw: entry, body, character: ch,
      });
    }
    if (!slots.length) throw new Error('No character slots found in Switch save');
    // The Bottomless Box lives inside each character slot (see
    // formats/dsr-storage.js), NOT in USER_DATA010, which is a near-copy of
    // the character block. `storage` below is a compatibility view of the
    // current slot's box; edits go through the slot body and its MD5.
    const container = {
      adapter,
      name: file.name,
      slots,
      currentSlot: slots.findIndex((s) => !s.empty) >= 0 ? slots.findIndex((s) => !s.empty) : 0,
      async serialize() {
        let working = clone(parsed.bytes);
        if (scrubbedSaveId) working = zeroBnd4SaveId(working);
        for (const slot of slots) {
          if (!slot.dirty) continue;
          const entry = new Uint8Array(slot.raw.length);
          entry.set(md5(slot.body), 0);
          entry.set(slot.body, 0x10);
          working = replaceEntry({ entries: parsed.entries, bytes: working }, slot.index, entry);
          slot.dirty = false;
        }
        // Keep the entry-10 shadow copy's bonfire states in sync with the
        // slot it mirrors; the game loads bonfires from there and would
        // otherwise overwrite slot edits on its next save.
        if (parsed.entries[10]) {
          const e10 = entryBytes(parsed, 10);
          if (e10.length > 0x10) {
            const e10body = e10.slice(0x10);
            const mi = findMirrorSlotIndex(slots.map((s) => s.body), e10body);
            if (mi >= 0 && syncBonfireStates(e10body, slots[mi].body, true)) {
              const entry = new Uint8Array(e10.length);
              entry.set(md5(e10body), 0);
              entry.set(e10body, 0x10);
              working = replaceEntry({ entries: parsed.entries, bytes: working }, 10, entry);
            }
          }
        }
        return [{ name: file.name, bytes: working }];
      },
      markDirty(index) { slots[index].dirty = true; },
      platformInfo() {
        return bnd4PlatformInfo(scrubbedSaveId ? zeroBnd4SaveId(parsed.bytes) : parsed.bytes);
      },
      scrubPlatform() { scrubbedSaveId = true; },
      markStorageDirty() {
        const s = slots[container.currentSlot];
        if (s) s.dirty = true;
      },
      writeStorageItem(item) {
        const s = slots[container.currentSlot];
        if (s) { s.character.writeBoxItem(item); s.dirty = true; }
      },
    };
    Object.defineProperty(container, 'storage', {
      enumerable: true,
      get() {
        const s = slots[container.currentSlot];
        return s ? s.character.readBox() : { base: -1, count: 0, items: [] };
      },
    });
    return container;
  },
};
