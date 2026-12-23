/*
 * Copyright (c) 2013 - 2014 Jappi88 (Jappi88 at Gmail dot com)
 *
 * This(software Is provided) 'as-is', without any express or implied
 * warranty. In no event will the authors be held liable for any damages arising from the use of this software.
 *
 * Permission is granted to anyone to use this software for any purpose,
 * including commercial applications*, and to alter it and redistribute it
 * freely, subject to the following restrictions:
 *
 * 1. The origin of this software must not be misrepresented; you must not
 *    claim that you wrote the original software. If you use this software
 *    in a product, an acknowledge in the product documentation is required.
 *
 * 2. Altered source versions must be plainly marked as such, and must not
 *    be misrepresented as being the original software.
 *
 * 3. This notice may not be removed or altered from any source distribution.
 *
 * *Contact must be made to discuses permission and terms.
 *
 * This file is an altered JavaScript reimplementation following
 * PS3LibRedux (itself a rewrite of Jappi88's PS3FileSystem). It is not
 * the original implementation. The notice above is preserved verbatim
 * for the derived work, in accordance with restriction 3.
 */

/*
 * ps3.js - PS3 PARAM.SFO / PARAM.PFD save-container adapter.
 *
 * Port of PS3LibRedux (Ps3SaveManager, ParamSfo, ParamPfd, ParamPfdEntry,
 * Ps3Crypto, SpanIo) with the Dark Souls PS3FileSystem legacy code as a
 * reference. No build step, no dependencies beyond ../core/crypto.js.
 *
 * C# method -> JS function mapping
 *  Ps3SaveManager..ctor            -> adapter.open()
 *  ParamSfo.Parse                  -> parseSfo()
 *  ParamPfd.Parse                  -> parsePfd()
 *  ParamPfd.GetParamPFDCombinedData-> pfd.serialize(), rebuildPfd()
 *  ParamPfd.RebuildParamPFD        -> rebuildPfd(), container.serialize()
 *  ParamPfd.Decrypt / Encrypt      -> decryptFile(), encryptFile() (also used internally)
 *  ParamPfd.ValidTopHash / BottomHash / FileCID / DHKCID2 / EntryHash
 *                                  -> pfd.validTopHash() etc., verifyPfd()
 *  Ps3Crypto.Portability           -> portability()
 *  Ps3Crypto.TransformEntry        -> transformEntry()
 *  Ps3Crypto.HmacSha1 / Equal      -> hmacSha1() wrapper / equalBytes()
 *  SpanReader / SpanWriter         -> local beXX/leXX read and write helpers
 *
 * Notes on the helper signatures:
 *  decryptFile(pfd, data, name) or decryptFile(entryKey, data)
 *  encryptFile(pfd, data, name) or encryptFile(entryKey, data)
 *  rebuildPfd(pfd, files?) -> 0x8000-byte Uint8Array (mutates the pfd, like C#)
 *  verifyPfd(pfd, files?)  -> boolean; verifyPfdDetailed() gives a full report
 * The low-level decryptFile/encryptFile helpers are pure AES-ECB/counter
 * transforms and do not validate hashes; adapter.open() does that explicitly.
 */

import {
  hmacSha1,
  aesEcbEncryptBlock,
  aesEcbDecryptBlock,
  aesCbcEncrypt,
  aesCbcDecrypt,
  hexToBytes,
  concatBytes,
  u16,
  u32,
  u64,
  writeU64,
} from '../core/crypto.js';
import { Character } from '../model/character.js';
import { getProfile } from '../model/offsets.js';
import { fixConsoleSlotHash } from './ptde-pc.js';

// ---------------------------------------------------------------------------
// Constants (PS3LibRedux.Internal.StaticKeys / ParamPfd)
// ---------------------------------------------------------------------------

const PFD_MAGIC = 0x50464442; // "PFDB"
const PFD_VERSIONS = new Set([3, 4]);
const FIXED_HEADER_SIZE = 96;
const ENTRY_SIZE = 0x110; // 272
const NAME_FIELD_SIZE = 65;
const HASH_DATA_SIZE = NAME_FIELD_SIZE + 64 + 4 * 20 + 40 + 8; // 257
const PFD_FILE_SIZE = 0x8000;

const SYSCON_MANAGER_KEY = hexToBytes('D413B89663E1FE9F75143D3BB4565274');
const KEYGEN_KEY = hexToBytes('6B1ACEA246B745FD8F93763B920594CD53483B82');
const SAVEGAME_PARAM_SFO_KEY = hexToBytes('0C08000E090504040D010F000406020209060D03');
const TROPHY_KEYS = {
  'tropsys.dat': hexToBytes('B080C40FF358643689281736A6BF15892CFEA436'),
  'tropusr.dat': hexToBytes('8711EFF406913F0937F115FAB23DE1A9897A789A'),
  'troptrns.dat': hexToBytes('91EE81555ACC1C4FB5AAE5462CFE1C62A4AF36A5'),
  'tropconf.sfm': hexToBytes('E2ED33C71C444EEBC1E23D635AD8E82F4ECA4E94'),
};
const DEFAULT_DISC_HASH_KEY = hexToBytes('D1C1E10B9C547E689B805DCD9710CE8D');
const DEFAULT_AUTHENTICATION_ID = new Uint8Array([0x10, 0x10, 0x00, 0x00, 0x01, 0x00, 0x00, 0x03]);
// PtDE editor's Ps3Key (Dark Souls Remake/MainForm.cs:270-274), passed to
// Ps3SaveManager as the secure file ID. Same bytes as the DSR PC save key.
const DEFAULT_SECURE_FILE_ID_HEX = '0123456789ABCDEFFEDCBA9876543210';

const VALID_TITLE_IDS = new Set([
  'BLUS30782', 'BLUS30807', 'BLES01396', 'BLES01402', 'BLES01765',
  'BLJM60993', 'BLAS50387', 'BLJM60517', 'BLAS50528', 'BLAS50397',
]);

const SFO_MAGIC = [0x00, 0x50, 0x53, 0x46]; // "\0PSF"
const SFO_FORMAT_UTF8 = 0x0400;
const SFO_FORMAT_ASCII = 0x0402;
const SFO_FORMAT_UINT32 = 0x0404;

// ---------------------------------------------------------------------------
// Small byte / endian helpers (SpanReader and SpanWriter equivalents)
// ---------------------------------------------------------------------------

function bytesOf(value, what = 'data') {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value && value.buffer instanceof ArrayBuffer && value.byteLength !== undefined) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new TypeError(`${what}: expected bytes`);
}

function cloneBytes(value) {
  return new Uint8Array(bytesOf(value));
}

// The shared helpers mirror js/core/bytes.js: the last argument selects endianness.
const be16 = (b, off) => u16(b, off, false);
const be64 = (b, off) => u64(b, off, false);
const le16 = (b, off) => u16(b, off, true);
const le32 = (b, off) => u32(b, off, true);
function putU64be(b, off, value) {
  writeU64(b, off, value, false);
}

function u64Bytes(value) {
  const out = new Uint8Array(8);
  putU64be(out, 0, value);
  return out;
}

function equalBytes(a, b) {
  const left = bytesOf(a);
  const right = bytesOf(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}

function asciiNulString(bytes, off = 0, length = bytes.length - off) {
  const b = bytesOf(bytes);
  let s = '';
  const end = Math.min(b.length, off + length);
  for (let i = off; i < end; i++) {
    if (b[i] === 0) break;
    s += String.fromCharCode(b[i]);
  }
  return s;
}

function asciiPadded(text, length) {
  const out = new Uint8Array(length);
  const value = String(text ?? '');
  for (let i = 0; i < length && i < value.length; i++) out[i] = value.charCodeAt(i) & 0xff;
  if (value.length < length && value.length > 0) out[value.length] = 0;
  return out;
}

function utf8String(bytes, off = 0, length = bytes.length - off) {
  const slice = bytesOf(bytes).subarray(off, Math.min(bytesOf(bytes).length, off + length));
  if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(slice);
  // Fallback for hosts without TextDecoder (SFO keys/values are normally ASCII).
  let s = '';
  for (let i = 0; i < slice.length; i++) s += String.fromCharCode(slice[i]);
  return s;
}

function trimmedString(text) {
  return text.replace(/\0+$/, '');
}

function alignedSize(size) {
  return (size + 15) & ~15;
}

function padToBlock(data) {
  const b = bytesOf(data);
  const size = alignedSize(b.length);
  if (size === b.length) return b;
  const out = new Uint8Array(size);
  out.set(b);
  return out;
}

function toFixedBytes(value, length, what) {
  const b = typeof value === 'string' ? hexToBytes(value) : bytesOf(value, what);
  const out = cloneBytes(b);
  if (out.length !== length) throw new Error(`${what} must be ${length} bytes long`);
  return out;
}

function containsUtf16be(bytes, text) {
  outer: for (let i = 0; i + text.length * 2 <= bytes.length; i++) {
    for (let j = 0; j < text.length; j++) {
      if (bytes[i + j * 2] !== 0 || bytes[i + j * 2 + 1] !== text.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

function isPfd(value) {
  return !!value && value._kind === 'ps3-pfd';
}

function fileLookup(files) {
  const map = new Map();
  if (!files) return map;
  if (files instanceof Map) {
    for (const [name, bytes] of files) map.set(String(name).toUpperCase(), bytesOf(bytes));
  } else if (Array.isArray(files)) {
    for (const file of files) {
      if (file && file.name != null) map.set(String(file.name).toUpperCase(), bytesOf(file.bytes));
    }
  } else if (typeof files === 'object') {
    for (const [name, bytes] of Object.entries(files)) map.set(name.toUpperCase(), bytesOf(bytes));
  }
  return map;
}

function getFileBytes(files, name) {
  if (!files) return null;
  const key = String(name).toUpperCase();
  if (files instanceof Map) {
    if (files.has(key)) return bytesOf(files.get(key));
    for (const [k, v] of files) if (String(k).toUpperCase() === key) return bytesOf(v);
    return null;
  }
  if (Array.isArray(files)) {
    const file = files.find((f) => f && String(f.name).toUpperCase() === key);
    return file ? bytesOf(file.bytes) : null;
  }
  if (typeof files === 'object') {
    const hit = Object.entries(files).find(([k]) => k.toUpperCase() === key);
    return hit ? bytesOf(hit[1]) : null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// PARAM.SFO (ParamSfo.Parse)
// ---------------------------------------------------------------------------

/**
 * Parse a PARAM.SFO file. Header offsets are little-endian, the index format
 * field is big-endian (the bug fixed by PS3LibRedux).
 */
export function parseSfo(input) {
  const data = bytesOf(input, 'PARAM.SFO');
  if (data.length < 20 || SFO_MAGIC.some((byte, i) => data[i] !== byte)) {
    throw new Error('Invalid PARAM.SFO header magic.');
  }

  const keyTableStart = le32(data, 8);
  const dataTableStart = le32(data, 12);
  const count = le32(data, 16);
  if (!Number.isSafeInteger(count) || count > (data.length - 20) / 16) {
    throw new Error('Invalid PARAM.SFO index table.');
  }

  const tables = [];
  for (let i = 0; i < count; i++) {
    const record = 20 + i * 16;
    const keyOffset = le16(data, record);
    const format = be16(data, record + 2); // big-endian format field
    const length = le32(data, record + 4);
    const maximumLength = le32(data, record + 8);
    const dataOffset = le32(data, record + 12);

    const keyPos = keyTableStart + keyOffset;
    if (keyPos < 0 || keyPos >= data.length) {
      throw new Error(`PARAM.SFO key offset for table ${i} is out of range.`);
    }
    const name = asciiNulString(data, keyPos, data.length - keyPos);
    if (name === '' && data[keyPos] !== 0) {
      throw new Error(`Unterminated PARAM.SFO key at table ${i}.`);
    }

    const valuePos = dataTableStart + dataOffset;
    if (valuePos < 0 || valuePos > data.length) {
      throw new Error(`PARAM.SFO data offset for table ${i} is out of range.`);
    }
    const valueLength = Math.min(maximumLength, data.length - valuePos);
    const raw = data.subarray(valuePos, valuePos + valueLength);

    let value = '';
    if (format === SFO_FORMAT_UINT32 && raw.length >= 4) {
      value = String(le32(raw, 0));
    } else if (format === SFO_FORMAT_ASCII) {
      value = trimmedString(utf8String(raw));
    } else if (format === SFO_FORMAT_UTF8) {
      value = trimmedString(utf8String(raw));
    }

    tables.push({ index: i, format, length, maximumLength, dataOffset, keyOffset, name, value, raw, valueOffset: valuePos });
  }

  const find = (name) => {
    const hit = tables.find((table) => table.name.toLowerCase() === String(name).toLowerCase());
    return hit ? hit.value : '';
  };

  const directoryName = find('SAVEDATA_DIRECTORY');
  const category = find('CATEGORY');
  const categoryBytes = typeof category === 'string' && category.length >= 2
    ? new Uint8Array([category.charCodeAt(0) & 0xff, category.charCodeAt(1) & 0xff])
    : new Uint8Array(0);

  return {
    tables,
    raw: data,
    find,
    tryGetValue: (name) => ({ found: tables.some((t) => t.name.toLowerCase() === String(name).toLowerCase()), value: find(name) }),
    accountId: find('ACCOUNT_ID'),
    detail: find('DETAIL'),
    parentalControl: Number.parseInt(find('PARENTAL_LEVEL'), 10) || 0,
    directoryName,
    // The title ID is the first 9 characters of SAVEDATA_DIRECTORY, e.g. BLUS30782-...
    titleId: directoryName.slice(0, 9).toUpperCase(),
    subTitle: find('SUB_TITLE'),
    title: find('TITLE'),
    category,
    dataType: categoryBytes.length >= 2 ? be16(categoryBytes, 0) : 0,
    // Convenience aliases matching the C# property names.
    get AccountID() { return this.accountId; },
    get DirectoryName() { return this.directoryName; },
    get TitleID() { return this.titleId; },
    get Title() { return this.title; },
  };
}

// Replace the ACCOUNT_ID string in a PARAM.SFO copy with zeroes ('0' chars,
// keeping the field a valid ASCII hex string). The PFD rebuild on serialize
// recomputes the PARAM.SFO entry hashes over the patched bytes.
export function scrubSfoAccountId(input) {
  const data = bytesOf(input, 'PARAM.SFO');
  const sfo = parseSfo(data);
  const table = sfo.tables.find((t) => t.name.toLowerCase() === 'account_id');
  const out = new Uint8Array(data);
  if (!table || !table.value) return out;
  const n = Math.min(table.value.length, out.length - table.valueOffset);
  for (let i = 0; i < n; i++) out[table.valueOffset + i] = 0x30; // '0'
  return out;
}

// ---------------------------------------------------------------------------
// PARAM.PFD cryptography (Ps3Crypto)
// ---------------------------------------------------------------------------

/** AES-CBC with the syscon key and a zero-extended/truncated IV. */
export function portability(iv, data, decrypt) {
  const normalizedIv = new Uint8Array(16);
  const ivBytes = bytesOf(iv, 'iv');
  normalizedIv.set(ivBytes.subarray(0, 16));
  const input = bytesOf(data);
  return decrypt
    ? aesCbcDecrypt(SYSCON_MANAGER_KEY, normalizedIv, input)
    : aesCbcEncrypt(SYSCON_MANAGER_KEY, normalizedIv, input);
}

/**
 * PS3 file cipher: block n is XORed with AES-ECB(counter n) and then
 * encrypted/decrypted with the per-entry key. The key is truncated/zero-padded
 * to 16 bytes, exactly like Ps3Crypto.TransformEntry.
 */
export function transformEntry(key, input, decrypt) {
  const keyBytes = bytesOf(key, 'entry key');
  const aesKey = new Uint8Array(16);
  aesKey.set(keyBytes.subarray(0, 16));
  const data = bytesOf(input);
  const output = new Uint8Array(data.length);

  for (let offset = 0; offset < data.length; offset += 16) {
    const count = Math.min(16, data.length - offset);

    const counter = new Uint8Array(16);
    putU64be(counter, 0, Math.floor(offset / 16));
    const streamBlock = aesEcbEncryptBlock(aesKey, counter);

    const workBlock = new Uint8Array(16);
    workBlock.set(data.subarray(offset, offset + count));

    if (decrypt) {
      const result = aesEcbDecryptBlock(aesKey, workBlock);
      for (let i = 0; i < count; i++) output[offset + i] = result[i] ^ streamBlock[i];
    } else {
      for (let i = 0; i < 16; i++) workBlock[i] ^= streamBlock[i];
      const result = aesEcbEncryptBlock(aesKey, workBlock);
      output.set(result.subarray(0, count), offset);
    }
  }
  return output;
}

/** Decrypt file bytes with an entry key, or with a PFD entry selected by name. */
export function decryptFile(pfdOrKey, data, name) {
  if (!isPfd(pfdOrKey)) return transformEntry(pfdOrKey, data, true);
  // Accept both (pfd, data, name) and (pfd, name, data).
  if (typeof data === 'string') [data, name] = [name, data];
  const entry = pfdOrKey.findEntry(name);
  if (!entry) throw new Error(`Entry '${name}' does not exist in this PARAM.PFD.`);
  return transformEntry(pfdOrKey.getEntryKey(entry), data, true);
}

/** Encrypt file bytes with an entry key, or with a PFD entry selected by name. */
export function encryptFile(pfdOrKey, data, name) {
  if (!isPfd(pfdOrKey)) return transformEntry(pfdOrKey, padToBlock(data), false);
  // Accept both (pfd, data, name) and (pfd, name, data).
  if (typeof data === 'string') [data, name] = [name, data];
  const entry = pfdOrKey.findEntry(name);
  if (!entry) throw new Error(`Entry '${name}' does not exist in this PARAM.PFD.`);
  // ParamPfd.Encrypt records the plain length in the entry.
  entry.fileSize = bytesOf(data).length;
  return transformEntry(pfdOrKey.getEntryKey(entry), padToBlock(data), false);
}

// ---------------------------------------------------------------------------
// PARAM.PFD parsing / validation / rebuild (ParamPfd, ParamPfdEntry)
// ---------------------------------------------------------------------------

/**
 * Parse a PARAM.PFD file.
 * @param {Uint8Array} input raw PARAM.PFD bytes
 * @param {object|Uint8Array|string} [options] option object, or a secure file ID
 *        (byte array / hex string) directly
 */
export function parsePfd(input, options = {}) {
  const data = bytesOf(input, 'PARAM.PFD');
  const opts = (typeof options === 'string' || options instanceof Uint8Array)
    ? { secureFileId: options }
    : (options || {});

  if (data.length < FIXED_HEADER_SIZE) throw new Error('PARAM.PFD is too short to contain a header.');
  if (be64(data, 0) !== PFD_MAGIC) throw new Error('Invalid PARAM.PFD magic.');
  const version = be64(data, 8);
  if (!PFD_VERSIONS.has(version)) throw new Error(`Unsupported PARAM.PFD version ${version}.`);

  const headerKey = cloneBytes(data.subarray(16, 32));
  const header = portability(headerKey, data.subarray(32, 96), true);
  if (header.length < 64) throw new Error('PARAM.PFD header is truncated.');
  let bottomHash = cloneBytes(header.subarray(0, 20));
  let topHash = cloneBytes(header.subarray(20, 40));
  const hashKey = cloneBytes(header.subarray(40, 60));
  const headerPadding = cloneBytes(header.subarray(60, 64));
  const realKey = version === 4
    ? hmacSha1(KEYGEN_KEY, hashKey)
    : cloneBytes(hashKey);

  const capacity = be64(data, 96);
  const reserved = be64(data, 104);
  const used = be64(data, 112);
  if (!Number.isSafeInteger(capacity) || !Number.isSafeInteger(reserved)
      || !Number.isSafeInteger(used) || capacity > 0x10000 || reserved > 0x10000 || used > reserved) {
    throw new Error('Invalid PARAM.PFD table sizes.');
  }

  const requiredLength = FIXED_HEADER_SIZE + 24 + capacity * 8 + reserved * ENTRY_SIZE + capacity * 20;
  if (data.length < requiredLength) throw new Error('PARAM.PFD is truncated.');

  const hashTable = [];
  let pos = FIXED_HEADER_SIZE + 24;
  for (let i = 0; i < capacity; i++, pos += 8) hashTable.push(be64(data, pos));

  const entries = [];
  for (let i = 0; i < used; i++) {
    const additionalIndex = be64(data, pos); pos += 8;
    const fileName = asciiNulString(data, pos, NAME_FIELD_SIZE); pos += NAME_FIELD_SIZE;
    const padding0 = cloneBytes(data.subarray(pos, pos + 7)); pos += 7;
    const key = cloneBytes(data.subarray(pos, pos + 64)); pos += 64;
    const hashes = [];
    for (let h = 0; h < 4; h++, pos += 20) hashes.push(cloneBytes(data.subarray(pos, pos + 20)));
    const padding1 = cloneBytes(data.subarray(pos, pos + 40)); pos += 40;
    const fileSize = be64(data, pos); pos += 8;
    entries.push({ fileName, additionalIndex, padding0, key, hashes, padding1, fileSize });
  }
  pos += (reserved - used) * ENTRY_SIZE;

  const signatureHashes = [];
  for (let i = 0; i < capacity; i++, pos += 20) signatureHashes.push(cloneBytes(data.subarray(pos, pos + 20)));

  const secureFileId = opts.secureFileId == null
    ? cloneBytes(hexToBytes(DEFAULT_SECURE_FILE_ID_HEX))
    : toFixedBytes(opts.secureFileId, 16, 'secureFileId');
  const consoleId = opts.consoleId == null
    ? new Uint8Array(32)
    : toFixedBytes(opts.consoleId, 32, 'consoleId');
  const discHashKey = opts.discHashKey == null
    ? cloneBytes(DEFAULT_DISC_HASH_KEY)
    : toFixedBytes(opts.discHashKey, 16, 'discHashKey');
  const authenticationId = opts.authenticationId == null
    ? cloneBytes(DEFAULT_AUTHENTICATION_ID)
    : toFixedBytes(opts.authenticationId, 8, 'authenticationId');

  function findEntry(name) {
    const key = String(name ?? '').toUpperCase();
    return entries.find((entry) => entry.fileName.toUpperCase() === key) || null;
  }

  function calculateHashTableEntryIndex(name) {
    // C# does hash = (hash << 5) - hash + (byte)character in an unchecked ulong.
    let hash = 0n;
    const mask = 0xffffffffffffffffn;
    const text = String(name ?? '');
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5n) - hash + BigInt(text.charCodeAt(i) & 0xff)) & mask;
    }
    return capacity === 0 ? 0 : Number(hash % BigInt(capacity));
  }

  function getSecureFileHashKey() {
    const key = new Uint8Array(20);
    let source = 0;
    const overrides = { 1: 11, 2: 15, 5: 14, 8: 10 };
    for (let i = 0; i < key.length; i++) {
      key[i] = overrides[i] !== undefined ? overrides[i] : secureFileId[source++];
    }
    return key;
  }

  function getEntryHashKey(entry, index) {
    if (entry.fileName.toLowerCase() === 'param.sfo') {
      if (index === 0) return cloneBytes(SAVEGAME_PARAM_SFO_KEY);
      if (index === 1) return cloneBytes(consoleId);
      if (index === 2) return cloneBytes(discHashKey);
      if (index === 3) return cloneBytes(authenticationId);
      throw new Error(`Entry hash index ${index} is out of range.`);
    }
    const trophy = TROPHY_KEYS[entry.fileName.toLowerCase()];
    return trophy ? cloneBytes(trophy) : getSecureFileHashKey();
  }

  function getEntryKey(entry) {
    return portability(getEntryHashKey(entry, 0), entry.key, true);
  }

  function hashTableBytes() {
    const out = new Uint8Array(24 + hashTable.length * 8);
    putU64be(out, 0, capacity);
    putU64be(out, 8, reserved);
    putU64be(out, 16, entries.length);
    hashTable.forEach((value, i) => putU64be(out, 24 + i * 8, value));
    return out;
  }

  function bottomHashBytes() {
    const out = new Uint8Array(signatureHashes.length * 20);
    signatureHashes.forEach((hash, i) => out.set(hash, i * 20));
    return out;
  }

  const topHashValue = () => hmacSha1(realKey, hashTableBytes());
  const bottomHashValue = () => hmacSha1(realKey, bottomHashBytes());
  const defaultHash = () => hmacSha1(realKey, new Uint8Array(0));

  function entryHashData(entry) {
    const sizeBytes = u64Bytes(entry.fileSize);
    const out = new Uint8Array(HASH_DATA_SIZE);
    let pos = 0;
    const parts = [asciiPadded(entry.fileName, NAME_FIELD_SIZE), entry.key, ...entry.hashes, entry.padding1, sizeBytes];
    for (const part of parts) {
      out.set(bytesOf(part).subarray(0, HASH_DATA_SIZE - pos), pos);
      pos += part.length;
    }
    return out;
  }

  /** HMAC-SHA1 over the hash-data chain referenced by the entry's table slot. */
  function getEntryHash(entryIndex) {
    if (entryIndex < 0 || entryIndex >= entries.length) throw new Error('entryIndex is out of bounds');
    const slot = calculateHashTableEntryIndex(entries[entryIndex].fileName);
    if (slot >= hashTable.length) return null;
    let current = hashTable[slot];
    if (current >= reserved) return null;

    const blocks = [];
    const seen = new Set();
    while (current < reserved) {
      if (current >= entries.length || seen.has(current)) return null;
      seen.add(current);
      blocks.push(entryHashData(entries[current]));
      current = entries[current].additionalIndex;
    }
    return blocks.length ? hmacSha1(realKey, concatBytes(...blocks)) : hmacSha1(realKey, new Uint8Array(0));
  }

  function validate(stored, calculated, fix, update) {
    if (equalBytes(stored, calculated)) return true;
    if (!fix) return false;
    update(calculated);
    return true;
  }

  const validTopHash = (fix) => validate(topHash, topHashValue(), fix, (value) => {
    topHash = cloneBytes(value);
    pfd.topHash = topHash;
  });
  const validBottomHash = (fix) => validate(bottomHash, bottomHashValue(), fix, (value) => {
    bottomHash = cloneBytes(value);
    pfd.bottomHash = bottomHash;
  });

  function validFileCID(fix) {
    const expected = defaultHash();
    const usedSlots = new Set(entries.map((entry) => calculateHashTableEntryIndex(entry.fileName)));
    for (let i = 0; i < signatureHashes.length; i++) {
      if (usedSlots.has(i)) continue;
      if (!equalBytes(expected, signatureHashes[i])) {
        if (!fix) return false;
        signatureHashes[i] = cloneBytes(expected);
      }
    }
    return true;
  }

  function validDHKCID2(fix) {
    for (let i = 0; i < entries.length; i++) {
      const hash = getEntryHash(i);
      if (!hash) return false;
      const slot = calculateHashTableEntryIndex(entries[i].fileName);
      if (slot >= signatureHashes.length) return false;
      if (!equalBytes(hash, signatureHashes[slot])) {
        if (!fix) return false;
        signatureHashes[slot] = cloneBytes(hash);
      }
    }
    return true;
  }

  function validEntryHash(nameOrEntry, data, fix = false) {
    const entry = typeof nameOrEntry === 'string' ? findEntry(nameOrEntry) : nameOrEntry;
    if (!entry) return false;
    const count = entry.fileName.toLowerCase() === 'param.sfo' || !pfd.validateAllHashes ? 1 : 4;
    const bytes = bytesOf(data);
    for (let i = 0; i < count; i++) {
      const hash = hmacSha1(getEntryHashKey(entry, i), bytes);
      if (!equalBytes(hash, entry.hashes[i])) {
        if (!fix) return false;
        entry.hashes[i] = cloneBytes(hash);
      }
    }
    return true;
  }

  /** Validate every PFD hash, optionally repairing them (Fix = true in C#). */
  function validAllParamHashes(files, fix = false) {
    let ok = true;
    if (files) {
      for (const entry of entries) {
        const bytes = getFileBytes(files, entry.fileName);
        if (!bytes) {
          ok = false;
          continue;
        }
        if (!validEntryHash(entry, bytes, fix)) ok = false;
      }
    }
    if (!validDHKCID2(fix)) ok = false;
    if (!validFileCID(fix)) ok = false;
    if (!validTopHash(fix)) ok = false;
    if (!validBottomHash(fix)) ok = false;
    return ok;
  }

  function writeEntry(out, offset, entry) {
    putU64be(out, offset, entry.additionalIndex);
    out.set(asciiPadded(entry.fileName, NAME_FIELD_SIZE), offset + 8);
    out.set(bytesOf(entry.padding0).subarray(0, 7), offset + 73);
    out.set(bytesOf(entry.key).subarray(0, 64), offset + 80);
    for (let i = 0; i < 4; i++) out.set(bytesOf(entry.hashes[i]).subarray(0, 20), offset + 144 + i * 20);
    out.set(bytesOf(entry.padding1).subarray(0, 40), offset + 224);
    putU64be(out, offset + 264, entry.fileSize);
  }

  /** ParamPfd.GetParamPFDCombinedData: rebuild the on-disk PFD (0x8000 bytes). */
  function serialize() {
    const length = FIXED_HEADER_SIZE + 24 + capacity * 8 + reserved * ENTRY_SIZE + capacity * 20;
    const out = new Uint8Array(Math.max(PFD_FILE_SIZE, length));
    putU64be(out, 0, PFD_MAGIC);
    putU64be(out, 8, version);
    out.set(headerKey, 16);
    const signature = concatBytes(bottomHash, topHash, hashKey, headerPadding);
    out.set(portability(headerKey, signature, false), 32);
    putU64be(out, 96, capacity);
    putU64be(out, 104, reserved);
    putU64be(out, 112, entries.length);

    let pos = FIXED_HEADER_SIZE + 24;
    for (const value of hashTable) {
      putU64be(out, pos, value);
      pos += 8;
    }
    for (const entry of entries) {
      writeEntry(out, pos, entry);
      pos += ENTRY_SIZE;
    }
    // Unused entry slots are already zeroed.
    pos += (reserved - entries.length) * ENTRY_SIZE;
    for (const hash of signatureHashes) {
      out.set(hash, pos);
      pos += 20;
    }
    return out;
  }

  const pfd = {
    _kind: 'ps3-pfd',
    raw: cloneBytes(data),
    version, capacity, reserved, used: entries.length,
    headerKey, bottomHash, topHash, hashKey, headerPadding, realKey,
    hashTable, entries, signatureHashes,
    secureFileId, consoleId, discHashKey, authenticationId,
    validateAllHashes: false,
    findEntry,
    calculateHashTableEntryIndex,
    getEntryHashKey,
    getEntryKey,
    hashTableBytes,
    bottomHashBytes,
    entryHashData,
    getEntryHash,
    validTopHash,
    validBottomHash,
    validFileCID,
    validDHKCID2,
    validEntryHash,
    validAllParamHashes,
    serialize,
    getParamPFDCombinedData: serialize,
  };
  return pfd;
}

/**
 * Detailed PFD verification report. If `files` is omitted only the structural
 * hashes (table, signature chain, unused slots) are checked.
 */
export function verifyPfdDetailed(pfd, files) {
  if (!isPfd(pfd)) throw new TypeError('verifyPfd: expected a parsed PFD');
  const map = fileLookup(files);
  const entryHashes = {};
  let entriesValid = true;
  if (map.size) {
    for (const entry of pfd.entries) {
      const bytes = map.get(entry.fileName.toUpperCase());
      const ok = bytes ? pfd.validEntryHash(entry, bytes, false) : false;
      entryHashes[entry.fileName] = ok;
      if (!ok) entriesValid = false;
    }
  }
  const report = {
    valid: true,
    entries: entriesValid,
    entryHashes,
    dhkCid2: pfd.validDHKCID2(false),
    fileCid: pfd.validFileCID(false),
    topHash: pfd.validTopHash(false),
    bottomHash: pfd.validBottomHash(false),
  };
  report.valid = report.entries && report.dhkCid2 && report.fileCid && report.topHash && report.bottomHash;
  return report;
}

/** True when all PFD hashes validate against the supplied folder files. */
export function verifyPfd(pfd, files) {
  return verifyPfdDetailed(pfd, files).valid;
}

/**
 * ParamPfd.RebuildParamPFD: repair all hashes against `files` and return the
 * rebuilt 0x8000-byte PFD. The supplied pfd object is mutated (as in C#).
 */
export function rebuildPfd(pfd, files) {
  if (!isPfd(pfd)) throw new TypeError('rebuildPfd: expected a parsed PFD');
  pfd.validAllParamHashes(fileLookup(files), true);
  return pfd.serialize();
}

// ---------------------------------------------------------------------------
// Browser adapter (Ps3SaveManager)
// ---------------------------------------------------------------------------

export const adapter = {
  id: 'ps3',
  label: 'Dark Souls (PS3 save folder)',
  game: 'ptde',
  endian: 'big',
  idLittle: false,

  async open(input) {
    if (!input || !Array.isArray(input.files)) throw new TypeError('PS3 adapter: input.files must be an array');
    // Folder uploads carry paths ("<savefolder>/PARAM.SFO" via
    // webkitRelativePath); the PFD/SFO lookups use bare filenames.
    const files = input.files.map((file) => ({
      name: String(file.name).split(/[\\/]/).pop(),
      bytes: cloneBytes(file.bytes),
    }));
    const byName = fileLookup(files);
    const sfoBytes = byName.get('PARAM.SFO');
    const pfdBytes = byName.get('PARAM.PFD');
    // Console saves carry PARAM.PFD + encrypted entries; emulator (RPCS3)
    // saves are raw decrypted folders, often with PARAM.SFO but no PFD.
    if (!sfoBytes && !pfdBytes) {
      throw new Error('PS3 save folder must contain PARAM.SFO and PARAM.PFD (console), or raw USER*.DAT files (emulator).');
    }

    const sfo = sfoBytes ? parseSfo(sfoBytes) : null;
    const titleId = String(sfo?.titleId || sfo?.directoryName || '').slice(0, 9).toUpperCase();
    if (sfo && !VALID_TITLE_IDS.has(titleId)) {
      throw new Error(`Unsupported PS3 save title ID: ${titleId || '(unknown)'}`);
    }

    const pfd = pfdBytes ? parsePfd(pfdBytes, {
      secureFileId: input.secureFileId,
      consoleId: input.consoleId,
      discHashKey: input.discHashKey,
      authenticationId: input.authenticationId,
    }) : null;

    const slotFiles = files
      .filter((file) => file.name.toUpperCase().endsWith('USER.DAT'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    const slots = [];
    let anyEncrypted = false;
    for (const file of slotFiles) {
      const entry = pfd ? pfd.findEntry(file.name) : null;
      let encrypted = false;
      if (entry && entry.fileSize <= file.bytes.length) {
        try {
          encrypted = pfd.validEntryHash(entry, file.bytes, false);
        } catch {
          encrypted = false;
        }
      }

      let body;
      if (encrypted) {
        const plain = transformEntry(pfd.getEntryKey(entry), padToBlock(file.bytes), true);
        body = plain.slice(0, Math.min(entry.fileSize, plain.length));
        anyEncrypted = true;
      } else {
        // RPCS3/emulator saves are often already decrypted.
        body = cloneBytes(file.bytes);
      }

      const character = new Character({
        body, profile: getProfile('ptde'), endian: 'big', idLittle: false,
        slotIndex: slots.length, slotName: file.name,
      });
      const slot = {
        index: slots.length,
        name: file.name,
        empty: body.length === 0 || !character.valid,
        body,
        character,
        raw: cloneBytes(file.bytes),
      };
      // Non-character files in the folder (save-index/system data, e.g.
      // 0AUSER.DAT: character names up front, "SAVE DATA" marker, no valid
      // character) are tagged so slot operations can never overwrite them.
      if (!character.valid && containsUtf16be(body, 'SAVE DATA')) slot.indexFile = true;
      Object.defineProperty(slot, '_encrypted', { value: encrypted, writable: true, enumerable: false });
      Object.defineProperty(slot, '_entry', { value: entry, writable: true, enumerable: false });
      slots.push(slot);
    }

    // Second pass: invalid slots whose bodies embed other characters'
    // names are index/system files (rotated copies, e.g. 10AUSER.DAT
    // without the SAVE DATA marker) — tag them protected too.
    const nameOf = (s) => { try { return s.character.valid ? s.character.read().name : ''; } catch { return ''; } };
    const charNames = slots.filter((s) => s.character.valid).map(nameOf).filter((n) => n && n.length >= 2);
    for (const s of slots) {
      if (!s.character.valid && !s.indexFile && charNames.some((n) => containsUtf16be(s.body, n))) {
        s.indexFile = true;
      }
    }
    // Filename structure: [<generation><2-digit hex slot>]USER.DAT
    // (bare USER.DAT = gen 0 slot 0; 1USER.DAT = gen 1 slot 0; 01USER.DAT =
    // gen 0 slot 1; 201USER.DAT = gen 2 slot 1; slot 0x0A is the index file
    // itself, also rotated). Highest generation per slot is current; older
    // generations are backups (labelled in the UI, still editable).
    const parseSlotFile = (name) => {
      const m = String(name).toUpperCase().match(/^(.*)USER\.DAT$/);
      if (!m) return null;
      const p = m[1];
      if (p === '') return { gen: 0, slot: 0 };
      if (p.length === 1) return { gen: parseInt(p, 10) || 0, slot: 0 };
      if (p.length === 2) return { gen: 0, slot: parseInt(p, 16) };
      return { gen: parseInt(p.slice(0, -2), 10) || 0, slot: parseInt(p.slice(-2), 16) };
    };
    const bySlot = new Map();
    for (const s of slots) {
      const parsed = parseSlotFile(s.name);
      if (!parsed || !Number.isFinite(parsed.slot)) continue;
      s.slotIndexFromFile = parsed.slot;
      if (parsed.slot === 10 && !s.character.valid) s.indexFile = true;
      if (!bySlot.has(parsed.slot)) bySlot.set(parsed.slot, []);
      bySlot.get(parsed.slot).push({ s, gen: parsed.gen });
    }
    for (const group of bySlot.values()) {
      if (group.length < 2) continue;
      let primary = group[0];
      for (const g of group) if (g.gen > primary.gen) primary = g;
      for (const g of group) if (g !== primary && g.s.character.valid) g.s.backup = true;
    }

    let scrubbedSfo = null;
    const container = {
      adapter,
      name: sfo?.directoryName || sfo?.title || titleId || 'PS3 save (raw)',
      slots,
      // Prefer a primary (highest-generation, non-backup) valid character:
      // generation backups sort before their primary (e.g. 1USER.DAT gen1
      // before 2USER.DAT gen2), so plain findIndex would load the backup.
      currentSlot: Math.max(0, (() => {
        const primaryIdx = slots.findIndex((s) => s.character.valid && !s.backup && !s.indexFile);
        return primaryIdx >= 0 ? primaryIdx : slots.findIndex((s) => s.character.valid);
      })()),
      encryptFiles: anyEncrypted,
      titleId,
      sfo,
      pfd,

      platformInfo() {
        const s = scrubbedSfo ? parseSfo(scrubbedSfo) : sfo;
        return {
          title: 'PARAM.SFO identity',
          scrubLabel: 'Zero account ID',
          fields: [
            { label: 'Account ID', value: s?.accountId || '(none)' },
            { label: 'Title ID', value: s?.titleId || '(none)' },
            { label: 'Directory', value: s?.directoryName || '(none)' },
            { label: 'Title', value: s?.title || '(none)' },
          ],
        };
      },
      scrubPlatform() {
        const sfoFile = files.find((f) => f.name.toUpperCase() === 'PARAM.SFO');
        if (sfoFile) scrubbedSfo = scrubSfoAccountId(sfoFile.bytes);
      },

      async serialize() {
        if (!slots.some((s) => s.dirty) && !scrubbedSfo) {
          return files.map((file) => ({ name: file.name, bytes: new Uint8Array(file.bytes).slice() }));
        }
        if (!pfd) {
          // Raw emulator folder: write slot bodies back unencrypted.
          const rawOut = files.map((file) => ({ name: file.name, bytes: new Uint8Array(file.bytes) }));
          for (const slot of slots) {
            const plain = cloneBytes(slot.body);
            fixConsoleSlotHash(plain);
            const idx = rawOut.findIndex((file) => file.name === slot.name);
            if (idx >= 0) rawOut[idx].bytes = plain;
            else rawOut.push({ name: slot.name, bytes: plain });
          }
          if (scrubbedSfo) {
            const sfoIdx = rawOut.findIndex((file) => file.name.toUpperCase() === 'PARAM.SFO');
            if (sfoIdx >= 0) rawOut[sfoIdx].bytes = scrubbedSfo;
          }
          return rawOut;
        }
        const out = files.map((file) => ({ name: file.name, bytes: file.bytes }));
        const outputBytes = fileLookup(out);

        // Write edited slot bodies back, re-encrypting when the input was encrypted.
        for (const slot of slots) {
          let entry = slot._entry;
          if (!entry) {
            entry = pfd.findEntry(slot.name);
            slot._entry = entry;
          }
          const plain = cloneBytes(slot.body);
          // PS3 stores the same raw PtDE slot: MD5 in the final 16 bytes.
          // Patch it before encryption and before PFD hashes are rebuilt.
          fixConsoleSlotHash(plain);
          if (entry) entry.fileSize = plain.length;

          const bytes = container.encryptFiles && entry && plain.length
            ? transformEntry(pfd.getEntryKey(entry), padToBlock(plain), false)
            : plain;

          const idx = out.findIndex((file) => file.name === slot.name);
          if (idx >= 0) out[idx].bytes = bytes;
          else out.push({ name: slot.name, bytes });
          outputBytes.set(slot.name.toUpperCase(), bytes);
        }

        if (scrubbedSfo) {
          const sfoIdx = out.findIndex((file) => file.name.toUpperCase() === 'PARAM.SFO');
          if (sfoIdx >= 0) out[sfoIdx].bytes = scrubbedSfo;
          outputBytes.set('PARAM.SFO', scrubbedSfo);
        }

        // Repair entry hashes, hash table signatures, top and bottom hashes.
        outputBytes.set('PARAM.PFD', pfd.raw);
        const rebuilt = rebuildPfd(pfd, outputBytes);
        const pfdIdx = out.findIndex((file) => file.name.toUpperCase() === 'PARAM.PFD');
        if (pfdIdx >= 0) out[pfdIdx].bytes = rebuilt;
        else out.unshift({ name: 'PARAM.PFD', bytes: rebuilt });
        return out;
      },
      markDirty(index) { if (slots[index]) slots[index].dirty = true; },
    };
    return container;
  },
};

export default adapter;
