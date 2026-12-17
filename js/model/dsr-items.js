/*
 * dsr-items.js - DSR numeric item-ID resolution.
 * IDs are the low 32 bits of PtDE IDs; the type nibble stored just before each
 * 28-byte inventory record disambiguates overlapping IDs.
 */
import { DSR_ITEMS } from '../../data/dsrItemIds.js';

const DSR_BY_KEY = new Map();
const DSR_BY_ID = new Map();
for (const it of DSR_ITEMS) {
  const key = `${it.t}:${it.id}`;
  if (!DSR_BY_KEY.has(key)) DSR_BY_KEY.set(key, it);
  if (!DSR_BY_ID.has(it.id)) DSR_BY_ID.set(it.id, it);
}
export const DSR_TYPES = {
  WEAPON: 0x00000000,
  ARMOR: 0x10000000,
  RING: 0x20000000,
  GOODS: 0x40000000,
};

export function resolveDsrItem(type, id) {
  const exact = DSR_BY_KEY.get(`${type}:${id}`);
  let info = exact;
  let upgrade = 0;
  if (!info) {
    for (let delta = 1; delta <= 15 && !info; delta++) {
      const cand = DSR_BY_KEY.get(`${type}:${id - delta}`);
      if (cand && (cand.c === 'Weapons' || cand.c === 'Armor' || cand.c === 'Shields')) { info = cand; upgrade = delta; }
    }
  }
  if (!info) info = DSR_BY_ID.get(id);
  if (!info) return null;
  // Only armour-type records with these IDs are empty equipment placeholders.
  // The same IDs with type 0 are the bare-hand weapons (Fists/Caestus/Claw/etc.).
  const placeholder = type === DSR_TYPES.ARMOR
    ? { 900000: 'Head', 901000: 'Body', 902000: 'Arms', 903000: 'Legs' }[id]
    : undefined;
  const name = placeholder
    ? `${placeholder} (nothing equipped)`
    : (info.internal && ['Head', 'Body', 'Arms', 'Legs'].includes(info.n)
      ? `${info.n} (nothing equipped)`
      : info.n + (upgrade ? ` +${upgrade}` : ''));
  // Bare Fists records in the inventory are the game's empty-hand placeholders.
  // They are real IDs but not useful inventory entries, so treat them as internal.
  const bareHandPlaceholder = type === DSR_TYPES.WEAPON && id === 900000;
  return { name, section: placeholder ? 'Armor' : info.c, internal: !!info.internal || !!placeholder || bareHandPlaceholder, base: info.id, upgrade };
}
