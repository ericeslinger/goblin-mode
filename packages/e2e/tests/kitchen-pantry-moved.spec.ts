import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { connectClaude } from '../src/claude';
import { expect, letItSave, openSettings, signInAs, test } from '../src/fixtures';
import { OWNER } from '../src/personas';

// On hand moved to Kitchen's ingredients (#392 stage 3, 2026-12-06): a
// gardener's pantry note is moved with Kitchen's recipes; On hand then
// shows the ingredients' stock by section, and an item marked Out goes
// under Out; a planned recipe's item that is had is under Check you
// have enough on the Shopping tab and not on the list; an item always
// on hand is in neither; and Done shopping makes a bought item had.
// Since the review of #398 (2026-12-06): the old pantry note opens read
// only pointing to On hand, and Write On hand out as a note makes a note
// of what is on hand.
// Since #392 stage 4a (2026-12-06) the same move makes the grocery list
// worked out from the plan: the list note keeps its text and points to
// Shopping, an item of his own on it carries over, and Shopping is the
// computed list; Put on the list, a tick, Done shopping and Undo are
// acts on the week's list, read back through get_shopping_list.
// Since the review of #399 (2026-12-06): a ★ staple on the list note
// goes on every week's list; the moved list note opens read only and
// add_lines on it is refused, naming update_shopping_list. Eric's core
// ask, by section and by the dozen, is kitchen-shopping.spec.ts.

async function noSeriousViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

type Pantry = { moved?: boolean; items: { item: string; stock?: string }[]; out?: string[] };
type Row = { words: string; state: string; wanted?: boolean; kind: string };
type Week = { periodStart: string; sections: { name: string; rows: Row[] }[]; enough: Row[] };
const rowsOf = (w: Week) => w.sections.flatMap((s) => s.rows);

/** Today as the page's calendar has it (the journey shops for this week). */
function today(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

test('On hand and the grocery list move, and Kitchen reads them there', async ({ page }) => {
  test.setTimeout(150_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();

  // Before the move: the pantry note, as today.
  await call('update_pantry', {
    add: [
      { item: 'rice', amount: 'half a bag', section: 'Dry goods' },
      { item: 'salt', always: true, section: 'Dry goods' },
      { item: 'buttermilk', section: 'Dairy' },
    ],
  });
  await call('create_recipe', {
    name: 'Waffles',
    ingredients: ['500 ml buttermilk', '1 tsp salt', '2 cups flour'],
    method: ['Cook.'],
  });

  // This week's grocery list note, with an item of his own on it.
  await page.goto(`/kitchen/${today()}`);
  await expect(page).toHaveURL(/\/n\/meals-\d{4}-\d{2}-\d{2}$/, { timeout: 15_000 });
  const start = page.url().split('meals-').pop()!;
  await page
    .getByRole('region', { name: 'Meal plan' })
    .getByRole('button', { name: 'Make the grocery list' })
    .click();
  await expect(page).toHaveURL(new RegExp(`/n/shopping-${start}$`));
  await letItSave(page);
  const listId = `shopping-${start}`;
  await expect
    .poll(async () => (await call('get_note', { id: listId }).catch(() => null)) !== null, {
      timeout: 15_000,
    })
    .toBe(true);
  await call('add_lines', { id: listId, heading: 'Party', lines: ['- [ ] birthday candles'] });
  // A staple, starred: it stays on the list from week to week.
  await call('add_lines', { id: listId, heading: 'Staples', lines: ['- [ ] milk ★'] });

  // The move: counted, then confirmed, the pantry with the recipes.
  await openSettings(page, 'Modules');
  await page.getByRole('button', { name: 'Move Kitchen to its new data' }).click();
  await expect(said(page, 'On hand: 3 items to move')).toBeVisible({ timeout: 30_000 });
  await expect(said(page, '1 item of yours would carry over')).toBeVisible();
  await expect(said(page, "1 staple (★) would go on every week's list")).toBeVisible();
  await page.getByRole('button', { name: 'Move it' }).click();
  await expect(said(page, 'Moved On hand: 3 items')).toBeVisible({ timeout: 60_000 });
  await expect(said(page, 'Kept 0 items bought and 1 item of yours.')).toBeVisible();
  await expect(said(page, "1 staple (★) went on every week's list")).toBeVisible();
  await expect
    .poll(async () => ((await call('get_pantry', {})) as Pantry).moved, { timeout: 15_000 })
    .toBe(true);

  // The old note opens as his text, read only, pointing to On hand,
  // never the old On hand view.
  await page.goto('/n/pantry');
  await expect(said(page, 'On hand has moved')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('textbox', { name: 'New note' })).toContainText('rice: half a bag');
  await expect(page.getByRole('textbox', { name: 'New note' })).toHaveAttribute(
    'contenteditable',
    'false',
  );
  // Not the old On hand view, whose Add wrote to the note.
  await expect(page.getByRole('region', { name: 'On hand' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Open On hand' }).click();

  // On hand is the ingredients' stock, by section.
  const onHand = page.getByRole('region', { name: 'On hand' });
  await expect(onHand.getByRole('list', { name: 'Dairy' })).toContainText('buttermilk', {
    timeout: 15_000,
  });
  const dry = onHand.getByRole('list', { name: 'Dry goods' });
  await expect(dry).toContainText('rice: half a bag');
  await expect(dry).toContainText('salt: always');
  await expect(page).toHaveURL(/\/kitchen\/pantry$/);
  await expect(onHand.getByRole('combobox', { name: 'Section' })).toBeVisible();
  await noSeriousViolations(page);

  // Rice is used up: marked Out, it goes under Out.
  await dry.getByRole('button', { name: /^rice/ }).click();
  await onHand.getByRole('button', { name: 'Mark rice out' }).click();
  await expect(onHand.getByRole('list', { name: 'Out' })).toContainText('rice');
  await expect(onHand.getByRole('list', { name: 'Dry goods' })).not.toContainText('rice');
  await letItSave(page);
  await expect
    .poll(async () => ((await call('get_pantry', {})) as Pantry).out, { timeout: 15_000 })
    .toEqual(['rice']);

  // The list note keeps its text and points to Shopping, read only:
  // nothing written there now would reach the list.
  await page.goto(`/n/${listId}`);
  await expect(said(page, 'The grocery list is now worked out from the plan')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole('link', { name: 'Go to Shopping' })).toBeVisible();
  const oldList = page.getByRole('textbox', { name: 'New note' });
  await expect(oldList).toContainText('birthday candles');
  await expect(oldList).toHaveAttribute('contenteditable', 'false');
  // And Claude is told so, never written there silently.
  await expect(
    call('add_lines', { id: listId, heading: 'Party', lines: ['- [ ] balloons'] }),
  ).rejects.toThrow(/update_shopping_list/);
  await expect(call('check_item', { id: listId, item: 'birthday candles' })).rejects.toThrow(
    /update_shopping_list/,
  );

  // The waffles planned: plan_meal says the list is computed.
  const planned = (await call('plan_meal', { date: today(), slot: '[[Waffles]]' })) as {
    grocery: { computed?: boolean; periodStart?: string };
  };
  expect(planned.grocery).toMatchObject({ computed: true, periodStart: start });

  // The plan's Grocery list goes to Shopping.
  await page.goto(`/kitchen/${today()}`);
  await page
    .getByRole('region', { name: 'Meal plan' })
    .getByRole('link', { name: 'Grocery list' })
    .click();
  await expect(page).toHaveURL(/\/kitchen\/shopping$/);

  // Shopping, computed: the flour, filed under no section yet, is under
  // To sort; the buttermilk, had, is not on the list but under Check you
  // have enough; the salt, always there, is in neither; his candles are
  // under Party.
  const list = page.getByRole('region', { name: 'List' });
  await expect(list.getByRole('checkbox', { name: '2 cups flour' })).toBeVisible({
    timeout: 15_000,
  });
  await expect(list.getByRole('list', { name: 'To sort' })).toContainText('2 cups flour');
  await expect(list.getByRole('list', { name: 'Party' })).toContainText('birthday candles');
  // The milk, a staple, is on the list as every week's, its star gone.
  await expect(list.getByRole('list', { name: 'To sort' })).toContainText('milk');
  await expect(list).not.toContainText('★');
  await expect(list.getByRole('button', { name: 'Every week: milk' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(list).not.toContainText('buttermilk');
  await expect(list).not.toContainText('salt');
  const enough = page.getByRole('region', { name: 'Check you have enough' });
  await expect(enough).toContainText('buttermilk');
  await expect(enough).toContainText('500 ml buttermilk (Waffles');
  await expect(enough).not.toContainText('salt');
  await noSeriousViolations(page);

  // Put on the list: the buttermilk goes on the list, unticked, and
  // leaves the group.
  await enough.getByRole('button', { name: 'Put buttermilk on the list' }).click();
  await expect(list.getByRole('checkbox', { name: /^buttermilk/ })).not.toBeChecked();
  await expect(page.getByRole('region', { name: 'Check you have enough' })).toHaveCount(0);
  await letItSave(page);
  await expect
    .poll(
      async () =>
        rowsOf((await call('get_shopping_list', {})) as Week).find((r) => r.words === 'buttermilk')
          ?.wanted,
      { timeout: 15_000 },
    )
    .toBe(true);

  // A tick sinks the flour to Got it; Done shopping makes it had and
  // clears the list's ticks; Undo puts the tick back.
  await list.getByRole('checkbox', { name: '2 cups flour' }).check();
  await expect(list.getByRole('list', { name: 'Got it' })).toContainText('2 cups flour');
  await list.getByRole('button', { name: 'Done shopping' }).click();
  await expect(list.getByRole('list', { name: 'Got it' })).toHaveCount(0);
  await letItSave(page);
  await expect
    .poll(
      async () =>
        ((await call('get_pantry', {})) as Pantry).items.find((i) => i.item === 'flour')?.stock,
      { timeout: 15_000 },
    )
    .toBe('have');
  await list.getByRole('button', { name: 'Undo' }).click();
  await expect(list.getByRole('list', { name: 'Got it' })).toContainText('2 cups flour');
  await letItSave(page);
  await expect
    .poll(
      async () =>
        rowsOf((await call('get_shopping_list', {})) as Week).find(
          (r) => r.words === '2 cups flour',
        )?.state,
      { timeout: 15_000 },
    )
    .toBe('bought');
  await page.goto('/kitchen/pantry');
  await expect(page.getByRole('region', { name: 'On hand' })).toContainText('flour', {
    timeout: 15_000,
  });

  // Write On hand out as a note: a new note of what is on hand, by
  // section, to keep; On hand stays on the ingredients.
  await openSettings(page, 'Modules');
  await page.getByRole('button', { name: 'Write On hand out as a note' }).click();
  await page.getByRole('link', { name: 'Open it' }).click();
  const written = page.getByRole('textbox', { name: 'New note' });
  await expect(written).toContainText('Dairy', { timeout: 15_000 });
  await expect(written).toContainText('buttermilk');
  await expect(written).toContainText('salt: always');
  await expect(written).not.toContainText('rice');
  await expect.poll(async () => ((await call('get_pantry', {})) as Pantry).moved).toBe(true);
});
