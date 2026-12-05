// The templates' tools (list_templates, use_template, #38) and finding a
// template by id or name, moved from tools.ts and tools/habits.ts as
// they were (#349 pass 4, fifth slice, 2026-12-01). A template's
// Instructions for Claude are given back with it, and a note made from
// one takes new material as its template says (`takes`, #231).
import {
  Note,
  SEALED_FORMS,
  effectiveMode,
  bodyTitle,
  millisOf as millis,
  normalizeName,
  resolveLinks,
  templateParts,
} from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { SEALED_LEFT_OUT } from '../note-text';
import { ToolError } from '../tool-error';
import type { ToolsContext } from './context';
import { reminderView } from './reminders';
import { inTrash, nameOf, newId, takesView, targetsOf, titleIn, touchedNew } from './shared';

/** The templates, each with its instructions, mode and schedule (#38). */
export async function listTemplates(ctx: ToolsContext, _args: object = {}) {
  const templates = await ctx.queryNotes(ctx.notes().where('kind', '==', 'template'));
  const schedules = await ctx.reminders().where('template', '!=', '').get();
  const scheduleOf = (id: string) =>
    schedules.docs.filter((r) => r.get('template') === id).map((r) => reminderView(r.id, r.data()));
  return templates
    .filter((d) => d.get('archived') !== true && !inTrash(d.known()))
    .map((d) => {
      // A sealed template that does not open: its name and text left out, and said.
      if (d.locked) {
        return {
          id: d.id,
          sealed: SEALED_LEFT_OUT,
          mode: d.get('templateMode') === 'living' ? 'living' : 'entry',
          schedule: scheduleOf(d.id),
        };
      }
      const field = d.get('instructions') as string | undefined;
      const { skeleton, instructions } = templateParts(String(d.get('body') ?? ''), field);
      return {
        id: d.id,
        title: String(d.get('title') ?? ''),
        mode: d.get('templateMode') === 'living' ? 'living' : 'entry',
        instructions,
        // How its living note takes new material (#231), when set.
        ...(d.get('mode') ? takesView(effectiveMode({ id: d.id, ...d.data() })) : {}),
        skeleton,
        schedule: scheduleOf(d.id),
      };
    })
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
}

/**
 * The note to work in for a template, with its instructions (#38): a
 * living template's one note (made the first time), or a new entry
 * from the skeleton. Notes made here record the template.
 */
export async function useTemplate(ctx: ToolsContext, args: { id: string }) {
  const doc = await ctx.readNote(args.id);
  if (
    !doc.exists ||
    doc.get('kind') !== 'template' ||
    doc.get('archived') === true ||
    inTrash(doc.known())
  )
    throw new ToolError(`no template ${args.id}`);
  const template = doc.data()!;
  const { skeleton, instructions } = templateParts(
    String(template['body'] ?? ''),
    template['instructions'] as string | undefined,
  );
  const mode = template['templateMode'] === 'living' ? 'living' : 'entry';
  const about = { id: doc.id, title: String(template['title'] ?? ''), mode };
  if (mode === 'living') {
    const made = await ctx.queryNotes(ctx.notes().where('fromTemplate', '==', doc.id));
    const living = made
      .filter((d) => d.get('archived') !== true && !inTrash(d.known()))
      .sort((a, b) => (millis(b.get('updatedAt')) ?? 0) - (millis(a.get('updatedAt')) ?? 0))[0];
    if (living) {
      return {
        template: about,
        instructions,
        created: false,
        note: { id: living.id, title: living.get('title'), body: living.get('body') },
        ...takesView(
          effectiveMode({ id: living.id, ...living.data() }, { id: doc.id, ...template }),
          doc.id,
        ),
      };
    }
  }
  if (!skeleton.trim()) throw new ToolError('the template has no text to start a note from');
  const now = Timestamp.fromMillis(ctx.now());
  const data = Note.parse({
    kind: 'text',
    body: skeleton,
    // A plain note: named by its heading when it starts with one.
    ...bodyTitle({ kind: 'text' }, skeleton),
    links: resolveLinks(targetsOf(skeleton), await ctx.names()),
    tags: [],
    // A living note takes new material as its template does (#231),
    // read through fromTemplate, so a template changed later is followed.
    fromTemplate: doc.id,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...ctx.by(),
  });
  const id = newId();
  const batch = ctx.db.batch();
  // The template's text, opened under its id, sealed again under the
  // new note's when the template was sealed.
  const forms = SEALED_FORMS;
  await ctx.writeNote(batch, 'set', ctx.notes().doc(id), data);
  batch.set(
    ...ctx.activity(
      'use_template',
      `Started a note from ${titleIn(about.title, doc.forms) || 'a template'}`,
      [touchedNew(id, data, forms)],
    ),
  );
  await batch.commit();
  return {
    template: about,
    instructions,
    created: true,
    note: { id, title: data.title, body: skeleton },
    ...takesView(effectiveMode({ id, ...data }, { id: doc.id, ...template }), doc.id),
  };
}

/**
 * A template by id or name (#324 step 6), as the tools name things:
 * the id first, else its title, case and spacing aside; one that is
 * archived, in Trash or sealed and not opened is not one to use.
 */
export async function findTemplate(
  ctx: ToolsContext,
  ref: string,
): Promise<{ id: string; title: string }> {
  const live = (await ctx.queryNotes(ctx.notes().where('kind', '==', 'template'))).filter(
    (d) => d.get('archived') !== true && !inTrash(d.known()),
  );
  const byId = live.find((d) => d.id === ref);
  if (byId) return { id: byId.id, title: byId.locked ? '' : String(byId.get('title') ?? '') };
  const key = normalizeName(ref);
  const named = live.filter(
    (d) => !d.locked && normalizeName(String(d.get('title') ?? '')) === key,
  );
  if (named.length === 1) return { id: named[0].id, title: String(named[0].get('title') ?? '') };
  if (named.length > 1)
    throw new ToolError(
      `${named.length} templates are named ${ref}; give one's id (list_templates)`,
    );
  throw new ToolError(`no template ${ref}; list_templates names them`);
}
