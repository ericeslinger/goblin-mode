import { Component, inject } from '@angular/core';
import { type StartOn } from '@mossgoblin/schema';
import { StartOnService } from '../../home/start-on';
import { ModulesService } from '../../modules/modules.service';
import { START_CHOICES } from '../settings-pages';

@Component({
  selector: 'app-settings-start-on',
  template: `
    <p class="muted">
      The screen the app opens on. Home and New note are one tap away from everywhere either way.
    </p>
    <div role="radiogroup" aria-label="Start on" class="start-on">
      @for (c of startChoices; track c.value) {
        <label>
          <input
            type="radio"
            name="start-on"
            [value]="c.value"
            [checked]="startOn.choice() === c.value"
            (change)="startOn.set(c.value)"
          />
          <span>
            {{ c.label }}
            <span class="muted">{{ startNote(c.value) ?? c.about }}</span>
          </span>
        </label>
      }
    </div>
  `,
  styleUrl: '../settings-page.css',
  styles: `
    .start-on label {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      min-height: 44px;
      margin: 0;
    }
    .start-on label > span {
      display: flex;
      flex-direction: column;
    }
    .start-on .muted {
      font-size: 13px;
    }
  `,
})
export class SettingsStartOn {
  protected readonly startOn = inject(StartOnService);
  private readonly modules = inject(ModulesService);
  /** Start on's choices (#219, #272). */
  protected readonly startChoices = START_CHOICES;

  /** A module's choice while it is off: it opens Home instead. */
  protected startNote(choice: StartOn): string | undefined {
    if (choice === 'kitchen' && !this.modules.kitchen())
      return 'Kitchen is off, so this opens Home';
    if (choice === 'reader' && !this.modules.reader()) return 'Reader is off, so this opens Home';
    if (choice === 'podcasts' && !this.modules.podcasts())
      return 'Podcasts is off, so this opens Home';
    return undefined;
  }
}
