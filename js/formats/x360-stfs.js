/*
 * x360-stfs.js - browser port of the Xbox 360 STFS/CON package logic from
 * ISOLibRedux (Formats/Stfs/* and Cryptography/RsaCompat.cs), with the legacy
 * CONtester ISOLib sources used as a cross-check.
 *
 * ---------------------------------------------------------------------------
 * C# -> JS method map
 * ---------------------------------------------------------------------------
 *   StfsPackage.Open(ReadOnlyMemory<byte>)  -> parsePackage() / adapter.open()
 *   StfsPackage.ParseDirectory              -> parseDirectory()
 *   StfsPackage.ReadEntryData               -> StfsPackage.extractFile()
 *   StfsPackage.ReplaceEntry                -> StfsPackage.replaceFile()
 *   StfsPackage.VerifyIntegrity             -> verifyIntegrity(bytes)
 *   StfsPackage.VerifySignatures            -> verifyIntegrity + verifySignature
 *   StfsPackage.Rehash(bool full)           -> rehash(bytes, full)
 *   StfsPackage.Finish(bool full)           -> StfsPackage.finish() / container.serialize()
 *   StfsPackage.ComputeHeaderHashBytes      -> StfsVolume.computeHeaderHash()
 *   StfsPackage.ComputeSignatureHashBytes   -> signatureHash()
 *   StfsPackage.ReadSignature/WriteSignature-> readSignature()/signInto()
 *   StfsVolume.GenerateDataOffset           -> StfsVolume.generateDataOffset()
 *   StfsVolume.GenerateHashOffset           -> StfsVolume.generateHashOffset()
 *   StfsVolume.GenerateBaseOffset           -> StfsVolume.generateBaseOffset()
 *   StfsVolume.GenerateDataBlock            -> StfsVolume.generateDataBlock()
 *   StfsVolume.GenerateHashBlock            -> StfsVolume.generateHashBlock()
 *   StfsVolume.GetRecord / GetBlocks        -> StfsVolume.getRecord() / getBlocks()
 *   StfsVolume.GetFileTableBlocks           -> StfsVolume.getFileTableBlocks()
 *   StfsVolume.VerifyHashes / VerifyOne     -> StfsVolume.verifyHashes() / verifyOne()
 *   StfsVolume.Rehash / RehashHeader        -> StfsVolume.rehash() / rehashHeader()
 *   StfsVolume.HashInto                     -> StfsVolume.hashInto()
 *   EmbeddedFileEntry.BlockCount/SizeOffset -> entry.blockCount / entry.recordOffset + 0x34
 *   StfsSigner.VerifySignature              -> verifySignature(bytes)
 *   StfsSigner.SignPackage                  -> sign(bytes) / signInto()
 *   StfsSigner.ScrambleBlocks               -> scrambleBlocks()
 *   StfsSigner.ComputePrivateExponent       -> loadKeyVault() (modInverse)
 *   KvData.Decode / KvData.KeyVault         -> loadKeyVault() (see layout note below)
 *   RsaCompat.SignHash / VerifyHash         -> rsaSign() / rsaVerify() (BigInt modpow)
 *
 * ---------------------------------------------------------------------------
 * Keyvault assumption (from KvData.cs / RsaParam.cs)
 * ---------------------------------------------------------------------------
 * KV_BYTES (data/kv.js, generated from data/kv.bin) is the *already decoded*
 * 0x3FF0-byte (or 0x4000-byte, with a 0x10-byte prefix) raw keyvault blob. The
 * C# KvData source stores it XOR-obfuscated with the repeating key
 * 5A A3 C7 1F and decodes it on first access; kv.bin / kv.js contain the
 * decoded form, so no XOR is applied here.
 *
 * Field offsets (relative to `off`, which is 0 for 0x3FF0 and 0x10 for 0x4000):
 *   0x28C  4 bytes  public exponent, big-endian
 *   0x298  0x80     RSA modulus, scrambled in 8-byte blocks
 *   0x318  0x40     prime P,       scrambled in 8-byte blocks
 *   0x358  0x40     prime Q,       scrambled in 8-byte blocks
 *   0x398  0x40     DP,            scrambled in 8-byte blocks
 *   0x3D8  0x40     DQ,            scrambled in 8-byte blocks
 *   0x418  0x40     InverseQ,      scrambled in 8-byte blocks
 *   0x9B8  0x1A8    console certificate; bytes 0x28..0xA7 hold the modulus
 * "Scrambled in 8-byte blocks" means pairwise swapping of the first and last
 * 8-byte halves of the field (Functions.Functions.SimpleScramble(..., false)).
 * The private exponent D is recomputed as e^-1 mod ((p-1)*(q-1)), matching
 * StfsSigner.ComputePrivateExponent, instead of being stored in the vault.
 *
 * All package integers are big-endian except the 24-bit starting block in a
 * directory record (offset 0x2F), which is little-endian.
 */

import {
  sha1, u8, u16, u32, writeU32, hexToBytes,
} from '../core/crypto.js';
import { KV_BYTES } from '../../data/kv.js';
import { Character } from '../model/character.js';
import { getProfile } from '../model/offsets.js';
import { fixConsoleSlotHash } from './ptde-pc.js';

/* ------------------------------------------------------------------ constants */

const BLOCK_SIZE = 0x1000;
const MAX_BLOCK = 0x4AF768;
const BLOCKS_PER_TABLE = 170;          // 0xAA: hash slots per level-0 table
const SECOND_LEVEL_BLOCKS = 0x70E4;
const SIGNATURE_OFFSET = 0x1AC;
const SIGNATURE_LENGTH = 0x80;
const CERTIFICATE_SIZE = 0x1A8;
const CERTIFICATE_OFFSET = 0x4;
const SIGNED_REGION_OFFSET = 0x22C;
const SIGNED_REGION_LENGTH = 0x118;    // 280 bytes of license/metadata

const MAGIC_CON = 0x434F4E20;          // 'CON '
const MAGIC_LIVE = 0x4C495645;         // 'LIVE'
const MAGIC_PIRS = 0x50495253;         // 'PIRS'
const TITLE_ID_PTDE = 0x4E4D083A;      // 4E 4D 08 3A at 0x360

// PKCS#1 v1.5 DigestInfo prefix for SHA-1 (15 bytes).
const SHA1_DIGEST_INFO = hexToBytes('3021300906052b0e03021a05000414');

// Tree levels, mirroring ISOLibRedux's TreeLevel enum.
const L0 = 0;
const L1 = 1;
const L2 = 2;
const LT = 3;
const NEXT_LEVEL = [L1, L2, LT, LT];

/* --------------------------------------------------------------- byte helpers */

function be16(bytes, off) { return u16(bytes, off, false); }
function be32(bytes, off) { return u32(bytes, off, false); }
function be24(bytes, off) { return (u8(bytes, off) << 16) | (u8(bytes, off + 1) << 8) | u8(bytes, off + 2); }
function le24(bytes, off) { return u8(bytes, off) | (u8(bytes, off + 1) << 8) | (u8(bytes, off + 2) << 16); }

function readExact(bytes, off, length) {
  if (!Number.isInteger(off) || off < 0 || length < 0 || off + length > bytes.length) {
    throw new Error(`STFS: read of ${length} bytes at 0x${off.toString(16)} is outside the package`);
  }
  return bytes.subarray(off, off + length);
}

function isAllZero(bytes) {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function decodeAscii(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  let text = '';
  for (let i = 0; i < end; i++) text += String.fromCharCode(bytes[i]);
  return text;
}

function toImage(value) {
  let source = value;
  if (source && typeof source === 'object' && !(source instanceof Uint8Array) && source.bytes != null) {
    source = source.bytes;
  }
  if (source == null) throw new Error('STFS: no package bytes supplied');
  return new Uint8Array(source).slice(); // independent copy
}

/* -------------------------------------------------------------- BigInt / RSA */

function bytesToBigInt(bytes) {
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function bigIntToBytes(value, length) {
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function modPow(base, exponent, modulus) {
  let result = 1n;
  let b = base % modulus;
  if (b < 0n) b += modulus;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % modulus;
    b = (b * b) % modulus;
    e >>= 1n;
  }
  return result;
}

// Extended Euclidean inverse; returns a positive result modulo `modulus`.
function modInverse(value, modulus) {
  let oldT = 0n, t = 1n;
  let oldR = modulus, r = value;
  while (r !== 0n) {
    const quotient = oldR / r;
    const remainder = oldR % r;
    oldR = r; r = remainder;
    const nextT = oldT - quotient * t;
    oldT = t; t = nextT;
  }
  if (oldR !== 1n) throw new Error('STFS: RSA exponent has no modular inverse');
  return oldT < 0n ? oldT + modulus : oldT;
}

// StfsSigner.ScrambleBlocks: swap the two 8-byte halves of every 8-byte block
// pair. When reverseEachBlock is true, also reverse each 8-byte block. Both
// transforms are involutions, so the same routine encodes and decodes.
function scrambleBlocks(source, reverseEachBlock) {
  const src = source instanceof Uint8Array ? source : new Uint8Array(source);
  if (src.length === 0 || src.length % 8 !== 0) {
    throw new Error('STFS: keyvault/signature field is not a non-empty multiple of 8 bytes');
  }
  const result = src.slice();
  for (let i = 0; i < result.length / 2; i += 8) {
    const opposite = result.length - i - 8;
    for (let j = 0; j < 8; j++) {
      const tmp = result[i + j];
      result[i + j] = result[opposite + j];
      result[opposite + j] = tmp;
    }
  }
  if (reverseEachBlock) {
    for (let i = 0; i < result.length; i += 8) {
      for (let j = 0; j < 4; j++) {
        const tmp = result[i + j];
        result[i + j] = result[i + 7 - j];
        result[i + 7 - j] = tmp;
      }
    }
  }
  return result;
}

let cachedKeys = null;

// KvData.KeyVault + StfsSigner constructor + ComputePrivateExponent.
function loadKeyVault() {
  if (cachedKeys) return cachedKeys;
  const raw = KV_BYTES;
  if (raw.length !== 0x3FF0 && raw.length !== 0x4000) {
    throw new Error(`STFS: key vault must be 0x3FF0 or 0x4000 bytes, got 0x${raw.length.toString(16)}`);
  }
  const off = raw.length === 0x4000 ? 0x10 : 0;

  const exponent = bytesToBigInt(readExact(raw, 0x28C + off, 4));
  const modulusBytes = scrambleBlocks(readExact(raw, 0x298 + off, 0x80), false);
  const pBytes = scrambleBlocks(readExact(raw, 0x318 + off, 0x40), false);
  const qBytes = scrambleBlocks(readExact(raw, 0x358 + off, 0x40), false);

  const certificate = readExact(raw, 0x9B8 + off, CERTIFICATE_SIZE).slice();
  const certModulus = scrambleBlocks(certificate.subarray(0x28, 0x28 + 0x80), false);
  if (!equalBytes(certModulus, modulusBytes)) {
    throw new Error('STFS: key vault certificate does not match its RSA modulus');
  }

  const modulus = bytesToBigInt(modulusBytes);
  const p = bytesToBigInt(pBytes);
  const q = bytesToBigInt(qBytes);
  const d = modInverse(exponent, (p - 1n) * (q - 1n));

  cachedKeys = { modulus, exponent, d, size: modulusBytes.length, certificate };
  return cachedKeys;
}

function signatureHash(image) {
  return sha1(readExact(image, SIGNED_REGION_OFFSET, SIGNED_REGION_LENGTH));
}

// RsaCompat.SignHash (SHA-1 / PKCS#1 v1.5) implemented with native BigInt.
function rsaSign(digest, keys) {
  const k = keys.size;
  const paddingLength = k - 3 - SHA1_DIGEST_INFO.length - digest.length;
  if (paddingLength < 8) throw new Error('STFS: RSA modulus too small for SHA-1 signature');
  const encoded = new Uint8Array(k);
  encoded[0] = 0x00;
  encoded[1] = 0x01;
  encoded.fill(0xff, 2, 2 + paddingLength);
  encoded[2 + paddingLength] = 0x00;
  encoded.set(SHA1_DIGEST_INFO, 3 + paddingLength);
  encoded.set(digest, 3 + paddingLength + SHA1_DIGEST_INFO.length);

  const signature = modPow(bytesToBigInt(encoded), keys.d, keys.modulus);
  return bigIntToBytes(signature, k);
}

// RsaCompat.VerifyHash, using the public exponent from the keyvault.
function rsaVerify(digest, signature, keys) {
  if (signature.length !== keys.size) return false;
  const k = keys.size;
  const paddingLength = k - 3 - SHA1_DIGEST_INFO.length - digest.length;
  if (paddingLength < 8) return false;
  const expected = new Uint8Array(k);
  expected[0] = 0x00;
  expected[1] = 0x01;
  expected.fill(0xff, 2, 2 + paddingLength);
  expected[2 + paddingLength] = 0x00;
  expected.set(SHA1_DIGEST_INFO, 3 + paddingLength);
  expected.set(digest, 3 + paddingLength + SHA1_DIGEST_INFO.length);

  const decoded = bigIntToBytes(modPow(bytesToBigInt(signature), keys.exponent, keys.modulus), k);
  return equalBytes(decoded, expected);
}

function readSignature(image) {
  return readExact(image, SIGNATURE_OFFSET, SIGNATURE_LENGTH).slice();
}

// StfsPackage.WriteSignature + StfsSigner.SignPackage.
function signInto(image) {
  const keys = loadKeyVault();
  const signature = rsaSign(signatureHash(image), keys);
  const encoded = scrambleBlocks(signature, true); // CON SimpleScramble(true)
  image.set(encoded, SIGNATURE_OFFSET);
  image.set(keys.certificate, CERTIFICATE_OFFSET);
  return image;
}

/* --------------------------------------------------------------- StfsVolume */

// Direct port of ISOLibRedux.Formats.Stfs.StfsVolume. The store is the package's
// Uint8Array; offsets are absolute byte offsets into that image.
class StfsVolume {
  constructor(image) {
    this.image = image;
    if (image.length < 0x400) throw new Error('STFS: package is too short for a header');

    const headerSize = be32(image, 0x340);
    if (headerSize & 0x80000000) throw new Error('STFS: invalid header size');
    this.baseBlock = (headerSize + 0xFFF) & 0xF000;

    if (u8(image, 0x379) !== 0x24) throw new Error('STFS: invalid volume descriptor size');
    if (u8(image, 0x37A) !== 0) throw new Error('STFS: invalid volume descriptor reserved byte');

    const blockSeparation = u8(image, 0x37B);
    this.fileTableBlockCount = be16(image, 0x37C);
    // ISOLibRedux reads the file-table block big-endian (StfsVolume.cs:65);
    // the legacy ISOLib read it little-endian. Header fields are BE.
    this.fileTableBlock = be24(image, 0x37E);
    this.blockCount = be32(image, 0x395);

    switch (this.baseBlock >> 12) {
      case 10: // 0xA000 header
        if (blockSeparation !== 0 && blockSeparation !== 2) {
          throw new Error('STFS: invalid block separation for a 0xA000 header');
        }
        this.shift = 1;
        this.step0 = 0xAC;
        this.step1 = 0x723A;
        break;
      case 11: // 0xB000 header
        if (blockSeparation !== 1) {
          throw new Error('STFS: invalid block separation for a 0xB000 header');
        }
        this.shift = 0;
        this.step0 = 0xAB;
        this.step1 = 0x718F;
        break;
      default:
        throw new Error('STFS: unsupported header size');
    }
    this.descriptorIndex = (blockSeparation >> 1) & 1;
  }

  blockToOffset(block) { return block * BLOCK_SIZE + this.baseBlock; }

  generateDataOffset(block) { return this.blockToOffset(this.generateDataBlock(block)); }

  // Accounts for the 0xAA (170) level-0 hash tables and the 0x70E4 level-1
  // tables that are interleaved with data blocks.
  generateDataBlock(block) {
    if (block >= MAX_BLOCK) throw new Error(`STFS: block ${block} outside address space`);
    let dataBlock = (((Math.floor(block / BLOCKS_PER_TABLE)) + 1) << this.shift) + block;
    if (block < BLOCKS_PER_TABLE) return dataBlock;
    dataBlock += ((Math.floor(block / SECOND_LEVEL_BLOCKS)) + 1) << this.shift;
    if (block < SECOND_LEVEL_BLOCKS) return dataBlock;
    return dataBlock + (1 << this.shift);
  }

  generateHashBlock(block, tree) {
    if (block >= MAX_BLOCK) throw new Error(`STFS: block ${block} outside address space`);
    if (tree === L0) {
      let hashBlock = Math.floor(block / BLOCKS_PER_TABLE) * this.step0;
      if (block >= BLOCKS_PER_TABLE) {
        hashBlock += ((Math.floor(block / SECOND_LEVEL_BLOCKS)) + 1) << this.shift;
        if (block >= SECOND_LEVEL_BLOCKS) hashBlock += 1 << this.shift;
      }
      return hashBlock;
    }
    if (tree === L1) {
      return block >= SECOND_LEVEL_BLOCKS
        ? this.step1 * Math.floor(block / SECOND_LEVEL_BLOCKS) + (1 << this.shift)
        : this.step0;
    }
    if (tree === L2) return this.step1;
    throw new Error('STFS: invalid hash tree level');
  }

  generateHashOffsetRaw(block, tree) {
    let slot;
    if (tree === L0) slot = 0x18 * (block % BLOCKS_PER_TABLE);
    else if (tree === L1) slot = 0x18 * (Math.floor(block / BLOCKS_PER_TABLE) % BLOCKS_PER_TABLE);
    else if (tree === L2) slot = 0x18 * (Math.floor(block / SECOND_LEVEL_BLOCKS) % BLOCKS_PER_TABLE);
    else throw new Error('STFS: invalid hash tree level');
    return this.blockToOffset(this.generateHashBlock(block, tree)) + slot;
  }

  readRecordFlags(block, tree) {
    const offset = this.generateHashOffsetRaw(block, tree) + 20
      + (this.getRecordIndex(block, NEXT_LEVEL[tree]) << 12);
    return be32(this.image, offset);
  }

  getRecordIndex(block, tree) {
    if (tree === LT) return this.descriptorIndex;
    if (tree === L2 && this.blockCount <= SECOND_LEVEL_BLOCKS) return this.descriptorIndex;
    if (tree === L1 && this.blockCount <= BLOCKS_PER_TABLE) return this.descriptorIndex;
    return (this.readRecordFlags(block, tree) >> 30) & 1;
  }

  generateHashOffset(block, tree) {
    return this.generateHashOffsetRaw(block, tree)
      + (this.getRecordIndex(block, NEXT_LEVEL[tree]) << 12);
  }

  generateBaseOffset(block, tree) {
    return this.blockToOffset(this.generateHashBlock(block, tree))
      + (this.getRecordIndex(block, NEXT_LEVEL[tree]) << 12);
  }

  getRecord(block, tree, currentBlock) {
    if (tree === LT) return { currentBlock, nextBlock: 0xFFFFFF, index: this.descriptorIndex };
    const flags = this.readRecordFlags(block, tree);
    return { currentBlock, nextBlock: flags & 0xFFFFFF, index: (flags >> 30) & 1 };
  }

  getBlocks(count, startBlock) {
    if (startBlock >= this.blockCount) {
      throw new Error(`STFS: starting block ${startBlock} is outside the volume`);
    }
    const blocks = [];
    let block = startBlock;
    for (let i = 0; i < count; i++) {
      blocks.push(block);
      const record = this.getRecord(block, L0, block);
      if (record.nextBlock === 0xFFFFFF) break;
      if (record.nextBlock >= this.blockCount) {
        throw new Error(`STFS: invalid next block ${record.nextBlock} in chain`);
      }
      block = record.nextBlock;
    }
    return blocks;
  }

  getFileTableBlocks() {
    if (this.fileTableBlockCount === 0) return [];
    return this.getBlocks(this.fileTableBlockCount, this.fileTableBlock);
  }

  computeHeaderHash() {
    return sha1(readExact(this.image, 0x344, this.baseBlock - 0x344));
  }

  verifyOne(dataOffset, hashOffset, description) {
    const stored = readExact(this.image, hashOffset, 20);
    // An all-zero hash record marks a free/unallocated block; it is not a digest.
    if (isAllZero(stored)) return;
    const digest = sha1(readExact(this.image, dataOffset, BLOCK_SIZE));
    if (!equalBytes(digest, stored)) {
      throw new Error(`STFS: SHA-1 mismatch for ${description}`);
    }
  }

  hashInto(dataOffset, hashOffset) {
    const existing = readExact(this.image, hashOffset, 20);
    if (isAllZero(existing)) return; // preserve the free-block marker
    const digest = sha1(readExact(this.image, dataOffset, BLOCK_SIZE));
    this.image.set(digest, hashOffset);
  }

  topLevel() {
    if (this.blockCount > SECOND_LEVEL_BLOCKS) return L2;
    if (this.blockCount > BLOCKS_PER_TABLE) return L1;
    return L0;
  }

  verifyHashes() {
    for (let i = 0; i < this.blockCount; i++) {
      this.verifyOne(this.generateDataOffset(i), this.generateHashOffset(i, L0), `data block ${i}`);
    }
    if (this.blockCount > BLOCKS_PER_TABLE) {
      const groups = Math.floor((this.blockCount - 1) / BLOCKS_PER_TABLE) + 1;
      for (let i = 0; i < groups; i++) {
        this.verifyOne(this.generateBaseOffset(i * BLOCKS_PER_TABLE, L0),
          this.generateHashOffset(i * BLOCKS_PER_TABLE, L1), `level-one hash block ${i}`);
      }
      if (this.blockCount > SECOND_LEVEL_BLOCKS) {
        const secondGroups = Math.floor((this.blockCount - 1) / SECOND_LEVEL_BLOCKS) + 1;
        for (let i = 0; i < secondGroups; i++) {
          this.verifyOne(this.generateBaseOffset(i * SECOND_LEVEL_BLOCKS, L1),
            this.generateHashOffset(i * SECOND_LEVEL_BLOCKS, L2), `level-two hash block ${i}`);
        }
      }
    }

    const topOffset = this.generateBaseOffset(0, this.topLevel());
    const topDigest = sha1(readExact(this.image, topOffset, BLOCK_SIZE));
    if (!equalBytes(topDigest, readExact(this.image, 0x381, 20))) {
      throw new Error('STFS: top hash table hash does not match the package contents');
    }
    if (!equalBytes(this.computeHeaderHash(), readExact(this.image, 0x32C, 20))) {
      throw new Error('STFS: header SHA-1 hash does not match the package header');
    }
  }

  rehashHeader() {
    this.image.set(this.computeHeaderHash(), 0x32C);
  }

  rehash(full = false) {
    if (!full) {
      this.rehashHeader();
      return;
    }
    for (let i = 0; i < this.blockCount; i++) {
      this.hashInto(this.generateDataOffset(i), this.generateHashOffset(i, L0));
    }
    if (this.blockCount > BLOCKS_PER_TABLE) {
      const groups = Math.floor((this.blockCount - 1) / BLOCKS_PER_TABLE) + 1;
      for (let i = 0; i < groups; i++) {
        this.hashInto(this.generateBaseOffset(i * BLOCKS_PER_TABLE, L0),
          this.generateHashOffset(i * BLOCKS_PER_TABLE, L1));
      }
      if (this.blockCount > SECOND_LEVEL_BLOCKS) {
        const secondGroups = Math.floor((this.blockCount - 1) / SECOND_LEVEL_BLOCKS) + 1;
        for (let i = 0; i < secondGroups; i++) {
          this.hashInto(this.generateBaseOffset(i * SECOND_LEVEL_BLOCKS, L1),
            this.generateHashOffset(i * SECOND_LEVEL_BLOCKS, L2));
        }
      }
    }
    const topOffset = this.generateBaseOffset(0, this.topLevel());
    this.image.set(sha1(readExact(this.image, topOffset, BLOCK_SIZE)), 0x381);
    this.rehashHeader();
  }
}

/* ------------------------------------------------------------ directory parse */

// StfsPackage.ParseDirectory: 0x40-byte FAT-style records in the file table.
function parseDirectory(image, volume) {
  const files = [];
  const folders = [];
  let entryId = 0;

  for (const block of volume.getFileTableBlocks()) {
    const tableOffset = volume.generateDataOffset(block);
    for (let slot = 0; slot < 0x40; slot++) {
      const recordOffset = tableOffset + slot * 0x40;
      if (recordOffset + 0x40 > image.length) return files;
      if (u8(image, recordOffset) === 0) continue;

      const flags = u8(image, recordOffset + 0x28);
      let nameLength = flags & 0x3F;
      if (nameLength === 0) continue; // deleted slot
      if (nameLength > 0x28) nameLength = 0x28;

      const name = decodeAscii(image.subarray(recordOffset, recordOffset + nameLength));
      const startingBlock = le24(image, recordOffset + 0x2F);
      const parentId = be16(image, recordOffset + 0x32);
      const rawSize = be32(image, recordOffset + 0x34) | 0;
      const size = rawSize < 0 ? 0 : rawSize;
      const created = be32(image, recordOffset + 0x38);
      const accessed = be32(image, recordOffset + 0x3C);

      if ((flags & 0x80) !== 0) {
        folders.push({ name, entryId, parentId, created, accessed });
      } else {
        files.push({
          name,
          size,
          startingBlock,
          parentId,
          created,
          accessed,
          flags,
          recordOffset,
          blockCount: size === 0 ? 0 : Math.floor((size - 1) / BLOCK_SIZE) + 1,
        });
      }
      entryId++;
    }
  }
  return files;
}

/* -------------------------------------------------------------- package model */

function parsePackage(image, { requireDarkSouls = false } = {}) {
  if (image.length < 0x400) throw new Error('STFS: package is shorter than the fixed header');
  const magic = be32(image, 0);
  if (magic !== MAGIC_CON && magic !== MAGIC_LIVE && magic !== MAGIC_PIRS) {
    throw new Error('STFS: not an STFS package (bad magic)');
  }
  if (requireDarkSouls) {
    if (magic !== MAGIC_CON) throw new Error('STFS: expected a CON package');
    if (be32(image, 0x360) !== TITLE_ID_PTDE) {
      throw new Error('STFS: title ID at 0x360 is not 4E 4D 08 3A (Dark Souls PTDE)');
    }
  }
  const volume = new StfsVolume(image);
  const files = parseDirectory(image, volume);
  return { image, volume, files };
}

// StfsPackage.ReadEntryData.
function extractFile(pkg, entry) {
  if (entry.size === 0) return new Uint8Array(0);
  if (entry.size > pkg.image.length) {
    throw new Error(`STFS: entry "${entry.name}" claims ${entry.size} bytes, larger than the container`);
  }
  const blocks = pkg.volume.getBlocks(entry.blockCount, entry.startingBlock);
  const out = new Uint8Array(entry.size);
  let offset = 0;
  for (const block of blocks) {
    if (offset >= out.length) break;
    const count = Math.min(BLOCK_SIZE, out.length - offset);
    out.set(readExact(pkg.image, pkg.volume.generateDataOffset(block), count), offset);
    offset += count;
  }
  return out;
}

// StfsPackage.ReplaceEntry: in-place replacement, limited to allocated blocks.
function replaceFile(pkg, entry, data) {
  const capacity = entry.blockCount * BLOCK_SIZE;
  if (data.length > capacity) {
    throw new Error(`STFS: "${entry.name}" needs ${data.length} bytes but only ${capacity} are allocated`);
  }
  const blocks = entry.blockCount === 0 ? [] : pkg.volume.getBlocks(entry.blockCount, entry.startingBlock);
  writeU32(pkg.image, entry.recordOffset + 0x34, data.length, false);
  for (let i = 0; i < blocks.length; i++) {
    const start = i * BLOCK_SIZE;
    if (start >= data.length) break;
    const count = Math.min(BLOCK_SIZE, data.length - start);
    pkg.image.set(data.subarray(start, start + count), pkg.volume.generateDataOffset(blocks[i]));
  }
  // Keep entry.blockCount as the *allocated* count so repeated replacements
  // retain the original capacity even when the new data is smaller.
  entry.size = data.length;
}

// StfsPackage.ScrubIdentity (ISOLibRedux): zero console ID (0x36C, 5 bytes),
// profile ID (0x371, 8 bytes) and device ID (0x3FD, 20 bytes). The bytes at
// 0x365..0x36B (executable type / disc number / save game ID) are preserved.
export const IDENTITY_RANGES = [
  { label: 'Console ID', offset: 0x36c, length: 5 },
  { label: 'Profile ID', offset: 0x371, length: 8 },
  { label: 'Device ID', offset: 0x3fd, length: 20 },
];

export function scrubIdentity(image) {
  for (const r of IDENTITY_RANGES) {
    image.fill(0, r.offset, Math.min(r.offset + r.length, image.length));
  }
}

function hexOf(bytes) {
  return [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function identityInfo(image) {
  return {
    title: 'STFS header identity',
    scrubLabel: 'Scrub identity (console/profile/device)',
    fields: [
      ...IDENTITY_RANGES.map((r) => ({
        label: r.label,
        value: hexOf(image.slice(r.offset, Math.min(r.offset + r.length, image.length))),
      })),
      { label: 'Title ID', value: hexOf(image.slice(0x360, 0x364)) },
    ],
  };
}

// StfsPackage.Finish: rehash (full after data changes) and RSA re-sign.
function finishPackage(pkg, full = true) {
  pkg.volume.rehash(full);
  signInto(pkg.image);
}

function isBackupName(name) {
  return typeof name === 'string' && name.toLowerCase().endsWith('0a');
}

function isEmptyBody(body) {
  if (body.length === 0) return true;
  let allZero = true;
  let allFF = true;
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== 0) allZero = false;
    if (body[i] !== 0xff) allFF = false;
    if (!allZero && !allFF) return false;
  }
  return allZero || allFF;
}

/* --------------------------------------------------------------- public API */

// StfsPackage.VerifyIntegrity: block hashes, top hash and header SHA-1.
export function verifyIntegrity(bytes) {
  try {
    const pkg = parsePackage(toImage(bytes));
    pkg.volume.verifyHashes();
    return true;
  } catch {
    return false;
  }
}

// StfsSigner.VerifySignature: CON RSA signature over header bytes 0x22C..0x344.
// LIVE/PIRS packages use a different key and are reported as unverifiable.
export function verifySignature(bytes) {
  try {
    const image = toImage(bytes);
    if (be32(image, 0) !== MAGIC_CON) return false;
    const keys = loadKeyVault();
    // Normalize the on-disk SimpleScramble(true) encoding back to raw RSA order.
    const signature = scrambleBlocks(readSignature(image), true);
    return rsaVerify(signatureHash(image), signature, keys);
  } catch {
    return false;
  }
}

// StfsPackage.Rehash(bool full). Operates on a copy and returns the new image.
export function rehash(bytes, full = false) {
  const image = toImage(bytes);
  const pkg = parsePackage(image);
  pkg.volume.rehash(Boolean(full));
  return image;
}

// StfsSigner.SignPackage. Operates on a copy and returns the signed image.
export function sign(bytes) {
  const image = toImage(bytes);
  signInto(image);
  return image;
}

export const adapter = {
  id: 'x360-stfs',
  label: 'Dark Souls (Xbox 360 CON)',
  game: 'ptde',
  endian: 'big',
  idLittle: false,

  async open(input) {
    const file = input && Array.isArray(input.files) ? input.files[0] : null;
    if (!file || file.bytes == null) throw new Error('STFS: no input file supplied');
    const image = toImage(file.bytes);
    const fileName = file.name || 'save.con';

    // Validation requested by the web editor contract.
    if (be32(image, 0) !== MAGIC_CON) throw new Error('STFS: bad magic, expected "CON " at offset 0');
    if (be32(image, 0x360) !== TITLE_ID_PTDE) {
      throw new Error('STFS: bad title ID, expected 4E 4D 08 3A at offset 0x360');
    }

    const pkg = parsePackage(image, { requireDarkSouls: true });
    const entries = pkg.files.filter((f) => !isBackupName(f.name));
    const profile = getProfile('ptde');
    const slots = entries.map((entry, index) => {
      const body = extractFile(pkg, entry);
      const character = new Character({
        body, profile, endian: 'big', idLittle: false,
        slotIndex: index, slotName: entry.name,
      });
      return {
        index,
        name: entry.name,
        empty: isEmptyBody(body) || !character.valid,
        body,
        character,
        // Immutable snapshot of the originally extracted block, kept for
        // comparison/undo in the editor; `body` is the editable copy.
        raw: body.slice(),
      };
    });

    let scrubbedIdentity = false;
    return {
      adapter,
      name: fileName,
      slots,
      currentSlot: 0,

      platformInfo() { return identityInfo(pkg.image); },
      scrubPlatform() {
        scrubIdentity(pkg.image);
        scrubbedIdentity = true;
      },

      async serialize() {
        if (!slots.some((s) => s.dirty) && !scrubbedIdentity) {
          return [{ name: fileName, bytes: new Uint8Array(file.bytes).slice() }];
        }
        for (let i = 0; i < slots.length; i++) {
          const body = slots[i].body instanceof Uint8Array ? slots[i].body : new Uint8Array(slots[i].body);
          // PtDE console slots keep their MD5 at the end of the raw 0x60000
          // file; refresh it before the STFS SHA-1 tree is rebuilt.
          fixConsoleSlotHash(body);
          replaceFile(pkg, entries[i], body);
        }
        // Embedded file data (and possibly its directory size field) changed:
        // rebuild the complete SHA-1 tree before re-signing the CON.
        finishPackage(pkg, true);
        return [{ name: fileName, bytes: pkg.image.slice() }];
      },
      markDirty(index) { if (slots[index]) slots[index].dirty = true; },
    };
  },
};
