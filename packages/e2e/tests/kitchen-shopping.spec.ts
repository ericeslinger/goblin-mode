import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { connectClaude } from '../src/claude';
import { expect, letItSave, openSettings, signInAs, test } from '../src/fixtures';
import { OWNER } from '../src/personas';

// Eric's core ask of the computed grocery list (#392 stage 4a, the
// review of #399, 2026-12-06): what the week's dishes want, summed
// across recipes and said as the store sells it, under his sections in
// his order. Two dishes wanting eggs, filed under Dairy and sold by the
// dozen, read "dozen eggs"; a third pushes past twelve, "2 dozen eggs",
// and the dozen he already ticked bought says more is wanted. Water,
// never bought, and salt, always on hand, are on no list. Don't need
// and Need it, an item of his added through the form, and a section
// moved up all hold through get_shopping_list and a reload.

async function noSeriousViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

type Row = {
  key: string;
  words: string;
  state: string;
  kind: string;
  reopened?: string[];
  more?: boolean;
};
type Week = { sections: { name: string; rows: Row[] }[]; enough: Row[] };

/** Today as the page's calendar has it (the journey shops for this week). */
function today(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

test('Shopping sums the week by the dozen, under his sections', async ({ page }) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();

  await call('update_pantry', { add: [{ item: 'butter', section: 'Dairy' }] });
  await call('create_recipe', {
    name: 'Omelette',
    ingredients: ['4 eggs', '1 tsp salt', '1 tbsp water'],
    method: ['Cook.'],
  });
  await call('create_recipe', {
    name: 'Pancakes',
    ingredients: ['3 eggs', '2 cups flour', '1 cup water'],
    method: ['Cook.'],
  });
  await call('create_recipe', {
    name: 'Quiche',
    ingredients: ['6 eggs', '1 tsp salt'],
    method: ['Bake.'],
  });

  // The move, so the list is worked out from the plan.
  await openSettings(page, 'Modules');
  await page.getByRole('button', { name: 'Move Kitchen to its new data' }).click();
  await page.getByRole('button', { name: 'Move it' }).click({ timeout: 30_000 });
  await expect(said(page, 'Moved On hand')).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(async () => (await call('get_shopping_list', {}).catch(() => null)) !== null, {
      timeout: 15_000,
    })
    .toBe(true);

  // Eggs filed under Dairy, sold by the dozen; water never bought; salt
  // always on hand.
  await call('update_ingredient', {
    name: 'eggs',
    section: 'Dairy',
    sold: { word: 'dozen', size: 12 },
  });
  await call('update_ingredient', { name: 'water', never: true });
  await call('update_ingredient', { name: 'salt', always: true });

  // Two dishes this week share the eggs: seven, one dozen.
  await call('plan_meal', { date: today(), meal: 'breakfast', slot: '[[Omelette]]' });
  await call('plan_meal', { date: today(), meal: 'lunch', slot: '[[Pancakes]]' });
  await page.goto('/kitchen/shopping');
  const list = page.getByRole('region', { name: 'List' });
  const dairy = list.getByRole('list', { name: 'Dairy' });
  await expect(dairy.getByRole('checkbox', { name: 'dozen eggs', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(list.getByRole('list', { name: 'To sort' })).toContainText('2 cups flour');
  await expect(list).not.toContainText('water');
  await expect(list).not.toContainText('salt');
  await expect(page.getByRole('region', { name: 'Check you have enough' })).toHaveCount(0);

  // Claude reads the same list.
  const first = (await call('get_shopping_list', {})) as Week;
  const dairyRows = first.sections.find((s) => s.name === 'Dairy')?.rows ?? [];
  expect(dairyRows.map((r) => r.words)).toEqual(['dozen eggs']);
  const words = first.sections.flatMap((s) => s.rows.map((r) => r.words)).join(' | ');
  expect(words).not.toContain('water');
  expect(words).not.toContain('salt');

  // Which dishes want the eggs: a disclosure, closed until asked.
  const dishes = list.getByRole('button', { name: 'Which dishes want dozen eggs' });
  await expect(dishes).toHaveAttribute('aria-expanded', 'false');
  await expect(list.getByText(/^4 eggs/)).toBeHidden();
  await dishes.click();
  await expect(dishes).toHaveAttribute('aria-expanded', 'true');
  await expect(list.getByText(/^4 eggs/)).toBeVisible();
  await expect(list.getByText(/^3 eggs/)).toBeVisible();
  await noSeriousViolations(page);

  // A dozen bought; then the quiche is planned, wanting six more.
  await dairy.getByRole('checkbox', { name: 'dozen eggs', exact: true }).check();
  await expect(list.getByRole('list', { name: 'Got it' })).toContainText('dozen eggs');
  await letItSave(page);
  await call('plan_meal', { date: today(), meal: 'dinner', slot: '[[Quiche]]' });
  await expect(dairy.getByRole('checkbox', { name: '2 dozen eggs', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(dairy).toContainText(/Bought, and wanted again for Quiche/);
  await expect(dairy).toContainText('Bought, and more is wanted now.');
  const eggs = ((await call('get_shopping_list', {})) as Week).sections
    .flatMap((s) => s.rows)
    .find((r) => r.words === '2 dozen eggs');
  expect(eggs).toMatchObject({ state: 'open', more: true });
  expect(eggs?.reopened?.join(' ')).toContain('Quiche');

  // Don't need the flour this week, then need it after all: one button
  // whose label changes, keeping focus.
  const sort = list.getByRole('list', { name: 'To sort' });
  await sort.getByRole('button', { name: "Don't need 2 cups flour" }).click();
  const needIt = sort.getByRole('button', { name: 'Need 2 cups flour after all' });
  await expect(needIt).toBeFocused();
  await expect(sort.getByRole('checkbox', { name: '2 cups flour' })).toBeDisabled();
  await letItSave(page);
  const flour = async () =>
    ((await call('get_shopping_list', {})) as Week).sections
      .flatMap((s) => s.rows)
      .find((r) => r.words === '2 cups flour')?.state;
  await expect.poll(flour, { timeout: 15_000 }).toBe('skipped');
  await needIt.click();
  await expect(sort.getByRole('button', { name: "Don't need 2 cups flour" })).toBeFocused();
  await letItSave(page);
  await expect.poll(flour, { timeout: 15_000 }).toBe('open');

  // An item of his own, added through the form under a section.
  await page.getByRole('textbox', { name: 'Add an item' }).fill('birthday candles');
  await page.getByRole('combobox', { name: 'Section, if you like' }).fill('Party');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(list.getByRole('list', { name: 'Party' })).toContainText('birthday candles');
  await letItSave(page);
  await expect
    .poll(
      async () =>
        ((await call('get_shopping_list', {})) as Week).sections
          .find((s) => s.name === 'Party')
          ?.rows.map((r) => `${r.words} (${r.kind})`),
      { timeout: 15_000 },
    )
    .toEqual(['birthday candles (own)']);

  // Party moved above Dairy, kept after a reload; To sort stays last.
  await list.getByRole('button', { name: 'Move Party up' }).click();
  await letItSave(page);
  await page.reload();
  const heads = page.getByRole('region', { name: 'List' }).getByRole('heading', { level: 2 });
  await expect(heads.first()).toHaveText('Party', { timeout: 15_000 });
  await expect(heads.nth(1)).toHaveText('Dairy');
  await expect(heads.nth(2)).toHaveText('To sort');
  await expect
    .poll(async () => ((await call('get_shopping_list', {})) as Week).sections.map((s) => s.name))
    .toEqual(['Party', 'Dairy', 'To sort']);
  await noSeriousViolations(page);
});
