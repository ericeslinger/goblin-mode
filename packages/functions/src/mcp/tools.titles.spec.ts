import { type DataKey, aadFor, newDataKey, openText } from '@mossgoblin/schema';
import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { NotesTools } from './tools';

// A plain note that starts with a level-one heading is named by it
// (Eric, 2026-12-05): every tool that writes a body gives the note the
// title `bodyTitle` decides, so an assistant's add_lines, update_note,
// split, merge or template leaves a heading-named note named by its
// heading, a title Eric set stays his, and a model title with no
// heading stays as it was. Against the small in-memory Firestore.

const UID = 'u1';
const T = Date.parse('2026-12-05T10:00:00Z');
const ESSAY = '# Software, Creative Work and AI\n\nI have been thinking about it.';
const HEADING = 'Software, Creative Work and AI';

type Data = Record<string, unknown>;

let store: Store;
let key: DataKey;

const notePath = (id: string) => `users/${UID}/notes/${id}`;
const stored = (id: string) => store.get(notePath(id))!;
const title = (id: string) => openText(key, aadFor(UID, id, 'title'), String(stored(id)['title']));
const named = (id: string) => ({ title: title(id), titleSource: stored(id)['titleSource'] });

function put(id: string, body: string, over: Data = {}) {
  store.set(notePath(id), {
    kind: 'text',
    body,
    title: body.split('\n')[0],
    titleSource: 'words',
    links: [],
    tags: [],
    archived: false,
    createdAt: Timestamp.fromMillis(T - 60_000),
    updatedAt: Timestamp.fromMillis(T - 60_000),
    updatedBy: 'user',
    deviceId: 'phone',
    ...over,
  });
}

const tools = () =>
  new NotesTools(
    fakeDb(store),
    UID,
    () => T,
    undefined,
    undefined,
    async () => key,
  );

beforeEach(() => {
  store = new Map();
  store.set(`users/${UID}/settings/modules`, { projects: { enabled: true } });
  key = newDataKey();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('a note named by its heading, through the tools (2026-12-05)', () => {
  it('create_note: the heading over a title given; a title given without one is the model’s', async () => {
    const t = tools();
    const a = await t.createNote({ body: ESSAY, title: 'AI essay' });
    // The result says the title given was not used, and why (2026-12-05).
    expect(a).toMatchObject({
      title: HEADING,
      namedByHeading: true,
      titleNotUsed: 'AI essay',
      note: expect.stringContaining('heading'),
    });
    expect(named(a.id)).toEqual({ title: HEADING, titleSource: 'words' });
    const b = await t.createNote({ body: 'thinking about AI', title: 'AI essay' });
    expect(b).not.toHaveProperty('namedByHeading');
    expect(b).not.toHaveProperty('note');
    expect(named(b.id)).toEqual({ title: 'AI essay', titleSource: 'llm' });
    // The heading's own words as the title: used, nothing to say.
    expect(await t.createNote({ body: ESSAY, title: HEADING })).not.toHaveProperty('note');
    const c = await t.createNote({ body: 'thinking about AI and work today' });
    expect(c).not.toHaveProperty('note');
    expect(named(c.id)).toEqual({
      title: 'thinking about AI and work today',
      titleSource: 'words',
    });
  });

  it('add_lines: a model title made before is put right by the heading', async () => {
    put('a', ESSAY, { title: 'AI and creative work', titleSource: 'llm' });
    await tools().addLines({ id: 'a', lines: ['A new line.'] });
    expect(named('a')).toEqual({ title: HEADING, titleSource: 'words' });
  });

  it('add_lines: a model title with no heading stays, and so does Eric’s own', async () => {
    put('a', 'thinking about AI', { title: 'AI musings', titleSource: 'llm' });
    put('b', ESSAY, { title: 'Mine', titleSource: 'user' });
    const t = tools();
    await t.addLines({ id: 'a', lines: ['more'] });
    await t.addLines({ id: 'b', lines: ['more'] });
    expect(named('a')).toEqual({ title: 'AI musings', titleSource: 'llm' });
    expect(named('b')).toEqual({ title: 'Mine', titleSource: 'user' });
  });

  it('update_note: an edited heading renames; a heading taken out gives first words back', async () => {
    put('a', ESSAY, { title: HEADING });
    const t = tools();
    await t.updateNote({ id: 'a', body: ESSAY.replace('and AI', 'and Machines') });
    expect(named('a')).toEqual({
      title: 'Software, Creative Work and Machines',
      titleSource: 'words',
    });
    await t.updateNote({ id: 'a', body: 'Software, creative work and machines, again and again' });
    expect(named('a')).toEqual({
      title: 'Software, creative work and machines, again',
      titleSource: 'words',
    });
  });

  it('update_note: a title asked for is Eric’s, over the heading, and stays through a body change', async () => {
    put('a', ESSAY, { title: HEADING });
    const t = tools();
    await t.updateNote({ id: 'a', title: 'The essay' });
    expect(named('a')).toEqual({ title: 'The essay', titleSource: 'user' });
    await t.updateNote({ id: 'a', body: `${ESSAY}\nmore` });
    expect(named('a')).toEqual({ title: 'The essay', titleSource: 'user' });
  });

  it('update_note on a recipe: a heading does not rename it', async () => {
    put('r', '# Bread\n\n## Ingredients\n- flour', {
      kind: 'recipe',
      title: 'Grandma’s bread',
      titleSource: 'user',
    });
    await tools().updateNote({ id: 'r', body: '# Loaf\n\n## Ingredients\n- flour' });
    expect(named('r')).toEqual({ title: 'Grandma’s bread', titleSource: 'user' });
  });

  it('split_note: a piece that starts with a heading is named by it, and so is what is left', async () => {
    put('a', `${ESSAY}\n\n# Second thoughts\n\nOn reflection.`, {
      title: 'AI and creative work',
      titleSource: 'llm',
    });
    const { pieces } = await tools().splitNote({
      id: 'a',
      parts: [ESSAY, '# Second thoughts\n\nOn reflection.'],
    });
    expect(named(pieces[0].id)).toEqual({ title: 'Second thoughts', titleSource: 'words' });
    expect(named('a')).toEqual({ title: HEADING, titleSource: 'words' });
  });

  it('merge_notes: a merged text that starts with a heading is named by it; Eric’s name stays', async () => {
    put('a', ESSAY, { title: HEADING });
    put('b', 'Other words');
    const t = tools();
    const merged = await t.mergeNotes({ ids: ['a', 'b'], title: 'Combined' });
    expect(merged).toMatchObject({
      title: HEADING,
      namedByHeading: true,
      titleNotUsed: 'Combined',
    });
    expect(named(merged.id)).toEqual({ title: HEADING, titleSource: 'words' });
    put('c', ESSAY, { title: 'Mine', titleSource: 'user' });
    put('d', 'More words');
    const kept = await t.mergeNotes({ ids: ['c', 'd'] });
    expect(named(kept.id)).toEqual({ title: 'Mine', titleSource: 'user' });
    put('e', 'Plain first');
    put('f', 'More words');
    const given = await t.mergeNotes({ ids: ['e', 'f'], title: 'Combined' });
    expect(named(given.id)).toEqual({ title: 'Combined', titleSource: 'llm' });
    expect(given).not.toHaveProperty('namedByHeading');
    expect(kept).not.toHaveProperty('namedByHeading');
  });

  it('use_template: a note made from a skeleton with a heading is named by it', async () => {
    put('tpl', '# Weekly review\n\n## Wins', {
      kind: 'template',
      title: 'Weekly review template',
      titleSource: 'user',
    });
    const used = await tools().useTemplate({ id: 'tpl' });
    expect(named(used.note.id)).toEqual({ title: 'Weekly review', titleSource: 'words' });
  });

  it('capture: an idea keeps the name its project page links it by, heading or not', async () => {
    put('c-kiln', '## Overview\n\n## Ideas\n\n## Open questions\n', {
      kind: 'concept',
      conceptType: 'project',
      title: 'Kiln',
      titleSource: 'user',
    });
    put('plan', 'Plan', { title: 'Plan' });
    const t = tools();
    // No summary, a heading first, and its name taken: a dated name.
    const done = (await t.capture({
      project: 'Kiln',
      kind: 'idea',
      text: '# Plan\n\nfire on Sunday',
      timeZone: 'UTC',
    })) as { note: { id: string; title: string } };
    const dated = 'Plan (2026-12-05)';
    expect(done.note.title).toBe(dated);
    expect(named(done.note.id)).toEqual({ title: dated, titleSource: 'user' });
    const page = openText(key, aadFor(UID, 'c-kiln', 'body'), String(stored('c-kiln')['body']));
    expect(page).toContain(`- [[${dated}]]`);
    // A later write keeps it: the heading does not take the dated suffix off.
    await t.addLines({ id: done.note.id, lines: ['and glaze'] });
    expect(named(done.note.id)).toEqual({ title: dated, titleSource: 'user' });
    // With a summary, the summary is its name, kept the same way.
    const asked = (await t.capture({
      project: 'Kiln',
      kind: 'question',
      text: 'Which cone for the celadon?',
      summary: 'Celadon cone',
    })) as { note: { id: string } };
    expect(named(asked.note.id)).toEqual({ title: 'Celadon cone', titleSource: 'user' });
  });
});
