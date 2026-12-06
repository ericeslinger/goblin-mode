import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { DEV_NOTE_KEYS_MASTER } from '../../functions/src/note-keys/dev-master.emulator';
import { deriveNoteKey, masterFromBase64 } from '../../schema/src/note-key';
import { aadFor, importDataKey, openText } from '../../schema/src/sealed';
import { connectClaude } from '../src/claude';
import {
  FIRESTORE_EMULATOR,
  editAsText,
  expect,
  letItSave,
  openSettings,
  signInAs,
  switchModulesOn,
  test,
} from '../src/fixtures';
import { OWNER } from '../src/personas';

// The meal plan (#129): a week opens as a note with its slots drawn
// as the screen, its text behind Edit as text (#288). A dinner is
// planned from the recipes, ticked made, and asked about; the answer
// lands under the slot and in the recipe, whose back counts how often
// it was made. Claude reads and plans the same note.

test('a week is planned, a dinner made and noted, and Claude plans too', async ({ page }) => {
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();
  await expect(page.getByRole('switch', { name: 'Kitchen' })).toBeChecked();

  await page.goto('/browse/recipes');
  await page.getByRole('textbox', { name: 'New recipe' }).fill('Shakshuka');
  await page.getByRole('textbox', { name: 'New recipe' }).press('Enter');
  await expect(page).toHaveURL(/\/n\/\w+$/);
  await letItSave(page);

  await page.goto('/kitchen/2026-10-21');
  await expect(page).toHaveURL(/\/n\/meals-2026-10-19$/);
  const plan = page.getByRole('region', { name: 'Meal plan' });
  await expect(plan.getByRole('list', { name: 'Meals' }).getByRole('listitem')).toHaveCount(7);
  await expect(plan).toContainText('Fish of the week');

  await plan.getByRole('button', { name: 'Change Mon dinner, Oct 19: nothing planned' }).click();
  await plan.getByRole('combobox', { name: 'Recipe for Mon dinner, Oct 19' }).fill('Shakshuka');
  await plan.getByRole('button', { name: 'Plan it' }).click();
  // The slot shows the recipe's name, not its link's brackets (#285),
  // as a link to the recipe (2026-11-26), with Change beside it.
  await expect(
    plan.getByRole('button', { name: 'Change Mon dinner, Oct 19: Shakshuka' }),
  ).toHaveText('Change');
  await plan.getByRole('link', { name: 'Shakshuka', exact: true }).click();
  await expect(page).toHaveURL(/\/n\/(?!meals-)\w+$/);
  await expect(page.getByRole('region', { name: 'Meal plan' })).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/n\/meals-2026-10-19$/);
  await expect(plan.getByRole('link', { name: 'Shakshuka', exact: true })).toBeVisible();
  await plan.getByRole('button', { name: 'Change Tue dinner, Oct 20: nothing planned' }).click();
  await plan.getByRole('button', { name: 'Delivery' }).click();
  // The week is the screen; the text it wrote is behind Edit as text (#288).
  await expect(page.getByRole('textbox', { name: 'New note' })).toBeHidden();
  await expect(await editAsText(page)).toContainText('Tue dinner: delivery');
  await page.getByRole('button', { name: 'Show the week', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'New note' })).toBeHidden();

  await plan.getByRole('checkbox', { name: 'Made Mon dinner, Oct 19' }).check();
  const ask = plan.getByRole('textbox', { name: 'How did Shakshuka go?' });
  await ask.fill('Lovely, more chili');
  await plan.getByRole('button', { name: 'Save' }).click();
  await expect(plan).toContainText('Lovely, more chili');
  await expect(ask).toHaveCount(0);
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const serious = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await letItSave(page);

  // Claude reads the same week and plans the fish.
  const read = (await call('get_meal_plan', { date: '2026-10-19' })) as {
    slots: { day: string; made: boolean; notes: string[] }[];
  };
  expect(read.slots[0]).toMatchObject({ day: 'Mon', made: true, notes: ['Lovely, more chili'] });
  await call('create_recipe', { name: 'Miso cod', ingredients: ['cod'], method: ['Bake.'] });
  await call('plan_meal', { date: '2026-10-22', slot: '[[Miso cod]]' });
  await expect(
    plan.getByRole('button', { name: 'Change Thu dinner, Oct 22: Miso cod' }),
  ).toBeVisible({
    timeout: 15_000,
  });

  // The recipe's back counts the dinner, and its Notes hold the answer.
  await page.goto('/browse/recipes');
  await page
    .getByRole('list', { name: 'Notes' })
    .getByRole('link', { name: /Shakshuka/ })
    .click();
  await expect(page.getByRole('textbox', { name: 'New note' })).toContainText(
    'Oct 19: Lovely, more chili',
  );
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Back of the note' })).toContainText(
    'Made once, last Oct 19',
  );
});

// Kitchen's settings shape the weeks not planned yet; a week opens its
// neighbours; a made dinner's question can wait for a reminder.
test('Kitchen settings shape new weeks, and a question waits for later', async ({ page }) => {
  await signInAs(page, OWNER);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();
  await page.getByRole('combobox', { name: 'Weeks start on' }).selectOption('Sun');
  await page.getByRole('checkbox', { name: 'lunch' }).check();
  await page.getByRole('combobox', { name: 'Fish of the week on' }).selectOption('none');
  await page
    .getByRole('button', { name: 'Remind me each week, the day before it starts, at 4 pm' })
    .click();
  await expect(page.getByText('Each week you are reminded to plan')).toBeVisible();
  await letItSave(page);
  await page.reload();
  await expect(page.getByRole('combobox', { name: 'Weeks start on' })).toHaveValue('Sun');

  await page.goto('/kitchen/2026-11-04');
  await expect(page).toHaveURL(/\/n\/meals-2026-11-01$/);
  const plan = page.getByRole('region', { name: 'Meal plan' });
  const meals = plan.getByRole('list', { name: 'Meals' }).getByRole('listitem');
  await expect(meals).toHaveCount(14);
  await expect(meals.first()).toContainText('Sun lunch, Nov 1');
  await expect(plan).not.toContainText('Fish of the week');

  await plan.getByRole('link', { name: 'Previous week' }).click();
  await expect(page).toHaveURL(/\/n\/meals-2026-10-25$/);
  await plan.getByRole('link', { name: 'Next week' }).click();
  await expect(page).toHaveURL(/\/n\/meals-2026-11-01$/);

  await plan.getByRole('button', { name: 'Change Mon dinner, Nov 2: nothing planned' }).click();
  await plan.getByRole('button', { name: 'Delivery' }).click();
  await plan.getByRole('checkbox', { name: 'Made Mon dinner, Nov 2' }).check();
  await plan.getByRole('button', { name: 'Ask me later' }).click();
  await expect(plan.getByRole('textbox', { name: 'What was it, and from where?' })).toHaveCount(0);
  await letItSave(page);
  await page.goto('/right-now');
  await expect(page.getByRole('main')).toContainText(
    'What was it, and from where? (Mon dinner, Nov 2)',
  );
});

// The grocery list (#130), shopped from a planned week end to end: a
// planned dinner adds its ingredients, each line only the item, and the
// list's back names the dinner (#207); what is listed is skipped; a
// changed dinner takes off the lines it wrote, never Eric's; after
// shopping, an item goes back under the section it was filed in, on the
// next week's own list, started by its first dinner, the old one
// archived (#207).
test('a planned week fills the grocery list, and shopping it clears it', async ({ page }) => {
  // Plans, shops and walks every Kitchen tab, with an axe sweep near
  // the end: 86% of the default limit in an ordinary run, and past it
  // once, in that sweep, on a slower machine (2026-12-02, #312).
  test.setTimeout(90_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();
  // Made from the week's plan, the list is that week's (#207).
  await page.goto('/kitchen/2026-10-19');
  const plan = page.getByRole('region', { name: 'Meal plan' });
  await plan.getByRole('button', { name: 'Make the grocery list' }).click();
  await expect(page).toHaveURL(/\/n\/shopping-2026-10-19$/);
  const list = 'shopping-2026-10-19';
  await letItSave(page);
  await expect
    .poll(
      async () => ((await call('get_note', { id: list }).catch(() => null)) as unknown) !== null,
      {
        timeout: 15_000,
      },
    )
    .toBe(true);
  // Eric's own limes: the very words a recipe's limes would be.
  await call('add_lines', { id: list, heading: 'Produce', lines: ['- [ ] limes'] });
  await call('create_recipe', {
    name: 'Shakshuka',
    ingredients: ['2 onions, sliced', '400 g tomatoes', 'limes'],
    method: ['Cook.'],
  });
  await call('create_recipe', { name: 'Dal', ingredients: ['1 cup lentils', 'limes'], method: [] });

  // Planned in the app: its lines go on, the listed limes skipped.
  await page.goto('/kitchen/2026-10-19');
  await plan.getByRole('button', { name: 'Change Mon dinner, Oct 19: nothing planned' }).click();
  await plan.getByRole('combobox', { name: 'Recipe for Mon dinner, Oct 19' }).fill('Shakshuka');
  await plan.getByRole('button', { name: 'Plan it' }).click();
  await expect(said(plan)).toHaveText('Added 2 lines to the grocery list.');
  // Saved before Claude plans: an edit on each side within the same
  // moment is the sync merge's case (#37), not this journey's.
  await letItSave(page);
  // Planned by Claude, half a recipe.
  await call('plan_meal', { date: '2026-10-20', slot: '[[Dal]] (half recipe)' });
  const listBody = async (id = list) => ((await call('get_note', { id })) as { body: string }).body;
  await expect.poll(() => listBody(), { timeout: 15_000 }).toContain('- [ ] 0.5 cup lentils');
  const body = await listBody();
  expect(body).toContain('## From recipes');
  // Only the item: no dinner in brackets (#207).
  expect(body).toContain('- [ ] 2 onions, sliced\n');
  expect(body).not.toMatch(/\((Shakshuka|Dal), (Mon|Tue)\)/);
  expect(body.match(/- \[ \] limes/g)).toHaveLength(1);

  // The list's back says which dinner wants each item (#207).
  await expect(plan).toContainText('Dal (half recipe)', { timeout: 15_000 });
  await plan.getByRole('link', { name: 'Grocery list' }).click();
  await expect(page).toHaveURL(new RegExp(`/n/${list}$`));
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const back = page.getByRole('region', { name: 'Back of the note' });
  await expect(back.getByRole('heading', { name: 'For the week of Oct 19' })).toBeVisible();
  await expect(back).toContainText('2 onions, sliced: Shakshuka (Mon)');
  await expect(back).toContainText('0.5 cup lentils: Dal (Tue)');
  await expect(back).toContainText('limes: Shakshuka (Mon), Dal (Tue)');
  await page.getByRole('button', { name: 'Front', exact: true }).click();

  // Monday becomes delivery: the lines Shakshuka wrote come off, and
  // Eric's limes, which it needed too, stay (#207).
  await page.goto('/kitchen/2026-10-19');
  await plan.getByRole('button', { name: /^Change Mon dinner, Oct 19/ }).click();
  await plan.getByRole('button', { name: 'Delivery' }).click();
  await expect(said(plan)).toHaveText('Took 2 lines off the grocery list.');
  await expect.poll(() => listBody(), { timeout: 15_000 }).not.toContain('2 onions, sliced');
  expect(await listBody()).toContain('- [ ] limes');

  // Shopping: limes and lentils ticked, then Done shopping.
  await plan.getByRole('link', { name: 'Grocery list' }).click();
  await expect(page).toHaveURL(new RegExp(`/n/${list}$`));
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const view = page.getByRole('region', { name: 'List' });
  await view.getByRole('checkbox', { name: 'limes', exact: true }).check();
  await view.getByRole('checkbox', { name: '0.5 cup lentils' }).check();
  const got = view.getByRole('list', { name: 'Got it' });
  await expect(got).toContainText('limes');
  await expect(got).toContainText('0.5 cup lentils');
  await view.getByRole('button', { name: 'Done shopping' }).click();
  await expect(view.getByRole('list', { name: 'Got it' })).toHaveCount(0);
  await letItSave(page);

  // What was bought is on hand (#131); a made dinner uses its share up.
  const pantry = async () =>
    ((await call('get_pantry', {})) as { items: { item: string }[] }).items.map((i) => i.item);
  await expect.poll(pantry, { timeout: 15_000 }).toEqual(['limes', 'lentils']);
  await page.goto('/kitchen/2026-10-19');
  await plan.getByRole('checkbox', { name: 'Made Tue dinner, Oct 20' }).check();
  await expect(said(plan)).toHaveText('Used up: limes, lentils.');
  await letItSave(page);
  await expect.poll(pantry, { timeout: 15_000 }).toEqual([]);

  // Opening next week does not touch the list (#207).
  await plan.getByRole('link', { name: 'Next week' }).click();
  await expect(page).toHaveURL(/\/n\/meals-2026-10-26$/);
  await letItSave(page);
  expect(await call('get_note', { id: list })).toMatchObject({ archived: false });

  // Its first dinner gives it its own list (#207), the old one archived;
  // limes go under Produce, where they were filed; and tomatoes, on hand
  // now, are not shopped for.
  await call('update_pantry', { add: [{ item: 'tomatoes', section: 'Produce' }] });
  const next = (await call('plan_meal', { date: '2026-10-26', slot: '[[Shakshuka]]' })) as {
    grocery: { list: string };
  };
  expect(next.grocery.list).toBe('shopping-2026-10-26');
  await expect
    .poll(() => listBody(next.grocery.list), { timeout: 15_000 })
    .toMatch(/## Produce\n(?:.*\n)*?- \[ \] limes\n/);
  expect(await listBody(next.grocery.list)).toContain('- [ ] 2 onions, sliced');
  expect(await listBody(next.grocery.list)).not.toContain('tomatoes');
  expect(await call('get_note', { id: list })).toMatchObject({ archived: true });
  await page.goto('/browse/archived');
  await expect(page.getByRole('list', { name: 'Notes' })).toContainText(
    'Shopping list, week of Oct 19',
    { timeout: 15_000 },
  );

  // Picking a dinner offers recipes to cook (#132); a tap plans one.
  await page.goto('/kitchen/2026-10-28');
  await plan.getByRole('button', { name: 'Change Wed dinner, Oct 28: nothing planned' }).click();
  const ideas = plan.getByRole('list', { name: 'Suggestions for Wed dinner, Oct 28' });
  await expect(ideas).toContainText('Dal');
  await ideas.getByRole('button', { name: 'Plan Dal' }).click();
  await expect(plan.getByRole('button', { name: 'Change Wed dinner, Oct 28: Dal' })).toBeVisible();

  // Kitchen's tabs (#220): the week is Meals; Shopping is the week's
  // list to shop from, with what is left to buy on its tab; Recipes is
  // the recipe book, A to Z, saying how often only of one made (#288);
  // On hand opens the pantry. Each is a URL of its own, under the one
  // Kitchen header (#288).
  const tabs = page.getByRole('navigation', { name: 'Kitchen screens' });
  await expect(tabs.getByRole('link', { name: 'Meals' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Kitchen', level: 1 })).toBeVisible();
  await tabs.getByRole('link', { name: /^Shopping/ }).click();
  await expect(page).toHaveURL(/\/kitchen\/shopping$/);
  const shopping = tabs.getByRole('link', { name: /^Shopping/ });
  await expect(shopping).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Kitchen', level: 1 })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'List' }).getByRole('checkbox', { name: '2 onions, sliced' }),
  ).toBeVisible();
  await expect(shopping).toContainText(/\d+ to buy/);
  const { violations: onShopping } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    onShopping
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.help}`),
  ).toEqual([]);
  await tabs.getByRole('link', { name: 'Recipes' }).click();
  await expect(page).toHaveURL(/\/kitchen\/recipes$/);
  const book = page.getByRole('list', { name: 'Recipes' });
  await expect(book.getByRole('link', { name: /Dal/ })).toContainText('made 1×, last Oct 20');
  // Never made: nothing said, where "Not made yet" was.
  await expect(book.getByRole('link', { name: /Shakshuka/ })).toHaveText('Shakshuka');
  // A to Z.
  await expect(book.getByRole('link')).toHaveText([/^Dal/, /^Shakshuka/]);
  await tabs.getByRole('link', { name: 'On hand' }).click();
  await expect(page).toHaveURL(/\/n\/pantry$/);
  await expect(tabs.getByRole('link', { name: 'On hand' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Kitchen', level: 1 })).toBeVisible();
  // Back steps through the tabs.
  await page.goBack();
  await expect(page).toHaveURL(/\/kitchen\/recipes$/);
  await book.getByRole('link', { name: /Dal/ }).click();
  await expect(page.getByRole('textbox', { name: 'New note' })).toContainText('lentils');
});

// Several recipes in a slot (#389, 2026-12-05): an assistant plans a
// main and its side in one slot, and both go on the grocery list, the
// list's back naming each; the week shows each as its own link, and
// Plan it says it replaces them all. The side changed for another, only
// the side's lines change: the main's line Eric ticked stays ticked
// and is not put on again.
test('an assistant plans a main and a side in one slot, and both feed the list', async ({
  page,
}) => {
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await openSettings(page, 'Modules');
  await page.getByRole('switch', { name: 'Kitchen' }).check();
  await letItSave(page);
  await page.reload();
  await page.goto('/kitchen/2026-10-19');
  const plan = page.getByRole('region', { name: 'Meal plan' });
  await plan.getByRole('button', { name: 'Make the grocery list' }).click();
  await expect(page).toHaveURL(/\/n\/shopping-2026-10-19$/);
  const list = 'shopping-2026-10-19';
  await letItSave(page);
  await expect
    .poll(
      async () => ((await call('get_note', { id: list }).catch(() => null)) as unknown) !== null,
      { timeout: 15_000 },
    )
    .toBe(true);
  await call('create_recipe', {
    name: 'Chili, Texan-ish',
    ingredients: ['1 lb ground beef', '2 onions'],
    method: [],
  });
  await call('create_recipe', {
    name: 'Golden Northern Cornbread',
    ingredients: ['1 cup cornmeal', '2 onions'],
    method: [],
  });
  await call('create_recipe', {
    name: 'Buttermilk biscuits',
    ingredients: ['2 cups flour'],
    method: [],
  });
  const listBody = async () => ((await call('get_note', { id: list })) as { body: string }).body;

  // Both recipes' lines go on; the onions both want, once.
  const planned = (await call('plan_meal', {
    date: '2026-10-25',
    slot: '[[Chili, Texan-ish]] + [[Golden Northern Cornbread]]',
  })) as { grocery: { list: string; added: number } };
  expect(planned.grocery).toMatchObject({ list, added: 3 });
  const both = await listBody();
  expect(both).toContain('- [ ] 1 lb ground beef');
  expect(both).toContain('- [ ] 1 cup cornmeal');
  expect(both.match(/2 onions/g)).toHaveLength(1);
  const read = (await call('get_meal_plan', { date: '2026-10-25' })) as {
    slots: { day: string; recipe?: string; dishes: { recipe: string; recipeId: string }[] }[];
  };
  const sunday = read.slots.find((s) => s.day === 'Sun')!;
  expect(sunday.recipe).toBe('Chili, Texan-ish');
  expect(sunday.dishes.map((d) => d.recipe)).toEqual([
    'Chili, Texan-ish',
    'Golden Northern Cornbread',
  ]);
  expect(sunday.dishes.every((d) => typeof d.recipeId === 'string')).toBe(true);

  // The week: each its own link, and Change says it replaces both.
  await page.goto('/kitchen/2026-10-19');
  await expect(
    plan.getByRole('link', { name: 'Golden Northern Cornbread', exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(plan.getByRole('link', { name: 'Chili, Texan-ish', exact: true })).toBeVisible();
  await plan
    .getByRole('button', {
      name: 'Change Sun dinner, Oct 25: Chili, Texan-ish + Golden Northern Cornbread',
    })
    .click();
  await expect(plan.getByRole('button', { name: 'Plan it' })).toHaveAccessibleDescription(
    'Planning replaces the whole slot: Chili, Texan-ish + Golden Northern Cornbread. ' +
      'Add to Sun dinner keeps it.',
  );
  await plan.getByRole('button', { name: 'Cancel' }).click();

  // The list's back names each dish that wants an item.
  await plan.getByRole('link', { name: 'Grocery list' }).click();
  await expect(page).toHaveURL(new RegExp(`/n/${list}$`));
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const back = page.getByRole('region', { name: 'Back of the note' });
  await expect(back).toContainText(
    '2 onions: Chili, Texan-ish (Sun), Golden Northern Cornbread (Sun)',
  );
  await expect(back).toContainText('1 cup cornmeal: Golden Northern Cornbread (Sun)');
  await page.getByRole('button', { name: 'Front', exact: true }).click();

  // Eric ticks the beef; then the side becomes biscuits.
  await page.getByRole('button', { name: 'List', exact: true }).click();
  const view = page.getByRole('region', { name: 'List' });
  await view.getByRole('checkbox', { name: '1 lb ground beef' }).check();
  await letItSave(page);
  await expect.poll(listBody, { timeout: 15_000 }).toContain('- [x] 1 lb ground beef');
  const swapped = (await call('plan_meal', {
    date: '2026-10-25',
    slot: '[[Chili, Texan-ish]] + [[Buttermilk biscuits]]',
  })) as { grocery: { added: number; removed: number } };
  expect(swapped.grocery).toMatchObject({ added: 1, removed: 1 });
  const after = await listBody();
  expect(after).toContain('- [x] 1 lb ground beef');
  expect(after).not.toContain('- [ ] 1 lb ground beef');
  expect(after).not.toContain('cornmeal');
  expect(after).toContain('- [ ] 2 cups flour');
  expect(after.match(/2 onions/g)).toHaveLength(1);
});

// One dish at a time (#389, 2026-12-05): in the week, Add puts a side,
// at half a recipe, after a planned dinner and only its lines join the
// grocery list; Remove, by keyboard, takes it out and only its lines
// go, the main's line Eric ticked staying ticked. An assistant adds a
// side the same way, with plan_meal's add, the main kept.
test('a side is added to a planned dinner and taken out, in the week and by an assistant', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await switchModulesOn(page, 'Kitchen');
  await page.goto('/kitchen/2026-10-19');
  const plan = page.getByRole('region', { name: 'Meal plan' });
  await plan.getByRole('button', { name: 'Make the grocery list' }).click();
  await expect(page).toHaveURL(/\/n\/shopping-2026-10-19$/);
  const list = 'shopping-2026-10-19';
  await letItSave(page);
  await expect
    .poll(
      async () => ((await call('get_note', { id: list }).catch(() => null)) as unknown) !== null,
      { timeout: 15_000 },
    )
    .toBe(true);
  await call('create_recipe', {
    name: 'Chili, Texan-ish',
    ingredients: ['1 lb ground beef', '2 onions'],
    method: [],
  });
  await call('create_recipe', {
    name: 'Golden Northern Cornbread',
    ingredients: ['1 cup cornmeal', '2 onions'],
    method: [],
  });
  await call('create_recipe', { name: 'Slaw', ingredients: ['1 cabbage'], method: [] });
  const listBody = async () => ((await call('get_note', { id: list })) as { body: string }).body;

  // The main, planned in the week; the recipes are in the app first.
  await page.goto('/kitchen/2026-10-19');
  await expect(plan.locator('#recipe-names option[value="Golden Northern Cornbread"]')).toHaveCount(
    1,
    { timeout: 15_000 },
  );
  await plan.getByRole('button', { name: 'Change Sun dinner, Oct 25: nothing planned' }).click();
  // Planning an empty slot is Plan it's; Add is for a slot with something in it.
  await expect(plan.getByRole('button', { name: 'Add to Sun dinner' })).toHaveCount(0);
  await plan
    .getByRole('combobox', { name: 'Recipe for Sun dinner, Oct 25' })
    .fill('Chili, Texan-ish');
  await plan.getByRole('button', { name: 'Plan it' }).click();
  await expect(said(plan)).toHaveText('Added 2 lines to the grocery list.');
  await letItSave(page);

  // Eric ticks the beef on the list.
  await plan.getByRole('link', { name: 'Grocery list' }).click();
  await expect(page).toHaveURL(new RegExp(`/n/${list}$`));
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page
    .getByRole('region', { name: 'List' })
    .getByRole('checkbox', { name: '1 lb ground beef' })
    .check();
  await letItSave(page);
  await expect.poll(listBody, { timeout: 15_000 }).toContain('- [x] 1 lb ground beef');

  // Add to Sun dinner: half the cornbread after the chili; only its
  // cornmeal goes on, the onions being there already. Focus is back on
  // the slot.
  await page.goto('/kitchen/2026-10-19');
  await plan.getByRole('button', { name: 'Change Sun dinner, Oct 25: Chili, Texan-ish' }).click();
  const pick = plan.getByRole('combobox', { name: 'Recipe for Sun dinner, Oct 25' });
  await expect(pick).toHaveValue('Chili, Texan-ish');
  await pick.fill('Golden Northern Cornbread');
  await plan.getByRole('combobox', { name: 'How much' }).selectOption('Half recipe');
  await plan.getByRole('button', { name: 'Add to Sun dinner' }).click();
  await expect(said(plan)).toHaveText(
    'Added Golden Northern Cornbread to Sun dinner. Added 1 line to the grocery list.',
  );
  const both = plan.getByRole('button', {
    name: 'Change Sun dinner, Oct 25: Chili, Texan-ish + Golden Northern Cornbread (half recipe)',
  });
  await expect(both).toBeFocused();
  await expect(
    plan.getByRole('link', { name: 'Golden Northern Cornbread (half recipe)', exact: true }),
  ).toBeVisible();
  await letItSave(page);
  await expect.poll(listBody, { timeout: 15_000 }).toContain('- [ ] 0.5 cup cornmeal');
  let body = await listBody();
  expect(body).toContain('- [x] 1 lb ground beef');
  expect(body).not.toContain('- [ ] 1 lb ground beef');
  expect(body.match(/onions/g)).toHaveLength(1);

  // Remove, by keyboard from the slot: only the cornbread's line goes.
  await page.keyboard.press('Enter');
  const removeCornbread = plan.getByRole('button', {
    name: 'Remove Golden Northern Cornbread from Sun dinner',
  });
  await expect(removeCornbread).toHaveText('Remove Golden Northern Cornbread');
  await expect(
    plan.getByRole('button', { name: 'Remove Chili, Texan-ish from Sun dinner' }),
  ).toBeVisible();
  // The open slot, its Remove buttons and what Plan it replaces, swept.
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.help}`),
  ).toEqual([]);
  await removeCornbread.focus();
  await page.keyboard.press('Enter');
  await expect(said(plan)).toHaveText(
    'Took Golden Northern Cornbread out of Sun dinner. Took 1 line off the grocery list.',
  );
  await expect(
    plan.getByRole('button', { name: 'Change Sun dinner, Oct 25: Chili, Texan-ish' }),
  ).toBeFocused();
  await expect(plan.getByRole('link', { name: 'Golden Northern Cornbread' })).toHaveCount(0);
  await letItSave(page);
  await expect.poll(listBody, { timeout: 15_000 }).not.toContain('cornmeal');
  body = await listBody();
  expect(body).toContain('- [x] 1 lb ground beef');
  expect(body).toContain('- [ ] 2 onions');

  // An assistant adds a side with add: the chili stays, only the slaw's
  // line goes on, and nothing was replaced.
  await expect
    .poll(
      async () =>
        (
          (await call('get_meal_plan', { date: '2026-10-25' })) as {
            slots: { day: string; text: string }[];
          }
        ).slots.find((s) => s.day === 'Sun')?.text,
      { timeout: 15_000 },
    )
    .toBe('[[Chili, Texan-ish]]');
  const added = (await call('plan_meal', { date: '2026-10-25', add: '[[Slaw]]' })) as {
    slot: string;
    dishes: { recipe: string }[];
    replaced?: string;
    grocery: { list: string; added: number; removed: number };
  };
  expect(added).toMatchObject({
    slot: '[[Chili, Texan-ish]] + [[Slaw]]',
    dishes: [{ recipe: 'Chili, Texan-ish' }, { recipe: 'Slaw' }],
    grocery: { list, added: 1, removed: 0 },
  });
  expect(added.replaced).toBeUndefined();
  body = await listBody();
  expect(body).toContain('- [ ] 1 cabbage');
  expect(body).toContain('- [x] 1 lb ground beef');
  await expect(plan.getByRole('link', { name: 'Slaw', exact: true })).toBeVisible({
    timeout: 15_000,
  });
  await expect(plan.getByRole('link', { name: 'Chili, Texan-ish', exact: true })).toBeVisible();

  // Change open on a two-dish slot on today's tinted row, swept: the
  // replace warning is quiet text on the tint (review of #390). Last,
  // as today's week starts its own list. Default theme only: the themes
  // journey plans no meals.
  const today = await page.evaluate(() => {
    const d = new Date();
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  });
  await call('plan_meal', { date: today, slot: '[[Chili, Texan-ish]] + [[Slaw]]' });
  await page.goto(`/kitchen/${today}`);
  const todays = plan.locator('li[aria-current="date"]');
  const changeToday = todays.getByRole('button', { name: /: Chili, Texan-ish \+ Slaw$/ });
  await expect(changeToday).toBeVisible({ timeout: 15_000 });
  await changeToday.click();
  await expect(todays.getByText('Planning replaces the whole slot')).toBeVisible();
  const { violations: onToday } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    onToday
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.help}`),
  ).toEqual([]);
});

// Any note can be archived from its back, and restored (#207): nothing
// is deleted, and it shows under Browse, Archived.
test('a note is archived from its back, and restored', async ({ page }) => {
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  const { id } = (await call('create_note', { body: 'Glaze notes\nCeladon over the bisque' })) as {
    id: string;
  };
  await page.goto(`/n/${id}`);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const back = page.getByRole('region', { name: 'Back of the note' });
  await back.getByRole('button', { name: 'Archive' }).click();
  await expect(back.getByRole('status').filter({ hasText: /^\s*Archived\s*$/ })).toBeVisible();
  await expect(back.getByRole('button', { name: 'Restore' })).toBeVisible();
  await letItSave(page);
  await expect
    .poll(async () => ((await call('get_note', { id })) as { archived: boolean }).archived, {
      timeout: 15_000,
    })
    .toBe(true);
  await page.goto('/browse/archived');
  await expect(page.getByRole('list', { name: 'Notes' })).toContainText('Glaze notes');

  await page.goto(`/n/${id}`);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await back.getByRole('button', { name: 'Restore' }).click();
  await expect(back.getByRole('status').filter({ hasText: /^\s*Restored\s*$/ })).toBeVisible();
  await letItSave(page);
  await expect
    .poll(async () => ((await call('get_note', { id })) as { archived: boolean }).archived, {
      timeout: 15_000,
    })
    .toBe(false);
  await page.goto('/browse/archived');
  await expect(page.getByRole('main')).not.toContainText('Glaze notes');
});

// Kitchen writes nothing over its plan, the pantry or the "Fish of the
// week" recipe while one is in Trash (2026-12-02, #364). The app offers
// no Delete for the plan or the pantry (#217), so another writer puts
// them in Trash here, as an older version of the app could have; Kitchen
// then stays on its opening line, as before the notes are here (the
// notice with Restore was cut, Eric, 2026-12-02). The fish recipe is
// deleted in the app, from its back.

/** Puts note `id` in Trash from outside the app, as the server sees any writer. */
/**
 * The plan's own status line. The plan also holds the line that says
 * what became of a held Done shopping or made dinner (2026-12-06,
 * #398), empty unless something was held.
 */
function said(plan: Locator): Locator {
  return plan.locator('[role="status"]:not(app-on-hand-held [role="status"])');
}

async function trashFromOutside(id: string): Promise<void> {
  const base = `http://${FIRESTORE_EMULATOR}/v1/projects/demo-mossgoblin/databases/(default)/documents`;
  const res = await fetch(
    `${base}/users/${OWNER.uid}/notes/${id}?updateMask.fieldPaths=deletedAt`,
    {
      method: 'PATCH',
      headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { deletedAt: { timestampValue: new Date().toISOString() } } }),
    },
  );
  if (!res.ok) throw new Error(`PATCH ${id}: ${res.status} ${await res.text()}`);
}

/**
 * Note `id` as the emulator stores it, read as admin: whether it is in
 * Trash, and its text, opened with the owner's development key.
 */
async function stored(id: string): Promise<{ inTrash: boolean; body: string }> {
  const base = `http://${FIRESTORE_EMULATOR}/v1/projects/demo-mossgoblin/databases/(default)/documents`;
  const res = await fetch(`${base}/users/${OWNER.uid}/notes/${id}`, {
    headers: { authorization: 'Bearer owner' },
  });
  if (!res.ok) throw new Error(`GET ${id}: ${res.status} ${await res.text()}`);
  const { fields = {} } = (await res.json()) as {
    fields?: Record<string, { stringValue?: string; timestampValue?: string }>;
  };
  const master = masterFromBase64(DEV_NOTE_KEYS_MASTER);
  if (!master) throw new Error('no development master');
  const key = importDataKey(await deriveNoteKey(master, OWNER.uid, 1));
  return {
    inTrash: fields['deletedAt']?.timestampValue !== undefined,
    body: openText(key, aadFor(OWNER.uid, id, 'body'), fields['body']?.stringValue ?? ''),
  };
}

/** Browse, Trash, holding a row named `title`. */
async function inTrash(page: Page, title: string): Promise<void> {
  await page.goto('/browse/trash');
  await expect(page.getByRole('list', { name: 'Notes' })).toContainText(title, {
    timeout: 15_000,
  });
}

test('Kitchen writes nothing over the pantry, a week’s plan or the fish recipe in Trash', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signInAs(page, OWNER);
  const call = await connectClaude(page);
  await switchModulesOn(page, 'Kitchen');

  // The pantry, with a line of Eric's.
  await page.goto('/kitchen/pantry');
  await expect(page).toHaveURL(/\/n\/pantry$/, { timeout: 15_000 });
  const onHand = page.getByRole('region', { name: 'On hand' });
  await expect(onHand).toContainText('Nothing on hand yet');
  await onHand.getByRole('textbox', { name: 'New item' }).fill('saffron');
  await onHand.getByRole('combobox', { name: 'Add to' }).selectOption('Dry goods');
  await onHand.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(onHand.getByRole('status')).toHaveText('Added saffron to Dry goods.');
  await letItSave(page);
  await expect
    .poll(async () => ((await call('get_pantry', {})) as { items: { item: string }[] }).items, {
      timeout: 15_000,
    })
    .toContainEqual(expect.objectContaining({ item: 'saffron' }));

  // A week's plan, a dinner of his in it; its fish placeholder made with it.
  await page.goto('/kitchen/2026-10-21');
  await expect(page).toHaveURL(/\/n\/meals-2026-10-19$/, { timeout: 15_000 });
  const plan = page.getByRole('region', { name: 'Meal plan' });
  await plan.getByRole('button', { name: 'Change Mon dinner, Oct 19: nothing planned' }).click();
  await plan.getByRole('button', { name: 'Delivery' }).click();
  await expect(
    plan.getByRole('button', { name: 'Change Mon dinner, Oct 19: delivery' }),
  ).toBeVisible();
  await letItSave(page);

  // The fish recipe, written in, then deleted from its back.
  await page.goto('/n/recipe-fish-of-the-week');
  const recipe = page.getByRole('region', { name: 'Recipe' });
  await expect(recipe.getByRole('textbox', { name: 'Recipe name' })).toHaveValue(
    'Fish of the week',
    { timeout: 15_000 },
  );
  await page.getByRole('textbox', { name: 'New note' }).click();
  await page.keyboard.press('ControlOrMeta+Home');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('- 2 cod fillets');
  await letItSave(page);
  await expect(recipe).toContainText('1 ingredient · 0 steps');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  const back = page.getByRole('region', { name: 'Back of the note' });
  await back.getByRole('button', { name: 'Delete' }).click();
  await back.getByRole('button', { name: 'Yes' }).click();
  await letItSave(page);
  await expect
    .poll(
      () =>
        call('get_note', { id: 'recipe-fish-of-the-week' }).then(
          () => 'there',
          (err: Error) => err.message,
        ),
      { timeout: 15_000 },
    )
    .toMatch(/in Trash/);

  await page.goto('/browse');
  await trashFromOutside('pantry');
  await trashFromOutside('meals-2026-10-19');
  await inTrash(page, 'On hand');
  await inTrash(page, 'Meals, week of Oct 19');

  // A week with no plan yet is made, and the fish recipe in Trash is not
  // made again over: his line stays there.
  await page.goto('/kitchen/2026-10-28');
  await expect(page).toHaveURL(/\/n\/meals-2026-10-26$/, { timeout: 15_000 });
  await expect(plan).toContainText('Fish of the week');
  await letItSave(page);
  expect(await stored('recipe-fish-of-the-week')).toMatchObject({
    inTrash: true,
    body: expect.stringContaining('2 cod fillets'),
  });

  // On hand from the week: its tab, which stays on its opening line,
  // the notes here already, and writes nothing.
  await plan.getByRole('button', { name: 'On hand', exact: true }).click();
  await expect(page).toHaveURL(/\/kitchen\/pantry$/);
  const opening = page.getByRole('status').filter({ hasText: 'Opening' });
  await expect(opening).toHaveText('Opening what is on hand…');
  await letItSave(page);
  await expect(page).toHaveURL(/\/kitchen\/pantry$/);
  await expect(page.getByRole('button', { name: 'Restore' })).toHaveCount(0);
  expect(await stored('pantry')).toMatchObject({
    inTrash: true,
    body: expect.stringContaining('saffron'),
  });

  // The week before, from the week's own link: the same.
  await page.goBack();
  await expect(page).toHaveURL(/\/n\/meals-2026-10-26$/);
  await plan.getByRole('link', { name: 'Previous week' }).click();
  await expect(page).toHaveURL(/\/kitchen\/2026-10-19$/);
  await expect(opening).toHaveText('Opening the week…');
  await letItSave(page);
  await expect(page).toHaveURL(/\/kitchen\/2026-10-19$/);
  await expect(page.getByRole('button', { name: 'Restore' })).toHaveCount(0);
  expect(await stored('meals-2026-10-19')).toMatchObject({
    inTrash: true,
    body: expect.stringContaining('Mon dinner: delivery'),
  });

  // All three still in Trash; the assistant finds the pantry there too.
  await inTrash(page, 'On hand');
  await inTrash(page, 'Meals, week of Oct 19');
  await inTrash(page, 'Fish of the week');
  await expect
    .poll(
      () =>
        call('get_note', { id: 'pantry' }).then(
          () => 'there',
          (err: Error) => err.message,
        ),
      { timeout: 15_000 },
    )
    .toMatch(/in Trash/);
});
