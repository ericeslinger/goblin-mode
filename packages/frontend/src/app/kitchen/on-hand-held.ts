import { Component, computed, inject, signal } from '@angular/core';
import { GroceryService, heldActWords } from './grocery.service';

/**
 * Says what became of Done shopping and made dinners that this device
 * held (2026-12-06, review of #398): held until it has opened Eric's
 * data, or refused, with Try again; once applied, what they did. Shown
 * where those acts happen (Shopping, the grocery list's page, the meal
 * plan) and on On hand. Empty with nothing to say. Since #392 stage 4a
 * (2026-12-06) a refused act can be let go with Discard, after a
 * confirm saying what is let go; the acts behind it then apply.
 */
@Component({
  selector: 'app-on-hand-held',
  template: `
    <p class="muted" role="status">
      {{ grocery.onHandStatus() }}
      @if (grocery.onHandRefused() && grocery.onHandHeld().length && !confirming()) {
        <button type="button" (click)="grocery.retryOnHand()">Try again</button>
        <button type="button" (click)="confirming.set(true)">Discard</button>
      }
    </p>
    @if (confirming() && grocery.onHandHeld().length) {
      <div role="group" aria-label="Discard the held change">
        <p>{{ letGo() }}</p>
        <button type="button" (click)="discard()">Discard it</button>
        <button type="button" (click)="confirming.set(false)">Keep it</button>
      </div>
    }
  `,
  styles: `
    p {
      margin: 0;
    }
    button {
      min-height: 44px;
    }
  `,
})
export class OnHandHeld {
  protected readonly grocery = inject(GroceryService);
  protected readonly confirming = signal(false);
  /** What Discard lets go: the first held act, the one refused. */
  protected readonly letGo = computed(() => {
    const first = this.grocery.onHandHeld()[0];
    return first ? heldActWords(first) : '';
  });

  protected discard(): void {
    this.confirming.set(false);
    this.grocery.discardOnHand();
  }
}
