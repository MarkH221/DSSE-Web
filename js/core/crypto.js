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

// Precomputed GF multiplication tables for MixColumns constants.
function mulTable(c) {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[i] = gfMul(i, c);
  return t;
}
const MUL2 = mulTable(2), MUL3 = mulTable(3), MUL9 = mulTable(9);
const MUL11 = mulTable(11), MUL13 = mulTable(13), MUL14 = mulTable(14);

// T-table AES-128 core (encrypt/decrypt share the word-based rounds).
function rotr32(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

const TE0 = new Uint32Array(256), TE1 = new Uint32Array(256);
const TE2 = new Uint32Array(256), TE3 = new Uint32Array(256);
const TD0 = new Uint32Array(256), TD1 = new Uint32Array(256);
const TD2 = new Uint32Array(256), TD3 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  const s = SBOX[i];
  TE0[i] = ((MUL2[s] << 24) | (s << 16) | (s << 8) | MUL3[s]) >>> 0;
  TE1[i] = rotr32(TE0[i], 8);
  TE2[i] = rotr32(TE0[i], 16);
  TE3[i] = rotr32(TE0[i], 24);
  const si = INV_SBOX[i];
  TD0[i] = ((MUL14[si] << 24) | (MUL9[si] << 16) | (MUL13[si] << 8) | MUL11[si]) >>> 0;
  TD1[i] = rotr32(TD0[i], 8);
  TD2[i] = rotr32(TD0[i], 16);
  TD3[i] = rotr32(TD0[i], 24);
}

function expandKeyWords(key) {
  const k = asBytes(key);
  if (k.length !== 16) throw new Error('AES-128 key must be 16 bytes');
  const w = new Uint32Array(44);
  for (let i = 0; i < 4; i++) {
    w[i] = ((k[i * 4] << 24) | (k[i * 4 + 1] << 16) | (k[i * 4 + 2] << 8) | k[i * 4 + 3]) >>> 0;
  }
  let rcon = 1;
  for (let i = 4; i < 44; i++) {
    let t = w[i - 1];
    if (i % 4 === 0) {
      t = ((SBOX[(t >>> 16) & 0xff] << 24) | (SBOX[(t >>> 8) & 0xff] << 16) |
           (SBOX[t & 0xff] << 8) | SBOX[(t >>> 24) & 0xff]) >>> 0;
      t = (t ^ (rcon << 24)) >>> 0;
      rcon = ((rcon << 1) ^ ((rcon & 0x80) ? 0x1b : 0)) & 0xff;
    }
    w[i] = (w[i - 4] ^ t) >>> 0;
  }
  return w;
}

function invMix32(x) {
  const a0 = x >>> 24, a1 = (x >>> 16) & 0xff, a2 = (x >>> 8) & 0xff, a3 = x & 0xff;
  return ((MUL14[a0] ^ MUL11[a1] ^ MUL13[a2] ^ MUL9[a3]) << 24 |
          (MUL9[a0] ^ MUL14[a1] ^ MUL11[a2] ^ MUL13[a3]) << 16 |
          (MUL13[a0] ^ MUL9[a1] ^ MUL14[a2] ^ MUL11[a3]) << 8 |
          (MUL11[a0] ^ MUL13[a1] ^ MUL9[a2] ^ MUL14[a3])) >>> 0;
}

function makeDecryptWords(w) {
  const dk = new Uint32Array(44);
  for (let j = 0; j < 4; j++) {
    dk[j] = w[40 + j];
    dk[40 + j] = w[j];
  }
  for (let i = 4; i < 40; i++) dk[i] = invMix32(w[i]);
  return dk;
}

function loadBlockWords(block) {
  if (block.length < 16) throw new Error('AES block must be 16 bytes');
  return [
    ((block[0] << 24) | (block[1] << 16) | (block[2] << 8) | block[3]) >>> 0,
    ((block[4] << 24) | (block[5] << 16) | (block[6] << 8) | block[7]) >>> 0,
    ((block[8] << 24) | (block[9] << 16) | (block[10] << 8) | block[11]) >>> 0,
    ((block[12] << 24) | (block[13] << 16) | (block[14] << 8) | block[15]) >>> 0,
  ];
}

function storeBlockWords(s0, s1, s2, s3) {
  return new Uint8Array([
    s0 >>> 24, (s0 >>> 16) & 0xff, (s0 >>> 8) & 0xff, s0 & 0xff,
    s1 >>> 24, (s1 >>> 16) & 0xff, (s1 >>> 8) & 0xff, s1 & 0xff,
    s2 >>> 24, (s2 >>> 16) & 0xff, (s2 >>> 8) & 0xff, s2 & 0xff,
    s3 >>> 24, (s3 >>> 16) & 0xff, (s3 >>> 8) & 0xff, s3 & 0xff,
  ]);
}

function encryptBlockWords(w, block) {
  let [s0, s1, s2, s3] = loadBlockWords(block);
  s0 ^= w[0]; s1 ^= w[1]; s2 ^= w[2]; s3 ^= w[3];
  for (let r = 1; r <= 9; r++) {
    const t0 = TE0[s0 >>> 24] ^ TE1[(s1 >>> 16) & 0xff] ^ TE2[(s2 >>> 8) & 0xff] ^ TE3[s3 & 0xff] ^ w[4 * r];
    const t1 = TE0[s1 >>> 24] ^ TE1[(s2 >>> 16) & 0xff] ^ TE2[(s3 >>> 8) & 0xff] ^ TE3[s0 & 0xff] ^ w[4 * r + 1];
    const t2 = TE0[s2 >>> 24] ^ TE1[(s3 >>> 16) & 0xff] ^ TE2[(s0 >>> 8) & 0xff] ^ TE3[s1 & 0xff] ^ w[4 * r + 2];
    const t3 = TE0[s3 >>> 24] ^ TE1[(s0 >>> 16) & 0xff] ^ TE2[(s1 >>> 8) & 0xff] ^ TE3[s2 & 0xff] ^ w[4 * r + 3];
    s0 = t0 >>> 0; s1 = t1 >>> 0; s2 = t2 >>> 0; s3 = t3 >>> 0;
  }
  const o0 = ((SBOX[s0 >>> 24] << 24) | (SBOX[(s1 >>> 16) & 0xff] << 16) | (SBOX[(s2 >>> 8) & 0xff] << 8) | SBOX[s3 & 0xff]) ^ w[40];
  const o1 = ((SBOX[s1 >>> 24] << 24) | (SBOX[(s2 >>> 16) & 0xff] << 16) | (SBOX[(s3 >>> 8) & 0xff] << 8) | SBOX[s0 & 0xff]) ^ w[41];
  const o2 = ((SBOX[s2 >>> 24] << 24) | (SBOX[(s3 >>> 16) & 0xff] << 16) | (SBOX[(s0 >>> 8) & 0xff] << 8) | SBOX[s1 & 0xff]) ^ w[42];
  const o3 = ((SBOX[s3 >>> 24] << 24) | (SBOX[(s0 >>> 16) & 0xff] << 16) | (SBOX[(s1 >>> 8) & 0xff] << 8) | SBOX[s2 & 0xff]) ^ w[43];
  return storeBlockWords(o0 >>> 0, o1 >>> 0, o2 >>> 0, o3 >>> 0);
}

function decryptBlockWords(dk, block) {
  let [s0, s1, s2, s3] = loadBlockWords(block);
  s0 ^= dk[0]; s1 ^= dk[1]; s2 ^= dk[2]; s3 ^= dk[3];
  for (let r = 9; r >= 1; r--) {
    const t0 = TD0[s0 >>> 24] ^ TD1[(s3 >>> 16) & 0xff] ^ TD2[(s2 >>> 8) & 0xff] ^ TD3[s1 & 0xff] ^ dk[4 * r];
    const t1 = TD0[s1 >>> 24] ^ TD1[(s0 >>> 16) & 0xff] ^ TD2[(s3 >>> 8) & 0xff] ^ TD3[s2 & 0xff] ^ dk[4 * r + 1];
    const t2 = TD0[s2 >>> 24] ^ TD1[(s1 >>> 16) & 0xff] ^ TD2[(s0 >>> 8) & 0xff] ^ TD3[s3 & 0xff] ^ dk[4 * r + 2];
    const t3 = TD0[s3 >>> 24] ^ TD1[(s2 >>> 16) & 0xff] ^ TD2[(s1 >>> 8) & 0xff] ^ TD3[s0 & 0xff] ^ dk[4 * r + 3];
    s0 = t0 >>> 0; s1 = t1 >>> 0; s2 = t2 >>> 0; s3 = t3 >>> 0;
  }
  const o0 = ((INV_SBOX[s0 >>> 24] << 24) | (INV_SBOX[(s3 >>> 16) & 0xff] << 16) | (INV_SBOX[(s2 >>> 8) & 0xff] << 8) | INV_SBOX[s1 & 0xff]) ^ dk[40];
  const o1 = ((INV_SBOX[s1 >>> 24] << 24) | (INV_SBOX[(s0 >>> 16) & 0xff] << 16) | (INV_SBOX[(s3 >>> 8) & 0xff] << 8) | INV_SBOX[s2 & 0xff]) ^ dk[41];
  const o2 = ((INV_SBOX[s2 >>> 24] << 24) | (INV_SBOX[(s1 >>> 16) & 0xff] << 16) | (INV_SBOX[(s0 >>> 8) & 0xff] << 8) | INV_SBOX[s3 & 0xff]) ^ dk[42];
  const o3 = ((INV_SBOX[s3 >>> 24] << 24) | (INV_SBOX[(s2 >>> 16) & 0xff] << 16) | (INV_SBOX[(s1 >>> 8) & 0xff] << 8) | INV_SBOX[s0 & 0xff]) ^ dk[43];
  return storeBlockWords(o0 >>> 0, o1 >>> 0, o2 >>> 0, o3 >>> 0);
}

export function aesEcbEncryptBlock(key, block) {
  return encryptBlockWords(expandKeyWords(key), asBytes(block));
}

export function aesEcbDecryptBlock(key, block) {
  return decryptBlockWords(makeDecryptWords(expandKeyWords(key)), asBytes(block));
}

export function aesCbcEncrypt(key, iv, data) {
  const w = expandKeyWords(key);
  let prev = asBytes(iv).slice(0, 16);
  const input = asBytes(data);
  if (input.length % 16) throw new Error('AES-CBC requires block-aligned input');
  const out = new Uint8Array(input.length);
  for (let o = 0; o < input.length; o += 16) {
    const block = new Uint8Array(16);
    for (let i = 0; i < 16; i++) block[i] = input[o + i] ^ prev[i];
    prev = encryptBlockWords(w, block);
    out.set(prev, o);
  }
  return out;
}

export function aesCbcDecrypt(key, iv, data) {
  const dk = makeDecryptWords(expandKeyWords(key));
  let prev = asBytes(iv).slice(0, 16);
  const input = asBytes(data);
  if (input.length % 16) throw new Error('AES-CBC requires block-aligned input');
  const out = new Uint8Array(input.length);
  for (let o = 0; o < input.length; o += 16) {
    const block = input.subarray(o, o + 16);
    const dec = decryptBlockWords(dk, block);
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
