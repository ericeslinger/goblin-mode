import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import type { User } from 'firebase/auth';
import { AttachmentsService } from '../attachments/attachments.service';
import { AuthService } from '../auth.service';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import { ONLINE } from '../platform/platform';
import { FakeDb, FakeDbError, provideFakeDb } from '../testing/fake-db';
import { FakeAttachments, FakeAuthService, FakeNotes, noteRecord } from '../testing/fakes';
import { ShareControls, shareLink } from './share-controls';
import type { MediaFact, ShareCopy, ShareMedia } from './share-copy';
import { SharedLinks } from './shared-links';

const SHARE = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';

/**
 * The share's document through a FakeDb that answers nothing on its own
 * (2026-12-01): `push` is the server's answer, a copy or, absent, not
 * there; `watched` the paths listened to.
 */
function sharesDb(db = new FakeDb({ held: true })) {
  return {
    db,
    get watched() {
      return db.listeners().map((l) => l.path);
    },
    push: (copy: Partial<ShareCopy> | undefined) => {
      for (const path of new Set(db.listeners().map((l) => l.path))) db.emit(path, copy);
    },
  };
}

async function render(
  note: NoteRecord,
  { online = true, db = new FakeDb({ held: true }), attachments = new FakeAttachments() } = {},
) {
  const notes = new FakeNotes();
  notes.offline = !online;
  notes.signIn([note]);
  const api = sharesDb(db);
  const auth = new FakeAuthService();
  auth.user.set({ uid: 'u1' } as User);
  TestBed.configureTestingModule({
    imports: [ShareControls],
    providers: [
      { provide: NotesService, useValue: notes },
      { provide: AuthService, useValue: auth },
      { provide: AttachmentsService, useValue: attachments },
      ...provideFakeDb(db),
      { provide: ONLINE, useValue: () => online },
    ],
  });
  const fixture = TestBed.createComponent(ShareControls);
  fixture.componentRef.setInput('note', note);
  await fixture.whenStable();
  const el = fixture.nativeElement as HTMLElement;
  /** The note as the notes now hold it, given to the controls again. */
  const refresh = async () => {
    fixture.componentRef.setInput('note', notes.find(note.id)!);
    await fixture.whenStable();
  };
  const button = (name: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === name);
  return { el, notes, api, fixture, refresh, button, attachments };
}

const glaze = (): NoteRecord => ({ ...noteRecord('n1', 'Glaze\nTwo parts'), title: 'Glaze' });

describe('ShareControls (2026-11-26)', () => {
  it('offers Share a copy, saying what goes and what does not', async () => {
    const { el, notes, button, refresh } = await render(glaze());
    expect(el.textContent).toContain('only people you send it to can find');
    expect(el.textContent).toContain('Not its tags, links, history');
    button('Share a copy')!.click();
    expect(notes.share).toHaveBeenCalledWith('n1', expect.anything());
    await refresh();
    expect(el.textContent).toContain('Anyone with the link can read this copy');
    expect(el.textContent).toContain('It is not listed anywhere.');
    expect(button('Copy link')).toBeTruthy();
    expect(button('Stop sharing')).toBeTruthy();
  });

  it('watches a new copy only once the server has it (2026-11-27)', async () => {
    // The rules refuse a read of a share that is not there yet, and a
    // refused listener is ended for good.
    const { el, notes, api, button, refresh, fixture } = await render(glaze(), { online: false });
    button('Share a copy')!.click();
    await refresh();
    const id = notes.find('n1')!.shareId!;
    expect(api.watched).toEqual([]);
    expect(el.textContent).not.toContain('could not be read');
    expect(el.querySelector('a')?.getAttribute('href')).toContain(id);
    // Nothing to update while it is on its way, even with the note
    // edited since: Update is off, and pressing it does nothing (review
    // of #346: it made the record an update's and the watch began early).
    notes.notes.update((l) => l.map((n) => ({ ...n, body: 'Glaze\nThree parts' })));
    await refresh();
    const update = button('Update the shared copy');
    expect(update?.disabled).toBe(true);
    update?.click();
    await fixture.whenStable();
    expect(notes.updateShare).not.toHaveBeenCalled();
    expect(notes.sharesWaiting()[id].op).toBe('share');
    expect(api.watched).toEqual([]);
    // The server has the share: now it is watched.
    notes.sharesWaiting.set({});
    await fixture.whenStable();
    expect(api.watched).toEqual([`shares/${id}`]);
  });

  it('says why a note cannot be shared, with no button', async () => {
    const { el, notes, button, fixture } = await render(glaze());
    notes.shareRefusal.mockReturnValue(
      'This note is sealed and its key is not on this device yet.',
    );
    fixture.componentRef.setInput('note', { ...glaze() });
    await fixture.whenStable();
    expect(el.textContent).toContain('This note is sealed and its key is not on this device yet.');
    expect(button('Share a copy')).toBeUndefined();
  });

  it('shows the link on this origin, and watches the copy', async () => {
    const { el, api } = await render({ ...glaze(), shareId: SHARE });
    const link = el.querySelector<HTMLAnchorElement>('a[aria-label="The shared link"]')!;
    expect(link.href).toBe(shareLink(location.origin, SHARE));
    expect(link.href).toMatch(new RegExp(`/s/${SHARE}$`));
    expect(link.rel).toBe('noopener noreferrer');
    expect(api.watched).toEqual([`shares/${SHARE}`]);
    expect(api.db.listenDoc).toHaveBeenCalledWith(
      `shares/${SHARE}`,
      { metadata: true },
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('stops watching a copy when the note stops being shared (review of #352)', async () => {
    const { api, notes, refresh } = await render({ ...glaze(), shareId: SHARE });
    expect(api.db.listeners(`shares/${SHARE}`).map((l) => l.stopped)).toEqual([false]);
    notes.notes.update((l) => l.map(({ shareId: _, ...n }) => n));
    await refresh();
    expect(api.db.listeners(`shares/${SHARE}`).map((l) => l.stopped)).toEqual([true]);
  });

  it('offers Update the shared copy only when the note says something the copy does not', async () => {
    const { el, api, notes, button, fixture } = await render({ ...glaze(), shareId: SHARE });
    api.push({ kind: 'note', title: 'Glaze', body: 'Two parts' });
    await fixture.whenStable();
    expect(button('Update the shared copy')!.disabled).toBe(true);
    expect(el.textContent).toContain('Later edits stay here until you update it.');
    // Edited since: the copy still shows it as it was.
    fixture.componentRef.setInput('note', {
      ...glaze(),
      body: 'Glaze\nThree parts',
      shareId: SHARE,
    });
    await fixture.whenStable();
    expect(button('Update the shared copy')!.disabled).toBe(false);
    expect(el.textContent).toContain('the copy shows it as it was');
    button('Update the shared copy')!.click();
    expect(notes.updateShare).toHaveBeenCalledWith('n1', expect.anything());
    await fixture.whenStable();
    expect(el.textContent).toContain('The shared copy now shows the note as it is.');
  });

  it('stops sharing, saying a new share is a new link', async () => {
    const { el, notes, button, refresh } = await render({ ...glaze(), shareId: SHARE });
    button('Stop sharing')!.click();
    expect(notes.stopShare).toHaveBeenCalledWith('n1');
    await refresh();
    expect(el.textContent).toContain('sharing again makes a new link');
    expect(button('Share a copy')).toBeTruthy();
  });

  it('says a share made offline works once the server has it', async () => {
    const { el, button, refresh } = await render(glaze(), { online: false });
    button('Share a copy')!.click();
    await refresh();
    expect(el.textContent).toContain('the link works once this device is back online');
  });

  it('never says an offline stop is done: the copy is still public until the server has it (review of #343)', async () => {
    const { el, notes, button, refresh, fixture } = await render(
      { ...glaze(), shareId: SHARE },
      { online: false },
    );
    button('Stop sharing')!.click();
    await refresh();
    expect(el.textContent).toContain('Still public.');
    expect(el.textContent).toContain('until this device is back online');
    expect(el.textContent).not.toContain('answers nothing');
    expect(button('Share a copy')).toBeUndefined();
    // The server has it: now it is said to be stopped.
    notes.sharesWaiting.set({});
    await fixture.whenStable();
    expect(el.textContent).toContain('Stopped. The link answers nothing now');
    expect(el.textContent).not.toContain('Still public.');
  });

  it('never says an offline update is shown yet', async () => {
    const { el, notes, button, fixture, api } = await render(
      { ...glaze(), body: 'Glaze\nThree parts', shareId: SHARE },
      { online: false },
    );
    api.push({ kind: 'note', title: 'Glaze', body: 'Two parts' });
    await fixture.whenStable();
    button('Update the shared copy')!.click();
    await fixture.whenStable();
    expect(el.textContent).toContain('the link still shows the copy as it was');
    expect(el.textContent).not.toContain('now shows the note as it is');
    notes.sharesWaiting.set({});
    await fixture.whenStable();
    expect(el.textContent).toContain('The shared copy now shows the note as it is.');
  });

  it('says a refused stop failed and the copy is still public, Stop still offered (review of #343)', async () => {
    const { el, notes, button, refresh, fixture } = await render(
      { ...glaze(), shareId: SHARE },
      { online: false },
    );
    button('Stop sharing')!.click();
    await refresh();
    // The server refuses; the cache takes the batch back: shared again.
    notes.refuse(SHARE);
    notes.notes.update((l) => l.map((n) => ({ ...n, shareId: SHARE })));
    await refresh();
    await fixture.whenStable();
    expect(el.textContent).toContain('Stopping did not reach the server: the copy is still public');
    expect(el.textContent).not.toContain('answers nothing');
    expect(el.textContent).not.toContain('Still public.');
    expect(button('Stop sharing')).toBeTruthy();
    // Stopped since from another device: the refusal is no longer true
    // of the note, and is not said (third review of #343).
    notes.notes.update((l) => l.map(({ shareId: _, ...n }) => n));
    await refresh();
    await fixture.whenStable();
    expect(el.textContent).not.toContain('did not reach the server');
    expect(button('Share a copy')).toBeTruthy();
  });

  it('says a refused share made nothing public, and a refused update changed nothing', async () => {
    const shared = await render(glaze(), { online: false });
    shared.button('Share a copy')!.click();
    const id = shared.notes.find('n1')!.shareId!;
    shared.notes.refuse(id);
    shared.notes.notes.update((l) => l.map((n) => ({ ...n, shareId: undefined })));
    await shared.refresh();
    expect(shared.el.textContent).toContain('Sharing did not reach the server: nothing is public.');
    expect(shared.button('Share a copy')).toBeTruthy();
    TestBed.resetTestingModule();
    const updated = await render(
      { ...glaze(), body: 'Glaze\nThree parts', shareId: SHARE },
      { online: false },
    );
    updated.api.push({ kind: 'note', title: 'Glaze', body: 'Two parts' });
    await updated.fixture.whenStable();
    updated.button('Update the shared copy')!.click();
    updated.notes.refuse(SHARE);
    await updated.fixture.whenStable();
    expect(updated.el.textContent).toContain(
      'The update did not reach the server: the link still shows the copy as it was.',
    );
    expect(updated.el.textContent).not.toContain('now shows the note as it is');
  });

  it('says a copy it cannot read could not be read, never that it is gone', async () => {
    const { el, api, fixture, button } = await render({ ...glaze(), shareId: SHARE });
    api.push(undefined);
    await fixture.whenStable();
    expect(el.textContent).toContain('This copy could not be read here.');
    expect(el.textContent).not.toMatch(/not there any more|answers nothing/);
    expect(button('Copy link')).toBeUndefined();
    expect(button('Stop sharing')).toBeTruthy();
  });

  it('takes a copy not in the cache yet as unknown, not gone: only the server says gone', async () => {
    const db = new FakeDb({ cacheFirst: true });
    const { el, fixture, button } = await render({ ...glaze(), shareId: SHARE }, { db });
    await fixture.whenStable();
    expect(db.listeners(`shares/${SHARE}`)).toHaveLength(1);
    expect(el.textContent).not.toContain('could not be read');
    expect(button('Copy link')).toBeTruthy();
    db.serve();
    await fixture.whenStable();
    expect(el.textContent).toContain('This copy could not be read here.');
  });

  it('takes a refused read as gone, and any other error as nothing known', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = await render({ ...glaze(), shareId: SHARE });
    refused.api.db.fail(`shares/${SHARE}`, new FakeDbError('permission-denied'));
    await refused.fixture.whenStable();
    expect(refused.el.textContent).toContain('This copy could not be read here.');
    expect(error).not.toHaveBeenCalled();
    TestBed.resetTestingModule();
    const failed = await render({ ...glaze(), shareId: SHARE });
    failed.api.db.fail(`shares/${SHARE}`, new FakeDbError('unavailable'));
    await failed.fixture.whenStable();
    expect(failed.el.textContent).not.toContain('could not be read');
    expect(failed.button('Copy link')).toBeTruthy();
    expect(error).toHaveBeenCalledWith('share listener', expect.any(FakeDbError));
    error.mockRestore();
  });

  describe('photos (2026-12-02, #374)', () => {
    const KILN = 'users/u1/attachments/a1';
    const photo = (id: string, contentType = 'image/jpeg') => ({
      kind: 'image',
      name: `${id}.jpg`,
      contentType,
    });
    const withPhoto = (more: Partial<NoteRecord> = {}): NoteRecord => ({
      ...glaze(),
      body: 'Glaze\n![kiln](attachment:a1)\nTwo parts',
      ...more,
    });
    const media = (call: unknown[]) => call[1] as ShareMedia;

    it('says before sharing that its photos go public, location removed, and sends them', async () => {
      const { el, notes, api, button, fixture } = await render(withPhoto());
      // Its record not heard yet: not known, so not promised.
      expect(api.watched).toEqual([KILN]);
      expect(el.textContent).not.toContain('its 1 photo');
      expect(el.textContent).toContain('1 photo is not known on this device yet');
      api.db.emit(KILN, photo('a1'));
      await fixture.whenStable();
      expect(el.textContent).toContain('A public copy of the title, the text and its 1 photo');
      expect(el.textContent).toContain('Anyone with the link can see the photo');
      expect(el.textContent).toContain('location data is removed from it');
      expect(el.textContent).not.toContain('not known on this device');
      button('Share a copy')!.click();
      expect(media(notes.share.mock.calls[0]).get('a1')).toBe('photo');
    });

    it('says the link shows its photos once shared, and which still upload from here', async () => {
      const attachments = new FakeAttachments();
      attachments.waiting.set(new Set(['a1']));
      const { el, api, fixture } = await render(withPhoto({ shareId: SHARE }), { attachments });
      api.db.emit(KILN, photo('a1'));
      api.db.emit(`shares/${SHARE}`, {
        kind: 'note',
        title: 'Glaze',
        body: '![kiln](f:1)\nTwo parts',
        files: [{ attachmentId: 'a1', kind: 'image' }],
      });
      await fixture.whenStable();
      expect(el.querySelector('.shared')!.textContent).toContain('Shared with 1 photo.');
      expect(el.textContent).toContain('see its photos, with their location data removed');
      const said = el.querySelector('[role="status"][aria-label="Photos and files"]')!;
      expect(said.textContent).toContain(
        '1 photo is still uploading from this device and appears on the link once it has.',
      );
      // Uploaded: said no more, and nothing waited on it.
      attachments.waiting.set(new Set());
      await fixture.whenStable();
      expect(el.textContent).not.toContain('uploading');
      expect(el.querySelector('[aria-label="Photos and files"]')).toBeNull();
    });

    it('leaves HEIC out, saying so, and never promises it', async () => {
      const { el, notes, api, button, fixture } = await render(withPhoto());
      api.db.emit(KILN, photo('a1', 'image/heic'));
      await fixture.whenStable();
      expect(el.textContent).toContain('1 HEIC photo cannot be shared yet.');
      expect(el.textContent).not.toContain('its 1 photo');
      button('Share a copy')!.click();
      expect(media(notes.share.mock.calls[0]).get('a1')).toBe('heic');
    });

    it('offers Update when the photos change, never on its own', async () => {
      const { el, notes, api, button, fixture } = await render(withPhoto({ shareId: SHARE }));
      api.db.emit(KILN, photo('a1'));
      // The copy has no photo: the one in the note is a change.
      api.db.emit(`shares/${SHARE}`, { kind: 'note', title: 'Glaze', body: 'Two parts' });
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(false);
      expect(el.querySelector('.shared')!.textContent).not.toContain('Shared with');
      // The copy has it: nothing to update.
      api.db.emit(`shares/${SHARE}`, {
        kind: 'note',
        title: 'Glaze',
        body: '![kiln](f:1)\nTwo parts',
        files: [{ attachmentId: 'a1', kind: 'image' }],
      });
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(true);
      // Taken out of the note: offered, and only pressing it sends it.
      fixture.componentRef.setInput('note', {
        ...glaze(),
        body: 'Glaze\nTwo parts',
        shareId: SHARE,
      });
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(false);
      expect(notes.updateShare).not.toHaveBeenCalled();
      button('Update the shared copy')!.click();
      expect(notes.updateShare).toHaveBeenCalledTimes(1);
    });

    it('holds Update while only the cache has the copy, and offers it once the server confirms the same copy (reviews of #383, #384)', async () => {
      const { el, api, notes, button, fixture } = await render(
        withPhoto({ body: 'Glaze\n![kiln](attachment:a1)\n![pot](attachment:a2)', shareId: SHARE }),
      );
      const copy = {
        kind: 'note',
        title: 'Glaze',
        body: '![kiln](f:1)',
        files: [{ attachmentId: 'a1', kind: 'image' }],
      };
      // Only this device's cache has the copy, maybe behind another
      // device's Update; neither record is heard: a2 could be on the
      // link, so Update is held, and the back says why.
      api.db.emit(`shares/${SHARE}`, copy, { fromCache: true });
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(true);
      expect(el.textContent).toContain('Update waits until this device has heard from');
      button('Update the shared copy')!.click();
      expect(notes.updateShare).not.toHaveBeenCalled();
      // The server confirms the same copy: in the SDK a change of
      // `fromCache` alone, heard only by a listener with metadata
      // changes (review of #384). a1 is on it and kept as it is, a2 is
      // not, so leaving a2 out drops nothing. Offered, and a1 goes as
      // it was.
      api.db.emit(`shares/${SHARE}`, copy);
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(false);
      expect(el.textContent).not.toContain('Update waits');
      button('Update the shared copy')!.click();
      const sent = media(notes.updateShare.mock.calls[0]);
      expect([sent.get('a1'), sent.get('a2')]).toEqual(['photo', undefined]);
    });

    it('takes a record the cache holds as not there for gone once the server agrees (review of #384)', async () => {
      const { el, api, fixture } = await render(withPhoto());
      api.db.emit(KILN, undefined, { fromCache: true });
      await fixture.whenStable();
      expect(el.textContent).toContain('1 photo is not known on this device yet');
      // The server says the same: a change of `fromCache` alone.
      api.db.emit(KILN, undefined);
      await fixture.whenStable();
      expect(el.textContent).not.toContain('not known on this device');
      expect(el.textContent).toContain('1 image is not a photo that can be shared');
    });

    it('never holds back a take-down for a photo it has not heard of (review of #383)', async () => {
      // a1 and a2 are on the link; a1 is taken out of the note, and a3,
      // added on another device, is not heard here.
      const { api, notes, button, fixture } = await render(
        withPhoto({ body: 'Glaze\n![pot](attachment:a2)\n![new](attachment:a3)', shareId: SHARE }),
      );
      api.db.emit(`shares/${SHARE}`, {
        kind: 'note',
        title: 'Glaze',
        body: '![kiln](f:1)\n![pot](f:2)',
        files: [
          { attachmentId: 'a1', kind: 'image' },
          { attachmentId: 'a2', kind: 'image' },
        ],
      });
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(false);
      button('Update the shared copy')!.click();
      const sent = media(notes.updateShare.mock.calls[0]);
      // a2 kept though its record is unheard, a3 left out, a1 gone.
      const { shareCopyOf } = await import('./share-copy');
      expect(shareCopyOf(notes.find('n1')!, sent)!.files).toEqual([
        { attachmentId: 'a2', kind: 'image' },
      ]);
    });
  });

  describe('PDFs (2026-12-03, #374, step 5)', () => {
    const LOG = 'users/u1/attachments/d1';
    const pdfRecord = (size = 2048) => ({
      kind: 'pdf',
      name: 'Kiln log.pdf',
      contentType: 'application/pdf',
      size,
    });
    const withPdf = (more: Partial<NoteRecord> = {}): NoteRecord => ({
      ...glaze(),
      body: 'Glaze\nSee [Kiln log](attachment:d1).',
      ...more,
    });
    const media = (call: unknown[]) => call[1] as ShareMedia;

    it('says before sharing that a PDF goes as it is, nothing inside it removed', async () => {
      const { el, notes, api, button, fixture } = await render(withPdf());
      expect(api.watched).toEqual([LOG]);
      expect(el.textContent).toContain('1 file is not known on this device yet');
      api.db.emit(LOG, pdfRecord());
      await fixture.whenStable();
      expect(el.textContent).toContain('A public copy of the title, the text and its 1 file');
      expect(el.textContent).toContain('Anyone with the link can download the file.');
      expect(el.textContent).toContain(
        "A PDF is shared as it is: unlike a photo, nothing inside it is removed, so its author's " +
          'name, any other details saved in it and any hidden layers go with it.',
      );
      expect(el.textContent).not.toContain('location data');
      button('Share a copy')!.click();
      expect(media(notes.share.mock.calls[0]).get('d1')).toBe('pdf');
    });

    it('says a PDF over the cap is not shared, and never promises it', async () => {
      const { el, api, fixture } = await render(withPdf());
      api.db.emit(LOG, pdfRecord(10 * 1024 * 1024 + 1));
      await fixture.whenStable();
      expect(el.textContent).toContain('1 file is over 10 MB and is not shared.');
      expect(el.textContent).not.toContain('its 1 file');
      expect(el.textContent).not.toContain('A PDF is shared as it is');
    });

    it('says the link holds its photos and files once shared', async () => {
      const KILN = 'users/u1/attachments/a1';
      const note = withPdf({
        body: 'Glaze\n![kiln](attachment:a1)\nSee [Kiln log](attachment:d1).',
        shareId: SHARE,
      });
      const { el, api, button, fixture } = await render(note);
      api.db.emit(KILN, { kind: 'image', name: 'a1.jpg', contentType: 'image/jpeg' });
      api.db.emit(LOG, pdfRecord());
      api.db.emit(`shares/${SHARE}`, {
        kind: 'note',
        title: 'Glaze',
        body: '![kiln](f:1)\nSee [Kiln log](f:2).',
        files: [
          { attachmentId: 'a1', kind: 'image' },
          { attachmentId: 'd1', kind: 'pdf', name: 'Kiln log' },
        ],
      });
      await fixture.whenStable();
      expect(el.querySelector('.shared')!.textContent).toContain('Shared with 1 photo and 1 file.');
      expect(el.querySelector('.shared')!.textContent).toContain(
        'see its photos, with their location data removed, and download its file, as it is.',
      );
      expect(button('Update the shared copy')!.disabled).toBe(true);
      // The link's words renamed: the name is part of the copy.
      fixture.componentRef.setInput('note', {
        ...note,
        body: 'Glaze\n![kiln](attachment:a1)\nSee [Firing log](attachment:d1).',
      });
      await fixture.whenStable();
      expect(button('Update the shared copy')!.disabled).toBe(false);
    });

    it('never listens to an address that is no attachment id (review of #383)', async () => {
      const { api, el, fixture } = await render(
        withPdf({ body: 'Glaze\n[odd](attachment:a/b) [up](attachment:..) [ok](attachment:d1)' }),
      );
      expect(api.watched).toEqual([LOG]);
      api.db.emit(LOG, pdfRecord());
      await fixture.whenStable();
      expect(el.textContent).toContain('its 1 file');
      expect(el.textContent).toContain(
        '2 linked files are not PDFs that can be shared, so they show as their names only.',
      );
    });
  });

  it('copies the link, or says it when the clipboard refuses', async () => {
    const write = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: write },
      configurable: true,
    });
    const { el, button, fixture } = await render({ ...glaze(), shareId: SHARE });
    button('Copy link')!.click();
    await fixture.whenStable();
    await Promise.resolve();
    expect(write).toHaveBeenCalledWith(shareLink(location.origin, SHARE));
    await fixture.whenStable();
    expect(el.textContent).toContain('Link copied.');
  });
});

describe('SharedLinks (Settings, 2026-11-26)', () => {
  async function renderList(
    list: NoteRecord[],
    { db = new FakeDb(), attachments = new FakeAttachments() } = {},
  ) {
    const notes = new FakeNotes();
    notes.signIn(list);
    TestBed.configureTestingModule({
      imports: [SharedLinks],
      providers: [
        provideRouter([]),
        { provide: NotesService, useValue: notes },
        { provide: AttachmentsService, useValue: attachments },
        ...provideFakeDb(db),
      ],
    });
    const fixture = TestBed.createComponent(SharedLinks);
    await fixture.whenStable();
    return { el: fixture.nativeElement as HTMLElement, notes, fixture };
  }

  it('lists every shared note with its link and Stop sharing', async () => {
    const { el, notes, fixture } = await renderList([
      { ...glaze(), shareId: SHARE },
      { ...noteRecord('n2', 'Private'), title: 'Private' },
    ]);
    const items = [...el.querySelectorAll('li')];
    expect(items).toHaveLength(1);
    expect(items[0].textContent).toContain('Glaze');
    expect(items[0].textContent).toContain(`/s/${SHARE}`);
    expect(el.textContent).not.toContain('Private');
    el.querySelector<HTMLButtonElement>('button[aria-label="Stop sharing Glaze"]')!.click();
    expect(notes.stopShare).toHaveBeenCalledWith('n1');
    await fixture.whenStable();
    expect(el.textContent).toContain('Stopped sharing Glaze.');
    expect(el.textContent).toContain('Nothing is shared.');
  });

  it('lists a stop the server does not have yet as still public (review of #343)', async () => {
    const { el, notes, fixture } = await renderList([{ ...glaze(), shareId: SHARE }]);
    notes.offline = true;
    el.querySelector<HTMLButtonElement>('button[aria-label="Stop sharing Glaze"]')!.click();
    await fixture.whenStable();
    expect(el.textContent).toContain('Still public');
    expect(el.textContent).toContain(`/s/${SHARE}`);
    expect(el.textContent).not.toContain('Stopped sharing Glaze.');
    expect(el.textContent).not.toContain('Nothing is shared.');
    notes.sharesWaiting.set({});
    await fixture.whenStable();
    expect(el.textContent).toContain('Stopped sharing Glaze.');
    expect(el.textContent).not.toContain('Still public');
  });

  it('says when nothing is shared', async () => {
    const { el } = await renderList([glaze()]);
    expect(el.textContent).toContain('Nothing is shared.');
  });

  it('says how many photos each link shows, and which still upload from here (#374)', async () => {
    const db = new FakeDb();
    const attachments = new FakeAttachments();
    attachments.waiting.set(new Set(['a2']));
    const OTHER = 'ZZCdEfGhIjKlMnOpQrStUvWxYz012-_9';
    db.put(`shares/${SHARE}`, {
      kind: 'note',
      title: 'Glaze',
      body: '![kiln](f:1)',
      files: [
        { attachmentId: 'a1', kind: 'image' },
        { attachmentId: 'a2', kind: 'image' },
      ],
    });
    db.put(`shares/${OTHER}`, { kind: 'note', title: 'Kiln', body: 'Words' });
    const { el } = await renderList(
      [
        { ...glaze(), shareId: SHARE },
        { ...noteRecord('n2', 'Kiln'), shareId: OTHER },
      ],
      { db, attachments },
    );
    const [first, second] = [...el.querySelectorAll('li')];
    expect(first.textContent).toContain('With 2 photos.');
    expect(first.textContent).toContain(
      '1 photo is still uploading from this device and appears on the link once it has.',
    );
    expect(second.textContent).not.toContain('photo');
    expect(el.textContent).toContain('with their location data removed');
    expect(el.textContent).toContain('PDFs it links, as they are, with nothing inside');
  });

  it('says how many files each link holds beside its photos (step 5)', async () => {
    const db = new FakeDb();
    const attachments = new FakeAttachments();
    attachments.waiting.set(new Set(['d1']));
    db.put(`shares/${SHARE}`, {
      kind: 'note',
      title: 'Glaze',
      body: '![kiln](f:1) [log](f:2)',
      files: [
        { attachmentId: 'a1', kind: 'image' },
        { attachmentId: 'd1', kind: 'pdf', name: 'log' },
      ],
    });
    const { el } = await renderList([{ ...glaze(), shareId: SHARE }], { db, attachments });
    const [row] = [...el.querySelectorAll('li')];
    expect(row.textContent).toContain('With 1 photo and 1 file.');
    expect(row.textContent).toContain(
      '1 file is still uploading from this device and appears on the link once it has.',
    );
  });

  it('never reads a share whose first write is still on its way (#374)', async () => {
    const db = new FakeDb();
    const { notes, fixture } = await renderList([], { db });
    notes.offline = true;
    notes.notes.set([glaze()]);
    notes.share('n1');
    await fixture.whenStable();
    expect(db.listeners().filter((l) => !l.stopped)).toEqual([]);
    notes.sharesWaiting.set({});
    await fixture.whenStable();
    const id = notes.find('n1')!.shareId!;
    expect(
      db
        .listeners()
        .filter((l) => !l.stopped)
        .map((l) => l.path),
    ).toEqual([`shares/${id}`]);
  });
});

describe('a copy’s photos (2026-12-02, #374)', () => {
  it('shares each photo the server copies as file n, and counts what it leaves out', async () => {
    const { shareCopyReport } = await import('./share-copy');
    const body = [
      'Glaze',
      '![kiln](attachment:a1)',
      '![raw](attachment:h1)',
      '![pot](attachment:a2)',
      '![kiln again](attachment:a1)',
      '![scan](attachment:p1)',
      '![old](attachment:g1)',
      '![new](attachment:u1)',
      'See [Kiln log.pdf](attachment:d1).',
      '![typed](attachment:a/b) and [typed](attachment:..)',
    ].join('\n');
    const media = new Map<string, MediaFact>([
      ['a1', 'photo'],
      ['a2', 'photo'],
      ['h1', 'heic'],
      ['p1', 'other'],
      ['g1', 'gone'],
      ['d1', 'other'],
    ]);
    const report = shareCopyReport({ ...glaze(), body }, media)!;
    expect(report.copy.files).toEqual([
      { attachmentId: 'a1', kind: 'image' },
      { attachmentId: 'a2', kind: 'image' },
    ]);
    expect(report.copy.body).toBe(
      '![kiln](f:1)\n\n![pot](f:2)\n![kiln again](f:1)\n\n\n\nSee Kiln log.pdf.\n and typed',
    );
    expect(JSON.stringify(report.copy)).not.toContain('attachment:');
    // An address that is no attachment id is left out, never looked up
    // (review of #383): one image not a photo, one link not a file.
    expect(report.leftOut).toEqual({
      heic: 1,
      overCap: 0,
      notPhoto: 3,
      unknown: 1,
      largeFiles: 0,
      notFile: 2,
      unknownFiles: 0,
    });
  });

  it('shares a PDF the body links, named by its words, and counts what it leaves out (step 5)', async () => {
    const { shareCopyReport } = await import('./share-copy');
    const body = [
      'Glaze',
      'See [Kiln *log*](attachment:d1) and [the big one](attachment:d2).',
      '[a photo by link](attachment:a1) [unheard](attachment:d3) ![pdf as image](attachment:d4)',
      '[](attachment:d5)',
    ].join('\n');
    const media = new Map<string, MediaFact>([
      ['d1', 'pdf'],
      ['d2', 'large-pdf'],
      ['a1', 'photo'],
      ['d4', 'pdf'],
      ['d5', 'pdf'],
    ]);
    const report = shareCopyReport({ ...glaze(), body }, media)!;
    expect(report.copy.files).toEqual([
      { attachmentId: 'd1', kind: 'pdf', name: 'Kiln log' },
      { attachmentId: 'd5', kind: 'pdf', name: '' },
    ]);
    expect(report.copy.body).toBe(
      'See [Kiln *log*](f:1) and the big one.\na photo by link unheard \n[](f:2)',
    );
    expect(report.leftOut).toMatchObject({
      largeFiles: 1,
      notFile: 1,
      unknownFiles: 1,
      notPhoto: 1,
    });
  });

  it('cuts a PDF’s name to what a share holds, never inside a character', async () => {
    const { nameOf } = await import('./share-copy');
    expect(nameOf('  Kiln log.pdf \n')).toBe('Kiln log.pdf');
    expect(nameOf('x'.repeat(250))).toHaveLength(200);
    const cakes = nameOf('🍰'.repeat(150));
    expect(cakes).toBe('🍰'.repeat(100));
    expect(nameOf(`a${'🍰'.repeat(150)}`)).toBe(`a${'🍰'.repeat(99)}`);
  });

  it('measures the longest copy with every photo and PDF shared', async () => {
    const { shareRefusal } = await import('./share-copy');
    const { SHARE_BODY_MAX } = await import('@mossgoblin/schema');
    // Right at the bound as words; one character over once the links
    // are the copy's `[words](f:<n>)`.
    const links = Array.from({ length: 5 }, (_, i) => `[d](attachment:d${i})`).join('');
    const words = 'x'.repeat(SHARE_BODY_MAX - 5 * '[d](f:1)'.length + 1);
    expect(shareRefusal({ ...glaze(), body: `Glaze\n${words}${links}` }, false)).toContain(
      'too long to share',
    );
  });

  it('shares photos and PDFs together up to SHARE_FILES_MAX, in body order', async () => {
    const { shareCopyReport } = await import('./share-copy');
    const ids = Array.from({ length: 22 }, (_, i) => `a${i}`);
    const body = [
      'Glaze',
      ...ids.map((id, i) => (i % 2 ? `[${id}](attachment:${id})` : `![${id}](attachment:${id})`)),
    ].join('\n');
    const media = new Map(ids.map((id, i) => [id, i % 2 ? ('pdf' as const) : ('photo' as const)]));
    const report = shareCopyReport({ ...glaze(), body }, media)!;
    expect(report.copy.files!.map((f) => f.attachmentId)).toEqual(ids.slice(0, 20));
    expect(report.copy.files![1]).toEqual({ attachmentId: 'a1', kind: 'pdf', name: 'a1' });
    expect(report.leftOut.overCap).toBe(2);
  });

  it('shares at most SHARE_FILES_MAX photos, the first the body shows', async () => {
    const { shareCopyReport } = await import('./share-copy');
    const ids = Array.from({ length: 23 }, (_, i) => `a${i}`);
    const body = ['Glaze', ...ids.map((id) => `![${id}](attachment:${id})`)].join('\n');
    const media = new Map(ids.map((id) => [id, 'photo' as const]));
    const report = shareCopyReport({ ...glaze(), body }, media)!;
    expect(report.copy.files!.map((f) => f.attachmentId)).toEqual(ids.slice(0, 20));
    expect(report.leftOut.overCap).toBe(3);
  });

  it('leaves out a photo not known here, and then writes no files field', async () => {
    const { shareCopyOf } = await import('./share-copy');
    const copy = shareCopyOf({ ...glaze(), body: 'Glaze\n![kiln](attachment:a1)' }, new Map());
    expect(copy).toEqual({ kind: 'note', title: 'Glaze', body: '' });
    expect(copy).not.toHaveProperty('files');
  });

  it('compares photos too: Update is offered when they change', async () => {
    const { sameCopy } = await import('./share-copy');
    const base = { kind: 'note' as const, title: 'Glaze', body: '![kiln](f:1)' };
    const one = [{ attachmentId: 'a1', kind: 'image' as const }];
    expect(sameCopy({ ...base, files: one }, { ...base, files: one })).toBe(true);
    expect(sameCopy(base, base)).toBe(true);
    expect(sameCopy(base, { ...base, files: [] })).toBe(true);
    expect(sameCopy({ ...base, files: one }, base)).toBe(false);
    expect(sameCopy(base, { ...base, files: one })).toBe(false);
    expect(
      sameCopy(
        { ...base, files: one },
        { ...base, files: [{ attachmentId: 'a2', kind: 'image' }] },
      ),
    ).toBe(false);
  });

  it('reads an attachment record as the copy step will: HEIC by its type, or its name', async () => {
    const { mediaFact } = await import('./share-copy');
    const image = (more: Record<string, unknown>) => ({ kind: 'image', name: 'x', ...more });
    expect(mediaFact(image({ contentType: 'image/jpeg' }))).toBe('photo');
    expect(mediaFact(image({ contentType: 'image/png' }))).toBe('photo');
    expect(mediaFact(image({ contentType: 'image/webp' }))).toBe('photo');
    expect(mediaFact(image({ contentType: 'image/gif' }))).toBe('photo');
    expect(mediaFact(image({ contentType: 'image/heic' }))).toBe('heic');
    expect(mediaFact(image({ contentType: 'image/heif' }))).toBe('heic');
    expect(mediaFact(image({ contentType: 'image/svg+xml' }))).toBe('other');
    expect(mediaFact(image({ name: 'IMG_1.HEIC' }))).toBe('heic');
    expect(mediaFact(image({ name: 'kiln.jpg' }))).toBe('photo');
    expect(mediaFact(image({ name: 'kiln' }))).toBe('other');
    expect(mediaFact({ kind: 'pdf', contentType: 'application/pdf', name: 'a.pdf' })).toBe('pdf');
    expect(mediaFact({ kind: 'link', url: 'https://x.test' })).toBe('other');
    // PDFs (step 5): by kind and type, or a name ending .pdf with no
    // type; over the cap by the record's size.
    const pdf = (more: Record<string, unknown>) => ({ kind: 'pdf', name: 'a.pdf', ...more });
    expect(mediaFact(pdf({ contentType: 'application/pdf', size: 10 * 1024 * 1024 }))).toBe('pdf');
    expect(mediaFact(pdf({ contentType: 'application/pdf', size: 10 * 1024 * 1024 + 1 }))).toBe(
      'large-pdf',
    );
    expect(mediaFact(pdf({}))).toBe('pdf');
    expect(mediaFact(pdf({ name: 'a.txt' }))).toBe('other');
    expect(mediaFact(pdf({ contentType: 'text/html' }))).toBe('other');
    expect(mediaFact({ kind: 'image', contentType: 'application/pdf', name: 'a.pdf' })).toBe(
      'other',
    );
    expect(mediaFact(undefined)).toBe('gone');
  });

  it('says what the link shows and leaves out in plain words', async () => {
    const { mediaLines } = await import('./share-media');
    const on = (photos: string[], files: string[] = []) => ({ photos, files });
    expect(mediaLines(on(['a1']), new Set())).toEqual([]);
    expect(mediaLines(on(['a1', 'a2', 'a3']), new Set(['a2', 'a3', 'zz']))).toEqual([
      '2 photos are still uploading from this device and appear on the link once they have.',
    ]);
    expect(mediaLines(on([], ['d1']), new Set(['d1']))).toEqual([
      '1 file is still uploading from this device and appears on the link once it has.',
    ]);
    expect(mediaLines(on(['a1'], ['d1']), new Set(['a1', 'd1']))).toEqual([
      '1 photo and 1 file are still uploading from this device and appear on the link once they have.',
    ]);
    expect(
      mediaLines(on([]), new Set(), {
        heic: 2,
        overCap: 1,
        notPhoto: 1,
        unknown: 0,
        largeFiles: 1,
        notFile: 1,
        unknownFiles: 2,
      }),
    ).toEqual([
      '2 HEIC photos cannot be shared yet.',
      'A copy holds at most 20 photos and files: 1 more is left out.',
      '1 image is not a photo that can be shared, so it is left out.',
      '1 file is over 10 MB and is not shared.',
      '2 files are not known on this device yet, so they show as their names only.',
      '1 linked file is not a PDF that can be shared, so it shows as its name only.',
    ]);
  });
});

describe('PublicPageRoute: /s/<id> is the Worker’s, never the app’s', () => {
  it('hands the address back to the network past the service worker, once', async () => {
    const { PublicPageRoute, leaveFor } = await import('./public-page-route');
    const left = vi.spyOn(leaveFor, 'run').mockImplementation(() => undefined);
    history.replaceState(null, '', `/s/${SHARE}`);
    TestBed.configureTestingModule({ imports: [PublicPageRoute] });
    let fixture = TestBed.createComponent(PublicPageRoute);
    await fixture.whenStable();
    expect(left).toHaveBeenCalledWith(`/s/${SHARE}?ngsw-bypass=1`);
    expect(fixture.nativeElement.textContent).toContain('Opening the shared copy');
    // Answered by the app again: it says so, and does not go round.
    left.mockClear();
    history.replaceState(null, '', `/s/${SHARE}?ngsw-bypass=1`);
    fixture = TestBed.createComponent(PublicPageRoute);
    await fixture.whenStable();
    expect(left).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('It opens on the app');
    history.replaceState(null, '', '/');
    left.mockRestore();
  });
});

describe('shareCopyOf', () => {
  it('shows the title once: a first line that is the title is left out of the body', async () => {
    const { shareCopyOf, withoutTitleLine } = await import('./share-copy');
    expect(withoutTitleLine('Glaze\nTwo parts', 'Glaze')).toBe('Two parts');
    expect(withoutTitleLine('# Glaze\n\nTwo parts', 'Glaze')).toBe('Two parts');
    expect(withoutTitleLine('Glazes\nTwo parts', 'Glaze')).toBe('Glazes\nTwo parts');
    // A note named by its heading (2026-12-05): the heading, read as its title, goes.
    expect(withoutTitleLine('# *Glaze* tests ##\n\nTwo parts', 'Glaze tests')).toBe('Two parts');
    expect(withoutTitleLine('## Glaze tests\nTwo parts', 'Glaze tests')).toBe('Two parts');
    expect(withoutTitleLine('# Glaze tests\nTwo parts', 'Mine')).toBe('# Glaze tests\nTwo parts');
    // Whatever ends the line (2026-12-05).
    expect(withoutTitleLine('# Glaze tests\r\n\r\nTwo parts', 'Glaze tests')).toBe('Two parts');
    expect(withoutTitleLine('Glaze\rTwo parts', 'Glaze')).toBe('Two parts');
    expect(shareCopyOf({ ...glaze(), body: 'Glaze\n[[Feldspar]] two parts' })).toEqual({
      kind: 'note',
      title: 'Glaze',
      body: 'Feldspar two parts',
    });
    expect(shareCopyOf({ ...glaze(), kind: 'concept' })).toBeUndefined();
    expect(shareCopyOf({ ...glaze(), locked: true })).toBeUndefined();
  });

  it('with no say from the caller shares no photo or file, and names no attachment by its id (#374)', async () => {
    const { shareCopyOf } = await import('./share-copy');
    const body = 'Glaze\n![kiln](attachment:a1)\nSee [Kiln log.pdf](attachment:p1).';
    const copy = shareCopyOf({ ...glaze(), body });
    expect(copy).toEqual({ kind: 'note', title: 'Glaze', body: 'See Kiln log.pdf.' });
    expect(JSON.stringify(copy)).not.toContain('attachment:');
    expect(copy).not.toHaveProperty('files');
  });
});
