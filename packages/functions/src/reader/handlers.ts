// The Reader's callable handlers: input validation, daily quotas, rate
// limits, and claim transactions, kept apart from Cloud Functions
// wrappers so they can be unit tested directly.
import { FieldValue, type Firestore, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { HttpsError } from 'firebase-functions/v2/https';
import { FEED_CAP, paths } from '@mossgoblin/schema';
import { publicFetch } from '../attachments/import';
import { readerMarkdown } from './article';
import { discoverFeeds as discover } from './discover';
import { DAILY_IMPORTS, importSaves, readEntries } from './feedly';
import { decodeBody, discoverFeedFetch, discoverPageFetch, feedFetch } from './fetch';
import {
  applyRetention,
  firestoreRefreshStore,
  firestoreSavesStore,
  firestoreStampStore,
  indexItems,
  markAllDue,
  searchItems,
  sweepOld,
} from './firestore-store';
import { ITEM_MAX_AGE_MS, type RefreshDeps, refreshDue } from './refresh';
import { stampItems } from './stamp';
import { standInFeedFetcher, standInPageFetcher } from './stand-in';
import { termsOfItem } from './terms';

/** Refresh in the app no more often than this, per gardener. */
export const REFRESH_EVERY_MS = 5 * 60_000;
/** Reader-mode fetches a day per gardener, counted in the usage record. */
export const DAILY_ARTICLES = 50;
/** Feed discoveries a day per gardener (#174), counted in the usage record. */
export const DAILY_DISCOVERIES = 50;
/** Index articles for search, once a day per gardener (#175): new ones are indexed as fetched. */
export const DAILY_INDEXES = 1;
/** Searches from the app a day per gardener (review on #197), counted in the usage record. */
export const DAILY_SEARCHES = 500;
/** Runs of the module stamp's backfill a day per gardener (#248), counted in the usage record. */
export const DAILY_STAMPS = 24;
/** A reader-mode fetch claimed this long ago is a lost one's, and may be asked again. */
export const ARTICLE_STALE_MS = 2 * 60_000;

export function defaultRefreshDeps(db: Firestore, now = () => Date.now()): RefreshDeps {
  return {
    store: firestoreRefreshStore(db),
    fetch: standInFeedFetcher(process.env) ?? feedFetch,
    now,
  };
}

const usageDay = (now: number) => new Date(now).toISOString().slice(0, 10);

async function claimDailyQuota(
  db: Firestore,
  uid: string,
  now: number,
  field: string,
  limit: number,
  message: string,
) {
  const usageRef = db.doc(paths.usage(uid, usageDay(now)));
  await db.runTransaction(async (tx) => {
    const used = Number((await tx.get(usageRef)).data()?.[field] ?? 0);
    if (used >= limit) throw new HttpsError('resource-exhausted', message);
    tx.set(usageRef, { [field]: used + 1 }, { merge: true });
  });
  return usageRef;
}

export async function handleRefreshFeeds(
  db: Firestore,
  uid: string,
  opts: {
    now?: () => number;
    markAllDue?: typeof markAllDue;
    refresh?: (opts: { uid: string; limit: number }) => ReturnType<typeof refreshDue>;
  } = {},
) {
  const nowFn = opts.now ?? Date.now;
  const now = nowFn();
  const usageRef = db.doc(paths.usage(uid, usageDay(now)));
  await db.runTransaction(async (tx) => {
    const last = (await tx.get(usageRef)).data()?.['feedRefreshAt'];
    const at = last instanceof Timestamp ? last.toMillis() : 0;
    if (now - at < REFRESH_EVERY_MS) {
      const wait = Math.ceil((REFRESH_EVERY_MS - (now - at)) / 60_000);
      throw new HttpsError(
        'resource-exhausted',
        `Refreshed a moment ago; the next is in ${wait} ${wait === 1 ? 'minute' : 'minutes'}.`,
      );
    }
    tx.set(usageRef, { feedRefreshAt: FieldValue.serverTimestamp() }, { merge: true });
  });
  try {
    const feeds = await (opts.markAllDue ?? markAllDue)(db, uid, now);
    const report = await (opts.refresh
      ? opts.refresh({ uid, limit: FEED_CAP })
      : refreshDue(defaultRefreshDeps(db, nowFn), { uid, limit: FEED_CAP }));
    logger.info('refreshFeeds', { feeds, ...report });
    return report;
  } catch (err) {
    // A failed refresh is not one to wait five minutes on (review on #166).
    await usageRef
      .set({ feedRefreshAt: FieldValue.delete() }, { merge: true })
      .catch(() => undefined);
    throw err;
  }
}

export async function handleStampFeedItems(
  db: Firestore,
  uid: string,
  opts: {
    now?: () => number;
    stamp?: (uid: string, now: number) => ReturnType<typeof stampItems>;
  } = {},
) {
  const now = (opts.now ?? Date.now)();
  const usageRef = await claimDailyQuota(
    db,
    uid,
    now,
    'stampRuns',
    DAILY_STAMPS,
    'Stamped enough for today; it goes on tomorrow.',
  );
  try {
    const outcome = await (opts.stamp
      ? opts.stamp(uid, now)
      : stampItems(firestoreStampStore(db), uid, now));
    logger.info('stampFeedItems', outcome);
    return outcome;
  } catch (err) {
    await usageRef
      .set({ stampRuns: FieldValue.increment(-1) }, { merge: true })
      .catch(() => undefined);
    throw err;
  }
}

export async function handleFetchArticle(
  db: Firestore,
  uid: string,
  data: unknown,
  opts: {
    now?: () => number;
    fetchPage?: typeof publicFetch;
  } = {},
) {
  const itemId = (data as { itemId?: unknown } | null)?.itemId;
  if (typeof itemId !== 'string' || !itemId) {
    throw new HttpsError('invalid-argument', 'Which article?');
  }
  const ref = db.doc(paths.feedItem(uid, itemId));
  const now = (opts.now ?? Date.now)();
  const usageRef = db.doc(paths.usage(uid, usageDay(now)));
  const claim = await db.runTransaction(async (tx) => {
    const [doc, usage] = await Promise.all([tx.get(ref), tx.get(usageRef)]);
    const d = doc.data();
    if (!d) throw new HttpsError('not-found', 'No such article.');
    if (d['readerState'] === 'done') return { done: true as const };
    const since = d['updatedAt'] instanceof Timestamp ? d['updatedAt'].toMillis() : 0;
    if (d['readerState'] === 'working' && now - since < ARTICLE_STALE_MS) {
      throw new HttpsError('already-exists', 'Already fetching it.');
    }
    const used = Number(usage.data()?.['articles'] ?? 0);
    if (used >= DAILY_ARTICLES) {
      throw new HttpsError(
        'resource-exhausted',
        `Today’s ${DAILY_ARTICLES} reader-mode fetches are used up; try again tomorrow.`,
      );
    }
    tx.set(usageRef, { articles: used + 1 }, { merge: true });
    tx.update(ref, {
      readerState: 'working',
      readerError: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {
      done: false as const,
      link: String(d['link'] ?? ''),
      title: String(d['title'] ?? ''),
      content: String(d['content'] ?? ''),
    };
  });
  if (claim.done) return { state: 'done' };
  try {
    if (!/^https?:\/\//.test(claim.link)) throw new Error('the article has no web link');
    const fetchPage = opts.fetchPage ?? standInPageFetcher(process.env) ?? publicFetch;
    const res = await fetchPage(claim.link);
    if (!/^(text\/html|application\/xhtml\+xml)\b/i.test(res.contentType)) {
      throw new Error('the page is not HTML');
    }
    const markdown = readerMarkdown(
      decodeBody(res.bytes, res.contentType),
      claim.link,
      // The item's own title, so the page's copy of it is not shown twice.
      claim.title,
    );
    if (markdown.length < 80) throw new Error('could not find the article on the page');
    await ref.update({
      readerState: 'done',
      readerContent: markdown,
      // The page's words join the index (#175), so search finds them too.
      terms: termsOfItem({ title: claim.title, content: claim.content, readerContent: markdown }),
      updatedAt: FieldValue.serverTimestamp(),
    });
    logger.info('fetchArticle', { itemId, chars: markdown.length });
    return { state: 'done', chars: markdown.length };
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    await ref
      .update({
        readerState: 'failed',
        readerError: message,
        updatedAt: FieldValue.serverTimestamp(),
      })
      .catch(() => undefined);
    throw new HttpsError('unavailable', `Could not fetch the page: ${message}`);
  }
}

export async function handleDiscoverFeeds(
  db: Firestore,
  uid: string,
  data: unknown,
  opts: {
    now?: () => number;
    discover?: (url: string) => ReturnType<typeof discover>;
  } = {},
) {
  const raw = (data as { url?: unknown } | null)?.url;
  let url: string;
  try {
    const parsed = new URL(typeof raw === 'string' ? raw.trim() : '');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http');
    parsed.hash = '';
    url = parsed.toString();
  } catch {
    throw new HttpsError(
      'invalid-argument',
      'That is not a link. Paste one starting with https://.',
    );
  }
  const now = (opts.now ?? Date.now)();
  await claimDailyQuota(
    db,
    uid,
    now,
    'discoveries',
    DAILY_DISCOVERIES,
    `Today’s ${DAILY_DISCOVERIES} looks for feeds are used up; try again tomorrow.`,
  );
  let found;
  try {
    found = await (opts.discover
      ? opts.discover(url)
      : discover(
          url,
          standInPageFetcher(process.env) ?? discoverPageFetch,
          standInFeedFetcher(process.env) ?? discoverFeedFetch,
        ));
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    throw new HttpsError('unavailable', `Could not look at that address: ${message}`);
  }
  logger.info('discoverFeeds', { feeds: found.feeds.length });
  if (!found.feeds.length) throw new HttpsError('not-found', 'No feed found at that address.');
  return found;
}

/** Whole months, 1 to 120: what the setting may hold (review on #181). */
export const validMonths = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 120;

export async function handleApplyRetention(
  db: Firestore,
  uid: string,
  data: unknown,
  opts: { apply?: typeof applyRetention } = {},
) {
  // The months come with the call (review on #181): the app's write of
  // the setting is still on its way, so a read here could be stale.
  const months = (data as { keepMonths?: unknown } | null)?.keepMonths;
  if (months !== null && months !== undefined && !validMonths(months)) {
    throw new HttpsError('invalid-argument', 'keepMonths is whole months, 1 to 120, or null.');
  }
  const keep = validMonths(months) ? months : undefined;
  const touched = await (opts.apply ?? applyRetention)(db, uid, keep);
  logger.info('applyRetention', { keep, touched });
  return { keepMonths: keep ?? null, touched };
}

export async function handleSweepArticles(
  db: Firestore,
  uid: string,
  opts: { now?: () => number; sweep?: typeof sweepOld } = {},
) {
  const removed = await (opts.sweep ?? sweepOld)(
    db,
    uid,
    (opts.now ?? Date.now)() - ITEM_MAX_AGE_MS,
  );
  logger.info('sweepArticles', { removed });
  return { removed };
}

export async function handleIndexArticles(
  db: Firestore,
  uid: string,
  opts: { now?: () => number; index?: typeof indexItems } = {},
) {
  const now = (opts.now ?? Date.now)();
  const usageRef = await claimDailyQuota(
    db,
    uid,
    now,
    'indexRuns',
    DAILY_INDEXES,
    'Indexed today already; new articles are indexed as they arrive. Try again tomorrow.',
  );
  try {
    const indexed = await (opts.index ?? indexItems)(db, uid);
    logger.info('indexArticles', { indexed });
    return { indexed };
  } catch (err) {
    await usageRef
      .set({ indexRuns: FieldValue.increment(-1) }, { merge: true })
      .catch(() => undefined);
    throw err;
  }
}

/** What the app's search shows of an article (#175): a row's worth, no text. */
function searchHit(id: string, d: FirebaseFirestore.DocumentData) {
  const published = d['published'] instanceof Timestamp ? d['published'].toMillis() : 0;
  return {
    id,
    feedId: String(d['feedId'] ?? ''),
    title: String(d['title'] ?? ''),
    link: typeof d['link'] === 'string' ? d['link'] : '',
    published,
    summary: String(d['summary'] ?? ''),
    read: d['read'] === true,
    saved: d['saved'] === true,
    ...(typeof d['noteId'] === 'string' ? { noteId: d['noteId'] } : {}),
  };
}

export async function handleSearchArticles(
  db: Firestore,
  uid: string,
  data: unknown,
  opts: { now?: () => number; search?: typeof searchItems } = {},
) {
  const raw = data as { q?: unknown; limit?: unknown } | null;
  const q = typeof raw?.q === 'string' ? raw.q.trim().slice(0, 200) : '';
  if (!q) throw new HttpsError('invalid-argument', 'Search for a word.');
  const limit =
    typeof raw?.limit === 'number' && Number.isInteger(raw.limit)
      ? Math.min(Math.max(1, raw.limit), 50)
      : 20;
  const now = (opts.now ?? Date.now)();
  await claimDailyQuota(
    db,
    uid,
    now,
    'searches',
    DAILY_SEARCHES,
    `Today’s ${DAILY_SEARCHES} searches are used up; try again tomorrow.`,
  );
  const found = await (opts.search ?? searchItems)(db, uid, q, { limit });
  return {
    items: found.items.map((f) => searchHit(f.id, f.data)),
    // Five pages of the index read with more behind them (review on #197).
    truncated: found.truncated,
  };
}

export async function handleImportFeedlySaves(
  db: Firestore,
  uid: string,
  data: unknown,
  opts: {
    now?: () => number;
    importSaves?: (
      uid: string,
      entries: ReturnType<typeof readEntries>['entries'],
      now: number,
    ) => ReturnType<typeof importSaves>;
  } = {},
) {
  let read;
  try {
    read = readEntries(data);
  } catch (err) {
    throw new HttpsError('invalid-argument', err instanceof Error ? err.message : String(err));
  }
  const now = (opts.now ?? Date.now)();
  const usageRef = db.doc(paths.usage(uid, usageDay(now)));
  const used = Number((await usageRef.get()).data()?.['imports'] ?? 0);
  if (used >= DAILY_IMPORTS) {
    throw new HttpsError(
      'resource-exhausted',
      `Today’s ${DAILY_IMPORTS} imported articles are used up; import the same file tomorrow for the rest.`,
    );
  }
  const outcome = await (opts.importSaves
    ? opts.importSaves(uid, read.entries, now)
    : importSaves(firestoreSavesStore(db), uid, read.entries, now));
  if (outcome.added) {
    await usageRef.set({ imports: FieldValue.increment(outcome.added) }, { merge: true });
  }
  logger.info('importFeedlySaves', {
    added: outcome.added,
    known: outcome.known,
    skipped: read.skipped,
  });
  return { ...outcome, skipped: read.skipped };
}
