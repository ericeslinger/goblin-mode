import { DOCUMENT } from '@angular/common';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AttachmentsService } from '../attachments/attachments.service';
import { DB } from '../data/db';
import { NotesService } from '../notes/notes.service';
import { type SharedDoc, shareLink, watchShare } from './share-controls';
import { mediaCount, mediaLines, onLinkOf } from './share-media';

/**
 * Settings, Shared links (2026-11-26, Eric): every note shared now, with
 * its link and Stop sharing, so what is public can always be seen. Read
 * from the notes' own `shareId`, never by listing the shares, which no
 * one may do. Since 2026-12-02 (#374) each row also says how many
 * photos its link shows, and since 2026-12-03 (step 5) how many files,
 * read from that share's own document, and how many of them are still
 * uploading from this device.
 */
@Component({
  selector: 'app-shared-links',
  imports: [RouterLink],
  template: `
    <p>
      Each note here has a public copy of its title and text, of its photos when it shows any, with
      their location data removed, and of the PDFs it links, as they are, with nothing inside them
      removed. Anyone with its link can read the copy; it is not listed anywhere, and nothing leads
      from one to another. Stop sharing and the link answers nothing.
    </p>
    @if (notes.shared().length) {
      <ul class="shared" aria-label="Shared notes">
        @for (n of notes.shared(); track n.id) {
          <li>
            <a class="title" [routerLink]="['/n', n.id]">{{ n.title || 'Untitled' }}</a>
            <span class="link">{{ link(n.shareId!) }}</span>
            @if (photosSaid(n.shareId!); as said) {
              <span class="photos">{{ said }}</span>
            }
            @if (refusedStop(n.shareId!)) {
              <span class="refused" role="status"
                >Stopping did not reach the server: this copy is still public.</span
              >
            }
            <button
              type="button"
              [attr.aria-label]="'Stop sharing ' + (n.title || 'Untitled')"
              (click)="stop(n.id, n.title)"
            >
              Stop sharing
            </button>
          </li>
        }
      </ul>
    } @else if (!stopping().length) {
      <p class="muted">Nothing is shared. Share a copy from the back of a note or a recipe.</p>
    }
    @if (stopping().length) {
      <h2 id="still-public">Still public</h2>
      <p>
        Sharing is stopped on this device for these, but each copy stays public until this device is
        back online and the stop reaches the server.
      </p>
      <ul class="shared" aria-labelledby="still-public">
        @for (s of stopping(); track s.id) {
          <li>
            <span class="title">{{ s.title || 'Untitled' }}</span>
            <span class="link">{{ link(s.id) }}</span>
          </li>
        }
      </ul>
    }
    @if (said()) {
      <p role="status">{{ said() }}</p>
    }
  `,
  styles: `
    .shared {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .shared li {
      display: grid;
      gap: 2px;
      padding: var(--space-2) 0;
      border-bottom: var(--border) solid var(--rule);
      justify-items: start;
    }
    .title {
      color: var(--accent);
      font-weight: 600;
    }
    .link {
      color: var(--quiet);
      font-size: 13px;
      overflow-wrap: anywhere;
    }
    .photos {
      font-size: 14px;
    }
    .refused {
      font-size: 14px;
      font-weight: 600;
    }
    .muted {
      color: var(--quiet);
    }
    button {
      font: inherit;
      font-size: 14px;
      min-height: 36px;
      padding: 2px 12px;
      margin-top: var(--space-1);
      border-radius: var(--radius-pill);
      border: var(--border) solid var(--rule);
      color: var(--ink);
      background: var(--surface);
      cursor: pointer;
    }
  `,
})
export class SharedLinks {
  protected readonly notes = inject(NotesService);
  private readonly db = inject(DB);
  private readonly attachments = inject(AttachmentsService);
  private readonly origin = inject(DOCUMENT).defaultView?.location.origin ?? '';
  /**
   * The shares to watch: every shared note's, but one whose first write
   * the server does not have yet, which the rules would refuse to read
   * (as on the back of the note).
   */
  private readonly watched = computed(
    () => {
      const waiting = this.notes.sharesWaiting();
      return this.notes
        .shared()
        .map((n) => n.shareId!)
        .filter((id) => waiting[id]?.op !== 'share');
    },
    { equal: (a, b) => a.length === b.length && a.every((id, i) => id === b[i]) },
  );
  /** Their documents as this device has them. */
  private readonly docs = signal<Record<string, SharedDoc>>({});

  constructor() {
    effect((onCleanup) => {
      const ids = this.watched();
      untracked(() => this.docs.set({}));
      const stops = ids.map((id) =>
        watchShare(this.db, id, (doc) => this.docs.update((all) => ({ ...all, [id]: doc }))),
      );
      onCleanup(() => stops.forEach((stop) => stop()));
    });
  }

  /**
   * What share `shareId`'s link shows of photos and files, from its
   * document: "With 3 photos and 1 file.", and how many are still
   * uploading from this device. Empty when it shows none, or is not
   * read yet.
   */
  protected photosSaid(shareId: string): string {
    const doc = this.docs()[shareId];
    const on = onLinkOf(doc && doc !== 'gone' ? doc.files : undefined);
    const what = mediaCount({ photos: on.photos.length, files: on.files.length });
    if (!what) return '';
    return [`With ${what}.`, ...mediaLines(on, this.attachments.waiting())].join(' ');
  }
  /** The last note stopped here. */
  private readonly stopped = signal<{ noteId: string; title: string } | undefined>(undefined);
  /**
   * Said as stopped only once the server has the stop; until then the
   * copy is listed under Still public.
   */
  protected readonly said = computed(() => {
    const s = this.stopped();
    if (!s) return '';
    const left = Object.values(this.notes.sharesWaiting()).some(
      (w) => w.op === 'stop' && w.noteId === s.noteId,
    );
    return left ? '' : `Stopped sharing ${s.title || 'Untitled'}.`;
  });
  /** Stops this device made that the server does not have yet: those copies are still public. */
  protected readonly stopping = computed(() =>
    Object.entries(this.notes.sharesWaiting())
      .filter(([, w]) => w.op === 'stop' && !w.failed)
      .map(([id, w]) => ({ id, title: w.title })),
  );

  /** Whether this device's stop of `shareId` was refused by the server. */
  protected refusedStop(shareId: string): boolean {
    const w = this.notes.sharesWaiting()[shareId];
    return !!w?.failed && w.op === 'stop';
  }

  protected link(shareId: string): string {
    return shareLink(this.origin, shareId);
  }

  protected stop(id: string, title: string): void {
    this.notes.stopShare(id);
    this.stopped.set({ noteId: id, title });
  }
}
