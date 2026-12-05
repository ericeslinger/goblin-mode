import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { connectClaude } from '../src/claude';
import { expect, letItSave, openSettings, signInAs, test } from '../src/fixtures';
import { OWNER } from '../src/personas';

// Kitchen's ingredients (#392 stage 2b, 2026-12-05): the Ingredients
// screen the Recipes tab leads to, where an ingredient is added, given
// another name and told how it is sold, all still there after a
// reload; and a recipe's Ingredients to check, where a line Kitchen is
// only probably sure of is pinned and a new one added to Kitchen.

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

/** The Ingredients screen, reached from the Recipes tab. */
async function openIngredients(page: Page): Promise<void> {
  await page.goto('/kitchen/recipes');
  await page.getByRole('link', { name: 'Ingredients', exact: true }).click();
  await expect(page).toHaveURL(/\/kitchen\/ingredients$/);
  await expect(page.getByRole('heading', { name: 'Ingredients', level: 2 })).toBeVisible();
}

test('an ingredient is added, named again and told how it is sold, kept after a reload', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signInAs(page, OWNER);
  await kitchenOn(page);
  await openIngredients(page);
  // The tabs stay, Recipes the current one.
  const nav = page.getByRole('navigation', { name: 'Kitchen screens' });
  await expect(nav.getByRole('link', { name: /^Recipes/ })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByText('No ingredients yet.')).toBeVisible({ timeout: 15_000 });

  await page.getByRole('textbox', { name: 'New ingredient' }).fill('olive oil');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Added olive oil.' })).toBeVisible();
  const row = page.getByRole('button', { name: /^olive oil/ });
  await expect(row).toHaveAttribute('aria-expanded', 'true');

  await page.getByRole('textbox', { name: 'Add a name' }).fill('EVOO');
  await page.getByRole('button', { name: 'Add name' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'olive oil is also called EVOO.' }),
  ).toBeVisible();
  await expect(page.getByRole('list', { name: 'Other names of olive oil' })).toContainText('EVOO');

  await page.getByRole('combobox', { name: 'Section' }).fill('Dry goods');
  await page.getByRole('textbox', { name: 'Sold as' }).fill('bottle');
  await page.getByRole('textbox', { name: 'How much one holds' }).fill('2');
  await page.getByRole('combobox', { name: 'Unit' }).first().selectOption('cup');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved olive oil.' })).toBeVisible();
  await noSeriousViolations(page);
  await letItSave(page);

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Dry goods', level: 3 })).toBeVisible({
    timeout: 15_000,
  });
  const kept = page.getByRole('button', { name: /^olive oil/ });
  await expect(kept).toContainText('also EVOO');
  await expect(kept).toContainText('sold by the bottle, 2 cup');
  await expect(kept).toHaveAttribute('aria-expanded', 'false');
});

test('a recipe line Kitchen is unsure of is pinned, and a new one added to Kitchen', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await kitchenOn(page);
  await call('update_ingredient', { name: 'olive oil', also: ['EVOO'] });
  await call('create_recipe', {
    name: 'Pesto',
    ingredients: ['3 tbsp olive oils', '2 cloves garlic', '2 tbsp EVOO'],
    method: ['Blend.'],
  });

  await page.goto('/browse/recipes');
  const list = page.getByRole('list', { name: 'Notes' });
  await list.getByRole('link', { name: /Pesto/ }).click({ timeout: 15_000 });
  const check = page.getByRole('region', { name: 'Ingredients to check' });
  // EVOO is olive oil by another name, so it is settled; the others are not.
  await expect(check.getByRole('listitem')).toHaveCount(2, { timeout: 15_000 });
  const probable = check.getByRole('listitem').filter({ hasText: 'probably olive oil' });
  await expect(probable).toContainText('olive oils');
  await expect(
    probable.getByRole('combobox', { name: 'Which ingredient is olive oils' }),
  ).toHaveValue(/^i-/);
  await probable.getByRole('button', { name: 'Pin' }).click();
  await expect(check.getByRole('status')).toHaveText('olive oils is olive oil in this recipe.');

  const fresh = check.getByRole('listitem').filter({ hasText: 'garlic' });
  await expect(fresh).toContainText('new');
  await fresh.getByRole('button', { name: 'Add to Kitchen' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: "Added garlic to Kitchen's ingredients." }),
  ).toBeVisible();
  await expect(check).toHaveCount(0);
  await noSeriousViolations(page);
  await letItSave(page);

  // Kept: nothing to check after a reload, the recipe's text as it was.
  await page.reload();
  await expect(page.getByRole('region', { name: 'Recipe' })).toContainText('3 ingredients', {
    timeout: 15_000,
  });
  await expect(page.getByRole('region', { name: 'Ingredients to check' })).toHaveCount(0);
  const note = (await call('get_note', { id: page.url().split('/').pop() })) as {
    body: string;
    ingredients: { line: string; how?: string }[];
  };
  expect(note.body).toContain('3 tbsp olive oils');
  expect(note.ingredients.map((i) => i.how)).toEqual(['pinned', 'pinned', 'other name']);
});

test.describe('on a wide screen', () => {
  test.use({ isMobile: false, hasTouch: false, viewport: { width: 1440, height: 900 } });

  test('the Ingredients screen lists by section and opens one to edit', async ({ page }) => {
    test.setTimeout(90_000);
    await signInAs(page, OWNER);
    const call = await connectClaude(page);
    await kitchenOn(page);
    await call('update_ingredient', {
      name: 'eggs',
      section: 'Dairy',
      sold: { word: 'dozen', size: 12 },
    });
    await call('update_ingredient', { name: 'water', never: true });
    await openIngredients(page);
    await expect(page.getByRole('heading', { level: 3 })).toHaveText(['Dairy', 'No section'], {
      timeout: 15_000,
    });
    const eggs = page.getByRole('button', { name: /^eggs/ });
    await expect(eggs).toContainText('sold by the dozen, 12');
    await expect(page.getByRole('button', { name: /^water/ })).toContainText('never bought');
    await eggs.click();
    await expect(page.getByRole('textbox', { name: 'Sold as' })).toHaveValue('dozen');
    await expect(page.getByRole('checkbox', { name: 'Never bought' })).not.toBeChecked();
    await noSeriousViolations(page);
  });
});
