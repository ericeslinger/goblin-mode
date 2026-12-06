import {
  NoteMode,
  ProjectKind,
  RecipeMetaDef,
  type RecipeMetaValue,
  ProjectStatus,
  SEALED_FIELDS,
  type TitleSource,
  agentOf,
  fieldValue,
  isSealed,
  isSealedValue,
  isShareId,
  readRecord,
  withFieldValue,
} from '@mossgoblin/schema';
import type { FieldOpener } from './opened-texts';

// A note as the app reads it, and `toRecord`, the one place a stored
// note becomes one (DESIGN.md, One decode point), moved out of
// notes.service.ts unchanged (#349, 2026-12-02). NotesService
// re-exports `NoteRecord`, `SEALED_TITLE` and `toRecord`.

/** A note as the app lists and opens it. */
export interface NoteRecord {
  id: string;
  body: string;
  title: string;
  titleSource: TitleSource;
  /** 'text', 'sketch', 'concept' or 'template'. */
  kind: string;
  /** A template's mode: 'living' or 'entry' (#36); none reads as entry. */
  templateMode?: string;
  /** The template a note was made from. */
  fromTemplate?: string;
  /**
   * Instructions for Claude: a template's, once moved out of its body
   * (#111), or since #231 any note's that takes them.
   */
  instructions?: string;
  /** How the note takes new material (#231): 'list', 'log' or 'synthesis'. */
  mode?: NoteMode;
  /** A recipe's source and servings (#127). */
  source?: { url?: string; attachmentId?: string; text?: string; feedItemId?: string };
  servings?: number;
  /** An import from `source.url` the app asked for (#128), and why it failed. */
  importState?: 'requested' | 'working' | 'done' | 'failed';
  importError?: string;
  /** A meal plan's first day, YYYY-MM-DD (#129). */
  periodStart?: string;
  /**
   * Sent to an assistant (#143): waiting, with Eric's ask and when, or
   * done, with the assistant's one line on what it did.
   */
  sendState?: 'queued' | 'done';
  sendAsk?: string;
  sentAt?: number;
  sendOutcome?: string;
  /** The run doing it now (#144 step 3), if Eric asked for one. */
  sendRun?: string;
  /** Sent by the server when it first settled, not by Eric (#214). */
  sentOnArrival?: boolean;
  /** Leave this note alone (#229): never sent on arrival. */
  gardenHold?: boolean;
  /** A concept's other names. */
  synonyms?: string[];
  /** A concept's type: 'person', 'project', 'mood' or 'other'. */
  conceptType?: string;
  /** A project's parent project (#41). */
  parent?: string;
  /** A project's kind: 'build' or 'content'. */
  projectKind?: ProjectKind;
  /** A project's status, e.g. 'active' or 'waiting'. */
  projectStatus?: ProjectStatus;
  /** A project's stages and item tags; a sub-project's stage (2026-10-17). */
  stages?: string[];
  itemTags?: string[];
  stage?: string;
  /** Ids this note links to (DESIGN.md, Links and concepts). */
  links: string[];
  /** e.g. 'feelings'. */
  tags?: string[];
  archived: boolean;
  /** In Trash since (#217); milliseconds, on the deleting device's clock. */
  deletedAt?: number;
  /** Milliseconds; undefined while a new note's server time is pending. */
  updatedAt?: number;
  /** When the note was made; milliseconds. */
  createdAt?: number;
  /** When the note was last settled (left after a change); milliseconds. */
  settledAt?: number;
  /** Who wrote it last: a device id (with a restore or keep suffix), or 'merge'. */
  deviceId?: string;
  /** Whether that was Eric or an assistant, and which one (#142). */
  updatedBy?: 'user' | 'claude';
  agent?: string;
  /**
   * The hash of the text the last body write replaced, when known
   * (#241): plain, or keyed (`k1.`) for a sealed note (2026-11-14).
   */
  baseHash?: string;
  /**
   * Sealed, and this device cannot open it yet (note encryption step 3a):
   * no key here, or not this note's key. `body` is then '' and `title`
   * is `SEALED_TITLE`, never the sealed text, and nothing writes to it.
   */
  locked?: true;
  /**
   * The id of the note's public copy, `shares/{shareId}`, while it is
   * shared (2026-11-26): the link's secret part.
   */
  shareId?: string;
  /**
   * A recipe's meta (#392 stage 2b, 2026-12-05): which ingredient its
   * items are where one was pinned, read leniently at this build's
   * version; absent when it has none or it does not read.
   */
  recipeMeta?: RecipeMetaValue;
  /**
   * The pantry note carries `meta.pantry` (#392 stage 3): the move
   * archived it, so On hand is the ingredients' stock, whatever the mark
   * has said on this device yet (2026-12-06, review of #398).
   */
  pantryMoved?: true;
}

/** A recipe's stored meta as this build reads it, or undefined. */
function recipeMetaOf(id: string, meta: unknown): RecipeMetaValue | undefined {
  const raw =
    meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['recipe'] : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  // Note meta holds no sealed text: read with no key, as a record is.
  return readRecord<RecipeMetaValue>(RecipeMetaDef, raw as Record<string, unknown>, {
    key: undefined,
    uid: '',
    id,
  }).value;
}

/** Whether a note's meta holds the pantry move's entry, whatever its shape. */
function hasPantryMeta(meta: unknown): boolean {
  return !!meta && typeof meta === 'object' && !!(meta as Record<string, unknown>)['pantry'];
}

/** What a note this device cannot open shows in place of its title. */
export const SEALED_TITLE = 'Sealed note';

/** The opener with no key: every sealed value stays shut. */
const NO_KEY: FieldOpener = () => undefined;

/** A recipe's source as stored, keeping only the string fields it may have. */
function recipeSource(value: unknown): NoteRecord['source'] {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  const out = Object.fromEntries(
    (['url', 'attachmentId', 'text'] as const)
      .filter((k) => typeof v[k] === 'string' && v[k])
      .map((k) => [k, v[k] as string]),
  );
  return Object.keys(out).length ? out : undefined;
}

/**
 * `data` with its other sealed fields (every one but body and title,
 * step 3d, 2026-11-13) opened with `open`, a list element by element; a
 * field that will not open is left out. Plain values pass through, and
 * with none sealed `data` comes back as it is.
 */
function openOthers(
  id: string,
  data: Record<string, unknown>,
  open: FieldOpener,
): { data: Record<string, unknown>; unopened: boolean } {
  let out = data;
  let unopened = false;
  for (const field of SEALED_FIELDS) {
    if (field === 'body' || field === 'title') continue;
    const value = fieldValue(data, field);
    if (!isSealedValue(value)) continue;
    const one = (v: string) => (isSealed(v) ? open(id, field, v) : v);
    const text = Array.isArray(value) ? value.map(one) : one(value as string);
    const shut = Array.isArray(text) ? text.some((t) => t === undefined) : text === undefined;
    if (shut) unopened = true;
    out = withFieldValue(out, field, shut ? undefined : (text as string | string[]));
  }
  return { data: out, unopened };
}

/**
 * A note as the app reads it, from its stored document: the one place
 * the app decodes a note (step 3a). A sealed `body` or `title` is opened
 * with `open`, and since step 3d (2026-11-13) every other sealed field
 * too (the other names, instructions, the Send to ask and outcome, an
 * import error, a recipe's source text); plain text passes through as
 * it always has. If any will not open the note is `locked`: its body
 * and title the placeholders, and a field that did not open left out.
 */
export function toRecord(
  id: string,
  raw: Record<string, unknown>,
  open: FieldOpener = NO_KEY,
): NoteRecord {
  const stamp = raw['updatedAt'] as { toMillis?: () => number } | null | undefined;
  const stored = { body: String(raw['body'] ?? ''), title: String(raw['title'] ?? '') };
  const body = isSealed(stored.body) ? open(id, 'body', stored.body) : stored.body;
  const title = isSealed(stored.title) ? open(id, 'title', stored.title) : stored.title;
  const { data, unopened } = openOthers(id, raw, open);
  const locked = body === undefined || title === undefined || unopened;
  return {
    id,
    body: locked ? '' : body,
    title: locked ? SEALED_TITLE : title,
    ...(locked ? { locked: true as const } : {}),
    titleSource: (data['titleSource'] as TitleSource) ?? 'words',
    kind: typeof data['kind'] === 'string' ? data['kind'] : 'text',
    ...(Array.isArray(data['synonyms']) ? { synonyms: data['synonyms'].map(String) } : {}),
    ...(typeof data['conceptType'] === 'string' ? { conceptType: data['conceptType'] } : {}),
    ...(typeof data['parent'] === 'string' ? { parent: data['parent'] } : {}),
    ...(ProjectKind.safeParse(data['projectKind']).success
      ? { projectKind: data['projectKind'] as ProjectKind }
      : {}),
    ...(ProjectStatus.safeParse(data['projectStatus']).success
      ? { projectStatus: data['projectStatus'] as ProjectStatus }
      : {}),
    ...(Array.isArray(data['stages']) ? { stages: data['stages'].map(String) } : {}),
    ...(Array.isArray(data['itemTags']) ? { itemTags: data['itemTags'].map(String) } : {}),
    ...(typeof data['stage'] === 'string' ? { stage: data['stage'] } : {}),
    ...(typeof data['templateMode'] === 'string' ? { templateMode: data['templateMode'] } : {}),
    ...(typeof data['fromTemplate'] === 'string' ? { fromTemplate: data['fromTemplate'] } : {}),
    ...(typeof data['instructions'] === 'string' ? { instructions: data['instructions'] } : {}),
    ...(NoteMode.safeParse(data['mode']).success ? { mode: data['mode'] as NoteMode } : {}),
    ...(recipeSource(data['source']) ? { source: recipeSource(data['source']) } : {}),
    ...(typeof data['servings'] === 'number' ? { servings: data['servings'] } : {}),
    ...(['requested', 'working', 'done', 'failed'].includes(data['importState'] as string)
      ? { importState: data['importState'] as NoteRecord['importState'] }
      : {}),
    ...(typeof data['importError'] === 'string' ? { importError: data['importError'] } : {}),
    ...(typeof data['periodStart'] === 'string' ? { periodStart: data['periodStart'] } : {}),
    ...(data['sendState'] === 'queued' || data['sendState'] === 'done'
      ? { sendState: data['sendState'] }
      : {}),
    ...(typeof data['sendAsk'] === 'string' && data['sendAsk'] ? { sendAsk: data['sendAsk'] } : {}),
    ...(typeof (data['sentAt'] as { toMillis?: unknown } | undefined)?.toMillis === 'function'
      ? { sentAt: (data['sentAt'] as { toMillis: () => number }).toMillis() }
      : {}),
    ...(typeof data['sendOutcome'] === 'string' ? { sendOutcome: data['sendOutcome'] } : {}),
    ...(typeof data['sendRun'] === 'string' ? { sendRun: data['sendRun'] } : {}),
    ...(data['sentOnArrival'] === true ? { sentOnArrival: true } : {}),
    ...(data['gardenHold'] === true ? { gardenHold: true } : {}),
    ...(data['updatedBy'] === 'claude' || data['updatedBy'] === 'user'
      ? { updatedBy: data['updatedBy'] }
      : {}),
    ...(data['updatedBy'] === 'claude' ? { agent: agentOf(data) } : {}),
    links: Array.isArray(data['links']) ? data['links'].map(String) : [],
    ...(Array.isArray(data['tags']) && data['tags'].length
      ? { tags: data['tags'].map(String) }
      : {}),
    archived: data['archived'] === true,
    ...(typeof (data['deletedAt'] as { toMillis?: unknown } | undefined)?.toMillis === 'function'
      ? { deletedAt: (data['deletedAt'] as { toMillis: () => number }).toMillis() }
      : {}),
    updatedAt: stamp?.toMillis?.(),
    createdAt: (data['createdAt'] as { toMillis?: () => number } | undefined)?.toMillis?.(),
    settledAt: (data['settledAt'] as { toMillis?: () => number } | undefined)?.toMillis?.(),
    ...(typeof data['deviceId'] === 'string' ? { deviceId: data['deviceId'] } : {}),
    ...(typeof data['baseHash'] === 'string' && data['baseHash']
      ? { baseHash: data['baseHash'] }
      : {}),
    ...(isShareId(data['shareId']) ? { shareId: data['shareId'] } : {}),
    ...(recipeMetaOf(id, data['meta']) ? { recipeMeta: recipeMetaOf(id, data['meta']) } : {}),
    ...(data['kind'] === 'pantry' && hasPantryMeta(data['meta']) ? { pantryMoved: true } : {}),
  };
}
