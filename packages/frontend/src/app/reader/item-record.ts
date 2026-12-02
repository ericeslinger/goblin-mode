/**
 * An article as the app shows it, and how a stored item becomes one
 * (#349 pass 4, 2026-12-02): moved verbatim out of `items.service.ts`,
 * which re-exports what it exported. Pure: no injection, no state.
 */
import { isQueueOrder } from '@mossgoblin/schema';

/** A podcast episode's audio (#178), as the fetcher stored it. */
export interface EnclosureRecord {
  url: string;
  type: string;
  bytes?: number;
  seconds?: number;
}

/** An article as the app shows it (#162). */
export interface ItemRecord {
  id: string;
  feedId: string;
  title: string;
  link: string;
  author?: string;
  /** Milliseconds. */
  published: number;
  summary: string;
  content: string;
  read: boolean;
  saved: boolean;
  /** The reading-queue record Save for later made (#163). */
  attachmentId?: string;
  /** The clipping File in the garden made (#163). */
  noteId?: string;
  readerState?: 'requested' | 'working' | 'done' | 'failed';
  readerContent?: string;
  readerError?: string;
  /** An episode's audio, artwork and number (#178); an item with audio is an episode. */
  enclosure?: EnclosureRecord;
  image?: string;
  episode?: number;
  /** The Feedly boards it was on (#176), as the import kept them. */
  tags?: string[];
  /** Where the episode was left, in seconds (#179). */
  position?: number;
  /** When that was, milliseconds, the server's clock once it has the write. */
  playedAt?: number;
  /** Heard to the end (#179). */
  played?: boolean;
  /** Its place in the listening queue (#249), ascending; absent when not queued. */
  queue?: number;
}

const isWeb = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\//i.test(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** The enclosure as stored, when it is one (#178). */
function toEnclosure(v: unknown): EnclosureRecord | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const e = v as Record<string, unknown>;
  if (!isWeb(e['url'])) return undefined;
  return {
    url: e['url'],
    type: typeof e['type'] === 'string' ? e['type'] : '',
    ...(isNum(e['bytes']) ? { bytes: e['bytes'] } : {}),
    ...(isNum(e['seconds']) ? { seconds: e['seconds'] } : {}),
  };
}

export function toItem(id: string, d: Record<string, unknown>): ItemRecord {
  const at = (d['published'] as { toMillis?: () => number } | undefined)?.toMillis?.();
  const enclosure = toEnclosure(d['enclosure']);
  const playedAt = (d['playedAt'] as { toMillis?: () => number } | undefined)?.toMillis?.();
  return {
    id,
    feedId: String(d['feedId'] ?? ''),
    title: String(d['title'] ?? ''),
    link: typeof d['link'] === 'string' ? d['link'] : '',
    ...(typeof d['author'] === 'string' && d['author'] ? { author: d['author'] } : {}),
    published: at ?? 0,
    summary: String(d['summary'] ?? ''),
    content: String(d['content'] ?? ''),
    read: d['read'] === true,
    saved: d['saved'] === true,
    ...(Array.isArray(d['tags']) && d['tags'].length
      ? { tags: d['tags'].filter((t): t is string => typeof t === 'string') }
      : {}),
    ...(typeof d['attachmentId'] === 'string' ? { attachmentId: d['attachmentId'] } : {}),
    ...(typeof d['noteId'] === 'string' ? { noteId: d['noteId'] } : {}),
    ...(['requested', 'working', 'done', 'failed'].includes(String(d['readerState']))
      ? { readerState: d['readerState'] as ItemRecord['readerState'] }
      : {}),
    ...(typeof d['readerContent'] === 'string' ? { readerContent: d['readerContent'] } : {}),
    ...(typeof d['readerError'] === 'string' ? { readerError: d['readerError'] } : {}),
    ...(enclosure ? { enclosure } : {}),
    ...(isWeb(d['image']) ? { image: d['image'] } : {}),
    ...(isNum(d['episode']) ? { episode: d['episode'] } : {}),
    ...(isNum(d['position']) && d['position'] >= 0 ? { position: d['position'] } : {}),
    ...(isNum(playedAt) ? { playedAt } : {}),
    ...(d['played'] === true ? { played: true } : {}),
    ...(isQueueOrder(d['queue']) ? { queue: d['queue'] } : {}),
  };
}
