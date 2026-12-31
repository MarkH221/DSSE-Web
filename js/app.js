/*
 * app.js - UI controller for DSSE-Web.
 * Nothing leaves the browser: files are read with the File API and downloaded
 * as Blobs. Game logic lives in js/formats and js/model; adding DS2 later
 * means registering another adapter/profile, not rewriting this file.
 */

import { ADAPTERS, adapterById, detectAdapter } from './formats/registry.js';
import { Character, CLASS_NAMES, GIFT_NAMES, COVENANT_NAMES, HAIR_NAMES, HAIR_COLORS, calculateSoulLevel, resolveDsrItem, itemName, itemSection } from './model/character.js';
import { EMPTY_ID } from './model/offsets.js';
import { BONFIRE_STATES } from '../data/bonfires.js';
import { ITEMS } from '../data/items.js';
import { DSR_ITEMS } from '../data/dsrItemIds.js';
import { DSR_PATH_WEAPONS } from '../data/dsrParamPaths.js';
import { DSR_REINFORCE_CAPS } from '../data/dsrReinforceCaps.js';
import { DSR_EXTRA_ITEMS } from '../data/dsrParamExtra.js';
import { ICON_ATLAS, ICONS_B64 } from '../data/itemIcons.js';
import { ITEM_DESCRIPTIONS } from '../data/itemDescriptions.js';
import { cryptoSelfTests } from './core/crypto.js';
import { zipStore, unzip } from './core/zip.js';

const $ = (id) => document.getElementById(id);

// Item icon sprite span: ICON_ATLAS.map keyed "<type>:<paramId>" (protector
// values are "<maleCell>,<femaleCell>"). Upgrade levels strip back to base.
function iconSpan(type, low) {
  let cell = ICON_ATLAS.map[`${type}:${low}`];
  if (cell === undefined) {
    for (let d = 1; d <= 15 && cell === undefined; d++) cell = ICON_ATLAS.map[`${type}:${low - d}`];
  }
  if (cell === undefined) return '';
  let idx;
  if (typeof cell === 'string') {
    const [m, f] = cell.split(',').map(Number);
    idx = state.model?.appearance?.gender === 0 ? (f >= 0 ? f : m) : (m >= 0 ? m : f);
  } else idx = cell;
  if (idx == null || idx < 0) return '';
  const col = idx % ICON_ATLAS.cols;
  const row = Math.floor(idx / ICON_ATLAS.cols);
  return `<span class="itemIcon" style="background-position:-${col * 36}px -${row * 40}px"></span>`;
}
// Stacked in-game description for tooltips: FMG short line, then the
// long-desc lore. Upgrade levels strip back to base like iconSpan.
function descText(type, low) {
  let entry = ITEM_DESCRIPTIONS[`${type}:${low}`];
  if (entry === undefined) {
    for (let d = 1; d <= 15 && entry === undefined; d++) entry = ITEM_DESCRIPTIONS[`${type}:${low - d}`];
  }
  if (!entry) return '';
  const [short, long] = entry;
  return [short, long && long !== short ? long : null].filter(Boolean).join('\n\n');
}
function descTitleAttr(type, low) {
  const text = descText(type, low);
  // Focusable so keyboard/screen-reader users can reach the description
  // too, not just hover users; aria-label carries the text for AT.
  return text ? ` title="${escapeHtml(text)}" tabindex="0" aria-label="${escapeHtml(text)}"` : '';
}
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
  invSort: { key: null, dir: 1 },
  addSource: null,
  morphTarget: null,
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
  const list = Array.from(fileList);
  // A single .zip (e.g. a PS3 folder save exported as one archive) expands
  // to its entries as the adapter's file list.
  if (list.length === 1 && list[0].name.toLowerCase().endsWith('.zip')) {
    return unzip(new Uint8Array(await list[0].arrayBuffer()));
  }
  const out = [];
  for (const f of list) {
    out.push({ name: f.webkitRelativePath || f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  }
  return out;
}

function currentSlot() { return state.container?.slots[state.slotIndex]; }

// Show the loading overlay and yield a frame so it actually paints
// before the (synchronous, CPU-bound) adapter work starts.
async function showLoading(text) {
  $('loadingText').textContent = text;
  $('loadingOverlay').hidden = false;
  await new Promise((r) => setTimeout(r, 30));
}
function hideLoading() {
  $('loadingOverlay').hidden = true;
}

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
    await showLoading('Opening save…');
    status('Opening save…');
    // Assign only after a successful open, so a failure leaves any
    // previously loaded container/adapter/input pair consistent.
    const opened = await adapter.open(input);
    state.input = input;
    state.adapter = adapter;
    state.container = opened;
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
  } finally {
    hideLoading();
  }
}

// "3. Name Lv" style label: prefer the
// character's own name + soul level via a cheap identity read, falling
// back to the container's slot name (PS3 filenames, empty slots, ...).
function slotLabel(s, i) {
  let who = null;
  try { who = s.character?.readIdentity?.(); } catch { who = null; }
  const base = who?.name
    ? `${i + 1}. ${who.name} Lv${who.level}`
    : `${i + 1}. ${s.name || 'Slot'}`;
  return `${base}${s.indexFile ? ' (index — not a character)' : (s.backup ? ' (backup)' : (s.empty ? ' (empty)' : ''))}`;
}

function populateSlots() {
  const sel = $('slotSelect');
  sel.innerHTML = '';
  state.container.slots.forEach((s, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = slotLabel(s, i);
    opt.disabled = !!s.indexFile;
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
  populateSlots(); // keep slot-picker names/levels current after edits
  status(`Slot ${state.slotIndex + 1}: ${state.model.name || '(unnamed)'} — Lv ${state.model.stats.level}, ${state.model.stats.souls} souls${state.model.valid ? '' : ' [UNVALIDATED — editing disabled]'}`);
}

// Platform identity tab: shown only when the loaded container carries
// scrub-able identity fields (360 console/profile/device IDs, PS3 account
// ID, BND4 header save ID). Adapters provide platformInfo()/scrubPlatform().
function renderPlatform() {
  const btn = document.querySelector('.tab[data-tab="tabPlatform"]');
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
  return `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="${type}" value="${escapeHtml(String(value ?? ''))}" ${extra}></div>`;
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
  let selIcon = '';
  for (const it of items) {
    if (!it || it.id === EMPTY_ID) continue;
    const value = dsr ? (parseInt(it.id.slice(-8), 16) >>> 0) : it.index;
    const isSel = dsr ? selected === value : selected === it.index;
    const mark = isSel ? ' selected' : '';
    const type = parseInt(String(it.id).slice(0, 8), 16) >>> 0;
    const low = parseInt(String(it.id).slice(-8), 16) >>> 0;
    if (isSel) selIcon = iconSpan(type, low);
    // Options are text-only in a native select, so the icon lives beside
    // the control (.equipIcon) and is refreshed on change instead.
    opts.push(`<option value="${value}" data-type="${type}" data-low="${low}"${mark}>${escapeHtml(it.name)}</option>`);
  }
  return `<div class="field"><label for="${id}">${label}</label><div class="equipRow"><span class="equipIcon">${selIcon}</span><select id="${id}">${opts.join('')}</select></div></div>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function renderEquipment() {
  const inv = state.model.inventory || [];
  const lowOf = (it) => parseInt(String(it.id).slice(-8), 16) >>> 0;
  const catOf = (it) => (it.section || '').toLowerCase();
  // Protector slot is encoded in the param ID's thousands digit
  // (protectorCategory: 0 helm, 1 chest, 2 arms, 3 legs — e.g. Knight
  // 390000/391000/392000/393000), in both PtDE and DSR numbering.
  const armorSlot = (it) => Math.floor(lowOf(it) / 1000) % 10;
  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  // Quick slots accept usable consumables only — not key items or upgrade
  // materials. The PtDE table separates those categories; DSR merges them
  // into "Usable Items", so exclude by name against the PtDE Key/Material lists.
  const noQuick = new Set(ITEMS.filter((x) => x.c === 'Keys' || x.c === 'Upgrade Materials').map((x) => normName(x.n)));
  const weapons = inv.filter((it) => ['weapons', 'shields'].includes(catOf(it)));
  const armorBySlot = (s) => inv.filter((it) => catOf(it) === 'armor' && armorSlot(it) === s);
  const rings = inv.filter((it) => catOf(it) === 'rings');
  const arrows = inv.filter((it) => catOf(it) === 'ammo' && /arrow/i.test(it.name));
  const bolts = inv.filter((it) => catOf(it) === 'ammo' && /bolt/i.test(it.name));
  const quick = inv.filter((it) => catOf(it) === 'usable items' && !noQuick.has(normName(it.name)));
  const groups = [
    // Save order is LH1, RH1, LH2, RH2 (same as the original PtDE editor).
    ['Left hand 1', 'eq_weapon0', weapons, state.model.equipment.weapon[0]],
    ['Right hand 1', 'eq_weapon1', weapons, state.model.equipment.weapon[1]],
    ['Left hand 2', 'eq_weapon2', weapons, state.model.equipment.weapon[2]],
    ['Right hand 2', 'eq_weapon3', weapons, state.model.equipment.weapon[3]],
    ['Helm', 'eq_armor0', armorBySlot(0), state.model.equipment.armor[0]],
    ['Chest', 'eq_armor1', armorBySlot(1), state.model.equipment.armor[1]],
    ['Gauntlets', 'eq_armor2', armorBySlot(2), state.model.equipment.armor[2]],
    ['Leggings', 'eq_armor3', armorBySlot(3), state.model.equipment.armor[3]],
    ['Ring 1', 'eq_ring0', rings, state.model.equipment.ring[0]],
    ['Ring 2', 'eq_ring1', rings, state.model.equipment.ring[1]],
    ['Arrow 1', 'eq_ammo0', arrows, state.model.equipment.ammo[0]],
    ['Bolt 1', 'eq_ammo1', bolts, state.model.equipment.ammo[1]],
    ['Arrow 2', 'eq_ammo2', arrows, state.model.equipment.ammo[2]],
    ['Bolt 2', 'eq_ammo3', bolts, state.model.equipment.ammo[3]],
    ['Quick item 1', 'eq_usable0', quick, state.model.equipment.usable[0]],
    ['Quick item 2', 'eq_usable1', quick, state.model.equipment.usable[1]],
    ['Quick item 3', 'eq_usable2', quick, state.model.equipment.usable[2]],
    ['Quick item 4', 'eq_usable3', quick, state.model.equipment.usable[3]],
    ['Quick item 5', 'eq_usable4', quick, state.model.equipment.usable[4]],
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
      const key = `${type}:${low}`;
      if (seen.has(key)) continue;
      seen.add(key);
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
    const selVal = dsr ? sel?.lowId : sel?.invIndex;
    // Grandfather clause: whatever is currently equipped stays selectable
    // even if it falls outside the filtered pool (e.g. unknown-section
    // records), so rendering can never silently clear a slot on commit.
    if (sel && selVal != null && selVal !== 0xffffffff &&
        !opts.some((it) => (dsr ? lowOf(it) === selVal : it.index === selVal))) {
      const found = inv.find((it) => (dsr ? lowOf(it) === selVal : it.index === selVal));
      if (found) opts = [found, ...opts];
    }
    return equipSelect(label, id, opts, selVal, dsr);
  }).join('');
  const spells = inv.filter((i) => (i.section || '').toLowerCase() === 'magic');
  $('attuneFields').innerHTML = state.model.equipment.attunement.map((s, i) => {
    const opts = ['<option value="4294967295">— empty —</option>'];
    let selIcon = '';
    for (const it of spells) {
      const low = parseInt(it.id.slice(8), 16);
      const type = parseInt(String(it.id).slice(0, 8), 16) >>> 0;
      const isSel = low === s.id;
      if (isSel) selIcon = iconSpan(type, low);
      opts.push(`<option value="${low}" data-type="${type}" data-low="${low}"${isSel ? ' selected' : ''}>${escapeHtml(it.name)}</option>`);
    }
    return `<div class="field"><label for="att_id_${i}">Spell ${i + 1}</label><div class="equipRow"><span class="equipIcon">${selIcon}</span><select id="att_id_${i}">${opts.join('')}</select></div>` +
      `<input id="att_count_${i}" type="number" min="0" value="${s.count || 0}" aria-label="Attuned count for spell ${i + 1}"></div>`;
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
  const list = activeInventory().filter((it) => {
    if (it.internal && !state.showInternal) return false;
    if (section !== 'All' && it.section !== section) return false;
    if (q && !it.name.toLowerCase().includes(q) && !it.id.toLowerCase().includes(q)) return false;
    return true;
  });
  const { key, dir } = state.invSort;
  if (key) {
    list.sort((a, b) => {
      if (key === 'index') return (((a.slotIndex ?? a.index) - (b.slotIndex ?? b.index)) * dir);
      if (key === 'quantity' || key === 'durability') return (((a[key] || 0) - (b[key] || 0)) * dir);
      return String(a[key] ?? '').localeCompare(String(b[key] ?? '')) * dir;
    });
  }
  return list;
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
      `<td><button class="morphItem" title="Change item" aria-label="Change ${escapeHtml(it.name)}">✎</button><span${descTitleAttr(parseInt(it.id.slice(0, 8), 16) >>> 0, parseInt(it.id.slice(8), 16) >>> 0)}>${iconSpan(parseInt(it.id.slice(0, 8), 16) >>> 0, parseInt(it.id.slice(8), 16) >>> 0)}${escapeHtml(it.name)}</span></td>` +
      `<td><input class="invQty" type="number" min="0" value="${it.quantity}" style="width:80px" aria-label="Quantity"></td>` +
      `<td><input class="invDura" type="number" min="0" value="${it.durability}" style="width:70px" aria-label="Durability"></td>` +
      `<td>${escapeHtml(it.section)}</td>` +
      `<td>${it.slotIndex ?? it.index}</td>` +
      `<td><input class="invId" value="${escapeHtml(it.id)}" style="width:150px" spellcheck="false" title="Full 16-hex item ID (type + number)" aria-label="Item ID"></td></tr>`;
  });
  $('inventoryTable').querySelector('tbody').innerHTML = rows.join('');
}

const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.trunc(v)));

function gather() {
  const m = state.model;
  for (const [k] of STAT_FIELDS) {
    const v = Number($(`stat_${k}`).value);
    if (Number.isFinite(v)) m.stats[k] = clampNum(v, 0, 99);
  }
  for (const [k] of RES_FIELDS) {
    const v = Number($(`res_${k}`).value);
    if (!Number.isFinite(v)) continue;
    // Souls cap is the game's own (999,999,999); other resources are u32
    // fields in the save, so just keep them non-negative here.
    m.stats[k] = k === 'souls' ? clampNum(v, 0, 999999999) : Math.max(0, Math.trunc(v));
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
  const isDsr = state.adapter?.game === 'dsr';
  const applyRowId = (tr, it) => {
    const el = tr.querySelector('.invId');
    if (!el) return;
    const raw = el.value.trim().toUpperCase();
    if (!/^[0-9A-F]{16}$/.test(raw) || raw === it.id) return;
    const type = parseInt(raw.slice(0, 8), 16) >>> 0;
    const low = parseInt(raw.slice(8), 16) >>> 0;
    if (isDsr && ![0, 0x10000000, 0x20000000, 0x40000000].includes(type)) {
      el.value = it.id;
      toast('DSR item type must be 00000000, 10000000, 20000000 or 40000000.');
      return;
    }
    const wasEmpty = it.id === EMPTY_ID;
    it.id = raw;
    if (isDsr) {
      it.type = type;
      it.lowId = low;
      const info = resolveDsrItem(type, low);
      it.name = info?.name || (itemName(raw) !== 'Unknown' ? itemName(raw) : `Item ${low}`);
      it.section = info?.section || itemSection(raw);
      it.internal = !!info?.internal;
      if (wasEmpty) {
        const slot = currentSlot();
        const high = slot?.character?.donorHandleHigh?.(type, low) ?? 0;
        it.handle = (((high & 0xfffff) << 12) | (it.index & 0xfff)) >>> 0;
      }
    } else {
      it.name = itemName(raw);
      it.section = itemSection(raw);
    }
    const nameCell = tr.children[1];
    if (nameCell) {
      // Name text lives inside the tooltip span (after the icon span);
      // find it at any depth rather than as a direct child of the cell.
      const span = [...nameCell.querySelectorAll(':scope > span')].find((s) => !s.classList.contains('itemIcon'));
      const tn = span ? [...span.childNodes].find((n) => n.nodeType === 3) : null;
      if (tn) tn.textContent = it.name;
      else if (span) span.appendChild(document.createTextNode(it.name));
      else nameCell.appendChild(document.createTextNode(it.name));
      const tip = descText(type, low);
      if (span) {
        if (tip) { span.title = tip; span.tabIndex = 0; span.setAttribute('aria-label', tip); }
        else { span.removeAttribute('title'); span.removeAttribute('aria-label'); span.tabIndex = -1; }
      }
      const newIcon = iconSpan(type, low);
      const iconEl = nameCell.querySelector('.itemIcon');
      if (iconEl && newIcon) iconEl.outerHTML = newIcon;
      else if (iconEl) iconEl.remove();
      else if (newIcon && span) span.insertAdjacentHTML('afterbegin', newIcon);
      else if (newIcon) nameCell.querySelector('.morphItem')?.insertAdjacentHTML('afterend', newIcon);
    }
    if (tr.children[4]) tr.children[4].textContent = it.section;
  };
  if (state.invOwner === 'storage') {
    const inv = state.model?.box?.items || [];
    rows.forEach((tr) => {
      const it = inv[Number(tr.dataset.index)];
      if (!it) return;
      applyRowId(tr, it);
      it.quantity = clampNum(Number(tr.querySelector('.invQty').value) || 0, 0, 999999999);
      it.durability = clampNum(Number(tr.querySelector('.invDura').value) || 0, 0, 999999999);
      writeCurrentBoxItem(it);
    });
  } else {
    rows.forEach((tr) => {
      const it = m.inventory[Number(tr.dataset.index)];
      if (!it) return;
      applyRowId(tr, it);
      it.quantity = clampNum(Number(tr.querySelector('.invQty').value) || 0, 0, 999999999);
      it.durability = clampNum(Number(tr.querySelector('.invDura').value) || 0, 0, 999999999);
    });
  }
}

// Write all current input values into the internal working copy.
// No re-render (safe while typing) and no toast; used by auto-apply
// on input, by save(), and by programmatic actions via apply().
function commitBody() {
  const slot = currentSlot();
  if (!slot || !state.model?.valid) return false;
  const before = slot.body.slice();
  gather();
  if (state.invOwner !== 'storage') {
    slot.character.write(state.model);
  }
  // Only flag the slot dirty when the bytes actually changed, so a no-op
  // commit (e.g. re-selecting the same dropdown value) doesn't force a
  // rehash/re-sign on Save or claim there are unsaved changes.
  const changed = before.some((b, i) => b !== slot.body[i]);
  if (!changed) {
    if (state.loadedSlot === slot && slot.body.every((b, i) => b === state.loadedBody?.[i])) {
      slot.dirty = false;
      if (!state.container?.slots?.some((s) => s.dirty)) clearDirty();
    }
    return true;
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
    slot.dirty = !slot.body.every((b, i) => b === state.loadedBody[i]);
    if (slot.dirty) {
      state.container.markDirty?.(state.slotIndex);
      markDirty();
    } else if (!state.container?.slots?.some((s) => s.dirty)) {
      clearDirty();
    }
    refresh();
    toast(`${section} reverted to loaded values.`);
  } catch (err) {
    toast(`Revert failed: ${err.message}`);
  }
}

function downloadFiles(files, zipName) {
  if (files.length > 1) {
    // Multi-file saves (PS3 folders export ~25 files incl. PARAM.PFD):
    // one .zip instead of a spew of individual downloads.
    const base = (zipName || state.container?.name || 'save').replace(/[^\w.-]+/g, '_');
    download(`${base}.zip`, zipStore(files));
    return;
  }
  files.forEach((f) => download(f.name, f.bytes));
}

async function save() {
  if (!state.container) { toast('Nothing to save.'); return; }
  try {
    // Flush any edit still inside the auto-apply debounce window; if the
    // current slot can't be committed (invalid/unvalidated), stop rather
    // than downloading the untouched body and calling it "Saved".
    if (!commitBody()) { toast('Load a valid save slot first.'); return; }
    const files = await state.container.serialize();
    downloadFiles(files);
    clearDirty();
    status(`Saved ${files.length} file(s). Keep your original backup until you verify in game.`);
  } catch (err) {
    toast(`Save failed: ${err.message}`);
  }
}

async function saveAs() {
  if (!state.container) { toast('Nothing to save.'); return; }
  if (typeof window.showSaveFilePicker !== 'function') { save(); return; }
  try {
    if (!commitBody()) { toast('Load a valid save slot first.'); return; }
    const files = await state.container.serialize();
    const multi = files.length > 1;
    const base = (state.container.name || 'save').replace(/[^\w.-]+/g, '_');
    const bytes = multi ? zipStore(files) : files[0].bytes;
    // Picker is opened synchronously after serialize; if the browser has
    // dropped transient activation by then it throws and we fall back.
    const handle = await window.showSaveFilePicker({
      suggestedName: multi ? `${base}.zip` : files[0].name,
    });
    const writable = await handle.createWritable();
    await writable.write(bytes);
    await writable.close();
    clearDirty();
    status(`Saved as ${handle.name}. Keep your original backup until you verify in game.`);
  } catch (err) {
    if (err?.name === 'AbortError') return; // user cancelled the picker
    toast(`Save as failed: ${err.message}`);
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
      o.textContent = slotLabel(s, i);
      o.disabled = !!s.indexFile;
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
  if (slots[a].indexFile || slots[b].indexFile) { toast('Index/system files cannot be copied or swapped.'); return; }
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
  if (currentSlot()?.indexFile) { toast('Index/system files cannot be overwritten.'); return; }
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

function openAddDialog(mode, morphTarget) {
  if (!state.model?.valid) { toast('Load a valid save slot first.'); return; }
  const morph = mode === 'morph' ? morphTarget : null;
  state.morphTarget = morph;
  const isDsr = state.adapter?.game === 'dsr';
  let source = isDsr ? DSR_ITEMS.filter((it) => !it.internal) : ITEMS;
  if (isDsr) {
    // The DSR table lists standard-path bases only. Upgrade levels are
    // separate IDs (base + level), expanded below with per-weapon caps
    // from the real ReinforceParamWeapon blocks (dsrReinforceCaps.js).
    // Alternative-path weapons (Raw/Divine/Occult/...) come from the
    // real DSR EquipParamWeapon rows (data/dsrParamPaths.js; see
    // research/sl15_switchdata.md).
    const seen = new Set(source.map((it) => `${it.t}:${it.id}`));
    const bases = source.map((it) => ({
      ...it,
      // Pyromancy Flame upgrade steps are separate param rows (1330000 +
      // 100*level, ascended at 1332000+), so they must not expand by +N.
      __maxUp: (it.c === 'Weapons' || it.c === 'Armor' || it.c === 'Shields') && !(it.t === 0 && it.id >= 1330000 && it.id < 1333000)
        ? (DSR_REINFORCE_CAPS[`${it.t}:${it.id}`] ?? (it.c === 'Armor' ? 10 : 15))
        : 0,
    }));
    for (const p of DSR_PATH_WEAPONS) {
      const key = `${p.t}:${p.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bases.push({ ...p, __maxUp: p.maxUp ?? 0 });
    }
    for (const p of DSR_EXTRA_ITEMS) {
      const key = `${p.t}:${p.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bases.push({ ...p, __maxUp: p.maxUp ?? 0 });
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
    const indexed = source.map((it, idx) => ({ it, idx })).filter(({ it }) => (section === 'All' || it.c === section) &&
      (!q || it.n.toLowerCase().includes(q) || String(it.i || it.id).toLowerCase().includes(q))).slice(0, 1500);
    const target = state.invOwner === 'storage' ? 'Storage (Bottomless Box)' : 'Held inventory';
    const intro = morph
      ? `<p><small>Replace the selected ${state.invOwner === 'storage' ? 'Storage' : 'Held'} record with the chosen item (quantity kept, durability set from the new item).</small></p>`
      : (isDsr ? `<p><small>Spawning into the ${target}. Handles follow the game's own formula (donor high bits, slot-index low bits).</small></p>` : '');
    $('addList').innerHTML = intro +
      indexed.map(({ it, idx }) => {
        const id = isDsr ? String(it.id) : it.i;
        const typeAttr = isDsr ? ` data-type="${it.t}"` : '';
        const icon = isDsr ? iconSpan(it.t, it.id) : iconSpan(parseInt(it.i.slice(0, 8), 16) >>> 0, parseInt(it.i.slice(8), 16) >>> 0);
        const descAttr = isDsr ? descTitleAttr(it.t, it.id) : descTitleAttr(parseInt(it.i.slice(0, 8), 16) >>> 0, parseInt(it.i.slice(8), 16) >>> 0);
        return `<label${descAttr}><input type="checkbox" class="addCheck" data-id="${id}" data-srcidx="${idx}"${typeAttr}>${icon}${escapeHtml(it.n)}</label>`;
      }).join('');
  };
  const cats = [...new Set(source.map((it) => it.c).filter(Boolean))];
  const prevSection = $('addSection').value;
  $('addSection').innerHTML = '<option>All</option>' + cats.map((s) => `<option>${escapeHtml(s)}</option>`).join('');
  if (cats.includes(prevSection)) $('addSection').value = prevSection;
  $('addSearch').oninput = fill;
  $('addSection').onchange = fill;
  $('addList').onchange = (e) => {
    if (!morph || !e.target.classList?.contains('addCheck')) return;
    document.querySelectorAll('#addList .addCheck').forEach((c) => { if (c !== e.target) c.checked = false; });
  };
  state.addSource = source;
  $('addDialogTitle').textContent = morph ? 'Change item' : 'Add items';
  $('addConfirm').textContent = morph ? 'Change item' : 'Add checked';
  fill();
  $('addDialog').showModal();
}

function addChecked() {
  const morph = state.morphTarget;
  state.morphTarget = null;
  if ($('addDialog').returnValue !== 'ok') return;
  const qty = Number($('addQty').value) || 1;
  const slot = currentSlot();
  const checks = [...$('addList').querySelectorAll('.addCheck:checked')];
  if (morph) {
    const entry = state.addSource?.[Number(checks[0]?.dataset.srcidx)];
    if (!entry) { toast('No item selected.'); return; }
    const list = morph.owner === 'storage' ? state.model.box.items : state.model.inventory;
    const it = list?.[morph.index];
    if (!it) { toast('Item no longer exists.'); return; }
    if (state.adapter?.game === 'dsr') {
      const type = entry.t >>> 0;
      const low = entry.id >>> 0;
      it.id = `${type.toString(16).toUpperCase().padStart(8, '0')}${low.toString(16).toUpperCase().padStart(8, '0')}`;
      it.type = type;
      it.lowId = low;
      const info = resolveDsrItem(type, low);
      it.name = info?.name || (itemName(it.id) !== 'Unknown' ? itemName(it.id) : `Item ${low}`);
      it.section = info?.section || itemSection(it.id);
      it.internal = !!info?.internal;
      it.durability = slot.character.durabilityForDsr(type, low);
      const high = slot.character.donorHandleHigh(type, low, morph.owner === 'storage');
      it.handle = (((high & 0xfffff) << 12) | (it.index & 0xfff)) >>> 0;
    } else {
      it.id = entry.i;
      it.name = entry.n;
      it.section = entry.c;
      if (entry.d != null) it.durability = entry.d;
      if (entry.s) it.sort = entry.s;
    }
    const tr = document.querySelector(`#inventoryTable tbody tr[data-index="${morph.index}"]`);
    if (tr) {
      tr.querySelector('.invId').value = it.id;
      tr.querySelector('.invDura').value = it.durability;
    }
    commitBody();
    refresh();
    toast('Item changed. Press Save to write the file.');
    return;
  }
  let added = 0;
  if (state.adapter?.game === 'dsr') {
    for (const c of checks) {
      const entry = state.addSource?.[Number(c.dataset.srcidx)];
      if (!entry || entry.internal) continue;
      const n = state.invOwner === 'storage'
        ? slot.character.addBoxItem(entry, qty)
        : slot.character.addDsrItem(entry, qty);
      if (n) added += n;
    }
  } else {
    for (const c of checks) {
      const dbItem = state.addSource?.[Number(c.dataset.srcidx)];
      if (!dbItem) continue;
      const ok = state.invOwner === 'storage'
        ? slot.character.addBoxItemPtde(dbItem, qty)
        : slot.character.addItem(dbItem, qty);
      if (ok) added++;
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
  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) { e.preventDefault(); e.returnValue = ''; }
  });
  const activateTab = (btn) => {
    document.querySelectorAll('.tab').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    document.querySelectorAll('.tabpage').forEach((p) => p.classList.remove('active'));
    $(btn.dataset.tab).classList.add('active');
  };
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => activateTab(btn));
  });
  document.querySelector('.tabs')?.addEventListener('keydown', (e) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...document.querySelectorAll('.tab')].filter((b) => b.style.display !== 'none');
    const idx = tabs.indexOf(document.activeElement);
    if (idx < 0) return;
    e.preventDefault();
    const next = e.key === 'Home' ? tabs[0]
      : e.key === 'End' ? tabs[tabs.length - 1]
      : tabs[(idx + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
    activateTab(next);
    next.focus();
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
  // Keep the icon beside each equipment/attunement dropdown in sync.
  const syncSelectIcon = (e) => {
    const sel = e.target;
    if (sel.tagName !== 'SELECT') return;
    const opt = sel.selectedOptions?.[0];
    const iconEl = sel.closest('.equipRow')?.querySelector('.equipIcon');
    if (!iconEl || !opt) return;
    iconEl.innerHTML = opt.dataset.type != null ? iconSpan(Number(opt.dataset.type), Number(opt.dataset.low)) : '';
  };
  $('equipFields').addEventListener('change', syncSelectIcon);
  $('attuneFields').addEventListener('change', syncSelectIcon);
  $('saveBtn').onclick = save;
  $('saveAsBtn').onclick = saveAs;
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
    if (e.target.classList?.contains('invQty') || e.target.classList?.contains('invDura') || e.target.classList?.contains('invId')) autoCommit();
  });
  $('maxStatsBtn').onclick = () => {
    STAT_FIELDS.forEach(([k]) => { const el = $(`stat_${k}`); if (el) el.value = 99; });
    autoCommit();
  };
  $('maxSoulsBtn').onclick = () => { $('res_souls').value = 999999999; autoCommit(); };

  // Gather first so the re-render shows (and keeps) whatever is currently
  // typed in the rows, instead of discarding edits still inside the
  // auto-commit debounce window.
  $('invRefreshBtn').onclick = () => { if (state.model?.valid) gather(); renderInventory(); };
  $('invOwner').onchange = (e) => { state.invOwner = e.target.value; renderInventory(); };
  $('invSection').onchange = renderInventory;
  $('invSearch').oninput = renderInventory;
  document.querySelectorAll('.clearSearch').forEach((btn) => {
    btn.onclick = () => {
      const input = $(btn.dataset.target);
      if (!input) return;
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
    };
  });
  $('invShowInternal').onchange = (e) => { state.showInternal = e.target.checked; renderInventory(); };
  const invTable = $('inventoryTable');
  invTable.classList.add('hideIds'); // IDs hidden by default; toggle shows the column
  $('invShowIds').onchange = (e) => { invTable.classList.toggle('hideIds', !e.target.checked); };
  $('batchApplyBtn').onclick = () => {
    const q = Number($('batchQty').value);
    const d = Number($('batchDura').value);
    $('inventoryTable').querySelectorAll('tbody tr').forEach((tr) => {
      if (!tr.querySelector('.invCheck').checked) return;
      if (tr.querySelector('.invId')?.value === EMPTY_ID) return;
      tr.querySelector('.invQty').value = q;
      tr.querySelector('.invDura').value = d;
    });
    autoCommit();
  };
  $('deleteItemsBtn').onclick = () => {
    const rows = [...$('inventoryTable').querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('.invCheck').checked);
    if (!rows.length) return;
    const m = state.model;
    let deleted = 0;
    for (const tr of rows) {
      const it = state.invOwner === 'storage'
        ? (m.box?.items || [])[Number(tr.dataset.index)]
        : m.inventory[Number(tr.dataset.index)];
      if (!it || it.id === EMPTY_ID) continue;
      deleted++;
      state.removed.push({ ...it });
      it.id = EMPTY_ID; it.name = 'Empty Slot'; it.section = 'Empty';
      it.quantity = 0; it.slotIndex = it.index; it.durability = 0; it.partial = 0;
      if (state.invOwner === 'storage') writeCurrentBoxItem(it);
      // Remove the DOM row now, or gather() would resurrect the item from
      // the row's ID field when apply() commits.
      tr.remove();
    }
    if (!deleted) { toast('No items selected to delete.'); return; }
    apply('inventory');
    toast(`${deleted} item(s) moved to trash.`);
  };
  $('inventoryTable').addEventListener('click', (e) => {
    if (!e.target.classList.contains('morphItem')) return;
    const tr = e.target.closest('tr');
    openAddDialog('morph', { owner: state.invOwner, index: Number(tr.dataset.index) });
  });
  $('inventoryTable').querySelector('thead').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sort]');
    if (!btn) return;
    const key = btn.dataset.sort;
    if (state.invSort.key === key) state.invSort.dir *= -1;
    else state.invSort = { key, dir: 1 };
    document.querySelectorAll('#inventoryTable .sortBtn').forEach((b) => {
      const base = b.dataset.sortLabel || b.textContent.replace(/\s*[▲▼]$/, '');
      b.dataset.sortLabel = base;
      const active = b.dataset.sort === key;
      b.textContent = active ? `${base} ${state.invSort.dir > 0 ? '▲' : '▼'}` : base;
      const th = b.closest('th');
      if (th) th.setAttribute('aria-sort', active ? (state.invSort.dir > 0 ? 'ascending' : 'descending') : 'none');
    });
    renderInventory();
  });

  $('backupBtn').onclick = () => {
    if (!state.input?.files) { toast('No files loaded.'); return; }
    downloadFiles(state.input.files.map((f) => ({ name: `backup-${f.name}`, bytes: f.bytes })), 'backup');
  };
  $('selfTestBtn').onclick = () => {
    const results = cryptoSelfTests();
    $('diag').textContent = results.map((r) => `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : `  got=${r.got} want=${r.want}`}`).join('\n');
  };
}

// Decode the embedded (gzipped, base64) icon atlas once and point the
// .itemIcon sprite class at it as a data: URL (blob: is blocked by the
// page CSP's img-src, data: is not).
async function loadIconAtlas() {
  try {
    const bin = Uint8Array.from(atob(ICONS_B64), (c) => c.charCodeAt(0));
    const stream = new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'));
    const png = new Uint8Array(await new Response(stream).arrayBuffer());
    let b64 = '';
    for (let i = 0; i < png.length; i += 0x8000) {
      b64 += String.fromCharCode(...png.subarray(i, i + 0x8000));
    }
    const style = document.createElement('style');
    style.textContent = `.itemIcon{background-image:url("data:image/png;base64,${btoa(b64)}")}`;
    document.head.appendChild(style);
  } catch { /* icons are decorative; missing atlas just leaves empty spans */ }
}

function init() {
  wire();
  loadIconAtlas();
  status('Idle — everything runs locally in your browser. Back up your save first.');
}

init();
