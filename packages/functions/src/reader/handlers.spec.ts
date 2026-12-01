import { describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { paths } from '@mossgoblin/schema';
import { fakeDb } from '../testing/fake-firestore';
import { DAILY_IMPORTS } from './feedly';
import {
  ARTICLE_STALE_MS,
  DAILY_ARTICLES,
  DAILY_DISCOVERIES,
  DAILY_INDEXES,
  DAILY_SEARCHES,
  DAILY_STAMPS,
  REFRESH_EVERY_MS,
  handleApplyRetention,
  handleDiscoverFeeds,
  handleFetchArticle,
  handleImportFeedlySaves,
  handleIndexArticles,
  handleRefreshFeeds,
  handleSearchArticles,
  handleStampFeedItems,
  handleSweepArticles,
  validMonths,
} from './handlers';

const UID = 'u1';
const NOW = Date.parse('2026-11-30T12:00:00Z');
const DAY = '2026-11-30';
const USAGE = paths.usage(UID, DAY);

async function expectHttpsError(work: () => Promise<unknown>, code: string) {
  let caught: unknown;
  try {
    await work();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(HttpsError);
  expect((caught as HttpsError).code).toBe(code);
  return caught as HttpsError;
}

describe('reader callable handlers', () => {
  describe('handleRefreshFeeds', () => {
    it('enforces the 5-minute rate limit and reports remaining minutes', async () => {
      const store = new Map<string, Record<string, unknown>>([
        [USAGE, { feedRefreshAt: Timestamp.fromMillis(NOW - REFRESH_EVERY_MS + 90_000) }],
      ]);
      const err = await expectHttpsError(
        () => handleRefreshFeeds(fakeDb(store), UID, { now: () => NOW }),
        'resource-exhausted',
      );
      expect(err.message).toContain('2 minutes');
    });

    it('clears feedRefreshAt when refresh fails so the user can retry immediately', async () => {
      const store = new Map<string, Record<string, unknown>>();
      await expect(
        handleRefreshFeeds(fakeDb(store), UID, {
          now: () => NOW,
          markAllDue: vi.fn(async () => 2),
          refresh: vi.fn(async () => {
            throw new Error('network down');
          }),
        }),
      ).rejects.toThrow('network down');
      expect(store.get(USAGE)?.['feedRefreshAt']).toBeUndefined();
    });

    it('runs markAllDue and refreshDue when allowed', async () => {
      const store = new Map<string, Record<string, unknown>>();
      const markAllDue = vi.fn(async () => 3);
      const refresh = vi.fn(async () => ({ fetched: 3, added: 7, failed: 0, skipped: 0 }));
      const out = await handleRefreshFeeds(fakeDb(store), UID, {
        now: () => NOW,
        markAllDue,
        refresh,
      });
      expect(out).toEqual({ fetched: 3, added: 7, failed: 0, skipped: 0 });
      expect(markAllDue).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledOnce();
    });
  });

  describe('handleStampFeedItems', () => {
    it('refuses once DAILY_STAMPS is reached', async () => {
      const store = new Map<string, Record<string, unknown>>([
        [USAGE, { stampRuns: DAILY_STAMPS }],
      ]);
      await expectHttpsError(
        () => handleStampFeedItems(fakeDb(store), UID, { now: () => NOW }),
        'resource-exhausted',
      );
    });

    it('increments stampRuns and returns the stamp outcome', async () => {
      const store = new Map<string, Record<string, unknown>>();
      const out = await handleStampFeedItems(fakeDb(store), UID, {
        now: () => NOW,
        stamp: vi.fn(async () => ({ stamped: 12, done: true, more: false })),
      });
      expect(out).toEqual({ stamped: 12, done: true, more: false });
      expect(store.get(USAGE)?.['stampRuns']).toBe(1);
    });
  });

  describe('handleFetchArticle', () => {
    it('rejects missing itemId and missing articles', async () => {
      const db = fakeDb(new Map());
      await expectHttpsError(() => handleFetchArticle(db, UID, {}), 'invalid-argument');
      await expectHttpsError(() => handleFetchArticle(db, UID, { itemId: 'missing' }), 'not-found');
    });

    it('short-circuits when readerState is already done without spending quota', async () => {
      const store = new Map<string, Record<string, unknown>>([
        [paths.feedItem(UID, 'i1'), { readerState: 'done', link: 'https://a.test/1' }],
      ]);
      const out = await handleFetchArticle(
        fakeDb(store),
        UID,
        { itemId: 'i1' },
        {
          now: () => NOW,
        },
      );
      expect(out).toEqual({ state: 'done' });
      expect(store.has(USAGE)).toBe(false);
    });

    it('refuses a fresh in-flight claim but reclaims a stale one', async () => {
      const freshStore = new Map<string, Record<string, unknown>>([
        [
          paths.feedItem(UID, 'i1'),
          {
            readerState: 'working',
            updatedAt: Timestamp.fromMillis(NOW - ARTICLE_STALE_MS + 10_000),
            link: 'https://a.test/1',
          },
        ],
      ]);
      await expectHttpsError(
        () => handleFetchArticle(fakeDb(freshStore), UID, { itemId: 'i1' }, { now: () => NOW }),
        'already-exists',
      );

      const staleStore = new Map<string, Record<string, unknown>>([
        [
          paths.feedItem(UID, 'i1'),
          {
            readerState: 'working',
            updatedAt: Timestamp.fromMillis(NOW - ARTICLE_STALE_MS - 1_000),
            link: 'https://a.test/1',
            title: 'Garden notes',
            content: '',
          },
        ],
      ]);
      const html =
        '<html><body><article><h1>Garden notes</h1><p>' +
        'Tomatoes grow best in warm soil with steady water and bright sun all summer long. '.repeat(
          3,
        ) +
        '</p></article></body></html>';
      const out = await handleFetchArticle(
        fakeDb(staleStore),
        UID,
        { itemId: 'i1' },
        {
          now: () => NOW,
          fetchPage: vi.fn(async () => ({
            url: 'https://a.test/1',
            contentType: 'text/html; charset=utf-8',
            bytes: new TextEncoder().encode(html),
          })),
        },
      );
      expect(out.state).toBe('done');
      expect(staleStore.get(paths.feedItem(UID, 'i1'))?.['readerState']).toBe('done');
      expect(staleStore.get(USAGE)?.['articles']).toBe(1);
    });

    it('enforces DAILY_ARTICLES quota', async () => {
      const store = new Map<string, Record<string, unknown>>([
        [paths.feedItem(UID, 'i1'), { link: 'https://a.test/1', title: 'T' }],
        [USAGE, { articles: DAILY_ARTICLES }],
      ]);
      await expectHttpsError(
        () => handleFetchArticle(fakeDb(store), UID, { itemId: 'i1' }, { now: () => NOW }),
        'resource-exhausted',
      );
    });

    it('marks the item failed when the fetched page is not HTML', async () => {
      const store = new Map<string, Record<string, unknown>>([
        [paths.feedItem(UID, 'i1'), { link: 'https://a.test/file.pdf', title: 'PDF' }],
      ]);
      await expectHttpsError(
        () =>
          handleFetchArticle(
            fakeDb(store),
            UID,
            { itemId: 'i1' },
            {
              now: () => NOW,
              fetchPage: vi.fn(async () => ({
                url: 'https://a.test/file.pdf',
                contentType: 'application/pdf',
                bytes: new Uint8Array([1, 2, 3]),
              })),
            },
          ),
        'unavailable',
      );
      expect(store.get(paths.feedItem(UID, 'i1'))?.['readerState']).toBe('failed');
      expect(store.get(paths.feedItem(UID, 'i1'))?.['readerError']).toBe('the page is not HTML');
    });
  });

  describe('handleDiscoverFeeds', () => {
    it('rejects non-http URLs and enforces DAILY_DISCOVERIES', async () => {
      const db = fakeDb(new Map([[USAGE, { discoveries: DAILY_DISCOVERIES }]]));
      await expectHttpsError(
        () => handleDiscoverFeeds(db, UID, { url: 'ftp://x.test' }),
        'invalid-argument',
      );
      await expectHttpsError(
        () => handleDiscoverFeeds(db, UID, { url: 'https://x.test' }, { now: () => NOW }),
        'resource-exhausted',
      );
    });

    it('throws not-found when discovery finds zero feeds', async () => {
      const store = new Map<string, Record<string, unknown>>();
      await expectHttpsError(
        () =>
          handleDiscoverFeeds(
            fakeDb(store),
            UID,
            { url: 'https://x.test' },
            {
              now: () => NOW,
              discover: vi.fn(async () => ({ feeds: [] })),
            },
          ),
        'not-found',
      );
    });
  });

  describe('handleApplyRetention & handleSweepArticles', () => {
    it('validates keepMonths bounds and delegates', async () => {
      expect(validMonths(1)).toBe(true);
      expect(validMonths(120)).toBe(true);
      expect(validMonths(0)).toBe(false);
      expect(validMonths(121)).toBe(false);
      expect(validMonths(1.5)).toBe(false);

      const db = fakeDb(new Map());
      await expectHttpsError(
        () => handleApplyRetention(db, UID, { keepMonths: 0 }),
        'invalid-argument',
      );
      const res = await handleApplyRetention(
        db,
        UID,
        { keepMonths: 6 },
        { apply: vi.fn(async () => 4) },
      );
      expect(res).toEqual({ keepMonths: 6, touched: 4 });
      const cleared = await handleApplyRetention(
        db,
        UID,
        { keepMonths: null },
        { apply: vi.fn(async () => 2) },
      );
      expect(cleared).toEqual({ keepMonths: null, touched: 2 });
    });

    it('passes the cutoff to sweepOld', async () => {
      const sweep = vi.fn(async () => 9);
      const out = await handleSweepArticles(fakeDb(new Map()), UID, {
        now: () => NOW,
        sweep,
      });
      expect(out).toEqual({ removed: 9 });
      expect(sweep).toHaveBeenCalledOnce();
    });
  });

  describe('handleIndexArticles & handleSearchArticles', () => {
    it('enforces DAILY_INDEXES', async () => {
      const store = new Map<string, Record<string, unknown>>([
        [USAGE, { indexRuns: DAILY_INDEXES }],
      ]);
      await expectHttpsError(
        () => handleIndexArticles(fakeDb(store), UID, { now: () => NOW }),
        'resource-exhausted',
      );
    });

    it('validates search query, clamps limit, and enforces DAILY_SEARCHES', async () => {
      const db = fakeDb(new Map([[USAGE, { searches: DAILY_SEARCHES }]]));
      await expectHttpsError(() => handleSearchArticles(db, UID, { q: '   ' }), 'invalid-argument');
      await expectHttpsError(
        () => handleSearchArticles(db, UID, { q: 'tomato' }, { now: () => NOW }),
        'resource-exhausted',
      );

      const okStore = new Map<string, Record<string, unknown>>();
      const search = vi.fn(async () => ({
        items: [
          {
            id: 'i1',
            data: {
              feedId: 'f1',
              title: 'Tomatoes',
              link: 'https://a.test/t',
              published: Timestamp.fromMillis(1000),
              summary: 'Growing guide',
              read: false,
              saved: true,
            },
          },
        ],
        truncated: false,
      }));
      const out = await handleSearchArticles(
        fakeDb(okStore),
        UID,
        { q: 'tomato', limit: 999 },
        {
          now: () => NOW,
          search,
        },
      );
      expect(search).toHaveBeenCalledWith(expect.anything(), UID, 'tomato', { limit: 50 });
      expect(out.items).toHaveLength(1);
      expect(out.items[0].published).toBe(1000);
    });
  });

  describe('handleImportFeedlySaves', () => {
    it('rejects invalid payloads and enforces DAILY_IMPORTS', async () => {
      const db = fakeDb(new Map([[USAGE, { imports: DAILY_IMPORTS }]]));
      await expectHttpsError(() => handleImportFeedlySaves(db, UID, null), 'invalid-argument');
      await expectHttpsError(
        () =>
          handleImportFeedlySaves(
            db,
            UID,
            { entries: [{ url: 'https://a.test/1', title: 'One' }] },
            { now: () => NOW },
          ),
        'resource-exhausted',
      );
    });
  });
});
