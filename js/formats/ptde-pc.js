/*
 * ptde-pc.js - Dark Souls: Prepare to Die, PC .sl2 (BND4, unencrypted slots).
 * Slot layout: [16-byte MD5][4-byte payload length][payload][inner MD5s].
 * The character model operates on the payload (original editor rebased by 0x14).
 */

import { u32, slice, clone } from '../core/bytes.js';
import { md5 } from '../core/crypto.js';
import { parseBnd4, entryBytes, replaceEntry, isBnd4, bnd4PlatformInfo, zeroBnd4SaveId, findMirrorSlotIndex } from './bnd4.js';
import { Character, syncBonfireStates } from '../model/character.js';
import { getProfile } from '../model/offsets.js';

const PAYLOAD_HEADER = 0x14; // 16-byte MD5 + 4-byte length

function payloadOf(entry) {
  return slice(entry, PAYLOAD_HEADER);
}

// Mirrors the original editor's FixSaveHash() and dsfp's Fix-Checksums.ps1:
//   secondary = MD5(payload)                       -> slot + len + 4
//   primary   = MD5(length field + payload + hashes) -> slot + 0
// The length field is read from the save, never rewritten.
export function fixHashes(entry) {
  const out = clone(entry);
  const len = u32(out, 0x10);
  if (!(len > 16 && len + 20 <= out.length)) throw new Error('PtDE: invalid slot length field');
  // Exclude the secondary checksum itself: the original hashes (length - 16)
  // bytes from +0x14, not the whole remaining slot.
  const payload = slice(out, PAYLOAD_HEADER, PAYLOAD_HEADER + len - 16);
  out.set(md5(payload), len + 4);
  if (out.length === len + 36) {
    // Layout variant with two trailing checksums: the third covers payload +
    // secondary, and is a different digest from the secondary.
    out.set(md5(slice(out, PAYLOAD_HEADER, PAYLOAD_HEADER + len)), len + 20);
  }
  out.set(md5(slice(out, 0x10)), 0);
  return out;
}

/*
 * Console (Xbox 360 / PS3) character slots are raw 0x60000-byte files with a
 * single MD5 in the LAST 16 bytes, computed over all preceding bytes. The
 * original editor calls FixSaveHash() for every platform before rehashing or
 * re-signing the container, so this must run on console saves too.
 */
export function fixConsoleSlotHash(body) {
  const out = body instanceof Uint8Array ? body : new Uint8Array(body);
  if (out.length <= 16) throw new Error('PtDE: console slot is too short to hash');
  out.set(md5(slice(out, 0, out.length - 16)), out.length - 16);
  return out;
}

export const adapter = {
  id: 'ptde-pc',
  label: 'Dark Souls: Prepare to Die (PC)',
  game: 'ptde',
  endian: 'little',
  idLittle: true,
  async open(input) {
    const file = input.files?.find((f) => /DRAKS|\.sl2$/i.test(f.name)) || input.files?.[0];
    if (!file) throw new Error('No save file provided');
    if (!isBnd4(file.bytes)) throw new Error('Not a BND4 .sl2 save');
    const parsed = parseBnd4(file.bytes);
    const profile = getProfile('ptde');
    let scrubbedSaveId = false;
    const slots = [];
    for (let i = 0; i < Math.min(10, parsed.count); i++) {
      const entry = entryBytes(parsed, i);
      const body = payloadOf(entry);
      const ch = new Character({
        body, profile, endian: 'little', idLittle: true,
        slotIndex: i, slotName: parsed.entries[i].name,
        // MainForm.cs:1874-1888 writes the name only for console platforms.
        writeNameOnSave: false,
      });
      const empty = !ch.valid;
      slots.push({
        index: i,
        name: empty ? `Slot ${i + 1} (empty/invalid)` : (ch.read().name || `Slot ${i + 1}`),
        empty,
        raw: entry,
        body,
        character: ch,
      });
    }
    return {
      adapter,
      name: file.name,
      slots,
      currentSlot: slots.findIndex((s) => !s.empty) >= 0 ? slots.findIndex((s) => !s.empty) : 0,
      async serialize() {
        let working = clone(parsed.bytes);
        if (scrubbedSaveId) working = zeroBnd4SaveId(working);
        for (const slot of slots) {
          if (!slot.dirty) continue;
          const entry = clone(slot.raw);
          entry.set(slot.body, PAYLOAD_HEADER);
          working = replaceEntry({ entries: parsed.entries, bytes: working }, slot.index, fixHashes(entry));
          slot.dirty = false;
        }
        // Sync bonfire states into the entry-10 shadow copy (see dsr-switch).
        if (parsed.entries[10]) {
          try {
            const e10raw = entryBytes(parsed, 10);
            const e10body = clone(payloadOf(e10raw));
            const mi = findMirrorSlotIndex(slots.map((s) => s.body), e10body);
            if (mi >= 0 && syncBonfireStates(e10body, slots[mi].body, true, 'ptde')) {
              const entry = clone(e10raw);
              entry.set(e10body, PAYLOAD_HEADER);
              working = replaceEntry({ entries: parsed.entries, bytes: working }, 10, fixHashes(entry));
            }
          } catch { /* shadow sync is best-effort */ }
        }
        return [{ name: file.name, bytes: working }];
      },
      markDirty(index) { slots[index].dirty = true; },
      platformInfo() {
        return bnd4PlatformInfo(scrubbedSaveId ? zeroBnd4SaveId(parsed.bytes) : parsed.bytes);
      },
      scrubPlatform() { scrubbedSaveId = true; },
    };
  },
};
