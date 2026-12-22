/* registry.js - platform adapters. Games are added by registering profiles. */

import { adapter as ptdePc } from './ptde-pc.js';
import { adapter as x360 } from './x360-stfs.js';
import { adapter as ps3 } from './ps3.js';
import { adapter as dsrPc } from './dsr-pc.js';
import { adapter as dsrSwitch } from './dsr-switch.js';
import { isBnd4, parseBnd4, detectGame } from './bnd4.js';

export const ADAPTERS = [ptdePc, x360, ps3, dsrPc, dsrSwitch];

export function adapterById(id) {
  const a = ADAPTERS.find((x) => x.id === id);
  if (!a) throw new Error(`Unknown platform adapter: ${id}`);
  return a;
}

/*
 * Best-effort detection from the first file's bytes/name. The user can always
 * override it from the Open menu. DS2 can be added here without touching UI.
 */
export function detectAdapter(input) {
  const files = input?.files || [];
  if (!files.length) return null;
  const first = files[0];
  const b = first.bytes;
  const names = files.map((f) => String(f.name).split(/[\\/]/).pop().toLowerCase());
  // PS3 folder: PARAM.SFO always present; PARAM.PFD only on console saves
  // (emulator/RPCS3 saves are raw decrypted folders without a PFD).
  if (names.includes('param.sfo') && (names.includes('param.pfd') || names.some((n) => n.endsWith('user.dat')))) return ps3;
  if (b.length > 4 && b[0] === 0x43 && b[1] === 0x4f && b[2] === 0x4e && b[3] === 0x20) return x360;
  if (isBnd4(b)) {
    try {
      const parsed = parseBnd4(b);
      const game = detectGame(b, parsed);
      if (game === 'dsr') {
        // PC entries are ~0x60030 with AES; Switch entries are 0x60010 raw.
        return parsed.entries[0]?.size > 0x60010 ? dsrPc : dsrSwitch;
      }
    } catch { /* fall through to PtDE */ }
    return ptdePc;
  }
  return null;
}

export async function openWith(adapter, input) {
  return adapter.open(input);
}
