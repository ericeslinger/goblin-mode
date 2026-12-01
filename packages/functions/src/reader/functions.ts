// The Reader's functions (#161): the schedule that keeps feeds fresh,
// Refresh from the app (onCall, as everything the app asks the server
// to do is), and the trigger that takes a removed feed's items with it.
import { type DocumentSnapshot, getFirestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions/v2';
import { onDocumentDeleted, onDocumentWritten } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { removeFeedItems, restampFeed } from './firestore-store';
import {
  defaultRefreshDeps,
  handleApplyRetention,
  handleDiscoverFeeds,
  handleFetchArticle,
  handleImportFeedlySaves,
  handleIndexArticles,
  handleRefreshFeeds,
  handleSearchArticles,
  handleStampFeedItems,
  handleSweepArticles,
} from './handlers';
import { refreshDue } from './refresh';
import { kindChanged } from './stamp';

export {
  DAILY_ARTICLES,
  DAILY_DISCOVERIES,
  DAILY_INDEXES,
  DAILY_SEARCHES,
  DAILY_STAMPS,
  REFRESH_EVERY_MS,
} from './handlers';

function requireUid(auth: { uid: string } | undefined): string {
  if (!auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  return auth.uid;
}

/** Every quarter hour: the feeds due, fifty at a time, eight at once. */
export const feedsRefresh = onSchedule(
  // No retries: a retried tick could only fetch what the claims stopped.
  {
    schedule: 'every 15 minutes',
    timeZone: 'UTC',
    retryCount: 0,
    memory: '512MiB',
    timeoutSeconds: 540,
  },
  async () => {
    const report = await refreshDue(defaultRefreshDeps(getFirestore()));
    if (report.fetched || report.skipped) logger.info('feedsRefresh', report);
  },
);

/**
 * Refresh, from the app: every live feed of the caller is due now and
 * looked at before this returns. Once in five minutes per gardener;
 * the day's usage record keeps the time.
 */
export const refreshFeeds = onCall({ memory: '512MiB', timeoutSeconds: 300 }, async (request) =>
  handleRefreshFeeds(getFirestore(), requireUid(request.auth)),
);

/**
 * A feed removed: its unread, unsaved, unfiled articles go with it.
 * What stays (saved or filed) is stamped the Reader's (#248), where
 * the Saved shelf has always shown it once its feed was gone.
 */
export const feedRemoved = onDocumentDeleted(
  { document: 'users/{uid}/feeds/{feedId}', timeoutSeconds: 300 },
  async (event) => {
    const { uid, feedId } = event.params;
    const db = getFirestore();
    const removed = await removeFeedItems(db, uid, feedId);
    const stamped = await restampFeed(db, uid, feedId);
    logger.info('feedRemoved', { feedId, removed, stamped });
  },
);

/**
 * A feed moved between the Reader and Podcasts (#248): its items are
 * restamped with the module that owns them now (`podcast`), which the
 * owner's rules never let the app write.
 */
export const feedKindChanged = onDocumentWritten(
  { document: 'users/{uid}/feeds/{feedId}', timeoutSeconds: 300 },
  async (event) => {
    const shape = (d?: DocumentSnapshot) => d && { exists: d.exists, kind: d.get('kind') };
    if (!kindChanged(shape(event.data?.before), shape(event.data?.after))) return;
    const { uid, feedId } = event.params;
    const stamped = await restampFeed(getFirestore(), uid, feedId);
    logger.info('feedKindChanged', { feedId, stamped });
  },
);

/** The module stamp's backfill (#248): at most 24 runs a day per gardener. */
export const stampFeedItems = onCall({ timeoutSeconds: 540, memory: '512MiB' }, async (request) =>
  handleStampFeedItems(getFirestore(), requireUid(request.auth)),
);

/** Reader mode (#163), from the app: fetches and stores an article as markdown. */
export const fetchArticle = onCall({ memory: '512MiB', timeoutSeconds: 120 }, async (request) =>
  handleFetchArticle(getFirestore(), requireUid(request.auth), request.data),
);

/** Feed discovery (#174), from Manage feeds: fifty looks a day per gardener. */
export const discoverFeeds = onCall({ memory: '512MiB', timeoutSeconds: 120 }, async (request) =>
  handleDiscoverFeeds(getFirestore(), requireUid(request.auth), request.data),
);

/** Retention (#171), from Settings: applies keep-for months to stored articles. */
export const applyRetentionNow = onCall({ timeoutSeconds: 300 }, async (request) =>
  handleApplyRetention(getFirestore(), requireUid(request.auth), request.data),
);

/** Removes the unread, unsaved, unfiled articles older than the fetcher's cutoff (#171). */
export const sweepArticles = onCall({ timeoutSeconds: 300 }, async (request) =>
  handleSweepArticles(getFirestore(), requireUid(request.auth)),
);

/** Index articles for search (#175), from Settings: once a day per gardener. */
export const indexArticles = onCall({ timeoutSeconds: 540, memory: '512MiB' }, async (request) =>
  handleIndexArticles(getFirestore(), requireUid(request.auth)),
);

/** Search across every article (#175), from the Reader's front: 500 a day per gardener. */
export const searchArticles = onCall(async (request) =>
  handleSearchArticles(getFirestore(), requireUid(request.auth), request.data),
);

/** Feedly's saves and boards (#176), from Manage feeds. */
export const importFeedlySaves = onCall(
  { memory: '512MiB', timeoutSeconds: 120 },
  async (request) =>
    handleImportFeedlySaves(getFirestore(), requireUid(request.auth), request.data),
);
