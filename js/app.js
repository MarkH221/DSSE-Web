/*
 * app.js - UI controller for DSSE-Web.
 * Nothing leaves the browser: files are read with the File API and downloaded
 * as Blobs. Game logic lives in js/formats and js/model; adding DS2 later
 * means registering another adapter/profile, not rewriting this file.
 */

import { ADAPTERS, adapterById, detectAdapter } from './formats/registry.js';
import { Character, CLASS_NAMES, GIFT_NAMES, COVENANT_NAMES, HAIR_NAMES, HAIR_COLORS, calculateSoulLevel } from './model/character.js';
import { EMPTY_ID } from './model/offsets.js';
import { BONFIRE_STATES } from '../data/bonfires.js';
import { ITEMS } from '../data/items.js';
import { EXTRA_ITEMS } from '../data/extraItemIds.js';
import { DSR_ITEMS } from '../data/dsrItemIds.js';
import { DSR_PATH_WEAPONS } from '../data/dsrParamPaths.js';
import { cryptoSelfTests } from './core/crypto.js';

const $ = (id) => document.getElementById(id);
const state = {
  input: null,
  adapter: null,
  container: null,
  slotIndex: 0,
  model: null,
  loadedModel: null,
  loadedSlot: null,
  loadedBody: null,
  trash: [],
  dirty: false,
  removed: [],
  invOwner: 'carried',
  showInternal: false,
};

function status(text) { $('status').textContent = text; }
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 3200);
}
function markDirty() {
  state.dirty = true;
  $('dirtyFlag').textContent = '● unsaved changes';
}
function clearDirty() {
  state.dirty = false;
  $('dirtyFlag').textContent = '';
}

function download(name, bytes) {
  const blob = new Blob([bytes], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 8000);
}

async function readFiles(fileList) {
  const out = [];
  for (const f of Array.from(fileList)) {
    out.push({ name: f.webkitRelativePath || f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  }
  return out;
}

function currentSlot() { return state.container?.slots[state.slotIndex]; }

async function openSave(adapter, input) {
  if (!input?.files?.length) return;
  const totalBytes = input.files.reduce((s, f) => s + (f.bytes?.length || 0), 0);
  if (totalBytes > 256 * 1024 * 1024) {
    toast('Those files are unexpectedly large (>256 MB) — refusing to load.');
    return;
  }
  if (!adapter) {
    adapter = detectAdapter(input);
    if (!adapter) { toast('Could not detect the save format — choose a platform explicitly.'); return; }
  }
  try {
    status(`Opening with ${adapter.label}…`);
    state.input = input;
    state.adapter = adapter;
    state.container = await adapter.open(input);
    state.slotIndex = Math.max(0, state.container.currentSlot || 0);
    state.trash = [];
    state.removed = [];
    state.invOwner = 'carried';
    $('invOwner').value = 'carried';
    const storageOpt = $('invOwner').querySelector('option[value="storage"]');
    storageOpt.hidden = true; // refresh() shows it when the slot has a Bottomless Box
    clearDirty();
    populateSlots();
    refresh();
    status(`Loaded ${state.container.name} — ${state.container.slots.length} slots.`);
  } catch (err) {
    console.error(err);
    toast(`Open failed: ${err.message}`);
    status(`Open failed: ${err.message}`);
  }
}

function populateSlots() {
  const sel = $('slotSelect');
  sel.innerHTML = '';
  state.container.slots.forEach((s, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `${i + 1}. ${s.name || 'Slot'}${s.empty ? ' (empty)' : ''}`;
    sel.appendChild(opt);
  });
  sel.value = String(state.slotIndex);
}

function refresh() {
  const slot = currentSlot();
  if (!slot) { status('No save loaded.'); return; }
  try {
    state.model = slot.character.read();
  } catch (err) {
    toast(`Could not read slot: ${err.message}`);
    return;
  }
  // Snapshot the as-loaded model once per slot object; Reset buttons
  // restore section inputs from this. Invalidated on copy/swap/import.
  if (state.loadedSlot !== slot) {
    state.loadedSlot = slot;
    state.loadedModel = structuredClone(state.model);
    state.loadedBody = slot.body.slice();
  }
  const storageOpt = $('invOwner').querySelector('option[value="storage"]');
  const hasBox = !!state.model.box && state.model.box.count > 0;
  storageOpt.hidden = !hasBox;
  if (!hasBox && state.invOwner === 'storage') {
    state.invOwner = 'carried';
    $('invOwner').value = 'carried';
  }
  renderStats();
  renderAppearance();
  renderBonfires();
  renderEquipment();
  renderInventory();
  renderPlatform();
  status(`Slot ${state.slotIndex + 1}: ${state.model.name || '(unnamed)'} — Lv ${state.model.stats.level}, ${state.model.stats.souls} souls${state.model.valid ? '' : ' [UNVALIDATED — editing disabled]'}`);
}

// Platform identity tab: shown only when the loaded container carries
// scrub-able identity fields (360 console/profile/device IDs, PS3 account
// ID, BND4 header save ID). Adapters provide platformInfo()/scrubPlatform().
function renderPlatform() {
  const btn = $('platformTabBtn');
  const info = state.container?.platformInfo?.();
  if (!info) {
    btn.style.display = 'none';
    if (document.querySelector('.tab.active')?.dataset.tab === 'tabPlatform') {
      document.querySelector('.tab[data-tab="tabStats"]')?.click();
    }
    return;
  }
  btn.style.display = '';
  $('platformTitle').textContent = info.title || 'Platform identity';
  $('platformFields').innerHTML = info.fields.map((f) =>
    `<div class="field"><span>${escapeHtml(f.label)}</span><input value="${escapeHtml(f.value)}" readonly></div>`).join('');
  $('scrubPlatformBtn').textContent = info.scrubLabel || 'Scrub identity';
}

function field(label, id, value, type = 'number', extra = '') {
  return `<div class="field"><span>${label}</span><input id="${id}" type="${type}" value="${escapeHtml(String(value ?? ''))}" ${extra}></div>`;
}

const STAT_FIELDS = [
  ['vitality', 'Vitality'], ['attunement', 'Attunement'], ['endurance', 'Endurance'],
  ['strength', 'Strength'], ['dexterity', 'Dexterity'], ['intelligence', 'Intelligence'],
  ['faith', 'Faith'], ['resistance', 'Resistance'],
];
const RES_FIELDS = [
  ['level', 'Soul level'], ['souls', 'Souls held'], ['humanity', 'Humanity'],
  ['hp', 'HP current'], ['hpMax', 'HP max'], ['stamina', 'Stamina current'], ['staminaMax', 'Stamina max'],
];

function renderStats() {
  const m = state.model;
  $('statFields').innerHTML = STAT_FIELDS.map(([k, l]) => field(l, `stat_${k}`, m.stats[k], 'number', 'min="0" max="99"')).join('');
  $('resourceFields').innerHTML = RES_FIELDS.map(([k, l]) => field(l, `res_${k}`, m.stats[k], 'number', 'min="0"')).join('');
}

function setOptions(select, values, selected) {
  select.innerHTML = '';
  values.forEach((v, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = v;
    select.appendChild(o);
  });
  if (selected != null && selected >= 0 && selected < values.length) select.value = String(selected);
}

function renderBonfires() {
  const card = $('bonfiresCard');
  const records = state.model?.bonfires?.records || [];
  card.style.display = records.length ? '' : 'none';
  if (!records.length) return;
  const byArea = new Map();
  for (const rec of records) {
    if (!byArea.has(rec.area)) byArea.set(rec.area, []);
    byArea.get(rec.area).push(rec);
  }
  $('bonfireFields').innerHTML = [...byArea.entries()].map(([area, recs]) =>
    `<h3>${escapeHtml(area)}</h3>` + recs.map((rec) =>
      `<label>${escapeHtml(rec.name)} <select id="bonfire_${rec.index}">` +
      Object.entries(BONFIRE_STATES).map(([v, label]) =>
        `<option value="${v}"${Number(v) === rec.state ? ' selected' : ''}>${label}</option>`).join('') +
      `</select></label>`).join('')).join('');
}

function renderAppearance() {
  const a = state.model.appearance || {};
  $('charName').value = state.model.name || '';
  setOptions($('gender'), ['Female', 'Male'], a.gender);
  setOptions($('class'), CLASS_NAMES, a.class);
  setOptions($('gift'), GIFT_NAMES, a.gift);
  setOptions($('covenant'), COVENANT_NAMES, a.covenant);
  setOptions($('hairStyle'), HAIR_NAMES, a.hairStyle);
  setOptions($('hairColor'), HAIR_COLORS, a.hairColor);
  $('physique').value = a.physique ?? 0;
  $('skin').value = a.skin ?? 0;
  $('indictments').value = a.indictments ?? 0;
  $('ngPlus').value = a.ngPlus ?? 0;
}

function equipSelect(label, id, items, selected, dsr = false) {
  const opts = ['<option value="4294967295">— empty —</option>'];
  for (const it of items) {
    if (!it || it.id === EMPTY_ID) continue;
    const value = dsr ? (parseInt(it.id.slice(-8), 16) >>> 0) : it.index;
    const mark = (dsr ? selected === value : selected === it.index) ? ' selected' : '';
    opts.push(`<option value="${value}"${mark}>${escapeHtml(it.name)} [${it.id.slice(-6)}]</option>`);
  }
  return `<div class="field"><span>${label}</span><select id="${id}">${opts.join('')}</select></div>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function renderEquipment() {
  const inv = state.model.inventory || [];
  const bySection = (...sections) => inv.filter((i) => sections.includes((i.section || '').toLowerCase()));
  const groups = [
    // Save order is LH1, RH1, LH2, RH2 (same as the original PtDE editor).
    ['Left hand 1', 'eq_weapon0', bySection('weapons', 'shields', 'unknown'), state.model.equipment.weapon[0]],
    ['Right hand 1', 'eq_weapon1', bySection('weapons', 'shields', 'unknown'), state.model.equipment.weapon[1]],
    ['Left hand 2', 'eq_weapon2', bySection('weapons', 'shields', 'unknown'), state.model.equipment.weapon[2]],
    ['Right hand 2', 'eq_weapon3', bySection('weapons', 'shields', 'unknown'), state.model.equipment.weapon[3]],
    ['Helm', 'eq_armor0', bySection('armor', 'unknown'), state.model.equipment.armor[0]],
    ['Chest', 'eq_armor1', bySection('armor', 'unknown'), state.model.equipment.armor[1]],
    ['Gauntlets', 'eq_armor2', bySection('armor', 'unknown'), state.model.equipment.armor[2]],
    ['Leggings', 'eq_armor3', bySection('armor', 'unknown'), state.model.equipment.armor[3]],
    ['Ring 1', 'eq_ring0', bySection('rings', 'unknown'), state.model.equipment.ring[0]],
    ['Ring 2', 'eq_ring1', bySection('rings', 'unknown'), state.model.equipment.ring[1]],
    ['Arrow 1', 'eq_ammo0', bySection('ammo', 'weapons', 'shields', 'unknown'), state.model.equipment.ammo[0]],
    ['Bolt 1', 'eq_ammo1', bySection('ammo', 'weapons', 'shields', 'unknown'), state.model.equipment.ammo[1]],
    ['Arrow 2', 'eq_ammo2', bySection('ammo', 'weapons', 'shields', 'unknown'), state.model.equipment.ammo[2]],
    ['Bolt 2', 'eq_ammo3', bySection('ammo', 'weapons', 'shields', 'unknown'), state.model.equipment.ammo[3]],
    ['Quick item 1', 'eq_usable0', bySection('usable items', 'unknown'), state.model.equipment.usable[0]],
    ['Quick item 2', 'eq_usable1', bySection('usable items', 'unknown'), state.model.equipment.usable[1]],
    ['Quick item 3', 'eq_usable2', bySection('usable items', 'unknown'), state.model.equipment.usable[2]],
    ['Quick item 4', 'eq_usable3', bySection('usable items', 'unknown'), state.model.equipment.usable[3]],
    ['Quick item 5', 'eq_usable4', bySection('usable items', 'unknown'), state.model.equipment.usable[4]],
  ];
  const dsr = state.adapter?.game === 'dsr';
  // DSR equipment stores direct IDs, so options dedupe by ID. Internal
  // records stay hidden except the game's own empty-slot representations:
  // one Fists entry for weapon slots, and only the matching
  // nothing-equipped placeholder (900000 + slot*1000) per armour slot.
  const cleanDsrItems = (items, kind, slotIdx) => {
    const seen = new Set();
    const out = [];
    for (const it of items) {
      const low = parseInt(it.id.slice(-8), 16) >>> 0;
      const type = parseInt(it.id.slice(0, 8), 16) >>> 0;
      if (it.internal) {
        const keepFists = kind === 'weapon' && type === 0 && low === 900000;
        const keepPlaceholder = kind === 'armor' && type === 0x10000000 && low === 900000 + slotIdx * 1000;
        if (!keepFists && !keepPlaceholder) continue;
      }
      if (seen.has(low)) continue;
      seen.add(low);
      out.push(it);
    }
    return out;
  };
  $('equipFields').innerHTML = groups.map(([label, id, items, sel], gi) => {
    let opts = items;
    if (dsr) {
      const kind = gi < 4 ? 'weapon' : gi < 8 ? 'armor' : 'other';
      opts = cleanDsrItems(items, kind, gi < 4 ? gi : gi - 4);
    }
    return equipSelect(label, id, opts, dsr ? sel?.lowId : sel?.invIndex, dsr);
  }).join('');
  const spells = inv.filter((i) => (i.section || '').toLowerCase() === 'magic');
  $('attuneFields').innerHTML = state.model.equipment.attunement.map((s, i) => {
    const opts = ['<option value="4294967295">— empty —</option>'];
    for (const it of spells) {
      const low = parseInt(it.id.slice(8), 16);
      if (low === s.id) opts.push(`<option value="${low}" selected>${escapeHtml(it.name)}</option>`);
      else opts.push(`<option value="${low}">${escapeHtml(it.name)}</option>`);
    }
    return `<div class="field"><span>Spell ${i + 1}</span><select id="att_id_${i}">${opts.join('')}</select>` +
      `<input id="att_count_${i}" type="number" min="0" value="${s.count || 0}"></div>`;
  }).join('');
}

function activeInventory() {
  return state.invOwner === 'storage'
    ? (state.model?.box?.items || [])
    : (state.model?.inventory || []);
}

// The Bottomless Box belongs to the current character slot; edits go through
// its Character (and therefore through the slot hash on save).
function writeCurrentBoxItem(it) {
  const slot = currentSlot();
  if (slot) slot.character.writeBoxItem(it);
}

function filteredInventory() {
  const section = $('invSection').value;
  const q = $('invSearch').value.trim().toLowerCase();
  return activeInventory().filter((it) => {
    if (it.internal && !state.showInternal) return false;
    if (section !== 'All' && it.section !== section) return false;
    if (q && !it.name.toLowerCase().includes(q) && !it.id.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderInventory() {
  const sections = [...new Set(activeInventory()
    .filter((i) => state.showInternal || !i.internal)
    .map((i) => i.section).filter(Boolean))];
  const sel = $('invSection');
  const old = sel.value;
  sel.innerHTML = '<option>All</option>' + sections.map((s) => `<option>${escapeHtml(s)}</option>`).join('');
  if (sections.includes(old)) sel.value = old;
  const rows = filteredInventory().map((it) => {
    const cls = it.id === EMPTY_ID ? ' class="empty"' : '';
    return `<tr${cls} data-index="${it.index}">` +
      `<td><input type="checkbox" class="invCheck"></td>` +
      `<td>${escapeHtml(it.name)}</td><td>${it.id}</td>` +
      `<td><input class="invQty" type="number" min="0" value="${it.quantity}" style="width:80px"></td>` +
      `<td><input class="invDura" type="number" min="0" value="${it.durability}" style="width:70px"></td>` +
      `<td>${it.slotIndex ?? it.index}</td><td>${escapeHtml(it.section)}</td>` +
      `<td><button class="renameItem" title="Rename">✎</button></td></tr>`;
  });
  $('inventoryTable').querySelector('tbody').innerHTML = rows.join('');
}

function gather() {
  const m = state.model;
  for (const [k] of STAT_FIELDS) {
    const v = Number($(`stat_${k}`).value);
    if (Number.isFinite(v)) m.stats[k] = v;
  }
  for (const [k] of RES_FIELDS) {
    const v = Number($(`res_${k}`).value);
    if (Number.isFinite(v)) m.stats[k] = v;
  }
  m.name = $('charName').value;
  const a = m.appearance || {};
  a.gender = Number($('gender').value); a.class = Number($('class').value);
  a.gift = Number($('gift').value); a.covenant = Number($('covenant').value);
  a.hairStyle = Number($('hairStyle').value); a.hairColor = Number($('hairColor').value);
  a.physique = Number($('physique').value) || 0; a.skin = Number($('skin').value) || 0;
  a.indictments = Number($('indictments').value) || 0; a.ngPlus = Number($('ngPlus').value) || 0;
  m.appearance = a;
  if ($('calcLevelChk')?.checked) {
    const lvl = calculateSoulLevel(m.stats, a.class);
    if (lvl != null) { m.stats.level = lvl; $('res_level').value = lvl; }
  }
  if (Array.isArray(m.bonfires?.records)) {
    m.bonfires.records.forEach((rec, i) => {
      const el = $(`bonfire_${i}`);
      if (el) rec.state = Number(el.value) || 0;
    });
  }
  const dsr = state.adapter?.game === 'dsr';
  const setEquip = (group, prefix) => group.forEach((slot, i) => {
    const v = Number($(`${prefix}${i}`).value) >>> 0;
    if (dsr) {
      slot.id = v === 0xffffffff ? 0xffffffff : v;
      slot.lowId = slot.id;
      slot.invIndex = v === 0xffffffff ? 0xffffffff : (m.inventory.findIndex((it) => it.id !== EMPTY_ID && parseInt(it.id.slice(-8), 16) === v));
    } else {
      slot.invIndex = v;
    }
  });
  setEquip(m.equipment.weapon, 'eq_weapon');
  setEquip(m.equipment.armor, 'eq_armor');
  setEquip(m.equipment.ring, 'eq_ring');
  setEquip(m.equipment.ammo, 'eq_ammo');
  setEquip(m.equipment.usable, 'eq_usable');
  m.equipment.attunement.forEach((_, i) => {
    m.equipment.attunement[i].id = Number($(`att_id_${i}`).value);
    m.equipment.attunement[i].count = Number($(`att_count_${i}`).value) || 0;
  });
  const rows = $('inventoryTable').querySelectorAll('tbody tr');
  if (state.invOwner === 'storage') {
    const inv = state.model?.box?.items || [];
    rows.forEach((tr) => {
      const it = inv[Number(tr.dataset.index)];
      if (!it) return;
      it.quantity = Number(tr.querySelector('.invQty').value) || 0;
      it.durability = Number(tr.querySelector('.invDura').value) || 0;
      writeCurrentBoxItem(it);
    });
  } else {
    rows.forEach((tr) => {
      const it = m.inventory[Number(tr.dataset.index)];
      if (!it) return;
      it.quantity = Number(tr.querySelector('.invQty').value) || 0;
      it.durability = Number(tr.querySelector('.invDura').value) || 0;
    });
  }
}

// Write all current input values into the internal working copy.
// No re-render (safe while typing) and no toast; used by auto-apply
// on input, by save(), and by programmatic actions via apply().
function commitBody() {
  const slot = currentSlot();
  if (!slot || !state.model?.valid) return false;
  gather();
  if (state.invOwner !== 'storage') {
    slot.character.write(state.model);
  }
  slot.dirty = true;
  state.container.markDirty?.(state.slotIndex);
  markDirty();
  return true;
}

function apply(section) {
  if (!currentSlot() || !state.model?.valid) { toast('Load a valid save slot first.'); return; }
  try {
    commitBody();
    refresh();
    toast(state.invOwner === 'storage'
      ? 'Storage changes applied. Press Save to write the file.'
      : `${section || 'Changes'} applied. Press Save to write the file.`);
  } catch (err) {
    toast(`Apply failed: ${err.message}`);
  }
}

// Restore one section from the original loaded bytes into the internal
// working copy, then re-render. Current input values of the other
// sections are collected first (gather), only the reset section's slice
// of the model is overwritten with the original values, and the model
// is written back (minimal-write, so other sections only change by
// their already-entered edits, exactly as any Apply would).
function resetSection(section) {
  const slot = currentSlot();
  if (!slot || !state.loadedModel || !state.loadedBody || state.loadedSlot !== slot) {
    toast('Load a valid save slot first.'); return;
  }
  try {
    const cur = slot.character;
    const origChar = new Character({
      body: state.loadedBody.slice(), profile: cur.profile, endian: cur.endian,
      idLittle: cur.idLittle, slotIndex: state.slotIndex, slotName: slot.name,
      invBaseHint: cur.invBase, writeNameOnSave: cur.writeNameOnSave,
    });
    const orig = origChar.read();
    gather();
    const m = state.model;
    if (section === 'character') {
      m.stats = { ...orig.stats };
      m.name = orig.name;
      m.appearance = structuredClone(orig.appearance);
    } else if (section === 'bonfires') {
      const byId = new Map((orig.bonfires?.records || []).map((r) => [r.id, r.state]));
      for (const rec of m.bonfires?.records || []) {
        if (byId.has(rec.id)) rec.state = byId.get(rec.id);
      }
    } else if (section === 'equipment') {
      m.equipment = structuredClone(orig.equipment);
    } else if (section === 'inventory') {
      if (state.invOwner === 'storage') m.box = structuredClone(orig.box);
      else m.inventory = structuredClone(orig.inventory);
    } else {
      return;
    }
    slot.character.write(m);
    slot.dirty = true;
    state.container.markDirty?.(state.slotIndex);
    markDirty();
    refresh();
    toast(`${section} reverted to loaded values.`);
  } catch (err) {
    toast(`Revert failed: ${err.message}`);
  }
}

function downloadFiles(files) {
  files.forEach((f, i) => setTimeout(() => download(f.name, f.bytes), i * 250));
}

async function save() {
  if (!state.container) { toast('Nothing to save.'); return; }
  try {
    commitBody(); // flush any edit still inside the auto-apply debounce window
    const files = await state.container.serialize();
    downloadFiles(files);
    clearDirty();
    status(`Saved ${files.length} file(s). Keep your original backup until you verify in game.`);
  } catch (err) {
    toast(`Save failed: ${err.message}`);
  }
}

async function copyOrSwap(mode) {
  const slots = state.container?.slots;
  if (!slots) { toast('No save loaded.'); return; }
  $('slotDialogTitle').textContent = mode === 'copy' ? 'Copy slot' : 'Swap slots';
  $('destLabel').hidden = false;
  const fill = (sel) => {
    sel.innerHTML = '';
    slots.forEach((s, i) => {
      const o = document.createElement('option');
      o.value = String(i);
      o.textContent = `${i + 1}. ${s.name}${s.empty ? ' (empty)' : ''}`;
      sel.appendChild(o);
    });
  };
  fill($('slotSource')); fill($('slotDest'));
  $('slotSource').value = String(state.slotIndex);
  $('slotDest').value = String(state.slotIndex === 0 ? 1 : 0);
  const result = await new Promise((resolve) => {
    const dlg = $('slotDialog');
    dlg.addEventListener('close', () => resolve(dlg.returnValue), { once: true });
    dlg.showModal();
  });
  if (result !== 'ok') return;
  const a = Number($('slotSource').value);
  const b = Number($('slotDest').value);
  if (a === b) { toast('Choose two different slots.'); return; }
  if (mode === 'copy') {
    slots[b].body.set(slots[a].body);
    slots[b].dirty = true;
    state.container.markDirty?.(b);
  } else {
    const tmp = new Uint8Array(slots[a].body);
    slots[a].body.set(slots[b].body);
    slots[b].body.set(tmp);
    slots[a].dirty = slots[b].dirty = true;
    state.container.markDirty?.(a);
    state.container.markDirty?.(b);
  }
  // Bodies changed in place, but each slot's Character caches its anchor and
  // validity from load time. Rebuild the affected slots so the destination
  // is immediately usable (and correctly labelled) without Save + reopen.
  const rebuildSlot = (idx) => {
    const slot = slots[idx];
    const old = slot.character;
    if (!old) return;
    const ch = new Character({
      body: slot.body,
      profile: old.profile,
      endian: old.endian,
      idLittle: old.idLittle,
      slotIndex: idx,
      slotName: slot.name,
      invBaseHint: old.invBase,
      writeNameOnSave: old.writeNameOnSave,
    });
    slot.character = ch;
    slot.empty = !ch.valid;
    slot.name = ch.valid ? (ch.read().name || slot.name) : `Slot ${idx + 1} (empty)`;
  };
  rebuildSlot(a);
  rebuildSlot(b);
  populateSlots();
  markDirty();
  state.loadedSlot = null;
  refresh();
  toast(mode === 'copy' ? 'Slot copied (in memory). Press Save.' : 'Slots swapped (in memory). Press Save.');
}

function extractSlot() {
  const slot = currentSlot();
  if (!slot) { toast('No slot selected.'); return; }
  download(`slot${state.slotIndex + 1}.dat`, slot.body);
}

async function importSlot() {
  if (!state.container) { toast('No save loaded.'); return; }
  const input = document.createElement('input');
  input.type = 'file';
  input.onchange = async () => {
    const f = input.files?.[0];
    if (!f) return;
    const bytes = new Uint8Array(await f.arrayBuffer());
    const slot = currentSlot();
    if (bytes.length !== slot.body.length) {
      toast(`Expected ${slot.body.length} bytes, got ${bytes.length}.`);
      return;
    }
    slot.body.set(bytes);
    slot.dirty = true;
    markDirty();
    state.container.markDirty?.(state.slotIndex);
    state.loadedSlot = null;
    refresh();
    toast('Slot imported. Press Save.');
  };
  input.click();
}

function openAddDialog() {
  if (!state.model?.valid) { toast('Load a valid save slot first.'); return; }
  const isDsr = state.adapter?.game === 'dsr';
  let source = isDsr ? DSR_ITEMS.filter((it) => !it.internal) : ITEMS;
  if (isDsr) {
    // The DSR table lists standard-path bases only. Upgrade levels are
    // separate IDs (base + level), expanded below with per-family caps
    // derived from PtDE ID ranges. Alternative-path weapons
    // (Raw/Divine/Occult/...) come from the real DSR EquipParamWeapon
    // rows (data/dsrParamPaths.js; see research/sl15_switchdata.md).
    const normName = (n) => n.replace(/\s*\+\s*\d+$/, '')
      .replace(/^Ltng\.\s+/, 'Lightning ').replace(/^Div\.\s+/, 'Divine ')
      .replace(/^Occ\.\s+/, 'Occult ').replace(/^Ench\.\s+/, 'Enchanted ')
      .replace(/^Mag\.\s+/, 'Magic ').replace(/^Crys\.\s+/, 'Crystal ')
      .replace(/Str\. Sword/g, 'Straight Sword').replace(/Bsmth\./g, 'Blacksmith');
    const fam = new Map();
    for (const it of [...ITEMS, ...EXTRA_ITEMS]) {
      const full = String(it.i || '');
      if (full.length !== 16) continue;
      const t = parseInt(full.slice(0, 8), 16) >>> 0;
      if (t !== 0 && t !== 0x10000000) continue; // weapons/shields, armour
      const low = parseInt(full.slice(8), 16) >>> 0;
      const name = normName(it.n);
      const weaponish = it.c === 'Weapons' || it.c === 'Shields';
      const cur = fam.get(name);
      if (!cur) fam.set(name, { t, minLow: low, maxLow: low, weaponish });
      else { cur.minLow = Math.min(cur.minLow, low); cur.maxLow = Math.max(cur.maxLow, low); cur.weaponish = cur.weaponish || weaponish; }
    }
    const capFor = (name) => { const f = fam.get(name); return f ? Math.min(15, f.maxLow - f.minLow) : 15; };
    const seen = new Set(source.map((it) => `${it.t}:${it.id}`));
    const bases = source.map((it) => ({ ...it, __maxUp: (it.c === 'Weapons' || it.c === 'Armor') ? capFor(it.n) : 0 }));
    for (const p of DSR_PATH_WEAPONS) {
      const key = `${p.t}:${p.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bases.push({ ...p });
    }
    const expanded = [];
    for (const it of bases) {
      expanded.push(it);
      const up = it.__maxUp ?? 0;
      for (let d = 1; d <= up; d++) {
        const key = `${it.t}:${it.id + d}`;
        if (!seen.has(key)) { seen.add(key); expanded.push({ ...it, id: it.id + d, n: `${it.n} +${d}` }); }
      }
    }
    source = expanded;
  }
  const fill = () => {
    const section = $('addSection').value;
    const q = $('addSearch').value.trim().toLowerCase();
    const list = source.filter((it) => (section === 'All' || it.c === section) &&
      (!q || it.n.toLowerCase().includes(q) || String(it.i || it.id).toLowerCase().includes(q))).slice(0, 1500);
    const target = state.invOwner === 'storage' ? 'Storage (Bottomless Box)' : 'Held inventory';
    $('addList').innerHTML = (isDsr ? `<p><small>Spawning into the ${target}. Handles follow the game's own formula (donor high bits, slot-index low bits).</small></p>` : '') +
      list.map((it) => {
        const id = isDsr ? String(it.id) : it.i;
        const typeAttr = isDsr ? ` data-type="${it.t}"` : '';
        return `<label><input type="checkbox" class="addCheck" data-id="${id}"${typeAttr}> ${escapeHtml(it.n)}</label>`;
      }).join('');
  };
  const cats = [...new Set(source.map((it) => it.c).filter(Boolean))];
  const prevSection = $('addSection').value;
  $('addSection').innerHTML = '<option>All</option>' + cats.map((s) => `<option>${escapeHtml(s)}</option>`).join('');
  if (cats.includes(prevSection)) $('addSection').value = prevSection;
  $('addSearch').oninput = fill;
  $('addSection').onchange = fill;
  fill();
  $('addDialog').showModal();
}

function addChecked() {
  if ($('addDialog').returnValue !== 'ok') return;
  const qty = Number($('addQty').value) || 1;
  const slot = currentSlot();
  const checks = [...$('addList').querySelectorAll('.addCheck:checked')];
  let added = 0;
  if (state.adapter?.game === 'dsr') {
    for (const c of checks) {
      const entry = DSR_ITEMS.find((it) => it.id === Number(c.dataset.id) && it.t === Number(c.dataset.type));
      if (!entry || entry.internal) continue;
      const n = state.invOwner === 'storage'
        ? slot.character.addBoxItem(entry, qty)
        : slot.character.addDsrItem(entry, qty);
      if (n) added += n;
    }
  } else {
    for (const c of checks) {
      const dbItem = ITEMS.find((it) => it.i === c.dataset.id);
      if (dbItem && slot.character.addItem(dbItem, qty)) added++;
    }
  }
  if (added) {
    slot.dirty = true;
    markDirty();
    state.container.markDirty?.(state.slotIndex);
    refresh();
  }
  toast(added ? `${added} item(s) added. Press Save.` : 'No items added (no free slots?).');
}

function showTrash() {
  if (!state.removed.length) { toast('Trash is empty.'); return; }
  $('trashList').innerHTML = state.removed.map((it, i) =>
    `<label><input type="checkbox" class="trashCheck" checked data-i="${i}"> ${escapeHtml(it.name)} [${escapeHtml(it.id)}]</label>`).join('');
  $('trashDialog').showModal();
}

function restoreTrash() {
  if ($('trashDialog').returnValue !== 'ok') return;
  const checks = [...$('trashList').querySelectorAll('.trashCheck:checked')].map((c) => Number(c.dataset.i)).sort((a, b) => b - a);
  for (const i of checks) {
    const it = state.removed[i];
    const spot = currentSlot().character.availableSpot((it.section || '').toLowerCase().includes('key'));
    if (spot >= 0) {
      it.index = spot;
      it.slotIndex = spot;
      currentSlot().character.writeInventoryItem(it);
      state.removed.splice(i, 1);
    }
  }
  markDirty();
  refresh();
  toast('Checked items restored.');
}

function wire() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tabpage').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.tab).classList.add('active');
    });
  });

  $('openFileBtn').onclick = () => $('fileInput').click();
  $('openFolderBtn').onclick = () => $('folderInput').click();
  $('fileInput').onchange = async (e) => {
    const input = { files: await readFiles(e.target.files) };
    const id = $('platformSelect').value;
    await openSave(id === 'auto' ? null : adapterById(id), input);
    e.target.value = '';
  };
  $('folderInput').onchange = async (e) => {
    const input = { files: await readFiles(e.target.files) };
    await openSave(adapterById('ps3'), input);
    e.target.value = '';
  };

  $('slotSelect').onchange = (e) => { state.slotIndex = Number(e.target.value); refresh(); };
  $('saveBtn').onclick = save;
  $('saveAsBtn').onclick = save;
  $('addItemBtn').onclick = openAddDialog;
  $('addDialog').addEventListener('close', addChecked);
  $('helpBtn').onclick = () => $('helpDialog').showModal();
  $('scrubPlatformBtn').onclick = () => {
    if (!state.container?.scrubPlatform) return;
    state.container.scrubPlatform();
    markDirty();
    renderPlatform();
    toast('Identity scrubbed (in memory). Press Save to write.');
  };
  $('copySlotBtn').onclick = () => copyOrSwap('copy');
  $('swapSlotBtn').onclick = () => copyOrSwap('swap');
  $('extractSlotBtn').onclick = extractSlot;
  $('importSlotBtn').onclick = importSlot;
  $('trashBtn').onclick = showTrash;
  $('trashDialog').addEventListener('close', restoreTrash);

  document.querySelectorAll('[data-reset]').forEach((b) => { b.onclick = () => resetSection(b.dataset.reset); });
  $('bonfireToggle').onclick = () => {
    const body = $('bonfireBody');
    body.hidden = !body.hidden;
    $('bonfireToggle').textContent = body.hidden ? 'Show' : 'Hide';
  };
  // Auto-apply: edits commit to the internal working copy shortly
  // after typing (debounced, no re-render so focus/caret are kept).
  let autoTimer = null;
  const autoCommit = () => {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => { try { commitBody(); } catch (err) { console.error(err); } }, 350);
  };
  for (const id of ['tabStats', 'tabEquipment']) {
    const el = $(id);
    if (!el) continue;
    el.addEventListener('input', autoCommit);
    el.addEventListener('change', autoCommit);
  }
  $('inventoryTable').querySelector('tbody').addEventListener('input', (e) => {
    if (e.target.classList?.contains('invQty') || e.target.classList?.contains('invDura')) autoCommit();
  });
  $('maxStatsBtn').onclick = () => {
    STAT_FIELDS.forEach(([k]) => { const el = $(`stat_${k}`); if (el) el.value = 99; });
    autoCommit();
  };
  $('maxSoulsBtn').onclick = () => { $('res_souls').value = 999999999; autoCommit(); };

  $('invRefreshBtn').onclick = renderInventory;
  $('invOwner').onchange = (e) => { state.invOwner = e.target.value; renderInventory(); };
  $('invSection').onchange = renderInventory;
  $('invSearch').oninput = renderInventory;
  $('invShowInternal').onchange = (e) => { state.showInternal = e.target.checked; renderInventory(); };
  $('batchApplyBtn').onclick = () => {
    const q = Number($('batchQty').value);
    const d = Number($('batchDura').value);
    $('inventoryTable').querySelectorAll('tbody tr').forEach((tr) => {
      if (!tr.querySelector('.invCheck').checked) return;
      tr.querySelector('.invQty').value = q;
      tr.querySelector('.invDura').value = d;
    });
    autoCommit();
  };
  $('deleteItemsBtn').onclick = () => {
    const rows = [...$('inventoryTable').querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('.invCheck').checked);
    if (!rows.length) return;
    const m = state.model;
    for (const tr of rows) {
      const it = state.invOwner === 'storage'
        ? (m.box?.items || [])[Number(tr.dataset.index)]
        : m.inventory[Number(tr.dataset.index)];
      if (!it || it.id === EMPTY_ID) continue;
      state.removed.push({ ...it });
      it.id = EMPTY_ID; it.name = 'Empty Slot'; it.section = 'Empty';
      it.quantity = 0; it.slotIndex = it.index; it.durability = 0; it.partial = 0;
      if (state.invOwner === 'storage') writeCurrentBoxItem(it);
    }
    apply('inventory');
    toast(`${rows.length} item(s) moved to trash.`);
  };
  $('inventoryTable').addEventListener('click', (e) => {
    if (!e.target.classList.contains('renameItem')) return;
    const it = state.model.inventory[Number(e.target.closest('tr').dataset.index)];
    const name = prompt('New item name (database entry will be updated):', it.name);
    if (!name) return;
    const db = ITEMS.find((x) => x.i === it.id);
    if (db) db.n = name;
    it.name = name;
    refresh();
  });

  $('backupBtn').onclick = () => {
    if (!state.input?.files) { toast('No files loaded.'); return; }
    state.input.files.forEach((f, i) => setTimeout(() => download(`backup-${f.name}`, f.bytes), i * 200));
  };
  $('selfTestBtn').onclick = () => {
    const results = cryptoSelfTests();
    $('diag').textContent = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `  got=${r.got} want=${r.want}`}`).join('\n');
  };
}

function init() {
  wire();
  status('Idle — everything runs locally in your browser. Back up your save first.');
}

init();
