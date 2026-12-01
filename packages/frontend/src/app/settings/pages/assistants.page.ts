import { Component, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PROVIDERS, PROVIDER_INFO, type Provider, QUEUE_PROMPT } from '@mossgoblin/schema';
import { AuthService } from '../../auth.service';
import { CLAUDE_ACCESS_API } from '../../claude/claude-access';
import { KeysService } from '../../keys/keys.service';
import { TemplatesService } from '../../templates/templates.service';

@Component({
  selector: 'app-settings-assistants',
  imports: [RouterLink],
  template: `
    @if (auth.user()) {
      <p>
        To let Claude read and change your notes, add a custom connector in claude.ai (Settings,
        Connectors) with this URL:
      </p>
      <p>
        <code>{{ mcpUrl }}</code>
      </p>
      <p>
        For Gemini on the web, add a custom connected app there with the same URL, and allow it here
        when it asks.
      </p>
      <p>
        For Gemini CLI, or another app that takes an MCP server, add it to that app's settings; for
        Gemini CLI, in <code>~/.gemini/settings.json</code>:
      </p>
      <pre><code>{{ geminiSettings }}</code></pre>
      <p>then run <code>/mcp auth mossgoblin</code> in it and allow it here.</p>
      <p>
        <a routerLink="/n/context">Context for Claude</a>: what Claude should always know about you
        and the garden, given to it at the start of every conversation.
      </p>
      <h2>Your API keys</h2>
      <p>
        Transcriptions and the assistant's on-demand work run on your own account; transcriptions
        use your Anthropic key. Make a key just for Mossgoblin, with a spending limit, so it can be
        capped and revoked on its own. It is checked with the provider, stored encrypted, and never
        shown again.
      </p>
      @if (keys.keys(); as kept) {
        <ul class="keys" aria-label="API keys">
          @for (p of providers; track p) {
            <li>
              <span class="provider">{{ providerName[p] }}</span>
              @if (kept[p]; as key) {
                <span class="muted">
                  <code>{{ key.masked }}</code>
                  @if (key.broken) {
                    , not accepted any more
                  } @else if (key.updatedAt !== undefined) {
                    , added {{ keyDate(key.updatedAt) }}
                  }
                  @if (!key.broken && key.lastUsedAt !== undefined) {
                    , last used {{ keyDate(key.lastUsedAt) }}
                  }
                </span>
                <button type="button" [disabled]="keyBusy()" (click)="removeKey(p)">Remove</button>
              } @else {
                <form class="key-form" (submit)="saveKey($event, p, keyInput)">
                  <input
                    #keyInput
                    type="password"
                    autocomplete="off"
                    [attr.aria-label]="providerName[p] + ' key'"
                    [placeholder]="'Starts with ' + providerPrefix[p]"
                  />
                  <button type="submit" class="primary" [disabled]="keyBusy()">Save</button>
                </form>
              }
            </li>
          }
        </ul>
      } @else {
        <p class="muted">Loading…</p>
      }
      @if (keyStatus()) {
        <p role="status">{{ keyStatus() }}</p>
      }
      <h2>Ask it to look something up</h2>
      <p>
        End a checklist item with <code>&#64;goblin</code>, like “research good presents for my
        nephews &#64;goblin”, and once you leave the note your assistant looks it up on the web,
        writes what it found under the item, and ticks it. It needs your Anthropic key, and the
        item’s words are the only instruction it takes.
      </p>
      <h2>Send to an assistant</h2>
      <p>
        A note you send (on its back, Send to an assistant) waits until your assistant checks. For
        Claude, make a routine in Claude Code on the web that runs every hour with the Mossgoblin
        connector, and give it this prompt; any assistant that runs on a schedule can use it too.
      </p>
      <pre class="prompt"><code>{{ queuePrompt }}</code></pre>
      @if (keys.keys()?.anthropic) {
        <h2>Garden on arrival</h2>
        <label>
          <input
            type="checkbox"
            role="switch"
            [checked]="keys.onArrival()"
            (change)="keys.setOnArrival($any($event.target).checked)"
          />
          Garden new notes on arrival
        </label>
        <p class="muted">
          Once you leave a new note, it is sent to the garden’s own assistant with no ask and done
          at once on your Anthropic key: filed, linked and tagged, your words kept as they are. Only
          plain notes you wrote; it counts in the day’s runs.
        </p>
        <h2 id="arrival-skip">Never gardened on arrival</h2>
        <p class="muted">
          Templates, recipes, concepts, meal plans, the pantry, the context note and clippings are
          never sent on arrival, nor is a note whose back says Leave this note alone.
        </p>
        @if (templates.templates().length) {
          <ul aria-labelledby="arrival-skip" class="skip-templates">
            @for (t of templates.templates(); track t.id) {
              <li>
                <label>
                  <input
                    type="checkbox"
                    [checked]="keys.arrivalSkip().templates.includes(t.id)"
                    (change)="skipTemplate(t.id, $any($event.target).checked)"
                  />
                  Notes made from {{ t.title || 'Untitled' }}
                </label>
              </li>
            }
          </ul>
        }
        <label class="skip-tags">
          Notes with these tags (comma separated)
          <input
            #skipTags
            type="text"
            placeholder="private, journal"
            [value]="keys.arrivalSkip().tags.join(', ')"
            (change)="skipTagsTo(skipTags.value)"
          />
        </label>
      }
      <h2 id="digest-push">Daily digest</h2>
      <p class="muted">
        What assistants changed starts with yesterday in one line. It can come by push too, once a
        day at the hour you pick, only when something changed; it needs notifications on.
      </p>
      <div class="digest-push">
        <label>
          <input
            type="checkbox"
            role="switch"
            [checked]="keys.digest().push"
            (change)="keys.setDigestPush($any($event.target).checked)"
          />
          A daily digest by push
        </label>
        <label>
          at
          <select
            aria-label="Hour of the daily digest"
            (change)="keys.setDigestHour(+$any($event.target).value)"
          >
            @for (h of hours; track h) {
              <option [value]="h" [selected]="h === keys.digest().hour">
                {{ hourName(h) }}
              </option>
            }
          </select>
        </label>
      </div>
      <p><a routerLink="/activity">What assistants changed</a></p>
      <button type="button" (click)="disconnect()">Disconnect all assistants</button>
      @if (claudeStatus()) {
        <p role="status">{{ claudeStatus() }}</p>
      }
    } @else {
      <p>Not signed in.</p>
    }
  `,
  styleUrl: '../settings-page.css',
  styles: `
    .keys {
      list-style: none;
      margin: 0;
      padding: 0;
      display: grid;
      gap: var(--space-2);
    }
    .keys li {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-2);
      align-items: center;
    }
    .provider {
      min-width: 6em;
      font-weight: 600;
    }
    .key-form {
      display: flex;
      flex: 1;
      gap: var(--space-2);
    }
    .key-form input {
      flex: 1;
      min-width: 8em;
    }
    /* A snippet wraps: unwrapped, the Gemini setting made the whole
       page wider than a phone (#246). */
    pre {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }
    .skip-templates {
      list-style: none;
      padding: 0;
    }
    .digest-push {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--space-2);
    }
    .digest-push label {
      display: flex;
      align-items: center;
      gap: var(--space-1);
      min-height: 44px;
    }
    .skip-tags {
      display: grid;
      gap: var(--space-1);
      max-width: 24em;
    }
  `,
})
export class SettingsAssistants {
  protected readonly auth = inject(AuthService);
  protected readonly templates = inject(TemplatesService);
  /** The gardener's own provider keys (#144). */
  protected readonly keys = inject(KeysService);
  private readonly claude = inject(CLAUDE_ACCESS_API);

  protected readonly mcpUrl = `${location.origin}/mcp`;
  /** The prompt for the routine that works through sent notes (#143). */
  protected readonly queuePrompt = QUEUE_PROMPT;
  /** Gemini CLI's MCP setting for the garden (#142). */
  protected readonly geminiSettings = JSON.stringify(
    { mcpServers: { mossgoblin: { httpUrl: this.mcpUrl } } },
    null,
    2,
  );
  protected readonly claudeStatus = signal('');
  protected readonly providers = PROVIDERS;
  /** The hours the daily digest can come at (#237). */
  protected readonly hours = Array.from({ length: 24 }, (_, h) => h);
  private readonly hourFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric' });
  protected readonly providerName = Object.fromEntries(
    PROVIDERS.map((p) => [p, PROVIDER_INFO[p].name]),
  ) as Record<Provider, string>;
  protected readonly providerPrefix = Object.fromEntries(
    PROVIDERS.map((p) => [p, PROVIDER_INFO[p].prefix]),
  ) as Record<Provider, string>;
  protected readonly keyStatus = signal('');
  protected readonly keyBusy = signal(false);

  /** An hour on this device's clock, as it writes them: "8 AM", or "08". */
  protected hourName(h: number): string {
    return this.hourFormat.format(new Date(2026, 0, 1, h));
  }

  /** Notes made from this template are never gardened on arrival, or are again (#229). */
  protected skipTemplate(id: string, skip: boolean): void {
    const now = this.keys.arrivalSkip();
    const templates = now.templates.filter((t) => t !== id);
    this.keys.setArrivalSkip({ ...now, templates: skip ? [...templates, id] : templates });
  }

  /** Notes with these tags are never gardened on arrival (#229). */
  protected skipTagsTo(value: string): void {
    this.keys.setArrivalSkip({
      ...this.keys.arrivalSkip(),
      tags: value.split(',').map((t) => t.trim()),
    });
  }

  protected keyDate(ms: number): string {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(ms);
  }

  /** Sends a pasted key to be checked and kept; the field is cleared either way. */
  protected async saveKey(
    event: Event,
    provider: Provider,
    input: HTMLInputElement,
  ): Promise<void> {
    event.preventDefault();
    const key = input.value;
    input.value = '';
    if (!key.trim()) return;
    this.keyBusy.set(true);
    this.keyStatus.set('Checking the key…');
    try {
      const { masked } = await this.keys.save(provider, key);
      this.keyStatus.set(`${this.providerName[provider]} key ${masked} saved.`);
    } catch (err) {
      this.keyStatus.set(`Could not save the key: ${(err as Error).message}`);
    } finally {
      this.keyBusy.set(false);
    }
  }

  protected async removeKey(provider: Provider): Promise<void> {
    this.keyBusy.set(true);
    try {
      await this.keys.remove(provider);
      this.keyStatus.set(
        `${this.providerName[provider]} key removed here; revoke it at ${this.providerName[provider]} too.`,
      );
    } catch (err) {
      this.keyStatus.set(`Could not remove the key: ${(err as Error).message}`);
    } finally {
      this.keyBusy.set(false);
    }
  }

  /** Drops every token any assistant holds; each must connect again. */
  protected async disconnect(): Promise<void> {
    const user = this.auth.user();
    if (!user) return;
    try {
      const n = await this.claude.revoke(await user.getIdToken());
      this.claudeStatus.set(n ? 'Every assistant is disconnected.' : 'No assistant was connected.');
    } catch (err) {
      this.claudeStatus.set(`Could not disconnect: ${(err as Error).message}`);
    }
  }
}
