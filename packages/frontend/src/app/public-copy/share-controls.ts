import { DOCUMENT } from '@angular/common';
import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { SHARE_PATH, paths } from '@mossgoblin/schema';
import { AttachmentsService } from '../attachments/attachments.service';
import { AuthService } from '../auth.service';
import { DB, type Db, type Stop } from '../data/db';
import { NotesService, type NoteRecord } from '../notes/notes.service';
import {
  type MediaFact,
  type ShareCopy,
  attachmentIdsOf,
  sameCopy,
  shareCopyReport,
} from './share-copy';
import {
  type OnLink,
  mediaCount,
  mediaLines,
  onLinkOf,
  watchMedia,
  withShared,
} from './share-media';

/** A share's document as this device has it: its copy, or `gone` when there is none. */
export type SharedDoc = Partial<ShareCopy> | 'gone';

/**
 * Follows share `shareId`'s document through the persistent cache, read
 * only (NotesService alone writes shares): its fields, or `gone` once
 * the server says it is not there, and whether this reading is the
 * server's (`fromServer`) or only this device's cache, which can be
 * behind a share updated on another device (2026-12-03). The back of
 * the note and Settings both watch a share this way (2026-12-02, #374).
 * Returns how to stop.
 */
export function watchShare(
  db: Db,
  shareId: string,
  next: (doc: SharedDoc, fromServer: boolean) => void,
): Stop {
  return db.listenDoc(
    paths.share(shareId),
    // With metadata changes (review of #384): when the cached copy is
    // the server's, the SDK says so only in a snapshot whose sole
    // change is `fromCache`, raised only with this. Its other extra
    // snapshots (a pending write's) carry the same data.
    { metadata: true },
    (data, { fromCache }) => {
      // Not in the cache yet is not gone: only the server says that.
      if (data === undefined) {
        if (!fromCache) next('gone', true);
        return;
      }
      next(data as Partial<ShareCopy>, !fromCache);
    },
    // The rules let the owner read only a share that is there and
    // theirs: one deleted since is refused, and is gone.
    (err) =>
      (err as { code?: string }).code === 'permission-denied'
        ? next('gone', true)
        : console.error('share listener', err),
  );
}

/** A share's public address on this origin. */
export function shareLink(origin: string, shareId: string): string {
  return `${origin}${SHARE_PATH}${shareId}`;
}

/**
 * A note's public copy, on the back of the note (2026-11-26, Eric;
 * DESIGN.md, Sharing a public copy): Share a copy, or, once shared, the
 * link with Copy link, Update the shared copy (offered once the note
 * says something the copy does not; never on its own) and Stop sharing.
 */
@Component({
  selector: 'app-share-controls',
  template: `
    <h3 id="share-heading">Share a copy</h3>
    @if (note().shareId; as id) {
      <p class="shared" role="status">
        <strong>Shared{{ onLinkSaid() ? ' with ' + onLinkSaid() : '' }}.</strong>
        Anyone with the link can read this copy of the title and text{{ linkAlso() }}. It is not
        listed anywhere.
        @if (waiting()?.op === 'share') {
          It is saved on this device, and the link works once this device is back online.
        }
      </p>
      @if (gone()) {
        <p class="muted">
          This copy could not be read here. Stop sharing makes sure no copy stays public.
        </p>
      } @else {
        <p class="link">
          <a
            [href]="link()"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="The shared link"
            >{{ link() }}</a
          >
        </p>
      }
      <div class="actions">
        @if (!gone()) {
          <button type="button" (click)="copy()">Copy link</button>
          <button type="button" [disabled]="!changed()" (click)="update()">
            Update the shared copy
          </button>
        }
        <button type="button" (click)="stop()">Stop sharing</button>
      </div>
      <p class="hint">
        @if (held()) {
          The note has changed since it was shared. Update waits until this device has heard from
          the server, so nothing on the link is dropped by mistake.
        } @else if (changed()) {
          The note has changed since it was shared; the copy shows it as it was.
        } @else {
          The copy shows the note as it is now. Later edits stay here until you update it.
        }
      </p>
    } @else {
      <p class="hint">
        @if (toShareSaid(); as what) {
          A public copy of the title, the text and its {{ what }}, at a link only people you send it
          to can find.
          @if (toShare().photos; as n) {
            Anyone with the link can see {{ n === 1 ? 'the photo' : 'the photos' }}; location data
            is removed from {{ n === 1 ? 'it' : 'them' }}.
          }
          @if (toShare().files; as n) {
            Anyone with the link can download {{ n === 1 ? 'the file' : 'the files' }}.
            <strong>A PDF is shared as it is:</strong> unlike a photo, nothing inside it is removed,
            so its author's name, any other details saved in it and any hidden layers go with it.
          }
          Not its tags, links, history or anything else on this side.
        } @else {
          A public copy of the title and text, at a link only people you send it to can find. Not
          its tags, links, history or anything else on this side.
        }
      </p>
      @if (stopping()) {
        <p class="stopping" role="status">
          <strong>Still public.</strong> Sharing is stopped on this device, but the copy stays
          public until this device is back online and the stop reaches the server.
        </p>
      } @else if (refusal(); as why) {
        <p class="muted">{{ why }}</p>
      } @else {
        <button type="button" (click)="share()">Share a copy</button>
      }
    }
    @if (!stopping() && mediaSaid().length) {
      <div class="media" role="status" aria-label="Photos and files">
        @for (line of mediaSaid(); track line) {
          <p class="hint">{{ line }}</p>
        }
      </div>
    }
    @if (message()) {
      <p role="status" class="said">{{ message() }}</p>
    }
  `,
  styles: `
    h3 {
      margin: var(--space-3) 0 var(--space-1);
      font-size: 14px;
      font-weight: 600;
      color: var(--quiet);
    }
    p {
      margin: var(--space-1) 0;
    }
    .muted,
    .hint {
      color: var(--quiet);
    }
    .hint {
      font-size: 13px;
    }
    .link a {
      color: var(--accent);
      overflow-wrap: anywhere;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      margin: var(--space-1) 0;
    }
    button {
      font: inherit;
      font-size: 14px;
      min-height: 36px;
      padding: 2px 12px;
      border-radius: var(--radius-pill);
      border: var(--border) solid var(--rule);
      color: var(--ink);
      background: var(--surface);
      cursor: pointer;
    }
    button:disabled {
      color: var(--quiet);
      cursor: default;
    }
  `,
})
export class ShareControls {
  readonly note = input.required<NoteRecord>();
  private readonly notes = inject(NotesService);
  private readonly db = inject(DB);
  private readonly auth = inject(AuthService);
  private readonly attachments = inject(AttachmentsService);
  private readonly origin = inject(DOCUMENT).defaultView?.location.origin ?? '';
  /** The share's document as this device has it, while the note is shared. */
  private readonly sharedDoc = signal<SharedDoc | undefined>(undefined);
  /** Whether `sharedDoc` is the server's reading, not only the cache's. */
  private readonly sharedFromServer = signal(false);
  protected readonly said = signal('');
  /** What was last done here, said by `message` as the server has it or not. */
  private readonly acted = signal<'update' | 'stop' | undefined>(undefined);
  /** This share's write the server does not have yet, if any (2026-11-26, review of #343). */
  protected readonly waiting = computed(() => {
    const id = this.note().shareId;
    const w = id ? this.notes.sharesWaiting()[id] : undefined;
    return w?.failed ? undefined : w;
  });
  /** A stop of this note's share the server does not have yet: the copy is still public. */
  protected readonly stopping = computed(() =>
    Object.values(this.notes.sharesWaiting()).some(
      (w) => w.op === 'stop' && w.noteId === this.note().id && !w.failed,
    ),
  );
  /**
   * The last write for this note the server refused (review of #343):
   * the cache has taken it back, so the note shows as it truly is, and
   * the page says the act did not happen.
   */
  protected readonly refused = computed(() => {
    // Only while it is still true of the note (review of #343): a share
    // or a stop made since from another device or window settles it.
    const shared = this.note().shareId !== undefined;
    const all = Object.values(this.notes.sharesWaiting()).filter(
      (w) => w.failed && w.noteId === this.note().id && (w.op === 'share' ? !shared : shared),
    );
    return all.sort((a, b) => b.at - a.at)[0];
  });
  /** What the last act did, never saying a copy is gone or changed before the server has it. */
  protected readonly message = computed(() => {
    const refused = this.refused();
    if (refused?.op === 'stop') {
      return 'Stopping did not reach the server: the copy is still public. Try Stop sharing again.';
    }
    if (refused?.op === 'share') return 'Sharing did not reach the server: nothing is public.';
    if (refused?.op === 'update') {
      return 'The update did not reach the server: the link still shows the copy as it was.';
    }
    const acted = this.acted();
    if (acted === 'update') {
      return this.waiting()?.op === 'update'
        ? 'The update is saved on this device. Until it reaches the server, the link still shows the copy as it was.'
        : 'The shared copy now shows the note as it is.';
    }
    if (acted === 'stop' && !this.stopping()) {
      return 'Stopped. The link answers nothing now; sharing again makes a new link.';
    }
    return this.said();
  });

  protected readonly link = computed(() => shareLink(this.origin, this.note().shareId ?? ''));
  protected readonly gone = computed(() => this.sharedDoc() === 'gone');
  protected readonly refusal = computed(() => this.notes.shareRefusal(this.note().id));
  /**
   * The attachments the note names, by id, as long as they are the same
   * ones: their records are watched to know which are photos the server
   * copies (2026-12-02, #374).
   */
  private readonly mediaIds = computed(() => attachmentIdsOf(this.note().body), {
    equal: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]),
  });
  /** What this device has heard of those records. */
  private readonly facts = signal<ReadonlyMap<string, MediaFact>>(new Map());
  /** The facts, with the photos the copy already shares taken as photos until heard. */
  private readonly media = computed(() => {
    const shared = this.sharedDoc();
    return withShared(this.facts(), shared && shared !== 'gone' ? shared.files : undefined);
  });
  /** The copy as the note stands, and what it leaves out. */
  private readonly report = computed(() => shareCopyReport(this.note(), this.media()));
  /** The photos and PDFs sharing now would put on the link. */
  private readonly toShareIds = computed(() => onLinkOf(this.report()?.copy.files));
  /** How many of each. */
  protected readonly toShare = computed(() => ({
    photos: this.toShareIds().photos.length,
    files: this.toShareIds().files.length,
  }));
  protected readonly toShareSaid = computed(() => mediaCount(this.toShare()));
  /**
   * The photos and PDFs on the link: the copy's, as the server has it;
   * while the first write is on its way, the note's as it was shared,
   * which is the note now.
   */
  protected readonly onLink = computed((): OnLink => {
    if (!this.note().shareId) return onLinkOf(undefined);
    const shared = this.sharedDoc();
    if (this.unsent()) return this.toShareIds();
    return onLinkOf(shared && shared !== 'gone' ? shared.files : undefined);
  });
  /** "2 photos and 1 file", or empty. */
  protected readonly onLinkSaid = computed(() =>
    mediaCount({ photos: this.onLink().photos.length, files: this.onLink().files.length }),
  );
  /** What else the link gives besides the text, after "title and text". */
  protected readonly linkAlso = computed(() => {
    const { photos, files } = this.onLink();
    const see = 'see its photos, with their location data removed';
    const save =
      files.length === 1 ? 'download its file, as it is' : 'download its files, as they are';
    if (photos.length && files.length) return `, ${see}, and ${save}`;
    if (photos.length) return ` and ${see}`;
    if (files.length) return ` and ${save}`;
    return '';
  });
  /** What is said of the photos and files: uploading, and left out. */
  protected readonly mediaSaid = computed(() => {
    const report = this.report();
    // Before sharing, what sharing would put on the link.
    const ids = this.note().shareId ? this.onLink() : this.toShareIds();
    return mediaLines(ids, this.attachments.waiting(), report?.leftOut);
  });
  /**
   * Whether the note says something its copy does not; unknown reads as
   * changed. A copy the server does not have yet is the note as it was
   * a moment ago, and is not watched: nothing to update (review of
   * #346).
   */
  private readonly differs = computed(() => {
    const report = this.report();
    const shared = this.sharedDoc();
    if (!report || shared === 'gone' || this.unsent()) return false;
    return !sameCopy(report.copy, shared);
  });
  /**
   * An Update that could drop a file for want of its record is held
   * back (2026-12-03, review of #383): one is, while an attachment the
   * note names is not known here (its record not heard) and the copy
   * has not been read from the server, so this device cannot tell
   * whether that attachment is on the link. Once the server's copy is
   * read, a file on it is known by the copy itself (`withShared`), and
   * an unknown one is not on the link: leaving it out drops nothing,
   * so it never holds back an Update, nor the removal of another file.
   */
  protected readonly held = computed(() => {
    const left = this.report()?.leftOut;
    const unknown = !!left && left.unknown + left.unknownFiles > 0;
    return this.differs() && unknown && !this.sharedFromServer();
  });
  /** Whether Update the shared copy is offered. */
  protected readonly changed = computed(() => this.differs() && !this.held());
  /**
   * This share's first write has not reached the server. It is not
   * watched until it has (2026-11-27): the rules refuse a read of a
   * share that is not there, so a listener begun before the write
   * arrived was refused for good, and the page said the copy could not
   * be read (a full run caught it).
   */
  private readonly unsent = computed(() => this.waiting()?.op === 'share');

  constructor() {
    const shareId = computed(() => this.note().shareId);
    effect((onCleanup) => {
      const id = shareId();
      const wait = this.unsent();
      untracked(() => {
        this.sharedDoc.set(undefined);
        this.sharedFromServer.set(false);
      });
      if (!id || wait) return;
      onCleanup(
        watchShare(this.db, id, (doc, fromServer) => {
          this.sharedDoc.set(doc);
          this.sharedFromServer.set(fromServer);
        }),
      );
    });
    // The records of the attachments the note names: which are photos
    // and PDFs the server copies. Read only, and never waited on.
    effect((onCleanup) => {
      const uid = this.auth.user()?.uid;
      const ids = this.mediaIds();
      untracked(() => this.facts.set(new Map()));
      if (!uid || !ids.length) return;
      onCleanup(watchMedia(this.db, uid, ids, (facts) => this.facts.set(facts)));
    });
    // Another note opened here starts with nothing said.
    const noteId = computed(() => this.note().id);
    effect(() => {
      noteId();
      untracked(() => {
        this.said.set('');
        this.acted.set(undefined);
      });
    });
  }

  protected share(): void {
    const id = this.notes.share(this.note().id, this.media());
    this.acted.set(undefined);
    this.said.set(id ? '' : 'Could not share this note.');
  }

  protected update(): void {
    // Never over a share still on its way: that would make its record an
    // update's, and the copy would be watched before it is there.
    if (this.unsent() || !this.changed()) return;
    this.said.set('');
    this.notes.updateShare(this.note().id, this.media());
    this.acted.set('update');
  }

  protected stop(): void {
    this.said.set('');
    this.notes.stopShare(this.note().id);
    this.acted.set('stop');
  }

  protected async copy(): Promise<void> {
    const url = this.link();
    try {
      await navigator.clipboard.writeText(url);
      this.acted.set(undefined);
      this.said.set('Link copied.');
    } catch {
      this.acted.set(undefined);
      this.said.set(`Could not copy; the link is ${url}`);
    }
  }
}
