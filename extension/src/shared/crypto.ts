import { WorkspacePayload } from './types';
import { parseWorkspace } from './schemas';
import { debugLog } from './storage';

/**
 * OWASP-aligned PBKDF2 budget: 310,000 SHA-256 iterations resist offline
 * dictionary attacks on user passphrases while keeping derivation below ~500ms
 * on commodity hardware (AES-NI accelerated).
 */
const PBKDF2_ITERATIONS = 310_000;
/** Current OWASP recommendation for PBKDF2-HMAC-SHA256, used by the `GPS2` format. */
export const DEFAULT_KDF_ROUNDS = 600_000;
/** Limits for stored round counts, so manipulated data cannot freeze the browser. */
const MIN_KDF_ROUNDS = 100_000;
const MAX_KDF_ROUNDS = 5_000_000;
export const MIN_NEW_PASSPHRASE_LENGTH = 12;
/**
 * `GPS2` data, before Base64: marker (4) | PBKDF2 rounds (4, big endian) |
 * salt (16) | AES-GCM data. Data without the marker is the old format.
 */
const FORMAT_MARKER = [0x47, 0x50, 0x53, 0x32] as const;
const KDF_SALT_BYTES = 16;
const HEADER_BYTES = FORMAT_MARKER.length + 4 + KDF_SALT_BYTES;
const AES_GCM_KEY_LENGTH = 256;
/** 96-bit initialization vector, the recommended size for AES-GCM. */
const IV_BYTE_LENGTH = 12;
/** 1-byte plaintext envelope format markers for pre-encryption compression. */
const PAYLOAD_FORMAT_RAW = 0x00;
const PAYLOAD_FORMAT_GZIP = 0x01;
/** Client-side guard before hitting the 10 MB backend body limit. */
export const MAX_SYNC_CIPHERTEXT_BYTES = 9_500_000;

export class PayloadTooLargeError extends Error {
  constructor(bytes: number) {
    const mb = (bytes / (1024 * 1024)).toFixed(2);
    super(`Sync payload is too large (${mb} MB). Remove unused items or large notes before syncing.`);
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * Copies bytes into this compartment. Firefox can hand content scripts typed
 * arrays from the page realm; if the engine refuses the native copy, fall back
 * to reading them element by element.
 */
function copyBytes(source: Uint8Array): Uint8Array {
  try {
    return new Uint8Array(source);
  } catch {
    return new Uint8Array(Array.from(source));
  }
}

async function readStreamToUint8Array(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength > 0) {
      const local = copyBytes(value);
      chunks.push(local);
      total += local.byteLength;
    }
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

async function compressPayloadBytes(jsonBytes: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'function') {
    try {
      const cs = new CompressionStream('gzip');
      const writer = cs.writable.getWriter();
      const writePromise = writer.write(jsonBytes as unknown as BufferSource).then(() => writer.close());
      const [compressed] = await Promise.all([readStreamToUint8Array(cs.readable), writePromise]);
      if (compressed.byteLength + 1 < jsonBytes.byteLength) {
        const out = new Uint8Array(compressed.byteLength + 1);
        out[0] = PAYLOAD_FORMAT_GZIP;
        out.set(compressed, 1);
        return out;
      }
    } catch {
      // Fall back to uncompressed envelope if CompressionStream fails.
    }
  }
  const out = new Uint8Array(jsonBytes.byteLength + 1);
  out[0] = PAYLOAD_FORMAT_RAW;
  out.set(jsonBytes, 1);
  return out;
}

async function decompressPayloadBytes(rawBuffer: ArrayBuffer): Promise<string> {
  // Copy out of any Firefox Xray-wrapped ArrayBuffer into current compartment first.
  const bytes = copyBytes(new Uint8Array(rawBuffer));
  if (bytes.byteLength === 0) {
    throw new Error('Decrypted payload is empty.');
  }

  const marker = bytes[0];
  let jsonBytes: Uint8Array;

  if (marker === PAYLOAD_FORMAT_GZIP) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream is unavailable to read gzip sync payload.');
    }
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    const compressed = bytes.slice(1);
    const writePromise = writer.write(compressed as unknown as BufferSource).then(() => writer.close());
    [jsonBytes] = await Promise.all([readStreamToUint8Array(ds.readable), writePromise]);
  } else if (marker === PAYLOAD_FORMAT_RAW) {
    jsonBytes = bytes.slice(1);
  } else if (marker === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream === 'function') {
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    const writePromise = writer.write(bytes as unknown as BufferSource).then(() => writer.close());
    [jsonBytes] = await Promise.all([readStreamToUint8Array(ds.readable), writePromise]);
  } else {
    // Legacy uncompressed UTF-8 JSON (starts with '{' = 0x7b).
    jsonBytes = bytes;
  }

  return new TextDecoder().decode(jsonBytes);
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is not available in this context.');
  }
  return subtle;
}

function bytesToBase64(bytes: Uint8Array): string {
  // Firefox content scripts see crypto.subtle through an Xray wrapper, where
  // .subarray/.slice on page-realm views throw. Copy into this compartment
  // first; the views taken from the copy are safe.
  const local = copyBytes(bytes);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < local.length; offset += chunkSize) {
    const chunk = local.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Derives an ephemeral AES-GCM-256 CryptoKey from a user passphrase via
 * PBKDF2 (SHA-256, 310k iterations). The account identifier hash doubles as
 * the salt, binding keys to a single workspace partition. The resulting key
 * lives exclusively in transient memory and must never be persisted.
 */
export async function deriveWorkspaceKey(passphrase: string, saltHex: string): Promise<CryptoKey> {
  const subtle = getSubtle();
  const encoder = new TextEncoder();
  debugLog(`deriveWorkspaceKey: attempt (salt length: ${saltHex?.length ?? 'invalid'}, passphrase present: ${passphrase?.length > 0})`);

  const baseKey = await subtle.importKey(
    'raw',
    encoder.encode(passphrase) as unknown as BufferSource,
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: encoder.encode(saltHex) as unknown as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    baseKey,
    { name: 'AES-GCM', length: AES_GCM_KEY_LENGTH },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Serializes the unified workspace payload to JSON, encrypts it with AES-GCM
 * using a fresh 12-byte random IV, and returns Base64-encoded ciphertext and
 * IV. Only ciphertext ever leaves the browser (zero-knowledge guarantee).
 */
export async function encryptWorkspace(
  payload: WorkspacePayload,
  key: CryptoKey,
  header: Uint8Array = new Uint8Array(0)
): Promise<{ ciphertext: string; iv: string }> {
  const subtle = getSubtle();
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTE_LENGTH));
  const jsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  const plaintext = await compressPayloadBytes(jsonBytes);

  try {
    const buffer = await subtle.encrypt(
      { name: 'AES-GCM', iv: iv as unknown as BufferSource },
      key,
      plaintext as unknown as BufferSource
    );
    const ciphertext = bytesToBase64(withHeader(header, buffer));
    if (ciphertext.length > MAX_SYNC_CIPHERTEXT_BYTES) {
      throw new PayloadTooLargeError(ciphertext.length);
    }
    debugLog(
      `encryptWorkspace: success (raw: ${jsonBytes.byteLength}B, packed: ${plaintext.byteLength}B, b64: ${ciphertext.length}B, version: ${payload.version})`
    );
    return {
      ciphertext,
      iv: bytesToBase64(iv)
    };
  } catch (error) {
    console.error('[gemini-projects] encryptWorkspace failed', error);
    throw error;
  }
}

/**
 * Decrypts a Base64 AES-GCM envelope and re-validates the JSON structure via
 * the workspace Zod schema, guaranteeing no corrupted partial objects are ever
 * surfaced. Throws a DOMException on authentication failure (wrong passphrase
 * or tampered ciphertext tag).
 */
export async function decryptWorkspace(
  ciphertextB64: string,
  ivB64: string,
  key: CryptoKey
): Promise<WorkspacePayload> {
  const subtle = getSubtle();
  try {
    const buffer = await subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(ivB64) as unknown as BufferSource },
      key,
      base64ToBytes(ciphertextB64) as unknown as BufferSource
    );

    const json = await decompressPayloadBytes(buffer);
    const raw = JSON.parse(json) as unknown;
    debugLog('decryptWorkspace: success (payload decrypted and validated)');
    return parseWorkspace(raw);
  } catch (error) {
    console.error('[gemini-projects] decryptWorkspace failed (wrong passphrase, corrupted payload, or schema mismatch)', error);
    throw error;
  }
}

/* ------------------------------------------------------------------ *
 * Passphrase keys for server data and backup files
 * ------------------------------------------------------------------ */

export class UnsupportedEncryptionError extends Error {
  constructor() {
    super('The encrypted data asks for settings outside the supported range.');
    this.name = 'UnsupportedEncryptionError';
  }
}

interface FormatHeader {
  rounds: number;
  salt: Uint8Array;
}

function readHeader(bytes: Uint8Array): FormatHeader | null {
  if (bytes.byteLength <= HEADER_BYTES) return null;
  if (FORMAT_MARKER.some((value, index) => bytes[index] !== value)) return null;
  const rounds = new DataView(bytes.buffer, bytes.byteOffset).getUint32(FORMAT_MARKER.length);
  return { rounds, salt: bytes.slice(FORMAT_MARKER.length + 4, HEADER_BYTES) };
}

function buildHeader(salt: Uint8Array, rounds: number): Uint8Array {
  const header = new Uint8Array(HEADER_BYTES);
  header.set(FORMAT_MARKER);
  new DataView(header.buffer).setUint32(FORMAT_MARKER.length, rounds);
  header.set(salt, FORMAT_MARKER.length + 4);
  return header;
}

function withHeader(header: Uint8Array, encrypted: ArrayBuffer): Uint8Array {
  const body = copyBytes(new Uint8Array(encrypted));
  const out = new Uint8Array(header.byteLength + body.byteLength);
  out.set(header);
  out.set(body, header.byteLength);
  return out;
}

const isSupportedRounds = (rounds: number): boolean => rounds >= MIN_KDF_ROUNDS && rounds <= MAX_KDF_ROUNDS;

async function importPassphrase(passphrase: string): Promise<CryptoKey> {
  return getSubtle().importKey(
    'raw',
    new TextEncoder().encode(passphrase) as unknown as BufferSource,
    'PBKDF2',
    false,
    ['deriveKey']
  );
}

function deriveAesKey(base: CryptoKey, salt: Uint8Array, rounds: number): Promise<CryptoKey> {
  return getSubtle().deriveKey(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations: rounds, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: AES_GCM_KEY_LENGTH },
    false,
    ['encrypt', 'decrypt']
  );
}

/** Salt and round count used to write an account's data. The salt is not secret. */
export interface KdfParams {
  salt: string;
  rounds: number;
}

export interface KdfStore {
  load(): Promise<KdfParams | null>;
  save(params: KdfParams): Promise<void>;
}

/** Whether data is in the `GPS2` format with supported settings. */
export function isCurrentFormat(ciphertextB64: string): boolean {
  const header = readHeader(base64ToBytes(ciphertextB64.slice(0, 48)));
  return header !== null && isSupportedRounds(header.rounds);
}

/**
 * One passphrase for one account's server data. It keeps the passphrase only
 * as a non-extractable key and derives an AES key per salt and round count,
 * each of them once. Without an account hash only the `GPS2` format can be read.
 */
export class SyncKey {
  private derived = new Map<string, Promise<CryptoKey>>();
  private ready = new Set<string>();
  /** What this key writes with; taken from the data once it has been read. */
  private params: KdfParams | null = null;

  private constructor(
    private base: CryptoKey,
    private accountHash?: string,
    private store?: KdfStore
  ) {}

  static async create(passphrase: string, accountHash?: string, store?: KdfStore): Promise<SyncKey> {
    return new SyncKey(await importPassphrase(passphrase), accountHash, store);
  }

  /** The settings of the last read or write. */
  get kdfParams(): KdfParams | null {
    return this.params;
  }

  private async remember(params: KdfParams): Promise<void> {
    this.params = params;
    await this.store?.save(params);
  }

  private cached(id: string, salt: Uint8Array, rounds: number): Promise<CryptoKey> {
    let key = this.derived.get(id);
    if (!key) {
      key = deriveAesKey(this.base, salt, rounds);
      this.derived.set(id, key);
      key.then(() => this.ready.add(id), () => this.derived.delete(id));
    }
    return key;
  }

  /** The old format: the account hash is the salt, with a fixed round count. */
  private legacy(): Promise<CryptoKey> {
    if (!this.accountHash) return Promise.reject(new UnsupportedEncryptionError());
    return this.cached('legacy', new TextEncoder().encode(this.accountHash), PBKDF2_ITERATIONS);
  }

  private forHeader({ salt, rounds }: FormatHeader): Promise<CryptoKey> {
    return this.cached(`${bytesToBase64(salt)}:${rounds}`, salt, rounds);
  }

  /** False while reading this data, or writing, still needs a key derivation. */
  isReady(ciphertextB64?: string): boolean {
    if (!ciphertextB64) {
      return this.params !== null && this.ready.has(`${this.params.salt}:${this.params.rounds}`);
    }
    const header = readHeader(base64ToBytes(ciphertextB64.slice(0, 48)));
    return this.ready.has(header ? `${bytesToBase64(header.salt)}:${header.rounds}` : 'legacy');
  }

  private async open(ciphertextB64: string, ivB64: string): Promise<ArrayBuffer> {
    const bytes = base64ToBytes(ciphertextB64);
    const iv = base64ToBytes(ivB64) as unknown as BufferSource;
    const decrypt = async (key: CryptoKey, data: Uint8Array) =>
      getSubtle().decrypt({ name: 'AES-GCM', iv }, key, data as unknown as BufferSource);

    const header = readHeader(bytes);
    if (!header) return decrypt(await this.legacy(), bytes);

    let failure: unknown = new UnsupportedEncryptionError();
    if (isSupportedRounds(header.rounds)) {
      try {
        const plain = await decrypt(await this.forHeader(header), bytes.slice(HEADER_BYTES));
        // Other devices write with the salt of the data they downloaded.
        await this.remember({ salt: bytesToBase64(header.salt), rounds: header.rounds });
        return plain;
      } catch (error) {
        failure = error;
      }
    }
    // Old data can begin with the marker by chance.
    try {
      return await decrypt(await this.legacy(), bytes);
    } catch {
      throw failure;
    }
  }

  async decrypt(ciphertextB64: string, ivB64: string): Promise<WorkspacePayload> {
    try {
      const json = await decompressPayloadBytes(await this.open(ciphertextB64, ivB64));
      return parseWorkspace(JSON.parse(json) as unknown);
    } catch (error) {
      console.error('[gemini-projects] decrypt failed (wrong passphrase, corrupted payload, or schema mismatch)', error);
      throw error;
    }
  }

  /** Whether the passphrase opens this data. */
  async verifies(ciphertextB64: string, ivB64: string): Promise<boolean> {
    try {
      await this.open(ciphertextB64, ivB64);
      return true;
    } catch {
      return false;
    }
  }

  /** Writes the `GPS2` format with the account's salt, creating one if there is none. */
  async encrypt(payload: WorkspacePayload): Promise<{ ciphertext: string; iv: string }> {
    const known = (await this.store?.load()) ?? this.params;
    const params: KdfParams = {
      salt: known?.salt ?? randomBase64(KDF_SALT_BYTES),
      rounds: Math.min(MAX_KDF_ROUNDS, Math.max(known?.rounds ?? 0, DEFAULT_KDF_ROUNDS))
    };
    await this.remember(params);
    const header = { salt: base64ToBytes(params.salt), rounds: params.rounds };
    return encryptWorkspace(payload, await this.forHeader(header), buildHeader(header.salt, header.rounds));
  }

  /** Decrypts `GPS2` data that is not a workspace, e.g. a backup file. */
  async decryptText(ciphertextB64: string, ivB64: string): Promise<string> {
    return decompressPayloadBytes(await this.open(ciphertextB64, ivB64));
  }
}

/** Encrypts a text in the `GPS2` format with a new random salt. */
export async function encryptTextWithPassphrase(
  text: string,
  passphrase: string
): Promise<{ ciphertext: string; iv: string }> {
  const salt = crypto.getRandomValues(new Uint8Array(KDF_SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTE_LENGTH));
  const key = await deriveAesKey(await importPassphrase(passphrase), salt, DEFAULT_KDF_ROUNDS);
  const plaintext = await compressPayloadBytes(new TextEncoder().encode(text));
  const buffer = await getSubtle().encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    plaintext as unknown as BufferSource
  );
  return {
    ciphertext: bytesToBase64(withHeader(buildHeader(salt, DEFAULT_KDF_ROUNDS), buffer)),
    iv: bytesToBase64(iv)
  };
}

/** 20 characters without look-alikes (about 99 bits), in groups of four. */
export function generatePassphrase(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < 20) {
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
      if (byte < limit && out.length < 20) out += alphabet[byte % alphabet.length];
    }
  }
  return out.match(/.{4}/g)!.join('-');
}

/* ------------------------------------------------------------------ *
 * Local vault primitives (zero-knowledge storage at rest)
 * ------------------------------------------------------------------ */

/** 128-bit random salt for the per-account local vault KDF. */
export const VAULT_SALT_BYTES = 16;
/** Fixed plaintext used to verify a derived vault key without touching data. */
export const VAULT_CHECK_PLAINTEXT = 'gp-vault-check-v3';

export function randomBase64(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return bytesToBase64(bytes);
}

export function base64ToUint8Array(value: string): Uint8Array {
  return base64ToBytes(value);
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}

/** Derives the local vault AES-GCM-256 key from an arbitrary secret + salt. */
export async function deriveVaultKey(secret: string, saltB64: string): Promise<CryptoKey> {
  return deriveWorkspaceKey(secret, saltB64);
}

/** Encrypts a UTF-8 string under the given key with a fresh IV. */
export async function encryptString(
  plaintext: string,
  key: CryptoKey
): Promise<{ ciphertext: string; iv: string }> {
  const subtle = getSubtle();
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTE_LENGTH));
  const buffer = await subtle.encrypt(
    { name: 'AES-GCM', iv: iv as unknown as BufferSource },
    key,
    new TextEncoder().encode(plaintext) as unknown as BufferSource
  );
  return {
    ciphertext: bytesToBase64(new Uint8Array(buffer)),
    iv: bytesToBase64(iv)
  };
}

/** Decrypts a Base64 AES-GCM envelope back into a UTF-8 string. */
export async function decryptString(
  ciphertextB64: string,
  ivB64: string,
  key: CryptoKey
): Promise<string> {
  const subtle = getSubtle();
  const buffer = await subtle.decrypt(
    { name: 'AES-GCM', iv: base64ToBytes(ivB64) as unknown as BufferSource },
    key,
    base64ToBytes(ciphertextB64) as unknown as BufferSource
  );
  return new TextDecoder().decode(buffer);
}
