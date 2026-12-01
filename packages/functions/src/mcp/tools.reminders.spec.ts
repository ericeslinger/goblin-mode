import { Timestamp } from 'firebase-admin/firestore';
import { beforeEach, describe, expect, it } from 'vitest';
import { type Store, fakeDb } from '../testing/fake-firestore';
import { testKeyFor } from '../testing/test-key';
import { NotesTools, ToolError } from './tools';

// The reminder tools as Claude calls them, ahead of tools.ts being
// split by module (#349): create_reminder and update_reminder, a
// project task's stage and tags among them (2026-10-17). Against the
// small in-memory Firestore; tools.emulator.spec.ts runs a journey of
// them against the emulator, inside npm run e2e only.

const UID = 'u1';
/** 14:00 UTC on Tuesday Oct 6, 07:00 in Los Angeles. */
const T = Date.parse('2026-10-06T14:00:00Z');
const LA = 'America/Los_Angeles';

type Data = Record<string, unknown>;

let store: Store;

const tools = () => new NotesTools(fakeDb(store), UID, () => T, undefined, undefined, testKeyFor);
const reminder = (id: string) => store.get(`users/${UID}/reminders/${id}`);
const reminders = () => [...store.keys()].filter((p) => p.startsWith(`users/${UID}/reminders/`));
const runs = () =>
  [...store.entries()].filter(([p]) => p.startsWith(`users/${UID}/activity/`)).map(([, d]) => d);
const ts = (iso: string) => Timestamp.fromMillis(Date.parse(iso));

function put(id: string, over: Data = {}) {
  store.set(`users/${UID}/reminders/${id}`, {
    text: 'Water the moss',
    status: 'open',
    createdBy: 'user',
    ...over,
  });
}

/** A project, as refile leaves one, with stages and item tags. */
function project(id: string, over: Data = {}) {
  store.set(`users/${UID}/notes/${id}`, {
    kind: 'concept',
    conceptType: 'project',
    body: '',
    title: 'Moss wall',
    titleSource: 'user',
    links: [],
    tags: [],
    archived: false,
    stages: ['todo', 'doing', 'done'],
    itemTags: ['outside'],
    createdAt: Timestamp.fromMillis(T - 1000),
    updatedAt: Timestamp.fromMillis(T - 1000),
    updatedBy: 'user',
    ...over,
  });
}

const projects = (enabled: boolean) =>
  store.set(`users/${UID}/settings/modules`, { projects: { enabled } });
const projectsOn = () => projects(true);

beforeEach(() => {
  store = new Map();
});

describe('create_reminder', () => {
  it('makes a Someday reminder, its text trimmed, and records it', async () => {
    const made = await tools().createReminder({ text: '  Water the *moss*  ' });
    expect(made).toMatchObject({
      text: 'Water the *moss*',
      status: 'open',
      createdBy: 'claude',
    });
    expect(made.dueAt).toBeUndefined();
    expect(made.nextDue).toBeUndefined();
    expect(reminder(made.id)).toEqual({
      text: 'Water the *moss*',
      status: 'open',
      createdBy: 'claude',
      agent: 'Claude',
    });
    expect(runs()).toEqual([
      expect.objectContaining({
        tool: 'create_reminder',
        summary: 'Made a reminder',
        notes: [],
        reminders: [{ id: made.id, title: 'Water the *moss*' }],
        agent: 'Claude',
      }),
    ]);
  });

  it('makes one due at a time, pushed then, on a note', async () => {
    const made = await tools().createReminder({
      text: 'Call the vet',
      dueAt: '2026-10-07T09:30:00-07:00',
      noteId: 'n1',
    });
    expect(made).toMatchObject({
      dueAt: '2026-10-07T16:30:00.000Z',
      nextDue: '2026-10-07T16:30:00.000Z',
      noteId: 'n1',
    });
    expect(reminder(made.id)).toMatchObject({
      dueAt: ts('2026-10-07T16:30:00Z'),
      nextFireAt: ts('2026-10-07T16:30:00Z'),
      noteId: 'n1',
    });
  });

  it('repeats at the time given in Eric’s zone, or at 09:00 from the next one', async () => {
    const t = tools();
    const given = await t.createReminder({
      text: 'Stretch',
      dueAt: '2026-10-07T18:15:00-07:00',
      repeat: 'daily',
      timeZone: LA,
    });
    expect(reminder(given.id)).toMatchObject({
      recurrence: { freq: 'daily', time: '18:15', tz: LA },
      dueAt: ts('2026-10-08T01:15:00Z'),
    });
    // 07:00 there now: 09:00 today is the first.
    const none = await t.createReminder({ text: 'Vitamins', repeat: 'daily', timeZone: LA });
    expect(reminder(none.id)).toMatchObject({
      recurrence: { freq: 'daily', time: '09:00', tz: LA },
      dueAt: ts('2026-10-06T16:00:00Z'),
      nextFireAt: ts('2026-10-06T16:00:00Z'),
    });
  });

  it('refuses a repeat with no zone, an unknown zone, a bad time and no text, writing nothing', async () => {
    const t = tools();
    await expect(t.createReminder({ text: 'x', repeat: 'daily' })).rejects.toThrow(
      "timeZone (Eric's IANA zone) is required with repeat",
    );
    await expect(
      t.createReminder({
        text: 'x',
        dueAt: '2026-10-07T09:00:00Z',
        repeat: 'daily',
        timeZone: 'Not/AZone',
      }),
    ).rejects.toThrow('unknown time zone Not/AZone');
    await expect(t.createReminder({ text: 'x', dueAt: 'tomorrow at nine' })).rejects.toThrow(
      'dueAt must be an ISO 8601 time with an offset',
    );
    await expect(t.createReminder({ text: '   ' })).rejects.toThrow();
    expect(reminders()).toEqual([]);
    expect(runs()).toEqual([]);
  });

  describe('a project task’s stage and tags', () => {
    it('files a task at a stage of its project, with its tags trimmed', async () => {
      projectsOn();
      project('p1');
      const made = await tools().createReminder({
        text: 'Order moss',
        noteId: 'p1',
        stage: ' doing ',
        tags: [' outside', 'outside'],
      });
      expect(made).toMatchObject({ stage: 'doing', tags: ['outside'], noteId: 'p1' });
      expect(reminder(made.id)).toMatchObject({ stage: 'doing', tags: ['outside'] });
    });

    it('refuses with Projects off, without a project, or a stage or tag it lacks', async () => {
      projects(false);
      project('p1');
      const t = tools();
      await expect(t.createReminder({ text: 'x', noteId: 'p1', stage: 'todo' })).rejects.toThrow(
        /Projects is switched off/,
      );
      projectsOn();
      await expect(t.createReminder({ text: 'x', stage: 'todo' })).rejects.toThrow(
        'a stage is a place in a project’s stages; give its project',
      );
      await expect(t.createReminder({ text: 'x', noteId: 'p1', stage: 'later' })).rejects.toThrow(
        'p1 has the stages todo, doing, done; add later with refile first',
      );
      await expect(t.createReminder({ text: 'x', noteId: 'p1', tags: ['inside'] })).rejects.toThrow(
        'p1 has the item tags outside; add inside with refile first',
      );
      project('p2', { stages: [], itemTags: [] });
      await expect(t.createReminder({ text: 'x', noteId: 'p2', stage: 'todo' })).rejects.toThrow(
        'p2 has no stages yet; set them with refile',
      );
      expect(reminders()).toEqual([]);
    });
  });
});

describe('update_reminder', () => {
  it('refuses a reminder that is not there', async () => {
    await expect(tools().updateReminder({ id: 'nope', done: true })).rejects.toThrow(
      'no reminder nope',
    );
    expect(runs()).toEqual([]);
  });

  it('changes the text, recording the reminder by its new words', async () => {
    put('r1', { dueAt: ts('2026-10-07T16:00:00Z'), nextFireAt: ts('2026-10-07T16:00:00Z') });
    const changed = await tools().updateReminder({ id: 'r1', text: ' Water the moss wall ' });
    expect(changed).toMatchObject({ id: 'r1', text: 'Water the moss wall', status: 'open' });
    expect(reminder('r1')).toMatchObject({
      text: 'Water the moss wall',
      dueAt: ts('2026-10-07T16:00:00Z'),
    });
    expect(runs()).toEqual([
      expect.objectContaining({
        tool: 'update_reminder',
        summary: 'Changed a reminder',
        reminders: [{ id: 'r1', title: 'Water the moss wall' }],
      }),
    ]);
  });

  it('moves one, reopening it, and makes one Someday with a null time', async () => {
    put('r1', {
      status: 'snoozed',
      dueAt: ts('2026-10-07T16:00:00Z'),
      snoozedUntil: ts('2026-10-08T16:00:00Z'),
      nextFireAt: ts('2026-10-08T16:00:00Z'),
    });
    const t = tools();
    expect(await t.updateReminder({ id: 'r1', dueAt: '2026-10-09T10:00:00+01:00' })).toMatchObject({
      status: 'open',
      dueAt: '2026-10-09T09:00:00.000Z',
      snoozedUntil: undefined,
    });
    expect(reminder('r1')).toEqual({
      text: 'Water the moss',
      status: 'open',
      createdBy: 'user',
      dueAt: ts('2026-10-09T09:00:00Z'),
      nextFireAt: ts('2026-10-09T09:00:00Z'),
    });
    await t.updateReminder({ id: 'r1', dueAt: null });
    expect(reminder('r1')).toEqual({ text: 'Water the moss', status: 'open', createdBy: 'user' });
    expect(runs().map((r) => r['summary'])).toEqual(['Moved a reminder', 'Moved a reminder']);
  });

  it('snoozes one, keeping when it was due', async () => {
    put('r1', { dueAt: ts('2026-10-06T13:00:00Z'), nextFireAt: ts('2026-10-06T13:00:00Z') });
    const snoozed = await tools().updateReminder({
      id: 'r1',
      snoozeUntil: '2026-10-06T18:00:00Z',
    });
    expect(snoozed).toMatchObject({
      status: 'snoozed',
      dueAt: '2026-10-06T13:00:00.000Z',
      snoozedUntil: '2026-10-06T18:00:00.000Z',
      nextDue: '2026-10-06T18:00:00.000Z',
    });
    expect(reminder('r1')).toMatchObject({
      status: 'snoozed',
      snoozedUntil: ts('2026-10-06T18:00:00Z'),
      nextFireAt: ts('2026-10-06T18:00:00Z'),
    });
    expect(runs().map((r) => r['summary'])).toEqual(['Snoozed a reminder']);
    await expect(tools().updateReminder({ id: 'r1', snoozeUntil: 'later' })).rejects.toThrow(
      'snoozeUntil must be an ISO 8601 time with an offset',
    );
  });

  it('marks a one-off done, and moves a repeat on to its next time', async () => {
    put('once', { dueAt: ts('2026-10-06T13:00:00Z'), nextFireAt: ts('2026-10-06T13:00:00Z') });
    put('daily', {
      dueAt: ts('2026-10-06T16:00:00Z'),
      nextFireAt: ts('2026-10-06T16:00:00Z'),
      recurrence: { freq: 'daily', time: '09:00', tz: LA },
    });
    const t = tools();
    expect(await t.updateReminder({ id: 'once', done: true })).toMatchObject({ status: 'done' });
    expect(reminder('once')).toEqual({ text: 'Water the moss', status: 'done', createdBy: 'user' });
    expect(await t.updateReminder({ id: 'daily', done: true })).toMatchObject({
      status: 'open',
      dueAt: '2026-10-07T16:00:00.000Z',
    });
    expect(reminder('daily')).toMatchObject({
      status: 'open',
      dueAt: ts('2026-10-07T16:00:00Z'),
      nextFireAt: ts('2026-10-07T16:00:00Z'),
      recurrence: { freq: 'daily', time: '09:00', tz: LA },
    });
    expect(runs().map((r) => r['summary'])).toEqual([
      'Marked a reminder done',
      'Marked a reminder done',
    ]);
  });

  it('refuses text made empty, writing nothing', async () => {
    put('r1');
    const before = new Map(store);
    await expect(tools().updateReminder({ id: 'r1', text: '  ' })).rejects.toThrow();
    expect(store).toEqual(before);
  });

  describe('a project task’s stage and tags', () => {
    it('moves a task through its project’s stages, and clears its stage', async () => {
      projectsOn();
      project('p1');
      put('r1', { noteId: 'p1', stage: 'todo' });
      const t = tools();
      expect(await t.updateReminder({ id: 'r1', stage: 'doing', tags: ['outside'] })).toMatchObject(
        { stage: 'doing', tags: ['outside'] },
      );
      expect(reminder('r1')).toMatchObject({ stage: 'doing', tags: ['outside'] });
      await t.updateReminder({ id: 'r1', stage: null, tags: [] });
      expect(reminder('r1')).not.toHaveProperty('stage');
      expect(reminder('r1')).toMatchObject({ tags: [] });
      await t.updateReminder({ id: 'r1', stage: 'todo' });
      await t.updateReminder({ id: 'r1', stage: '  ' });
      expect(reminder('r1')).not.toHaveProperty('stage');
    });

    it('checks a stage against the project the same call files it under', async () => {
      projectsOn();
      project('p1');
      project('p2', { stages: ['idea', 'built'] });
      put('r1', { noteId: 'p1', stage: 'todo' });
      const t = tools();
      await expect(t.updateReminder({ id: 'r1', noteId: 'p2', stage: 'doing' })).rejects.toThrow(
        'p2 has the stages idea, built; add doing with refile first',
      );
      expect(await t.updateReminder({ id: 'r1', noteId: 'p2', stage: 'idea' })).toMatchObject({
        noteId: 'p2',
        stage: 'idea',
      });
    });

    it('refuses with Projects off, or with no project to be in, writing nothing', async () => {
      projects(false);
      project('p1');
      put('r1', { noteId: 'p1' });
      put('r2');
      const before = new Map(store);
      const t = tools();
      await expect(t.updateReminder({ id: 'r1', stage: 'todo' })).rejects.toThrow(
        /Projects is switched off/,
      );
      projectsOn();
      const on = new Map(store);
      await expect(t.updateReminder({ id: 'r2', stage: 'todo' })).rejects.toBeInstanceOf(ToolError);
      await expect(t.updateReminder({ id: 'r1', tags: ['inside'] })).rejects.toThrow(
        'p1 has the item tags outside; add inside with refile first',
      );
      expect(store).toEqual(on);
      on.set(`users/${UID}/settings/modules`, { projects: { enabled: false } });
      expect(on).toEqual(before);
    });
  });
});
