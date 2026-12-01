import { Component, computed, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { moodLine } from '@mossgoblin/schema';
import { AuthService } from '../../auth.service';
import { ModulesService } from '../../modules/modules.service';
import { TemplatesService } from '../../templates/templates.service';

@Component({
  selector: 'app-settings-templates',
  imports: [RouterLink],
  template: `
    @if (auth.user()) {
      <p>
        A template is a note to start others from. Its Instructions for Claude, on the back of the
        note, tell Claude how to fill them in.
      </p>
      @if (templates.templates().length) {
        <ul aria-label="Templates" class="templates">
          @for (t of templates.templates(); track t.id) {
            <li>
              <a [routerLink]="['/n', t.id]">{{ t.title || 'Untitled' }}</a>
              <span class="muted">{{
                t.templateMode === 'living' ? 'one note, reused' : 'a new note each time'
              }}</span>
            </li>
          }
        </ul>
      }
      <div class="actions">
        <button type="button" (click)="newTemplate('entry')">New template</button>
        <button type="button" (click)="newTemplate('living')">New living template</button>
        @if (!hasFeelingsJournal()) {
          <!-- Its three habits or reminders depend on whether Habits is
               on: not until that is read (2026-11-22). Tapped sooner, a
               journal made with Habits on got reminders. -->
          <button type="button" [disabled]="!modules.loaded()" (click)="newFeelingsJournal()">
            Add a feelings journal
          </button>
        }
      </div>
    } @else {
      <p>Not signed in.</p>
    }
  `,
  styleUrl: '../settings-page.css',
  styles: `
    .templates {
      list-style: none;
      padding: 0;
    }
    .templates li {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      padding: 2px 0;
    }
  `,
})
export class SettingsTemplates {
  protected readonly auth = inject(AuthService);
  protected readonly templates = inject(TemplatesService);
  protected readonly modules = inject(ModulesService);
  private readonly router = inject(Router);

  /** A template with a Moods line is a journal, whatever it is called (review on #96). */
  protected readonly hasFeelingsJournal = computed(() =>
    this.templates
      .templates()
      .some((t) => t.body.split('\n').some((line) => moodLine(line) !== undefined)),
  );

  /**
   * The feelings journal template (#40), opened to look over, with its
   * three reminders, or with Habits on its three habits (#324 step 7).
   */
  protected newFeelingsJournal(): void {
    void this.router.navigate(['/n', this.templates.createFeelingsJournal()]);
  }

  /** Makes a template and opens it to be written. */
  protected newTemplate(mode: 'living' | 'entry'): void {
    void this.router.navigate(['/n', this.templates.create(mode)]);
  }
}
