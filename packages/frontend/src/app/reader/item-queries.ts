/**
 * The Reader's queries as plain data, and their limits (#349 pass 4,
 * 2026-12-02): moved verbatim out of `items.service.ts`, which
 * re-exports them; `DB` runs them. Pure: no injection, no state.
 */
import { QUEUE_MAX } from '@mossgoblin/schema';
import type { Query } from '../data/db';

/** The newest unread articles the app listens to; the rest come as these are read. */
export const UNREAD_LIMIT = 1000;

/** Recently read articles kept at hand, for Show read and undo. */
export const READ_LIMIT = 200;

/**
 * Each show's newest episodes the app listens to (#245), read or not,
 * so one whose notes were read stays at hand until it is heard.
 */
export const EPISODES_PER_SHOW = 100;

/**
 * The listening queue's episodes the app listens to at most (#249):
 * the queue's cap, shared with the fetcher and the assistant (review on
 * #252), so nothing is queued that the app would not show.
 */
export const QUEUE_LIMIT = QUEUE_MAX;

/** Which articles a listener follows. */
export type Shelf = 'unread' | 'read' | 'saved';

/**
 * Whose items a shelf's listener reads (#248; Eric, 2026-11-11: a
 * module owns its records, and no other module's query reads them):
 * the Reader's (`podcast == false`) or Podcasts' (`podcast == true`),
 * once the server's note says every item carries the stamp. Undefined
 * is the query from before the stamp, both modules' items together.
 */
export type ShelfPart = 'reader' | 'podcasts';

/**
 * A shelf's query (#162): unread and saved by date, read by when it was
 * read, newest first, each at its limit; with `part`, only that
 * module's own (#248), as an item without the stamp matches neither.
 */
export function shelfQuery(shelf: Shelf, part?: ShelfPart): Query {
  const own = part === undefined ? [] : [['podcast', '==', part === 'podcasts'] as const];
  return shelf === 'unread'
    ? {
        where: [['read', '==', false], ...own],
        orderBy: ['published', 'desc'],
        limit: UNREAD_LIMIT,
      }
    : shelf === 'read'
      ? { where: [['read', '==', true], ...own], orderBy: ['readAt', 'desc'], limit: READ_LIMIT }
      : {
          where: [['saved', '==', true], ...own],
          orderBy: ['published', 'desc'],
          limit: UNREAD_LIMIT,
        };
}

/** One show's newest episodes, read or not (#245), newest first. */
export const feedQuery = (feedId: string): Query => ({
  where: [['feedId', '==', feedId]],
  orderBy: ['published', 'desc'],
  limit: EPISODES_PER_SHOW,
});

/**
 * One show's episodes published at or before `before` (a stored time,
 * `DB.timestamp`), newest first, at most `count` (#246, Show older
 * episodes), by the index `feedQuery` uses.
 */
export const pageQuery = (feedId: string, before: unknown, count: number): Query => ({
  where: [
    ['feedId', '==', feedId],
    ['published', '<=', before],
  ],
  orderBy: ['published', 'desc'],
  limit: count,
});

/**
 * The listening queue (#249): every item with a `queue`, ascending
 * (`orderBy('queue')` holds only the items that have one), whatever
 * each show's newest hundred holds.
 */
export const QUEUE_QUERY: Query = { orderBy: ['queue'], limit: QUEUE_LIMIT };
