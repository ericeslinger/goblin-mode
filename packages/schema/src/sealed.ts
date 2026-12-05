// Sealed note text (note encryption step 1, Eric, 2026-11-12; DESIGN.md,
// "Note encryption"). A sealed value is still a string, kept in the same
// field as the plain text it replaces (`body`, `title`), and says for
// itself that it is sealed: a private-use sentinel, a version tag, then
// base64url(nonce || ciphertext || tag) of AES-256-GCM. Plain and sealed
// values coexist, so a migration can go note by note and field by field.
//
// This module is the format alone; `sealed-note.ts` says which fields of
// a note document hold sealed text, and in which form a write keeps them.
//
// Synchronous on purpose: notes flow through signals and computeds in
// the app and through many store helpers on the server, and WebCrypto's
// AES-GCM is async only. @noble/ciphers (audited, no dependencies) gives
// a synchronous AES-GCM whose output is the standard one, so WebCrypto or
// any other AES-GCM can open what this seals (sealed.spec.ts checks it).
import { gcm } from '@noble/ciphers/aes.js';
import { hkdfSha256, hmacSha256 } from './sha256';

/**
 * Starts every sealed value: U+E000, the first private-use code point.
 * It has no glyph and no keyboard makes it, so ordinary typed or pasted
 * text does not start with it followed by a version tag.
 */
export const SEAL_SENTINEL = '\uE000';
/** The current format: AES-256-GCM, 12-byte nonce, 16-byte tag. */
export const SEAL_VERSION = 'mg1';
const PREFIX_V1 = '\uE000mg1.'; // SEAL_SENTINEL, SEAL_VERSION, a dot
/** The sentinel and any version tag, `mg` then digits then a dot. */
const SEALED_SHAPE = /^\uE000mg[0-9]+\./;

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/**
 * The note fields that may hold sealed text, each by the name its
 * authenticated data binds, so a value sealed for one field never opens
 * as another. A history version of a note's body is sealed as `body`:
 * the authenticated data names the note and the field, not the document
 * path, so a copy under `notes/{id}/history/{v}` opens with the note's
 * own aad.
 *
 * `body` and `title` since step 1 (2026-11-12); the rest since step 3d
 * (2026-11-13). `source.text` is the nested `text` of a note's `source`
 * map, named by its path. `synonyms` is a list: each element is a sealed
 * string of its own under the field's aad, which binds the field and not
 * the element's place, so a list reordered, or with a name taken out,
 * still opens (SEALED_LIST_FIELDS).
 */
export const SEALED_FIELDS = [
  'body',
  'title',
  'synonyms',
  'instructions',
  'sendAsk',
  'sendOutcome',
  'importError',
  'source.text',
] as const;
export type SealedField = (typeof SEALED_FIELDS)[number];

/**
 * The sealed fields that hold a list, each element sealed on its own.
 * An element's aad is the field's, without its position: the other
 * names are a set to the garden (any one of them reaches the note), so
 * their order means nothing, and binding it would mean sealing every
 * later name again when one is taken out. An element still cannot move
 * to another note, another field or another user and open.
 */
export const SEALED_LIST_FIELDS = ['synonyms'] as const satisfies readonly SealedField[];
export type SealedListField = (typeof SEALED_LIST_FIELDS)[number];

/** Whether `field` holds a list of sealed strings rather than one. */
export function isSealedListField(field: SealedField): field is SealedListField {
  return (SEALED_LIST_FIELDS as readonly string[]).includes(field);
}

export type SealErrorCode =
  /** Starts like a sealed value but is not one: bad base64url, too short. */
  | 'malformed'
  /** A version tag this build does not know. */
  | 'unknown-version'
  /** Did not authenticate: wrong key, wrong aad, or tampered with. */
  | 'failed'
  /** `sealText` was handed a value that is already sealed. */
  | 'already-sealed'
  /** `openSealedText` was handed plain text. */
  | 'not-sealed';

/** Why a value could not be sealed or opened. Never holds key or text. */
export class SealError extends Error {
  override readonly name = 'SealError';
  constructor(
    readonly code: SealErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Each key's bytes, out of reach of anything outside this module. */
const keyBytes = /* @__PURE__ */ new WeakMap<DataKey, Uint8Array>();

/**
 * A user's 256-bit data key. Opaque so it cannot be logged or serialized
 * by accident; `exportDataKey` gives the raw bytes, for wrapping. Made
 * with `newDataKey` or `importDataKey`.
 */
export class DataKey {
  declare private readonly brand: never;
  toString(): string {
    return '[DataKey]';
  }
  toJSON(): string {
    return '[DataKey]';
  }
}

function bytesOf(key: DataKey): Uint8Array {
  const bytes = keyBytes.get(key);
  if (!bytes) throw new TypeError('not a data key');
  return bytes;
}

/** A fresh random data key, from the platform CSPRNG. */
export function newDataKey(): DataKey {
  const key = new DataKey();
  keyBytes.set(key, randomBytes(KEY_BYTES));
  return key;
}

/** The key's 32 raw bytes (a copy), to wrap with whatever holds keys. */
export function exportDataKey(key: DataKey): Uint8Array<ArrayBuffer> {
  return bytesOf(key).slice();
}

/** A data key from 32 raw bytes, as unwrapped. Throws on any other length. */
export function importDataKey(bytes: Uint8Array): DataKey {
  if (!(bytes instanceof Uint8Array) || bytes.length !== KEY_BYTES) {
    throw new RangeError(`a data key is ${KEY_BYTES} bytes`);
  }
  const key = new DataKey();
  keyBytes.set(key, bytes.slice());
  return key;
}

/**
 * The authenticated data for one field of one note: binds a sealed value
 * to the user, the note and the field, so it cannot be moved to another
 * user's note, another note, or from one field to another (title to
 * body, a synonym to the instructions), and still open. Each
 * part is length-prefixed, so no two triples encode alike. It names no
 * format version: `sealText` and `openText` bind the version tag
 * themselves (`versionedAad`), so a later format binds the same triple
 * under its own tag.
 */
export function aadFor(uid: string, noteId: string, field: SealedField): Uint8Array<ArrayBuffer> {
  if (!uid) throw new RangeError('aadFor needs a uid');
  if (!noteId) throw new RangeError('aadFor needs a note id');
  if (!(SEALED_FIELDS as readonly string[]).includes(field)) {
    throw new RangeError(`not a sealed field: ${field}`);
  }
  return lengthPrefixed(['mossgoblin/note-field', uid, noteId, field]);
}

/**
 * The fields of records about notes, stored outside the note document,
 * that may hold sealed text (step 3e, 2026-11-13), by the collection
 * under `users/{uid}` that holds the record. Only text that is the
 * record's own content is here: a record that only says which note
 * names it by id, and the reader shows the note's own title.
 *
 * - `proposals`: a merge suggestion's proposed `title`, and the
 *   `reason` the assistant gave, which may quote the notes.
 * - `runs`: an `@goblin` item run's `itemText` and `itemKey`, and a
 *   run's `outcome`, which for a sent note repeats its `sendOutcome`.
 */
export const SEALED_RECORD_FIELDS = {
  // A refile's proposed other names since 2026-11-15, element by element.
  proposals: ['title', 'reason', 'synonyms'],
  runs: ['itemText', 'itemKey', 'outcome'],
} as const;
export type SealedRecordCollection = keyof typeof SEALED_RECORD_FIELDS;
export type SealedRecordField<C extends SealedRecordCollection = SealedRecordCollection> =
  (typeof SEALED_RECORD_FIELDS)[C][number];

/**
 * The authenticated data for one field of one record about notes
 * (step 3e, 2026-11-13): binds a sealed value to the user, the record's
 * collection, its document id and the field, so it cannot be moved to
 * another record, another collection, another field or another user
 * and still open. Its first part, `mossgoblin/record-field`, is not
 * the note fields' `mossgoblin/note-field`, and every part is
 * length-prefixed, so a record field's value never opens as a note
 * field's, nor the other way round. The same `mg1` format and key as
 * note text; `sealText` binds the version tag as ever.
 */
export function recordAadFor<C extends SealedRecordCollection>(
  uid: string,
  collection: C,
  docId: string,
  field: SealedRecordField<C>,
): Uint8Array<ArrayBuffer> {
  if (!uid) throw new RangeError('recordAadFor needs a uid');
  if (!docId) throw new RangeError('recordAadFor needs a document id');
  const fields: readonly string[] | undefined = Object.hasOwn(SEALED_RECORD_FIELDS, collection)
    ? SEALED_RECORD_FIELDS[collection]
    : undefined;
  if (!fields) throw new RangeError(`not a collection of sealed records: ${collection}`);
  if (!fields.includes(field)) throw new RangeError(`not a sealed ${collection} field: ${field}`);
  return recordFieldAad(uid, collection, docId, field);
}

/**
 * The bytes every record field's authenticated data is made of: user,
 * collection, document id and the field's concrete path, length-prefixed
 * after `mossgoblin/record-field`. Unchecked: `recordAadFor` checks a
 * record about notes against SEALED_RECORD_FIELDS, `habitAnswerAadFor` a
 * day, and the records registry a registered record's sealed paths
 * (`recordPathAad`, records/codec.ts, 2026-12-05), each before it comes
 * here, so all three bind alike and none opens as another.
 */
export function recordFieldAad(
  uid: string,
  collection: string,
  docId: string,
  path: string,
): Uint8Array<ArrayBuffer> {
  if (!uid) throw new RangeError('a record field aad needs a uid');
  if (!docId) throw new RangeError('a record field aad needs a document id');
  return lengthPrefixed(['mossgoblin/record-field', uid, collection, docId, path]);
}

/**
 * The authenticated data for a habit check-in's answer (#324,
 * 2026-11-21): a choice or a line of text, sealed like note text, under
 * `days.<DD>.answer` of the log `logId` (`habitLogId`). A record field
 * as `recordAadFor` binds one, with the day in the field's name, so an
 * answer cannot move to another day, another month's log, another
 * habit or another user and still open. `habitLogs` is not a
 * collection `recordAadFor` takes, so no other record's value opens as
 * an answer, nor the other way round. The habit's name and choices are
 * not sealed: a push names the habit.
 */
export function habitAnswerAadFor(
  uid: string,
  logId: string,
  day: string,
): Uint8Array<ArrayBuffer> {
  if (!uid) throw new RangeError('habitAnswerAadFor needs a uid');
  if (!logId) throw new RangeError('habitAnswerAadFor needs a log id');
  if (!/^(0[1-9]|[12]\d|3[01])$/.test(day)) {
    throw new RangeError(`not a day of the month: ${day}`);
  }
  // The registry's sealed path `days.*.answer` (records/registry.ts),
  // the same bytes `recordPathAad` gives it; padding stays this
  // module's (habit-answer.ts).
  return recordFieldAad(uid, 'habitLogs', logId, `days.${day}.answer`);
}

/**
 * HKDF's info for a data key's text-hash key (keyed hashes, 2026-11-14):
 * length-prefixed `mossgoblin/text-hash` and `v1`. Its own info, so the
 * hash key is not the AES key and the AES key is never used as a MAC
 * key; changing it changes every keyed hash: never do.
 */
export function textHashKeyInfo(): Uint8Array<ArrayBuffer> {
  return lengthPrefixed(['mossgoblin/text-hash', 'v1']);
}

/** Each data key's text-hash key, derived once, out of reach like the key's bytes. */
const hashKeys = /* @__PURE__ */ new WeakMap<DataKey, Uint8Array>();

/**
 * HMAC-SHA-256 of the length-prefixed `parts` under `key`'s text-hash
 * key: HKDF-SHA-256 of the data key, no salt (the data key is uniformly
 * random), `textHashKeyInfo()` as info. For keyed hashes of note text
 * (`text-hash.ts`), which say what they hash in `parts`; gives a MAC,
 * never the key, so a hash cannot be turned into a seal or the other
 * way round.
 */
export function keyedDigest(key: DataKey, parts: readonly string[]): Uint8Array<ArrayBuffer> {
  let hashKey = hashKeys.get(key);
  if (!hashKey) {
    hashKey = hkdfSha256(bytesOf(key), new Uint8Array(0), textHashKeyInfo(), KEY_BYTES);
    hashKeys.set(key, hashKey);
  }
  return hmacSha256(hashKey, lengthPrefixed([...parts]));
}

/**
 * What AES-GCM is given as authenticated data: the version tag, then
 * `aad`. So a value sealed as one version never opens as another, even
 * under the same key (review on #260): a later format may read the
 * same bytes differently, and the tag sits outside the ciphertext.
 */
export function versionedAad(aad: Uint8Array): Uint8Array<ArrayBuffer> {
  const tag = lengthPrefixed([SEAL_VERSION]);
  const out = new Uint8Array(tag.length + aad.length);
  out.set(tag, 0);
  out.set(aad, tag.length);
  return out;
}

/** Whether `value` is a sealed value (of any version, well formed or not). */
export function isSealed(value: unknown): value is string {
  return typeof value === 'string' && SEALED_SHAPE.test(value);
}

/**
 * Seals `plaintext` under `key` and `aad` with a fresh random nonce, so
 * sealing the same text twice gives different values. The sealed value
 * reveals the text's length in bytes, nothing else. Throws `SealError`
 * ('already-sealed') on a sealed value rather than sealing it again.
 * Text goes in as UTF-8, so a lone surrogate comes back as U+FFFD, as
 * Firestore already stores it.
 */
export function sealText(key: DataKey, aad: Uint8Array, plaintext: string): string {
  if (typeof plaintext !== 'string') throw new TypeError('sealText seals strings');
  if (isSealed(plaintext)) throw new SealError('already-sealed', 'value is already sealed');
  const nonce = randomBytes(NONCE_BYTES);
  const sealed = gcm(bytesOf(key), nonce, versionedAad(aad)).encrypt(utf8.encode(plaintext));
  const out = new Uint8Array(NONCE_BYTES + sealed.length);
  out.set(nonce, 0);
  out.set(sealed, NONCE_BYTES);
  return PREFIX_V1 + toBase64Url(out);
}

/**
 * The text of `value`. A value that is not sealed comes back unchanged,
 * so plain and sealed notes read alike. A sealed value that does not
 * open throws `SealError`, never returns garbage: 'unknown-version',
 * 'malformed', or 'failed' (wrong key, wrong aad or tampered, which
 * AES-GCM cannot tell apart).
 */
export function openText(key: DataKey, aad: Uint8Array, value: string): string {
  if (!isSealed(value)) return value;
  if (!value.startsWith(PREFIX_V1)) {
    throw new SealError('unknown-version', 'sealed with an unknown version');
  }
  const bytes = fromBase64Url(value.slice(PREFIX_V1.length));
  if (!bytes || bytes.length < NONCE_BYTES + TAG_BYTES) {
    throw new SealError('malformed', 'sealed value is malformed');
  }
  let plain: Uint8Array;
  try {
    plain = gcm(bytesOf(key), bytes.subarray(0, NONCE_BYTES), versionedAad(aad)).decrypt(
      bytes.subarray(NONCE_BYTES),
    );
  } catch {
    throw new SealError('failed', 'sealed value did not open');
  }
  try {
    return utf8Strict.decode(plain);
  } catch {
    // Authenticated but not UTF-8: only a writer bug could seal that.
    throw new SealError('malformed', 'sealed value is not text');
  }
}

/**
 * As `openText`, for a field that must be sealed: plain text throws
 * `SealError` ('not-sealed') where `openText` would pass it through.
 * `openText` cannot tell a note not yet migrated from one whose sealed
 * text someone with write access swapped for plain (review on #260);
 * once a gardener's notes are all sealed, readers use this.
 */
export function openSealedText(key: DataKey, aad: Uint8Array, value: string): string {
  if (!isSealed(value)) throw new SealError('not-sealed', 'value is not sealed');
  return openText(key, aad, value);
}

const utf8 = /* @__PURE__ */ new TextEncoder();
const utf8Strict = /* @__PURE__ */ new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(n);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function lengthPrefixed(parts: string[]): Uint8Array<ArrayBuffer> {
  const encoded = parts.map((p) => utf8.encode(p));
  const out = new Uint8Array(encoded.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const p of encoded) {
    view.setUint32(at, p.length);
    out.set(p, at + 4);
    at += 4 + p.length;
  }
  return out;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
let b64urlIndex: Map<string, number> | undefined;

/** Base64url without padding (exported 2026-12-05, #392, for derived record ids). */
export function toBase64Url(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63] + B64URL[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63];
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64URL[n >> 18] + B64URL[(n >> 12) & 63] + B64URL[(n >> 6) & 63];
  }
  return out;
}

/**
 * Strict base64url without padding: any other character, an impossible
 * length or stray low bits give null, so each byte string has exactly
 * one sealed spelling.
 */
function fromBase64Url(text: string): Uint8Array | null {
  const index = (b64urlIndex ??= new Map([...B64URL].map((c, i) => [c, i])));
  if (text.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let acc = 0;
  let at = 0;
  for (const c of text) {
    const v = index.get(c);
    if (v === undefined) return null;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (acc >> bits) & 0xff;
      acc &= (1 << bits) - 1;
    }
  }
  if (acc !== 0) return null;
  return out;
}
