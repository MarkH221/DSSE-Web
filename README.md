# DSSE-Web

Browser port of Jappi88's Dark Souls save editor. **No backend, no build step, no dependencies, no uploads.** Everything runs in the browser and files are downloaded locally. Designed for GitHub Pages or any static host; plain `http://localhost` is enough for local testing (ES modules do not load from `file://` in Chrome).

Save structures, slot layouts and hash routines were verified against the games' own binaries (DSR Switch, PtDE PC and PtDE Xbox 360, analysed statically) and against real saves where available — not only against the original editor's behaviour.

## Run locally

```powershell
python -m http.server 8000
# then open http://localhost:8000/
```

For deployment, push to GitHub and select this repo's root branch as the Pages source (or copy the folder to any static host). HTTPS is not required by the app, but GitHub Pages provides it.

## Supported save types

| Menu entry | Container | Character data |
|---|---|---|
| PtDE · PC | BND4 `.sl2`, unencrypted slots | PtDE profile, little-endian |
| PtDE · Xbox 360 | STFS/CON, full SHA-1 tree + RSA re-sign | PtDE profile, big-endian |
| PtDE · PS3 (folder) | PARAM.PFD / PARAM.SFO, encrypted **and** decrypted (RPCS3) saves | PtDE profile, big-endian |
| Remastered · PC | BND4, AES-128-CBC per entry, MD5 repair | DSR profile, little-endian |
| Remastered · Switch | raw BND4-style slots, per-slot MD5 | DSR profile, little-endian |

Auto-detect works for most inputs; you can override it with the platform selector. For PS3 choose the **folder** containing `PARAM.SFO`, `PARAM.PFD` and `USER.DAT*`.

## Features

- Character stats, souls, humanity, HP/stamina, indictments, NG+.
- Identity/appearance: name, gender, class, gift, covenant, hair, skin.
- Equipment (4 weapon, 4 armour, 4 ammo, 2 ring, 5 quick-item slots), 12 attunement slots, editable on DSR and PtDE.
- Carried inventory (2048 slots per game) plus a separate **Bottomless Box** view (DSR, 2048 slots inside each character slot): search/filter, quantity/durability edits, delete, rename, spawning from the item tables. Internal/placeholder records are hidden by default; **Show internal** reveals them.
- Item database browser and `DataBase.db` download after edits.
- Slot copy, swap, extract, import; save/save-as writes the correct per-platform hashes; backup download.


## Credits

- Original editor and `DataBase.db`: Jappi88.
- Container handling is reimplemented in JavaScript following ISOLibRedux (Xbox 360 STFS; itself a rewrite of PureISO's Isolib) and PS3LibRedux (PS3 PFD/SFO; itself a rewrite of Jappi88's PS3FileSystem). The libraries are development-time references only — nothing is linked or loaded at runtime — and the ports are checked against their synthetic test fixtures.
- DSR numeric item IDs: alfizari's editor tables (Apache-2.0).
