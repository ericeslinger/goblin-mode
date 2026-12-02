// NotesService's concept writes (DESIGN.md, Data model, Note: Editing
// links, and Concept page), moved out of notes.service.ts unchanged (#349
// pass 4, 2026-12-02): stub concepts planted from a body's links, a
// concept or a project's item asked for, the names waiting on this device
// until the server can make them (`goblin.pendingConcepts`,
// `goblin.pendingMoods`, `goblin.pendingItems`), and a concept's edits
// (`updateConcept`, `writeConcept`, which a rename also uses).
// NotesService stays the public face: each public function here is a
// one-line delegation there, and it keeps `making` (which names are being
// made now), the calls that make them when the notes load or the device is
// back online, and `rename`. Each function takes `ConceptsContext`, its
// part of the NotesContext the class builds (notes-context.ts): every
// write goes through its sealed api, a concept's other names are sealed
// by its `inForm`, its storage is the three waiting keys alone
// (`conceptStore`), and nothing is written through Firestore here.
// Imports run one way: notes.service.ts to this file, never back at
// runtime (sealing-boundary.spec.ts checks).
import { parseNote, wikiLinkTargets } from '@mossgoblin/editor/grammar';
import {
  type ProjectKind,
  type ProjectStatus,
  canParent,
  conceptId,
  moodTargets,
  normalizeName,
  paths,
} from '@mossgoblin/schema';
import type { ConceptsContext } from './notes-context';
import type { NotesService } from './notes.service';

/** Names linked before their concept could be made (needs the server). */
export const PENDING_CONCEPTS_KEY = 'goblin.pendingConcepts';
/** The ids among them to make as moods (#40). */
export const PENDING_MOODS_KEY = 'goblin.pendingMoods';
/** Items waiting to be made, by id: the project they go in, and their stage. */
export const PENDING_ITEMS_KEY = 'goblin.pendingItems';
type PendingItems = Record<string, { parent: string; stage?: string }>;

/**
 * Makes the concepts a body links to by names nothing answers to yet
 * (stub concepts, #29): kind 'concept', the name as written, no text.
 * A name linked on a Moods line is made a mood (#40).
 */
export function plantConcepts(ctx: ConceptsContext, body: string): void {
  const names = ctx.names();
  const moods = new Set(moodTargets(body).map(normalizeName));
  for (const target of wikiLinkTargets(parseNote(body))) {
    if (names.has(normalizeName(target))) continue;
    createConcept(ctx, target, moods.has(normalizeName(target)) ? 'mood' : 'other');
  }
}

/**
 * Asks for a stub concept for `name` and returns its id. The stub is
 * made in a transaction that writes only if the concept does not
 * exist, so it can never replace a concept another device or Claude
 * made (review on #65). A transaction needs the server: until the
 * notes have loaded and the device is online, the name waits on the
 * device and is made then. A concept in Trash by that name (its id
 * is the name's) comes back instead, as Restore brings it (review on
 * #230): its text and filing as they were.
 */
export function createConcept(
  ctx: ConceptsContext,
  name: string,
  type: 'other' | 'mood' = 'other',
): string {
  const id = conceptId(name);
  if (ctx.exists(id)) return id;
  if (ctx.trashed(id)) {
    ctx.setDeleted(id, false);
    return id;
  }
  const pending = ctx.conceptStore.get<string[]>(PENDING_CONCEPTS_KEY) ?? [];
  if (!pending.some((n) => conceptId(n) === id)) {
    ctx.conceptStore.set(PENDING_CONCEPTS_KEY, [...pending, name.trim()]);
  }
  const moods = ctx.conceptStore.get<string[]>(PENDING_MOODS_KEY) ?? [];
  if (type === 'mood' && !moods.includes(id))
    ctx.conceptStore.set(PENDING_MOODS_KEY, [...moods, id]);
  makePendingConcepts(ctx);
  return id;
}

/**
 * A new item in project `parent` (2026-10-17): a sub-project named
 * `name`, at `stage`. A name a concept already answers to files that
 * concept there instead. Made like any concept: once online.
 */
export function createItem(
  ctx: ConceptsContext,
  parent: string,
  name: string,
  stage?: string,
): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  const known = ctx.names().get(normalizeName(trimmed));
  if (known !== undefined) {
    // Only a project or a plain concept, and only where it may go: a
    // person stays a person, and a project never goes under its own
    // sub-project (review on #122).
    const concept = ctx.find(known);
    const type = concept?.conceptType ?? 'other';
    const projects = ctx.notes().filter((n) => n.conceptType === 'project');
    if (concept?.kind !== 'concept' || (type !== 'project' && type !== 'other')) return undefined;
    if (known === parent || !canParent(known, parent, projects)) return undefined;
    updateConcept(ctx, known, { conceptType: 'project', parent, ...(stage ? { stage } : {}) });
    return known;
  }
  const id = conceptId(trimmed);
  const items = ctx.conceptStore.get<PendingItems>(PENDING_ITEMS_KEY) ?? {};
  ctx.conceptStore.set(PENDING_ITEMS_KEY, {
    ...items,
    [id]: { parent, ...(stage ? { stage } : {}) },
  });
  return createConcept(ctx, trimmed);
}

/** Makes the concepts waiting on this device, where it can. */
export function makePendingConcepts(ctx: ConceptsContext): void {
  const uid = ctx.uid;
  if (!ctx.ready || !uid || !ctx.online()) return;
  for (const name of ctx.conceptStore.get<string[]>(PENDING_CONCEPTS_KEY) ?? []) {
    const id = conceptId(name);
    if (ctx.exists(id)) {
      donePending(ctx, id);
      continue;
    }
    // Named again while in Trash: brought back, not made (review on #230).
    if (ctx.trashed(id)) {
      ctx.setDeleted(id, false);
      donePending(ctx, id);
      continue;
    }
    if (ctx.making.has(id)) continue;
    ctx.making.add(id);
    const now = ctx.api.serverTime();
    const item = (ctx.conceptStore.get<PendingItems>(PENDING_ITEMS_KEY) ?? {})[id];
    const stub = {
      kind: 'concept',
      body: '',
      title: name,
      // The name is Eric's: a settle never retitles a concept.
      titleSource: 'user',
      conceptType: item
        ? 'project'
        : (ctx.conceptStore.get<string[]>(PENDING_MOODS_KEY) ?? []).includes(id)
          ? 'mood'
          : 'other',
      ...(item ? { parent: item.parent, ...(item.stage ? { stage: item.stage } : {}) } : {}),
      synonyms: [],
      links: [],
      tags: [],
      archived: false,
      createdAt: now,
      updatedAt: now,
      updatedBy: 'user',
      deviceId: ctx.deviceId(),
    };
    ctx.api
      .createIfAbsent(paths.note(uid, id), stub)
      // Not made: it is there already. Known here, or in Trash, it is
      // done now; otherwise it waits for the snapshot that shows it, so
      // one in Trash this device has not seen yet still comes back.
      .then((made) => {
        if (made || ctx.exists(id)) donePending(ctx, id);
        else if (ctx.trashed(id)) {
          ctx.setDeleted(id, false);
          donePending(ctx, id);
        }
      })
      // Offline after all, or refused: it stays waiting for next time.
      .catch((err) => console.warn('concept not made yet', err))
      .finally(() => ctx.making.delete(id));
  }
}

function donePending(ctx: ConceptsContext, id: string): void {
  const pending = ctx.conceptStore.get<string[]>(PENDING_CONCEPTS_KEY) ?? [];
  const rest = pending.filter((n) => conceptId(n) !== id);
  if (rest.length) ctx.conceptStore.set(PENDING_CONCEPTS_KEY, rest);
  else ctx.conceptStore.remove(PENDING_CONCEPTS_KEY);
  const moods = (ctx.conceptStore.get<string[]>(PENDING_MOODS_KEY) ?? []).filter((m) => m !== id);
  if (moods.length) ctx.conceptStore.set(PENDING_MOODS_KEY, moods);
  else ctx.conceptStore.remove(PENDING_MOODS_KEY);
  const { [id]: _made, ...items } = ctx.conceptStore.get<PendingItems>(PENDING_ITEMS_KEY) ?? {};
  if (Object.keys(items).length) ctx.conceptStore.set(PENDING_ITEMS_KEY, items);
  else ctx.conceptStore.remove(PENDING_ITEMS_KEY);
}

/**
 * Changes a concept's name, type or other names. A new name keeps the
 * id (derived from the first name) and adds the old one as a synonym,
 * so links written with it still land (#30). A name another note
 * already answers to is refused, so a concept can never take over
 * another's links (review on #66); the refused names are returned.
 * The exception is an empty stub concept (no text, no other names),
 * made by linking the name before it was known to mean this concept:
 * it is folded in, archived with `mergedInto`, never deleted.
 */
export function updateConcept(
  ctx: ConceptsContext,
  id: string,
  change: {
    title?: string;
    conceptType?: string;
    synonyms?: string[];
    /** A project's parent; null makes it top level. */
    parent?: string | null;
    projectKind?: ProjectKind;
    projectStatus?: ProjectStatus;
    /** A project's stages and item tags, in order (2026-10-17). */
    stages?: string[];
    itemTags?: string[];
    /** A sub-project's stage; null clears it. */
    stage?: string | null;
    tags?: string[];
  },
): string[] {
  const { refused, written } = writeConcept(ctx, id, change);
  written?.catch(ctx.report);
  return refused;
}

/** `updateConcept`'s write of the concept, absent when nothing was written. */
export function writeConcept(
  ctx: ConceptsContext,
  id: string,
  change: Parameters<NotesService['updateConcept']>[1],
): { refused: string[]; written?: Promise<void> } {
  const concept = ctx.find(id);
  if (!ctx.uid || concept?.kind !== 'concept') return { refused: [] };
  const names = ctx.names();
  const refused: string[] = [];
  const folded = new Set<string>();
  const free = (name: string) => {
    const owner = names.get(normalizeName(name));
    if (owner === undefined || owner === id) return true;
    const stub = ctx.find(owner);
    if (stub?.kind === 'concept' && !stub.locked && !stub.body.trim() && !stub.synonyms?.length) {
      folded.add(owner);
      return true;
    }
    refused.push(name.trim());
    return false;
  };
  const update: Record<string, unknown> = {};
  let synonyms = change.synonyms ?? concept.synonyms ?? [];
  const title = change.title?.trim();
  if (title && title !== concept.title && free(title)) {
    update['title'] = title;
    update['titleSource'] = 'user';
    if (!synonyms.some((s) => normalizeName(s) === normalizeName(concept.title))) {
      synonyms = [...synonyms, concept.title];
    }
  }
  const named = (update['title'] as string | undefined) ?? concept.title;
  const clean = [...new Map(synonyms.map((s) => [normalizeName(s), s.trim()])).values()].filter(
    (s) => s && normalizeName(s) !== normalizeName(named) && free(s),
  );
  let unsealable: unknown;
  if (change.synonyms || update['title']) {
    // In the form the note keeps them (step 3d): sealed beside a sealed
    // title too, since a rename keeps the old title among them.
    try {
      update['synonyms'] = ctx.inForm(id, 'synonyms', clean);
    } catch (err) {
      unsealable = err;
    }
  }
  if (change.conceptType) update['conceptType'] = change.conceptType;
  if (change.parent === null) update['parent'] = ctx.api.removeField();
  else if (change.parent !== undefined) {
    const projects = ctx.notes().filter((n) => n.conceptType === 'project');
    if (change.parent !== id && canParent(id, change.parent, projects)) {
      update['parent'] = change.parent;
    }
  }
  if (change.projectKind) update['projectKind'] = change.projectKind;
  if (change.projectStatus) update['projectStatus'] = change.projectStatus;
  const tidy = (list: string[]) => [...new Set(list.map((n) => n.trim()).filter(Boolean))];
  if (change.stages) update['stages'] = tidy(change.stages);
  if (change.itemTags) update['itemTags'] = tidy(change.itemTags);
  if (change.stage === null) update['stage'] = ctx.api.removeField();
  else if (change.stage !== undefined) update['stage'] = change.stage;
  if (change.tags) update['tags'] = tidy(change.tags);
  // Not written at all rather than without its other names; a rename
  // stays kept (rename) until it can be.
  if (unsealable) return { refused, written: Promise.reject(unsealable) };
  if (Object.keys(update).length === 0) return { refused };
  const path = paths.note(ctx.uid, id);
  const stamp = {
    updatedAt: ctx.api.serverTime(),
    updatedBy: 'user',
    deviceId: ctx.deviceId(),
  };
  const written = ctx.api.set(path, { ...update, ...stamp }, true);
  for (const stub of folded) {
    const merged = { archived: true, mergedInto: id, ...stamp };
    ctx.api.set(paths.note(ctx.uid, stub), merged, true).catch(ctx.report);
  }
  return { refused, written };
}
