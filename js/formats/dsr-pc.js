/*
 * dsr-pc.js - Dark Souls: Remastered, PC .sl2.
 * BND4 with 11 entries; entries 0..9 are AES-128-CBC encrypted characters.
 * Entry layout: [16-byte MD5 of IV+ciphertext][16-byte IV][ciphertext].
 * Plaintext: [u32 body length][body][custom PKCS#7 padding].
 */

import { u32, writeU32, slice, clone, alignedSize } from '../core/bytes.js';
import { md5, aesCbcEncrypt, aesCbcDecrypt } from '../core/crypto.js';
import { parseBnd4, entryBytes, replaceEntry, isBnd4, bnd4PlatformInfo, zeroBnd4SaveId, findMirrorSlotIndex } from './bnd4.js';
import { Character, syncBonfireStates } from '../model/character.js';
import { getProfile } from '../model/offsets.js';

const DSR_KEY = new Uint8Array([
  0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef,
  0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10,
]);

export function decryptEntry(entry) {
  const iv = slice(entry, 0x10, 0x20);
  const ct = slice(entry, 0x20);
  if (ct.length % 16) throw new Error('Encrypted DSR slot is not block aligned');
  const plain = aesCbcDecrypt(DSR_KEY, iv, ct);
  const len = u32(plain, 0, true);
  if (!(len > 0 && len <= plain.length - 4)) throw new Error('DSR slot decryption failed (bad key or corrupt slot)');
  return { iv, body: slice(plain, 4, 4 + len), plain };
}

function encryptBody(iv, body) {
  const padLen = 16 - ((body.length + 4) % 16);
  const pad = padLen === 16 ? new Uint8Array(0) : new Uint8Array(padLen).fill(padLen);
  const plain = new Uint8Array(4 + body.length + pad.length);
  writeU32(plain, 0, body.length >>> 0, true);
  plain.set(body, 4);
  plain.set(pad, 4 + body.length);
  const ct = aesCbcEncrypt(DSR_KEY, iv, plain);
  const withIv = new Uint8Array(iv.length + ct.length);
  withIv.set(iv); withIv.set(ct, iv.length);
  return withIv;
}

function occupancy(menuBody) {
  const flags = [];
  const names = [];
  if (menuBody && menuBody.length >= 592) {
    for (let i = 0; i < 10; i++) flags.push(menuBody[176 + i] !== 0);
    for (let i = 0; i < 10; i++) {
      let s = '';
      for (let p = 192 + 400 * i; p + 1 < Math.min(menuBody.length, 192 + 400 * i + 28); p += 2) {
        const c = menuBody[p] | (menuBody[p + 1] << 8);
        if (!c) break;
        s += String.fromCharCode(c);
      }
      names.push(s);
    }
  }
  return { flags, names };
}

export const adapter = {
  id: 'dsr-pc',
  label: 'Dark Souls: Remastered (PC)',
  game: 'dsr',
  endian: 'little',
  idLittle: true,
  async open(input) {
    const file = input.files?.find((f) => /DRAKS|\.sl2$/i.test(f.name)) || input.files?.[0];
    if (!file) throw new Error('No save file provided');
    if (!isBnd4(file.bytes)) throw new Error('Not a BND4 .sl2 save');
    const parsed = parseBnd4(file.bytes);
    const profile = getProfile('dsr');
    const menuEntry = parsed.entries[10] ? entryBytes(parsed, 10) : null;
    let occ = { flags: [], names: [] };
    let menuIv = null;
    if (menuEntry) {
      try {
        const dec = decryptEntry(menuEntry);
        menuIv = dec.iv;
        occ = occupancy(dec.body);
      } catch { /* menu slot optional */ }
    }
    let scrubbedSaveId = false;
    const slots = [];
    for (let i = 0; i < Math.min(10, parsed.count); i++) {
      const entry = entryBytes(parsed, i);
      const { iv, body } = decryptEntry(entry);
      const ch = new Character({
        body, profile, endian: 'little', idLittle: true,
        slotIndex: i, slotName: occ.names[i] || '',
      });
      const empty = occ.flags[i] === false || !ch.valid;
      slots.push({
        index: i,
        name: occ.names[i] || (ch.valid ? ch.read().name : '') || `Slot ${i + 1}`,
        empty, raw: entry, iv, body, character: ch,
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
          const body = slot.body;
          const withIv = encryptBody(slot.iv, body);
          const entry = new Uint8Array(16 + withIv.length);
          entry.set(md5(withIv), 0);
          entry.set(withIv, 16);
          working = replaceEntry({ entries: parsed.entries, bytes: working }, slot.index, entry);
          slot.dirty = false;
        }
        // Sync bonfire states into the entry-10 shadow copy (see dsr-switch).
        if (menuEntry && menuIv) {
          try {
            const e10body = decryptEntry(menuEntry).body.slice(0);
            const mi = findMirrorSlotIndex(slots.map((s) => s.body), e10body);
            if (mi >= 0 && syncBonfireStates(e10body, slots[mi].body, true)) {
              const withIv = encryptBody(menuIv, e10body);
              const entry = new Uint8Array(16 + withIv.length);
              entry.set(md5(withIv), 0);
              entry.set(withIv, 16);
              working = replaceEntry({ entries: parsed.entries, bytes: working }, 10, entry);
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
