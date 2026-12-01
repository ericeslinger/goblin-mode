// Spec-support for the reminder components; never imported from
// production code.
import type { Type } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { paths } from '@mossgoblin/schema';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { NotesService } from '../notes/notes.service';
import { type DocData } from '../data/db';
import { FakeDb } from './fake-db';
import { FakeAuthService, FakeNotes, remindersTestProviders } from './fakes';
import { RemindersService } from '../reminders/reminders.service';

export const HOUR = 60 * 60 * 1000;
/** 2026-10-06 10:00 in New York, a Tuesday. */
export const NOW = Date.parse('2026-10-06T14:00:00Z');

/**
 * Renders a component over the real service and a `FakeDb` (`db`, when
 * given). `before` runs ahead of the first render, to push data or set
 * inputs.
 */
export async function renderWithReminders<T>(
  component: Type<T>,
  before?: (ctx: { db: FakeDb; reminders: RemindersService; fixture: ComponentFixture<T> }) => void,
  db = new FakeDb(),
) {
  const auth = new FakeAuthService();
  auth.user.set({ uid: 'u1' } as User);
  await TestBed.configureTestingModule({
    imports: [component],
    providers: [
      provideRouter([]),
      ...remindersTestProviders(db, () => NOW),
      { provide: AuthService, useValue: auth },
      // Right Now's Reader line (#173) reaches it through ItemsService.
      { provide: NotesService, useValue: new FakeNotes() },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(component);
  document.body.appendChild(fixture.nativeElement);
  const reminders = TestBed.inject(RemindersService);
  before?.({ db, reminders, fixture });
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  return {
    fixture,
    el,
    auth,
    db,
    reminders,
    /** Puts `docs` on the server as u1's reminders, heard; waits for the view. */
    async push(docs: DocData[]) {
      db.load(paths.reminders('u1'), docs);
      db.serve(paths.reminders('u1'));
      await fixture.whenStable();
    },
  };
}

export function buttonNamed(el: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === name,
  );
}
