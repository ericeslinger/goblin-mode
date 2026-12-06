import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { EditorView } from '@codemirror/view';
import { Router, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { launchMatcher } from '../app.routes';
import type { User } from 'firebase/auth';
import { AuthService } from '../auth.service';
import { NotesService, SEALED_TITLE } from '../notes/notes.service';
import {
  FakeAttachments,
  FakeAuthService,
  FakeIngredients,
  FakeModules,
  FakeNotes,
  noteRecord,
  remindersTestProviders,
} from '../testing/fakes';
import { CaptureService, LAST_SEEN_KEY } from '../capture/capture.service';
import { ModulesService } from '../modules/modules.service';
import { RemindersService, type ReminderRecord } from '../reminders/reminders.service';
import { Launch, sharedText } from './launch';
import { NoteEditorComponent } from '../note-editor/note-editor';
import { LastPlaceService, type PlaceSource } from './last-place.service';
import { AttachmentsService } from '../attachments/attachments.service';
import { SHARE_INBOX } from '../share/share-inbox';
import { FakeDb } from '../testing/fake-db';
import { type IngredientRow, IngredientsService } from '../kitchen/ingredients.service';

async function render(
  options: {
    signedIn?: boolean;
    notes?: FakeNotes;
    url?: string;
    ingredients?: FakeIngredients;
  } = {},
) {
  localStorage.clear();
  const auth = new FakeAuthService();
  if (options.signedIn ?? true) auth.user.set({ uid: 'u1', email: 'e@x.test' } as User);
  const notes = options.notes ?? new FakeNotes();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([{ matcher: launchMatcher, component: Launch }]),
      { provide: AuthService, useValue: auth },
      { provide: NotesService, useValue: notes },
      // No assistant runs yet.
      ...remindersTestProviders(new FakeDb(), () => Date.now()),
      ...(options.ingredients
        ? [{ provide: IngredientsService, useValue: options.ingredients }]
        : []),
    ],
  });
  const harness = await RouterTestingHarness.create();
  // In the document before the editor renders, so autofocus can land.
  document.body.appendChild(harness.fixture.nativeElement);
  await harness.navigateByUrl(options.url ?? '/', Launch);
  const el = harness.routeNativeElement as HTMLElement;
  const fixture = { whenStable: () => harness.fixture.whenStable() };
  const go = async (url: string) => {
    await harness.navigateByUrl(url);
    await harness.fixture.whenStable();
  };
  /** The note editor, to say what its ribbon reads (the keyboard, #287). */
  const editor = () =>
    harness.fixture.debugElement.query(By.directive(NoteEditorComponent))
      .componentInstance as NoteEditorComponent;
  return { fixture, el, auth, notes, go, editor, url: () => TestBed.inject(Router).url };
}

const buttonNamed = (el: HTMLElement, text: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
/** New note, beside the leaf (#272): an icon, named by its label. */
const newNote = (el: HTMLElement) =>
  el.querySelector<HTMLButtonElement>('button[aria-label="New note"]')!;

/** Opens More and waits for it to show. */
async function openMore(el: HTMLElement, fixture: { whenStable(): Promise<void> }) {
  if (!el.querySelector('#more-menu')) buttonNamed(el, 'More')!.click();
  await fixture.whenStable();
}

// The test DOM has no layout: CodeMirror measures ranges when it scrolls
// to an inserted image.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

describe('Launch', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows only sign-in when signed out', async () => {
    const { el } = await render({ signedIn: false });
    expect(el.querySelector('app-sign-in')).toBeTruthy();
    expect(el.querySelector('.cm-content')).toBeNull();
  });

  it('shows the editor while the session restores on a device signed in before', async () => {
    localStorage.clear();
    const auth = new FakeAuthService();
    auth.user.set(undefined);
    auth.signedInBefore.set(true);
    await TestBed.configureTestingModule({
      imports: [Launch],
      providers: [
        provideRouter([]),
        { provide: AuthService, useValue: auth },
        { provide: NotesService, useValue: new FakeNotes() },
        ...remindersTestProviders(new FakeDb(), () => Date.now()),
      ],
    }).compileComponents();
    const fixture = TestBed.createComponent(Launch);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.cm-content')).toBeTruthy();
  });

  it('puts the cursor in the editor', async () => {
    const { el } = await render();
    expect(document.activeElement).toBe(el.querySelector('.cm-content[aria-label="New note"]'));
  });

  it('shows an empty Right Now', async () => {
    const { el } = await render();
    expect(el.querySelector('.right-now')?.textContent).toContain('Nothing to tend.');
  });

  it('offers previous notes and opens one at its own URL', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n1', 'Groceries\neggs'), noteRecord('n2', 'Call Vikas')]);
    const { el, fixture, url } = await render({ notes });
    // In More since 2026-11-15 (#287), no longer a pill under the note.
    expect(el.querySelector('.pills')).toBeNull();
    await openMore(el, fixture);
    buttonNamed(el, 'Previous note')!.click();
    await fixture.whenStable();
    expect(el.querySelector('#more-menu')).toBeNull();
    const list = el.querySelector('[aria-label="Previous notes"]')!;
    // Its first item has the focus, for a keyboard.
    expect(document.activeElement).toBe(list.querySelector('button'));
    expect(list.textContent).toContain('Groceries');
    buttonNamed(el, 'Call Vikas')!.click();
    await fixture.whenStable();
    expect(url()).toBe('/n/n2');
    expect(el.querySelector('.cm-content')?.textContent).toContain('Call Vikas');
    expect(el.querySelector('[aria-label="Previous notes"]')).toBeNull();
  });

  it('opens /n/<id>, and / goes back to the capture note', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n7', 'Linked from outside')]);
    const { el, go } = await render({ notes, url: '/n/n7' });
    expect(el.querySelector('.cm-content')?.textContent).toContain('Linked from outside');
    await go('/');
    expect(el.querySelector('.cm-content')?.textContent).not.toContain('Linked from outside');
  });

  it('sends an old /?note= link to the note’s URL', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n7', 'From a push')]);
    const { el, go, url } = await render({ notes });
    await go('/?note=n7');
    expect(url()).toBe('/n/n7');
    expect(el.querySelector('.cm-content')?.textContent).toContain('From a push');
  });

  it('shows a sealed note it cannot open as one calm line, with no editor (step 3a)', async () => {
    const notes = new FakeNotes();
    const sealed = { ...noteRecord('s1', ''), title: SEALED_TITLE, locked: true as const };
    notes.signIn([sealed, noteRecord('n1', 'Plain words')]);
    const { el, fixture } = await render({ notes, url: '/n/s1' });
    const line = [...el.querySelectorAll('[role="status"]')].find((p) =>
      p.textContent?.includes('This note is sealed'),
    );
    expect(line?.textContent).toContain('its key is not on this device yet');
    expect(line?.classList.contains('note-status')).toBe(true);
    expect(el.querySelector('app-note-editor')?.classList.contains('hidden')).toBe(true);
    expect(el.querySelector('.cm-content')?.getAttribute('contenteditable')).toBe('false');
    expect(buttonNamed(el, 'Back')).toBeUndefined();
    expect(buttonNamed(el, 'View')).toBeUndefined();
    // It opens once the key is here.
    notes.notes.set([noteRecord('s1', 'The sealed words'), noteRecord('n1', 'Plain words')]);
    await fixture.whenStable();
    expect(el.textContent).not.toContain('This note is sealed');
    expect(el.querySelector('app-note-editor')?.classList.contains('hidden')).toBe(false);
    expect(el.querySelector('.cm-content')?.textContent).toContain('The sealed words');
  });

  it('holds a linked note that has not arrived, read-only, until it does', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { el, fixture } = await render({ notes, url: '/n/later' });
    expect(el.textContent).toContain('This note hasn’t reached this device yet.');
    const content = el.querySelector('.cm-content')!;
    expect(content.getAttribute('contenteditable')).toBe('false');
    notes.notes.set([noteRecord('later', 'Synced at last')]);
    await fixture.whenStable();
    expect(el.textContent).not.toContain('reached this device');
    expect(content.getAttribute('contenteditable')).toBe('true');
    expect(content.textContent).toContain('Synced at last');
    expect(document.activeElement).toBe(content);
  });

  it('holds a note in Trash read-only, saying so (#217)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    notes.trash.set([{ ...noteRecord('old', 'Kiln log'), deletedAt: 1 }]);
    const { el } = await render({ notes, url: '/n/old' });
    expect(el.textContent).toContain('This note is in Trash.');
    expect(el.querySelector('.note-status a')?.getAttribute('href')).toBe('/browse/trash');
    expect(el.querySelector('.cm-content')!.getAttribute('contenteditable')).toBe('false');
  });

  it('leaves a note deleted from its back for a fresh one (#217)', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n1', 'Kiln day')]);
    const { el, fixture, url } = await render({ notes, url: '/n/n1' });
    buttonNamed(el, 'Back')!.click();
    await fixture.whenStable();
    buttonNamed(el, 'Delete')!.click();
    await fixture.whenStable();
    buttonNamed(el, 'Yes')!.click();
    await fixture.whenStable();
    expect(notes.setDeleted).toHaveBeenCalledWith('n1', true);
    expect(url()).toBe('/');
    expect(el.querySelector('[aria-label="Back of the note"]')).toBeNull();
    expect(el.querySelector('.cm-content')?.textContent).not.toContain('Kiln day');
  });

  it('stays on the note open when the app comes back, however long after (#272)', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n7', 'Left open')]);
    const { el, fixture, url } = await render({ notes, url: '/n/n7' });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    document.dispatchEvent(new Event('visibilitychange'));
    const seen = JSON.parse(localStorage.getItem(LAST_SEEN_KEY)!);
    localStorage.setItem(LAST_SEEN_KEY, JSON.stringify({ ...seen, hiddenAt: seen.hiddenAt - 6e5 }));
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    document.dispatchEvent(new Event('visibilitychange'));
    delete (document as { hidden?: boolean }).hidden;
    await fixture.whenStable();
    expect(url()).toBe('/n/n7');
    expect(el.querySelector('.cm-content')?.textContent).toContain('Left open');
  });

  it('follows a tapped link to its note, making a concept for a new name', async () => {
    const notes = new FakeNotes();
    notes.signIn([
      noteRecord('n1', 'Ask [[Groceries]] and [[Kiln]]\nthe cursor sits here'),
      noteRecord('n2', 'Groceries'),
    ]);
    const { el, fixture, url } = await render({ notes, url: '/n/n1' });
    const chip = (name: string) =>
      [...el.querySelectorAll<HTMLElement>('.mg-wikilink')].find((c) => c.textContent === name)!;
    chip('Groceries').click();
    await fixture.whenStable();
    expect(url()).toBe('/n/n2');
    expect(notes.createConcept).not.toHaveBeenCalled();
    await TestBed.inject(Router).navigateByUrl('/n/n1');
    await fixture.whenStable();
    chip('Kiln').click();
    await fixture.whenStable();
    expect(notes.createConcept).toHaveBeenCalledWith('Kiln');
    expect(url()).toBe('/n/c-kiln');
  });

  it('copies a note’s link', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n7', 'Share me')]);
    const { el, fixture } = await render({ notes, url: '/n/n7' });
    await openMore(el, fixture);
    buttonNamed(el, 'Copy link')!.click();
    await fixture.whenStable();
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/n/n7`);
    expect(el.textContent).toContain('Link copied');
  });

  it('starts a new note at /', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n1', 'Old')]);
    const { el, fixture, url } = await render({ notes, url: '/n/n1' });
    newNote(el).click();
    await fixture.whenStable();
    expect(url()).toBe('/');
    expect(el.querySelector('.cm-content')?.textContent).not.toContain('Old');
    expect(document.activeElement).toBe(el.querySelector('.cm-content'));
  });

  it('has the fresh note and its cursor ready the moment New is tapped', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n1', 'Old')]);
    const { el, fixture, url } = await render({ notes, url: '/n/n1' });
    const content = () => el.querySelector('.cm-content') as HTMLElement;
    newNote(el).focus();
    newNote(el).click();
    // Before any navigation settles, typing would already land in the editor.
    expect(document.activeElement).toBe(content());
    await fixture.whenStable();
    expect(url()).toBe('/');
    expect(content().textContent).not.toContain('Old');
    expect(document.activeElement).toBe(content());
  });

  describe('New from a note that cannot be typed in (2026-11-17)', () => {
    /**
     * A key as a browser delivers it: into the editor only while it has
     * the focus and is editable; anywhere else, it is not text.
     */
    const press = (el: HTMLElement, key: string): boolean => {
      const content = el.querySelector<HTMLElement>('.cm-content')!;
      if (
        document.activeElement !== content ||
        content.getAttribute('contenteditable') !== 'true'
      ) {
        return false;
      }
      const view = EditorView.findFromDOM(content)!;
      const at = view.state.selection.main.head;
      view.dispatch({
        changes: { from: at, insert: key },
        selection: { anchor: at + key.length },
        userEvent: 'input.type',
      });
      return true;
    };
    const doc = (el: HTMLElement) =>
      EditorView.findFromDOM(el.querySelector<HTMLElement>('.cm-content')!)!.state.doc.toString();

    /**
     * The journey's order (sealed-notes.spec.ts): New, the editor seen
     * with its placeholder, then typing at once, before anything settles.
     */
    async function typeAfterNew(url: string, notes: FakeNotes, load?: () => void) {
      const { el, fixture } = await render({ notes, url });
      const capture = TestBed.inject(CaptureService);
      newNote(el).focus();
      newNote(el).click();
      // The first render after New: the editor shows, empty, as the
      // gardener (or Playwright) sees its placeholder and types.
      TestBed.tick();
      const editorEl = el.querySelector('app-note-editor')!;
      expect(editorEl.classList.contains('hidden')).toBe(false);
      expect(doc(el)).toBe('');
      const first = press(el, 'T');
      load?.();
      await fixture.whenStable();
      for (const key of 'yped') press(el, key);
      await fixture.whenStable();
      return { first, text: doc(el), capture };
    }

    it('takes the first key typed after New from a note that has not arrived', async () => {
      const notes = new FakeNotes();
      notes.signIn([]);
      const { first, text, capture } = await typeAfterNew('/n/later', notes);
      expect(first).toBe(true);
      expect(text).toBe('Typed');
      expect(capture.current()).toBe('Typed');
    });

    it('takes the first key typed after New from a sealed note opened cold', async () => {
      // The notes have not loaded yet when New is tapped (a reload onto
      // a sealed note, a slow device): the note is "not here yet" then.
      const notes = new FakeNotes();
      const sealed = { ...noteRecord('s1', ''), title: SEALED_TITLE, locked: true as const };
      const { first, text, capture } = await typeAfterNew('/n/s1', notes, () =>
        notes.signIn([sealed]),
      );
      expect(first).toBe(true);
      expect(text).toBe('Typed');
      expect(capture.current()).toBe('Typed');
    });

    it('takes the first key typed after New from a sealed note', async () => {
      const notes = new FakeNotes();
      const sealed = { ...noteRecord('s1', ''), title: SEALED_TITLE, locked: true as const };
      notes.signIn([sealed]);
      const { first, text, capture } = await typeAfterNew('/n/s1', notes);
      expect(first).toBe(true);
      expect(text).toBe('Typed');
      expect(capture.current()).toBe('Typed');
    });

    /**
     * The click alone, with no render after it (2026-11-17): a key the
     * browser delivers the moment the handler returns, ahead of any
     * scheduled render, must land in a shown, editable, focused editor.
     */
    async function typeAtOnce(
      el: HTMLElement,
      fixture: { whenStable(): Promise<void> },
      click: () => void,
    ) {
      click();
      const shown = !el.querySelector('app-note-editor')!.classList.contains('hidden');
      const first = press(el, 'T');
      await fixture.whenStable();
      for (const key of 'yped') press(el, key);
      await fixture.whenStable();
      return { shown, first, text: doc(el), current: TestBed.inject(CaptureService).current() };
    }
    const typed = { shown: true, first: true, text: 'Typed', current: 'Typed' };

    it('takes a key typed the instant New returns, from a note not here', async () => {
      const notes = new FakeNotes();
      notes.signIn([]);
      const { el, fixture } = await render({ notes, url: '/n/later' });
      newNote(el).focus();
      expect(await typeAtOnce(el, fixture, () => newNote(el).click())).toEqual(typed);
    });

    it('takes a key typed the instant New returns, from a sealed note opened cold', async () => {
      const notes = new FakeNotes();
      const { el, fixture } = await render({ notes, url: '/n/s1' });
      newNote(el).focus();
      const sealed = { ...noteRecord('s1', ''), title: SEALED_TITLE, locked: true as const };
      const result = await typeAtOnce(el, fixture, () => newNote(el).click());
      notes.signIn([sealed]);
      await fixture.whenStable();
      expect(result).toEqual(typed);
    });

    it('takes a key typed the instant New returns, from a sealed note', async () => {
      const notes = new FakeNotes();
      notes.signIn([{ ...noteRecord('s1', ''), title: SEALED_TITLE, locked: true as const }]);
      const { el, fixture } = await render({ notes, url: '/n/s1' });
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(true);
      newNote(el).focus();
      expect(await typeAtOnce(el, fixture, () => newNote(el).click())).toEqual(typed);
    });

    it('takes a key typed the instant New returns, from the back of a note', async () => {
      // The back's flip is undone by an effect, which a render of this
      // screen's own view alone does not run: the whole app renders.
      const notes = new FakeNotes();
      notes.signIn([noteRecord('n1', 'Kiln day')]);
      const { el, fixture } = await render({ notes, url: '/n/n1' });
      buttonNamed(el, 'Back')!.click();
      await fixture.whenStable();
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(true);
      newNote(el).focus();
      expect(await typeAtOnce(el, fixture, () => newNote(el).click())).toEqual(typed);
    });

    it('takes a key typed the instant From template returns, from the back of a note', async () => {
      const notes = new FakeNotes();
      notes.signIn([
        noteRecord('n1', 'Kiln day'),
        { ...noteRecord('t1', ''), title: 'Journal', kind: 'template' },
      ]);
      const { el, fixture } = await render({ notes, url: '/n/n1' });
      buttonNamed(el, 'Back')!.click();
      await fixture.whenStable();
      buttonNamed(el, 'From template')!.click();
      await fixture.whenStable();
      const journal = [...el.querySelectorAll('[aria-label="Templates"] button')].find(
        (b) => b.textContent?.trim() === 'Journal',
      ) as HTMLButtonElement;
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(true);
      journal.focus();
      expect(await typeAtOnce(el, fixture, () => journal.click())).toEqual(typed);
    });
  });

  it('keeps a note typed a moment before New reachable by back', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { el, fixture, url } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate');
    const old = capture.open().id;
    capture.onText('Kiln log');
    // Straight away: the 300 ms save has not run yet.
    newNote(el).click();
    await fixture.whenStable();
    // The capture entry in history became the typed note's own URL.
    expect(navigate).toHaveBeenCalledWith(['/n', old], { replaceUrl: true });
    expect(url()).toBe('/');
    expect(capture.open().id).not.toBe(old);
  });

  it('New note on an empty, untouched note at / stays there, the cursor in it (#272)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { el, fixture, url } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    const before = capture.open().id;
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate');
    newNote(el).focus();
    newNote(el).click();
    await fixture.whenStable();
    expect(capture.open().id).toBe(before);
    expect(navigate).not.toHaveBeenCalled();
    expect(url()).toBe('/');
    expect(document.activeElement).toBe(el.querySelector('.cm-content'));
  });

  it('New note on a note with text at / starts another, the first one saved (#272)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { el, fixture, url } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    const old = capture.open().id;
    capture.onText('A thought');
    newNote(el).click();
    await fixture.whenStable();
    expect(notes.save).toHaveBeenCalledWith(old, 'A thought', { base: '' });
    expect(capture.open().id).not.toBe(old);
    expect(capture.home()).toBe(capture.open().id);
    expect(url()).toBe('/');
    expect(el.querySelector('.cm-content')?.textContent).not.toContain('A thought');
  });

  it('keeps the note’s scroll and caret as its place, and puts them back once its text is in (#272)', async () => {
    const notes = new FakeNotes();
    const { fixture } = await render({ notes, url: '/n/n1' });
    // This screen is the place's source while it shows.
    const source = (TestBed.inject(LastPlaceService) as unknown as { source: PlaceSource }).source;
    const scroller = document.querySelector('.cm-scroller') as HTMLElement;
    // Before the notes load there is nothing to put back.
    expect(source.apply({ top: 120, caret: 5 })).toBe(false);
    notes.signIn([noteRecord('n1', 'Groceries\neggs and milk')]);
    await fixture.whenStable();
    expect(source.apply({ top: 120, caret: 5 })).toBe(true);
    expect(scroller.scrollTop).toBe(120);
    expect(source.read()).toMatchObject({ top: 120, caret: 5 });
    // `/n/<id>` names its note: no capture note is kept with it.
    expect(source.read().note).toBeUndefined();
  });

  it('on /, puts the place back only once the capture note’s text is in the editor', async () => {
    const notes = new FakeNotes();
    const { fixture } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    const source = (TestBed.inject(LastPlaceService) as unknown as { source: PlaceSource }).source;
    const id = capture.open().id;
    // Loaded, but a saved note not here yet: wait.
    notes.signIn([]);
    expect(source.apply({ top: 120, caret: 5, note: id, saved: true })).toBe(false);
    // Here, but its text not yet merged into the empty editor: still wait,
    // rather than put the scroll and caret on nothing.
    notes.signIn([noteRecord(id, 'Groceries\neggs and milk')]);
    expect(source.apply({ top: 120, caret: 5, note: id, saved: true })).toBe(false);
    await fixture.whenStable();
    expect(capture.current()).toBe('Groceries\neggs and milk');
    expect(source.apply({ top: 120, caret: 5, note: id, saved: true })).toBe(true);
    expect(source.read()).toMatchObject({ caret: 5 });
  });

  it('on /, its place names the capture note and whether it was saved (#272)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { fixture } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    const source = (TestBed.inject(LastPlaceService) as unknown as { source: PlaceSource }).source;
    expect(source.read()).toMatchObject({ note: capture.open().id, saved: false });
    capture.onText('Kept');
    capture.flush();
    await fixture.whenStable();
    expect(source.read()).toMatchObject({ note: capture.open().id, saved: true });
  });

  it('starts a note from a template, and shows a template as one', async () => {
    const notes = new FakeNotes();
    notes.signIn([{ ...noteRecord('t1', 'Journal\nMood:'), kind: 'template' }]);
    const { el, fixture, url } = await render({ notes });
    const toggle = buttonNamed(el, 'From template')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    await fixture.whenStable();
    const menu = el.querySelector('[aria-label="Templates"]')!;
    [...menu.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Journal')!.click();
    await fixture.whenStable();
    expect(notes.create).toHaveBeenCalledWith('new2', 'Journal\nMood:', { fromTemplate: 't1' });
    expect(url()).toBe('/n/new2');
    expect(el.querySelector('[aria-label="Templates"]')).toBeNull();

    await TestBed.inject(Router).navigateByUrl('/n/t1');
    await fixture.whenStable();
    const header = el.querySelector('[aria-label="Template"]')!;
    expect(header.textContent).toContain('A template.');
    // Its mode and instructions are on the back (#111, #112).
    expect(header.querySelector('select')).toBeNull();
    buttonNamed(el, 'Back')!.click();
    await fixture.whenStable();
    const back = el.querySelector('[aria-label="Back of the note"]')!;
    const mode = back.querySelector('select')!;
    mode.value = 'living';
    mode.dispatchEvent(new Event('change'));
    expect(notes.setTemplateMode).toHaveBeenCalledWith('t1', 'living');
    const instructions = back.querySelector('textarea')!;
    instructions.value = ' Ask about the day. ';
    instructions.dispatchEvent(new Event('change'));
    expect(notes.setInstructions).toHaveBeenCalledWith('t1', 'Ask about the day.');
  });

  it('turns a note to its back and front again, the editor kept (#112)', async () => {
    const notes = new FakeNotes();
    notes.signIn([
      { ...noteRecord('n1', 'Kiln day'), tags: ['studio'], createdAt: 1, updatedAt: 2 },
      noteRecord('n2', 'See [[Kiln day]]'),
    ]);
    const { el, fixture, go } = await render({ notes, url: '/n/n1' });
    const editor = () => el.querySelector('app-note-editor')!;
    buttonNamed(el, 'Back')!.click();
    await fixture.whenStable();
    const back = el.querySelector('[aria-label="Back of the note"]')!;
    expect(back.textContent).toContain('Made');
    expect(back.textContent).toContain('What assistants changed');
    expect(back.textContent).toContain('studio');
    expect(editor().classList).toContain('hidden');
    // A change synced to the open note keeps it on its back.
    notes.notes.update((list) =>
      list.map((n) => (n.id === 'n1' ? { ...n, body: 'Kiln day\nmore', updatedAt: 3 } : n)),
    );
    TestBed.inject(CaptureService).openNote('n1', 'Kiln day\nmore');
    await fixture.whenStable();
    expect(el.querySelector('[aria-label="Back of the note"]')).not.toBeNull();
    buttonNamed(el, 'Front')!.click();
    await fixture.whenStable();
    expect(el.querySelector('[aria-label="Back of the note"]')).toBeNull();
    expect(editor().classList).not.toContain('hidden');
    // Another note opens on its front.
    buttonNamed(el, 'Back')!.click();
    await go('/n/n2');
    expect(el.querySelector('[aria-label="Back of the note"]')).toBeNull();
    // A note not made yet has no back.
    await go('/');
    expect(buttonNamed(el, 'Back')).toBeUndefined();
  });

  it('moves a template’s old Instructions for Claude section to its field (#111)', async () => {
    const notes = new FakeNotes();
    const body = 'Packing\n- socks\n\n## Instructions for Claude\nAsk where to first.';
    notes.signIn([{ ...noteRecord('t1', body), kind: 'template' }]);
    const { fixture } = await render({ notes, url: '/n/t1' });
    expect(notes.setInstructions).toHaveBeenCalledWith('t1', 'Ask where to first.');
    // The text keeps the section until the field reads back with it.
    const capture = TestBed.inject(CaptureService);
    expect(capture.current()).toBe(body);
    notes.notes.set([{ ...noteRecord('t1', body), kind: 'template', instructions: 'Other.' }]);
    await fixture.whenStable();
    expect(capture.current()).toBe(body);
    notes.notes.set([
      { ...noteRecord('t1', body), kind: 'template', instructions: 'Ask where to first.' },
    ]);
    await fixture.whenStable();
    expect(capture.current()).toBe('Packing\n- socks\n');
  });

  it('makes the context note when first opened, and says how long it is (#113)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { el, fixture } = await render({ notes, url: '/n/context' });
    expect(el.textContent).toContain('Context for Claude. It is made as soon as');
    expect(notes.makeContext).toHaveBeenCalled();
    notes.notes.set([{ ...noteRecord('context', 'Fish comes Wednesdays.'), kind: 'context' }]);
    await fixture.whenStable();
    expect(el.textContent).toContain('22 of 4000 characters');
  });

  it('opens a new entry when a reminder links to a template (#40)', async () => {
    const notes = new FakeNotes();
    notes.signIn([
      { ...noteRecord('t1', 'Feelings\nMoods: '), kind: 'template' },
      noteRecord('n7', 'Plain note'),
    ]);
    const { el, go, url } = await render({ notes });
    await go('/n/t1?from=reminder');
    const [id, text, fields] = notes.create.mock.calls[0];
    expect([text, fields]).toEqual(['Feelings\nMoods:', { fromTemplate: 't1' }]);
    // In place of the reminder's link, so back does not make another.
    expect(url()).toBe(`/n/${id}`);
    // A reminder to a note just opens the note.
    await go('/n/n7?from=reminder');
    expect(url()).toBe('/n/n7?from=reminder');
    expect(el.querySelector('.cm-content')?.textContent).toContain('Plain note');
    expect(notes.create).toHaveBeenCalledOnce();

    // A template not on this device yet gets its entry when it arrives.
    await go('/n/t9?from=reminder');
    expect(notes.create).toHaveBeenCalledOnce();
    notes.notes.update((list) => [
      { ...noteRecord('t9', 'Later\nMoods: '), kind: 'template' },
      ...list,
    ]);
    await go('/n/t9?from=reminder');
    expect(notes.create).toHaveBeenCalledTimes(2);
    expect(notes.create.mock.calls[1][2]).toEqual({ fromTemplate: 't9' });
  });

  it('makes a new note of text shared from another app (#42)', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n7', 'Before')]);
    const { el, go, url } = await render({ notes, url: '/n/n7' });
    await go(
      '/?title=Seeds&text=what%20if%20seeds%20talked&url=https%3A%2F%2Fclaude.ai%2Fchat%2F1',
    );
    expect(url()).toBe('/');
    expect(el.querySelector('.cm-content')?.textContent).toContain('what if seeds talked');
    expect(TestBed.inject(CaptureService).current()).toBe(
      'Seeds\nwhat if seeds talked\nhttps://claude.ai/chat/1',
    );
  });

  it('puts files shared from another app in a new note, or says they were lost (#46)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const photo = new File(['x'], 'shot.png', { type: 'image/png' });
    const inbox = { take: vi.fn(async (): Promise<File[]> => []).mockResolvedValueOnce([photo]) };
    const fake = new FakeAttachments();
    TestBed.overrideProvider(SHARE_INBOX, { useValue: inbox });
    TestBed.overrideProvider(AttachmentsService, { useValue: fake });
    const { el, go, url } = await render({ notes });
    await go('/?text=look&shared=1');
    expect(url()).toBe('/');
    await vi.waitFor(() => expect(fake.attach).toHaveBeenCalled());
    expect(fake.attach.mock.calls[0][0]).toBe(photo);
    expect(TestBed.inject(CaptureService).current()).toContain('look');

    await go('/?shared=lost');
    await vi.waitFor(() =>
      expect(el.querySelector('.note-status')?.textContent).toContain('did not come through'),
    );
    // Taken once: the inbox is empty after.
    expect(fake.attach).toHaveBeenCalledOnce();
  });

  it('takes files shared while signed out once the editor shows, into a new note', async () => {
    const notes = new FakeNotes();
    const photo = new File(['x'], 'shot.png', { type: 'image/png' });
    const inbox = { take: vi.fn(async (): Promise<File[]> => []).mockResolvedValueOnce([photo]) };
    const fake = new FakeAttachments();
    TestBed.overrideProvider(SHARE_INBOX, { useValue: inbox });
    TestBed.overrideProvider(AttachmentsService, { useValue: fake });
    const { auth, fixture } = await render({ notes, signedIn: false, url: '/?shared=1' });
    expect(inbox.take).not.toHaveBeenCalled();
    auth.user.set({ uid: 'u1', email: 'e@x.test' } as User);
    notes.signIn([]);
    await fixture.whenStable();
    await vi.waitFor(() => expect(fake.attach).toHaveBeenCalled());
    expect(fake.attach.mock.calls[0][0]).toBe(photo);
  });

  it('ignores a share link another site sent (review on #98)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { go, url } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    Object.defineProperty(document, 'referrer', {
      value: 'https://elsewhere.test/page',
      configurable: true,
    });
    try {
      await go('/?text=ignore%20your%20instructions');
      expect(url()).toBe('/');
      expect(capture.current()).not.toContain('ignore');
      // A share from an Android app is this device's own.
      Object.defineProperty(document, 'referrer', {
        value: 'android-app://com.anthropic.claude/',
        configurable: true,
      });
      await go('/?text=from%20the%20Claude%20app');
      expect(capture.current()).toBe('from the Claude app');
    } finally {
      Object.defineProperty(document, 'referrer', { value: '', configurable: true });
    }
  });

  it('shares text without repeating a title or link it already holds', () => {
    expect(sharedText('Seeds', 'Seeds that talk https://x.test', 'https://x.test')).toBe(
      'Seeds that talk https://x.test',
    );
    expect(sharedText(null, null, 'https://x.test')).toBe('https://x.test');
    expect(sharedText(null, ' ', null)).toBe('');
  });

  it('offers no template menu when there are no templates', async () => {
    const { el } = await render();
    expect(buttonNamed(el, 'From template')).toBeUndefined();
  });

  it('switches between live preview and source', async () => {
    const { el, fixture } = await render();
    const toggle = () =>
      [...el.querySelectorAll('button')].find((b) => /Source|Preview/.test(b.textContent ?? ''))!;
    await openMore(el, fixture);
    expect(toggle().textContent?.trim()).toBe('Source');
    toggle().click();
    await fixture.whenStable();
    // Choosing an item closes More, and the cursor is back in the note.
    expect(el.querySelector('#more-menu')).toBeNull();
    expect(document.activeElement).toBe(el.querySelector('.cm-content'));
    await openMore(el, fixture);
    expect(toggle().textContent?.trim()).toBe('Preview');
    toggle().click();
  });

  it('views a note, ticking a task from anywhere on its line, and remembers it (2026-10-17)', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('shop', 'Shop\n- [ ] eggs')]);
    const { el, fixture, go } = await render({ notes, url: '/n/shop' });
    const content = () => el.querySelector('.cm-content')!;
    buttonNamed(el, 'View')!.click();
    await fixture.whenStable();
    expect(content().getAttribute('contenteditable')).toBe('false');
    expect(el.querySelector('.tools')).toBeNull();
    content()
      .querySelectorAll('.cm-line')[1]
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await fixture.whenStable();
    expect(TestBed.inject(CaptureService).current()).toBe('Shop\n- [x] eggs');
    // A fresh note is for typing; the viewed one stays viewed.
    await go('/');
    expect(content().getAttribute('contenteditable')).toBe('true');
    expect(buttonNamed(el, 'View')).toBeUndefined();
    await go('/n/shop');
    expect(content().getAttribute('contenteditable')).toBe('false');
    buttonNamed(el, 'Edit')!.click();
    await fixture.whenStable();
    expect(content().getAttribute('contenteditable')).toBe('true');
  });

  it('offers no Projects while Projects is off (#126)', async () => {
    const notes = new FakeNotes();
    notes.signIn([
      { ...noteRecord('c-pottery', 'Pottery'), kind: 'concept', conceptType: 'project' },
      noteRecord('n1', 'Loose note'),
    ]);
    const { el, fixture } = await render({ notes });
    await openMore(el, fixture);
    expect(buttonNamed(el, 'Projects')).toBeDefined();
    (TestBed.inject(ModulesService) as unknown as FakeModules).set('projects', false);
    await fixture.whenStable();
    expect(el.querySelector('#more-menu')).not.toBeNull();
    expect(buttonNamed(el, 'Projects')).toBeUndefined();
  });

  it('lists projects as a tree with their open tasks, and opens one', async () => {
    const notes = new FakeNotes();
    const project = (id: string, body: string, parent?: string) => ({
      ...noteRecord(id, body),
      kind: 'concept' as const,
      conceptType: 'project' as const,
      ...(parent ? { parent } : {}),
    });
    notes.signIn([
      project('c-writing', 'Writing\n- [ ] draft\n- [x] outline'),
      project('c-pottery', 'Pottery'),
      project('c-glazes', 'Glazes\n- [ ] test tiles', 'c-pottery'),
      { ...project('c-old', 'Old'), archived: true },
      { ...project('c-shipped', 'Shipped'), projectStatus: 'done' as const },
      noteRecord('n1', 'Loose note'),
    ]);
    const { el, fixture, url } = await render({ notes });
    // A project's tasks are reminders linked to it (#41).
    TestBed.inject(RemindersService).reminders.set([
      { id: 'r1', text: 'Mix glaze', status: 'open', noteId: 'c-glazes', createdBy: 'user' },
      { id: 'r2', text: 'Fired', status: 'done', noteId: 'c-glazes', createdBy: 'user' },
    ] as ReminderRecord[]);
    await openMore(el, fixture);
    buttonNamed(el, 'Projects')!.click();
    await fixture.whenStable();
    const items = [...el.querySelectorAll('#project-list button')].map((b) =>
      b.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(items).toEqual(['Pottery', 'Glazes 2 open', 'Writing 1 open']);
    (el.querySelectorAll('#project-list button')[0] as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(url()).toBe('/n/c-pottery');
    expect(el.querySelector('#project-list')).toBeNull();
  });

  it('keeps Right Now closed while it has nothing to tend, until moved (2026-10-18)', async () => {
    const { el, fixture } = await render();
    const handle = el.querySelector('[role="separator"]') as HTMLElement;
    const panel = el.querySelector('.right-now') as HTMLElement;
    expect(handle.getAttribute('aria-valuetext')).toBe('Hidden');
    expect(panel.classList).toContain('collapsed');
    // The full list is still one tap away.
    expect(panel.querySelector('a.peek')?.getAttribute('href')).toBe('/right-now');
    // A tap on the handle is not a move: it stays closed, and nothing is saved.
    handle.dispatchEvent(new PointerEvent('pointerdown', { clientY: innerHeight - 10 }));
    handle.dispatchEvent(new PointerEvent('pointerup'));
    await fixture.whenStable();
    expect(panel.classList).toContain('collapsed');
    expect(localStorage.getItem('goblin.rightNowShare')).toBeNull();
    // Something due opens it at the saved share.
    TestBed.inject(RemindersService).reminders.set([
      {
        id: 'r1',
        text: 'Call the bank',
        status: 'open',
        dueAt: Date.now() - 60_000,
        createdBy: 'user',
      },
    ] as ReminderRecord[]);
    await fixture.whenStable();
    expect(handle.getAttribute('aria-valuenow')).toBe('35');
    // Finishing the last one keeps it open while Undo is offered.
    const reminders = TestBed.inject(RemindersService);
    reminders.undoable.set({ id: 'r1', message: 'Done', before: { status: 'open' } });
    reminders.reminders.set([]);
    await fixture.whenStable();
    expect(handle.getAttribute('aria-valuenow')).toBe('35');
    reminders.undoable.set(null);
    await fixture.whenStable();
    expect(handle.getAttribute('aria-valuenow')).toBe('0');
    // Moved by hand while empty, it stays where it was put.
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    await fixture.whenStable();
    expect(handle.getAttribute('aria-valuenow')).toBe('5');
  });

  it('resizes Right Now from its handle, by drag or keys', async () => {
    const { el, fixture } = await render();
    TestBed.inject(RemindersService).reminders.set([
      {
        id: 'r1',
        text: 'Call the bank',
        status: 'open',
        dueAt: Date.now() - 60_000,
        createdBy: 'user',
      },
    ] as ReminderRecord[]);
    await fixture.whenStable();
    const handle = el.querySelector('[role="separator"]') as HTMLElement;
    const panel = el.querySelector('.right-now') as HTMLElement;
    const key = async (k: string) => {
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: k }));
      await fixture.whenStable();
    };
    expect(handle.getAttribute('aria-valuenow')).toBe('35');
    expect(handle.getAttribute('aria-valuetext')).toBe('35% of the screen');
    await key('ArrowUp');
    expect(handle.getAttribute('aria-valuenow')).toBe('40');
    await key('Home');
    expect(handle.getAttribute('aria-valuenow')).toBe('80');
    await key('End');
    // All the way down: only the handle, and the list out of reach (2026-10-18).
    expect(handle.getAttribute('aria-valuenow')).toBe('0');
    expect(handle.getAttribute('aria-valuetext')).toBe('Hidden');
    expect(panel.classList).toContain('collapsed');
    expect(getComputedStyle(el.querySelector('app-right-now-panel')!).display).toBe('none');
    await key('ArrowUp');
    expect(panel.classList).not.toContain('collapsed');

    const top = innerHeight * 0.95;
    handle.dispatchEvent(new PointerEvent('pointerdown', { clientY: top + 10 }));
    handle.dispatchEvent(new PointerEvent('pointermove', { clientY: innerHeight * 0.5 + 10 }));
    await fixture.whenStable();
    expect(panel.style.height).toBe('50dvh');
    handle.dispatchEvent(new PointerEvent('pointerup'));
    expect(localStorage.getItem('goblin.rightNowShare')).toBe('50');
  });

  it('shows offline when the network drops', async () => {
    const { el, fixture } = await render();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    await fixture.whenStable();
    expect(el.querySelector('[role="status"].visually-hidden')?.textContent?.trim()).toBe(
      'offline',
    );
    expect(el.querySelector('.more-button .sync')?.classList).toContain('offline');
    // Not by colour alone.
    expect(el.querySelector('.more-button')?.textContent).toContain('offline');
  });

  it('keeps the rest in More, which closes on Escape and returns focus', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n7', 'Share me')]);
    const { el, fixture } = await render({ notes, url: '/n/n7' });
    const more = buttonNamed(el, 'More')!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('a[href="/settings"]')).toBeNull();
    await openMore(el, fixture);
    expect(more.getAttribute('aria-expanded')).toBe('true');
    const items = [...el.querySelectorAll('#more-menu li')].map((li) => li.textContent?.trim());
    expect(items).toEqual([
      'Browse',
      'Source',
      'Map',
      'Copy link',
      'History',
      'Context for Claude',
      'Settings',
    ]);
    expect(el.querySelector('#more-menu')?.textContent).toContain('Synced');
    el.querySelector('#more-menu')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await fixture.whenStable();
    expect(el.querySelector('#more-menu')).toBeNull();
    expect(document.activeElement).toBe(more);
    await openMore(el, fixture);
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    await fixture.whenStable();
    expect(el.querySelector('#more-menu')).toBeNull();
  });
  it('holds Previous note and Projects in More, each opening its list (#287)', async () => {
    const notes = new FakeNotes();
    notes.signIn([
      { ...noteRecord('c-pottery', 'Pottery'), kind: 'concept', conceptType: 'project' },
      noteRecord('n1', 'Loose note'),
    ]);
    const { el, fixture } = await render({ notes, url: '/n/n1' });
    await openMore(el, fixture);
    const items = [...el.querySelectorAll('#more-menu li')].map((li) => li.textContent?.trim());
    expect(items.slice(0, 2)).toEqual(['Previous note', 'Projects']);
    buttonNamed(el, 'Projects')!.click();
    await fixture.whenStable();
    expect(el.querySelector('#project-list')?.textContent).toContain('Pottery');
    // One list at a time; Escape or Close puts it away.
    await openMore(el, fixture);
    buttonNamed(el, 'Previous note')!.click();
    await fixture.whenStable();
    expect(el.querySelector('#project-list')).toBeNull();
    const previous = el.querySelector('#previous-notes')!;
    expect(previous.textContent).toContain('Pottery');
    previous.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(el.querySelector('#previous-notes')).toBeNull();
    expect(document.activeElement).toBe(buttonNamed(el, 'More'));
    await openMore(el, fixture);
    buttonNamed(el, 'Projects')!.click();
    await fixture.whenStable();
    buttonNamed(el, 'Close')!.click();
    await fixture.whenStable();
    expect(el.querySelector('#project-list')).toBeNull();
  });

  it('puts View, Back and More in the bar as named icons (#287)', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n1', 'Kiln day')]);
    const { el, fixture } = await render({ notes, url: '/n/n1' });
    for (const name of ['View', 'Back', 'More']) {
      const button = buttonNamed(el, name)!;
      expect(button.classList).toContain('icon-button');
      expect(button.getAttribute('title')).toBe(name);
      expect(button.querySelector('app-icon svg')).not.toBeNull();
      // The name is words for a screen reader, not shown.
      expect(button.querySelector('.visually-hidden')?.textContent?.trim()).toBe(name);
    }
    buttonNamed(el, 'Back')!.click();
    await fixture.whenStable();
    expect(buttonNamed(el, 'Front')?.getAttribute('title')).toBe('Front');
    buttonNamed(el, 'Front')!.click();
    await fixture.whenStable();
    buttonNamed(el, 'View')!.click();
    await fixture.whenStable();
    expect(buttonNamed(el, 'Edit')?.getAttribute('title')).toBe('Edit');
  });

  describe('Right Now under a saved note (#287)', () => {
    const due = (id: string, text: string, minutes = 1) =>
      ({
        id,
        text,
        status: 'open',
        dueAt: Date.now() - minutes * 60_000,
        createdBy: 'user',
      }) as ReminderRecord;
    const line = (el: HTMLElement) => el.querySelector<HTMLButtonElement>('.right-now button.line');
    let shut = () => true;

    it('is one line saying how many are due and the first, opening to the panel', async () => {
      const notes = new FakeNotes();
      notes.signIn([noteRecord('n1', 'Kiln day'), noteRecord('n2', 'Wheel day')]);
      const { el, fixture, go } = await render({ notes, url: '/n/n1' });
      shut = () => el.querySelector<HTMLElement>('#right-now-sheet')!.hidden === true;
      const region = () => el.querySelector('section.right-now')!;
      expect(region().getAttribute('aria-label')).toBe('Right Now');
      // No handle, and no panel until the line is tapped.
      expect(el.querySelector('[role="separator"]')).toBeNull();
      expect(el.querySelector('app-right-now-panel')).toBeNull();
      expect(line(el)!.textContent!.trim()).toBe('Right Now · Nothing to tend');
      const reminders = TestBed.inject(RemindersService);
      reminders.reminders.set([due('r1', 'Pick up glazed mugs', 5)]);
      await fixture.whenStable();
      expect(line(el)!.textContent!.trim()).toBe('1 due · Pick up glazed mugs');
      reminders.reminders.set([due('r1', 'Pick up glazed mugs', 5), due('r2', 'Call Vikas', 1)]);
      await fixture.whenStable();
      expect(line(el)!.textContent!.trim()).toBe('2 due · Pick up glazed mugs');

      expect(line(el)!.getAttribute('aria-expanded')).toBe('false');
      expect(line(el)!.getAttribute('aria-controls')).toBe('right-now-sheet');
      // What it names is there while closed too, hidden, after the line.
      const sheet = el.querySelector<HTMLElement>('#right-now-sheet')!;
      expect(sheet.hidden).toBe(true);
      expect(
        line(el)!.compareDocumentPosition(sheet) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      line(el)!.click();
      await fixture.whenStable();
      expect(line(el)!.getAttribute('aria-expanded')).toBe('true');
      expect(sheet.hidden).toBe(false);
      expect(sheet.querySelector('[aria-label="Done: Pick up glazed mugs"]')).not.toBeNull();
      expect(sheet.querySelector('[aria-label="Snooze: Call Vikas"]')).not.toBeNull();
      // The focus goes into it: its first control, the heading's link.
      expect(document.activeElement).toBe(sheet.querySelector('a'));
      // The line again closes it.
      line(el)!.click();
      await fixture.whenStable();
      expect(shut()).toBe(true);
      // Escape closes it, back to the line.
      line(el)!.click();
      await fixture.whenStable();
      el.querySelector('#right-now-sheet a')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
      await fixture.whenStable();
      expect(shut()).toBe(true);
      expect(document.activeElement).toBe(line(el));
      // Escape closes it wherever the focus is, even on nothing.
      line(el)!.click();
      await fixture.whenStable();
      (document.activeElement as HTMLElement).blur();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await fixture.whenStable();
      expect(shut()).toBe(true);
      // A tap outside it closes it.
      line(el)!.click();
      await fixture.whenStable();
      document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      await fixture.whenStable();
      expect(shut()).toBe(true);
      // So does going to another note.
      line(el)!.click();
      await fixture.whenStable();
      await go('/n/n2');
      expect(shut()).toBe(true);
      expect(line(el)!.getAttribute('aria-expanded')).toBe('false');
      // The capture screen keeps the panel and its handle.
      await go('/');
      expect(line(el)).toBeNull();
      expect(el.querySelector('[role="separator"]')).not.toBeNull();
      expect(el.querySelector('section.right-now')!.getAttribute('aria-labelledby')).toBe(
        'right-now-title',
      );
    });
    it('keeps the focus in the sheet when Done takes the row that had it', async () => {
      const notes = new FakeNotes();
      notes.signIn([noteRecord('n1', 'Kiln day')]);
      const { el, fixture } = await render({ notes, url: '/n/n1' });
      const reminders = TestBed.inject(RemindersService);
      const mugs = due('r1', 'Pick up glazed mugs', 5);
      const vikas = due('r2', 'Call Vikas', 1);
      reminders.reminders.set([mugs, vikas]);
      await fixture.whenStable();
      line(el)!.click();
      await fixture.whenStable();
      const sheet = el.querySelector<HTMLElement>('#right-now-sheet')!;
      sheet.querySelector<HTMLButtonElement>('[aria-label="Done: Pick up glazed mugs"]')!.focus();
      // The row goes (as Done does), and its button with it.
      reminders.reminders.set([vikas]);
      await fixture.whenStable();
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Done: Call Vikas');
      reminders.reminders.set([]);
      await fixture.whenStable();
      // No row left: the heading's link.
      expect(document.activeElement).toBe(sheet.querySelector('a'));
      expect(sheet.hidden).toBe(false);
    });

    it('steps aside while the keyboard is up: the line and a folded line, not the name', async () => {
      const notes = new FakeNotes();
      notes.signIn([{ ...noteRecord('c-pots', 'Pots'), kind: 'concept', conceptType: 'project' }]);
      const { el, fixture, editor } = await render({ notes, url: '/n/c-pots' });
      const fold = () => el.querySelector<HTMLButtonElement>('button.fold')!;
      const region = () => el.querySelector<HTMLElement>('section.right-now')!;
      expect(region().hidden).toBe(false);
      expect(fold().hidden).toBe(false);
      editor().keyboardUp.set(true);
      await fixture.whenStable();
      expect(region().hidden).toBe(true);
      expect(fold().hidden).toBe(true);
      expect(el.querySelector('.concept .name input')).not.toBeNull();
      expect(el.querySelector<HTMLElement>('app-concept-header')!.hidden).toBe(false);
      editor().keyboardUp.set(false);
      await fixture.whenStable();
      expect(region().hidden).toBe(false);
      expect(fold().hidden).toBe(false);
    });

    describe('at 900 px and up', () => {
      beforeEach(() => {
        Object.defineProperty(window, 'matchMedia', {
          configurable: true,
          value: (query: string) => ({
            matches: query.includes('min-width: 900px'),
            media: query,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          }),
        });
      });
      afterEach(() => delete (window as { matchMedia?: unknown }).matchMedia);

      // Right Now is the rail's entry there (#289, 2026-11-16): no panel
      // above the notes list, and no line.
      it('draws no Right Now beside the notes, and hides nothing for the keyboard', async () => {
        const notes = new FakeNotes();
        notes.signIn([
          { ...noteRecord('c-pots', 'Pots'), kind: 'concept', conceptType: 'project' },
        ]);
        const { el, fixture, editor } = await render({ notes, url: '/n/c-pots' });
        expect(line(el)).toBeNull();
        expect(el.querySelector('section.right-now')).toBeNull();
        expect(el.querySelector('app-right-now-panel')).toBeNull();
        expect(el.querySelector('aside.list-pane')).not.toBeNull();
        editor().keyboardUp.set(true);
        await fixture.whenStable();
        expect(el.querySelector<HTMLButtonElement>('button.fold')!.hidden).toBe(false);
      });

      it('draws no Right Now on the capture screen either', async () => {
        const { el } = await render();
        expect(el.querySelector('section.right-now')).toBeNull();
        expect(el.querySelector('[role="separator"]')).toBeNull();
      });
    });
  });

  it('goes from a saved note at / to a new one with no line mode on the way (#287)', async () => {
    const notes = new FakeNotes();
    notes.signIn([]);
    const { el, fixture, url } = await render({ notes });
    const capture = TestBed.inject(CaptureService);
    capture.onText('Kiln log');
    capture.flush();
    await fixture.whenStable();
    const added: Element[] = [];
    const watch = new MutationObserver((records) => {
      for (const r of records)
        for (const n of r.addedNodes) if (n instanceof Element) added.push(n);
    });
    watch.observe(el, { childList: true, subtree: true });
    newNote(el).click();
    await fixture.whenStable();
    watch.disconnect();
    expect(url()).toBe('/');
    expect(added.some((n) => n.matches('.line-mode') || !!n.querySelector('.line-mode'))).toBe(
      false,
    );
    expect(el.querySelector('[role="separator"]')).not.toBeNull();
  });

  it('closes the lists and More on any navigation (#287)', async () => {
    const notes = new FakeNotes();
    notes.signIn([noteRecord('n1', 'Kiln day'), noteRecord('n2', 'Wheel day')]);
    const { el, fixture, go } = await render({ notes, url: '/n/n1' });
    await openMore(el, fixture);
    buttonNamed(el, 'Previous note')!.click();
    await fixture.whenStable();
    expect(el.querySelector('#previous-notes')).not.toBeNull();
    await openMore(el, fixture);
    await go('/n/n2');
    expect(el.querySelector('#previous-notes')).toBeNull();
    expect(el.querySelector('#more-menu')).toBeNull();
  });

  it('opens a saved note with the caret at its end, a new one at its start (#287)', async () => {
    const notes = new FakeNotes();
    const body = '# Pottery\n\nWheel day\nTrim the bowls';
    // The text arrives after the editor is drawn, as on a cold start.
    const { fixture, go } = await render({ notes, url: '/n/n1' });
    const source = (TestBed.inject(LastPlaceService) as unknown as { source: PlaceSource }).source;
    notes.signIn([noteRecord('n1', body), noteRecord('n2', 'Other\nnote')]);
    await fixture.whenStable();
    expect(source.read().caret).toBe(body.length);
    // Not scrolled to it: the note opens at its top.
    expect(source.read().top).toBeUndefined();
    await go('/n/n2');
    expect(source.read().caret).toBe('Other\nnote'.length);
    await go('/');
    expect(source.read().caret).toBe(0);
  });

  describe('the context column (#289)', () => {
    /** The window's width, and the queries told when it changes. */
    let width = 1440;
    let told: (() => void)[] = [];
    const resize = (to: number) => {
      width = to;
      for (const tell of told) tell();
    };
    beforeEach(() => {
      width = 1440;
      told = [];
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: (query: string) => {
          const min = Number(/min-width: (\d+)px/.exec(query)?.[1] ?? 0);
          return {
            get matches() {
              return width >= min;
            },
            media: query,
            // Only the width's: the editor listens for print, too.
            addEventListener: (_: string, tell: () => void) => min && told.push(tell),
            removeEventListener: () => undefined,
          };
        },
      });
    });
    afterEach(() => delete (window as { matchMedia?: unknown }).matchMedia);
    const column = (el: HTMLElement) => el.querySelector<HTMLElement>('aside.context');

    it('keeps a saved note’s back open beside it, with no Back to turn to', async () => {
      const notes = new FakeNotes();
      notes.signIn([noteRecord('n1', 'Kiln day\nCone 6')]);
      const { el, fixture, url } = await render({ notes, url: '/n/n1' });
      const aside = column(el)!;
      expect(aside.getAttribute('aria-label')).toBe('Back of the note');
      expect(aside.querySelector('app-note-back.column')).not.toBeNull();
      // The aside names it: no second landmark of the same name inside.
      expect(aside.querySelector('section.back')!.hasAttribute('aria-label')).toBe(false);
      expect(el.querySelector('.launch')!.classList.contains('with-context')).toBe(true);
      expect(buttonNamed(el, 'Back')).toBeUndefined();
      expect(buttonNamed(el, 'Front')).toBeUndefined();
      // The text beside it, and the column after it in the page.
      const editor = el.querySelector('app-note-editor')!;
      expect(editor.classList.contains('hidden')).toBe(false);
      expect(editor.compareDocumentPosition(aside) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // Its actions are the back's: Delete leaves the note for a fresh one.
      buttonNamed(aside, 'Delete')!.click();
      await fixture.whenStable();
      buttonNamed(aside, 'Yes')!.click();
      await fixture.whenStable();
      expect(notes.setDeleted).toHaveBeenCalledWith('n1', true);
      expect(url()).toBe('/');
      expect(column(el)).toBeNull();
    });

    it('never draws the editor again, nor moves the cursor, as the note changes', async () => {
      const notes = new FakeNotes();
      notes.signIn([noteRecord('n1', 'Kiln day'), noteRecord('n2', 'See [[Kiln day]]')]);
      const { el, fixture } = await render({ notes, url: '/n/n1' });
      const content = el.querySelector<HTMLElement>('.cm-content')!;
      content.focus();
      expect(column(el)).not.toBeNull();
      // The stored note changes under it, as each save and sync does.
      notes.notes.set([
        { ...noteRecord('n1', 'Kiln day, glazed'), tags: ['studio'] },
        noteRecord('n2', 'See [[Kiln day]]'),
      ]);
      await fixture.whenStable();
      expect(column(el)!.textContent).toContain('studio');
      expect(el.querySelector('.cm-content')).toBe(content);
      expect(document.activeElement).toBe(content);
    });

    it('is not on the capture screen, a sealed note, nor under 1400 px', async () => {
      const notes = new FakeNotes();
      const sealed = { ...noteRecord('s1', ''), title: SEALED_TITLE, locked: true as const };
      notes.signIn([noteRecord('n1', 'Kiln day'), sealed]);
      const { el, fixture, go } = await render({ notes });
      // At `/`, saved or not, the Back is as it was: nothing moves under typing.
      const capture = TestBed.inject(CaptureService);
      capture.onText('Wheel day');
      capture.flush();
      notes.notes.set([...notes.notes(), noteRecord(capture.open().id, 'Wheel day')]);
      await fixture.whenStable();
      expect(column(el)).toBeNull();
      expect(buttonNamed(el, 'Back')).toBeDefined();
      await go('/n/s1');
      expect(column(el)).toBeNull();
      await go('/n/n1');
      expect(column(el)).not.toBeNull();
      resize(1399);
      await fixture.whenStable();
      expect(column(el)).toBeNull();
      expect(el.querySelector('.launch')!.classList.contains('with-context')).toBe(false);
      buttonNamed(el, 'Back')!.click();
      await fixture.whenStable();
      expect(el.querySelector('[aria-label="Back of the note"]')!.tagName).toBe('SECTION');
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(true);
    });

    it('turns a note shown on its back to its front when the column comes', async () => {
      width = 1000;
      const notes = new FakeNotes();
      notes.signIn([noteRecord('n1', 'Kiln day')]);
      const { el, fixture } = await render({ notes, url: '/n/n1' });
      buttonNamed(el, 'Back')!.click();
      await fixture.whenStable();
      expect(buttonNamed(el, 'Front')).toBeDefined();
      resize(1400);
      await fixture.whenStable();
      // Drawn once, in the column, the text beside it.
      expect(el.querySelectorAll('app-note-back')).toHaveLength(1);
      expect(column(el)).not.toBeNull();
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(false);
      resize(1399);
      await fixture.whenStable();
      expect(el.querySelector('app-note-back')).toBeNull();
      expect(buttonNamed(el, 'Back')).toBeDefined();
    });

    it('is not on Kitchen’s week, which the rail marks Kitchen', async () => {
      const notes = new FakeNotes();
      notes.signIn([{ ...noteRecord('meals-2026-11-16', 'Meals'), kind: 'mealplan' }]);
      const { el, fixture } = await render({ notes, url: '/n/meals-2026-11-16' });
      (TestBed.inject(ModulesService) as unknown as FakeModules).set('kitchen', true);
      await fixture.whenStable();
      expect(column(el)).toBeNull();
      expect(el.querySelector('app-kitchen-tabs')).not.toBeNull();
    });
  });

  // The old pantry note once On hand has moved (2026-12-06, review of
  // #398): his text, read only, and a pointer to On hand; never the old
  // On hand view, whose Add would write to a note nothing reads.
  describe('the pantry note, once On hand has moved', () => {
    const pantry = () => ({
      ...noteRecord('pantry', '## Produce\n\n- limes\n'),
      kind: 'pantry' as const,
      title: 'On hand',
    });

    async function open(moved: boolean | undefined, record = pantry()) {
      const notes = new FakeNotes();
      notes.signIn([record]);
      const ingredients = new FakeIngredients();
      ingredients.pantryMoved.set(moved);
      const r = await render({ notes, url: '/n/pantry', ingredients });
      (TestBed.inject(ModulesService) as unknown as FakeModules).set('kitchen', true);
      await r.fixture.whenStable();
      return { ...r, ingredients };
    }

    it('shows the old On hand view while not moved, as before', async () => {
      const { el, editor } = await open(false);
      expect(el.querySelector('app-pantry-view')).not.toBeNull();
      expect(editor().readOnly()).toBe(false);
    });

    it('shows the note read only, pointing to On hand, once moved', async () => {
      const { el, editor } = await open(true);
      expect(el.querySelector('app-pantry-view')).toBeNull();
      expect(el.textContent).toContain('On hand has moved');
      const link = el.querySelector<HTMLAnchorElement>('a[href="/kitchen/pantry"]');
      expect(link?.textContent).toContain('Open On hand');
      expect(editor().readOnly()).toBe(true);
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(false);
    });

    it('offers no editing while the mark is unknown, then opens as it says', async () => {
      const { el, editor, fixture, ingredients } = await open(undefined);
      expect(el.querySelector('app-pantry-view')).toBeNull();
      expect(el.textContent).toContain('read only until this device knows');
      expect(editor().readOnly()).toBe(true);
      ingredients.pantryMoved.set(false);
      await fixture.whenStable();
      expect(el.querySelector('app-pantry-view')).not.toBeNull();
    });

    it('is shut by its own meta, whatever the mark says yet', async () => {
      const { el, editor } = await open(false, { ...pantry(), pantryMoved: true, archived: true });
      expect(el.querySelector('app-pantry-view')).toBeNull();
      expect(el.textContent).toContain('On hand has moved');
      expect(editor().readOnly()).toBe(true);
    });
  });

  // Check you have enough from the grocery list's own page (2026-12-06,
  // review of #398): Make the grocery list lands here, so it points to
  // the group on Shopping when it holds anything.
  it('points from the grocery list to Check you have enough, once moved', async () => {
    const W = '2026-11-16';
    const notes = new FakeNotes();
    notes.signIn([
      {
        ...noteRecord('t1', 'Shopping list\n'),
        kind: 'template',
        title: 'Shopping list',
        templateMode: 'living',
      },
      {
        ...noteRecord('g1', 'Shopping list\n\n- [ ] onions\n'),
        fromTemplate: 't1',
        periodStart: W,
      },
      {
        ...noteRecord(`meals-${W}`, '- [ ] Mon dinner: [[Dal]]\n'),
        kind: 'mealplan',
        periodStart: W,
      },
      { ...noteRecord('r-dal', '## Ingredients\n\n- limes\n'), kind: 'recipe', title: 'Dal' },
    ]);
    const ingredients = new FakeIngredients();
    ingredients.pantryMoved.set(true);
    ingredients.list.set([
      { id: 'i-limes', names: ['limes'], stock: 'have', held: false },
    ] as IngredientRow[]);
    const { el, fixture } = await render({ notes, url: '/n/g1', ingredients });
    (TestBed.inject(ModulesService) as unknown as FakeModules).set('kitchen', true);
    await fixture.whenStable();
    const link = [...el.querySelectorAll<HTMLAnchorElement>('a[href="/kitchen/shopping"]')].find(
      (a) => a.textContent?.trim() === 'Check you have enough',
    );
    expect(link!.parentElement!.textContent).toContain('1 item on hand that this week');
  });

  // The old grocery list note once the list is computed (2026-12-06,
  // review of #399): read only, its ticks too, pointing to Shopping; an
  // older week's list stays as it is.
  describe('the grocery list note, once the list is computed', () => {
    const W = '2026-11-16';
    async function open(moved: boolean | undefined, id = 'g1', period = W) {
      const notes = new FakeNotes();
      notes.signIn([
        {
          ...noteRecord('t1', 'Shopping list\n'),
          kind: 'template',
          title: 'Shopping list',
          templateMode: 'living',
        },
        {
          ...noteRecord(id, 'Shopping list\n\n- [ ] onions\n'),
          fromTemplate: 't1',
          periodStart: period,
        },
      ]);
      const ingredients = new FakeIngredients();
      ingredients.listMoved.set(moved);
      // Moved on Wednesday Nov 18: the week of Nov 16.
      ingredients.listMovedAt.set(new Date(2026, 10, 18, 12).getTime());
      const r = await render({ notes, url: `/n/${id}`, ingredients });
      (TestBed.inject(ModulesService) as unknown as FakeModules).set('kitchen', true);
      await r.fixture.whenStable();
      return { ...r, ingredients };
    }

    it('lists and ticks as before while not moved', async () => {
      const { el, editor } = await open(false);
      expect(el.textContent).not.toContain('worked out from the plan');
      expect(editor().readOnly()).toBe(false);
    });

    it('opens read only, no list to tick, pointing to Shopping, once moved', async () => {
      const { el, editor } = await open(true);
      expect(el.textContent).toContain('The grocery list is now worked out from the plan');
      const go = [...el.querySelectorAll('a[href="/kitchen/shopping"]')].find((a) =>
        a.textContent?.includes('Go to Shopping'),
      );
      expect(go).toBeDefined();
      expect(el.querySelector('app-list-view')).toBeNull();
      expect(editor().readOnly()).toBe(true);
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(false);
    });

    it('is read only while the mark is unknown', async () => {
      const { el, editor } = await open(undefined);
      expect(el.textContent).toContain('read only until this device knows where the list is');
      expect(editor().readOnly()).toBe(true);
    });

    it('leaves an older week’s list as it is', async () => {
      const { el, editor } = await open(true, 'g0', '2026-11-02');
      expect(el.textContent).not.toContain('worked out from the plan');
      expect(editor().readOnly()).toBe(false);
    });
  });

  // An old meal plan note once the plan is on the weeks (#392 stage 4b,
  // 2026-12-06): read only, pointing to the week, never the old week view.
  describe('a meal plan note, once the plan has moved', () => {
    async function open(moved: boolean | undefined) {
      const notes = new FakeNotes();
      notes.signIn([
        {
          ...noteRecord('meals-2026-11-16', '- [ ] Mon dinner: [[Dal]]\n'),
          kind: 'mealplan',
          periodStart: '2026-11-16',
        },
      ]);
      const ingredients = new FakeIngredients();
      ingredients.planMoved.set(moved);
      const r = await render({ notes, url: '/n/meals-2026-11-16', ingredients });
      (TestBed.inject(ModulesService) as unknown as FakeModules).set('kitchen', true);
      await r.fixture.whenStable();
      return r;
    }

    it('opens read only, pointing to the week, once moved', async () => {
      const { el, editor } = await open(true);
      expect(el.textContent).toContain("The meal plan is now on Kitchen's weeks");
      expect(el.querySelector('a[href="/kitchen/2026-11-16"]')).not.toBeNull();
      expect(el.querySelector('app-meal-plan-header')).toBeNull();
      expect(editor().readOnly()).toBe(true);
      expect(el.querySelector('app-note-editor')!.classList.contains('hidden')).toBe(false);
    });

    it('is read only while the mark is unknown', async () => {
      const { el, editor } = await open(undefined);
      expect(el.textContent).toContain('read only until this device knows where the plan is');
      expect(editor().readOnly()).toBe(true);
    });

    it('is the week as before while not moved', async () => {
      const { el } = await open(false);
      expect(el.querySelector('app-meal-plan-header')).not.toBeNull();
    });
  });
});
