// Sealing, opening, upgrading and reading a registered record (2026-12-05,
// #392; DESIGN.md, Records and note meta). Pure and synchronous, as the
// note codec is, so the app's RecordStore and the tools' `ctx.records`
// share every step: a value sealed by one opens in the other.
import type { z } from 'zod';
import { type DataKey, SealError, isSealed, openText, recordFieldAad, sealText } from '../sealed';
import {
  type RecordData,
  type RecordDef,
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
 * sentinel, a value already sealed and carried as it was) is left. Text
 * that reads as sealed is refused by `sealText`, never sealed twice.
 */
export function sealRecord(
  def: RecordDef,
  key: DataKey,
  uid: string,
  id: string,
  partial: RecordData,
): RecordData {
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
 * seals it next time it writes that path).
 */
export function openRecord(
  def: RecordDef,
  key: DataKey | undefined,
  uid: string,
  id: string,
  raw: RecordData,
): { data: RecordData; locked: string[]; plain: string[] } {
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
        if (err instanceof SealError) return { ok: false, v };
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
 * `data` brought up to `def.version` through its upgrade steps, in
 * memory. A document of a newer version than this build knows is given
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
    out = step(out);
  }
  return { data: out, from, newer: false };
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
}

/**
 * Record `id`, stored as `raw`, as a reader takes it (DESIGN.md,
 * Records and note meta, App access): upgraded, parsed leniently, then
 * opened. The schema describes the stored form (a sealed path holds a
 * sealed string, and its bounds are the sealed value's, as a habit
 * answer's are), so it is read before anything is opened. An entry of a
 * declared map that does not parse (or a key outside its fixed list) is
 * dropped and named in `dropped`, not the document; a field the schema
 * does not know (a newer build's) is left out of the value, which a
 * reader never writes back whole. A sealed value that does not open is
 * left out too, and named in `locked`.
 */
export function readRecord<T>(
  def: RecordDef<z.ZodObject>,
  raw: RecordData,
  opts: { key: DataKey | undefined; uid: string; id: string },
): RecordRead<T> {
  const base = { id: opts.id, dropped: [] as string[], locked: [] as string[] };
  let up: ReturnType<typeof upgradeRecord>;
  try {
    up = upgradeRecord(def, raw);
  } catch (err) {
    return { ...base, plain: [], newer: false, problem: (err as Error).message };
  }
  const out = { ...base, plain: [] as string[], storedVersion: up.from, newer: up.newer };
  if (up.from === undefined) return { ...out, problem: 'v is not a version' };
  // A newer version's `v` is not this build's: read the rest under it.
  let data = up.newer ? { ...up.data, v: def.version } : up.data;
  for (const [field, m] of Object.entries(def.maps)) {
    const map = data[field];
    if (!isMap(map)) continue;
    const entry = mapEntrySchema(def, field);
    const kept: RecordData = {};
    for (const [k, v] of Object.entries(map)) {
      const keyOk = !m.keys || m.keys.includes(k);
      if (keyOk && (!entry || entry.safeParse(v).success)) kept[k] = v;
      else out.dropped.push(`${field}.${k}`);
    }
    data = { ...data, [field]: kept };
  }
  const parsed = def.schema.safeParse(data);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0] ?? '(record)')))];
    return { ...out, problem: `does not parse at ${fields.join(', ')}` };
  }
  const opened = openRecord(def, opts.key, opts.uid, opts.id, parsed.data as RecordData);
  return { ...out, locked: opened.locked, plain: opened.plain, value: opened.data as T };
}
