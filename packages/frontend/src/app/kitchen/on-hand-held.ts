import { Component, inject } from '@angular/core';
import { GroceryService } from './grocery.service';

/**
 * Says what became of Done shopping and made dinners that this device
 * held (2026-12-06, review of #398): held until it has opened Eric's
 * data, or refused, with Try again; once applied, what they did. Shown
 * where those acts happen (Shopping, the grocery list's page, the meal
 * plan) and on On hand. Empty with nothing to say.
 */
@Component({
  selector: 'app-on-hand-held',
  template: `
    <p class="muted" role="status">
      {{ grocery.onHandStatus() }}
      @if (grocery.onHandRefused() && grocery.onHandHeld().length) {
        <button type="button" (click)="grocery.retryOnHand()">Try again</button>
      }
    </p>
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
}
