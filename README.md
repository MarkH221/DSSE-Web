# DSSE-Web

Browser port of Jappi88's Dark Souls save editor.
Save structures, slot layouts and hash routines were verified against the games' own binaries (DSR Switch, PtDE PC and PtDE Xbox 360, analysed statically) and against real saves where available.

## Run locally

```powershell
python -m http.server 8000
# then open http://localhost:8000/
```

Auto-detect works for most inputs; you can override it with the platform selector. For PS3 choose the **folder** containing `PARAM.SFO`, `PARAM.PFD` and `USER.DAT*`.

## Features

- Character stats, souls, humanity, HP/stamina, indictments, NG+.
- Identity/appearance: name, gender, class, gift, covenant, hair, skin.
- Equipment (4 weapon, 4 armour, 4 ammo, 2 ring, 5 quick-item slots), 12 attunement slots, editable on DSR and PtDE.
- Carried inventory (2048 slots per game) plus a separate **Bottomless Box** view (DSR, 2048 slots inside each character slot): search/filter, quantity/durability edits, delete, rename, spawning from the item tables. Internal/placeholder records are hidden by default; **Show internal** reveals them.
- Slot copy, swap, extract, import; save/save-as writes the correct per-platform hashes; backup download.


## Credits

- Original editor: Jappi88.
- Container handling is reimplemented in JavaScript from a rewrite of PureISO's Isolib and a rewrite of Jappi88's PS3FileSystem).
- DSR item IDs, names and reinforcement caps: verified against the Switch game files (EquipParam/ReinforceParam params and FMG strings).
