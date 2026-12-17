/*
 * bytes.js - endian-explicit binary primitives.
 * Every multi-byte access takes an explicit littleEndian flag. No BitConverter,
 * no host-order assumptions. Works on Uint8Array / ArrayBuffer / DataView.
 */

export function asBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value && value.buffer instanceof ArrayBuffer && value.byteLength !== undefined) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new TypeError('asBytes: unsupported value');
}

export function view(value) {
  const b = asBytes(value);
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

export function u8(bytes, off) {
  return asBytes(bytes)[off] >>> 0;
}

export function i8(bytes, off) {
  const v = asBytes(bytes)[off];
  return v > 0x7f ? v - 0x100 : v;
}

export function u16(bytes, off, littleEndian = true) {
  return view(bytes).getUint16(off, littleEndian);
}

export function i16(bytes, off, littleEndian = true) {
  return view(bytes).getInt16(off, littleEndian);
}

export function u32(bytes, off, littleEndian = true) {
  return view(bytes).getUint32(off, littleEndian);
}

export function i32(bytes, off, littleEndian = true) {
  return view(bytes).getInt32(off, littleEndian);
}

// Returns a JS number. Save offsets/sizes are far below Number.MAX_SAFE_INTEGER.
export function u64(bytes, off, littleEndian = true) {
  const v = view(bytes);
  const a = v.getUint32(off, littleEndian);
  const b = v.getUint32(off + 4, littleEndian);
  return littleEndian ? a + b * 0x100000000 : b + a * 0x100000000;
}

export function writeU8(bytes, off, value) {
  asBytes(bytes)[off] = value & 0xff;
}

export function writeI8(bytes, off, value) {
  asBytes(bytes)[off] = value & 0xff;
}

export function writeU16(bytes, off, value, littleEndian = true) {
  view(bytes).setUint16(off, value & 0xffff, littleEndian);
}

export function writeI16(bytes, off, value, littleEndian = true) {
  view(bytes).setInt16(off, value, littleEndian);
}

export function writeU32(bytes, off, value, littleEndian = true) {
  view(bytes).setUint32(off, value >>> 0, littleEndian);
}

export function writeI32(bytes, off, value, littleEndian = true) {
  view(bytes).setInt32(off, value, littleEndian);
}

export function writeU64(bytes, off, value, littleEndian = true) {
  const hi = Math.floor(value / 0x100000000) >>> 0;
  const lo = value >>> 0;
  const v = view(bytes);
  if (littleEndian) {
    v.setUint32(off, lo, true);
    v.setUint32(off + 4, hi, true);
  } else {
    v.setUint32(off, hi, false);
    v.setUint32(off + 4, lo, false);
  }
}

export function f32(bytes, off, littleEndian = true) {
  return view(bytes).getFloat32(off, littleEndian);
}

export function writeF32(bytes, off, value, littleEndian = true) {
  view(bytes).setFloat32(off, value, littleEndian);
}

export function slice(bytes, start, end) {
  return asBytes(bytes).slice(start, end);
}

export function sub(bytes, start, length) {
  const b = asBytes(bytes);
  return b.subarray(start, start + length);
}

export function clone(bytes) {
  return new Uint8Array(asBytes(bytes));
}

export function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) if (p != null) total += asBytes(p).length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    if (p == null) continue;
    const b = asBytes(p);
    out.set(b, pos);
    pos += b.length;
  }
  return out;
}

export function fillBytes(length, value = 0) {
  return new Uint8Array(length).fill(value);
}

export function hexToBytes(hex) {
  const clean = String(hex).replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2) throw new Error('hexToBytes: odd length');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes, upper = false) {
  const b = asBytes(bytes);
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return upper ? s.toUpperCase() : s;
}

export function asciiToString(bytes, off = 0, length) {
  const b = asBytes(bytes);
  const end = length == null ? b.length : Math.min(b.length, off + length);
  let s = '';
  for (let i = off; i < end; i++) {
    if (b[i] === 0) break;
    s += String.fromCharCode(b[i]);
  }
  return s;
}

export function stringToAscii(text, length) {
  const out = new Uint8Array(length == null ? text.length : length);
  for (let i = 0; i < out.length && i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function utf16leToString(bytes, off = 0, maxChars = Infinity) {
  const v = view(bytes);
  let s = '';
  let n = 0;
  for (let p = off; p + 1 < v.byteLength && n < maxChars; p += 2, n++) {
    const c = v.getUint16(p, true);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

export function utf16beToString(bytes, off = 0, maxChars = Infinity) {
  const v = view(bytes);
  let s = '';
  let n = 0;
  for (let p = off; p + 1 < v.byteLength && n < maxChars; p += 2, n++) {
    const c = v.getUint16(p, false);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

export function stringToUtf16le(text, byteLength) {
  const len = byteLength == null ? text.length * 2 : byteLength;
  const out = new Uint8Array(len);
  const v = new DataView(out.buffer);
  for (let i = 0; i < Math.min(text.length, Math.floor(len / 2)); i++) {
    v.setUint16(i * 2, text.charCodeAt(i) & 0xffff, true);
  }
  return out;
}

export function stringToUtf16be(text, byteLength) {
  const len = byteLength == null ? text.length * 2 : byteLength;
  const out = new Uint8Array(len);
  const v = new DataView(out.buffer);
  for (let i = 0; i < Math.min(text.length, Math.floor(len / 2)); i++) {
    v.setUint16(i * 2, text.charCodeAt(i) & 0xffff, false);
  }
  return out;
}

export function findBytes(haystack, needle, start = 0) {
  const h = asBytes(haystack);
  const n = asBytes(needle);
  if (n.length === 0) return start;
  outer: for (let i = start; i <= h.length - n.length; i++) {
    for (let j = 0; j < n.length; j++) if (h[i + j] !== n[j]) continue outer;
    return i;
  }
  return -1;
}

export function lastIndexOfByte(bytes, value, start) {
  const b = asBytes(bytes);
  for (let i = Math.min(start == null ? b.length - 1 : start, b.length - 1); i >= 0; i--) {
    if (b[i] === value) return i;
  }
  return -1;
}

export function alignedSize(size, alignment = 16) {
  return (size + alignment - 1) & ~(alignment - 1);
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
