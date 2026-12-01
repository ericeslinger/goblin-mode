import { Component, inject } from '@angular/core';
import { AuthService } from '../../auth.service';
import { type PushState, PushService } from '../../push/push.service';

@Component({
  selector: 'app-settings-notifications',
  template: `
    @if (auth.user()) {
      <p role="status">{{ pushMessage[push.state()] }}</p>
      @if (push.state() === 'error') {
        <p class="error">{{ push.error() }}</p>
      }
      @switch (push.state()) {
        @case ('off') {
          <button type="button" (click)="push.enable()">Turn on notifications</button>
        }
        @case ('error') {
          <button type="button" (click)="push.enable()">Try again</button>
        }
        @case ('on') {
          <button type="button" (click)="push.disable()">Turn off notifications</button>
        }
      }
    } @else {
      <p>Not signed in.</p>
    }
  `,
})
export class SettingsNotifications {
  protected readonly auth = inject(AuthService);
  protected readonly push = inject(PushService);
  protected readonly pushMessage: Record<PushState, string> = {
    checking: 'Checking…',
    unsupported: 'This browser cannot show notifications.',
    unconfigured: 'Notifications are not set up yet.',
    off: 'Reminders are not sent to this device.',
    blocked:
      'Notifications are blocked for this site. Allow them in the browser’s site settings, then come back.',
    on: 'Reminders are sent to this device.',
    working: 'One moment…',
    error: 'Could not change notifications.',
  };
}
