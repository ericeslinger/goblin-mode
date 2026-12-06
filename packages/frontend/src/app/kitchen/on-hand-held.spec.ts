import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { GroceryService } from './grocery.service';
import { OnHandHeld } from './on-hand-held';

// A refused held act (#392 stage 4a, 2026-12-06, from the review of
// #398): Try again, or Discard after a confirm that says what goes.

function setup() {
  const grocery = {
    onHandStatus: signal('Not saved. 1 change to On hand is held: try again.'),
    onHandRefused: signal<string | undefined>('Not saved.'),
    onHandHeld: signal([
      { id: 'h1', kind: 'bought', items: [{ text: 'limes', section: 'Produce' }] },
    ]),
    retryOnHand: vi.fn(),
    discardOnHand: vi.fn(),
  };
  TestBed.configureTestingModule({
    imports: [OnHandHeld],
    providers: [{ provide: GroceryService, useValue: grocery }],
  });
  const fixture = TestBed.createComponent(OnHandHeld);
  fixture.detectChanges();
  return { fixture, el: fixture.nativeElement as HTMLElement, grocery };
}

const button = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);

describe('OnHandHeld', () => {
  it('offers Try again and Discard; Discard says what goes before it lets it go', () => {
    const { el, fixture, grocery } = setup();
    button(el, 'Try again')!.click();
    expect(grocery.retryOnHand).toHaveBeenCalled();
    button(el, 'Discard')!.click();
    fixture.detectChanges();
    expect(el.textContent).toContain("Done shopping's item will not go on hand.");
    expect(button(el, 'Try again')).toBeUndefined();
    button(el, 'Keep it')!.click();
    fixture.detectChanges();
    expect(grocery.discardOnHand).not.toHaveBeenCalled();
    button(el, 'Discard')!.click();
    fixture.detectChanges();
    button(el, 'Discard it')!.click();
    expect(grocery.discardOnHand).toHaveBeenCalled();
  });
});
