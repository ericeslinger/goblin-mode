import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { connectClaude } from '../src/claude';
import { expect, letItSave, openSettings, signInAs, test } from '../src/fixtures';
import { OWNER } from '../src/personas';

// The week as a record (#392 stage 4b, 2026-12-06): a dinner planned in
// the plan note before the move is on the week's record after it, by
// recipe id, so renaming the recipe keeps it planned. The Meals tab
// draws the week from the record: a recipe planned by name, ticked
// made, How did it go saved under the slot and in the recipe's Notes,
// and a made-ahead slot added to a day. The old plan note opens read
// only, and Claude's tools work over the week and refuse the old note.

async function noSeriousViolations(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
}

const said = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

/** Today as the page's calendar has it. */
function today(): string {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
/** Today's weekday as the plan writes it. */
const weekday = () => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date().getDay()];

type Plan = {
  id: string | null;
  periodStart: string;
  slots: {
    day: string;
    meal: string;
    text: string;
    made: boolean;
    dishes: { recipe: string | null; recipeId: string | null }[];
    notes: string[];
  }[];
};

test('the week is a record once moved: planned, made, noted, renamed', async ({ page }) => {
  test.setTimeout(150_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();

  await call('create_recipe', {
    name: 'Shakshuka',
    ingredients: ['6 eggs', '1 tin tomatoes'],
    method: ['Cook.'],
  });
  await call('create_recipe', { name: 'Dal', ingredients: ['1 cup lentils'], method: ['Cook.'] });

  // Planned before the move, in the plan note, as always.
  const before = (await call('plan_meal', { date: today(), slot: '[[Dal]]' })) as {
    id: string;
    periodStart: string;
  };
  expect(before.id).toBe(`meals-${before.periodStart}`);

  // The move.
  await openSettings(page, 'Modules');
  await page.getByRole('button', { name: 'Move Kitchen to its new data' }).click();
  await expect(said(page, 'meal plan')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Move it' }).click({ timeout: 30_000 });
  await expect(said(page, 'The meal plan is kept on Kitchen’s weeks')).toBeVisible({
    timeout: 60_000,
  });

  // Claude reads the week from its record: the dal, by its id.
  await expect
    .poll(async () => ((await call('get_meal_plan', { date: today() })) as Plan).id, {
      timeout: 15_000,
    })
    .toBeNull();
  const plan = (await call('get_meal_plan', { date: today() })) as Plan;
  const tonight = plan.slots.find((s) => s.day === weekday() && s.meal === 'dinner')!;
  expect(tonight.text).toBe('[[Dal]]');
  expect(tonight.dishes[0].recipeId).not.toBeNull();

  // The Meals tab draws the week from the record.
  await page.goto('/kitchen');
  const week = page.getByRole('region', { name: 'Meal plan' });
  const meals = week.getByRole('list', { name: 'Meals' });
  await expect(meals.getByRole('link', { name: 'Dal' })).toBeVisible({ timeout: 15_000 });
  await noSeriousViolations(page);

  // Shakshuka planned in Dal's place, by name from the recipes.
  await meals.getByRole('button', { name: new RegExp(`^Change ${weekday()} dinner`) }).click();
  const pick = meals.getByRole('combobox', { name: new RegExp(`^Recipe for ${weekday()} dinner`) });
  await pick.fill('Shakshuka');
  await meals.getByRole('button', { name: 'Plan it' }).click();
  await expect(meals.getByRole('link', { name: 'Shakshuka' })).toBeVisible();
  await letItSave(page);
  await expect
    .poll(
      async () =>
        ((await call('get_meal_plan', { date: today() })) as Plan).slots.find(
          (s) => s.day === weekday() && s.meal === 'dinner',
        )?.text,
      { timeout: 15_000 },
    )
    .toBe('[[Shakshuka]]');

  // Made, and how it went: under the slot, and in the recipe's Notes.
  await meals.getByRole('checkbox', { name: new RegExp(`^Made ${weekday()} dinner`) }).check();
  const answer = meals.getByRole('textbox', { name: 'How did Shakshuka go?' });
  await answer.fill('spicier next time');
  await meals.getByRole('button', { name: 'Save' }).click();
  await expect(meals.getByText('spicier next time')).toBeVisible();
  await letItSave(page);
  const shakshukaId = ((await call('get_meal_plan', { date: today() })) as Plan).slots.find(
    (s) => s.day === weekday() && s.meal === 'dinner',
  )!.dishes[0].recipeId!;
  await expect
    .poll(
      async () => String(((await call('get_note', { id: shakshukaId })) as { body: string }).body),
      { timeout: 15_000 },
    )
    .toContain('spicier next time');

  // A made-ahead slot on a day: Add a meal.
  const add = week.getByRole('group', { name: 'Add a meal' });
  await add.getByRole('combobox', { name: 'Meal' }).selectOption('prep');
  await add.getByRole('button', { name: 'Add a meal' }).click();
  await expect(meals.getByRole('button', { name: /made ahead/ }).first()).toBeVisible();

  // Renamed, the recipe stays planned, under its new name.
  await call('update_note', { id: shakshukaId, title: 'Eggs in purgatory' });
  await page.reload();
  await expect(
    page.getByRole('list', { name: 'Meals' }).getByRole('link', { name: 'Eggs in purgatory' }),
  ).toBeVisible({ timeout: 15_000 });

  // The old plan note: read only, pointing to the week; Claude refused.
  await page.goto(`/n/${before.id}`);
  await expect(said(page, 'The meal plan is now on Kitchen')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('textbox', { name: 'New note' })).toHaveAttribute(
    'contenteditable',
    'false',
  );
  await expect(call('add_lines', { id: before.id, lines: ['- [ ] x'] })).rejects.toThrow(
    /old meal plan note/,
  );
  await noSeriousViolations(page);
});
