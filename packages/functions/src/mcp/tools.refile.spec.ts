import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { openedNote, testKeyFor } from '../testing/test-key';
import { NotesTools } from './tools';

// refile as Claude calls it (#41, 2026-10-17), ahead of tools.ts being
// split by module (#349): a concept's type and other names, a project's
// parent, kind, status, stages and item tags, an item's stage, and any
// note's tags. Its sealed paths are in tools.sealing.spec.ts and
// tools.sealed-fields.spec.ts; this pins the rest, against the small
// in-memory Firestore. tools.emulator.spec.ts files projects against
// the emulator, inside npm run e2e only.

const UID = 'u1';
const T = Date.parse('2026-10-06T14:00:00Z');

type Data = Record<string, unknown>;

let store: Store;

const notePath = (id: string) => `users/${UID}/notes/${id}`;
const read = (id: string) => openedNote(UID, id, store.get(notePath(id)))!;
const tools = () => new NotesTools(fakeDb(store), UID, () => T, undefined, undefined, testKeyFor);
const runs = () =>
  [...store.entries()].filter(([p]) => p.startsWith(`users/${UID}/activity/`)).map(([, d]) => d);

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

const concept = (id: string, title: string, over: Data = {}) =>
  put(id, '', { kind: 'concept', conceptType: 'other', title, titleSource: 'user', ...over });
const project = (id: string, title: string, over: Data = {}) =>
  concept(id, title, { conceptType: 'project', ...over });

beforeEach(() => {
  store = new Map();
});

describe('refile: refusals', () => {
  it('refuses a note missing or in Trash, and names or a type on what is not a concept', async () => {
    put('n1', 'Plain words');
    put('gone', 'Binned', { deletedAt: Timestamp.fromMillis(T - 1) });
    const before = new Map(store);
    const t = tools();
    await expect(t.refile({ id: 'nope', addTags: ['x'] })).rejects.toThrow('no note nope');
    await expect(t.refile({ id: 'gone', addTags: ['x'] })).rejects.toThrow(/gone is in Trash/);
    await expect(t.refile({ id: 'n1', type: 'person' })).rejects.toThrow(
      'only a concept has a type and other names',
    );
    await expect(t.refile({ id: 'n1', addSynonyms: ['Words'] })).rejects.toThrow(
      'only a concept has a type and other names',
    );
    expect(store).toEqual(before);
  });

  it('refuses project fields on what is not a project, and any while Projects is off', async () => {
    concept('c1', 'Kiln');
    const t = tools();
    for (const args of [
      { parent: 'p1' },
      { kind: 'build' as const },
      { status: 'waiting' as const },
      { stages: ['a'] },
      { itemTags: ['a'] },
      { stage: 'a' },
      { parent: null },
    ])
      await expect(t.refile({ id: 'c1', ...args })).rejects.toThrow(
        'only a project has a parent, a kind, a status, stages and item tags',
      );
    store.set(`users/${UID}/settings/modules`, { projects: { enabled: false } });
    await expect(t.refile({ id: 'c1', type: 'project' })).rejects.toThrow(
      /Projects is switched off in Eric's settings/,
    );
    expect(runs()).toEqual([]);
  });

  it('refuses a parent that is no live project, or one under the project itself', async () => {
    project('top', 'Garden');
    project('mid', 'Moss wall', { parent: 'top' });
    project('old', 'Old', { archived: true });
    concept('c1', 'Kiln');
    const before = new Map(store);
    const t = tools();
    for (const parent of ['nope', 'old', 'c1'])
      await expect(t.refile({ id: 'mid', parent })).rejects.toThrow(`no project ${parent}`);
    await expect(t.refile({ id: 'top', parent: 'mid' })).rejects.toThrow(
      'a project cannot go under itself or a project under it',
    );
    await expect(t.refile({ id: 'top', parent: 'top' })).rejects.toThrow(/cannot go under itself/);
    expect(store).toEqual(before);
  });

  it('refuses a stage its parent lacks, or with no parent in the same call', async () => {
    project('top', 'Garden', { stages: ['todo', 'done'] });
    project('mid', 'Moss wall', { parent: 'top' });
    const t = tools();
    await expect(t.refile({ id: 'mid', stage: 'later' })).rejects.toThrow(
      'top has the stages todo, done; add later with refile first',
    );
    await expect(t.refile({ id: 'mid', parent: null, stage: 'todo' })).rejects.toThrow(
      'a stage is a place in a project’s stages; give its project',
    );
    expect(read('mid')).not.toHaveProperty('stage');
  });

  it('says nothing changed, and writes nothing, when all is as asked', async () => {
    project('p1', 'Moss wall', { tags: ['green'], projectKind: 'build', stages: ['a', 'b'] });
    const before = new Map(store);
    expect(
      await tools().refile({
        id: 'p1',
        type: 'project',
        kind: 'build',
        addTags: ['green'],
        removeTags: ['blue'],
        stages: [' a', 'b ', 'a'],
        parent: null,
      }),
    ).toEqual({ id: 'p1', changed: [], refused: [] });
    expect(store).toEqual(before);
  });
});

describe('refile: what it files', () => {
  it('makes a concept a project, his text kept word for word under Overview', async () => {
    const words = 'A wall of *moss* by the shed.\n\n- [ ] buy mesh\n';
    concept('c1', 'Moss wall');
    store.set(notePath('c1'), { ...store.get(notePath('c1'))!, body: words });
    const filed = await tools().refile({ id: 'c1', type: 'project' });
    expect(filed).toEqual({
      id: 'c1',
      changed: ['filed as a project', 'added the project sections'],
      refused: [],
    });
    const body = String(read('c1')['body']);
    expect(body.startsWith(`## Overview\n\n${words.trim()}\n\n## `)).toBe(true);
    for (const s of ['Working notes', 'Tasks', 'Ideas', 'Open questions', 'Decisions', 'Links'])
      expect(body).toContain(`\n## ${s}\n`);
    expect(read('c1')).toMatchObject({
      conceptType: 'project',
      updatedBy: 'claude',
      agent: 'Claude',
      updatedAt: Timestamp.fromMillis(T),
    });
    expect(read('c1')['baseHash']).toEqual(expect.any(String));
    expect(runs()).toEqual([
      expect.objectContaining({
        tool: 'refile',
        // Every note is sealed when written, so the record names none.
        summary: 'Refiled a sealed note: filed as a project; added the project sections',
      }),
    ]);
  });

  it('files a concept as a person or a mood, or back as a plain concept, its text untouched', async () => {
    concept('c1', 'Ada', { conceptType: 'person' });
    store.set(notePath('c1'), { ...store.get(notePath('c1'))!, body: 'Met at the market.' });
    expect((await tools().refile({ id: 'c1', type: 'other' })).changed).toEqual([
      'filed as a concept',
    ]);
    expect(read('c1')).toMatchObject({ conceptType: 'other', body: 'Met at the market.' });
    expect((await tools().refile({ id: 'c1', type: 'mood' })).changed).toEqual(['filed as a mood']);
  });

  it('files a project under another, then at the top level', async () => {
    project('top', 'Garden');
    project('p1', 'Moss wall');
    const t = tools();
    expect((await t.refile({ id: 'p1', parent: 'top' })).changed).toEqual(['filed under top']);
    expect(read('p1')['parent']).toBe('top');
    expect((await t.refile({ id: 'p1', parent: '' })).changed).toEqual(['moved to the top level']);
    expect(read('p1')).not.toHaveProperty('parent');
  });

  it('sets a project’s kind, status, stages and item tags, each cleaned', async () => {
    project('p1', 'Moss wall');
    const filed = await tools().refile({
      id: 'p1',
      kind: 'content',
      status: 'waiting',
      stages: [' todo ', 'doing', 'todo', ''],
      itemTags: ['outside', ' outside '],
    });
    expect(filed.changed).toEqual([
      'kind content',
      'status waiting',
      'stages todo → doing',
      'item tags outside',
    ]);
    expect(read('p1')).toMatchObject({
      projectKind: 'content',
      projectStatus: 'waiting',
      stages: ['todo', 'doing'],
      itemTags: ['outside'],
    });
    expect((await tools().refile({ id: 'p1', stages: [] })).changed).toEqual(['stages none']);
  });

  it('refuses too many stages, or one too long', async () => {
    project('p1', 'Moss wall');
    const t = tools();
    await expect(
      t.refile({ id: 'p1', stages: Array.from({ length: 21 }, (_, i) => `s${i}`) }),
    ).rejects.toThrow('at most 20 stages or tags');
    await expect(t.refile({ id: 'p1', itemTags: ['x'.repeat(121)] })).rejects.toThrow(
      'a stage or tag is at most 120 characters',
    );
  });

  it('puts a sub-project at a stage of its parent, the new parent’s when moved in one call', async () => {
    project('a', 'Garden', { stages: ['todo', 'done'] });
    project('b', 'House', { stages: ['idea', 'built'] });
    project('p1', 'Moss wall', { parent: 'a' });
    const t = tools();
    expect((await t.refile({ id: 'p1', stage: ' todo ' })).changed).toEqual(['stage todo']);
    await expect(t.refile({ id: 'p1', parent: 'b', stage: 'done' })).rejects.toThrow(
      'b has the stages idea, built',
    );
    expect((await t.refile({ id: 'p1', parent: 'b', stage: 'idea' })).changed).toEqual([
      'filed under b',
      'stage idea',
    ]);
    expect(read('p1')).toMatchObject({ parent: 'b', stage: 'idea' });
    expect((await t.refile({ id: 'p1', stage: null })).changed).toEqual(['no stage']);
    expect(read('p1')).not.toHaveProperty('stage');
  });

  it('adds other names as given, refusing those another note answers to', async () => {
    concept('c1', 'Kiln', { synonyms: ['Oven'] });
    concept('c2', 'Stove');
    const filed = await tools().refile({
      id: 'c1',
      addSynonyms: [' Big *oven* ', 'oven', 'KILN', 'stove', 'Big *Oven*', '  '],
    });
    expect(filed).toEqual({
      id: 'c1',
      changed: ['added another name'],
      refused: ['stove'],
    });
    expect(read('c1')['synonyms']).toEqual(['Oven', 'Big *oven*']);
  });

  it('adds and takes off tags, trimmed, each once', async () => {
    put('n1', 'Seed list', { tags: ['garden', 'old'] });
    const filed = await tools().refile({
      id: 'n1',
      addTags: [' spring ', 'garden', 'spring', ''],
      removeTags: ['old', 'absent'],
    });
    expect(filed.changed).toEqual(['tagged spring', 'untagged old']);
    expect(read('n1')).toMatchObject({ tags: ['garden', 'spring'], body: 'Seed list' });
    expect(runs()).toEqual([
      expect.objectContaining({
        tool: 'refile',
        summary: 'Refiled a sealed note: tagged spring; untagged old',
      }),
    ]);
  });
});
