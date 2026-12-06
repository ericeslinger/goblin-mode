// The organizing tools (create_concept, list_concepts, get_backlinks,
// link_notes, split_note, merge_notes, refile, suggest_changes,
// archive_note), moved from tools.ts as they were (#349 pass 4, fourth
// slice, 2026-12-01). They move Eric's text without rewording it: a
// split or merge is checked word for word (`cutsOf`, `joined`), a merge
// archives its originals and deletes nothing, and every read and write
// of a note goes through the note text boundary, reached through
// ToolsContext. `checkParent`, `linkName` and `withSeeAlso` are still
// exported from tools.ts, for put back.
import { findWikiLinks } from '@mossgoblin/editor/grammar';
import {
  type ConceptType,
  Note,
  type ProjectKind,
  type ProjectStatus,
  type Touched,
  conceptId,
  bodyTitle,
  nameIndex,
  normalizeName,
  resolveLinks,
  sentenceAround,
  withProjectSections,
  recordForm,
  SEALED_FORMS,
} from '@mossgoblin/schema';
import {
  type CollectionReference,
  FieldValue,
  type Transaction,
  Timestamp,
} from 'firebase-admin/firestore';
import type { RawProposal } from '../../organize/proposals';
import { storeSuggestions } from '../../organize/store';
import { SEALED_LEFT_OUT, shownTitle } from '../note-text';
import { ToolError } from '../tool-error';
import { cutsOf, joined } from '../verbatim';
import type { ToolsContext } from './context';
import { movedListRefusal } from './kitchen';
import { movedPlanRefusal } from './week';
import {
  type Data,
  MAX_NAME,
  MAX_NAMES,
  inTrash,
  iso,
  linkable,
  nameList,
  nameOf,
  named,
  newId,
  plural,
  targetsOf,
  titleIn,
  touched,
  touchedNew,
  trashError,
  unique,
  withSkipped,
  withoutDeletes,
} from './shared';

/** The most notes one split or merge may make or take. */
const MAX_PIECES = 20;

/** The name a link to note `id` (data `d`) can use: its title or another name that reaches it. */
export function linkName(id: string, d: Data, index: Map<string, string>): string | undefined {
  return [String(d['title'] ?? ''), ...((d['synonyms'] as string[]) ?? [])].find(
    (n) => linkable(n) && index.get(normalizeName(n)) === id,
  );
}

/** The assistant's own line linking `names`, under the gardener's text, which stays as it is. */
export function withSeeAlso(body: string, names: readonly string[]): string {
  return `${body.trimEnd()}\n\nSee also ${names.map((n) => `[[${n}]]`).join(', ')}`;
}

/**
 * Refuses project `parent` unless it is a live project that is neither
 * `id` nor under it. Up the parent's chain, read in `tx`, so two moves
 * at once cannot make a loop (review on #95). It said the project's
 * title too, for a record, until 2026-11-15: a record names no project
 * in the clear now that every note is sealed, so it reads no title.
 */
export async function checkParent(
  tx: Transaction,
  notes: CollectionReference,
  id: string,
  parent: string,
): Promise<void> {
  const seen = new Set<string>();
  for (let at: string | undefined = parent; at;) {
    if (at === id) throw new ToolError('a project cannot go under itself or a project under it');
    if (seen.has(at)) break;
    seen.add(at);
    const up = await tx.get(notes.doc(at));
    const data = up.data();
    if (
      !up.exists ||
      data?.['conceptType'] !== 'project' ||
      data['archived'] === true ||
      inTrash(data)
    ) {
      if (at === parent) throw new ToolError(`no project ${parent}`);
      break;
    }
    at = data['parent'] as string | undefined;
  }
}

/** The live projects in `docs`, with their parents, for filing one under another (#41). */
function projectsIn(docs: { id: string; data: Data }[]) {
  return docs
    .filter((d) => d.data['conceptType'] === 'project' && d.data['archived'] !== true)
    .map((d) => ({ id: d.id, parent: d.data['parent'] as string | undefined }));
}

/**
 * A new concept (a person, project or other named thing), with the id
 * the app would give it, so `[[name]]` links find it. Refused when the
 * name or another of its names is already a note's.
 */
export async function createConcept(
  ctx: ToolsContext,
  args: {
    name: string;
    type?: ConceptType;
    synonyms?: string[];
    body?: string;
    tags?: string[];
    /** A project's parent project, kind and status (#41). */
    parent?: string;
    kind?: ProjectKind;
    status?: ProjectStatus;
    /** A project's stages and item tags; an item's stage (2026-10-17). */
    stages?: string[];
    itemTags?: string[];
    stage?: string;
  },
) {
  const name = args.name.trim();
  if (!name) throw new ToolError('name must not be empty');
  if (name.length > MAX_NAME) throw new ToolError(`a name is at most ${MAX_NAME} characters`);
  const key = normalizeName(name);
  const synonyms = unique(args.synonyms ?? []).filter((s) => normalizeName(s) !== key);
  const tags = unique(args.tags ?? []);
  if (synonyms.length > MAX_NAMES || tags.length > MAX_NAMES)
    throw new ToolError(`at most ${MAX_NAMES} other names and ${MAX_NAMES} tags`);
  if (synonyms.some((s) => s.length > MAX_NAME))
    throw new ToolError(`a name is at most ${MAX_NAME} characters`);
  const project = args.type === 'project';
  if (!project && (args.parent || args.kind || args.status || args.stages || args.itemTags))
    throw new ToolError('only a project has a parent, a kind, a status, stages and item tags');
  if (args.stage && !args.parent) throw new ToolError('a stage is a place in a parent’s stages');
  if (project) await ctx.requireModule('projects', 'making a project');
  const stages = args.stages && nameList(args.stages);
  const itemTags = args.itemTags && nameList(args.itemTags);
  if (args.stage?.trim()) await ctx.checkStage(args.parent, args.stage.trim());
  const { docs, index: names } = await ctx.garden();
  if (args.parent && !projectsIn(docs).some((p) => p.id === args.parent))
    throw new ToolError(`no project ${args.parent}`);
  const id = conceptId(name);
  const taken = [name, ...synonyms].filter((n) => names.has(normalizeName(n)));
  if (taken.length) throw new ToolError(`already a name in the garden: ${taken.join(', ')}`);
  const now = Timestamp.fromMillis(ctx.now());
  // A project's text holds its sections; what was given goes under Overview.
  const body = project ? withProjectSections(args.body ?? '') : (args.body ?? '');
  const data = Note.parse({
    kind: 'concept',
    body,
    title: name,
    // A concept's name is Eric's: a settle never retitles it.
    titleSource: 'user',
    conceptType: args.type ?? 'other',
    ...(args.parent ? { parent: args.parent } : {}),
    ...(args.kind ? { projectKind: args.kind } : {}),
    ...(args.status ? { projectStatus: args.status } : {}),
    ...(stages ? { stages } : {}),
    ...(itemTags ? { itemTags } : {}),
    ...(args.stage?.trim() ? { stage: args.stage.trim() } : {}),
    synonyms,
    links: resolveLinks(targetsOf(body), names),
    tags,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...ctx.by(),
  });
  const ref = ctx.notes().doc(id);
  return ctx.db.runTransaction(async (tx) => {
    const had = await ctx.readNote(id, tx);
    // Naming a deleted concept again brings it back from Trash (review
    // on #230): its text, type and filing as they were, as Restore
    // does; what was given here is not applied.
    if (had.exists && inTrash(had.known())) {
      const { deletedAt: _gone, ...kept } = had.data()!;
      const update = {
        ...ctx.stamp(),
        // Its own text, so a put back of this run finds nothing to change.
        baseHash: await ctx.bodyHash(had, kept['body']),
      };
      Note.parse({ ...kept, ...update });
      await ctx.writeNote(tx, 'update', ref, { ...update, deletedAt: FieldValue.delete() });
      const title = String(kept['title'] ?? name);
      tx.set(
        ...ctx.activity('create_concept', `Brought back ${titleIn(title, had.forms)} from Trash`, [
          touched(id, kept, had.forms),
        ]),
      );
      const type = (kept['conceptType'] as string | undefined) ?? 'other';
      return { id, title, type, broughtBack: true };
    }
    if (had.exists) throw new ToolError(`${name} is already a concept (${id})`);
    // A sealed concept or recipe that did not open may have this name.
    ctx.refuseWhileUnnamed(`making the concept ${name}`);
    const forms = SEALED_FORMS;
    await ctx.writeNote(tx, 'set', ref, data);
    tx.set(
      ...ctx.activity(
        'create_concept',
        `Made ${titleIn(data.title, forms)} a ${data.conceptType === 'other' ? 'concept' : data.conceptType}`,
        [touchedNew(id, data, forms)],
      ),
    );
    return { id, title: data.title, type: data.conceptType };
  });
}

export async function listConcepts(ctx: ToolsContext, args: { type?: ConceptType }) {
  const { docs, index } = await ctx.garden();
  const counts = new Map<string, number>();
  for (const d of docs) {
    if (d.data['archived'] === true) continue;
    for (const id of resolveLinks(targetsOf(String(d.data['body'] ?? '')), index)) {
      if (id !== d.id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return docs
    .filter((d) => d.data['kind'] === 'concept' && d.data['archived'] !== true)
    .filter((d) => !args.type || (d.data['conceptType'] ?? 'other') === args.type)
    .map((d) => ({
      id: d.id,
      // A sealed name that does not open is left out, and said
      // (2026-11-12); other names too (2026-11-13).
      ...(d.namesLeftOut ? { sealed: SEALED_LEFT_OUT } : {}),
      ...(d.data['title'] === undefined && d.locked
        ? {}
        : { title: String(d.data['title'] ?? '') }),
      type: (d.data['conceptType'] as string | undefined) ?? 'other',
      synonyms: (d.data['synonyms'] as string[] | undefined) ?? [],
      ...(d.data['conceptType'] === 'project'
        ? {
            parent: d.data['parent'] as string | undefined,
            kind: d.data['projectKind'] as string | undefined,
            status: d.data['projectStatus'] as string | undefined,
            stages: d.data['stages'] as string[] | undefined,
            itemTags: d.data['itemTags'] as string[] | undefined,
            stage: d.data['stage'] as string | undefined,
          }
        : {}),
      linkedFrom: counts.get(d.id) ?? 0,
    }))
    .sort((a, b) => b.linkedFrom - a.linkedFrom || nameOf(a).localeCompare(nameOf(b)));
}

export async function getBacklinks(ctx: ToolsContext, args: { id: string }) {
  const { docs, index } = await ctx.garden();
  const live = docs.filter((d) => d.id !== args.id && d.data['archived'] !== true);
  // A sealed note that does not open is not read for links, and is counted.
  const skipped = live.filter((d) => d.locked).length;
  const found = live
    .filter((d) => !d.locked)
    .flatMap((d) => {
      const body = String(d.data['body'] ?? '');
      if (!resolveLinks(targetsOf(body), index).includes(args.id)) return [];
      const span = findWikiLinks(body).find((w) => resolveLinks([w.target], index)[0] === args.id);
      return [
        {
          id: d.id,
          title: String(d.data['title'] ?? ''),
          sentence: span ? sentenceAround(body, span.start, span.end) : '',
          updatedAt: iso(d.data['updatedAt']),
        },
      ];
    })
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return withSkipped(found, skipped, 'read for links');
}

/**
 * `recorded`: the titles in the answer as an activity entry holds them,
 * a sealed one as "Sealed note", for a caller that stores the answer
 * (proposalAccepted's outcome line); the tool's own answer is opened.
 */
/**
 * Refuses to change a note Kitchen no longer reads (#392 stage 4b,
 * 2026-12-06): the old grocery list note once the list is computed and
 * an old meal plan note once the plan has moved. Split, merge, refile
 * and link_notes's note change its text or filing, which nothing would
 * read; archiving it stays open (archive_note).
 */
async function refuseMoved(ctx: ToolsContext, id: string, note: Data, tx: Transaction) {
  const why =
    (await movedListRefusal(ctx, id, note, tx)) ?? (await movedPlanRefusal(ctx, id, note, tx));
  if (why) throw new ToolError(why);
}

export async function linkNotes(
  ctx: ToolsContext,
  args: { from: string; to: string[] },
  opts: { recorded?: boolean } = {},
) {
  const { index } = await ctx.garden();
  return ctx.db.runTransaction(async (tx) => {
    const snaps = await ctx.readNotes([args.from, ...args.to], tx);
    for (const snap of snaps) {
      if (!snap.exists) throw new ToolError(`no note ${snap.id}`);
      if (inTrash(snap.known())) throw trashError(snap.id);
      if (snap.get('archived') === true) throw new ToolError(`note ${snap.id} is archived`);
    }
    const [from, ...tos] = snaps;
    const current = from.data()!;
    await refuseMoved(ctx, from.id, current, tx);
    const body = String(current['body'] ?? '');
    const linked = new Set(resolveLinks(targetsOf(body), index));
    const names: string[] = [];
    const added: Touched[] = [];
    const linkedTo: Touched[] = [];
    for (const to of tos) {
      if (to.id === from.id) throw new ToolError('a note cannot link to itself');
      if (linked.has(to.id)) continue;
      linked.add(to.id);
      const d = to.data()!;
      const name = linkName(to.id, d, index);
      if (!name) {
        throw new ToolError(
          `nothing links to ${to.id} by name: its title is empty or names another note; ` +
            'give it its own title first',
        );
      }
      names.push(name);
      added.push(touched(to.id, d, to.forms));
      // The answer to the model names each note by its title; only what
      // is recorded (`recorded`) names a sealed one "Sealed note".
      linkedTo.push(
        opts.recorded
          ? touched(to.id, d, to.forms)
          : { id: to.id, title: String(d['title'] ?? '') },
      );
    }
    if (names.length === 0) return { id: from.id, linked: [] };
    // Claude's own line, under the gardener's text, which stays as it is.
    const next = withSeeAlso(body, names);
    const update: Data = {
      ...ctx.stamp(),
      body: next,
      baseHash: await ctx.bodyHash(from, body),
      links: ctx.relink(next, index, current['links']),
    };
    Note.parse({ ...current, ...update });
    await ctx.writeNote(tx, 'update', from.ref, update);
    tx.set(
      ...ctx.activity('link_notes', `Linked a note to ${plural(names.length, 'other')}`, [
        touched(from.id, current, from.forms),
        ...added,
      ]),
    );
    return { id: from.id, linked: linkedTo };
  });
}

export async function splitNote(ctx: ToolsContext, args: { id: string; parts: string[] }) {
  if (args.parts.length < 2 || args.parts.length > MAX_PIECES)
    throw new ToolError(`split into 2 to ${MAX_PIECES} parts`);
  const { docs } = await ctx.garden();
  const ref = ctx.notes().doc(args.id);
  return ctx.db.runTransaction(async (tx) => {
    const doc = await ctx.readNote(args.id, tx);
    if (!doc.exists) throw new ToolError(`no note ${args.id}`);
    if (inTrash(doc.known())) throw trashError(args.id);
    const current = doc.data()!;
    if (current['archived'] === true) throw new ToolError(`note ${args.id} is archived`);
    if (current['kind'] !== 'text') throw new ToolError('only a text note can be split');
    await refuseMoved(ctx, args.id, current, tx);
    const cuts = cutsOf(String(current['body'] ?? ''), args.parts);
    if (typeof cuts === 'string') throw new ToolError(cuts);
    const [first, ...rest] = cuts;
    const now = Timestamp.fromMillis(ctx.now());
    const pieces = rest.map((body) => ({
      id: newId(),
      data: {
        kind: 'text',
        body,
        // Named by its heading when it starts with one, else its first words.
        ...bodyTitle({ kind: 'text' }, body),
        tags: (current['tags'] as string[]) ?? [],
        archived: false,
        createdAt: now,
        ...ctx.stamp(),
      } as Data,
    }));
    const index = nameIndex([
      ...docs.map((d) => named(d.id, d.data)),
      ...pieces.map((p) => named(p.id, p.data)),
    ]);
    // Link the pieces from what is left, where their names reach them.
    const names = pieces
      .map((p) => String(p.data['title']))
      .filter((t, i) => linkable(t) && index.get(normalizeName(t)) === pieces[i].id);
    const body = names.length
      ? `${first}\n\nSplit off: ${names.map((n) => `[[${n}]]`).join(', ')}`
      : first;
    const update: Data = {
      ...ctx.stamp(),
      body,
      baseHash: await ctx.bodyHash(doc, current['body']),
    };
    // The title what is left gives (`bodyTitle`, 2026-12-05).
    Object.assign(update, bodyTitle(current, body));
    // Each piece links back to the note it came from, where that
    // note's name, as it reads after the split, reaches it (#233).
    const after = nameIndex([
      ...docs.map((d) => named(d.id, d.id === args.id ? { ...current, ...update } : d.data)),
      ...pieces.map((p) => named(p.id, p.data)),
    ]);
    const from = String(update['title'] ?? current['title'] ?? '');
    if (linkable(from) && after.get(normalizeName(from)) === args.id) {
      for (const p of pieces) p.data['body'] = `${p.data['body']}\n\nSplit from: [[${from}]]`;
    }
    update['links'] = ctx.relink(body, after, current['links']);
    Note.parse({ ...current, ...update });
    // What is left keeps its form; each piece, the source's text opened
    // under its id and sealed again under the piece's own, takes it too.
    const pieceForms = SEALED_FORMS;
    await ctx.writeNote(tx, 'update', ref, update);
    for (const p of pieces) {
      p.data['links'] = resolveLinks(targetsOf(String(p.data['body'])), after);
      await ctx.writeNote(tx, 'set', ctx.notes().doc(p.id), Note.parse(p.data));
    }
    tx.set(
      ...ctx.activity('split_note', `Split a note into ${cuts.length}`, [
        touched(args.id, { ...current, ...update }, doc.forms),
        ...pieces.map((p) => touchedNew(p.id, p.data, pieceForms)),
      ]),
    );
    return {
      id: args.id,
      pieces: pieces.map((p) => ({ id: p.id, title: p.data['title'] })),
    };
  });
}

/**
 * What a create_note or merge_notes result adds when the title it was
 * given was not used (2026-12-05): the note starts with a `# ` heading,
 * which names it (`bodyTitle`), so the assistant is told, and not left
 * believing its title took. Nothing when no title was given, or it was
 * used, or it is the heading's own.
 */
export function headingOverTitle(
  given: string | undefined,
  stored: { title: unknown; titleSource: unknown },
): { namedByHeading: true; titleNotUsed: string; note: string } | Record<string, never> {
  if (!given || stored.titleSource !== 'words' || stored.title === given) return {};
  return {
    namedByHeading: true,
    titleNotUsed: given,
    note:
      'The note starts with a # heading, which names it, so the title given was not used. ' +
      'If Eric asked for that name, set it with update_note title.',
  };
}

/** `recorded`: the merged note's title as an activity entry holds it (linkNotes). */
export async function mergeNotes(
  ctx: ToolsContext,
  args: { ids: string[]; title?: string },
  opts: { recorded?: boolean } = {},
) {
  const ids = [...new Set(args.ids)];
  if (ids.length < 2 || ids.length > MAX_PIECES)
    throw new ToolError(`merge 2 to ${MAX_PIECES} different notes`);
  const { docs } = await ctx.garden();
  return ctx.db.runTransaction(async (tx) => {
    const snaps = await ctx.readNotes(ids, tx);
    for (const snap of snaps) {
      if (!snap.exists) throw new ToolError(`no note ${snap.id}`);
      if (inTrash(snap.known())) throw trashError(snap.id);
      if (snap.get('archived') === true) throw new ToolError(`note ${snap.id} is archived`);
      if (snap.get('kind') !== 'text') throw new ToolError('only text notes can be merged');
      await refuseMoved(ctx, snap.id, snap.data()!, tx);
    }
    const originals = snaps.map((s) => ({ id: s.id, data: s.data()!, forms: s.forms }));
    const first = originals[0].data;
    const body = joined(originals.map((o) => String(o.data['body'] ?? '')));
    // With no title given, the first note's own name stays; a title
    // given is the assistant's (`llm`); but a merged text that starts
    // with a heading is named by it over either but Eric's, as every
    // body write names it (`bodyTitle`, 2026-12-05).
    const given = args.title?.trim();
    const title =
      first['titleSource'] === 'user' && !given
        ? { title: first['title'], titleSource: 'user' }
        : (bodyTitle({ kind: 'text', titleSource: given ? 'llm' : undefined }, body) ?? {
            title: given,
            titleSource: 'llm',
          });
    // The originals' names, so links to them follow the merge.
    const synonyms = [
      ...new Map(
        originals
          .flatMap((o) => [
            String(o.data['title'] ?? ''),
            ...((o.data['synonyms'] as string[]) ?? []),
          ])
          .filter((n) => n.trim() && normalizeName(n) !== normalizeName(String(title.title)))
          .map((n) => [normalizeName(n), n.trim()]),
      ).values(),
    ];
    const created = originals
      .map((o) => o.data['createdAt'])
      .filter((t): t is Timestamp => t instanceof Timestamp)
      .sort((a, b) => a.toMillis() - b.toMillis())[0];
    const id = newId();
    const merged: Data = {
      kind: 'text',
      body,
      ...title,
      ...(synonyms.length ? { synonyms } : {}),
      tags: [...new Set(originals.flatMap((o) => (o.data['tags'] as string[]) ?? []))],
      archived: false,
      createdAt: created ?? Timestamp.fromMillis(ctx.now()),
      ...ctx.stamp(),
    };
    const gone = new Set(ids);
    const index = nameIndex([
      ...docs.filter((d) => !gone.has(d.id)).map((d) => named(d.id, d.data)),
      named(id, merged),
    ]);
    // One original linking another now names the merged note itself.
    // Links the originals kept to a sealed note that did not open stay.
    merged['links'] = ctx
      .relink(
        body,
        index,
        originals.flatMap((o) => (o.data['links'] as string[] | undefined) ?? []),
      )
      .filter((l) => l !== id);
    // The originals' text, each opened under its own id, sealed again
    // under the merged note's when any of them was sealed.
    const forms = SEALED_FORMS;
    await ctx.writeNote(tx, 'set', ctx.notes().doc(id), Note.parse(merged));
    for (const o of originals) {
      const update = { ...ctx.stamp(), archived: true, mergedInto: id };
      Note.parse({ ...o.data, ...update });
      await ctx.writeNote(tx, 'update', ctx.notes().doc(o.id), update);
    }
    tx.set(
      ...ctx.activity('merge_notes', `Merged ${plural(ids.length, 'note')} into one`, [
        touchedNew(id, merged, forms),
        ...originals.map((o) => touched(o.id, o.data, o.forms)),
      ]),
    );
    return {
      id,
      title: opts.recorded ? shownTitle(merged['title'], recordForm(forms)) : merged['title'],
      archived: ids,
      // Said to the assistant; a recorded merge (a suggestion taken) has none.
      ...(opts.recorded ? {} : headingOverTitle(given, title)),
    };
  });
}

export async function refile(
  ctx: ToolsContext,
  args: {
    id: string;
    type?: ConceptType;
    addSynonyms?: string[];
    addTags?: string[];
    removeTags?: string[];
    /** A project's parent; null makes it top level (#41). */
    parent?: string | null;
    kind?: ProjectKind;
    status?: ProjectStatus;
    /** A project's stages and item tags, whole (2026-10-17). */
    stages?: string[];
    itemTags?: string[];
    /** An item's stage in its parent; null clears it. */
    stage?: string | null;
  },
) {
  const projectWork =
    args.type === 'project' ||
    args.parent !== undefined ||
    !!args.kind ||
    !!args.status ||
    !!args.stages ||
    !!args.itemTags ||
    args.stage !== undefined;
  if (projectWork) await ctx.requireModule('projects', 'filing a project');
  const { index } = await ctx.garden();
  const ref = ctx.notes().doc(args.id);
  return ctx.db.runTransaction(async (tx) => {
    const doc = await ctx.readNote(args.id, tx);
    if (!doc.exists) throw new ToolError(`no note ${args.id}`);
    if (inTrash(doc.known())) throw trashError(args.id);
    const current = doc.data()!;
    await refuseMoved(ctx, args.id, current, tx);
    const concept = current['kind'] === 'concept';
    if (!concept && (args.type || args.addSynonyms?.length))
      throw new ToolError('only a concept has a type and other names');
    const update: Data = {};
    const said: string[] = [];
    if (args.type && args.type !== (current['conceptType'] ?? 'other')) {
      update['conceptType'] = args.type;
      said.push(`filed as ${args.type === 'other' ? 'a concept' : `a ${args.type}`}`);
      if (args.type === 'project') {
        // The project sections, Eric's text kept word for word under Overview.
        const body = String(current['body'] ?? '');
        const sectioned = withProjectSections(body);
        if (sectioned !== body) {
          update['body'] = sectioned;
          update['baseHash'] = await ctx.bodyHash(doc, body);
          said.push('added the project sections');
        }
      }
    }
    const project = (args.type ?? current['conceptType']) === 'project';
    if (
      !project &&
      (args.parent !== undefined ||
        args.kind ||
        args.status ||
        args.stages ||
        args.itemTags ||
        args.stage !== undefined)
    )
      throw new ToolError('only a project has a parent, a kind, a status, stages and item tags');
    if (args.parent === null || args.parent === '') {
      if (current['parent'] !== undefined) {
        update['parent'] = FieldValue.delete();
        said.push('moved to the top level');
      }
    } else if (args.parent !== undefined && args.parent !== current['parent']) {
      await checkParent(tx, ctx.notes(), args.id, args.parent);
      update['parent'] = args.parent;
      said.push(`filed under ${args.parent}`);
    }
    if (args.kind && args.kind !== current['projectKind']) {
      update['projectKind'] = args.kind;
      said.push(`kind ${args.kind}`);
    }
    if (args.status && args.status !== current['projectStatus']) {
      update['projectStatus'] = args.status;
      said.push(`status ${args.status}`);
    }
    const same = (a: unknown, b: string[]) => JSON.stringify(a ?? []) === JSON.stringify(b);
    if (args.stages) {
      const stages = nameList(args.stages);
      if (!same(current['stages'], stages)) {
        update['stages'] = stages;
        said.push(`stages ${stages.join(' → ') || 'none'}`);
      }
    }
    if (args.itemTags) {
      const itemTags = nameList(args.itemTags);
      if (!same(current['itemTags'], itemTags)) {
        update['itemTags'] = itemTags;
        said.push(`item tags ${itemTags.join(', ') || 'none'}`);
      }
    }
    const stage = args.stage?.trim();
    if (stage && stage !== current['stage']) {
      // Moved to the top level in this same call: no parent's stages to be in.
      const parent =
        args.parent === null || args.parent === ''
          ? undefined
          : (args.parent ?? (current['parent'] as string | undefined));
      await ctx.checkStage(parent, stage, tx);
    }
    if ((args.stage === null || stage === '') && current['stage'] !== undefined) {
      update['stage'] = FieldValue.delete();
      said.push('no stage');
    } else if (stage && stage !== current['stage']) {
      update['stage'] = stage;
      said.push(`stage ${stage}`);
    }
    const refused: string[] = [];
    if (args.addSynonyms?.length) {
      const synonyms = [...((current['synonyms'] as string[]) ?? [])];
      const have = new Set([String(current['title']), ...synonyms].map(normalizeName));
      const added: string[] = [];
      for (const raw of args.addSynonyms) {
        const name = raw.trim();
        const key = normalizeName(name);
        if (!key || have.has(key)) continue;
        const owner = index.get(key);
        if (owner && owner !== args.id) {
          refused.push(name);
          continue;
        }
        have.add(key);
        synonyms.push(name);
        added.push(name);
      }
      if (added.length) {
        update['synonyms'] = synonyms;
        // A sealed note's names are not said in the clear (2026-11-13).
        said.push(
          recordForm(doc.forms) === 'sealed'
            ? `added ${added.length === 1 ? 'another name' : plural(added.length, 'other name')}`
            : `added ${added.length === 1 ? 'another name' : 'other names'}: ${added.join(', ')}`,
        );
      }
    }
    if (args.addTags?.length || args.removeTags?.length) {
      const before = (current['tags'] as string[]) ?? [];
      const drop = new Set(args.removeTags ?? []);
      const tags = [...new Set([...before, ...(args.addTags ?? []).map((t) => t.trim())])].filter(
        (t) => t && !drop.has(t),
      );
      const plus = tags.filter((t) => !before.includes(t));
      const minus = before.filter((t) => !tags.includes(t));
      if (plus.length || minus.length) {
        update['tags'] = tags;
        if (plus.length) said.push(`tagged ${plus.join(', ')}`);
        if (minus.length) said.push(`untagged ${minus.join(', ')}`);
      }
    }
    if (said.length === 0) return { id: args.id, changed: [], refused };
    const entry = await ctx.touchedFieldsOf(doc, update);
    Object.assign(update, ctx.stamp());
    Note.parse(withoutDeletes({ ...current, ...update }));
    await ctx.writeNote(tx, 'update', ref, update);
    const what = `Refiled ${titleIn(current['title'], doc.forms) || 'a note'}: ${said.join('; ')}`;
    tx.set(...ctx.activity('refile', what, [entry]));
    return { id: args.id, changed: said, refused };
  });
}

export async function archiveNote(ctx: ToolsContext, args: { id: string; archived?: boolean }) {
  const archived = args.archived ?? true;
  const ref = ctx.notes().doc(args.id);
  return ctx.db.runTransaction(async (tx) => {
    const doc = await ctx.readNote(args.id, tx);
    if (!doc.exists) throw new ToolError(`no note ${args.id}`);
    if (inTrash(doc.known())) throw trashError(args.id);
    // A sealed note that does not open is not archived either, as in the app.
    const current = doc.data()!;
    if ((current['archived'] === true) === archived) return { id: args.id, archived };
    const update = { ...ctx.stamp(), archived };
    Note.parse({ ...current, ...update });
    await ctx.writeNote(tx, 'update', ref, update);
    tx.set(
      ...ctx.activity('archive_note', archived ? 'Archived a note' : 'Restored a note', [
        touched(args.id, current, doc.forms),
      ]),
    );
    return { id: args.id, archived };
  });
}

/**
 * Suggestions for Eric to accept or dismiss in the app (#35); nothing
 * changes until he accepts. Checked and stored as proposals.
 */
export async function suggestChanges(ctx: ToolsContext, args: { proposals: RawProposal[] }) {
  // The garden as the checks need it, read through the boundary: a
  // sealed note that does not open is out of reach, as if archived,
  // so nothing is proposed for it.
  const notes = (await ctx.queryNotes()).filter((n) => !inTrash(n.known()));
  const garden = notes.map((n) => {
    const d = n.known()!;
    return {
      id: n.id,
      kind: String(d['kind'] ?? 'text'),
      title: String(d['title'] ?? ''),
      body: String(d['body'] ?? ''),
      synonyms: Array.isArray(d['synonyms']) ? d['synonyms'].map(String) : undefined,
      conceptType: typeof d['conceptType'] === 'string' ? d['conceptType'] : undefined,
      archived: d['archived'] === true || n.locked,
    };
  });
  // Sealed as a record about them says (`recordForm`, 2026-11-13).
  const sealed = new Set(notes.filter((n) => recordForm(n.forms) === 'sealed').map((n) => n.id));
  const { stored, dropped, open } = await storeSuggestions(
    ctx.db,
    ctx.uid,
    args.proposals,
    ctx.now(),
    { notes: garden, sealed },
    ctx.codec,
  );
  return {
    stored: stored.map((p) => ({ id: p.id, kind: p.kind, notes: p.notes, reason: p.reason })),
    dropped,
    waiting: open,
  };
}
