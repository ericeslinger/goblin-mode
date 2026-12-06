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
// Since the review of #398 (2026-12-06): the list's own page points to
// Check you have enough, Put on the list puts the line on the list, the
// old pantry note opens read only pointing to On hand, and Write On
// hand out as a note makes a note of what is on hand.

async function noSeriousViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

type Pantry = { moved?: boolean; items: { item: string; stock?: string }[]; out?: string[] };

test('On hand moves to the ingredients, and Kitchen reads it there', async ({ page }) => {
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

  // The move: counted, then confirmed, the pantry with the recipes.
  await openSettings(page, 'Modules');
  await page.getByRole('button', { name: 'Move Kitchen to its new data' }).click();
  await expect(said(page, 'On hand: 3 items to move')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Move it' }).click();
  await expect(said(page, 'Moved On hand: 3 items')).toBeVisible({ timeout: 60_000 });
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

  // A week with the waffles planned.
  await page.goto('/kitchen/2026-10-19');
  const plan = page.getByRole('region', { name: 'Meal plan' });
  await plan.getByRole('button', { name: 'Make the grocery list' }).click();
  await expect(page).toHaveURL(/\/n\/shopping-2026-10-19$/);
  await letItSave(page);
  await expect
    .poll(
      async () =>
        (await call('get_note', { id: 'shopping-2026-10-19' }).catch(() => null)) !== null,
      {
        timeout: 15_000,
      },
    )
    .toBe(true);
  await call('plan_meal', { date: '2026-10-19', slot: '[[Waffles]]' });

  // The list's own page, where Make the grocery list landed, points to
  // Check you have enough.
  await page.reload();
  await expect(page.getByRole('link', { name: 'Check you have enough' })).toBeVisible({
    timeout: 15_000,
  });

  // Shopping: the buttermilk, had, is not on the list but under Check
  // you have enough; the salt, always there, is in neither.
  await page.goto('/kitchen/shopping');
  const list = page.getByRole('region', { name: 'List' });
  await expect(list).toContainText('2 cups flour', { timeout: 15_000 });
  await expect(list).not.toContainText('buttermilk');
  await expect(list).not.toContainText('salt');
  const enough = page.getByRole('region', { name: 'Check you have enough' });
  await expect(enough).toContainText('buttermilk');
  await expect(enough).toContainText('500 ml buttermilk (Waffles)');
  await expect(enough).not.toContainText('salt');
  await noSeriousViolations(page);

  // Put on the list: the buttermilk goes on the list, unticked, and
  // leaves the group.
  await enough.getByRole('button', { name: 'Put buttermilk on the list' }).click();
  await expect(list.getByRole('checkbox', { name: 'buttermilk' })).not.toBeChecked();
  await expect(page.getByRole('region', { name: 'Check you have enough' })).toHaveCount(0);
  await letItSave(page);
  await expect
    .poll(
      async () =>
        ((await call('get_note', { id: 'shopping-2026-10-19' })) as { body: string }).body,
      { timeout: 15_000 },
    )
    .toMatch(/- \[ \] buttermilk/);

  // Done shopping: the flour bought is had.
  await list.getByRole('checkbox', { name: '2 cups flour' }).check();
  await list.getByRole('button', { name: 'Done shopping' }).click();
  await letItSave(page);
  await expect
    .poll(
      async () =>
        ((await call('get_pantry', {})) as Pantry).items.find((i) => i.item === 'flour')?.stock,
      { timeout: 15_000 },
    )
    .toBe('have');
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
