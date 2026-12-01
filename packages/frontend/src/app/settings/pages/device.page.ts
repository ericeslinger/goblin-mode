import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { SwUpdate } from '@angular/service-worker';
import { buildInfo } from '../../build-info';
import { ModulesService } from '../../modules/modules.service';
import { CAP_CHOICES, DownloadPrefs } from '../../reader/download-prefs';
import { reloadPage } from '../../unknown-route';

@Component({
  selector: 'app-settings-device',
  imports: [RouterLink],
  template: `
    @if (modules.reader() || modules.podcasts()) {
      <!-- An episode's downloads (#180), the Reader's and Podcasts' alike
           (#245), on This device since #290. -->
      <h2 id="downloads">Downloads</h2>
      <div class="kitchen">
        <label>
          Keep up to
          <select
            #cap
            aria-label="Downloaded episodes kept on this device, at most"
            (change)="downloadPrefs.setCap(+cap.value)"
          >
            @for (mb of capChoices; track mb) {
              <option [value]="mb" [selected]="downloadPrefs.capMb() === mb">
                {{ mb >= 1000 ? mb / 1000 + ' GB' : mb + ' MB' }}
              </option>
            }
          </select>
          of episodes on this device
        </label>
        <label>
          <input
            type="checkbox"
            role="switch"
            [checked]="downloadPrefs.wifiOnly()"
            (change)="downloadPrefs.setWifiOnly($any($event.target).checked)"
          />
          Download new episodes on their own only on Wi-Fi
        </label>
        <p class="muted">
          Where the browser says what the connection is; a tap on Download works on any connection.
          These are this device's; a show's newest are kept downloaded from its page in Podcasts.
        </p>
        <p class="muted">
          @if (modules.podcasts()) {
            <a routerLink="/podcasts">Podcasts</a> ·
          }
          <a routerLink="/reader/downloads">Downloads</a>
        </p>
      </div>
    }
    <h2>Version</h2>
    <p class="version">
      <span>{{ build.sha }} &middot; {{ build.time }}</span>
      <button type="button" [disabled]="checking()" (click)="checkForUpdate()">
        {{ checking() ? 'Checking…' : 'Check for updates' }}
      </button>
    </p>
    @if (updateStatus()) {
      <p role="status">{{ updateStatus() }}</p>
    }
  `,
  styleUrl: '../settings-page.css',
  styles: `
    .version {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
    }
  `,
})
export class SettingsDevice {
  protected readonly modules = inject(ModulesService);
  /** Downloaded episodes (#180): the cap and Wi-Fi, this device's. */
  protected readonly downloadPrefs = inject(DownloadPrefs);
  protected readonly capChoices = CAP_CHOICES;
  protected readonly build = buildInfo;
  private readonly updates = inject(SwUpdate, { optional: true });
  protected readonly checking = signal(false);
  protected readonly updateStatus = signal('');

  /**
   * Check for updates (Eric, 2026-11-07): the installed app serves the
   * version it cached until the worker has looked for a newer one, so
   * this asks it to look now and reloads into what it finds, instead of
   * refreshing and hoping.
   */
  protected async checkForUpdate(): Promise<void> {
    if (!this.updates?.isEnabled) {
      this.updateStatus.set('Updates are not managed here (a dev server): reload the page.');
      return;
    }
    this.checking.set(true);
    this.updateStatus.set('Looking for a newer version…');
    try {
      if (await this.updates.checkForUpdate()) {
        this.updateStatus.set('A newer version is ready; reloading into it.');
        await this.updates.activateUpdate();
        reloadPage.run();
        return;
      }
      this.updateStatus.set(`You have the latest version (${this.build.sha}).`);
    } catch (err) {
      console.error('update check', err);
      this.updateStatus.set('Could not check for updates. Are you online?');
    } finally {
      this.checking.set(false);
    }
  }
}
