import { Component, inject } from '@angular/core';
import { AuthService } from '../../auth.service';
import { KEY_SERVICE_MISSING } from '../../notes/key-wait-notice';
import { NoteKeyService } from '../../notes/note-key.service';
import { PushService } from '../../push/push.service';

@Component({
  selector: 'app-settings-account',
  template: `
    @if (auth.user(); as user) {
      <p>Signed in as {{ user.email }}</p>
      <button type="button" (click)="signOut()">Sign out</button>
    } @else {
      <p>Not signed in.</p>
    }
    @if (auth.user()) {
      <h2 id="sealing">Sealed notes</h2>
      <p>
        The text of your notes is always sealed (encrypted) before it is stored, so a copy of the
        database or a backup shows only scrambled text. The key is kept apart from the notes, with
        Cloudflare rather than Google, and this device and the server fetch it when they need it.
        Attachments, the links pages came from, and reminder text are not sealed.
      </p>
      @if (noteKeys.unconfigured()) {
        <p class="muted">{{ keyServiceMissing }}</p>
      } @else if (!noteKeys.key()) {
        <p class="muted">
          This device does not have its note key yet. It gets it the next time it is online, and
          until then what you write is kept here and saved sealed afterwards.
        </p>
      }
    }
  `,
  styleUrl: '../settings-page.css',
})
export class SettingsAccount {
  protected readonly auth = inject(AuthService);
  private readonly push = inject(PushService);
  /** This device's note key, for the Sealed notes line (always sealed, 2026-11-15). */
  protected readonly noteKeys = inject(NoteKeyService);
  protected readonly keyServiceMissing = KEY_SERVICE_MISSING;

  protected async signOut(): Promise<void> {
    await this.push.beforeSignOut();
    await this.auth.signOut();
  }
}
