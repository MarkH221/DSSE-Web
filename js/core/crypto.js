/*
 * crypto.js - dependency-free legacy hashing and AES-128 primitives.
 *
 * WebCrypto is deliberately NOT used: it cannot do raw CBC without PKCS#7
 * padding (DSR/DS2 use a custom padding) and it is unavailable in some
 * file:// contexts. All algorithms are implemented here so DSSE-Web works
 * offline by double-clicking index.html.
 *
 * Exports:
 *   md5(bytes), sha1(bytes), hmacSha1(key, bytes), crc32(bytes)
 *   aesEcbEncryptBlock(key16, block16), aesEcbDecryptBlock(key16, block16)
 *   aesCbcEncrypt(key16, iv16, data), aesCbcDecrypt(key16, iv16, data)
 *   plus re-exports of common byte helpers.
 */

import {
  asBytes, u32, writeU32, hexToBytes, bytesToHex, concatBytes,
  findBytes, slice, clone, alignedSize,
} from './bytes.js';

export * from './bytes.js';

/* ------------------------------------------------------------------ MD5 */

const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

function rol32(x, n) {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

export function md5(input) {
  const msg = asBytes(input);
  const bitLen = msg.length * 8;
  const padded = new Uint8Array((((msg.length + 8) >> 6) + 1) << 6);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, bitLen >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor(bitLen / 0x100000000), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const m = new Uint32Array(16);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) m[i] = dv.getUint32(off + i * 4, true);
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) { f = (b & c) | (~b & d); g = i; }
      else if (i < 32) { f = (d & b) | (~d & c); g = (5 * i + 1) & 15; }
      else if (i < 48) { f = b ^ c ^ d; g = (3 * i + 5) & 15; }
      else { f = c ^ (b | ~d); g = (7 * i) & 15; }
      f = (f + a + MD5_K[i] + m[g]) >>> 0;
      a = d; d = c; c = b;
      b = (b + rol32(f, MD5_S[i])) >>> 0;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true); odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true); odv.setUint32(12, d0, true);
  return out;
}

/* ----------------------------------------------------------------- SHA1 */

export function sha1(input) {
  const msg = asBytes(input);
  const bitLen = msg.length * 8;
  const padded = new Uint8Array((((msg.length + 8) >> 6) + 1) << 6);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);

  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 80; i++) w[i] = rol32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f, k;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = (rol32(a, 5) + f + e + k + w[i]) >>> 0;
      e = d; d = c; c = rol32(b, 30); b = a; a = temp;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false); odv.setUint32(4, h1, false); odv.setUint32(8, h2, false);
  odv.setUint32(12, h3, false); odv.setUint32(16, h4, false);
  return out;
}

export function hmacSha1(key, input) {
  let k = asBytes(key);
  if (k.length > 64) k = sha1(k);
  const block = new Uint8Array(64);
  block.set(k);
  const inner = new Uint8Array(64 + asBytes(input).length);
  const outer = new Uint8Array(64 + 20);
  for (let i = 0; i < 64; i++) {
    inner[i] = block[i] ^ 0x36;
    outer[i] = block[i] ^ 0x5c;
  }
  inner.set(asBytes(input), 64);
  const ih = sha1(inner);
  outer.set(ih, 64);
  return sha1(outer);
}

/* ---------------------------------------------------------------- CRC32 */

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(bytes) {
  let c = 0xffffffff;
  const b = asBytes(bytes);
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ------------------------------------------------------------- AES-128 */

const SBOX_HEX =
  '637c777bf26b6fc53001672bfed7ab76' +
  'ca82c97dfa5947f0add4a2af9ca472c0' +
  'b7fd9326363ff7cc34a5e5f171d83115' +
  '04c723c31896059a071280e2eb27b275' +
  '09832c1a1b6e5aa0523bd6b329e32f84' +
  '53d100ed20fcb15b6acbbe394a4c58cf' +
  'd0efaafb434d338545f9027f503c9fa8' +
  '51a3408f929d38f5bcb6da2110fff3d2' +
  'cd0c13ec5f974417c4a77e3d645d1973' +
  '60814fdc222a908846eeb814de5e0bdb' +
  'e0323a0a4906245cc2d3ac629195e479' +
  'e7c8376d8dd54ea96c56f4ea657aae08' +
  'ba78252e1ca6b4c6e8dd741f4bbd8b8a' +
  '703eb5664803f60e613557b986c11d9e' +
  'e1f8981169d98e949b1e87e9ce5528df' +
  '8ca1890dbfe6426841992d0fb054bb16';

const SBOX = hexToBytes(SBOX_HEX);
const INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;

function gfMul(a, b) {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p;
}

const MUL = new Uint8Array(16);
for (let i = 0; i < 16; i++) MUL[i] = gfMul(1, i);

function expandKey(key) {
  const k = asBytes(key);
  if (k.length !== 16) throw new Error('AES-128 key must be 16 bytes');
  const words = [];
  for (let i = 0; i < 4; i++) words.push([k[i * 4], k[i * 4 + 1], k[i * 4 + 2], k[i * 4 + 3]]);
  let rcon = 1;
  for (let i = 4; i < 44; i++) {
    const t = words[i - 1].slice();
    if (i % 4 === 0) {
      t.push(t.shift());
      for (let j = 0; j < 4; j++) t[j] = SBOX[t[j]];
      t[0] ^= rcon;
      rcon = ((rcon << 1) ^ ((rcon & 0x80) ? 0x1b : 0)) & 0xff;
    }
    words.push(words[i - 4].map((b, j) => b ^ t[j]));
  }
  const rks = [];
  for (let r = 0; r <= 10; r++) {
    const rk = new Uint8Array(16);
    for (let c = 0; c < 4; c++) rk.set(words[r * 4 + c], c * 4);
    rks.push(rk);
  }
  return rks;
}

function addRoundKey(state, rk) {
  for (let i = 0; i < 16; i++) state[i] ^= rk[i];
}

function subBytes(state, table) {
  for (let i = 0; i < 16; i++) state[i] = table[state[i]];
}

function shiftRows(state, inverse = false) {
  const old = state.slice();
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      const srcCol = inverse ? (c - r + 4) % 4 : (c + r) % 4;
      state[c * 4 + r] = old[srcCol * 4 + r];
    }
  }
}

function mixColumns(state) {
  for (let c = 0; c < 4; c++) {
    const o = c * 4;
    const a0 = state[o], a1 = state[o + 1], a2 = state[o + 2], a3 = state[o + 3];
    const x = a0 ^ a1 ^ a2 ^ a3;
    state[o] = a0 ^ x ^ gfMul(a0 ^ a1, 2);
    state[o + 1] = a1 ^ x ^ gfMul(a1 ^ a2, 2);
    state[o + 2] = a2 ^ x ^ gfMul(a2 ^ a3, 2);
    state[o + 3] = a3 ^ x ^ gfMul(a3 ^ a0, 2);
  }
}

function invMixColumns(state) {
  for (let c = 0; c < 4; c++) {
    const o = c * 4;
    const a0 = state[o], a1 = state[o + 1], a2 = state[o + 2], a3 = state[o + 3];
    state[o] = gfMul(a0, 14) ^ gfMul(a1, 11) ^ gfMul(a2, 13) ^ gfMul(a3, 9);
    state[o + 1] = gfMul(a0, 9) ^ gfMul(a1, 14) ^ gfMul(a2, 11) ^ gfMul(a3, 13);
    state[o + 2] = gfMul(a0, 13) ^ gfMul(a1, 9) ^ gfMul(a2, 14) ^ gfMul(a3, 11);
    state[o + 3] = gfMul(a0, 11) ^ gfMul(a1, 13) ^ gfMul(a2, 9) ^ gfMul(a3, 14);
  }
}

export function aesEcbEncryptBlock(key, block) {
  const rks = expandKey(key);
  const state = asBytes(block).slice(0, 16);
  if (state.length !== 16) throw new Error('AES block must be 16 bytes');
  addRoundKey(state, rks[0]);
  for (let r = 1; r <= 9; r++) {
    subBytes(state, SBOX);
    shiftRows(state);
    mixColumns(state);
    addRoundKey(state, rks[r]);
  }
  subBytes(state, SBOX);
  shiftRows(state);
  addRoundKey(state, rks[10]);
  return state;
}

export function aesEcbDecryptBlock(key, block) {
  const rks = expandKey(key);
  const state = asBytes(block).slice(0, 16);
  if (state.length !== 16) throw new Error('AES block must be 16 bytes');
  addRoundKey(state, rks[10]);
  for (let r = 9; r >= 1; r--) {
    shiftRows(state, true);
    subBytes(state, INV_SBOX);
    addRoundKey(state, rks[r]);
    invMixColumns(state);
  }
  shiftRows(state, true);
  subBytes(state, INV_SBOX);
  addRoundKey(state, rks[0]);
  return state;
}

export function aesCbcEncrypt(key, iv, data) {
  const k = asBytes(key);
  let prev = asBytes(iv).slice(0, 16);
  const input = asBytes(data);
  if (input.length % 16) throw new Error('AES-CBC requires block-aligned input');
  const out = new Uint8Array(input.length);
  for (let o = 0; o < input.length; o += 16) {
    const block = new Uint8Array(16);
    for (let i = 0; i < 16; i++) block[i] = input[o + i] ^ prev[i];
    prev = aesEcbEncryptBlock(k, block);
    out.set(prev, o);
  }
  return out;
}

export function aesCbcDecrypt(key, iv, data) {
  const k = asBytes(key);
  let prev = asBytes(iv).slice(0, 16);
  const input = asBytes(data);
  if (input.length % 16) throw new Error('AES-CBC requires block-aligned input');
  const out = new Uint8Array(input.length);
  for (let o = 0; o < input.length; o += 16) {
    const block = input.subarray(o, o + 16);
    const dec = aesEcbDecryptBlock(k, block);
    for (let i = 0; i < 16; i++) out[o + i] = dec[i] ^ prev[i];
    prev = block;
  }
  return out;
}

/* ---------------------------------------------------------- self-tests */

export function cryptoSelfTests() {
  const results = [];
  const check = (name, got, want) => {
    const g = typeof got === 'string' ? got : bytesToHex(got);
    results.push({ name, ok: g.toLowerCase() === want.toLowerCase(), got: g, want });
  };
  check('md5(abc)', md5(new TextEncoder().encode('abc')), '900150983cd24fb0d6963f7d28e17f72');
  check('sha1(abc)', sha1(new TextEncoder().encode('abc')), 'a9993e364706816aba3e25717850c26c9cd0d89d');
  check('hmac-sha1(key,abc)', hmacSha1(new TextEncoder().encode('key'), new TextEncoder().encode('abc')), '4fd0b215276ef12f2b3e4c8ecac2811498b656fc');
  check('crc32(123456789)', crc32(new TextEncoder().encode('123456789')).toString(16).padStart(8, '0'), 'cbf43926');
  const key = hexToBytes('000102030405060708090a0b0c0d0e0f');
  const pt = hexToBytes('00112233445566778899aabbccddeeff');
  check('aes-128 ecb encrypt', aesEcbEncryptBlock(key, pt), '69c4e0d86a7b0430d8cdb78070b4c55a');
  check('aes-128 ecb decrypt', aesEcbDecryptBlock(key, hexToBytes('69c4e0d86a7b0430d8cdb78070b4c55a')), '00112233445566778899aabbccddeeff');
  const iv = new Uint8Array(16);
  check('aes-128 cbc roundtrip', aesCbcDecrypt(key, iv, aesCbcEncrypt(key, iv, pt)), '00112233445566778899aabbccddeeff');
  return results;
}
