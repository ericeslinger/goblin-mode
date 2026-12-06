import { InjectionToken, inject } from '@angular/core';
import {
  type DocumentData,
  type Firestore,
  type QueryConstraint,
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocFromCache,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  waitForPendingWrites,
  where,
  writeBatch,
} from 'firebase/firestore';
import { FIREBASE } from '../firebase';

/**
 * The app's one Firestore seam (#349, 2026-12-01; DESIGN.md, Data
 * access). Services keep their own logic, their mappers and their
 * queries, as plain data; this file is the only one besides
 * firebase.ts that imports `firebase/firestore`. Specs fake it with
 * `FakeDb` (testing/fake-db.ts).
 */

export type Data = Record<string, unknown>;
export interface DocData {
  id: string;
  data: Data;
}
export type Stop = () => void;

/** A query as plain data; the adapter builds the SDK's constraints. */
export interface Query {
  where?: readonly (readonly [field: string, op: '==' | 'in' | '<=' | '>=', value: unknown])[];
  /** One field, ascending unless 'desc'. */
  orderBy?: readonly [field: string, dir?: 'asc' | 'desc'];
  limit?: number;
}

export interface ReadOptions {
  /** includeMetadataChanges. */
  metadata?: boolean;
  /** serverTimestamps 'estimate'; without it a pending server time reads null. */
  estimate?: boolean;
  /**
   * A one-time read of the persistent cache alone (getDocFromCache), never
   * waiting on the network; a document the cache does not hold reads as
   * none (2026-12-05, #392 stage 2b).
   */
  cache?: boolean;
}

export interface SnapMeta {
  /** The cache's answer, not confirmed by the server. */
  fromCache: boolean;
  /** Holds this device's writes not yet acknowledged (hasPendingWrites). */
  pending: boolean;
}
export interface DocsMeta extends SnapMeta {
  /** docChanges().length, read in the callback: 0 means metadata only. */
  readonly changes: number;
}

export type Write = { path: string; data: Data; merge?: boolean } | { path: string; delete: true };

export interface Db {
  listenDocs(
    path: string,
    query: Query,
    opts: ReadOptions,
    next: (docs: DocData[], meta: DocsMeta) => void,
    error: (err: unknown) => void,
  ): Stop;
  listenDoc(
    path: string,
    opts: ReadOptions,
    next: (data: Data | undefined, meta: SnapMeta) => void,
    error: (err: unknown) => void,
  ): Stop;
  /** One-time reads, through the cache. */
  getDocs(path: string, query: Query, opts?: ReadOptions): Promise<DocData[]>;
  getDoc(path: string, opts?: ReadOptions): Promise<Data | undefined>;
  set(path: string, data: Data, opts?: { merge?: boolean }): Promise<void>;
  /** updateDoc: fails when the doc is not there. */
  update(path: string, data: Data): Promise<void>;
  delete(path: string): Promise<void>;
  /** One batch, all or none, through the persistent cache. The caller chunks. */
  commit(writes: readonly Write[]): Promise<void>;
  /**
   * A transaction: reads `path` on the server and writes `data` only
   * when `when(current)` holds; needs the server. Resolves whether it
   * wrote.
   */
  setIf(
    path: string,
    when: (current: Data | undefined) => boolean,
    data: Data,
    opts?: { merge?: boolean },
  ): Promise<boolean>;
  /** waitForPendingWrites. */
  synced(): Promise<void>;
  serverTime(): unknown;
  deleteField(): unknown;
  timestamp(ms: number): unknown;
}

/** For setIf: write only when the doc is not there. */
export const absent = (d: Data | undefined) => d === undefined;

/**
 * A path as Firestore reads it (`ResourcePath.fromString`): one with
 * `//` in it is refused, and leading and trailing slashes are dropped,
 * so `/users/u/notes/n/` names `users/u/notes/n`.
 */
export function normalPath(path: string): string {
  if (path.includes('//')) {
    throw Object.assign(new Error(`Invalid path (${path}): paths must not contain //`), {
      code: 'invalid-argument',
    });
  }
  return path.replace(/^\/|\/$/g, '');
}

/**
 * Notes and shares are written by NotesService alone, through its own
 * seam, which seals them (#349, 2026-12-01): the shared Db refuses a
 * write to a note, anything under one, or a share. Returns why, or
 * undefined when the write may go. The path is read as Firestore reads
 * it first, so a stray slash does not slip past (review of #351).
 */
export function refusal(path: string): string | undefined {
  const at = normalPath(path);
  return /^users\/[^/]+\/notes\/[^/]+/.test(at) || /^shares\/[^/]+/.test(at)
    ? `Db refuses a write to ${path}: notes and shares are written by NotesService only`
    : undefined;
}

const refuse = (paths: readonly string[]) => {
  for (const path of paths) {
    const why = refusal(path);
    if (why) return Promise.reject(new Error(why));
  }
  return undefined;
};

function constraints(q: Query): QueryConstraint[] {
  return [
    ...(q.where ?? []).map(([field, op, value]) => where(field, op, value)),
    ...(q.orderBy ? [orderBy(q.orderBy[0], q.orderBy[1] ?? 'asc')] : []),
    ...(q.limit !== undefined ? [limit(q.limit)] : []),
  ];
}

const times = (opts?: ReadOptions) =>
  ({ serverTimestamps: opts?.estimate ? 'estimate' : 'none' }) as const;

/** The production adapter over the persistent-cache Firestore. */
export function firestoreDb(db: Firestore): Db {
  const ref = (path: string) => doc(db, path);
  return {
    listenDocs: (path, q, opts, next, error) =>
      onSnapshot(
        query(collection(db, path), ...constraints(q)),
        { includeMetadataChanges: !!opts.metadata },
        (snap) =>
          next(
            snap.docs.map((d) => ({ id: d.id, data: d.data(times(opts)) })),
            {
              fromCache: snap.metadata.fromCache,
              pending: snap.metadata.hasPendingWrites,
              get changes() {
                return snap.docChanges().length;
              },
            },
          ),
        error,
      ),
    listenDoc: (path, opts, next, error) =>
      onSnapshot(
        ref(path),
        { includeMetadataChanges: !!opts.metadata },
        (snap) =>
          next(snap.data(times(opts)), {
            fromCache: snap.metadata.fromCache,
            pending: snap.metadata.hasPendingWrites,
          }),
        error,
      ),
    getDocs: async (path, q, opts) =>
      (await getDocs(query(collection(db, path), ...constraints(q)))).docs.map((d) => ({
        id: d.id,
        data: d.data(times(opts)),
      })),
    getDoc: async (path, opts) => {
      if (!opts?.cache) return (await getDoc(ref(path))).data(times(opts));
      try {
        return (await getDocFromCache(ref(path))).data(times(opts));
      } catch {
        // Not in the cache: unavailable, which reads as none.
        return undefined;
      }
    },
    set: (path, data, opts) => refuse([path]) ?? setDoc(ref(path), data, { merge: !!opts?.merge }),
    update: (path, data) => refuse([path]) ?? updateDoc(ref(path), data as DocumentData),
    delete: (path) => refuse([path]) ?? deleteDoc(ref(path)),
    commit: (writes) => {
      const refused = refuse(writes.map((w) => w.path));
      if (refused) return refused;
      const batch = writeBatch(db);
      for (const w of writes) {
        if ('delete' in w) batch.delete(ref(w.path));
        else batch.set(ref(w.path), w.data, { merge: !!w.merge });
      }
      return batch.commit();
    },
    setIf: (path, when, data, opts) =>
      refuse([path]) ??
      runTransaction(db, async (tx) => {
        const current = await tx.get(ref(path));
        if (!when(current.data())) return false;
        tx.set(ref(path), data, { merge: !!opts?.merge });
        return true;
      }),
    synced: () => waitForPendingWrites(db),
    serverTime: () => serverTimestamp(),
    deleteField: () => deleteField(),
    timestamp: (ms) => Timestamp.fromMillis(ms),
  };
}

export const DB = new InjectionToken<Db>('db', {
  providedIn: 'root',
  factory: () => firestoreDb(inject(FIREBASE).db),
});
