import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { connectClaude } from '../src/claude';
import { expect, letItSave, openSettings, signInAs, test } from '../src/fixtures';
import { OWNER } from '../src/personas';

// Kitchen's move to its new data (#392 stage 2c, 2026-12-05): a recipe
// opened while Kitchen has no ingredients says so once and leads to
// Settings, Kitchen; there the move is counted first, in plain words,
// then confirmed; the ingredients it made are on the Ingredients screen
// after a reload; a recipe shows the one line left to check; and a
// second press finds nothing to move.

async function noSeriousViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

async function kitchenOn(page: Page): Promise<void> {
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Kitchen' })).toBeChecked();
}

async function openRecipe(page: Page, name: string): Promise<void> {
  await page.goto('/browse/recipes');
  const list = page.getByRole('list', { name: 'Notes' });
  await list.getByRole('link', { name: new RegExp(name) }).click({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Recipe' })).toBeVisible({ timeout: 15_000 });
}

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

test('Kitchen is moved to its new data: counted, confirmed, and kept', async ({ page }) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await kitchenOn(page);
  await call('create_recipe', {
    name: 'Garlic bread',
    ingredients: ['4 cloves garlic', '1 baguette', '1 tbsp olive oil'],
    method: ['Bake.'],
  });

  // No ingredients yet: the recipe says so once, and leads to the move.
  await openRecipe(page, 'Garlic bread');
  await expect(page.getByText('Kitchen has no ingredients yet')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('region', { name: 'Ingredients to check' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Move Kitchen to its new data' }).click();
  await expect(page).toHaveURL(/\/settings\/modules#kitchen$/);

  await call('update_ingredient', { name: 'olive oil', also: ['EVOO'] });
  await call('create_recipe', {
    name: 'Pesto',
    ingredients: ['3 tbsp olive oils', '2 cloves garlic', '2 tbsp EVOO'],
    method: ['Blend.'],
  });

  // The dry run, in plain words; nothing is moved until confirmed.
  const move = page.getByRole('button', { name: 'Move Kitchen to its new data' });
  await move.click();
  await expect(said(page, '2 recipes to move.')).toBeVisible({ timeout: 30_000 });
  await expect(
    said(page, "Moving would tie 5 ingredient lines to Kitchen's ingredients, adding 2 new"),
  ).toBeVisible();
  await expect(said(page, '1 line Kitchen is only probably sure of')).toBeVisible();
  await noSeriousViolations(page);
  await page.getByRole('button', { name: 'Move it' }).click();
  await expect(said(page, 'Moved 2 recipes: 5 lines tied, 2 ingredients added.')).toBeVisible({
    timeout: 60_000,
  });
  await expect(said(page, '1 line left to check')).toBeVisible();

  // What it made is on the Ingredients screen, after a reload too.
  await page.getByRole('link', { name: 'Ingredients', exact: true }).click();
  await expect(page).toHaveURL(/\/kitchen\/ingredients$/);
  await page.reload();
  for (const name of [/^baguette/, /^garlic/, /^olive oil/]) {
    await expect(page.getByRole('button', { name })).toBeVisible({ timeout: 15_000 });
  }

  // The one line left to check, on its recipe; the recipe's text as it was.
  await openRecipe(page, 'Pesto');
  const check = page.getByRole('region', { name: 'Ingredients to check' });
  await expect(check.getByRole('listitem')).toHaveCount(1, { timeout: 15_000 });
  await expect(check.getByRole('listitem')).toContainText('probably olive oil');
  const note = (await call('get_note', { id: page.url().split('/').pop() })) as {
    body: string;
    ingredients: { line: string; how?: string }[];
  };
  expect(note.body).toContain('3 tbsp olive oils');
  expect(note.ingredients.map((i) => i.how)).toEqual(['probably', 'tied', 'tied']);

  // Pressed again, it finds nothing to move.
  await openSettings(page, 'Modules');
  await page.getByRole('button', { name: 'Move Kitchen to its new data' }).click();
  await expect(said(page, 'All 2 recipes are moved already.')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Move it' })).toHaveCount(0);
  await noSeriousViolations(page);
});
