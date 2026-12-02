import type { NotesService } from '../notes/notes.service';
import { FakeNotes } from './fakes';

/**
 * The public members of NotesService that FakeNotes does not have
 * (2026-12-02, #349): a spec that calls one on the fake fails only when
 * it runs. Listed, so a new public member the fake lacks fails the
 * typecheck here; take a name off when the fake gains it.
 */
type KnownGaps = 'makePendingConcepts' | 'retryImport';
type Missing = Exclude<keyof NotesService, keyof FakeNotes>;
/** Each is `true` only when it holds; otherwise the names that break it. */
const noneUnlisted: [Exclude<Missing, KnownGaps>] extends [never]
  ? true
  : Exclude<Missing, KnownGaps> = true;
const noneClosed: [Exclude<KnownGaps, Missing>] extends [never]
  ? true
  : Exclude<KnownGaps, Missing> = true;

describe('FakeNotes', () => {
  it('stands in for every public member of NotesService but the listed gaps', () => {
    expect([noneUnlisted, noneClosed]).toEqual([true, true]);
    const fake = new FakeNotes();
    for (const name of ['makePendingConcepts', 'retryImport']) expect(name in fake).toBe(false);
  });
});
