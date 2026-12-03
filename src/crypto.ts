// Real Web Crypto API E2EE primitives for CY-CHATS:
// - RSA-OAEP-2048 identity keypair
// - PBKDF2-SHA256 (>= 210,000 iterations, random 16-byte salt) + AES-256-GCM private key wrapping
// - Canonical SHA-256 public JWK fingerprint (single formatting path — fixes Defect A.1)
// - Deterministic 60-digit symmetric safety numbers (12 x 5 digits — Part C4)
// - Per-message AES-256-GCM key + RSA-OAEP-2048 wrapping (Part C5)

export const PBKDF2_MIN_ITERATIONS = 210_000;

export interface WrappedPrivateKeyBundle {
  iv: string;
  ct: string;
  salt: string;
  iter: number;
}

export interface CanonicalRsaPublicJwk {
  alg: string;
  e: string;
  kty: 'RSA';
  n: string;
}

export interface EncryptedMessagePayload {
  to_user_id: string;
  iv: string;
  wrapped_key: string;
  sender_wrapped_key: string;
  ciphertext: string;
  tag: string;
  recipient_fingerprint: string;
  char_length: number;
  media_blob_id?: string;
}

export class UndecryptableMessageError extends Error {
  constructor(message = 'Encrypted to a key this device no longer holds') {
    super(message);
    this.name = 'UndecryptableMessageError';
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.trim();
  const bin = atob(cleaned);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

export function canonicalizePublicJwk(jwk: JsonWebKey | CanonicalRsaPublicJwk): string {
  if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e) {
    throw new Error('Invalid RSA public JWK.');
  }
  // Strict canonical key ordering: alg, e, kty, n
  return JSON.stringify({
    alg: jwk.alg || 'RSA-OAEP-256',
    e: String(jwk.e),
    kty: 'RSA',
    n: String(jwk.n),
  });
}

// Single authoritative fingerprint renderer (fixes Defect A.1 — never append literals)
export async function computeFingerprint(jwk: JsonWebKey | CanonicalRsaPublicJwk): Promise<string> {
  const canonical = canonicalizePublicJwk(jwk);
  const encoded = new TextEncoder().encode(canonical);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', toArrayBuffer(encoded)));
  let hex = '';
  for (let i = 0; i < 16; i++) {
    hex += digest[i].toString(16).padStart(2, '0').toUpperCase();
  }
  const groups: string[] = [];
  for (let i = 0; i < 32; i += 4) {
    groups.push(hex.slice(i, i + 4));
  }
  return groups.join('-');
}

// Deterministic 60-digit (12 x 5-digit) safety number over user IDs + canonical JWKs (no emails)
export async function computeSafetyNumber(
  userIdA: string,
  jwkA: JsonWebKey | CanonicalRsaPublicJwk,
  userIdB: string,
  jwkB: JsonWebKey | CanonicalRsaPublicJwk
): Promise<string> {
  const entryA = `${userIdA.toLowerCase().trim()}\0${canonicalizePublicJwk(jwkA)}`;
  const entryB = `${userIdB.toLowerCase().trim()}\0${canonicalizePublicJwk(jwkB)}`;
  const [first, second] = entryA <= entryB ? [entryA, entryB] : [entryB, entryA];

  const enc = new TextEncoder();
  const d0 = new Uint8Array(
    await crypto.subtle.digest('SHA-256', toArrayBuffer(enc.encode(`CY-CHATS-SAFETY-V1:0:${first}|${second}`)))
  );
  const d1 = new Uint8Array(
    await crypto.subtle.digest('SHA-256', toArrayBuffer(enc.encode(`CY-CHATS-SAFETY-V1:1:${first}|${second}`)))
  );

  const combined = new Uint8Array(64);
  combined.set(d0, 0);
  combined.set(d1, 32);

  const groups: string[] = [];
  for (let g = 0; g < 12; g++) {
    const off = g * 5;
    // 40-bit unsigned big-endian integer mod 100000 -> 5 digits
    const val =
      combined[off] * 0x100000000 +
      ((combined[off + 1] << 24) >>> 0) +
      (combined[off + 2] << 16) +
      (combined[off + 3] << 8) +
      combined[off + 4];
    groups.push(String(val % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

// Deterministic 60-digit Call SAS over both peers' DTLS certificate fingerprints ordered by user_id (Part D)
export async function computeDtlsCallSas(
  userIdA: string,
  dtlsFingerprintA: string,
  userIdB: string,
  dtlsFingerprintB: string
): Promise<string> {
  const normFp = (fp: string) =>
    fp
      .trim()
      .replace(/^a=fingerprint:/i, '')
      .toUpperCase()
      .replace(/\s+/g, ' ');
  const idA = userIdA.toLowerCase().trim();
  const idB = userIdB.toLowerCase().trim();
  const pairA = `${idA}\0${normFp(dtlsFingerprintA)}`;
  const pairB = `${idB}\0${normFp(dtlsFingerprintB)}`;
  const [first, second] = idA <= idB ? [pairA, pairB] : [pairB, pairA];

  const enc = new TextEncoder();
  const d0 = new Uint8Array(
    await crypto.subtle.digest('SHA-256', toArrayBuffer(enc.encode(`CY-CHATS-DTLS-SAS-V1:0:${first}|${second}`)))
  );
  const d1 = new Uint8Array(
    await crypto.subtle.digest('SHA-256', toArrayBuffer(enc.encode(`CY-CHATS-DTLS-SAS-V1:1:${first}|${second}`)))
  );
  const combined = new Uint8Array(64);
  combined.set(d0, 0);
  combined.set(d1, 32);

  const groups: string[] = [];
  for (let g = 0; g < 12; g++) {
    const off = g * 5;
    const val =
      combined[off] * 0x100000000 +
      ((combined[off + 1] << 24) >>> 0) +
      (combined[off + 2] << 16) +
      (combined[off + 3] << 8) +
      combined[off + 4];
    groups.push(String(val % 100000).padStart(5, '0'));
  }
  return groups.join(' ');
}

async function deriveWrappingKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(new TextEncoder().encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toArrayBuffer(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function generateAndWrapIdentityKeys(passphrase: string): Promise<{
  publicJwk: CanonicalRsaPublicJwk;
  wrappedPrivateKey: WrappedPrivateKeyBundle;
  privateKey: CryptoKey;
  fingerprint: string;
}> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['encrypt', 'decrypt']
  );

  const exportedPub = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const publicJwk: CanonicalRsaPublicJwk = {
    alg: 'RSA-OAEP-256',
    e: String(exportedPub.e),
    kty: 'RSA',
    n: String(exportedPub.n),
  };

  const pkcs8Buf = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const iter = PBKDF2_MIN_ITERATIONS;

  const wrappingKey = await deriveWrappingKey(passphrase, salt, iter);
  const encryptedPkcs8 = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, wrappingKey, toArrayBuffer(pkcs8Buf))
  );

  // Re-import private key as non-extractable so it cannot be exported from memory
  const nonExtractablePriv = await crypto.subtle.importKey(
    'pkcs8',
    toArrayBuffer(pkcs8Buf),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['decrypt']
  );
  pkcs8Buf.fill(0);

  const fingerprint = await computeFingerprint(publicJwk);
  return {
    publicJwk,
    wrappedPrivateKey: {
      iv: bytesToBase64(iv),
      ct: bytesToBase64(encryptedPkcs8),
      salt: bytesToBase64(salt),
      iter,
    },
    privateKey: nonExtractablePriv,
    fingerprint,
  };
}

export async function unwrapPrivateKey(
  bundle: WrappedPrivateKeyBundle,
  passphrase: string
): Promise<CryptoKey> {
  if (!bundle || !bundle.iv || !bundle.ct || !bundle.salt || !bundle.iter) {
    throw new Error('Encrypted key bundle is missing or corrupted.');
  }
  const salt = base64ToBytes(bundle.salt);
  const iv = base64ToBytes(bundle.iv);
  const ct = base64ToBytes(bundle.ct);
  const wrappingKey = await deriveWrappingKey(passphrase, salt, Number(bundle.iter));

  // Throws OperationError (AES-GCM tag failure) if passphrase is wrong
  const pkcs8Plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, wrappingKey, toArrayBuffer(ct))
  );

  try {
    return await crypto.subtle.importKey(
      'pkcs8',
      toArrayBuffer(pkcs8Plain),
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['decrypt']
    );
  } finally {
    pkcs8Plain.fill(0);
  }
}

async function importRsaPublicEncryptKey(jwk: JsonWebKey | CanonicalRsaPublicJwk): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'jwk',
    {
      kty: 'RSA',
      n: String(jwk.n),
      e: String(jwk.e),
      alg: 'RSA-OAEP-256',
      ext: true,
    },
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt']
  );
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function truncateToUtf8Bytes(text: string, maxBytes = 2000): string {
  const enc = new TextEncoder();
  if (enc.encode(text).byteLength <= maxBytes) return text;

  // Iterate grapheme clusters when supported (else Unicode code points) so surrogate pairs & ZWJ emojis never split
  const Seg = (Intl as any)?.Segmenter;
  const units: string[] = Seg
    ? Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(text), (s: any) => s.segment)
    : Array.from(text);

  let out = '';
  let used = 0;
  for (const unit of units) {
    const b = enc.encode(unit).byteLength;
    if (used + b > maxBytes) break;
    out += unit;
    used += b;
  }
  return out;
}

export async function encryptMessageEnvelope(
  plaintext: string,
  recipientUserId: string,
  recipientPublicJwk: CanonicalRsaPublicJwk,
  senderPublicJwk: CanonicalRsaPublicJwk,
  options: { maxEnvelopeBytes?: number; reportedTextBytes?: number; mediaBlobId?: string } = {}
): Promise<EncryptedMessagePayload> {
  const encodedMsg = new TextEncoder().encode(plaintext);
  if (encodedMsg.byteLength === 0) {
    throw new Error('Message cannot be empty.');
  }
  const maxAllowed = options.maxEnvelopeBytes ?? 2000;
  if (encodedMsg.byteLength > maxAllowed) {
    throw new Error('Message exceeds the 2,000-byte limit.');
  }

  const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encryptedWithTag = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 }, aesKey, toArrayBuffer(encodedMsg))
  );

  const ciphertextBytes = encryptedWithTag.slice(0, encryptedWithTag.byteLength - 16);
  const tagBytes = encryptedWithTag.slice(encryptedWithTag.byteLength - 16);

  const rawAesBytes = new Uint8Array(await crypto.subtle.exportKey('raw', aesKey));
  try {
    const [recipPubKey, senderPubKey, recipFp] = await Promise.all([
      importRsaPublicEncryptKey(recipientPublicJwk),
      importRsaPublicEncryptKey(senderPublicJwk),
      computeFingerprint(recipientPublicJwk),
    ]);

    const [wrappedForRecipient, wrappedForSender] = await Promise.all([
      crypto.subtle.encrypt({ name: 'RSA-OAEP' }, recipPubKey, toArrayBuffer(rawAesBytes)),
      crypto.subtle.encrypt({ name: 'RSA-OAEP' }, senderPubKey, toArrayBuffer(rawAesBytes)),
    ]);

    const reportedBytes = options.reportedTextBytes ?? Math.min(2000, encodedMsg.byteLength);
    return {
      to_user_id: recipientUserId.trim(),
      iv: bytesToBase64(iv),
      wrapped_key: bytesToBase64(new Uint8Array(wrappedForRecipient)),
      sender_wrapped_key: bytesToBase64(new Uint8Array(wrappedForSender)),
      ciphertext: bytesToBase64(ciphertextBytes),
      tag: bytesToBase64(tagBytes),
      recipient_fingerprint: recipFp,
      char_length: reportedBytes,
      ...(options.mediaBlobId ? { media_blob_id: options.mediaBlobId } : {}),
    };
  } finally {
    rawAesBytes.fill(0);
  }
}

export interface EncryptedAttachmentMeta {
  blob_id: string;
  mime: string;
  name: string;
  size: number;
  file_key: string;
  file_iv: string;
}

export async function encryptBinaryMediaFile(file: File): Promise<{
  ciphertextB64: string;
  fileKeyB64: string;
  fileIvB64: string;
}> {
  if (!file.type.startsWith('image/') && !file.type.startsWith('video/')) {
    throw new Error('Only image and video attachments are supported.');
  }
  if (file.size > 3 * 1024 * 1024) {
    throw new Error('Attachment must be 3 MB or smaller.');
  }

  const plainBytes = new Uint8Array(await file.arrayBuffer());
  const fileKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const fileIv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(fileIv), tagLength: 128 },
      fileKey,
      toArrayBuffer(plainBytes)
    )
  );
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', fileKey));
  try {
    return {
      ciphertextB64: bytesToBase64(encrypted),
      fileKeyB64: bytesToBase64(rawKey),
      fileIvB64: bytesToBase64(fileIv),
    };
  } finally {
    rawKey.fill(0);
  }
}

export async function decryptBinaryMediaBlob(
  ciphertextB64: string,
  fileKeyB64: string,
  fileIvB64: string,
  mimeType: string
): Promise<Blob> {
  const rawKey = base64ToBytes(fileKeyB64);
  try {
    const aesKey = await crypto.subtle.importKey('raw', toArrayBuffer(rawKey), { name: 'AES-GCM' }, false, ['decrypt']);
    const iv = base64ToBytes(fileIvB64);
    const enc = base64ToBytes(ciphertextB64);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 },
      aesKey,
      toArrayBuffer(enc)
    );
    const safeMime =
      mimeType.startsWith('image/') || mimeType.startsWith('video/')
        ? mimeType
        : 'application/octet-stream';
    return new Blob([plainBuf], { type: safeMime });
  } finally {
    rawKey.fill(0);
  }
}

export async function encryptCallSignalEnvelope(
  jsonString: string,
  recipientPublicJwk: CanonicalRsaPublicJwk
): Promise<{ iv: string; wrapped_key: string; ciphertext: string; tag: string }> {
  const aesKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(jsonString);
  const encryptedWithTag = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 }, aesKey, toArrayBuffer(encoded))
  );
  const ct = encryptedWithTag.slice(0, encryptedWithTag.byteLength - 16);
  const tag = encryptedWithTag.slice(encryptedWithTag.byteLength - 16);
  const rawAes = new Uint8Array(await crypto.subtle.exportKey('raw', aesKey));
  try {
    const pub = await importRsaPublicEncryptKey(recipientPublicJwk);
    const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, toArrayBuffer(rawAes));
    return {
      iv: bytesToBase64(iv),
      wrapped_key: bytesToBase64(new Uint8Array(wrapped)),
      ciphertext: bytesToBase64(ct),
      tag: bytesToBase64(tag),
    };
  } finally {
    rawAes.fill(0);
  }
}

export async function decryptCallSignalEnvelope(
  signal: { iv: string; wrapped_key: string; ciphertext: string; tag: string },
  privateKey: CryptoKey
): Promise<string> {
  const wrapped = base64ToBytes(signal.wrapped_key);
  const rawAes = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, toArrayBuffer(wrapped))
  );
  try {
    const aesKey = await crypto.subtle.importKey('raw', toArrayBuffer(rawAes), { name: 'AES-GCM' }, false, ['decrypt']);
    const iv = base64ToBytes(signal.iv);
    const ct = base64ToBytes(signal.ciphertext);
    const tag = base64ToBytes(signal.tag);
    const combined = new Uint8Array(ct.byteLength + tag.byteLength);
    combined.set(ct, 0);
    combined.set(tag, ct.byteLength);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 },
      aesKey,
      toArrayBuffer(combined)
    );
    return new TextDecoder().decode(plainBuf);
  } finally {
    rawAes.fill(0);
  }
}

export interface MessageReactionSummary {
  emoji: string;
  count: number;
  reacted_by_me: boolean;
  users: string[];
}

export interface StoredMessageRecord {
  id: string;
  sender_id: string;
  sender_username?: string;
  sender_name: string;
  recipient_id: string;
  recipient_username?: string;
  recipient_name: string;
  iv: string;
  wrapped_key: string;
  sender_wrapped_key?: string | null;
  ciphertext: string;
  tag?: string | null;
  created_at: string;
  edited_at?: string | null;
  archived?: boolean;
  reactions?: MessageReactionSummary[];
}

export async function decryptMessageEnvelope(
  record: StoredMessageRecord,
  privateKey: CryptoKey,
  useSenderEnvelope: boolean
): Promise<string> {
  const wrappedB64 = useSenderEnvelope ? record.sender_wrapped_key : record.wrapped_key;
  if (!wrappedB64) {
    throw new UndecryptableMessageError();
  }

  let rawAes: Uint8Array;
  try {
    const wrappedBytes = base64ToBytes(wrappedB64);
    rawAes = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, toArrayBuffer(wrappedBytes))
    );
  } catch {
    throw new UndecryptableMessageError();
  }

  try {
    const aesKey = await crypto.subtle.importKey('raw', toArrayBuffer(rawAes), { name: 'AES-GCM' }, false, ['decrypt']);
    const iv = base64ToBytes(record.iv);
    const ct = base64ToBytes(record.ciphertext);
    let combined: Uint8Array;
    if (record.tag) {
      const tag = base64ToBytes(record.tag);
      combined = new Uint8Array(ct.byteLength + tag.byteLength);
      combined.set(ct, 0);
      combined.set(tag, ct.byteLength);
    } else {
      combined = ct;
    }

    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 },
      aesKey,
      toArrayBuffer(combined)
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new UndecryptableMessageError();
  } finally {
    rawAes.fill(0);
  }
}

// Live Web Crypto AEAD Tamper Simulator for Security Inspector (Screen 14)
export interface LiveTamperFixture {
  key: CryptoKey;
  iv: Uint8Array;
  originalBase64: string;
}

export async function createLiveTamperFixture(): Promise<LiveTamperFixture> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sample = new TextEncoder().encode('CY-CHATS authenticated encryption integrity check.');
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv), tagLength: 128 }, key, toArrayBuffer(sample))
  );
  return {
    key,
    iv,
    originalBase64: bytesToBase64(ct),
  };
}

export async function verifyLiveTamperCiphertext(
  fixture: LiveTamperFixture,
  candidateBase64: string
): Promise<{ valid: boolean; plaintext?: string }> {
  try {
    const bytes = base64ToBytes(candidateBase64);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toArrayBuffer(fixture.iv), tagLength: 128 },
      fixture.key,
      toArrayBuffer(bytes)
    );
    return { valid: true, plaintext: new TextDecoder().decode(decrypted) };
  } catch {
    return { valid: false };
  }
}
