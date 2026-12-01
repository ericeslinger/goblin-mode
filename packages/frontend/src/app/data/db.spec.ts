import type { Firestore } from 'firebase/firestore';
import { firestoreDb, refusal } from './db';

describe('the Db guard (#349, 2026-12-01)', () => {
  it('names a note, anything under one, and a share; nothing else', () => {
    for (const path of ['users/u1/notes/n1', 'users/u1/notes/n1/history/v1', 'shares/s1'])
      expect(refusal(path)).toMatch(/NotesService/);
    for (const path of [
      'users/u1/proposals/p1',
      'users/u1/settings/app',
      'users/u1/notesX/n1',
      'users/notes/settings/app',
    ])
      expect(refusal(path)).toBeUndefined();
  });

  it('refuses every write to a note or a share before it reaches Firestore', async () => {
    // Not a Firestore: any call that got past the guard would throw.
    const db = firestoreDb({} as Firestore);
    const note = 'users/u1/notes/n1';
    const share = 'shares/s1';
    const refused = /Db refuses a write to .*: notes and shares are written by NotesService only/;
    await expect(db.set(note, { body: 'x' })).rejects.toThrow(refused);
    await expect(db.set(share, { body: 'x' }, { merge: true })).rejects.toThrow(refused);
    await expect(db.update(note, { body: 'x' })).rejects.toThrow(refused);
    await expect(db.delete(share)).rejects.toThrow(refused);
    await expect(db.setIf(note, () => true, { body: 'x' })).rejects.toThrow(refused);
    await expect(
      db.commit([
        { path: 'users/u1/reminders/r1', data: { text: 'x' } },
        { path: note, delete: true },
      ]),
    ).rejects.toThrow(refused);
  });
});
