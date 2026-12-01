import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  type DataKey,
  aadFor,
  newDataKey,
  noteTextHash,
  sealText,
  textHash,
} from '@mossgoblin/schema';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import type { VersionRecord } from '../history/history';
import { NoteKeyService } from '../notes/note-key.service';
import { type NoteRecord, NotesService } from '../notes/notes.service';
import { FakeDb, provideFakeDb } from '../testing/fake-db';
import { FakeAuthService, FakeNotes, noteRecord } from '../testing/fakes';
import type { RunRecord } from './activity';
import { RUN_SLACK_MS, RunChanges, changesText, runSides } from './run-changes';

const AT = Date.parse('2026-11-10T15:00:00Z');
const at = (ms: number) => ({ toMillis: () => ms });

const run = (over: Partial<RunRecord> = {}): RunRecord => ({
  id: 'r1',
  at: AT,
  agent: 'Claude',
  tool: 'add_lines',
  summary: 'Added 2 lines to Kiln log',
  notes: [{ id: 'k', title: 'Kiln log' }],
  reminders: [],
  ...over,
});

const version = (id: string, body: string, over: Partial<VersionRecord> = {}): VersionRecord => ({
  id,
  body,
  updatedBy: 'user',
  agent: 'Claude',
  reason: 'author',
  ...over,
});

const theRun = { updatedBy: 'claude' as const, agent: 'Claude', updatedAt: AT - 1000 };

describe('changesText', () => {
  it('offers the notes whose text a run wrote', () => {
    expect(changesText(run(), 0)).toBe(true);
    const merge = run({
      tool: 'merge_notes',
      notes: [
        { id: 'm', title: 'Merged', made: true },
        { id: 'o', title: 'Original' },
      ],
    });
    expect([changesText(merge, 0), changesText(merge, 1)]).toEqual([true, false]);
    const link = run({
      tool: 'link_notes',
      notes: [
        { id: 'a', title: 'A' },
        { id: 'b', title: 'B' },
      ],
    });
    expect([changesText(link, 0), changesText(link, 1)]).toEqual([true, false]);
    expect(changesText(run({ tool: 'archive_note', summary: 'Archived a note' }), 0)).toBe(false);
    expect(changesText(run({ tool: 'update_note', summary: 'Retitled a note' }), 0)).toBe(false);
    expect(
      changesText(run({ tool: 'update_note', summary: 'Changed the text of a note' }), 0),
    ).toBe(true);
    const filing = (before: Record<string, unknown>) =>
      run({ tool: 'refile', notes: [{ id: 'k', title: 'Kiln log', before }] });
    expect(changesText(filing({ tags: null }), 0)).toBe(false);
    expect(changesText(filing({ tags: null, body: '3-abc' }), 0)).toBe(true);
    expect(changesText(run(), 5)).toBe(false);
  });
});

describe('runSides', () => {
  it('finds the version before by the hash the run named, and the note now after', () => {
    const note: NoteRecord = { ...noteRecord('k', 'a\nb\nc'), ...theRun, baseHash: textHash('a') };
    const sides = runSides(
      run(),
      run().notes[0],
      [
        version('v2', 'a\nb', { updatedAt: AT - 60_000 }),
        version('v1', 'a', { updatedAt: AT - 600_000 }),
      ],
      note,
    );
    expect(sides.before).toEqual({ body: 'a', at: AT - 600_000, now: false });
    expect(sides.beforeApprox).toBeUndefined();
    expect(sides.after).toEqual({ body: 'a\nb\nc', now: true });
    expect(sides.afterLater).toBeUndefined();
  });

  it("uses the hash a filing's record kept", () => {
    const touched = { id: 'k', title: 'Kiln log', before: { body: textHash('old') } };
    const sides = runSides(
      run({ tool: 'refile' }),
      touched,
      [
        version('v1', 'old', { updatedAt: AT - 600_000 }),
        version('v2', 'newer', { updatedAt: AT - 9000 }),
      ],
      { ...noteRecord('k', 'old\n## Overview'), ...theRun },
    );
    expect(sides.before?.body).toBe('old');
  });

  it('falls back to the latest version written before the run, not its own', () => {
    const versions = [
      version('own', 'run text', { ...theRun }),
      version('eric', 'eric text', { updatedAt: AT - 120_000 }),
      version('older', 'older', { updatedAt: AT - 900_000 }),
    ];
    const sides = runSides(run(), run().notes[0], versions, {
      ...noteRecord('k', 'eric again'),
      updatedAt: AT + 60_000,
    });
    expect(sides.before?.body).toBe('eric text');
    // Found by time, not hash, so said to be approximate (review on #243).
    expect(sides.beforeApprox).toBe(true);
    expect(sides.after).toEqual({ body: 'run text', at: AT - 1000, now: false });
    expect(sides.afterLater).toBeUndefined();
  });

  it('says when the exact text before is gone and the time match stands in', () => {
    const note = { ...noteRecord('k', 'x'), ...theRun, baseHash: textHash('missing') };
    const sides = runSides(
      run(),
      run().notes[0],
      [version('v', 'close', { updatedAt: AT - 9e5 })],
      note,
    );
    expect(sides.before?.body).toBe('close');
    expect(sides.beforeApprox).toBe(true);
  });

  it('after a later edit with the run unkept, gives the next kept version, else the note now', () => {
    const later = version('later', 'later text', { updatedAt: AT + 300_000 });
    const note = { ...noteRecord('k', 'now'), updatedAt: AT + 900_000 };
    expect(runSides(run(), run().notes[0], [later], note)).toMatchObject({
      after: { body: 'later text', now: false },
      afterLater: true,
    });
    expect(runSides(run(), run().notes[0], [], note)).toMatchObject({
      noBefore: 'unkept',
      after: { body: 'now', now: true },
      afterLater: true,
    });
  });

  it('reads a note the run made as new, by its record or its creation', () => {
    const made = { id: 'k', title: 'Kiln log', made: true };
    const note = { ...noteRecord('k', 'new'), ...theRun };
    expect(runSides(run(), made, [], note)).toMatchObject({ noBefore: 'made' });
    expect(
      runSides(run(), run().notes[0], [], { ...note, createdAt: AT - RUN_SLACK_MS + 1 }),
    ).toMatchObject({ noBefore: 'made' });
  });

  it('has no after for a note that is gone with nothing kept since', () => {
    expect(runSides(run(), run().notes[0], [], undefined).after).toBeUndefined();
  });
});

@Component({
  imports: [RunChanges],
  template: `<app-run-changes [run]="run()" [note]="run().notes[0]" title="Kiln log" />`,
})
class Host {
  readonly run = signal(run());
}

async function render(
  versions: { id: string; data: Record<string, unknown> }[],
  notes: NoteRecord[],
  key?: ReturnType<typeof signal<DataKey | undefined>>,
) {
  const db = new FakeDb();
  db.load('users/u1/notes/k/history', versions);
  const auth = new FakeAuthService();
  auth.user.set({ uid: 'u1' } as User);
  const fakeNotes = new FakeNotes();
  fakeNotes.signIn(notes);
  await TestBed.configureTestingModule({
    imports: [Host],
    providers: [
      ...provideFakeDb(db),
      { provide: AuthService, useValue: auth },
      { provide: NotesService, useValue: fakeNotes },
      ...(key ? [{ provide: NoteKeyService, useValue: { key } }] : []),
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(Host);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  const toggle = el.querySelector('button')!;
  return {
    db,
    el,
    fixture,
    toggle,
    async click() {
      toggle.click();
      await fixture.whenStable();
    },
  };
}

const kept = (body: string, ms: number, by: 'user' | 'claude' = 'user') => ({
  id: `v${ms}`,
  data: { body, updatedBy: by, updatedAt: at(ms), savedAt: at(ms + 1), reason: 'author' },
});

describe('RunChanges', () => {
  it('reads nothing until opened, then marks the added lines and keeps the rest', async () => {
    const note = { ...noteRecord('k', 'Kiln log\n- bisque\n- glaze'), ...theRun };
    const { db, el, toggle, click } = await render(
      [kept('Kiln log\n- bisque', AT - 600_000)],
      [note],
    );
    expect(db.listenDocs).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-label')).toBe('Show changes: Kiln log');
    await click();
    expect(db.listenDocs).toHaveBeenCalledWith(
      'users/u1/notes/k/history',
      { orderBy: ['savedAt', 'desc'], limit: 50 },
      {},
      expect.any(Function),
      expect.any(Function),
    );
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const panel = el.querySelector(`#${toggle.getAttribute('aria-controls')}`)!;
    expect(panel.getAttribute('aria-label')).toBe('Changes to Kiln log');
    const added = [...panel.querySelectorAll('ins')].map((i) => i.textContent);
    expect(added).toEqual(['+Added: - glaze']);
    expect(panel.querySelectorAll('del').length).toBe(0);
    const [before, after] = [...panel.querySelectorAll('[role=group]')];
    expect(before.textContent).toContain('- bisque');
    expect(after.textContent).toContain('The note now');
    expect(after.textContent).toContain('- bisque');
  });

  it('marks a removed line on the before side', async () => {
    const note = { ...noteRecord('k', 'one\nthree'), ...theRun };
    const { el, click } = await render([kept('one\ntwo\nthree', AT - 600_000)], [note]);
    await click();
    expect([...el.querySelectorAll('del')].map((d) => d.textContent)).toEqual(['−Removed: two']);
  });

  it('closes again and stops listening', async () => {
    const { db, el, toggle, click } = await render([], [{ ...noteRecord('k', 'x'), ...theRun }]);
    await click();
    await click();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('section')).toBeNull();
    expect(db.listeners('users/u1/notes/k/history')).toMatchObject([{ stopped: true }]);
  });

  it('says when History has no version from before', async () => {
    const { el, click } = await render([], [{ ...noteRecord('k', 'only now'), ...theRun }]);
    await click();
    expect(el.textContent).toContain('History has no version from before this run.');
    expect(el.textContent).toContain('only now');
    expect(el.querySelectorAll('ins').length).toBe(0);
  });

  it('says when the text did not change', async () => {
    const { el, click } = await render(
      [kept('same', AT - 600_000)],
      [{ ...noteRecord('k', 'same'), ...theRun }],
    );
    await click();
    expect(el.textContent).toContain('The text did not change.');
  });

  it('says when History cannot be read', async () => {
    const { db, el, click, fixture } = await render([], []);
    await click();
    db.fail('users/u1/notes/k/history', new Error('offline'));
    await fixture.whenStable();
    expect(el.textContent).toContain('Could not read History: offline');
  });
});

describe('runSides, a sealed note’s keyed hashes (2026-11-14)', () => {
  const K = newDataKey();
  const keyed = (text: string, id = 'k') => noteTextHash(id, text, 'sealed', () => K)!;
  const versions = [
    version('v2', 'newer', { updatedAt: AT - 9000 }),
    version('v1', 'old', { updatedAt: AT - 600_000 }),
  ];

  it('matches the version before by a keyed hash, with the key', () => {
    const touched = { id: 'k', title: 'Sealed note', before: { body: keyed('old') } };
    const sides = runSides(run({ tool: 'refile' }), touched, versions, undefined, () => K);
    expect(sides.before?.body).toBe('old');
    expect(sides.beforeApprox).toBeUndefined();
  });

  it('matches by the note’s keyed baseHash while the run’s write is the last', () => {
    const note: NoteRecord = { ...noteRecord('k', 'old\nmore'), ...theRun, baseHash: keyed('old') };
    const sides = runSides(run(), run().notes[0], versions, note, () => K);
    expect(sides.before?.body).toBe('old');
    expect(sides.beforeApprox).toBeUndefined();
  });

  it('without the key, or bound to another note, a keyed hash matches nothing: found by time', () => {
    const touched = { id: 'k', title: 'Sealed note', before: { body: keyed('old') } };
    const noKey = runSides(run({ tool: 'refile' }), touched, versions, undefined);
    expect(noKey.before?.body).toBe('newer');
    expect(noKey.beforeApprox).toBe(true);
    const other = { ...touched, before: { body: keyed('old', 'other') } };
    const moved = runSides(run({ tool: 'refile' }), other, versions, undefined, () => K);
    expect(moved.beforeApprox).toBe(true);
  });

  it('still matches a plain hash recorded before keyed hashes, and reads no key for it', () => {
    const touched = { id: 'k', title: 'Sealed note', before: { body: textHash('old') } };
    const key = vi.fn(() => K);
    const sides = runSides(run({ tool: 'refile' }), touched, versions, undefined, key);
    expect(sides.before?.body).toBe('old');
    expect(key).not.toHaveBeenCalled();
  });
});

describe('runSides, a version or note that does not open here (step 3e, 2026-11-13)', () => {
  it('never matches a locked version by hash, and marks a side it takes locked', () => {
    const hash = textHash('');
    const touched = { id: 'k', title: 'Kiln log', before: { body: hash } };
    const locked = version('v1', '', { updatedAt: AT - 600_000, locked: true });
    const sides = runSides(run(), touched, [locked], { ...noteRecord('k', 'after'), ...theRun });
    // Found by time, not by the empty placeholder's hash, and said to be sealed.
    expect(sides.before).toMatchObject({ locked: true, body: '' });
    expect(sides.beforeApprox).toBeUndefined();
    expect(sides.after).toMatchObject({ body: 'after', now: true });
    expect(sides.after?.locked).toBeUndefined();
  });

  it('marks the note now locked when it is, leaving the version before as it is', () => {
    const note = { ...noteRecord('k', ''), ...theRun, locked: true as const };
    const sides = runSides(
      run(),
      run().notes[0],
      [version('v1', 'one', { updatedAt: AT - 600_000 })],
      note,
    );
    expect(sides.before).toMatchObject({ body: 'one' });
    expect(sides.before?.locked).toBeUndefined();
    expect(sides.after).toMatchObject({ now: true, locked: true });
  });
});

describe('RunChanges, sealed versions (step 3e)', () => {
  const dataKey = newDataKey();
  const sealedKept = (body: string, ms: number) => ({
    id: `v${ms}`,
    data: {
      body: sealText(dataKey, aadFor('u1', 'k', 'body'), body),
      updatedBy: 'user',
      updatedAt: at(ms),
      savedAt: at(ms + 1),
      reason: 'author',
    },
  });

  it('shows the side that opens, and a calm line for the one that does not', async () => {
    const key = signal<DataKey | undefined>(undefined);
    const note = { ...noteRecord('k', 'Kiln log\n- bisque\n- glaze'), ...theRun };
    const { el, click } = await render(
      [sealedKept('Kiln log\n- bisque', AT - 600_000)],
      [note],
      key,
    );
    await click();
    const [before, after] = [...el.querySelectorAll('[role=group]')];
    expect(before.textContent).toContain('This text is sealed');
    expect(after.textContent).toContain('- glaze');
    expect(after.textContent).not.toContain('sealed');
    // No diff of a placeholder.
    expect(el.querySelectorAll('ins').length).toBe(0);
    expect(el.textContent).not.toContain('\uE000');
  });

  it('opens a version when the key arrives after the panel opened', async () => {
    const key = signal<DataKey | undefined>(undefined);
    const note = { ...noteRecord('k', 'Kiln log\n- bisque\n- glaze'), ...theRun };
    const { el, click, fixture } = await render(
      [sealedKept('Kiln log\n- bisque', AT - 600_000)],
      [note],
      key,
    );
    await click();
    expect(el.textContent).toContain('This text is sealed');
    key.set(dataKey);
    await fixture.whenStable();
    expect(el.textContent).not.toContain('This text is sealed');
    expect([...el.querySelectorAll('ins')].map((i) => i.textContent)).toEqual(['+Added: - glaze']);
  });

  it('one version that does not open hides nothing else', async () => {
    const key = signal<DataKey | undefined>(dataKey);
    const note = { ...noteRecord('k', 'one\ntwo'), ...theRun };
    // A copy sealed for another note never opens here; the plain one before it still shows.
    const foreign = {
      id: 'vx',
      data: {
        body: sealText(dataKey, aadFor('u1', 'other', 'body'), 'elsewhere'),
        updatedBy: 'user',
        updatedAt: at(AT - 1_200_000),
        savedAt: at(AT - 1_199_999),
        reason: 'author',
      },
    };
    const { el, click } = await render([kept('one', AT - 600_000), foreign], [note], key);
    await click();
    expect(el.textContent).not.toContain('This text is sealed');
    expect([...el.querySelectorAll('ins')].map((i) => i.textContent)).toEqual(['+Added: two']);
  });
});
