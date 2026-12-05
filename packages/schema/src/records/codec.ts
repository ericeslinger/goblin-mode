// Sealing, opening, upgrading and reading a registered record (2026-12-05,
// #392; DESIGN.md, Records and note meta). Pure and synchronous, as the
// note codec is, so the app's RecordStore and the tools' `ctx.records`
// share every step: a value sealed by one opens in the other.
import type { z } from 'zod';
import { type DataKey, SealError, isSealed, openText, recordFieldAad, sealText } from '../sealed';
import {
  type RecordData,
  type RecordDef,
  SEALED_STAND_IN,
  fieldOptional,
  isCollectionHome,
  mapEntrySchema,
  pathMatches,
} from './def';

const isMap = (v: unknown): v is RecordData =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.getPrototypeOf(v) === Object.prototype;

/**
 * The authenticated data of the sealed value at `path` (concrete, as
 * `days.21.answer`) of record `id`: the record field aad of its
 * collection (`recordFieldAad`). Throws on a path `def` does not seal,
 * so nothing is sealed where a reader would not open it.
 */
export function recordPathAad(
  def: RecordDef,
  uid: string,
  id: string,
  path: string,
): Uint8Array<ArrayBuffer> {
  if (!isCollectionHome(def.home)) {
    throw new RangeError(`${def.name} is note meta, sealed with its note (not yet built)`);
  }
  if (!pathMatches(def.sealed, path))
    throw new RangeError(`not a sealed ${def.name} path: ${path}`);
  return recordFieldAad(uid, def.home.collection, id, path);
}

/**
 * Throws for a record whose text another module seals (`sealedBy`): the
 * generic codec would seal it unpadded and open it with its padding on.
 */
export function refuseOwnSealing(def: RecordDef): void {
  if (def.sealedBy) {
    throw new RangeError(`${def.name}'s sealed text is sealed by ${def.sealedBy}, not here`);
  }
}

/**
 * The dotted paths in `data` of keys holding a dot (review of #395): a
 * sealed path and a merge's field path read a dot as a step down, so a
 * writer refuses such a key and a reader drops it.
 */
export function dottedKeys(data: unknown, at = ''): string[] {
  if (Array.isArray(data)) return data.flatMap((v) => dottedKeys(v, at));
  if (!isMap(data)) return [];
  return Object.entries(data).flatMap(([k, v]) => {
    const path = at ? `${at}.${k}` : k;
    return k.includes('.') ? [path] : dottedKeys(v, path);
  });
}

/**
 * `data` with every empty map taken out, at any depth (review of #395):
 * a merge that names a map empty replaces the stored one, so a write
 * never names one, and a merge never wipes entries another device wrote.
 * A top-level field in `keep` stays even when empty: a new record's
 * required map, which the rules want there.
 */
export function withoutEmptyMaps(data: RecordData, keep: readonly string[] = []): RecordData {
  const prune = (v: unknown): unknown => {
    if (!isMap(v)) return v;
    const out: RecordData = {};
    for (const [k, x] of Object.entries(v)) {
      const p = prune(x);
      if (!(isMap(p) && Object.keys(p).length === 0)) out[k] = p;
    }
    return out;
  };
  const out: RecordData = {};
  for (const [k, v] of Object.entries(data)) {
    const p = prune(v);
    if (isMap(p) && Object.keys(p).length === 0 && !keep.includes(k)) continue;
    out[k] = p;
  }
  return out;
}

/** The required map fields of `def`: kept empty in a new record's first write. */
export function requiredMaps(def: RecordDef): string[] {
  return Object.keys(def.maps).filter((f) => !fieldOptional(def, f));
}

/** Every concrete sealed path in `data`, with the pattern it is. */
export function sealedPathsIn(
  def: RecordDef,
  data: RecordData,
): { path: string; pattern: string; value: unknown }[] {
  const out: { path: string; pattern: string; value: unknown }[] = [];
  const walk = (at: unknown, parts: string[], done: string[], pattern: string) => {
    if (parts.length === 0) {
      out.push({ path: done.join('.'), pattern, value: at });
      return;
    }
    if (!isMap(at)) return;
    const [head, ...rest] = parts;
    const keys = head === '*' ? Object.keys(at) : head in at ? [head] : [];
    for (const k of keys) walk(at[k], rest, [...done, k], pattern);
  };
  for (const p of def.sealed) walk(data, p.split('.'), [], p);
  return out;
}

/** `data` with the value at `path` (dotted) replaced by `value`, copied along the way. */
function withPath(data: RecordData, path: string, value: unknown): RecordData {
  const [head, ...rest] = path.split('.');
  if (rest.length === 0) return { ...data, [head]: value };
  const inner = isMap(data[head]) ? (data[head] as RecordData) : {};
  return { ...data, [head]: withPath(inner, rest.join('.'), value) };
}

/** `data` without the value at `path`. */
function withoutPath(data: RecordData, path: string): RecordData {
  const [head, ...rest] = path.split('.');
  if (!(head in data)) return data;
  if (rest.length === 0) {
    const { [head]: _gone, ...left } = data;
    return left;
  }
  if (!isMap(data[head])) return data;
  return { ...data, [head]: withoutPath(data[head] as RecordData, rest.join('.')) };
}

/**
 * `partial`, a write to record `id`, with every string at a sealed path
 * sealed (a list's elements one by one); anything else there (a delete
 * sentinel) is left. Text that reads as sealed is refused by `sealText`,
 * never sealed twice nor stored as if it were sealed.
 */
export function sealRecord(
  def: RecordDef,
  key: DataKey,
  uid: string,
  id: string,
  partial: RecordData,
): RecordData {
  refuseOwnSealing(def);
  let out = partial;
  for (const { path, pattern, value } of sealedPathsIn(def, partial)) {
    const aad = recordPathAad(def, uid, id, path);
    const one = (v: unknown) => (typeof v === 'string' ? sealText(key, aad, v) : v);
    if (def.sealedLists.includes(pattern) && Array.isArray(value)) {
      out = withPath(out, path, value.map(one));
    } else if (typeof value === 'string') {
      out = withPath(out, path, one(value));
    }
  }
  return out;
}

/** What a write would put in the clear at a sealed path: their paths. */
export function plainSealedPaths(def: RecordDef, data: RecordData): string[] {
  return sealedPathsIn(def, data)
    .filter(({ value }) =>
      Array.isArray(value)
        ? value.some((v) => typeof v === 'string' && !isSealed(v))
        : typeof value === 'string' && !isSealed(value),
    )
    .map(({ path }) => path);
}

/**
 * `raw`, record `id` as stored, with its sealed values opened. One that
 * does not open (no key, another key, moved, tampered with) is taken
 * out and its path named in `locked`; a plain value at a sealed path is
 * read as it is and named in `plain` (the census counts it; a writer
 * seals it next time it writes that path). A path that no sealed path
 * matches once split (a map key holding a dot) does not open either.
 */
export function openRecord(
  def: RecordDef,
  key: DataKey | undefined,
  uid: string,
  id: string,
  raw: RecordData,
): { data: RecordData; locked: string[]; plain: string[] } {
  refuseOwnSealing(def);
  let data = raw;
  const locked: string[] = [];
  const plain: string[] = [];
  for (const { path, pattern, value } of sealedPathsIn(def, raw)) {
    const one = (v: unknown): { ok: boolean; v: unknown } => {
      if (typeof v !== 'string' || !isSealed(v)) {
        if (typeof v === 'string') plain.push(path);
        return { ok: true, v };
      }
      if (!key) return { ok: false, v };
      try {
        return { ok: true, v: openText(key, recordPathAad(def, uid, id, path), v) };
      } catch (err) {
        if (err instanceof SealError || err instanceof RangeError) return { ok: false, v };
        throw err;
      }
    };
    if (def.sealedLists.includes(pattern) && Array.isArray(value)) {
      const opened = value.map(one);
      if (opened.every((o) => o.ok)) {
        data = withPath(
          data,
          path,
          opened.map((o) => o.v),
        );
      } else {
        locked.push(path);
        data = withoutPath(data, path);
      }
    } else {
      const o = one(value);
      if (o.ok) data = withPath(data, path, o.v);
      else {
        locked.push(path);
        data = withoutPath(data, path);
      }
    }
  }
  return { data, locked, plain: [...new Set(plain)] };
}

/** The version `data` says it is: its `v`, 0 when absent; undefined when not a whole number. */
export function recordVersion(data: RecordData): number | undefined {
  if (!('v' in data) || data['v'] === undefined) return 0;
  const v = data['v'];
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
}

/**
 * `data`, a record opened (its sealed text as text), brought up to
 * `def.version` through its upgrade steps, in memory, `v` stamped after
 * each. A document of a newer version than this build knows is given
 * back as it is, `newer`: an older build reads what it knows of it and
 * writes only the fields it changes, so it drops nothing.
 */
export function upgradeRecord(
  def: RecordDef,
  data: RecordData,
): { data: RecordData; from: number | undefined; newer: boolean } {
  const from = recordVersion(data);
  if (from === undefined) return { data, from, newer: false };
  if (from > def.version) return { data, from, newer: true };
  let out = data;
  for (let v = from; v < def.version; v++) {
    const step = def.upgrade[v];
    if (!step) throw new RangeError(`${def.name} has no upgrade from version ${v}`);
    out = { ...step(out), v: v + 1 };
  }
  return { data: out, from, newer: false };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What a writer adds to its merge to bring record `opened` (as stored,
 * opened, nothing left locked) to `def.version`: each top-level field an
 * upgrade step adds or changes, in its opened form, and `v`. Empty for a
 * record at this version or a newer one, and for one declared before
 * versions.
 */
export function forwardOf(def: RecordDef, opened: RecordData): RecordData {
  const from = recordVersion(opened);
  if (def.version === 0 || from === undefined || from >= def.version) return {};
  const { data } = upgradeRecord(def, opened);
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => !same(opened[k], v)));
}

/** The value at dotted `path`; undefined when a step is missing. */
function valueAt(data: unknown, path: string): unknown {
  let at = data;
  for (const p of path.split('.')) {
    if (!isMap(at)) return undefined;
    at = at[p];
  }
  return at;
}

/** A record as read: its value, or why there is none, and what was left out. */
export interface RecordRead<T> {
  id: string;
  /** The record, opened, upgraded and parsed; absent when it would not parse. */
  value?: T;
  /** Why there is no value: never text, only a field's name or a reason. */
  problem?: string;
  /** Map entries dropped because they did not parse, as `field.key`. */
  dropped: string[];
  /** Sealed paths that did not open here, left out of the value. */
  locked: string[];
  /** Sealed paths found in the clear. */
  plain: string[];
  /** The version stored, 0 for none; undefined when not a whole number. */
  storedVersion?: number;
  /** Written by a newer build: read leniently, its unknown fields kept by merges. */
  newer: boolean;
  /** The app's: writes held on this device for the key lie over the value. */
  held?: boolean;
}

/**
 * Record `id`, stored as `raw`, as a reader takes it (DESIGN.md,
 * Records and note meta, Reading): opened, upgraded, then parsed
 * leniently in its stored form. Upgrade steps run on the opened record,
 * so a step can read and write text (review of #395); the schema
 * describes the stored form (a sealed path holds a sealed string, and
 * its bounds are the sealed value's, as a habit answer's are), so it is
 * checked against the stored values, with a sealed stand-in for text a
 * step made. An entry of a declared map that does not parse, a key
 * outside its fixed list or a key holding a dot is dropped and named in
 * `dropped`, not the document; a field the schema does not know (a
 * newer build's) is left out of the value, which a reader never writes
 * back whole. A sealed value that does not open is left out too, and
 * named in `locked`.
 */
export function readRecord<T>(
  def: RecordDef<z.ZodObject>,
  stored: RecordData,
  opts: { key: DataKey | undefined; uid: string; id: string },
): RecordRead<T> {
  // A map key holding a dot names no path: dropped before anything reads it.
  const dropped: string[] = [];
  const base = { id: opts.id, dropped, locked: [] as string[], plain: [] as string[] };
  let raw = stored;
  for (const field of Object.keys(def.maps)) {
    const map = raw[field];
    if (!isMap(map) || !Object.keys(map).some((k) => k.includes('.'))) continue;
    for (const k of Object.keys(map)) if (k.includes('.')) dropped.push(`${field}.${k}`);
    raw = {
      ...raw,
      [field]: Object.fromEntries(Object.entries(map).filter(([k]) => !k.includes('.'))),
    };
  }
  const from = recordVersion(raw);
  if (from === undefined) return { ...base, newer: false, problem: 'v is not a version' };
  const newer = from > def.version;
  const out = { ...base, storedVersion: from, newer };
  const opened = openRecord(def, opts.key, opts.uid, opts.id, raw);
  // A newer version's `v` is not this build's: read the rest under it.
  let data: RecordData;
  try {
    data = newer ? { ...opened.data, v: def.version } : upgradeRecord(def, opened.data).data;
  } catch (err) {
    return { ...out, problem: (err as Error).message };
  }
  // The stored form: a value as stored where the step left it, a stand-in
  // where a step made text, and what did not open back as it was.
  let form = data;
  for (const { path, value } of sealedPathsIn(def, data)) {
    const stored = valueAt(raw, path);
    if (stored !== undefined && same(valueAt(opened.data, path), value)) {
      form = withPath(form, path, stored);
    } else {
      const stand = (v: unknown) => (typeof v === 'string' ? SEALED_STAND_IN : v);
      form = withPath(form, path, Array.isArray(value) ? value.map(stand) : stand(value));
    }
  }
  for (const path of opened.locked) {
    const was = valueAt(raw, path);
    if (was !== undefined && valueAt(data, path) === undefined) form = withPath(form, path, was);
  }
  for (const [field, m] of Object.entries(def.maps)) {
    const map = form[field];
    if (!isMap(map)) continue;
    const entry = mapEntrySchema(def, field);
    const kept: RecordData = {};
    for (const [k, v] of Object.entries(map)) {
      const keyOk = !m.keys || m.keys.includes(k);
      if (keyOk && (!entry || entry.safeParse(v).success)) kept[k] = v;
      else dropped.push(`${field}.${k}`);
    }
    form = { ...form, [field]: kept };
  }
  const parsed = def.schema.safeParse(form);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(record)')))];
    const problem = `does not parse at ${fields.join(', ')}`;
    return { ...out, locked: opened.locked, plain: opened.plain, problem };
  }
  // The value: as parsed, with the opened text in place of the stored.
  let value = parsed.data as RecordData;
  for (const { path } of sealedPathsIn(def, value)) {
    const text = valueAt(data, path);
    value = text === undefined ? withoutPath(value, path) : withPath(value, path, text);
  }
  return { ...out, dropped, locked: opened.locked, plain: opened.plain, value: value as T };
}
