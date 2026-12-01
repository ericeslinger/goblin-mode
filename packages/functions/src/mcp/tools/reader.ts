// The Reader's tools (list_feed_items, get_feed_item, search_feed_items,
// clip_feed_item), Podcasts' episodes and the listening queue among
// them, moved from tools.ts as they were (#349 pass 4, third slice,
// 2026-12-01). Every article and episode is a page's words and carries
// the fromWeb label (`feedItemView`, tools/feed-view.ts); a clipping is
// a note, written through the note text boundary. `queueRanks` here
// reads the queue; the pure rule it applies is `feedView.queueRanks`.
import {
  Note,
  QUEUE_MAX,
  SEALED_FORMS,
  UNCATEGORIZED,
  clippingBody,
  hostOf,
  isWebLink,
  millisOf as millis,
  paths,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { searchItems } from '../../reader/firestore-store';
import { queryTerms } from '../../reader/terms';
import { SEALED_LEFT_OUT } from '../note-text';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import * as feedView from './feed-view';
import { type FeedIndex, type QueueRanks, feedItemView, tagsOf } from './feed-view';
import { type Data, inTrash, newId, titleIn, touchedNew } from './shared';

function feeds(ctx: ToolsContext) {
  return ctx.db.collection(paths.feeds(ctx.uid));
}

function feedItems(ctx: ToolsContext) {
  return ctx.db.collection(paths.feedItems(ctx.uid));
}

async function feedIndex(ctx: ToolsContext): Promise<FeedIndex> {
  const snap = await feeds(ctx).select('title', 'folders', 'kind').get();
  return new Map(
    snap.docs.map((d) => [
      d.id,
      {
        title: String(d.get('title') ?? ''),
        folders: Array.isArray(d.get('folders'))
          ? (d.get('folders') as unknown[]).filter((f): f is string => typeof f === 'string')
          : [],
        ...(d.get('kind') === 'podcast' ? { podcast: true } : {}),
      },
    ]),
  );
}

/** The folder names a gardener has, Uncategorized for feeds in none. */
function folderNames(ctx: ToolsContext, feeds: FeedIndex): string[] {
  return [
    ...new Set(
      [...feeds.values()].flatMap((f) => (f.folders.length ? f.folders : [UNCATEGORIZED])),
    ),
  ];
}

/**
 * Articles from the feeds the gardener follows (#163): a folder's, a
 * feed's, or what is saved; unread unless includeRead; newest first.
 * A tag (#176) narrows any of these, matched whatever its case, among
 * the newest thousand the query loads: a filter here, not an index.
 * `podcasts` (#245) keeps only the episodes of the feeds in Podcasts
 * (true) or only the Reader's own articles (false), the same way.
 * `queued` (#249) lists the listening queue instead, in its order.
 * Every episode in the queue says `queued: true` and its
 * `queuePosition`, 1 the next to play.
 */
export async function listFeedItems(
  ctx: ToolsContext,
  args: {
    folder?: string;
    feedId?: string;
    saved?: boolean;
    includeRead?: boolean;
    tag?: string;
    podcasts?: boolean;
    queued?: boolean;
    limit?: number;
  },
) {
  const feeds = await feedIndex(ctx);
  const queue = await queueRanks(ctx, feeds);
  if (args.queued) {
    const ids = [...queue.keys()].slice(0, Math.min(Math.max(1, args.limit ?? 50), 200));
    if (!ids.length) return [];
    const docs = await ctx.db.getAll(...ids.map((id) => feedItems(ctx).doc(id)));
    return docs.filter((d) => d.exists).map((d) => feedItemView(d.id, d.data()!, feeds, queue));
  }
  let only: Set<string> | undefined;
  if (args.feedId) {
    if (!feeds.has(args.feedId)) throw new ToolError(`no feed ${args.feedId}`);
    only = new Set([args.feedId]);
  } else if (args.folder?.trim()) {
    const want = args.folder.trim().toLowerCase();
    only = new Set(
      [...feeds]
        .filter(([, f]) =>
          (f.folders.length ? f.folders : [UNCATEGORIZED]).some((n) => n.toLowerCase() === want),
        )
        .map(([id]) => id),
    );
    if (!only.size) {
      throw new ToolError(
        `no folder ${args.folder}; the folders are ${folderNames(ctx, feeds).join(', ') || '(none)'}`,
      );
    }
  }
  const limit = Math.min(Math.max(1, args.limit ?? 50), 200);
  const items = feedItems(ctx);
  const kind = args.podcasts;
  // Episodes alone: an episode is new until heard, whatever was read
  // of its notes (#245), so the default leaves out the heard ones,
  // not the ones whose notes were read (review on #247).
  const unheard = kind === true && !args.saved && !args.includeRead;
  const q = args.saved
    ? items.where('saved', '==', true)
    : args.includeRead || unheard
      ? items
      : items.where('read', '==', false);
  const tag = args.tag?.trim().toLowerCase();
  const snap = await q
    .orderBy('published', 'desc')
    .limit(only || tag || kind !== undefined ? 1000 : limit)
    .get();
  return snap.docs
    .filter((d) => !only || only.has(String(d.get('feedId'))))
    .filter((d) => kind === undefined || !!feeds.get(String(d.get('feedId')))?.podcast === kind)
    .filter((d) => !unheard || d.get('played') !== true)
    .filter((d) => !tag || tagsOf(d.data()).some((t) => t.toLowerCase() === tag))
    .slice(0, limit)
    .map((d) => feedItemView(d.id, d.data(), feeds, queue));
}

/** The listening queue's places (#249), read once: at most `QUEUE_MAX`, as the app listens to. */
async function queueRanks(ctx: ToolsContext, feeds: FeedIndex): Promise<QueueRanks> {
  const snap = await feedItems(ctx)
    .orderBy('queue')
    .select('feedId', 'queue', 'enclosure')
    .limit(QUEUE_MAX)
    .get();
  return feedView.queueRanks(
    snap.docs.map((d) => ({ id: d.id, data: d.data() })),
    feeds,
  );
}

/** One article (#163): its text as the feed gave it, or the page's when reader mode fetched it, a stretch at a time. */
export async function getFeedItem(
  ctx: ToolsContext,
  args: { id: string; offset?: number; limit?: number },
) {
  const doc = await feedItems(ctx).doc(args.id).get();
  if (!doc.exists) throw new ToolError(`no article ${args.id}`);
  const d = doc.data()!;
  const text = String(d['readerContent'] || d['content'] || '');
  const offset = Math.max(0, args.offset ?? 0);
  const limit = Math.min(Math.max(1, args.limit ?? 20_000), 100_000);
  const end = Math.min(text.length, offset + limit);
  const feeds = await feedIndex(ctx);
  return {
    ...feedItemView(doc.id, d, feeds, await queueRanks(ctx, feeds)),
    text: text.slice(offset, end),
    offset,
    total: text.length,
    ...(end < text.length ? { nextOffset: end } : {}),
  };
}

/**
 * Articles whose title or text hold every word of a query (#163),
 * newest first. Across every article stored, by the word index
 * (#175, `searchItems`): only the last `days` when asked. Where the
 * index cannot answer (only stop words, the index not built yet, or
 * nothing indexed matches) the last `days` (30) are matched word by
 * word too, as before. When the index stopped with older articles
 * unread, the result is `{ items, truncated: true }` rather than the
 * list (review on #197).
 */
export async function searchFeedItems(
  ctx: ToolsContext,
  args: { query: string; days?: number; limit?: number },
) {
  const words = args.query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) throw new ToolError('query must have a word');
  const limit = Math.min(Math.max(1, args.limit ?? 10), 50);
  const terms = queryTerms(args.query);
  const feeds = await feedIndex(ctx);
  const hit = (id: string, data: Data) => {
    const text = String(data['readerContent'] || data['content'] || '');
    const lower = text.toLowerCase();
    // Where the first word shows; a stem when the word itself does not.
    const at = [...words, ...terms].map((w) => lower.indexOf(w)).find((i) => i >= 0) ?? 0;
    const snippet = text
      .slice(Math.max(0, at - 120), at + 200)
      .replace(/\s+/g, ' ')
      .trim();
    return { ...feedItemView(id, data, feeds), snippet };
  };
  const since =
    args.days === undefined
      ? undefined
      : ctx.now() - Math.min(Math.max(1, args.days), 365) * 86_400_000;
  const found = await searchItems(ctx.db, ctx.uid, args.query, {
    limit,
    since,
    now: ctx.now(),
  });
  const items = found.items.map((f) => hit(f.id, f.data));
  return found.truncated ? { items, truncated: true } : items;
}

/**
 * Files an article in the garden (#163), as File in the garden does in
 * the app: a note of kind clipping, titled as the article is, its
 * body the source line and the article's markdown as the fetcher
 * stored it (page words escaped, so none read as syntax), with
 * `source` naming the page and the item. Filed already: that note.
 */
export async function clipFeedItem(ctx: ToolsContext, args: { id: string; tags?: string[] }) {
  const ref = feedItems(ctx).doc(args.id);
  const doc = await ref.get();
  if (!doc.exists) throw new ToolError(`no article ${args.id}`);
  const d = doc.data()!;
  if (typeof d['noteId'] === 'string' && d['noteId']) {
    const note = await ctx.readNote(d['noteId']);
    // Filed into a note now in Trash (#217): filed again, as for one not there.
    if (note.exists && !inTrash(note.known())) {
      const title = note.known()!['title'];
      return title === undefined && note.locked
        ? { id: note.id, sealed: SEALED_LEFT_OUT, alreadyFiled: true }
        : { id: note.id, title, alreadyFiled: true };
    }
  }
  const feeds = await feedIndex(ctx);
  // Only a web link is kept, in the body and in `source` (review on #168).
  const link = typeof d['link'] === 'string' && isWebLink(d['link']) ? d['link'] : '';
  const now = Timestamp.fromMillis(ctx.now());
  const data = Note.parse({
    kind: 'clipping',
    body: clippingBody({
      title: String(d['title'] ?? ''),
      link,
      feedTitle: feeds.get(String(d['feedId']))?.title ?? '',
      ...(typeof d['author'] === 'string' && d['author'] ? { author: d['author'] } : {}),
      published: millis(d['published']) ?? ctx.now(),
      content: String(d['readerContent'] || d['content'] || ''),
    }),
    title: String(d['title'] ?? '').trim() || hostOf(link) || 'Clipping',
    // The article's own title stays: no settle retitles it.
    titleSource: 'user',
    links: [],
    tags: args.tags ?? [],
    archived: false,
    source: { ...(link ? { url: link } : {}), feedItemId: doc.id },
    createdAt: now,
    updatedAt: now,
    ...ctx.by(),
  });
  const id = newId();
  const batch = ctx.db.batch();
  // A page's words, but a note like any other: born sealed (2026-11-15).
  const forms = SEALED_FORMS;
  await ctx.writeNote(batch, 'set', ctx.notes().doc(id), data);
  batch.update(ref, { noteId: id, updatedAt: now });
  const filed = titleIn(data.title, forms);
  batch.set(
    ...ctx.activity(
      'clip_feed_item',
      `Filed ${filed === data.title ? `“${filed}”` : filed} from the Reader`,
      [touchedNew(id, data, forms)],
    ),
  );
  await batch.commit();
  return { id, title: data.title };
}
